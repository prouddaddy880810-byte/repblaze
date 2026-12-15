/* ============================================================
   /api/lead.js — RepBlaze lead intake (Vercel serverless function)
   POST /api/lead   (JSON body)

   Delivery:
     1. Store  -> Supabase `leads` (service-role key). This is the record of the lead.
     2. Notify -> owner email. Prefer the Google Apps Script webhook, which sends
        through the owner's Gmail to hello@repblaze.com. Resend is optional and
        only used when RESEND_API_KEY is set.
     3. Sheet  -> the same webhook appends the Leads tab (keyed by session_id)
        and a mapped Sales CRM Pipeline row.
   A saved lead returns 200 even if email or the sheet copy failed. Those failures
   are logged with "NEEDS BACKFILL" and recorded on the row. POST with
   x-repblaze-backfill: 1 and x-repblaze-secret retries them.
   502 only when the lead was not stored and the owner was not emailed.

   Env (all server-side, never VITE_*):
     SUPABASE_URL                 e.g. https://<ref>.supabase.co
     SUPABASE_SERVICE_ROLE_KEY    service_role secret (bypasses RLS)
     SUPABASE_LEADS_TABLE         optional, default "leads"
     RESEND_API_KEY               optional Resend API key
     LEAD_NOTIFY_TO               optional; Resend default prouddaddy880810@gmail.com,
                                  Apps Script default hello@repblaze.com
     LEAD_NOTIFY_FROM             optional, default "RepBlaze Leads <onboarding@resend.dev>"
     LEAD_ALLOWED_ORIGINS         optional, comma list of extra allowed origins
     RESEND_API_URL               test-only override of the Resend endpoint
     SHEETS_WEBHOOK_URL           Google Apps Script web app URL
     SHEETS_WEBHOOK_SECRET        shared secret checked by the Apps Script; also authorizes backfill
   ============================================================ */

import { timingSafeEqual } from "node:crypto";

const DEFAULT_NOTIFY_TO = "prouddaddy880810@gmail.com";
const DEFAULT_NOTIFY_FROM = "RepBlaze Leads <onboarding@resend.dev>";
const UPSTREAM_TIMEOUT_MS = 8000;
const MAX_BODY_BYTES = 16 * 1024;

/* ---------- best-effort rate limit (per warm instance) ---------- */
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX = 5;
const hits = new Map();

export function rateLimited(key, now = Date.now()) {
  const list = (hits.get(key) || []).filter((t) => now - t < RATE_WINDOW_MS);
  list.push(now);
  hits.set(key, list);
  if (hits.size > 5000) {
    for (const [k, v] of hits) if (!v.some((t) => now - t < RATE_WINDOW_MS)) hits.delete(k);
  }
  return list.length > RATE_MAX;
}
export function _resetRateLimit() { hits.clear(); }

/* ---------- sanitizing ---------- */
// Strip control chars (keep \n in notes), collapse whitespace, trim, cap length.
const clean = (v, max, { multiline = false } = {}) => {
  if (v === undefined || v === null) return null;
  let s = String(v);
  /* eslint-disable no-control-regex -- stripping control characters is the point */
  s = multiline
    ? s.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000B-\u001F\u007F\u200B-\u200F\u2028\u2029]/g, "")
    : s.replace(/[\u0000-\u001F\u007F\u200B-\u200F\u2028\u2029]/g, " ").replace(/\s+/g, " ");
  /* eslint-enable no-control-regex */
  s = s.trim().slice(0, max);
  return s || null;
};

const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[a-z]{2,}$/i;
const UUIDISH_RE = /^[A-Za-z0-9-]{8,80}$/;
const bool = (v) => v === true || v === "true" || v === 1 || v === "1" || v === "on";

const cleanUrl = (v, max = 500) => {
  const s = clean(v, max);
  if (!s) return null;
  try {
    const u = new URL(s);
    return /^https?:$/.test(u.protocol) ? u.href.slice(0, max) : null;
  } catch {
    return null;
  }
};

