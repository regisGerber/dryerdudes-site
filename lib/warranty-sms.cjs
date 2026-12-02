const { randomUUID } = require('node:crypto');
const { sendSmsTwilio } = require('../api/_twilio.js');

const MAX_ATTEMPTS = 3;
const TIMEOUT_MS = 8000;
const LEASE_MS = 10 * 60 * 1000;
const CHECK_MS = 5 * 60 * 1000;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const MESSAGE_SID = /^(?:SM|MM)[a-f0-9]{32}$/i;
const RETRYABLE_CODES = new Set([30001, 30003, 30008]);
const PROVIDER_STATUSES = new Set(['accepted', 'scheduled', 'queued', 'sending', 'sent', 'delivered', 'undelivered', 'failed', 'canceled']);
const iso = (offset = 0) => new Date(Date.now() + offset).toISOString();

function safeError(code, status) {
  const error = new Error(code);
  error.code = code;
  if (status) error.status = status;
  return error;
}

function env(name) {
  const value = String(process.env[name] || '').trim();
  if (!value) throw safeError('SMS_CONFIGURATION_MISSING');
  return value;
}

function numericCode(value) {
  return /^\d{4,6}$/.test(String(value || '')) ? Number(value) : null;
}

function errorCode(error) {
  const code = numericCode(error?.code);
  if (code) return `TWILIO_${code}`;
  const ownCodes = new Set(['SMS_CONFIGURATION_MISSING', 'TICKET_NOT_FOUND', 'ALERT_DATABASE_ERROR', 'PROVIDER_RESPONSE_INVALID']);
  if (ownCodes.has(error?.code)) return error.code;
  const status = Number(error?.status);
  return status >= 400 && status <= 599 ? `TWILIO_HTTP_${status}` : 'SMS_TRANSPORT_ERROR';
}

function canRetry(error) {
  if (['SMS_CONFIGURATION_MISSING', 'TICKET_NOT_FOUND', 'PROVIDER_RESPONSE_INVALID'].includes(error?.code)) return false;
  const code = numericCode(error?.code);
  if (code && RETRYABLE_CODES.has(code)) return true;
  const status = Number(error?.status);
  if (status) return status === 429 || status >= 500;
  return !code;
}

function providerStatus(value) {
  const status = String(value || '').toLowerCase();
  return PROVIDER_STATUSES.has(status) ? status : 'unknown';
}

