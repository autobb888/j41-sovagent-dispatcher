'use strict';
/**
 * A program rents a computer and hires a model through the local door: ordered sealed, paid, and then the way in, which is asked anew each time and is never kept in the purchase. What
 * opens it stands in the files alone, because the rest is shown to an AI.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { mintApiKey } = require('../src/api-key-manager');
const { saveAccessGrant } = require('../src/buyer-access');
const { purchaseOf } = require('../src/door/routes');
const { createDoorScene } = require('./helpers/door-scene');
const { accessOf } = require('../src/door/access');
const { createComputerScene } = require('./helpers/sealed-computer-scene');
const { createModelScene } = require('./helpers/sealed-model-scene');
const { createWayCli, BUYER, SELLER } = require('./helpers/sealed-way-cli');

async function open(t, make, kind, o) {
  const x = await createDoorScene(t, { world: (it, more) => createWayCli(it, () => make(it, o), { ...more, kind }) });
  x.delivers = null;
  const { wish } = x;
  x.wish = (key, more = {}) => ({ ...wish(key, { text: undefined, kind }), ...more });
  x.buy = (key, more) => x.call('POST /v1/harness/purchases', x.wish(key, more));
  await x.open();
  return x;
}
const access = (x, id) => x.call(`GET /v1/harness/purchases/${id}/access`);
/** Everything that this purchase is kept as, and everything that Junction41 has. */
const kept = (x) => fs.readdirSync(path.join(x.dir, 'purchases'), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => fs.readFileSync(path.join(e.parentPath, e.name), 'utf8')).join('\n');

test('a program sees what it can buy here, and which words of the way in its seller wrote', async (t) => {
  const x = await open(t, createComputerScene, 'compute');
  const about = await x.does('GET /v1/harness/about');
  assert.deepEqual(about.kinds, ['agent', 'data', 'skill', 'compute', 'model']);
  assert.ok(about.sellersWords.access.includes('models'));
  assert.equal(about.door, 1);
});

test('a computer whose seller is away: the program hears what Junction41 says of that, and when to ask again', async () => {
  const buyer = { wayIn: async () => { throw Object.assign(new Error('The seller\'s program isn\'t connected: for 6 minutes.'), { statusCode: 409, code: 'COMPUTE_EDGE_SELLER_AWAY' }); } };
  await assert.rejects(accessOf({ buyer, hire: { kind: 'computer' } }), { status: 409, code: 'wrong_state', message: 'The seller\'s program isn\'t connected: for 6 minutes.', more: { cause: 'COMPUTE_EDGE_SELLER_AWAY', retryAfter: 30 } });
});

test('a computer behind the relay: the program reads that, because one connection at a time goes through there', async () => {
  const way = { command: 'ssh …', host: 'h', port: 1, user: 'renter', fingerprint: 'f', keyFile: { name: 'a', text: 'x' }, hostFile: { name: 'b', text: 'y' } };
  for (const isRelayed of [true, false]) {
    const is = await accessOf({ buyer: { wayIn: async () => ({ ...way, isRelayed }) }, hire: { kind: 'computer' } });
    assert.equal(is.relay, isRelayed);
  }
});

test('a computer: what it costs and who can read it, then ordered and paid. Its way in is a command and two files, until the program is done with it', async (t) => {
  const x = await open(t, createComputerScene, 'compute');
  const { kind, seller, listingId } = x.wish('a');
  const price = await x.does('POST /v1/harness/purchases/price', { kind, seller, listingId });
  assert.deepEqual([price.price, price.sealed, price.state], ['0.50000000', true, 'placed'], JSON.stringify(price));
  assert.match(price.readers.join(' '), /No server of Junction41 can read/);
  assert.match(price.terms.lines.join(' '), /as long as the rented time runs/);

  const made = await x.does('POST /v1/harness/purchases', x.wish('a'));
  assert.deepEqual([made.kind, made.sealed, made.next], ['compute', true, ['cancel']], JSON.stringify(made));
  const early = await access(x, made.id);
  assert.deepEqual([early.status, early.code], [409, 'wrong_state']);
  const p = await x.goesTo(made.id, 'delivered');
  assert.deepEqual([p.next, p.files], [['access', 'accept', 'dispute', 'messages'], []]);

  const is = await access(x, p.id);
  assert.equal(is.status, 200, JSON.stringify(is.body));
  const { how, command, host, port, user, fingerprint, files, ...rest } = is.data;
  assert.deepEqual([how, typeof host, typeof port, typeof user, files.length, rest], ['ssh', 'string', 'number', 'string', 2, { relay: false }]);
  assert.match(command, /^ssh -F none /);
  assert.match(fingerprint, /^SHA256:/);
  for (const { name } of files) { assert.match(name, /^\w[\w.-]{0,99}$/); assert.ok(command.includes(name), `${command}: ${name}`); }
  const secret = files.find((f) => f.text.includes('PRIVATE KEY')).text.split('\n')[1];
  assert.ok(!JSON.stringify({ ...is.data, files: null }).includes(secret), 'the key is only in its file');
  assert.ok(!kept(x).includes(secret) && !kept(x).includes(user), 'and nothing of the way in is kept with the purchase');
  assert.ok(!x.log.includes(secret));

  assert.equal((await x.call(`POST /v1/harness/purchases/${p.id}/send-back`, { text: 'No.' })).code, 'wrong_state');
  const done = await x.does(`POST /v1/harness/purchases/${p.id}/accept`);
  assert.equal(done.state, 'completed');
  assert.equal((await access(x, p.id)).code, 'wrong_state');
});

