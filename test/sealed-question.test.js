'use strict';
/**
 * POST /j41/datasets/<i-address>/question: what do these rows cost, asked and answered so that Junction41, which passes both on, can read neither. Real HTTP and
 * a real copy on the disk; the buyer's end is the SDK's.
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { generateSealKeys } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/index.js');
const { openPriceAnswer, sealPriceQuestion } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { startWebhookServer, setOrchardDoor } = require('../src/webhook-server');
const { createOrchardDoor, createScanGate, createCountCache } = require('../src/dataset-door');
const { recordsOnSale } = require('../src/dataset-editions');
const { publish, rowsTo } = require('./helpers/sale-world');
const { SELLER } = require('./helpers/sealed-scene');

const SECRET = 'the secret of the webhook';
const RED = { buy: 'rows', where: [{ field: 'color', op: 'eq', value: 'red' }] };
const red = rowsTo(40).split('\n').filter((l) => l.includes('"red"'));

async function setUp(t, { intakeKeys, datasets = [{ id: 'apples', content: rowsTo(40), price: '0.001', wholePrice: '0.03' }], ...options } = {}) {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'question-'));
  await publish(agentDir, datasets);
  const key = await generateSealKeys(randomBytes(32), { fromIAddr: SELLER, toIAddr: SELLER, index: 0 });
  setOrchardDoor(createOrchardDoor({ secret: 'x', getJob: async () => null, countCache: createCountCache(), sellers: () => [{ iAddress: SELLER, agentId: 'shop', agentDir }], intakeKeys: intakeKeys ?? (async () => [key]), ...options }));
  const server = startWebhookServer(0, new Map([['shop', { secret: SECRET, identity: 'shop@' }]]), () => assert.fail('no event'));
  await new Promise((resolve) => (server.listening ? resolve() : server.once('listening', resolve)));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => { server.close(resolve); });
    setOrchardDoor(null);
    fs.rmSync(agentDir, { recursive: true, force: true });
  });
  const [record] = recordsOnSale(agentDir, 'apples');
  /** As Junction41 passes it on. `call`: what is another way in the call itself. */
  const pass = async (parts, { secret = SECRET, ts = Math.floor(Date.now() / 1000), at = 'question', ...call } = {}) => {
    const body = JSON.stringify({ v: 2, seller: SELLER, ...parts, ...call });
    const r = await fetch(`http://127.0.0.1:${server.address().port}/j41/datasets/${SELLER}/${at}`, {
      method: 'POST', body, headers: { 'Content-Type': 'application/json', 'X-Webhook-Timestamp': String(ts), 'X-Webhook-Signature-Timestamped': `sha256=${createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}` },
    });
    const text = await r.text();
    return { status: r.status, text, json: JSON.parse(text), again: r.headers.get('retry-after') };
  };
  const seal = (question, more) => sealPriceQuestion({ dataset: 'apples', edition: 1, question, to: SELLER, intakeKey: key.pub, ...more });
  /** What the buyer gets in the end: the answer, opened. */
  const ask = async (question, more) => {
    const { send, keep } = await seal(question, more);
    const r = await pass(send);
    return r.status === 200 ? openPriceAnswer(r.json.answer, keep, { question, record }) : r;
  };
  /** The same question as one that Junction41 can read. */
  const readable = async (question) => { const { status, json } = await pass({ dataset: 'apples', edition: 1, question }, { at: 'apples/price' }); return { status, json }; };
  return { agentDir, key, record, pass, seal, ask, readable };
}

test('a question is opened, counted in the seller\'s own copy, and answered so that only its buyer reads it', async (t) => {
  const { ask, seal, pass, record } = await setUp(t);
  const size = { rows: red.length, bytes: red.reduce((n, l) => n + l.length + 1, 0), editionSha256: record.edition.sha256 };
  assert.deepEqual(await ask(RED), size);
  // The same one again, as the buyer sends it until there is an answer: the same count, in other bytes.
  const { send, keep } = await seal(RED);
  const [one, two] = [await pass(send), await pass(send)];
  assert.notEqual(one.json.answer, two.json.answer);
  for (const r of [one, two]) assert.deepEqual([Object.keys(r.json), openPriceAnswer(r.json.answer, keep, { question: RED, record })], [['answer'], size]);
});

