const test = require('node:test');
const assert = require('node:assert/strict');
const { deliverWarrantyAlert, processWarrantyAlerts, sendTestAlert, getDeliveryStatus, buildWarrantyMessage } = require('../lib/warranty-sms.cjs');

const ID = '10000000-0000-4000-8000-000000000001';
const SID = 'SM' + '1'.repeat(32);
const PAST = '2026-01-01T00:00:00.000Z';
const future = () => new Date(Date.now() + 3600000).toISOString();
const response = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data, text: async () => JSON.stringify(data) });
const clone = value => JSON.parse(JSON.stringify(value));
const row = (patch = {}) => ({ help_request_id: ID, status: 'pending', attempts: 0, next_attempt_at: PAST, locked_at: null, lock_token: null, twilio_sid: null, provider_status: null, last_error_code: null, created_at: PAST, updated_at: PAST, delivered_at: null, ...patch });
const ticket = (id = ID) => ({ id, job_ref: 'DD-123456', customer_name: 'Test Customer', question: 'WARRANTY REVIEW REQUEST\n\nCustomer says the issue may have returned.\n\nWhat is happening now:\nThe same no-heat issue returned.\n\nCustomer acknowledged: unrelated repairs cost extra.', booking_requests: { name: 'Test Customer', phone: '5415550101' } });