/** Validate + normalize a raw body. Returns { lead } or { errors }. */
export function validateLead(body) {
  const b = body && typeof body === "object" ? body : {};
  const errors = {};

  const name = clean(b.name, 120);
  const business = clean(b.business ?? b.business_name, 160);
  const email = clean(b.email, 254)?.toLowerCase() || null;
  const phoneRaw = clean(b.phone, 40);
  const notes = clean(b.notes, 2000, { multiline: true });

  if (!name) errors.name = "Enter your name so we know who to ask for.";

  let phone = null;
  if (phoneRaw) {
    const digits = phoneRaw.replace(/\D/g, "");
    if (digits.length < 10 || digits.length > 15 || /[^\d\s()+.\-x]/i.test(phoneRaw)) {
      errors.phone = "That phone number doesn't look right.";
    } else phone = phoneRaw;
  }
  if (email && !EMAIL_RE.test(email)) errors.email = "That email address doesn't look right.";
  if (!phoneRaw && !email) errors.contact = "Add a phone or email so we can reach you.";

  const consent_sms = Boolean(phone && bool(b.consent_sms ?? b.consentSms));
  const consent_email = Boolean(email && bool(b.consent_email ?? b.consentEmail));
  if (phone && !consent_sms) errors.consent_sms = "Please confirm we may text you, or remove the phone number.";
  if (email && !errors.email && !consent_email) errors.consent_email = "Please confirm we may email you, or remove the email address.";

  let audit_score = null;
  if (b.audit_score !== undefined && b.audit_score !== null && b.audit_score !== "") {
    const n = Number(b.audit_score);
    if (Number.isInteger(n) && n >= 0 && n <= 100) audit_score = n;
  }

  const sid = clean(b.session_id ?? b.submissionId, 80);
  const session_id = sid && UUIDISH_RE.test(sid) ? sid : null;

  if (Object.keys(errors).length) return { errors };

  return {
    lead: {
      name,
      business_name: business,
      phone,
      email,
      notes,
      source: clean(b.source ?? b.utm_source, 120) || "landing-page",
      medium: clean(b.medium ?? b.utm_medium, 120),
      campaign: clean(b.campaign ?? b.utm_campaign, 160),
      content: clean(b.content ?? b.utm_content, 160),
      term: clean(b.term ?? b.utm_term, 160),
      landing_page: cleanUrl(b.landing_page),
      referrer: cleanUrl(b.referrer),
      audited_business: clean(b.audited_business, 160),
      audit_score,
      consent_sms,
      consent_email,
      session_id,
    },
  };
}