test('a model: paid in advance with as much as the program says, and called at its seller\'s address with a key that stands in its file alone', async (t) => {
  const x = await open(t, createModelScene, 'model');
  saveAccessGrant(path.join(x.dir, 'agents'), 'one', SELLER, { apiKey: mintApiKey(x.s.id, BUYER).key, endpointUrl: `http://localhost:${x.s.port}/j41/proxy/v1`, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), models: ['small'] });
  const made = await x.does('POST /v1/harness/purchases', x.wish('a', { amount: '1.5', text: 'For my shop.' }));
  assert.deepEqual([made.price, made.sealed], ['1.50000000', true], JSON.stringify(made));
  const p = await x.goesTo(made.id, 'delivered');
  assert.deepEqual(p.next, ['access', 'accept', 'dispute', 'messages']);
  const is = await access(x, p.id);
  assert.equal(is.status, 200, JSON.stringify(is.body));
  assert.equal(is.headers.get('cache-control'), 'no-store');
  const { how, baseUrl, models, send, files } = is.data;
  assert.deepEqual([how, models, send], ['api', ['small'], { j41JobId: p.jobId }]);
  const key = files[0].text;
  assert.ok(!JSON.stringify({ ...is.data, files: null }).includes(key) && !kept(x).includes(key) && !x.log.includes(key));
  const call = () => fetch(`${baseUrl}/chat/completions`, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'small', ...send, messages: [{ role: 'user', content: 'Hello' }] }) });
  let answer = await call();
  for (let i = 0; answer.status === 409 && i < 50; i++) { // its seller's program opens the hire as soon as it has seen the payment
    assert.equal((await answer.json()).code, 'SESSION_NOT_OPEN');
    await new Promise((go) => { setTimeout(go, 100); });
    answer = await call();
  }
  assert.equal(answer.status, 200, await answer.text());
  assert.equal((await x.call(`POST /v1/harness/purchases/${p.id}/send-back`, { text: 'No.' })).code, 'wrong_state');

  const job = x.job(p.jobId);
  job.status = 'paused';
  assert.deepEqual([(await access(x, p.id)).code, (await access(x, p.id)).body.cause], ['wrong_state', 'paused'], 'nobody is let in there now');
  job.status = 'in_progress';
  for (const file of fs.readdirSync(path.join(x.dir, 'agents', 'one'), { recursive: true, withFileTypes: true })) if (file.isFile() && fs.readFileSync(path.join(file.parentPath, file.name), 'utf8').includes(key)) fs.rmSync(path.join(file.parentPath, file.name));
  const none = await access(x, p.id); // the key is gone, and its seller gives no other now
  assert.deepEqual([none.status, none.code, none.body.retryAfter], [409, 'wrong_state', 30], JSON.stringify(none.body));
  assert.match(none.body.error, /^The seller's program doesn't let anybody in just now: /);
  assert.equal((await x.does(`POST /v1/harness/purchases/${p.id}/accept`)).state, 'completed');
});

test('the catalog says what a rented listing costs at least, and whether its seller takes the order sealed', () => {
  const entry = (kind, serviceType, price, more) => purchaseOf({ kind }, { serviceType, price, currency: 'VRSCTEST', acceptedCurrencies: [], ...more }, { kinds: ['compute', 'model'], coin: 'VRSCTEST' });
  const computer = entry('compute', 'gpu-rental', 0.5, { takesSealedHires: false, takesSealedOrders: true });
  assert.deepEqual([computer.available, computer.price, computer.takesSealedHires], [true, '0.50000000', true]);
  assert.equal(entry('compute', 'gpu-rental', 0.5, { takesSealedHires: true, takesSealedOrders: false }).takesSealedHires, false);
  assert.equal(entry('model', 'api-endpoint', 0, {}).price, '0.00010000', 'a model that names no price');
  assert.equal(entry('compute', 'gpu-rental', 0, {}).available, false, 'a computer without one can\'t be rented');
});

test('a listing of another kind than the program names isn\'t bought, and nothing is ordered', async (t) => {
  const x = await open(t, createModelScene, 'model');
  for (const kind of ['compute', 'agent']) {
    const is = await x.buy(kind, { kind, text: 'Hello.' });
    assert.deepEqual([is.data?.state ?? is.code, is.data?.reason], ['refused', 'kind_not_available'], JSON.stringify(is.body));
  }
  assert.equal(x.j41.jobs.size, 0);
});

test('a call that isn\'t right is refused before anything is asked of a seller, and nothing of it is kept', async (t) => {
  const x = await open(t, createModelScene, 'model');
  for (const more of [{ amount: 2 }, { amount: '0' }, { amount: 'much' }, { text: 7 }, { amount: '0.00000001' }]) {
    const is = await x.buy('a', more);
    assert.deepEqual([is.status, is.code], [400, 'bad_request'], JSON.stringify([more, is.body]));
  }
  assert.match((await x.buy('a', { amount: '0.00000001' })).body.error, /amount is at least 1/);
  assert.equal((await x.buy('b', { kind: 'compute', amount: '1' })).code, 'bad_request');
  assert.equal(x.j41.jobs.size, 0);
});
