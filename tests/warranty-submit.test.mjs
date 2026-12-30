import test from 'node:test';
import assert from 'node:assert/strict';
import handler from '../api/job-help-submit-question.js';
import worker from '../api/send-warranty-alerts.js';
import sms from '../lib/warranty-sms.cjs';
import followups from '../api/send-unbooked-followups.js';

const booking = { id: 'booking-id', request_id: 'request-id', job_ref: 'DD-123456' };
const customer = { id: 'request-id', name: 'Test Customer', email: 'customer@example.com', phone: '5415550100' };
const input = { job_ref: 'DD-123456', email: customer.email, question: 'WARRANTY REVIEW REQUEST\n\nWhat is happening now:\nNo heat', predicted_answer_key: 'warranty' };
const response = (data, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(data) });

async function submission(body = input, options = {}) {
  const previousFetch = global.fetch;
  const previousSend = sms.deliverWarrantyAlert;
  const previousError = console.error;
  const previousEnv = { SUPABASE_URL: process.env.SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY };
  process.env.SUPABASE_URL = 'https://test.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
  const calls = [];
  const result = {};
  sms.deliverWarrantyAlert = async id => {
    calls.push(['sms', id]);
    if (options.send) return options.send();
    return { status: 'queued' };
  };
  console.error = () => {};
  global.fetch = async (url, opts = {}) => {
    if (url.includes('/bookings?')) return response(options.noBooking ? [] : [booking]);
    if (url.includes('/booking_requests?')) return response([customer]);
    if (url.endsWith('/job_help_requests')) {
      calls.push(['save', JSON.parse(opts.body)[0]]);
      return response([{ id: 'help-id' }], options.insertFailure ? 500 : 201);
    }
    if (url.endsWith('/booking_customer_actions')) { calls.push(['audit']); return response([]); }
    throw Error('Unexpected request');
  };
  const res = { setHeader() {}, status(code) { result.status = code; return this; }, json(data) { result.data = data; calls.push(['response']); return this; } };
  try {
    await handler({ method: options.method || 'POST', body }, res);
    return { ...result, calls };
  } finally {
    global.fetch = previousFetch;
    sms.deliverWarrantyAlert = previousSend;
    console.error = previousError;
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}

test('warranty submission saves before one awaited owner alert, then returns normal customer success', async () => {
  let finished = false;
  const result = await submission(input, { send: async () => { await Promise.resolve(); finished = true; } });
  assert.equal(result.status, 200);
  assert.equal(result.data.request_id, 'help-id');
  assert.equal(finished, true);
  assert.deepEqual(result.calls.map(call => call[0]), ['save', 'sms', 'audit', 'response']);
  assert.deepEqual(result.calls.find(call => call[0] === 'sms'), ['sms', 'help-id']);
  assert.equal(result.data.owner_phone, undefined);
});

test('ordinary help questions are paused before saving or texting', async () => {
  const result = await submission({ ...input, question: 'What time will you arrive?', predicted_answer_key: 'arrival_window' });
  assert.equal(result.status, 403);
  assert.equal(result.data.code, 'warranty_only');
  assert.deepEqual(result.calls, [['response']]);
});

test('legacy warranty marker and mixed-case warranty key trigger the same path', async () => {
  for (const body of [{ ...input, predicted_answer_key: '' }, { ...input, question: 'The dryer stopped heating.', predicted_answer_key: '  WARRANTY  ' }]) {
    const result = await submission(body);
    assert.equal(result.status, 200);
    assert.equal(result.calls.filter(call => call[0] === 'sms').length, 1);
  }
});

test('bad email, unknown booking, invalid question and method cannot save or text', async () => {
  for (const [body, options, expected] of [[{ ...input, email: 'wrong@example.com' }, {}, 404], [input, { noBooking: true }, 404], [{ ...input, question: '' }, {}, 400], [input, { method: 'GET' }, 405]]) {
    const result = await submission(body, options);
    assert.equal(result.status, expected);
    assert(!result.calls.some(call => ['save', 'sms'].includes(call[0])));
  }
});

test('failed ticket insert never sends an alert', async () => {
  const result = await submission(input, { insertFailure: true });
  assert.equal(result.status, 500);
  assert(!result.calls.some(call => call[0] === 'sms'));
});

test('notification errors preserve a saved warranty ticket and customer success', async () => {
  const result = await submission(input, { send: () => { throw Error('Temporary provider outage'); } });
  assert.equal(result.status, 200);
  assert.equal(result.data.ok, true);
  assert.equal(result.data.request_id, 'help-id');
  assert(!JSON.stringify(result.data).includes('provider'));
});

test('caller-supplied recipients and notification text never enter the owner notification call', async () => {
  const result = await submission({ ...input, to: '+15555550199', NEW_BOOKING_ALERT_PHONE: '+15555550199', message: 'Injected text' });
  assert.deepEqual(result.calls.find(call => call[0] === 'sms'), ['sms', 'help-id']);
  assert.equal(result.calls.find(call => call[0] === 'save')[1].to, undefined);
});

async function runWorker({ method = 'GET', body = {}, authorization, secret = 'test-cron-secret' } = {}) {
  const previous = process.env.CRON_SECRET;
  if (secret === undefined || secret === null) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = secret;
  const original = { processWarrantyAlerts: sms.processWarrantyAlerts, sendTestAlert: sms.sendTestAlert, getDeliveryStatus: sms.getDeliveryStatus };
  const calls = [];
  sms.processWarrantyAlerts = async () => { calls.push(['process']); return []; };
  sms.sendTestAlert = async (...args) => { calls.push(['test', ...args]); return { sid: 'SM' + 'a'.repeat(32), status: 'queued' }; };
  sms.getDeliveryStatus = async (...args) => { calls.push(['status', ...args]); return { sid: args[0], status: 'delivered' }; };
  const result = { headers: {} };
  const res = { setHeader(k, v) { result.headers[k] = v; }, status(code) { result.status = code; return this; }, json(data) { result.data = data; return this; } };
  try {
    await worker({ method, body, headers: { authorization } }, res);
    return { ...result, calls };
  } finally {
    Object.assign(sms, original);
    if (previous === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = previous;
  }
}

test('warranty worker fails closed without the correct cron bearer token', async () => {
  for (const options of [{}, { authorization: 'Bearer wrong' }, { secret: null, authorization: 'Bearer test-cron-secret' }]) {
    const result = await runWorker(options);
    assert.equal(result.status, 401);
    assert.deepEqual(result.calls, []);
  }
});

test('authorized GET processes the queue, and POST test cannot override recipient or message', async () => {
  const authorization = 'Bearer test-cron-secret';
  const clock = Date.now;
  try {
    for (const [date, noonUTC] of [['2026-12-31',20], ['2027-03-14',19], ['2027-07-01',19], ['2027-11-07',20]]) {
      for (const hour of [19, 20]) {
        Date.now = () => Date.parse(date + 'T' + hour + ':00:30Z');
        const cron = await runWorker({ authorization });
        assert.equal(cron.status, 200);
        assert.deepEqual(cron.calls, hour === noonUTC ? [['process']] : []);
      }
    }
  } finally { Date.now = clock; }
  const diagnostic = await runWorker({ method: 'POST', authorization, body: { action: 'test', to: '+15555550199', text: 'Injected' } });
  assert.equal(diagnostic.status, 200);
  assert.deepEqual(diagnostic.calls, [['test']]);
  assert.equal(diagnostic.headers['Cache-Control'], 'no-store');
});

test('authorized status check only accepts a Twilio message SID and never sends', async () => {
  const authorization = 'Bearer test-cron-secret';
  const sid = 'SM' + 'a'.repeat(32);
  const valid = await runWorker({ method: 'POST', authorization, body: { action: 'test-status', sid } });
  assert.equal(valid.status, 200);
  assert.deepEqual(valid.calls, [['status', sid]]);
  const invalid = await runWorker({ method: 'POST', authorization, body: { action: 'test-status', sid: '../Accounts' } });
  assert.equal(invalid.status, 400);
  assert.deepEqual(invalid.calls, []);
  assert.equal((await runWorker({ method: 'DELETE', authorization })).status, 405);
});

test('existing followup cron accepts the Vercel bearer token when CRON_SECRET is configured', async () => {
  const oldFetch = global.fetch;
  const names = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'CRON_SECRET', 'FOLLOWUP_SECRET'];
  const previous = Object.fromEntries(names.map(name => [name, process.env[name]]));
  Object.assign(process.env, { SUPABASE_URL: 'https://test.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'test-key', CRON_SECRET: 'test-cron-secret' });
  delete process.env.FOLLOWUP_SECRET;
  let requests = 0;
  global.fetch = async url => { assert(String(url).includes('/booking_requests?')); requests++; return response([]); };
  const result = {};
  const res = { setHeader() {}, status(code) { result.status = code; return this; }, json(data) { result.data = data; return this; } };
  try {
    await followups({ method: 'GET', headers: { authorization: 'Bearer test-cron-secret', host: 'www.dryerdudes.com' }, query: { dry_run: '1' } }, res);
    assert.equal(result.status, 200);
    assert.equal(requests, 1);
  } finally {
    global.fetch = oldFetch;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