/* ---------- delivery channels ---------- */
async function withTimeout(fetchImpl, url, init) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    return await fetchImpl(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function storeLead(lead, env, fetchImpl = fetch) {
  const url = env.SUPABASE_URL?.replace(/\/+$/, "");
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return { ok: false, reason: "not_configured" };
  const table = env.SUPABASE_LEADS_TABLE || "leads";
  try {
    const r = await withTimeout(fetchImpl, `${url}/rest/v1/${encodeURIComponent(table)}`, {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        Prefer: "return=minimal",
      },
      body: JSON.stringify(lead),
    });
    // 409 = same session_id already stored (a retry) -> it is safe.
    if (r.ok || r.status === 409) return { ok: true, duplicate: r.status === 409 };
    const detail = (await r.text().catch(() => "")).slice(0, 300);
    return { ok: false, reason: `http_${r.status}`, detail };
  } catch (e) {
    return { ok: false, reason: e?.name === "AbortError" ? "timeout" : "network", detail: String(e?.message || e).slice(0, 200) };
  }
}

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export function buildEmail(lead) {
  const who = lead.business_name ? `${lead.name} (${lead.business_name})` : lead.name;
  const rows = [
    ["Name", lead.name],
    ["Business", lead.business_name],
    ["Phone", lead.phone ? `${lead.phone}${lead.consent_sms ? " (OK to text)" : ""}` : null],
    ["Email", lead.email ? `${lead.email}${lead.consent_email ? " (OK to email)" : ""}` : null],
    ["What they asked for", lead.notes],
    ["Received", lead.created_at ? `${lead.created_at} America/Chicago` : null],
    ["Audited business", lead.audited_business],
    ["Audit score", lead.audit_score !== null ? `${lead.audit_score}/100` : null],
    ["Source", [lead.source, lead.medium, lead.campaign, lead.content, lead.term].filter(Boolean).join(" / ")],
    ["Landing page", lead.landing_page],
    ["Referrer", lead.referrer],
    ["Submission ID", lead.session_id],
  ].filter(([, v]) => v !== null && v !== undefined && v !== "");

  const text = `New RepBlaze lead\n\n${rows.map(([k, v]) => `${k}: ${v}`).join("\n")}\n`;
  const html =
    `<div style="font-family:Arial,sans-serif;color:#2A3038">` +
    `<h2 style="color:#C8321E;margin:0 0 12px">New RepBlaze lead</h2>` +
    `<table cellpadding="6" style="border-collapse:collapse">` +
    rows.map(([k, v]) => `<tr><td style="color:#8A939D;vertical-align:top">${esc(k)}</td><td style="white-space:pre-wrap">${esc(v)}</td></tr>`).join("") +
    `</table></div>`;
  return { subject: `New RepBlaze lead: ${who}`.slice(0, 200), text, html };
}

/** Plain-text owner alert. The Apps Script emails this. Default recipient is the company inbox. */
export function buildOwnerAlert(lead, env = {}) {
  const when = lead.created_at ? `${lead.created_at} America/Chicago` : "";
  const who = lead.business_name ? `${lead.name} (${lead.business_name})` : (lead.name || "New lead");
  const testLead = lead.status === "spam" || /do not contact/i.test(lead.business_name || "");
  const phone = lead.phone ? `${lead.phone}${lead.consent_sms ? " (OK to text)" : ""}` : "";
  const email = lead.email ? `${lead.email}${lead.consent_email ? " (OK to email)" : ""}` : "";
  const lines = [
    `Business: ${lead.business_name || ""}`,
    `Name: ${lead.name || ""}`,
    `Phone: ${phone}`,
    `Email: ${email}`,
    `What they asked for: ${lead.notes || "(no notes)"}`,
    lead.audited_business ? `Audited business: ${lead.audited_business}` : "",
    lead.audit_score !== null && lead.audit_score !== undefined && lead.audit_score !== "" ? `Audit score: ${lead.audit_score}/100` : "",
    `Source: ${[lead.source, lead.medium, lead.campaign, lead.content, lead.term].filter(Boolean).join(" / ")}`,
    `Submission ID: ${lead.session_id || ""}`,
    when ? `Received: ${when}` : "",
  ].filter(Boolean);
  const to = String(env.LEAD_NOTIFY_TO || "hello@repblaze.com").split(",").map((s) => s.trim()).filter(Boolean).join(", ");
  return {
    to,
    subject: `${testLead ? "[TEST] " : ""}New RepBlaze lead: ${who}`.slice(0, 200),
    text: `New RepBlaze lead\n\n${lines.join("\n")}\n`,
  };
}

