// Local tests for api/hunt.js. Places and Supabase are mocked or bound to 127.0.0.1.
// Run: npm run test:hunt
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import handler, { handleHunt, CATEGORIES, CITY } from "../api/hunt.js";

const SECRET = "test-hunter-secret";
const PLACES_KEY = "test-places-key";
const SERVICE_KEY = "service-role-test";
const WHEN = new Date("2026-11-29T17:29:00.000Z");

const ENV = {
  HUNTER_SECRET: SECRET,
  GOOGLE_PLACES_API_KEY: PLACES_KEY,
  SUPABASE_URL: "https://mockproj.supabase.co/",
  SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
};

function makeReq({ method = "POST", headers = {} } = {}) {
  return { method, headers };
}
function makeRes() {
  const res = { statusCode: 200, headers: {}, body: "" };
  res.setHeader = (k, v) => {
    res.headers[k.toLowerCase()] = v;
  };
  res.end = (s = "") => {
    res.body = s;
    res.json = s ? JSON.parse(s) : null;
  };
  return res;
}
function authed(extra = {}) {
  return makeReq({ headers: { authorization: `Bearer ${SECRET}`, ...extra } });
}

function place(overrides = {}) {
  return {
    id: "places/ChIJtest",
    displayName: { text: "Riverbend Plumbing" },
    formattedAddress: "100 Main St, St. Joseph, MO",
    nationalPhoneNumber: "(816) 555-0100",
    rating: 4.8,
    userRatingCount: 120,
    ...overrides,
  };
}

/** Injected fetch. `places` is a category -> Response factory, or a function (category) => Response. */
function mockFetch({ places, supabaseStatus = 201, supabaseThrow = false, placesThrow = false } = {}) {
  const calls = [];
  const fn = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ url, init, body });
    if (String(url).includes("places.googleapis.com")) {
      if (placesThrow) throw new TypeError("places down");
      const category = body.textQuery.replace(` in ${CITY}`, "");
      if (typeof places === "function") return places(category, body);
      const spec = places?.[category];
      if (spec instanceof Response) return spec;
      if (spec?.status) return new Response(spec.body || "", { status: spec.status });
      return Response.json({ places: spec?.places ?? [] });
    }
    if (supabaseThrow) throw new TypeError("supabase down");
    return new Response("", { status: supabaseStatus });
  };
  fn.calls = calls;
  return fn;
}

async function run(req, env, fetchImpl, now = () => WHEN) {
  const res = makeRes();
  await handleHunt(req, res, { env, fetchImpl, now });
  return res;
}

test("GET is rejected before auth or any upstream call", async () => {
  const f = mockFetch();
  const res = await run(makeReq({ method: "GET", headers: { authorization: `Bearer ${SECRET}` } }), ENV, f);
  assert.equal(res.statusCode, 405);
  assert.deepEqual(res.json, { error: "POST required" });
  assert.equal(f.calls.length, 0);
  assert.equal(res.headers["cache-control"], "no-store");
});

test("missing, empty, or wrong bearer token is 401 and does not call Places", async () => {
  const f = mockFetch();
  for (const headers of [
    {},
    { authorization: "" },
    { authorization: "Bearer " },
    { authorization: `bearer ${SECRET}` },
    { authorization: `Bearer ${SECRET} ` },
    { authorization: "Bearer wrong-secret" },
  ]) {
    const res = await run(makeReq({ headers }), ENV, f);
    assert.equal(res.statusCode, 401, JSON.stringify(headers));
    assert.deepEqual(res.json, { error: "Unauthorized" });
  }
  const unset = await run(authed(), { ...ENV, HUNTER_SECRET: "" }, f);
  assert.equal(unset.statusCode, 401);
  assert.equal(f.calls.length, 0);
});

