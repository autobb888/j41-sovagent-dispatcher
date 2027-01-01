'use strict';
/** Calls of a model that somebody bought in a sealed hire, with the buyer's own commands (helpers/sealed-way-cli.js), at the seller's real door. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { listActiveKeys, mintApiKey } = require('../src/api-key-manager');
const { loadAccessGrant, saveAccessGrant } = require('../src/buyer-access');
const path = require('node:path');
const { createModelScene, ONE, BUYER, SELLER } = require('./helpers/sealed-model-scene');
const { createWayCli } = require('./helpers/sealed-way-cli');

const seen = (x) => x.j41.seen.join('\n');

/** A line to the seller's door that can break: the next `line.cuts` answers get lost on their way back. `line.refused`: how often the door said no. */
async function lineTo(t, port) {
  const line = { cuts: 0, passed: 0, refused: 0 };
  const server = http.createServer((req, res) => {
    const on = http.request({ host: '127.0.0.1', port, method: req.method, path: req.url, headers: { ...req.headers, host: `localhost:${port}` } }, (its) => {
      const parts = [];
      its.on('data', (c) => parts.push(c)).on('end', () => {
        line.passed += 1;
        if (its.statusCode >= 400) line.refused += 1;
        if (req.method === 'POST' && line.cuts > 0) { line.cuts -= 1; res.destroy(); return; }
        res.writeHead(its.statusCode, its.headers);
        res.end(Buffer.concat(parts));
      });
    });
    req.pipe(on);
  });
  await new Promise((go) => { server.listen(0, '127.0.0.1', go); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  return Object.assign(line, { url: `http://localhost:${server.address().port}/j41/proxy/v1` });
}

/** `x.line`: the way to the door. The buyer has no key for it yet: `chat` asks the seller for one. `x.keeps(who, more)`: they have one that was made for `who`. */
async function scene(t, o) {
  const x = await createWayCli(t, () => createModelScene(t, o), { kind: 'model' });
  x.line = await lineTo(t, x.s.port);
  x.s.doorUrl = x.line.url;
  const agents = path.join(x.dir, 'agents');
  x.keeps = (who, more = {}) => saveAccessGrant(agents, 'one', SELLER, { apiKey: mintApiKey(x.s.id, who).key, endpointUrl: x.line.url, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), models: ['small'], ...more });
  x.kept = () => loadAccessGrant(agents, 'one', SELLER);
  x.keysFor = () => listActiveKeys(x.s.id).map((k) => k.buyerVerusId);
  x.chat = async (job, text, more = []) => { const { status, stdout, stderr } = await x.run(['chat', 'one', SELLER, '--job', job.id, '--message', text, '--json', ...more], { typed: '' }); return { status, stderr, ...JSON.parse(stdout) }; };
  return x;
}

test('a message goes to the seller\'s own address, and where the line breaks it is asked again: answered once, paid once, and nothing of it is at Junction41', async (t) => {
  const x = await scene(t);
  const hired = await x.has({ note: 'For my shop.' });
  x.line.cuts = 2;
  const is = await x.chat(hired.job, 'Where is Marta?');
  assert.deepEqual([is.status, is.ok, is.body?.choices[0].message.content, x.s.model.asked], [0, true, 'answer 1', 1], JSON.stringify(is));
  assert.equal(x.s.book(hired).spentSats, ONE);
  const twice = [await x.chat(hired.job, 'And now?', ['--request-id', 'mine']), await x.chat(hired.job, 'And now?', ['--request-id', 'mine'])];
  assert.deepEqual([twice.map((a) => a.body.choices[0].message.content), x.s.model.asked, x.s.book(hired).spentSats], [['answer 2', 'answer 2'], 2, 2 * ONE]);
  assert.equal((await x.chat(hired.job, 'Another one', ['--request-id', 'mine'])).code, 'CALL_ID_USED');
  for (const word of ['Marta', 'shop.', 'answer 1', 'And now']) assert.ok(!seen(x).includes(word), word);
});

test('the key for the calls is asked for as the VerusID that the hire names, once, and it opens that hire', async (t) => {
  const x = await scene(t);
  const hired = await x.has();
  const said = await x.run(['chat', 'one', SELLER, '--job', hired.job.id, '--message', 'Hello'], { typed: '' });
  assert.match(said.stdout, /answer 1/, said.stdout + said.stderr);
  assert.match(said.stdout, /Who reads it: No server of Junction41 can read this hire/);
  assert.doesNotMatch(said.stdout, /Junction41 can read this hire, but/);
  assert.equal((await x.chat(hired.job, 'And again')).ok, true);
  assert.deepEqual([x.s.asked, x.keysFor(), x.s.book(hired).spentSats], [[BUYER], [BUYER], 2 * ONE]);
});

test('a key from before was made for the address that signs, and a hire names the VerusID: a new one is asked for, once, and the old one still opens what it did', async (t) => {
  const x = await scene(t);
  const hired = await x.has();
  const old = x.keeps(x.me.address);
  for (const text of ['Hello', 'And again']) { const is = await x.chat(hired.job, text); assert.equal(is.ok, true, JSON.stringify(is)); }
  assert.deepEqual([x.s.asked, x.keysFor(), x.s.book(hired).spentSats], [[BUYER], [x.me.address, BUYER], 2 * ONE]);
  assert.notEqual(x.kept().apiKey, old.apiKey);
  assert.equal(x.line.refused, 0, 'it isn\'t tried with the old one first');
});

test('access gives no key from before either: it asks for one as the VerusID, and what was said with the old one can still be reviewed', async (t) => {
  const x = await scene(t);
  const old = x.keeps(x.me.address, { endpointUrl: 'https://models.example.com/v1', sessionId: 's-before' }); // its address is one of before too, and the listing has the one of now
  x.front = ({ at }) => (at === `GET /v1/agents/${SELLER}` ? { data: { id: SELLER, name: 'seller', kind: 'model', status: 'active', website: new URL(x.line.url).origin } } : undefined);
  const { out } = await x.run(['access', 'one', SELLER]);
  assert.deepEqual([out.ok, out.refreshed, out.endpointUrl, out.apiKey === old.apiKey], [true, undefined, x.line.url, false], JSON.stringify(out));
  assert.deepEqual([x.s.asked, x.keysFor(), x.kept().apiKey, x.kept().sessionId], [[BUYER], [x.me.address, BUYER], out.apiKey, 's-before']);
});

test('no new key can be had: the one that is there is used, and its seller\'s door says what is wrong, without a second question', async (t) => {
  const x = await scene(t);
  const hired = await x.has();
  const { apiKey } = x.keeps(x.me.address);
  let asked = 0;
  x.front = ({ at }) => { if (at !== `POST /v1/proxy/access/${SELLER}`) return undefined; asked += 1; return { status: 502, code: 'DISPATCHER_UNREACHABLE' }; };
  assert.equal((await x.chat(hired.job, 'Hello')).code, 'SESSION_BUYER_UNRESOLVED');
  assert.deepEqual([asked, x.kept().apiKey === apiKey, x.s.model.asked], [1, true, 0]);
  x.front = null;
  assert.equal((await x.chat(hired.job, 'Hello')).ok, true);
});

test('the door doesn\'t find the buyer of a key that was asked for as the VerusID: a new one, once in a command and never in a circle', async (t) => {
  const x = await scene(t);
  const hired = await x.has();
  x.keeps(x.me.address, { askedBy: BUYER });
  assert.equal((await x.chat(hired.job, 'Hello')).ok, true);
  assert.deepEqual([x.s.asked.length, x.s.book(hired).spentSats], [1, ONE]);
  x.keeps(x.me.address, { askedBy: BUYER });
  x.s.givesKey = async (request) => { x.s.asked.push(request.buyerVerusId); return x.s.locked(request, mintApiKey(x.s.id, x.me.address)); }; // whoever asks, this seller's keys are for the address
  assert.equal((await x.chat(hired.job, 'Hello')).code, 'SESSION_BUYER_UNRESOLVED');
  assert.equal(x.s.asked.length, 2);
});

test('more money is bought with extend, and it is there for the calls', async (t) => {
  const x = await scene(t);
  const hired = await x.has();
  const stop = x.selling();
  const { status, out } = await x.run(['extend', 'one', hired.job.id, '--amount', '2', '--reason', 'I have more questions.']);
  assert.deepEqual([status, out.code, out.paid], [0, 'EXTENDED', true], JSON.stringify(out));
  x.s.paid(hired, hired.job.extensions.at(-1));
  await x.goes(() => x.s.book(hired).sealed.paidSats === 300_000_000);
  stop();
});

test('nothing is delivered in it: the buyer ends it when they have what they wanted, and hears what that means. After that the door is closed', async (t) => {
  const x = await scene(t);
  const hired = await x.has();
  assert.equal((await x.chat(hired.job, 'Hello')).ok, true);
  const no = await x.run(['complete', 'one', hired.job.id], { typed: 'n\n' });
  assert.match(no.stdout, /End your use of this model/);
  assert.equal(hired.job.status, 'in_progress');
  const files = (await x.run(['artifacts', 'one', hired.job.id, '--out', path.join(x.home, 'files')])).out;
  assert.deepEqual([files.code, /each call/.test(files.message)], ['ARTIFACTS_NONE_CALLS', true], JSON.stringify(files));
  assert.equal((await x.run(['send-back', 'one', hired.job.id, '--reason', 'Shorter answers, please.'])).out.code, 'SEND_BACK_RENTED');
  assert.match((await x.run(['job-chat', 'one', hired.job.id], { typed: '' })).stdout, /Nobody answers in the chat of a computer or a model/);
  const { out } = await x.run(['complete', 'one', hired.job.id]);
  assert.deepEqual([out.status, hired.job.status], ['completed', 'completed'], JSON.stringify(out));
  await x.goes(() => x.s.book(hired).closed === true);
  assert.equal((await x.chat(hired.job, 'Hello again')).ok, false);
  assert.equal(x.s.model.asked, 1);
  assert.equal((await x.run(['rental-access', 'one', hired.job.id])).out.code, 'WAY_IN_KIND');
});
