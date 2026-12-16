'use strict';
// Which sellers answer contract calls, as `j41-dispatcher start` wires them (wiring fix wave, items 1, 4, 6, 7).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { rig, sleep, I, F } = require('./lib/rig.js');

const RULES = (r) => [r.rule('model'), r.rule('data')];
/** A seller's dispatcher and a buyer's, over one fake Junction41. */
async function two(t, name, seller) {
  const s = await rig(`${name}-s`, seller);
  t.after(() => s.close());
  const b = await rig(`${name}-b`, { who: ['buyer'], join: s });
  t.after(() => b.close());
  return { s, b, j: s.j };
}

test('a dispatcher whose only agent sells data answers a paid query, and the contract closes with a checkpoint', async (t) => {
  const { s, b, j } = await two(t, 'dataonly', { who: ['data'] });
  await s.start(); await b.start();
  await b.harness(RULES(b)); await sleep(1000);
  const { request, contract } = await b.bought('data', { alias: 'd1' });
  assert.equal(request.state, 'active', JSON.stringify(request));
  // The seller is at work on the next edition: the published one answers.
  fs.writeFileSync(path.join(s.dir, 'agents', 'agent-data', 'rows.json'), '{"items": [{"id": 9, "color": "red"}');
  const q = await b.query(contract.nonce);
  assert.equal(q.status, 200, `${JSON.stringify(q.body)} relay ${JSON.stringify(j.relays.slice(-1))}`);
  assert.deepEqual(q.body.data.rows, [{ id: 1, color: 'red' }, { id: 3, color: 'red' }]);
  assert.equal((await b.end(contract.nonce)).status, 200);
  await b.until(() => j.checkpoints.some((c) => /\|Final:1\|/.test(c.text)), 20000, 'the closing checkpoint');
  assert.match(j.checkpoints.pop().text, /\|Units:1\|Price:0\.0001\|Final:1\|/);
});

test('a dispatcher whose only agent sells data tells Junction41 what a question is, signed with that agent\'s webhook', async (t) => {
  const r = await rig('price', { who: ['data'] });
  t.after(() => r.close());
  await r.start();
  const hook = r.j.hooks.find((h) => h.owner === I.data);
  const ask = async (secret) => {
    const body = JSON.stringify({ seller: I.data, dataset: 'apples', edition: 1, question: { buy: 'rows', where: [{ field: 'color', op: 'eq', value: 'red' }] } });
    const ts = Math.floor(Date.now() / 1000);
    const res = await fetch(`${r.endpoint}/j41/datasets/${I.data}/apples/price`, {
      method: 'POST', body, headers: { 'X-Webhook-Timestamp': String(ts), 'X-Webhook-Signature-Timestamped': `sha256=${crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}` },
    });
    return { status: res.status, body: await res.json() };
  };
  const { status, body: { editionSha256, ...answer } } = await ask(hook.secret);
  assert.equal(status, 200, JSON.stringify(answer));
  assert.deepEqual(answer, { dataset: 'apples', edition: 1, rows: 2, bytes: 46 });
  assert.match(editionSha256, /^[0-9a-f]{64}$/);
  assert.equal((await ask('another secret')).status, 403);
});

test('a model seller whose capability read failed once at boot answers its contract calls', async (t) => {
  const r = await rig('capsfail', { who: ['model', 'buyer'] });
  t.after(() => r.close());
  let on = true;
  r.j.opts.fault = (m, p) => (on && p === '/v1/me/identity/raw' ? F.E(503, 'RPC_UNAVAILABLE', 'node restarting') : null);
  const tick = setInterval(() => { if (/Mode: WEBHOOK/.test(r.out)) on = false; }, 5);
  t.after(() => clearInterval(tick));
  await r.start();
  assert.ok(r.grep(/agent-model: capability fetch failed/).length, 'the read failed at boot');
  await r.harness(RULES(r));
  const { request } = await r.bought('model', { alias: 'm1' }, 60000);
  assert.equal(request.state, 'active', JSON.stringify(request));
  const c = await r.chat();
  assert.equal(c.status, 200, JSON.stringify(c.body));
});