test("authenticated but incomplete server config is 503 and does not call upstreams", async () => {
  const f = mockFetch();
  for (const env of [
    { ...ENV, GOOGLE_PLACES_API_KEY: "" },
    { ...ENV, SUPABASE_URL: "" },
    { ...ENV, SUPABASE_SERVICE_ROLE_KEY: undefined },
  ]) {
    const res = await run(authed(), env, f);
    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.json, { error: "Server configuration incomplete" });
  }
  assert.equal(f.calls.length, 0);
});

test("happy path searches every category, scores, and upserts on place_id", async () => {
  const f = mockFetch({
    places: (category) => {
      if (category === "plumber") {
        return Response.json({
          places: [
            place({ id: "places/plumber-1", websiteUri: undefined, rating: 3.9, userRatingCount: 4 }),
            place({
              id: "places/plumber-2",
              displayName: { text: "Uptown Plumbing" },
              websiteUri: "https://uptown.example",
              rating: 4.6,
              userRatingCount: 55,
            }),
          ],
        });
      }
      if (category === "HVAC contractor") {
        return Response.json({
          places: [place({ id: "places/hvac-1", displayName: {}, websiteUri: "https://hvac.example" })],
        });
      }
      return Response.json({ places: [] });
    },
  });
  const res = await run(authed(), ENV, f);
  assert.equal(res.statusCode, 200);
  assert.equal(res.json.searched, 5);
  assert.equal(res.json.stored, 3);
  assert.deepEqual(res.json.results, [
    { business: "Riverbend Plumbing", score: 90, offer: "WEBSITE_BUILD" },
    { business: "Uptown Plumbing", score: 10, offer: "REVIEW_AUTOMATION" },
    { business: "Unknown", score: 0, offer: "REVIEW_AUTOMATION" },
  ]);
  assert.equal(JSON.stringify(res.json).includes(SECRET), false);
  assert.equal(JSON.stringify(res.json).includes(PLACES_KEY), false);
  assert.equal(JSON.stringify(res.json).includes(SERVICE_KEY), false);

  const searches = f.calls.filter((c) => c.url.includes("places.googleapis.com"));
  assert.deepEqual(
    searches.map((c) => c.body.textQuery),
    CATEGORIES.map((category) => `${category} in ${CITY}`),
  );
  for (const call of searches) {
    assert.equal(call.init.headers["X-Goog-Api-Key"], PLACES_KEY);
    assert.equal(
      call.init.headers["X-Goog-FieldMask"],
      "places.id,places.displayName,places.formattedAddress,places.websiteUri,places.nationalPhoneNumber,places.rating,places.userRatingCount",
    );
    assert.equal(call.body.maxResultCount, 10);
    assert.equal(call.init.headers.Authorization, undefined);
    assert.equal(call.init.headers.apikey, undefined);
  }

  const saves = f.calls.filter((c) => c.url.includes("supabase"));
  assert.equal(saves.length, 3);
  assert.equal(saves[0].url, "https://mockproj.supabase.co/rest/v1/prospects?on_conflict=place_id");
  assert.equal(saves[0].init.headers.apikey, SERVICE_KEY);
  assert.equal(saves[0].init.headers.Authorization, `Bearer ${SERVICE_KEY}`);
  assert.equal(saves[0].init.headers.Prefer, "resolution=merge-duplicates,return=minimal");
  assert.equal(saves[0].init.headers["X-Goog-Api-Key"], undefined);
  assert.deepEqual(saves[0].body, {
    place_id: "places/plumber-1",
    business_name: "Riverbend Plumbing",
    category: "plumber",
    city: CITY,
    address: "100 Main St, St. Joseph, MO",
    website: null,
    phone: "(816) 555-0100",
    rating: 3.9,
    review_count: 4,
    opportunity_score: 90,
    recommended_offer: "WEBSITE_BUILD",
    sales_angle: "No website listed on Google; verify whether a website build would help.",
    last_checked_at: "2026-11-29T17:29:00.000Z",
  });
  assert.equal(
    saves[1].body.sales_angle,
    "Review volume may be a growth opportunity; verify with a full audit.",
  );
  assert.equal(saves[1].body.website, "https://uptown.example");
  assert.equal(saves[2].body.business_name, "Unknown");
  assert.equal(saves[2].body.category, "HVAC contractor");
  assert.equal(saves[2].body.rating, 4.8);
  assert.equal(saves[2].body.review_count, 120);
});