export async function notifyLead(lead, env, fetchImpl = fetch) {
  const apiKey = env.RESEND_API_KEY;
  if (!apiKey) return { ok: false, reason: "not_configured" };
  const to = (env.LEAD_NOTIFY_TO || DEFAULT_NOTIFY_TO).split(",").map((s) => s.trim()).filter(Boolean);
  const alert = buildOwnerAlert(lead, { LEAD_NOTIFY_TO: to.join(", ") });
  const { html } = buildEmail(lead);
  const subject = alert.subject;
  const text = alert.text;
  const payload = { from: env.LEAD_NOTIFY_FROM || DEFAULT_NOTIFY_FROM, to, subject, text, html };
  if (lead.email) payload.reply_to = lead.email;
  try {
    const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
    if (lead.session_id) headers["Idempotency-Key"] = `lead-${lead.session_id}`;
    const r = await withTimeout(fetchImpl, env.RESEND_API_URL || "https://api.resend.com/emails", {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
    if (r.ok) return { ok: true };
    const detail = (await r.text().catch(() => "")).slice(0, 300);
    return { ok: false, reason: `http_${r.status}`, detail };
  } catch (e) {
    return { ok: false, reason: e?.name === "AbortError" ? "timeout" : "network", detail: String(e?.message || e).slice(0, 200) };
  }
}

/* ---------- Google Sheets copy + owner email via Apps Script ---------- */
const SHEETS_TIMEOUT_MS = 8000;
export function chicagoTime(d = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    }).formatToParts(d).map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
}

function safeDetail(detail, secret) {
  let s = String(detail || "");
  if (secret && s.includes(secret)) s = s.split(secret).join("[redacted]");
  return s.slice(0, 180);
}

function interpretSheet(status, text) {
  let body;
  try { body = JSON.parse(text); } catch { body = null; }
  const emailed = body?.emailed === true;
  const sheet = body?.sheet === true;
  const detail = [body?.error, body?.email_error, body?.crm_error, body?.detail].filter(Boolean).join(" ") || text;
  if (!(status >= 200 && status < 300) || !body || body.ok !== true) {
    return { ok: false, reason: `http_${status}`, detail: String(detail).slice(0, 300), emailed, sheet };
  }
  // A response with ok:true and no `sheet` field is the previous script: it only appended a row.
  return {
    ok: true,
    sheet: body.sheet !== false,
    emailed,
    duplicate: body.duplicate === true,
    detail: String(detail).slice(0, 300),
  };
}

function sheetPayload(lead, env, secret, notify) {
  const alert = buildOwnerAlert(lead, { LEAD_NOTIFY_TO: env.LEAD_NOTIFY_TO || "hello@repblaze.com" });
  return {
    secret,
    notify: notify !== false,
    alert: { to: alert.to, subject: alert.subject, text: alert.text },
    lead: {
      created_at: lead.created_at || chicagoTime(),
      name: lead.name,
      business_name: lead.business_name,
      phone: lead.phone,
      email: lead.email,
      source: lead.source,
      notes: lead.notes,
      audited_business: lead.audited_business,
      audit_score: lead.audit_score,
      medium: lead.medium,
      campaign: lead.campaign,
      content: lead.content,
      term: lead.term,
      landing_page: lead.landing_page,
      referrer: lead.referrer,
      consent_sms: lead.consent_sms,
      consent_email: lead.consent_email,
      status: lead.status || "new",
      session_id: lead.session_id,
    },
  };
}

