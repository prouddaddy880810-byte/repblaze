/**
 * RepBlaze lead webhook.
 * Bound or standalone Apps Script. Writes the intake row, mirrors a mapped row
 * onto the Sales CRM, and emails hello@repblaze.com from the script owner's Gmail.
 *
 * Deploy as a new VERSION of the existing web app (Deploy > Manage deployments >
 * Edit > Version: New version). That keeps the URL already stored in Vercel.
 * Execute as: Me. Who has access: Anyone.
 *
 * Script property (Project Settings > Script properties):
 *   SHEETS_WEBHOOK_SECRET = same value as the Vercel env var
 * Optional:
 *   LEAD_NOTIFY_TO = override recipient (default hello@repblaze.com)
 *
 * Field mapping, Leads tab (RepBlaze Leads spreadsheet), keyed by session_id:
 *   created_at (America/Chicago), name, business_name, phone, email, source,
 *   notes, audited_business, audit_score, medium, campaign, consent_sms,
 *   consent_email, status, session_id, landing_page, referrer, content, term,
 *   owner_notified
 *
 * Field mapping, Sales CRM Pipeline tab, keyed by Lead ID = session_id:
 *   Business            business_name (or name)
 *   Contact name        name
 *   Phone               phone
 *   Email               email
 *   Stage               New
 *   Notes               what they asked for, plus audit context
 *   Source              Website form
 *   Added               the Chicago date
 *   Lead ID             session_id
 *   Status spam, or a business name containing "DO NOT CONTACT", stays on the
 *   Leads tab only and is not added to the pipeline.
 */
var LEADS_SPREADSHEET_ID = '1CMFJTae3y9XvGz_WXAxvJ11nwH166_qWQZAOta9xB8w';
var CRM_SPREADSHEET_ID = '1l74XL_fWVFLEro6Z25UxAxTkzHNv3eNBYvJ81y39FHY';
var DEFAULT_NOTIFY_TO = 'hello@repblaze.com';

var LEAD_COLUMNS = [
  { key: 'created_at', header: 'created_at (America/Chicago)' },
  { key: 'name', header: 'name' },
  { key: 'business_name', header: 'business_name' },
  { key: 'phone', header: 'phone' },
  { key: 'email', header: 'email' },
  { key: 'source', header: 'source' },
  { key: 'notes', header: 'notes' },
  { key: 'audited_business', header: 'audited_business' },
  { key: 'audit_score', header: 'audit_score' },
  { key: 'medium', header: 'medium' },
  { key: 'campaign', header: 'campaign' },
  { key: 'consent_sms', header: 'consent_sms' },
  { key: 'consent_email', header: 'consent_email' },
  { key: 'status', header: 'status' },
  { key: 'session_id', header: 'session_id' },
  { key: 'landing_page', header: 'landing_page' },
  { key: 'referrer', header: 'referrer' },
  { key: 'content', header: 'content' },
  { key: 'term', header: 'term' },
  { key: 'owner_notified', header: 'owner_notified' },
];

function doGet() {
  return json_({ ok: true, service: 'repblaze-leads' });
}