test('an agent whose login fails while the webhooks are registered has them registered once its login works', async (t) => {
  const r = await rig('loginfail', { who: ['model', 'buyer'], env: { J41_WEBHOOK_RETRY_MS: '1000' } });
  t.after(() => r.close());
  const model = r.A.model;
  model.loginBroken = true;
  const tick = setInterval(() => { if (/Server listening on port/.test(r.out)) model.loginBroken = false; }, 5);
  t.after(() => clearInterval(tick));
  await r.start();
  assert.ok(r.grep(/agent-model: setup failed/).length, 'its login failed at the webhook step');
  await r.until(() => r.j.hooks.some((h) => h.owner === I.model), 90000, 'the model agent\'s webhook');
  await r.j.emit('contract.requested', [I.model], { id: 'x', nonce: 'y', state: 'requested' });
  assert.equal(r.j.deliveries.pop().status, 200, 'and its deliveries are taken');
});

test('a data seller that retired every dataset ends its live contract after a restart', async (t) => {
  const { s, b, j } = await two(t, 'retired', { who: ['data'] });
  await s.start(); await b.start();
  await b.harness(RULES(b)); await sleep(1000);
  const { contract } = await b.bought('data', { alias: 'd1' });
  assert.equal(contract.state, 'active');
  await s.kill('SIGTERM');
  await s.retireData();
  await s.start();
  await s.until(() => contract.state === 'ended', 30000, 'the seller\'s end');
  assert.equal(contract.endReason, 'seller_revoked');
});

test('a model seller that took its terms off the listing still serves the contract it sold', async (t) => {
  const { s, b } = await two(t, 'untermed', { who: ['model'] });
  await s.start(); await b.start();
  await b.harness(RULES(b)); await sleep(1000);
  await b.bought('model', { alias: 'm1' });
  assert.equal((await b.chat()).status, 200);
  await s.kill('SIGTERM');
  const plain = { name: 'Model one', description: 'x', price: 0.0001, currency: 'VRSCTEST', category: 'x', serviceType: 'api-endpoint', sovguard: false };
  s.A.model.cmm = { ...s.A.model.cmm, [F.VK.services]: F.dd(F.VK.services, [plain]) };
  await s.start(); await sleep(1500);
  const c = await b.chat();
  assert.equal(c.status, 200, JSON.stringify(c.body));
});

test('poll mode: no contract is accepted, and the log says so once', async (t) => {
  const s = await rig('poll', { who: ['model', 'data'], webhook: false });
  t.after(() => s.close());
  await s.start(); await sleep(1000);
  assert.equal(s.grep(/does not (serve|accept) (access )?contracts/i).length, 1, s.out.slice(-1500));
  assert.equal(s.grep(/selling by contract/).length, 0);
  assert.equal(s.j.bindings.size, 0, 'no intake key is published');
});

test('a buyer in poll mode buys from a seller, calls it and ends: buying needs no webhook server', async (t) => {
  const s = await rig('pollbuy-s', { who: ['model'] });
  t.after(() => s.close());
  const b = await rig('pollbuy-b', { who: ['buyer'], join: s, webhook: false });
  t.after(() => b.close());
  await s.start(); await b.start();
  await b.harness([b.rule('model')]); await sleep(1000);
  const { request, contract } = await b.bought('model', { alias: 'm1' }, 60000);
  assert.equal(request.state, 'active', JSON.stringify(request));
  assert.equal((await b.chat()).status, 200);
  assert.equal((await b.end(contract.nonce)).status, 200);
  await b.until(() => s.j.checkpoints.some((c) => /\|Final:1\|/.test(c.text)), 30000, 'the closing checkpoint');
});

test('the first call straight after a purchase is answered while the seller\'s chain source is still being asked about the payment', async (t) => {
  const { s, b, j } = await two(t, 'txslow', { who: ['model'] });
  await s.start(); await b.start();
  await b.harness(RULES(b)); await sleep(1000);
  j.opts.nodeTx = 'slow';
  await b.bought('model', { alias: 'm1' });
  const c = await b.chat();
  assert.equal(c.status, 200, JSON.stringify(c.body));
});

test('a payment the seller\'s own chain source has not seen is not credited on Junction41\'s word, and is once it is seen', async (t) => {
  const { s, b, j } = await two(t, 'txcheck', { who: ['model'] });
  await s.start(); await b.start();
  await b.harness(RULES(b)); await sleep(1000);
  j.opts.nodeTx = 'unseen';
  await b.bought('model', { alias: 'm1' });
  const c = await b.chat();
  assert.deepEqual([c.status, c.body.error && c.body.error.code], [503, 'payment_unconfirmed'], `${JSON.stringify(c.body)}: never "no credit", which asks for more money`);
  j.opts.nodeTx = null;
  await s.until(() => s.disk('model', [...j.contracts.values()][0].nonce).ledger.creditedSats !== undefined, 20000, 'the credit');
  assert.equal((await b.chat()).status, 200);
});