async function postSheet(url, secret, lead, env, fetchImpl, notify) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), SHEETS_TIMEOUT_MS);
  try {
    const r = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" }, // Apps Script reads e.postData.contents
      redirect: "follow",
      signal: ctrl.signal,
      body: JSON.stringify(sheetPayload(lead, env, secret, notify)),
    });
    const text = (await r.text().catch(() => "")).slice(0, 500);
    const parsed = interpretSheet(r.status, text);
    parsed.detail = safeDetail(parsed.detail, secret);
    return parsed;
  } catch (e) {
    return {
      ok: false,
      reason: e?.name === "AbortError" ? "timeout" : "network",
      emailed: false,
      sheet: false,
      detail: safeDetail(e?.message || e, secret),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function copyLeadToSheet(lead, env, fetchImpl = fetch, { notify = true } = {}) {
  const url = env.SHEETS_WEBHOOK_URL;
  const secret = env.SHEETS_WEBHOOK_SECRET;
  if (!url || !secret) {
    const missing = [!url && "SHEETS_WEBHOOK_URL", !secret && "SHEETS_WEBHOOK_SECRET"].filter(Boolean).join(", ");
    return { ok: false, reason: "not_configured", detail: missing, emailed: false, sheet: false };
  }
  let last = { ok: false, reason: "error", emailed: false, sheet: false };
  for (let attempt = 1; attempt <= 2; attempt++) {
    last = await postSheet(url, secret, lead, env, fetchImpl, notify);
    const retry = attempt === 1 && (last.reason === "network" || /^http_5/.test(last.reason || ""));
    if (!retry) break;
  }
  return last;
}

const BACKFILL_SELECT = [
  "id", "name", "business_name", "phone", "email", "notes", "source", "medium", "campaign",
  "content", "term", "landing_page", "referrer", "audited_business", "audit_score",
  "consent_sms", "consent_email", "session_id", "status", "created_at",
  "owner_notified_at", "sheet_copied_at",
].join(",");

export async function markDelivery(sessionId, patch, env, fetchImpl = fetch, log = console) {
  const url = env.SUPABASE_URL?.replace(/\/+$/, "");
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key || !sessionId) return { ok: false, reason: "not_configured" };
  try {
    const r = await withTimeout(fetchImpl, `${url}/rest/v1/leads?session_id=eq.${encodeURIComponent(sessionId)}`, {
      method: "PATCH",
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        Prefer: "return=minimal",
      },
      body: JSON.stringify(patch),
    });
    if (r.ok) return { ok: true };
    const detail = safeDetail(await r.text().catch(() => ""), env.SHEETS_WEBHOOK_SECRET);
    log?.error?.("[lead] delivery flag failed:", r.status, detail);
    return { ok: false, reason: `http_${r.status}`, detail };
  } catch (e) {
    log?.error?.("[lead] delivery flag failed:", e?.name === "AbortError" ? "timeout" : "network");
    return { ok: false, reason: e?.name === "AbortError" ? "timeout" : "network" };
  }
}

function secretMatches(given, expected) {
  if (!expected) return false;
  const a = Buffer.from(String(given || ""));
  const b = Buffer.from(String(expected));
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export async function backfillLeads(env, fetchImpl = fetch, log = console) {
  const base = env.SUPABASE_URL?.replace(/\/+$/, "");
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!base || !key) return { ok: false, reason: "not_configured" };
  const q = new URL(`${base}/rest/v1/leads`);
  q.searchParams.set("select", BACKFILL_SELECT);
  q.searchParams.set("session_id", "not.is.null");
  q.searchParams.set("or", "(owner_notified_at.is.null,sheet_copied_at.is.null)");
  q.searchParams.set("order", "created_at.asc");
  q.searchParams.set("limit", "25");
  let rows;
  try {
    const r = await withTimeout(fetchImpl, q.toString(), {
      headers: { apikey: key, Authorization: `Bearer ${key}`, Accept: "application/json" },
    });
    const text = await r.text().catch(() => "");
    if (!r.ok) return { ok: false, reason: `http_${r.status}`, detail: safeDetail(text, env.SHEETS_WEBHOOK_SECRET) };
    rows = JSON.parse(text);
  } catch (e) {
    return { ok: false, reason: e?.name === "AbortError" ? "timeout" : "network" };
  }
  if (!Array.isArray(rows)) return { ok: false, reason: "bad_response" };

  const summary = { ok: true, checked: rows.length, notified: 0, sheeted: 0, failed: 0 };
  for (const row of rows) {
    const stamped = {
      ...row,
      created_at: row.created_at ? chicagoTime(new Date(row.created_at)) : chicagoTime(),
      status: row.status || "new",
    };
    const needEmail = !row.owner_notified_at;
    const needSheet = !row.sheet_copied_at;
    const resend = needEmail ? await notifyLead(stamped, env, fetchImpl) : { ok: true };
    let sheeted = { ok: !needSheet, emailed: false, sheet: !needSheet };
    if (needSheet || (needEmail && !resend.ok)) {
      sheeted = await copyLeadToSheet(stamped, env, fetchImpl, { notify: needEmail && !resend.ok });
    }
    const notified = Boolean(!needEmail || resend.ok || sheeted.emailed);
    const sheetOk = Boolean(!needSheet || sheeted.ok);
    if (needEmail && !resend.ok && !sheeted.emailed) log.error?.("[lead] email failed:", resend.reason, resend.detail || "");
    if (!sheetOk) log.error?.("[lead] sheets copy failed:", sheeted.reason, sheeted.detail || "", "session=" + (row.session_id || ""), "NEEDS BACKFILL");
    await markDelivery(row.session_id, {
      ...(notified && needEmail ? { owner_notified_at: new Date().toISOString() } : {}),
      ...(sheetOk && needSheet ? { sheet_copied_at: new Date().toISOString() } : {}),
      delivery_error: (!notified || !sheetOk)
        ? [`email:${notified ? "ok" : (resend.reason || "not_sent")}`, `sheet:${sheetOk ? "ok" : (sheeted.reason || "not_sent")}`].join("; ").slice(0, 300)
        : null,
    }, env, fetchImpl, log);
    if (notified) summary.notified++;
    if (sheetOk) summary.sheeted++;
    if (!notified || !sheetOk) summary.failed++;
  }
  return summary;
}

