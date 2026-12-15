# RepBlaze landing page

React + Vite single page, deployed on Vercel. `/api/*.js` are Vercel serverless functions.

```
npm install
npm run dev          # http://localhost:5173 – also serves /api/lead and /api/scan locally
npm run build
npm run test:lead    # offline tests for the lead route (Supabase, Resend, and the sheet webhook mocked)
python3 scripts/screenshots.py http://localhost:5173/   # desktop 1440 + mobile 390 previews → screenshots/
```

## Lead capture (`/api/lead`)

The form posts to our own route instead of straight to Supabase from the browser. The route:

1. validates and sanitizes the fields (name, business, phone, email, notes, UTM/source, landing page, referrer,
   audit score, `consent_sms`, `consent_email`, `session_id`), rejects bad input with `422`;
2. drops bots silently via a hidden honeypot field (`website`);
3. rate-limits to 5 submissions per IP per 10 minutes (best effort, per warm function instance) → `429`;
4. inserts into Supabase `leads` with the service-role key, and emails via Resend when `RESEND_API_KEY` is set;
5. after a successful save, posts the lead to the Google Apps Script webhook. That script appends the
   RepBlaze Leads tab (keyed by `session_id`, so a retry does not add a second row), adds a mapped row
   to the Sales CRM Pipeline tab, and emails hello@repblaze.com from the script owner's Gmail;
6. returns `200 {ok, stored, notified}` when the lead was saved or the owner was emailed.
   `502 DELIVERY_FAILED` only when it was not saved and the owner was not emailed. The page then shows
   call / text / email fallback buttons instead of a fake "sent".
   A saved lead whose email or sheet copy failed stays `200` for the visitor, and the function log says
   `NEEDS BACKFILL`. `owner_notified_at` / `sheet_copied_at` on the row stay empty until that channel succeeds.

Replay missed copies (after the script and this route are deployed):

```bash
curl -sS -X POST https://repblaze.com/api/lead \
  -H 'content-type: application/json' \
  -H 'x-repblaze-backfill: 1' \
  -H 'x-repblaze-secret: <SHEETS_WEBHOOK_SECRET>' \
  -d '{}'
```

Table + RLS: [`supabase/leads.sql`](supabase/leads.sql) (RLS on, no anon policies; only the server key can write).
Sheet webhook: [`integrations/google-sheets/Code.gs`](integrations/google-sheets/Code.gs).

### Environment variables (Vercel → Project → Settings → Environment Variables)

| Variable | Where | Required | Notes |
|---|---|---|---|
| `SUPABASE_URL` | server | yes | `https://<ref>.supabase.co` of the RepBlaze project |
| `SUPABASE_SERVICE_ROLE_KEY` | server, secret | yes | Supabase → Project Settings → API → `service_role`. Never prefix with `VITE_` |
| `RESEND_API_KEY` | server, secret | no | Optional. Owner email is sent by the Apps Script instead. |
| `LEAD_NOTIFY_TO` | server | no | Apps Script default `hello@repblaze.com`. Resend, if configured, still defaults to `prouddaddy880810@gmail.com` unless this is set. |
| `LEAD_NOTIFY_FROM` | server | no | Resend only. Default `RepBlaze Leads <onboarding@resend.dev>` |
| `SHEETS_WEBHOOK_URL` | server | yes | Apps Script web app URL (`.../exec`). Already set on the Vercel project. |
| `SHEETS_WEBHOOK_SECRET` | server, secret | yes | Same value as the Apps Script property. Also authorizes the backfill request. |
| `SUPABASE_LEADS_TABLE` | server | no | default `leads` |
| `LEAD_ALLOWED_ORIGINS` | server | no | extra origins allowed to POST (custom domain), comma-separated |
| `VITE_CONTACT_PHONE` | client | strongly recommended | number shown on the failure fallback as Call / Text buttons. Not shown until set |
| `VITE_CONTACT_EMAIL` | client | no | fallback email link, default `prouddaddy880810@gmail.com` |

Supabase has to be configured or a submission that also cannot email the owner returns 502. The Apps Script is what tells the owner and fills the sheet; Resend is not required.

The old `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` are no longer used by the landing page.

## Content rules

No guaranteed sales or rankings, no invented testimonials / stats / client results, pricing not published.
Example businesses ("Main Street Auto Repair", …) are labeled as examples. Photo licenses: [`public/photos/CREDITS.md`](public/photos/CREDITS.md).
