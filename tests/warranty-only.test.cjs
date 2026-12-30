const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { Readable } = require('node:stream');
const config = require('../vercel.json');
const { isPacificNoon } = require('../lib/warranty-only.cjs');

function target(path, method = 'GET') {
  return config.routes.find(r => r.src && new RegExp('^' + r.src).test(path) &&
    (!r.methods || r.methods.includes(method)))?.dest;
}

test('every day has exactly one Pacific noon check, including both DST changes', () => {
  assert.deepEqual(config.crons, [{path: '/api/send-warranty-alerts', schedule: '0 19,20 * * *'}]);
  for (let day = 0; day < 730; day++) {
    const midnight = Date.UTC(2026, 11, 30 + day);
    const runs = [19, 20].filter(h => isPacificNoon(midnight + h * 3600000));
    assert.equal(runs.length, 1);
  }
});

test('the warranty page replaces public appointments while accounts and payments remain accessible', () => {
  for (const path of ['/', '/index.html', '/job-help.html', '/checkout.html', '/pm-request.html',
    '/more-options.html', '/pm-schedule.html', '/property-manager.html', '/return-visit.html',
    '/electric-dryer-repair.html', '/faq.html', '/service-area.html', '/dryer-repair-medford.html']) {
    assert.equal(target(path), '/warranty.html', path);
  }
  for (const path of ['/tech.html', '/admin.html', '/pm.html', '/login.html', '/pm-bill.html', '/payment-balance-success.html',
    '/api/send-warranty-alerts', '/api/job-help-submit-question', '/api/stripe-webhook', '/api/pm-guest-bill']) {
    for (const method of ['GET','POST']) assert.equal(target(path, method), undefined, path);
  }
  assert.equal(target('/api/pm-request-times'), undefined);
  assert.equal(target('/api/pm-request-times', 'POST'), '/api/service-paused');
});

test('old forms and followup jobs stop at the routing layer', () => {
  for (const name of ['get-available-slots', 'request-times', 'request-appointment-options', 'debug-book-slot',
    'get-request-offers', 'create-checkout-session','pm-guest-confirm','pm-guest-request','pm-confirm-offer',
    'pm-scheduling', 'request-property-manager-setup', 'return-visit-options','return-visit-schedule',
    'select-offer','verify-offer','send-reminders','send-unbooked-followups','send-review-requests','send-new-booking-alerts']) {
    for (const method of ['GET','POST']) {
      assert.equal(target('/api/'+name,method), '/api/service-paused',name);
      assert.equal(target('/api/'+name+'.js',method), '/api/service-paused',name);
    }
  }
});

test('the browser does no automatic lookup, allows correction and submits a warranty ticket once', async () => {
  const nodes = {};
  let submit;
  const calls = [];
  const getElementById = id => nodes[id] ||= {
    value:'', checked:false, hidden:false, focus(){}, reset(){}, reportValidity:()=>true,
    addEventListener(type,cb){ assert.equal(type,'submit'); submit=cb; }
  };
  getElementById('warrantyForm').action = '/api/job-help-submit-question';
  const src = fs.readFileSync(require.resolve('../assets/warranty.js'),'utf8');
  vm.runInNewContext(src, {
    document: { getElementById }, history: { replaceState(){} },
    location: {search:'?job_ref=123456&email=customer%40example.com', pathname:'/job-help.html', hash:''}, URLSearchParams,
    fetch: async (url,opts) => {
      calls.push([url,JSON.parse(opts.body)]);
      return calls.length === 1 ? {status:404} : {status:200,ok:true,json:async()=>({ok:true})};
    }
  });
  const event = {preventDefault(){}};
  assert.equal(calls.length,0);
  getElementById('issue').value = 'No heat again';
  await submit(event);
  assert.equal(calls.length,0);
  nodes.terms.checked = true;
  await submit(event);
  assert.match(nodes.message.textContent,/match/);
  assert.equal(nodes.fields.disabled,false);
  await Promise.all([submit(event),submit(event)]);
  assert.equal(calls.length,2);
  const [url,body] = calls[1];
  assert.equal(url, '/api/job-help-submit-question');
  assert.equal(body.job_ref, 'DD-123456');
  assert.equal(body.email, 'customer@example.com');
  assert.equal(body.predicted_answer_key, 'warranty');
  assert.match(body.question,/What is happening now:\nNo heat again\n\nCustomer acknowledged:/);
  assert.equal(nodes.warrantyForm.hidden,true);
});

test('incoming text and phone call replies direct customers to warranty help and respect STOP', async () => {
  const prior = process.env.TWILIO_WEBHOOK_TOKEN;
  process.env.TWILIO_WEBHOOK_TOKEN = 'fake-test-token';
  try {
    for (const [endpoint,body] of [['twilio-sms-inbound','Body=hello'],['twilio-sms-inbound','Body=STOP'],['twilio-voice','']]) {
      const handler = require('../api/'+endpoint+'.js');
      const req = Object.assign(Readable.from([body]),{url:'/?k=fake-test-token',method:'POST'});
      let reply;
      await handler(req, { setHeader(){}, status(n){ assert.equal(n,200);return this; }, send(v){ reply=v; } });
      if (body.endsWith('STOP')) assert.doesNotMatch(reply,/<Message>/);
      else assert.match(reply,/warranty requests only/);
    }
  } finally {
    if (prior === undefined) delete process.env.TWILIO_WEBHOOK_TOKEN; else process.env.TWILIO_WEBHOOK_TOKEN = prior;
  }
});