async function handleBackfill(req, res, { env, fetchImpl, log }) {
  if (!env.SHEETS_WEBHOOK_SECRET) return send(res, 503, { ok: false, error: "NOT_CONFIGURED" });
  if (!secretMatches(req.headers?.["x-repblaze-secret"], env.SHEETS_WEBHOOK_SECRET)) {
    return send(res, 401, { ok: false, error: "UNAUTHORIZED" });
  }
  const result = await backfillLeads(env, fetchImpl, log);
  if (!result.ok) {
    log.error?.("[lead] backfill failed:", result.reason, result.detail || "");
    return send(res, 502, { ok: false, error: "BACKFILL_FAILED" });
  }
  return send(res, 200, result);
}

/* ---------- request helpers ---------- */
const clientIp = (req) =>
  String(req.headers?.["x-forwarded-for"] || "").split(",")[0].trim() ||
  req.headers?.["x-real-ip"] ||
  req.socket?.remoteAddress ||
  "unknown";

function originAllowed(req, env) {
  const origin = req.headers?.origin;
  if (!origin) return true; // same-origin form posts / server-to-server
  try {
    const o = new URL(origin);
    const host = String(req.headers?.host || "");
    if (o.host === host) return true;
    if (/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(o.host)) return true;
    if (o.hostname === "repblaze.vercel.app" || /^repblaze(-[a-z0-9-]+)?\.vercel\.app$/.test(o.hostname)) return true;
    const extra = String(env.LEAD_ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
    return extra.includes(o.origin);
  } catch {
    return false;
  }
}

async function readBody(req) {
  if (req.body !== undefined && req.body !== null && req.body !== "") {
    if (typeof req.body === "string") return JSON.parse(req.body);
    if (Buffer.isBuffer(req.body)) return JSON.parse(req.body.toString("utf8"));
    return req.body;
  }
  // Raw Node request (local harness / dev middleware)
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error("too large"), { code: "TOO_LARGE" });
    chunks.push(c);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

const send = (res, status, obj) => {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(obj));
};