function doPost(e) {
  try {
    var body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    var expected = PropertiesService.getScriptProperties().getProperty('SHEETS_WEBHOOK_SECRET');
    if (!expected || body.secret !== expected) return json_({ ok: false, error: 'unauthorized' });

    var lead = body.lead || {};
    var lock = LockService.getScriptLock();
    lock.waitLock(20000);
    try {
      return json_(saveAndNotify_(lead, body));
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    return json_({ ok: false, error: 'server_error', detail: String(err && err.message || err).slice(0, 180) });
  }
}

function saveAndNotify_(lead, body) {
  var leadsBook = SpreadsheetApp.openById(LEADS_SPREADSHEET_ID);
  var sheet = leadsBook.getSheetByName('Leads') || leadsBook.insertSheet('Leads');
  var headers = ensureHeaders_(sheet, LEAD_COLUMNS);
  var sessionId = lead.session_id ? String(lead.session_id) : '';
  var existing = sessionId ? findRow_(sheet, headers, 'session_id', sessionId) : 0;
  var duplicate = existing > 0;
  if (!duplicate) {
    appendMapped_(sheet, headers, leadValues_(lead, 'no'));
    existing = sessionId ? findRow_(sheet, headers, 'session_id', sessionId) : sheet.getLastRow();
  }

  var crm = mirrorPipeline_(lead, sessionId);
  var emailed = false;
  var emailError = '';
  var already = existing ? readCell_(sheet, existing, headers, 'owner_notified') === 'yes' : false;
  if (already) {
    emailed = true;
  } else if (body.notify === false) {
    emailed = true;
    if (existing) writeCell_(sheet, existing, headers, 'owner_notified', 'yes');
  } else {
    var send = sendOwnerEmail_(lead, body.alert || {});
    emailed = send.ok;
    emailError = send.error || '';
    if (existing) writeCell_(sheet, existing, headers, 'owner_notified', emailed ? 'yes' : 'no');
  }

  var out = {
    ok: crm.ok || crm.skipped,
    sheet: true,
    crm: Boolean(crm.ok),
    crm_skipped: Boolean(crm.skipped),
    emailed: emailed,
    duplicate: duplicate,
  };
  if (emailError) out.email_error = emailError;
  if (crm.error) out.crm_error = crm.error;
  return out;
}

function leadValues_(lead, notified) {
  var values = {};
  for (var i = 0; i < LEAD_COLUMNS.length; i++) values[LEAD_COLUMNS[i].key] = lead[LEAD_COLUMNS[i].key];
  values.owner_notified = notified;
  if (values.status === undefined || values.status === null || values.status === '') values.status = 'new';
  return values;
}

function mirrorPipeline_(lead, sessionId) {
  var status = String(lead.status || 'new');
  var business = String(lead.business_name || '');
  if (status === 'spam' || /do not contact/i.test(business)) return { ok: false, skipped: true };
  try {
    var sheet = SpreadsheetApp.openById(CRM_SPREADSHEET_ID).getSheetByName('Pipeline');
    if (!sheet) return { ok: false, skipped: false, error: 'pipeline_tab_missing' };
    var headers = headerMap_(sheet.getRange(1, 1, 1, Math.max(sheet.getLastColumn(), 1)).getValues()[0]);
    if (sessionId && headers['lead id'] && findRow_(sheet, headers, 'lead id', sessionId)) {
      return { ok: true, skipped: false };
    }
    var asked = lead.notes ? String(lead.notes) : '';
    var audit = lead.audited_business ? ('Audit: ' + lead.audited_business + (lead.audit_score != null && lead.audit_score !== '' ? ' (' + lead.audit_score + '/100)' : '')) : '';
    var notes = [asked, audit, sessionId ? ('Submission ID: ' + sessionId) : ''].filter(function (s) { return s; }).join('\n');
    var added = lead.created_at ? String(lead.created_at).slice(0, 10) : '';
    var row = {};
    row['business'] = lead.business_name || lead.name || '';
    row['contact name'] = lead.name || '';
    row['phone'] = lead.phone || '';
    row['email'] = lead.email || '';
    row['stage'] = 'New';
    row['notes'] = notes;
    row['source'] = 'Website form';
    row['added'] = added;
    row['lead id'] = sessionId;
    appendByHeader_(sheet, headers, row);
    return { ok: true, skipped: false };
  } catch (err) {
    return { ok: false, skipped: false, error: String(err && err.message || err).slice(0, 180) };
  }
}

function sendOwnerEmail_(lead, alert) {
  try {
    var props = PropertiesService.getScriptProperties();
    var to = alert.to || props.getProperty('LEAD_NOTIFY_TO') || DEFAULT_NOTIFY_TO;
    var who = lead.business_name ? (lead.name + ' (' + lead.business_name + ')') : (lead.name || 'New lead');
    var test = String(lead.status || '') === 'spam' || /do not contact/i.test(String(lead.business_name || ''));
    var subject = alert.subject || ((test ? '[TEST] ' : '') + 'New RepBlaze lead: ' + who);
    var text = alert.text || fallbackAlertText_(lead);
    MailApp.sendEmail(String(to), String(subject).slice(0, 200), String(text));
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err).slice(0, 180) };
  }
}