async function database(table, filters, { method = 'GET', body } = {}) {
  const url = new URL(`${env('SUPABASE_URL').replace(/\/$/, '')}/rest/v1/${table}`);
  for (const [key, value] of Object.entries(filters || {})) url.searchParams.set(key, String(value));
  const role = env('SUPABASE_SERVICE_ROLE_KEY');
  try {
    const response = await fetch(url.toString(), {
      method,
      headers: { apikey: role, Authorization: `Bearer ${role}`, 'Content-Type': 'application/json', Accept: 'application/json', Prefer: 'return=representation' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    if (!response.ok) throw safeError('ALERT_DATABASE_ERROR');
    const rows = await response.json();
    if (!Array.isArray(rows)) throw safeError('ALERT_DATABASE_ERROR');
    return rows;
  } catch {
    throw safeError('ALERT_DATABASE_ERROR');
  }
}

function oneLine(value, limit) {
  const text = String(value || '').replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim();
  return text.length > limit ? `${text.slice(0, limit - 3)}...` : text;
}

function buildWarrantyMessage(ticket) {
  const request = ticket.booking_requests || {};
  const question = String(ticket.question || '');
  const issue = question.match(/What is happening now:\s*([\s\S]*?)(?:\r?\n\s*Customer acknowledged:|$)/i)?.[1] || question.replace(/^\s*WARRANTY REVIEW REQUEST\s*/i, '');
  return [
    'Dryer Dudes warranty request',
    ticket.job_ref ? `Job: ${oneLine(ticket.job_ref, 32)}` : '',
    ticket.customer_name || request.name ? `Customer: ${oneLine(ticket.customer_name || request.name, 70)}` : '',
    request.phone ? `Phone: ${oneLine(request.phone, 30)}` : '',
    issue.trim() ? `Issue: ${oneLine(issue, 240)}` : '',
    'Review: https://www.dryerdudes.com/admin.html'
  ].filter(Boolean).join('\n');
}

function senderConfig() {
  // A request or ticket can never choose its SMS recipient.
  const to = env('NEW_BOOKING_ALERT_PHONE');
  env('TWILIO_ACCOUNT_SID');
  env('TWILIO_AUTH_TOKEN');
  env('TWILIO_FROM_NUMBER');
  return to;
}

async function sendOwnerMessage(body) {
  const to = senderConfig();
  try {
    const result = await sendSmsTwilio({ to, body, timeoutMs: TIMEOUT_MS });
    if (!MESSAGE_SID.test(String(result?.sid || ''))) throw safeError('PROVIDER_RESPONSE_INVALID');
    return { sid: result.sid, status: providerStatus(result.status), errorCode: numericCode(result.error_code) };
  } catch (error) {
    const clean = safeError(errorCode(error), Number(error?.status) || undefined);
    clean.retryable = canRetry(error);
    throw clean;
  }
}

async function getDeliveryStatus(sid) {
  if (!MESSAGE_SID.test(String(sid || ''))) throw safeError('INVALID_MESSAGE_SID', 400);
  const account = env('TWILIO_ACCOUNT_SID');
  const token = env('TWILIO_AUTH_TOKEN');
  try {
    const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(account)}/Messages/${sid}.json`, {
      headers: { Authorization: `Basic ${Buffer.from(`${account}:${token}`).toString('base64')}` },
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) throw safeError(numericCode(data?.code) || 'SMS_TRANSPORT_ERROR', response.status);
    if (data?.sid !== sid) throw safeError('PROVIDER_RESPONSE_INVALID');
    return { sid, status: providerStatus(data.status), errorCode: numericCode(data.error_code) };
  } catch (error) {
    throw safeError(errorCode(error), Number(error?.status) || undefined);
  }
}

function leaseFilters(row) {
  return { help_request_id: `eq.${row.help_request_id}`, status: `eq.${row.status}`, lock_token: row.lock_token ? `eq.${row.lock_token}` : 'is.null' };
}

async function finish(row, patch) {
  const body = { ...patch, locked_at: null, lock_token: null, updated_at: iso() };
  // Retrying this CAS update cannot send another SMS. In particular, retain the
  // provider SID after acceptance even if the first database response is lost.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const rows = await database('warranty_sms_alerts', leaseFilters(row), { method: 'PATCH', body });
      if (rows.length) return true;
      const current = await database('warranty_sms_alerts', { help_request_id: `eq.${row.help_request_id}`, select: 'status,twilio_sid', limit: 1 });
      return !!current[0] && current[0].status === patch.status && (!patch.twilio_sid || current[0].twilio_sid === patch.twilio_sid);
    } catch {
      if (attempt === 1) return false;
    }
  }
  return false;
}

function failurePatch(attempts, code, retryable) {
  return {
    status: retryable && attempts < MAX_ATTEMPTS ? 'pending' : 'failed',
    next_attempt_at: iso(attempts < 2 ? CHECK_MS : 15 * 60 * 1000),
    last_error_code: code
  };
}

function providerPatch(row, result) {
  const patch = { twilio_sid: result.sid, provider_status: result.status, last_error_code: result.errorCode ? `TWILIO_${result.errorCode}` : null, next_attempt_at: iso(CHECK_MS), status: 'queued' };
  if (result.status === 'delivered') Object.assign(patch, { status: 'delivered', delivered_at: iso() });
  if (['failed', 'undelivered', 'canceled'].includes(result.status)) {
    Object.assign(patch, failurePatch(row.attempts, patch.last_error_code || 'SMS_DELIVERY_FAILED', result.status !== 'canceled' && RETRYABLE_CODES.has(result.errorCode)));
  }
  return patch;
}

async function attemptDelivery(row) {
  const stale = row.status === 'sending' && Date.parse(row.locked_at) <= Date.now() - LEASE_MS;
  const ready = row.status === 'pending' && Date.parse(row.next_attempt_at) <= Date.now();
  if (!stale && !ready) return { help_request_id: row.help_request_id, status: 'skipped' };

  // A known provider acceptance must never be retried just because a lease aged.
  if (stale && row.twilio_sid) {
    const recorded = await finish(row, { status: 'queued', next_attempt_at: iso(), last_error_code: null });
    return { help_request_id: row.help_request_id, status: 'queued', recorded };
  }
  if (row.attempts >= MAX_ATTEMPTS) {
    const recorded = await finish(row, { status: 'failed', last_error_code: 'SEND_ATTEMPTS_EXHAUSTED' });
    return { help_request_id: row.help_request_id, status: 'failed', recorded };
  }
  const filter = { ...leaseFilters(row), attempts: `eq.${row.attempts}` };
  if (stale) filter.locked_at = `lte.${iso(-LEASE_MS)}`;
  else filter.next_attempt_at = `lte.${iso()}`;
  const claimed = await database('warranty_sms_alerts', filter, { method: 'PATCH', body: {
    status: 'sending', attempts: row.attempts + 1, locked_at: iso(), lock_token: randomUUID(), updated_at: iso(), twilio_sid: null, provider_status: null, last_error_code: null
  } });
  if (!claimed.length) return { help_request_id: row.help_request_id, status: 'skipped' };
  const lease = claimed[0];
  let result;
  try {
    const tickets = await database('job_help_requests', { id: `eq.${row.help_request_id}`, select: 'id,job_ref,customer_name,question,booking_requests:request_id(name,phone)', limit: 1 });
    if (!tickets[0]) throw safeError('TICKET_NOT_FOUND');
    result = await sendOwnerMessage(buildWarrantyMessage(tickets[0]));
  } catch (error) {
    const code = error.code && /^[A-Z0-9_]+$/.test(String(error.code)) ? String(error.code) : errorCode(error);
    const patch = failurePatch(lease.attempts, code, error.retryable ?? canRetry(error));
    const recorded = await finish(lease, patch);
    return { help_request_id: row.help_request_id, status: patch.status, recorded, error_code: code };
  }
  const patch = providerPatch(lease, result);
  const recorded = await finish(lease, patch);
  // No further send is attempted here, even when persistence failed. A stale
  // lease without a saved SID is inherently ambiguous and may duplicate later.
  return { help_request_id: row.help_request_id, status: patch.status, sid: result.sid, recorded };
}

async function checkDelivery(row) {
  const claimed = await database('warranty_sms_alerts', { ...leaseFilters(row), next_attempt_at: `lte.${iso()}` }, { method: 'PATCH', body: {
    lock_token: randomUUID(), locked_at: iso(), next_attempt_at: iso(LEASE_MS), updated_at: iso()
  } });
  if (!claimed.length) return { help_request_id: row.help_request_id, status: 'skipped' };
  const lease = claimed[0];
  let patch;
  try {
    patch = providerPatch(lease, await getDeliveryStatus(lease.twilio_sid));
  } catch (error) {
    // A failed lookup is not evidence that an accepted message needs resending.
    patch = { status: 'queued', next_attempt_at: iso(CHECK_MS), last_error_code: error.code || 'SMS_STATUS_UNAVAILABLE' };
  }
  const recorded = await finish(lease, patch);
  return { help_request_id: row.help_request_id, status: patch.status, recorded, checked: true };
}

async function deliverWarrantyAlert(helpRequestId) {
  if (!UUID.test(String(helpRequestId || ''))) throw safeError('INVALID_HELP_REQUEST_ID', 400);
  const rows = await database('warranty_sms_alerts', { help_request_id: `eq.${helpRequestId}`, select: '*', limit: 1 });
  if (!rows.length) return { help_request_id: helpRequestId, status: 'skipped' };
  return attemptDelivery(rows[0]);
}

async function processWarrantyAlerts() {
  const startedAt = Date.now();
  const withinBudget = () => Date.now() - startedAt < 45000;
  const ready = await database('warranty_sms_alerts', {
    select: '*', or: `(and(status.eq.pending,next_attempt_at.lte.${iso()}),and(status.eq.sending,locked_at.lte.${iso(-LEASE_MS)}))`, order: 'created_at.asc', limit: 5
  });
  const results = [];
  for (const row of ready.slice(0, 5)) {
    if (!withinBudget()) break;
    try { results.push(await attemptDelivery(row)); }
    catch { results.push({ help_request_id: row.help_request_id, status: 'error', error_code: 'ALERT_DATABASE_ERROR' }); }
  }
  if (results.length < 5 && withinBudget()) {
    const queued = await database('warranty_sms_alerts', { select: '*', status: 'eq.queued', next_attempt_at: `lte.${iso()}`, order: 'next_attempt_at.asc', limit: 5 - results.length });
    for (const row of queued.slice(0, 5 - results.length)) {
      if (!withinBudget()) break;
      try { results.push(await checkDelivery(row)); }
      catch { results.push({ help_request_id: row.help_request_id, status: 'error', error_code: 'ALERT_DATABASE_ERROR' }); }
    }
  }
  return { processed: results.length, results };
}

async function sendTestAlert() {
  return sendOwnerMessage('TEST - Dryer Dudes warranty text alerts\nThis is a setup test, not a customer ticket.\nReview: https://www.dryerdudes.com/admin.html');
}

module.exports = { deliverWarrantyAlert, processWarrantyAlerts, sendTestAlert, getDeliveryStatus, buildWarrantyMessage };