/* ---------- handler ---------- */
export async function handleLead(req, res, { env = process.env, fetchImpl = fetch, log = console } = {}) {
  if (req.method === "OPTIONS") { res.statusCode = 204; return res.end(); }
  if (req.method !== "POST") { res.setHeader("Allow", "POST, OPTIONS"); return send(res, 405, { ok: false, error: "METHOD_NOT_ALLOWED" }); }
  if (String(req.headers?.["x-repblaze-backfill"] || "") === "1") return handleBackfill(req, res, { env, fetchImpl, log });
  if (!originAllowed(req, env)) return send(res, 403, { ok: false, error: "FORBIDDEN_ORIGIN" });

  const type = String(req.headers?.["content-type"] || "");
  if (!type.includes("application/json")) return send(res, 415, { ok: false, error: "UNSUPPORTED_MEDIA_TYPE" });
  const len = Number(req.headers?.["content-length"] || 0);
  if (len > MAX_BODY_BYTES) return send(res, 413, { ok: false, error: "TOO_LARGE" });

  let body;
  try {
    body = await readBody(req);
  } catch (e) {
    return send(res, e?.code === "TOO_LARGE" ? 413 : 400, { ok: false, error: e?.code === "TOO_LARGE" ? "TOO_LARGE" : "INVALID_JSON" });
  }

  // Honeypot: real people never see or fill `website`. Pretend success, drop it.
  if (clean(body?.website, 200) || clean(body?.company_url, 200)) {
    log.warn?.("[lead] honeypot tripped; dropped");
    return send(res, 200, { ok: true });
  }

  if (rateLimited(clientIp(req))) {
    res.setHeader("Retry-After", "600");
    return send(res, 429, { ok: false, error: "RATE_LIMITED" });
  }

  const { lead, errors } = validateLead(body);
  if (errors) return send(res, 422, { ok: false, error: "VALIDATION", fields: errors });

  const stamped = { ...lead, created_at: chicagoTime(), status: lead.status || "new" };
  const [stored, resend] = await Promise.all([storeLead(lead, env, fetchImpl), notifyLead(stamped, env, fetchImpl)]);

  if (!stored.ok) log.error?.("[lead] storage failed:", stored.reason, stored.detail || "");

  // A duplicate session_id still goes to the webhook. The script dedupes the row and finishes a missed email.
  let sheeted = { ok: false, reason: "not_attempted", emailed: false, sheet: false };
  if (stored.ok) {
    try { sheeted = await copyLeadToSheet(stamped, env, fetchImpl, { notify: !resend.ok }); }
    catch { sheeted = { ok: false, reason: "error", emailed: false, sheet: false }; }
    if (!sheeted.ok) {
      log.error?.("[lead] sheets copy failed:", sheeted.reason, sheeted.detail || "", "session=" + (lead.session_id || ""), "NEEDS BACKFILL");
    }
  }

  const notified = Boolean(resend.ok || sheeted.emailed);
  if (!resend.ok && !sheeted.emailed) log.error?.("[lead] email failed:", resend.reason, resend.detail || "");
  if (stored.ok && !notified) {
    log.error?.("[lead] owner email not sent NEEDS BACKFILL session=" + (lead.session_id || ""));
  }
  if (stored.ok && lead.session_id) {
    const deliveryError = [
      !notified ? `email:${resend.reason || "not_sent"}` : "",
      !sheeted.ok ? `sheet:${sheeted.reason || "not_sent"}` : "",
    ].filter(Boolean).join("; ").slice(0, 300);
    await markDelivery(lead.session_id, {
      ...(notified ? { owner_notified_at: new Date().toISOString() } : {}),
      ...(sheeted.ok ? { sheet_copied_at: new Date().toISOString() } : {}),
      delivery_error: deliveryError || null,
    }, env, fetchImpl, log);
  }

  if (stored.ok || notified) {
    return send(res, 200, { ok: true, stored: stored.ok, notified });
  }

  // Both channels down: keep a last-resort copy in the function log so the lead can be recovered.
  log.error?.("[lead] BOTH CHANNELS FAILED — unsaved lead follows:", JSON.stringify(lead));
  return send(res, 502, { ok: false, error: "DELIVERY_FAILED" });
}

export default function handler(req, res) {
  return handleLead(req, res);
}