test("a failed Places category is skipped and the other categories still store", async () => {
  const f = mockFetch({
    places: (category) => {
      if (category === "roofing contractor") return new Response("nope", { status: 403 });
      if (category === "landscaping company") {
        return Response.json({
          places: [place({ id: "places/lawn-1", displayName: { text: "North Lawn" }, websiteUri: null, userRatingCount: 10, rating: 4.2 })],
        });
      }
      return Response.json({ places: [] });
    },
  });
  const res = await run(authed(), ENV, f);
  assert.equal(res.statusCode, 200);
  assert.equal(res.json.stored, 1);
  assert.deepEqual(res.json.results, [
    { category: "roofing contractor", error: "Places search failed" },
    { business: "North Lawn", score: 65, offer: "WEBSITE_BUILD" },
  ]);
});

test("Places network failure and non-JSON body become a category error", async () => {
  const thrown = mockFetch({ placesThrow: true });
  const down = await run(authed(), ENV, thrown);
  assert.equal(down.statusCode, 200);
  assert.equal(down.json.stored, 0);
  assert.equal(down.json.results.length, CATEGORIES.length);
  assert.ok(down.json.results.every((r) => r.error === "Places search failed"));

  const badJson = mockFetch({
    places: () => new Response("not-json", { status: 200, headers: { "Content-Type": "text/plain" } }),
  });
  const res = await run(authed(), ENV, badJson);
  assert.equal(res.json.stored, 0);
  assert.ok(res.json.results.every((r) => r.error === "Places search failed"));
  assert.equal(badJson.calls.some((c) => c.url.includes("supabase")), false);
});

test("storage failure is recorded and does not stop the next place", async () => {
  let n = 0;
  const f = mockFetch({
    places: (category) =>
      category === "plumber"
        ? Response.json({
            places: [
              place({ id: "places/a", displayName: { text: "A" }, websiteUri: "https://a.example" }),
              place({ id: "places/b", displayName: { text: "B" }, websiteUri: "https://b.example" }),
            ],
          })
        : Response.json({ places: [] }),
  });
  const inner = f;
  const flaky = async (url, init) => {
    if (String(url).includes("supabase") && n++ === 0) return new Response('{"message":"relation missing"}', { status: 404 });
    return inner(url, init);
  };
  flaky.calls = inner.calls;
  const res = await run(authed(), ENV, flaky);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json.results, [
    { category: "plumber", error: "Prospect storage failed" },
    { business: "B", score: 0, offer: "REVIEW_AUTOMATION" },
  ]);
  assert.equal(res.json.stored, 1);
  assert.equal(JSON.stringify(res.json).includes("relation missing"), false);
});

test("storage network error is a per-place failure", async () => {
  const f = mockFetch({
    supabaseThrow: true,
    places: (category) =>
      category === "auto repair shop"
        ? Response.json({ places: [place({ id: "places/auto", displayName: { text: "Main Street Auto" } })] })
        : Response.json({ places: [] }),
  });
  const res = await run(authed(), ENV, f);
  assert.equal(res.json.stored, 0);
  assert.deepEqual(res.json.results, [{ category: "auto repair shop", error: "Prospect storage failed" }]);
});

test("PLACES_API_URL is ignored unless it is an http loopback address", async () => {
  const f = mockFetch({ places: () => Response.json({ places: [] }) });
  await run(authed(), { ...ENV, PLACES_API_URL: "https://evil.example/steal" }, f);
  await run(authed(), { ...ENV, PLACES_API_URL: "http://169.254.169.254/" }, f);
  await run(authed(), { ...ENV, PLACES_API_URL: "not a url" }, f);
  assert.ok(f.calls.every((c) => c.url === "https://places.googleapis.com/v1/places:searchText" || c.url.includes("supabase")));
  assert.equal(f.calls.some((c) => String(c.url).includes("evil.example")), false);
  assert.equal(f.calls.some((c) => String(c.url).includes("169.254")), false);
});