test('whose orders are all sealed gives no price for a question that Junction41 can read, and the sealed ones go on', async (t) => {
  let is = false;
  const { ask, readable, record } = await setUp(t, { isSealedOnly: async (iAddress) => { assert.equal(iAddress, SELLER); if (is === 'unread') throw new Error('no answer'); return is; } });
  const size = { rows: red.length, bytes: red.reduce((n, l) => n + l.length + 1, 0), editionSha256: record.edition.sha256 };
  assert.deepEqual(await readable(RED), { status: 200, json: { dataset: 'apples', edition: 1, ...size } });
  is = true;
  const { status, json } = await readable(RED);
  assert.deepEqual([status, json.error, json.rows], [410, 'SEALED_ONLY', undefined]);
  assert.match(json.message, /^Every hire is sealed, and this question can be read by Junction41/);
  assert.deepEqual(await ask(RED), size);
  is = 'unread';
  assert.equal((await readable(RED)).status, 503, 'nobody knows it just now, and it is asked again');
});

test('whatever is wrong with the question itself stands in the sealed answer, and Junction41 sees no difference', async (t) => {
  const { ask, seal, pass } = await setUp(t);
  const NOT = {
    DATASET_EDITION_CHANGED: [[RED, { edition: 2 }], [RED, { dataset: 'pears' }], [RED, { dataset: '../../apples' }], [RED, { dataset: '__proto__' }]],
    DATASET_NO_ROWS: [[{ buy: 'rows', where: [{ field: 'n', op: 'gte', value: 4000 }] }]],
    DATASET_QUESTION_INVALID: [[{ buy: 'rows', where: [{ field: 'smell', op: 'eq', value: 'red' }] }]],
  };
  const lengths = new Set([(await pass((await seal(RED)).send)).text.length]);
  for (const [code, asked] of Object.entries(NOT)) for (const [question, more] of asked) {
    assert.deepEqual(await ask(question, more), { code }, `${code} ${JSON.stringify(more)}`);
    lengths.add((await pass((await seal(question, more)).send)).text.length);
  }
  assert.equal(lengths.size, 1);
});

test('what Junction41 has to know is said plainly: another key, nothing counted yet, busy, no copy', async (t) => {
  let keys;
  const { key, seal, pass, agentDir } = await setUp(t, { intakeKeys: async () => keys, priceWaitMs: 20 });
  const { send } = await seal(RED);
  for (keys of [null, [], [await generateSealKeys(randomBytes(32), { fromIAddr: SELLER, toIAddr: SELLER, index: 0 })]]) {
    const r = await pass(send);
    assert.deepEqual([r.status, r.json.error], [409, 'SELLER_KEY_CHANGED']);
  }
  keys = [key];
  assert.deepEqual([(await pass(send, { start: false })).status, (await pass(send, { start: false })).json.error], [404, 'DATASET_NOT_COUNTED']);
  assert.deepEqual([(await pass({ ...send, packet: `${send.packet} ` })).status, (await pass({ ...send, wrap: 'x' })).status], [400, 400]);
  fs.rmSync(path.join(agentDir, 'datasets', 'editions', 'apples', '1'), { recursive: true });
  const none = await pass(send);
  assert.deepEqual([none.status, none.json.error, none.text.includes('apples')], [404, 'DATASET_UNAVAILABLE', false]);
});

test('whoever isn\'t Junction41 gets one and the same answer, and nothing is opened', async (t) => {
  let opened = 0;
  const { key, seal, pass } = await setUp(t, { intakeKeys: async () => { opened += 1; return [key]; } });
  const { send } = await seal(RED);
  const said = new Set();
  for (const call of [{ secret: 'another' }, { ts: Math.floor(Date.now() / 1000) - 3600 }, { seller: 'i7xKUpKQDSriYFfgHYfRpFc2uzRKWLDkjW' }, { v: 1 }]) {
    const r = await pass(send, call);
    assert.equal(r.status, 403, r.text);
    said.add(r.text);
  }
  assert.deepEqual([said.size, opened], [1, 0]);
});

test('a flood of questions: one is counted at a time and three wait, the others are told to come back, and a sale has its place', async (t) => {
  const gate = createScanGate();
  let open;
  const held = new Promise((resolve) => { open = resolve; });
  const scanGate = { acquire: () => gate.acquire()?.then((release) => held.then(() => release)) ?? null };
  const { seal, pass } = await setUp(t, { scanGate, priceWaitMs: 30 });
  const asked = await Promise.all(Array.from({ length: 12 }, (_, i) => seal({ ...RED, limit: i + 1 })));
  const first = await Promise.all(asked.map(({ send }) => pass(send)));
  assert.deepEqual([first.filter((r) => r.status === 202).length, first.filter((r) => r.status === 503 && r.json.error === 'DATASET_BUSY' && r.again).length], [4, 8]);
  // What was hired and paid for takes the other place at once.
  const place = gate.acquire();
  assert.ok(place);
  (await place)();
  open();
  for (const { send } of asked) while ((await pass(send)).status !== 200) await new Promise((go) => { setTimeout(go, 20); });
});
