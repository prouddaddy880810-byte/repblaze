# RepBlaze landing page

React + Vite single page, deployed on Vercel. `/api/*.js` are Vercel serverless functions.

```
npm install
npm run dev          # http://localhost:5173 – also serves /api/lead, /api/scan, and /api/hunt locally
npm run build
npm run test:lead    # offline tests for the lead route (Supabase + Resend mocked)
npm run test:hunt    # offline tests for prospect discovery (Places + Supabase mocked)
python3 scripts/screenshots.py http://localhost:5173/   # desktop 1440 + mobile 390 previews → screenshots/
```

## Lead capture (`/api/lead`)

The form posts to our own route instead of straight to Supabase from the browser. The route:

1. validates and sanitizes the fields (name, business, phone, email, notes, UTM/source, landing page, referrer,
   audit score, `consent_sms`, `consent_email`, `session_id`), rejects bad input with `422`;
2. drops bots silently via a hidden honeypot field (`website`);
3. rate-limits to 5 submissions per IP per 10 minutes (best effort, per warm function instance) → `429`;
4. **in parallel**: inserts into Supabase `leads` with the service-role key, **and** emails the lead via Resend;
5. returns `200 {ok, stored, notified}` if *either* worked, `502 DELIVERY_FAILED` only if *both* failed.
   On 502 the lead is also written to the Vercel function log as a last-resort copy, and the page shows
   call / text / email fallback buttons instead of a fake "sent".

Table + RLS: [`supabase/leads.sql`](supabase/leads.sql) (RLS on, no anon policies; only the server key can write).

### Environment variables (Vercel → Project → Settings → Environment Variables)

| Variable | Where | Required | Notes |
|---|---|---|---|
| `SUPABASE_URL` | server | yes* | `https://<ref>.supabase.co` of a **new RepBlaze project** (not "Maintenance portal") |
| `SUPABASE_SERVICE_ROLE_KEY` | server, secret | yes* | Supabase → Project Settings → API → `service_role`. Never prefix with `VITE_` |
| `RESEND_API_KEY` | server, secret | yes* | resend.com → API Keys |
| `LEAD_NOTIFY_TO` | server | no | default `prouddaddy880810@gmail.com`; comma-separate for several |
| `LEAD_NOTIFY_FROM` | server | no | default `RepBlaze Leads <onboarding@resend.dev>` (Resend test sender: only delivers to the Resend account owner's own address). Use e.g. `RepBlaze <leads@yourdomain>` after verifying a domain in Resend |
| `SUPABASE_LEADS_TABLE` | server | no | default `leads` |
| `LEAD_ALLOWED_ORIGINS` | server | no | extra origins allowed to POST (custom domain), comma-separated |
| `VITE_CONTACT_PHONE` | client | strongly recommended | number shown on the failure fallback as Call / Text buttons. Not shown until set |
| `VITE_CONTACT_EMAIL` | client | no | fallback email link, default `prouddaddy880810@gmail.com` |

\* At least one channel must be configured or every submission returns 502 (with the fallback shown). Configure both.

The old `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` are no longer used by the landing page.

## Prospect discovery (`POST /api/hunt`)

Protected, on-demand search for local businesses. It does not run on a timer, does not email anyone, and does not write the `leads` table or the Google Sheet.

```bash
curl -X POST https://repblaze.com/api/hunt \
  -H "Authorization: Bearer $HUNTER_SECRET"
```

No request body. The route always searches these categories in St. Joseph, Missouri: plumber, HVAC contractor, roofing contractor, auto repair shop, landscaping company (up to 10 places each).

Each place is scored (no website listed +45, under 10 reviews +30, under 40 +20, under 100 +10, rating under 4.2 +15, capped at 100) and upserted into Supabase `prospects` on `place_id`. `recommended_offer` is `WEBSITE_BUILD` when Google lists no website, otherwise `REVIEW_AUTOMATION`.

Success is HTTP 200:

```json
{ "searched": 5, "stored": 2, "results": [
  { "business": "Example Plumbing", "score": 90, "offer": "WEBSITE_BUILD" },
  { "category": "roofing contractor", "error": "Places search failed" }
]}
```

`stored` counts results that include `business`. A Places or database failure is an `{category, error}` item inside `results`, and the hunt continues. Check `stored` before treating a 200 as "everything was saved." Other statuses: `405` (not POST), `401` (missing or wrong bearer token, including when `HUNTER_SECRET` itself is unset), `503` (Places key or Supabase URL/service-role key missing).

| Variable | Where | Required | Notes |
|---|---|---|---|
| `HUNTER_SECRET` | server, secret | yes | Long random string. Sent as `Authorization: Bearer`. Not in the Vercel project yet |
| `GOOGLE_PLACES_API_KEY` | server, secret | yes | Google Places API (New) — `places.googleapis.com/v1/places:searchText`. Not in the Vercel project yet. Do not prefix with `VITE_` |
| `SUPABASE_URL` | server | yes | Already set for production and preview. Same value `/api/lead` uses |
| `SUPABASE_SERVICE_ROLE_KEY` | server, secret | yes | Already set for production and preview |

Leave `PLACES_API_URL` unset. It is a test override and is ignored unless the value is `http://127.0.0.1` or `http://localhost`, so a live Places key cannot be pointed at another host.

Before a real run: restore the Supabase project named `repblaze` if it is still paused, then run [`supabase/prospects.sql`](supabase/prospects.sql) in that project (not "Maintenance portal"). Production and preview both already have `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`. A live call on either environment writes to whichever database that environment's URL points at.

One call does five searches and up to fifty upserts, sequentially. The function allows 60 seconds. A platform timeout can leave a partial set of rows already upserted.

## Content rules

No guaranteed sales or rankings, no invented testimonials / stats / client results, pricing not published.
Example businesses ("Main Street Auto Repair", …) are labeled as examples. Photo licenses: [`public/photos/CREDITS.md`](public/photos/CREDITS.md).