test("default export uses the same handler", async () => {
  const res = makeRes();
  await handler(makeReq({ method: "PUT" }), res);
  assert.equal(res.statusCode, 405);
});

test("review-count and rating boundaries match the original weights", async () => {
  const cases = [
    [{ userRatingCount: 9, rating: null }, 75],
    [{ userRatingCount: 10, rating: null }, 65],
    [{ userRatingCount: 39, rating: null }, 65],
    [{ userRatingCount: 40, rating: null }, 55],
    [{ userRatingCount: 99, rating: 4.2 }, 55],
    [{ userRatingCount: 100, rating: 0 }, 45],
    [{ userRatingCount: 0, rating: 4.19 }, 90],
  ];
  for (const [overrides, score] of cases) {
    const f = mockFetch({
      places: (category) =>
        category === "plumber"
          ? Response.json({
              places: [place({ id: "places/edge", displayName: { text: "Edge" }, websiteUri: null, ...overrides })],
            })
          : Response.json({ places: [] }),
    });
    const res = await run(authed(), ENV, f);
    assert.equal(res.json.results[0].score, score, JSON.stringify(overrides));
    assert.equal(res.json.results[0].offer, "WEBSITE_BUILD");
  }
});

function listen(onRequest) {
  const server = http.createServer(onRequest);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

test("real fetch against local Places and Supabase stand-ins", async () => {
  const seen = { places: [], saves: [] };
  const places = await listen((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      seen.places.push({ key: req.headers["x-goog-api-key"], body: JSON.parse(raw) });
      const category = JSON.parse(raw).textQuery.replace(` in ${CITY}`, "");
      const payload =
        category === "plumber"
          ? {
              places: [
                {
                  id: "places/local-1",
                  displayName: { text: "Local Plumbing Co" },
                  formattedAddress: "1 Local St",
                  rating: 3.5,
                  userRatingCount: 2,
                },
              ],
            }
          : { places: [] };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    });
  });
  const supabase = await listen((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      seen.saves.push({
        method: req.method,
        url: req.url,
        apikey: req.headers.apikey,
        authorization: req.headers.authorization,
        prefer: req.headers.prefer,
        body: JSON.parse(raw),
      });
      res.writeHead(201);
      res.end();
    });
  });
  try {
    const denied = makeRes();
    await handleHunt(makeReq(), denied, {
      env: { ...ENV, SUPABASE_URL: supabase.url },
      now: () => WHEN,
    });
    assert.equal(denied.statusCode, 401);
    assert.equal(seen.places.length, 0);

    const res = makeRes();
    await handleHunt(authed(), res, {
      env: {
        HUNTER_SECRET: SECRET,
        GOOGLE_PLACES_API_KEY: PLACES_KEY,
        SUPABASE_URL: supabase.url,
        SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
        PLACES_API_URL: places.url,
      },
      now: () => WHEN,
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json.stored, 1);
    assert.deepEqual(res.json.results, [{ business: "Local Plumbing Co", score: 90, offer: "WEBSITE_BUILD" }]);
    assert.equal(seen.places.length, CATEGORIES.length);
    assert.ok(seen.places.every((p) => p.key === PLACES_KEY));
    assert.equal(seen.saves.length, 1);
    assert.equal(seen.saves[0].url, "/rest/v1/prospects?on_conflict=place_id");
    assert.equal(seen.saves[0].apikey, SERVICE_KEY);
    assert.equal(seen.saves[0].authorization, `Bearer ${SERVICE_KEY}`);
    assert.equal(seen.saves[0].prefer, "resolution=merge-duplicates,return=minimal");
    assert.equal(seen.saves[0].body.place_id, "places/local-1");
    assert.equal(seen.saves[0].body.opportunity_score, 90);
    assert.equal(seen.saves[0].body.website, null);
  } finally {
    await places.close();
    await supabase.close();
  }
});
