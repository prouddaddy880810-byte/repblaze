/* ============================================================
   /api/hunt.js — on-demand local prospect discovery
   POST /api/hunt
   Authorization: Bearer $HUNTER_SECRET

   Ported from commit 1f07c4c (codex/lead-intelligence-loop). Server only.
   No automated outreach, no writes to `leads`, no Google Sheet copy.

   For each fixed category in St. Joseph, Missouri:
     1. Google Places API (New) text search (max 10)
     2. score the place
     3. upsert into Supabase `prospects` on place_id

   HTTP 200 means the hunt finished. Read `stored` and `results[].error`.
   A missing table or a failed Places call is reported per item, not as a
   failed HTTP status — that is the original behavior.

   Env (all server-side, never VITE_*):
     HUNTER_SECRET               required shared secret
     GOOGLE_PLACES_API_KEY       Places API (New); not the legacy Places key
     SUPABASE_URL                same project /api/lead already uses
     SUPABASE_SERVICE_ROLE_KEY   service_role secret (bypasses RLS)
     PLACES_API_URL              test-only. Honored only for http://127.0.0.1
                                 or http://localhost. Any other value is ignored
                                 so the Places key cannot be redirected.
   ============================================================ */

import { timingSafeEqual } from "node:crypto";

export const CATEGORIES = [
  "plumber",
  "HVAC contractor",
  "roofing contractor",
  "auto repair shop",
  "landscaping company",
];
export const CITY = "St. Joseph, Missouri";

const PLACES_URL = "https://places.googleapis.com/v1/places:searchText";

/** Test seam. Production always uses Places API (New). A non-loopback override is ignored. */
export function placesEndpoint(env) {
  const override = env.PLACES_API_URL;
  if (!override) return PLACES_URL;
  try {
    const u = new URL(override);
    const loopback = u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]";
    if (u.protocol === "http:" && loopback) return u.href;
  } catch {
    /* fall through to the real endpoint */
  }
  return PLACES_URL;
}

const FIELD_MASK =
  "places.id,places.displayName,places.formattedAddress,places.websiteUri,places.nationalPhoneNumber,places.rating,places.userRatingCount";
const PLACES_TIMEOUT_MS = 12000;
const STORE_TIMEOUT_MS = 8000;

// Five sequential searches plus up to 50 upserts. 60s is the platform cap
// that still lets a healthy run finish; Vercel kills the invocation past this.
export const config = { maxDuration: 60 };

export function authorized(header, secret) {
  if (!secret) return false;
  const expected = Buffer.from(`Bearer ${secret}`);
  const got = Buffer.from(String(header ?? ""));
  if (expected.length !== got.length) return false;
  return timingSafeEqual(expected, got);
}

/** Same weights as the original hunt: no site +45, thin reviews +30/+20/+10, rating under 4.2 +15, cap 100. */
export function scorePlace(place) {
  const count = place.userRatingCount ?? 0;
  const hasSite = !!place.websiteUri;
  const score = Math.min(
    100,
    (hasSite ? 0 : 45) +
      (count < 10 ? 30 : count < 40 ? 20 : count < 100 ? 10 : 0) +
      (place.rating && place.rating < 4.2 ? 15 : 0),
  );
  return { count, hasSite, score };
}

const send = (res, status, obj) => {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(obj));
};

async function fetchWithTimeout(fetchImpl, url, init, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetchImpl(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function handleHunt(req, res, { env = process.env, fetchImpl = fetch, now = () => new Date() } = {}) {
  if (req.method !== "POST") return send(res, 405, { error: "POST required" });
  if (!authorized(req.headers?.authorization, env.HUNTER_SECRET)) {
    return send(res, 401, { error: "Unauthorized" });
  }

  const googleKey = env.GOOGLE_PLACES_API_KEY;
  const url = env.SUPABASE_URL?.replace(/\/+$/, "");
  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!googleKey || !url || !serviceKey) return send(res, 503, { error: "Server configuration incomplete" });

  const results = [];
  for (const category of CATEGORIES) {
    let data;
    try {
      const response = await fetchWithTimeout(
        fetchImpl,
        placesEndpoint(env),
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Goog-Api-Key": googleKey,
            "X-Goog-FieldMask": FIELD_MASK,
          },
          body: JSON.stringify({ textQuery: `${category} in ${CITY}`, maxResultCount: 10 }),
        },
        PLACES_TIMEOUT_MS,
      );
      if (!response.ok) {
        results.push({ category, error: "Places search failed" });
        continue;
      }
      data = await response.json();
    } catch {
      results.push({ category, error: "Places search failed" });
      continue;
    }

    for (const place of data?.places || []) {
      const { count, hasSite, score } = scorePlace(place);
      const prospect = {
        place_id: place.id,
        business_name: place.displayName?.text || "Unknown",
        category,
        city: CITY,
        address: place.formattedAddress || null,
        website: place.websiteUri || null,
        phone: place.nationalPhoneNumber || null,
        rating: place.rating ?? null,
        review_count: count,
        opportunity_score: score,
        recommended_offer: hasSite ? "REVIEW_AUTOMATION" : "WEBSITE_BUILD",
        sales_angle: hasSite
          ? "Review volume may be a growth opportunity; verify with a full audit."
          : "No website listed on Google; verify whether a website build would help.",
        last_checked_at: now().toISOString(),
      };
      try {
        const saved = await fetchWithTimeout(
          fetchImpl,
          `${url}/rest/v1/prospects?on_conflict=place_id`,
          {
            method: "POST",
            headers: {
              apikey: serviceKey,
              Authorization: `Bearer ${serviceKey}`,
              "Content-Type": "application/json",
              Prefer: "resolution=merge-duplicates,return=minimal",
            },
            body: JSON.stringify(prospect),
          },
          STORE_TIMEOUT_MS,
        );
        if (!saved.ok) {
          results.push({ category, error: "Prospect storage failed" });
          continue;
        }
      } catch {
        results.push({ category, error: "Prospect storage failed" });
        continue;
      }
      results.push({ business: prospect.business_name, score, offer: prospect.recommended_offer });
    }
  }

  return send(res, 200, {
    searched: CATEGORIES.length,
    stored: results.filter((x) => x.business).length,
    results,
  });
}

export default function handler(req, res) {
  return handleHunt(req, res);
}