function fallbackAlertText_(lead) {
  return [
    'New RepBlaze lead',
    '',
    'Business: ' + (lead.business_name || ''),
    'Name: ' + (lead.name || ''),
    'Phone: ' + (lead.phone || ''),
    'Email: ' + (lead.email || ''),
    'What they asked for: ' + (lead.notes || '(no notes)'),
    'Received: ' + (lead.created_at || '') + ' America/Chicago',
    'Submission ID: ' + (lead.session_id || ''),
  ].join('\n');
}

function ensureHeaders_(sheet, columns) {
  if (sheet.getLastRow() === 0) {
    var fresh = columns.map(function (c) { return c.header; });
    sheet.appendRow(fresh);
    return headerMap_(fresh);
  }
  var width = Math.max(sheet.getLastColumn(), 1);
  var current = sheet.getRange(1, 1, 1, width).getValues()[0];
  while (current.length && !String(current[current.length - 1] || '').trim()) current.pop();
  var headers = headerMap_(current);
  var missing = [];
  var col = current.length;
  for (var i = 0; i < columns.length; i++) {
    var key = columns[i].key;
    var header = String(columns[i].header).toLowerCase();
    if (!headers[key] && !headers[header]) {
      col++;
      missing.push(columns[i].header);
      headers[key] = col;
      headers[header] = col;
    }
  }
  if (missing.length) {
    sheet.getRange(1, current.length + 1, 1, missing.length).setValues([missing]);
    SpreadsheetApp.flush();
  }
  return headers;
}

function headerMap_(cells) {
  var map = {};
  for (var i = 0; i < cells.length; i++) {
    var raw = String(cells[i] || '').trim();
    if (!raw) continue;
    var lower = raw.toLowerCase();
    map[lower] = i + 1;
    var key = lower.split(' ')[0];
    if (!map[key]) map[key] = i + 1;
  }
  return map;
}

function appendMapped_(sheet, headers, values) {
  appendByHeader_(sheet, headers, values);
}

function appendByHeader_(sheet, headers, values) {
  var width = sheet.getLastColumn();
  for (var name in headers) {
    if (headers[name] > width) width = headers[name];
  }
  var row = [];
  for (var c = 1; c <= width; c++) row.push('');
  for (var key in values) {
    if (!Object.prototype.hasOwnProperty.call(values, key)) continue;
    var col = headers[String(key).toLowerCase()];
    if (!col || col > width) continue;
    row[col - 1] = safeCell_(values[key]);
  }
  sheet.appendRow(row);
}

function findRow_(sheet, headers, key, value) {
  var col = headers[String(key).toLowerCase()];
  if (!col || sheet.getLastRow() < 2 || !value) return 0;
  var rows = sheet.getRange(2, col, sheet.getLastRow() - 1, 1).getValues();
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i][0]) === String(value)) return i + 2;
  }
  return 0;
}

function readCell_(sheet, row, headers, key) {
  var col = headers[String(key).toLowerCase()];
  if (!col) return '';
  return String(sheet.getRange(row, col).getValue() || '');
}

function writeCell_(sheet, row, headers, key, value) {
  var col = headers[String(key).toLowerCase()];
  if (!col) return;
  sheet.getRange(row, col).setValue(safeCell_(value));
}

function safeCell_(value) {
  if (value === null || value === undefined) return '';
  var v = String(value);
  return /^[=+\-@]/.test(v) ? "'" + v : v;
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