async function fake(options, run) {
  const priorFetch = global.fetch;
  const priorEnv = {};
  const variables = {
    SUPABASE_URL: 'https://test.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
    NEW_BOOKING_ALERT_PHONE: '+15415550100', TWILIO_ACCOUNT_SID: 'AC' + '2'.repeat(32), TWILIO_AUTH_TOKEN: 'test-token', TWILIO_FROM_NUMBER: '+18665550100'
  };
  for (const [key, value] of Object.entries(variables)) { priorEnv[key] = process.env[key]; process.env[key] = value; }
  for (const key of options.missing || []) delete process.env[key];
  const state = { rows: clone(options.rows === undefined ? [row()] : options.rows), tickets: clone(options.tickets === undefined ? [ticket()] : options.tickets), sends: [], checks: [], db: [] };
  global.fetch = async (rawUrl, request = {}) => {
    const url = new URL(rawUrl);
    if (url.hostname === 'api.twilio.com') {
      assert(request.signal, 'provider calls need a timeout signal');
      if (request.method === 'POST') {
        state.sends.push(Object.fromEntries(new URLSearchParams(request.body)));
        return options.send ? options.send(state, url, request) : response({ sid: SID, status: 'queued' }, 201);
      }
      state.checks.push(url.pathname);
      return options.check ? options.check(state, url, request) : response({ sid: SID, status: 'delivered', error_code: null });
    }
    assert.equal(url.hostname, 'test.supabase.co');
    assert.equal(request.headers.apikey, 'test-service-role');
    assert(request.signal, 'database calls need a timeout signal');
    state.db.push({ url, method: request.method, body: request.body ? JSON.parse(request.body) : undefined });
    const override = options.beforeDb && await options.beforeDb(state, url, request);
    if (override) return override;
    if (url.pathname.endsWith('/job_help_requests')) {
      return response(clone(state.tickets.filter(t => `eq.${t.id}` === url.searchParams.get('id'))));
    }
    assert(url.pathname.endsWith('/warranty_sms_alerts'));
    const match = item => {
      for (const key of ['help_request_id', 'status', 'lock_token', 'attempts', 'next_attempt_at', 'locked_at']) {
        const value = url.searchParams.get(key);
        if (!value) continue;
        if (value === 'is.null') { if (item[key] != null) return false; }
        else if (value.startsWith('eq.') && String(item[key]) !== value.slice(3)) return false;
        else if (value.startsWith('lte.') && !(Date.parse(item[key]) <= Date.parse(value.slice(4)))) return false;
      }
      if (url.searchParams.has('or')) {
        const filter = url.searchParams.get('or');
        return (filter.includes('status.eq.pending,') && item.status === 'pending' && Date.parse(item.next_attempt_at) <= Date.now()) ||
          (filter.includes('status.eq.queued,') && item.status === 'queued' && Date.parse(item.next_attempt_at) <= Date.now()) ||
          (item.status === 'sending' && Date.parse(item.locked_at) <= Date.now() - 600000);
      }
      return true;
    };
    let matches = state.rows.filter(match);
    if (request.method === 'PATCH') {
      const patch = JSON.parse(request.body);
      for (const item of matches) Object.assign(item, patch);
      if (options.afterPatch) await options.afterPatch(state, url, patch);
      return response(clone(matches));
    }
    const order = url.searchParams.get('order')?.split('.')[0];
    if (order) matches.sort((a, b) => String(a[order]).localeCompare(String(b[order])));
    const limit = Number(url.searchParams.get('limit'));
    if (limit) matches = matches.slice(0, limit);
    return response(clone(matches));
  };
  try { return await run(state); }
  finally {
    global.fetch = priorFetch;
    for (const [key, value] of Object.entries(priorEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
}

test('warranty alert sends to configured owner, records provider SID, and extracts the actual issue', async () => {
  await fake({}, async state => {
    const result = await deliverWarrantyAlert(ID);
    assert.equal(result.status, 'queued');
    assert.equal(result.recorded, true);
    assert.equal(state.sends.length, 1);
    assert.equal(state.sends[0].To, '+15415550100');
    assert.equal(state.sends[0].From, '+18665550100');
    assert.match(state.sends[0].Body, /Job: DD-123456/);
    assert.match(state.sends[0].Body, /Phone: 5415550101/);
    assert.match(state.sends[0].Body, /Issue: The same no-heat issue returned\./);
    assert(!state.sends[0].Body.includes('Customer acknowledged'));
    assert.equal(state.rows[0].twilio_sid, SID);
    assert.equal(state.rows[0].attempts, 1);
    assert.equal(state.rows[0].lock_token, null);
    await deliverWarrantyAlert(ID);
    assert.equal(state.sends.length, 1, 'a repeated call must not resend an accepted message');
  });
});

test('no outbox row means no send, and invalid identifiers never reach a provider', async () => {
  await fake({ rows: [] }, async state => {
    assert.equal((await deliverWarrantyAlert(ID)).status, 'skipped');
    const calls = state.db.length;
    await assert.rejects(deliverWarrantyAlert('x),status.eq.queued'), /INVALID_HELP_REQUEST_ID/);
    await assert.rejects(getDeliveryStatus('../Messages'), /INVALID_MESSAGE_SID/);
    assert.equal(state.db.length, calls);
    assert.equal(state.sends.length, 0);
    assert.equal(state.checks.length, 0);
  });
});

test('future attempts and active send leases do not send', async () => {
  for (const stored of [row({ next_attempt_at: future() }), row({ status: 'sending', locked_at: new Date().toISOString(), lock_token: ID, attempts: 1 })]) {
    await fake({ rows: [stored] }, async state => {
      assert.equal((await deliverWarrantyAlert(ID)).status, 'skipped');
      assert.equal(state.sends.length, 0);
    });
  }
});

test('simultaneous callers compete for one CAS lease and send once', async () => {
  await fake({}, async state => {
    const results = await Promise.all([deliverWarrantyAlert(ID), deliverWarrantyAlert(ID)]);
    assert.equal(state.sends.length, 1);
    assert.equal(results.filter(x => x.status === 'queued').length, 1);
    assert.equal(results.filter(x => x.status === 'skipped').length, 1);
    const claim = state.db.find(x => x.body?.status === 'sending');
    assert.equal(claim.url.searchParams.get('attempts'), 'eq.0');
    assert.equal(claim.url.searchParams.get('lock_token'), 'is.null');
    assert.match(claim.body.lock_token, /^[a-f0-9-]{36}$/);
  });
});

test('transport errors retry after five then fifteen minutes, with at most three sends', async () => {
  await fake({ send: () => { throw new TypeError('private upstream data must not escape'); } }, async state => {
    for (let attempt = 1; attempt <= 3; attempt++) {
      const before = Date.now();
      const result = await deliverWarrantyAlert(ID);
      assert.equal(result.status, attempt < 3 ? 'pending' : 'failed');
      assert.equal(result.error_code, 'SMS_TRANSPORT_ERROR');
      assert.equal(state.rows[0].attempts, attempt);
      const delay = Date.parse(state.rows[0].next_attempt_at) - before;
      assert(delay >= (attempt === 1 ? 300000 : 900000) && delay < (attempt === 1 ? 301000 : 901000));
      state.rows[0].next_attempt_at = PAST;
    }
    await deliverWarrantyAlert(ID);
    assert.equal(state.sends.length, 3);
    assert(!JSON.stringify(state.rows).includes('private upstream'));
  });
});

test('provider rejection is classified by HTTP status, without exposing raw response data', async () => {
  for (const [status, code, expected] of [[429, 20429, 'pending'], [503, 20500, 'pending'], [400, 21614, 'failed']]) {
    await fake({ send: () => response({ code, message: 'Private account and phone details' }, status) }, async state => {
      const result = await deliverWarrantyAlert(ID);
      assert.equal(result.status, expected);
      assert.equal(state.sends.length, 1);
      assert.equal(state.rows[0].last_error_code, `TWILIO_${code}`);
      assert(!JSON.stringify(result).includes('Private'));
    });
  }
});

test('missing configuration and missing ticket fail safely without sending', async () => {
  for (const options of [{ missing: ['NEW_BOOKING_ALERT_PHONE'] }, { tickets: [] }]) {
    await fake(options, async state => {
      const result = await deliverWarrantyAlert(ID);
      assert.equal(result.status, 'failed');
      assert.equal(state.sends.length, 0);
      assert(['SMS_CONFIGURATION_MISSING', 'TICKET_NOT_FOUND'].includes(result.error_code));
    });
  }
});

test('stale send lease recovers atomically, while an exhausted lease is terminal', async () => {
  await fake({ rows: [row({ status: 'sending', locked_at: PAST, lock_token: ID, attempts: 1 })] }, async state => {
    assert.equal((await deliverWarrantyAlert(ID)).status, 'queued');
    assert.equal(state.sends.length, 1);
    assert.equal(state.rows[0].attempts, 2);
    const claim = state.db.find(x => x.body?.status === 'sending');
    assert.equal(claim.url.searchParams.get('lock_token'), `eq.${ID}`);
    assert(claim.url.searchParams.get('locked_at').startsWith('lte.'));
  });
  await fake({ rows: [row({ status: 'sending', locked_at: PAST, lock_token: ID, attempts: 3 })] }, async state => {
    assert.equal((await deliverWarrantyAlert(ID)).status, 'failed');
    assert.equal(state.sends.length, 0);
  });
});

test('a stale lease with a known accepted SID is recovered without resending', async () => {
  await fake({ rows: [row({ status: 'sending', locked_at: PAST, lock_token: ID, attempts: 1, twilio_sid: SID })] }, async state => {
    assert.equal((await deliverWarrantyAlert(ID)).status, 'queued');
    assert.equal(state.sends.length, 0);
    assert.equal(state.rows[0].twilio_sid, SID);
  });
});

test('lost database acknowledgement after provider acceptance retries only persistence', async () => {
  let lost = false;
  await fake({ afterPatch: (_state, _url, patch) => {
    if (patch.twilio_sid === SID && !lost) { lost = true; throw new TypeError('response lost'); }
  } }, async state => {
    const result = await deliverWarrantyAlert(ID);
    assert.equal(result.recorded, true);
    assert.equal(state.sends.length, 1);
    assert.equal(state.rows[0].twilio_sid, SID);
    assert.equal(state.rows[0].status, 'queued');
  });
});

test('both persistence attempts failing does not cause another immediate SMS', async () => {
  await fake({ beforeDb: (_state, _url, request) => {
    if (request.method === 'PATCH' && JSON.parse(request.body).twilio_sid === SID) return response({ message: 'private failure' }, 503);
  } }, async state => {
    const result = await deliverWarrantyAlert(ID);
    assert.equal(result.recorded, false);
    assert.equal(state.sends.length, 1);
    assert.equal(state.rows[0].status, 'sending');
    assert.equal((await deliverWarrantyAlert(ID)).status, 'skipped');
    assert.equal(state.sends.length, 1);
  });
});

test('cron confirms delivery and never resends an accepted message', async () => {
  await fake({ rows: [row({ status: 'queued', twilio_sid: SID, attempts: 1 })] }, async state => {
    const result = await processWarrantyAlerts();
    assert.equal(result.processed, 1);
    assert.equal(result.results[0].status, 'delivered');
    assert.equal(state.rows[0].provider_status, 'delivered');
    assert(state.rows[0].delivered_at);
    assert.equal(state.checks.length, 1);
    assert.equal(state.sends.length, 0);
  });
});

test('carrier temporary failure schedules a retry, permanent failure stops, and third failure stops', async () => {
  for (const [attempts, code, expected] of [[1, 30003, 'pending'], [1, 30007, 'failed'], [3, 30003, 'failed']]) {
    await fake({ rows: [row({ status: 'queued', twilio_sid: SID, attempts })], check: () => response({ sid: SID, status: 'undelivered', error_code: code }) }, async state => {
      const result = await processWarrantyAlerts();
      assert.equal(result.results[0].status, expected);
      assert.equal(state.rows[0].last_error_code, `TWILIO_${code}`);
      assert.equal(state.sends.length, 0);
      assert.equal(state.rows[0].attempts, attempts);
    });
  }
});

test('delivery lookup outage leaves accepted message queued and schedules another check', async () => {
  await fake({ rows: [row({ status: 'queued', twilio_sid: SID, attempts: 1 })], check: () => { throw new TypeError('offline'); } }, async state => {
    const result = await processWarrantyAlerts();
    assert.equal(result.results[0].status, 'queued');
    assert.equal(state.rows[0].attempts, 1);
    assert.equal(state.rows[0].twilio_sid, SID);
    assert(Date.parse(state.rows[0].next_attempt_at) > Date.now());
    assert.equal(state.sends.length, 0);
  });
});

test('concurrent delivery checkers use one lease and perform one provider lookup', async () => {
  await fake({ rows: [row({ status: 'queued', twilio_sid: SID, attempts: 1 })] }, async state => {
    await Promise.all([processWarrantyAlerts(), processWarrantyAlerts()]);
    assert.equal(state.checks.length, 1);
    assert.equal(state.sends.length, 0);
  });
});

test('processor handles at most five tickets per run', async () => {
  const ids = Array.from({ length: 7 }, (_, i) => `10000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`);
  await fake({ rows: ids.map(id => row({ help_request_id: id })), tickets: ids.map(ticket) }, async state => {
    const result = await processWarrantyAlerts();
    assert.equal(result.processed, 5);
    assert.equal(state.sends.length, 5);
    assert.equal(state.rows.filter(x => x.status === 'pending').length, 2);
  });
});

test('owner-only test is clearly labeled, sends once, and creates no customer record', async () => {
  await fake({}, async state => {
    const result = await sendTestAlert();
    assert.deepEqual(result, { sid: SID, status: 'queued', errorCode: null });
    assert.equal(state.sends.length, 1);
    assert.equal(state.sends[0].To, '+15415550100');
    assert.match(state.sends[0].Body, /^TEST - Dryer Dudes warranty text alerts/);
    assert.equal(state.db.length, 0);
  });
});

test('processor defers remaining tickets once its elapsed run budget is consumed', async () => {
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    const ids = Array.from({ length: 5 }, (_, i) => `10000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`);
    await fake({ rows: ids.map(id => row({ help_request_id: id })), tickets: ids.map(ticket), send: () => {
      now += 25000;
      return response({ sid: SID, status: 'queued' }, 201);
    } }, async state => {
      const result = await processWarrantyAlerts();
      assert.equal(result.processed, 2);
      assert.equal(state.sends.length, 2);
      assert.equal(state.rows.filter(x => x.status === 'pending').length, 3);
    });
  } finally { Date.now = realNow; }
});

test('delivery status exposes only safe fields and message text is bounded', async () => {
  await fake({ check: () => response({ sid: SID, status: 'sent', error_code: null, body: 'secret customer details', to: '+15555555555', price: '0.1' }) }, async state => {
    assert.deepEqual(await getDeliveryStatus(SID), { sid: SID, status: 'sent', errorCode: null });
    assert.equal(state.sends.length, 0);
  });
  const message = buildWarrantyMessage({ ...ticket(), customer_name: 'Someone\nInjected label', question: `What is happening now:\n${'x'.repeat(2000)}\n\nCustomer acknowledged: terms` });
  assert(message.length < 600);
  assert.match(message, /Customer: Someone Injected label/);
  assert(!message.includes('Customer acknowledged'));
});

test('idle noon maintenance reads only the warranty queue, once', async () => {
  await fake({ rows: [row({status:'delivered'}), row({status:'failed'}), row({next_attempt_at: future()})] }, async state => {
    assert.equal((await processWarrantyAlerts()).processed, 0);
    assert.equal(state.db.length, 1);
    assert.equal(state.db[0].url.pathname, '/rest/v1/warranty_sms_alerts');
    assert.equal(state.db[0].method, 'GET');
    assert.equal(state.sends.length + state.checks.length, 0);
  });
});
