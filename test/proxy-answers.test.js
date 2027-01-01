'use strict';
/**
 * A call of a model whose answer got lost on its way is asked for again, and paid once: the buyer's program names each call (Idempotency-Key), and the seller's door
 * knows it again. And a hire that Junction41 can't read: what it paid for, at which prices, and what it used stand with its seller, so no call asks Junction41.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-proxy-answers-'));
process.env.HOME = HOME;
os.homedir = () => HOME;
process.env.J41_ALLOW_LOCAL_UPSTREAM = '1';

const SELLER = 'iSellerSellerSellerSellerSellerSe1';
const BUYER = 'iBuyerBuyerBuyerBuyerBuyerBuyerBu1';
const JOB = '00000000-0000-4000-8000-000000000001';
const PRICES = [{ model: 'm', inputTokenRate: 0.001, outputTokenRate: 0.001 }];
const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
const ours = (id) => /\/src\/(?:session-allowance|proxy-handler|proxy-answers|api-key-manager)\.js$/.test(id);

/** A model that counts what it is asked, the door before it, and a buyer. `door()` gives a new one, as after a new start of the seller's program. */
async function scene(t, { answer = () => ({}), config = {} } = {}) {
  const at = { asked: 0, jobs: 0, hold: null };
  const model = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => { b += d; });
    req.on('end', async () => {
      const no = ++at.asked;
      await at.hold;
      const body = JSON.parse(b);
      const { status = 200, dies = false } = answer(no);
      const said = { choices: [{ [body.stream ? 'delta' : 'message']: { content: `answer ${no}` } }], usage: { prompt_tokens: 3, completion_tokens: 2 } };
      if (status !== 200) { res.writeHead(status, { 'content-type': 'application/json' }); res.end('{"error":"busy"}'); return; }
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify(said)}\n\n`);
        if (dies) res.destroy(); else res.end('data: [DONE]\n\n');
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(said));
    });
  });
  const agentId = `agent-${await listen(model)}`;
  const job = { id: JOB, status: 'in_progress', amount: 100, sellerVerusId: SELLER, buyerVerusId: BUYER, payment: { verified: true } };
  const doors = [];
  t.after(() => { for (const s of [...doors, model]) { s.closeAllConnections(); s.close(); } });
  for (const how of ['log', 'warn', 'error']) if (!console[how].mock) t.mock.method(console, how, () => {});
  async function door() {
    for (const id of Object.keys(require.cache)) if (ours(id)) delete require.cache[id];
    require('../src/access-contract-admission.js')._resetPools();
    const { handleProxyRequest } = require('../src/proxy-handler.js');
    const configs = new Map([[agentId, {
      endpointUrl: `http://127.0.0.1:${model.address().port}/v1`, allowPrivate: true, identity: SELLER, iAddress: SELLER, modelPricing: PRICES, upstreamModelAlias: {},
      getJob: async () => { at.jobs++; return at.job ?? job; }, ...config,
    }]]);
    const its = http.createServer((req, res) => {
      let b = '';
      req.on('data', (d) => { b += d; });
      req.on('end', () => handleProxyRequest(req, res, configs, b));
    });
    const port = await listen(its);
    doors.push(its);
    const keys = {};
    /** `leaves`: the buyer's line breaks as soon as the model has been asked. */
    return (id, { text = 'hi', stream = false, buyer = BUYER, leaves = false, max = 10 } = {}) => new Promise((resolve, reject) => {
      const key = (keys[buyer] ??= require('../src/api-key-manager.js').mintApiKey(agentId, buyer).key);
      const r = http.request({
        agent: false, port, host: '127.0.0.1', method: 'POST', path: '/j41/proxy/v1/chat/completions',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(id && { 'idempotency-key': id }) },
      }, (res) => {
        let said = '';
        res.on('data', (d) => { said += d; });
        res.on('end', () => resolve({ code: res.statusCode, left: res.headers['x-j41-session-remaining'], again: res.headers['retry-after'], text: /answer \d+/.exec(said)?.[0] ?? null, said }));
        res.on('error', (e) => (leaves ? resolve(null) : reject(e)));
      });
      r.on('error', (e) => (leaves ? resolve(null) : reject(e)));
      r.end(JSON.stringify({ model: 'm', stream, j41JobId: JOB, max_tokens: max, messages: [{ role: 'user', content: text }] }));
      if (leaves) { const before = at.asked; const look = setInterval(() => { if (at.asked > before) { clearInterval(look); r.destroy(); } }, 5); }
    });
  }
  const file = path.join(HOME, '.j41', 'dispatcher', 'agents', agentId, 'sessions', `${JOB}.json`);
  return { at, agentId, door, file, session: () => JSON.parse(fs.readFileSync(file, 'utf8')), allowance: () => require('../src/session-allowance.js') };
}
const ONE = 500_000; // 3 + 2 tokens at 0.001 each, in satoshis
const until = async (is) => { for (let i = 0; i < 400 && !is(); i++) await new Promise((r) => setTimeout(r, 5)); assert.ok(is()); };

for (const stream of [false, true]) {
  test(`an answer that got lost comes again with the same words, and is counted once${stream ? ' (as a stream)' : ''}`, async (t) => {
    const s = await scene(t);
    const call = await s.door();
    assert.equal((await call('call-1', { stream })).text, 'answer 1');
    const again = await call('call-1', { stream });
    assert.deepEqual([again.code, again.text], [200, 'answer 1']);
    assert.deepEqual([s.at.asked, s.session().spentSats, s.session().reservedSats], [1, ONE, 0]);
    assert.equal((await call('call-2', { stream })).text, 'answer 2');
    assert.equal(s.session().spentSats, 2 * ONE);
  });

  test(`a line that breaks while the model still thinks: the same call waits for that answer${stream ? ' (as a stream)' : ''}`, async (t) => {
    const s = await scene(t);
    let go; s.at.hold = new Promise((r) => { go = r; });
    const call = await s.door();
    await call('call-1', { stream, leaves: true });
    const again = call('call-1', { stream });
    await new Promise((r) => setTimeout(r, 50));
    go();
    assert.equal((await again).text, 'answer 1');
    assert.deepEqual([s.at.asked, s.session().spentSats, s.session().reservedSats], [1, ONE, 0]);
  });
}

test('a call that wasn\'t named is a new one each time', async (t) => {
  const s = await scene(t);
  const call = await s.door();
  assert.deepEqual([(await call(null)).text, (await call(null)).text], ['answer 1', 'answer 2']);
  assert.equal(s.session().spentSats, 2 * ONE);
});

test('the same name for another question is refused, and so is a name that is none', async (t) => {
  const s = await scene(t);
  const call = await s.door();
  await call('call-1');
  const other = await call('call-1', { text: 'something else' });
  assert.deepEqual([other.code, JSON.parse(other.said).code], [409, 'CALL_ID_USED']);
  assert.equal((await call('x'.repeat(201))).code, 400);
  assert.deepEqual([s.at.asked, s.session().spentSats], [1, ONE]);
});

test('an answer goes only to the buyer who paid for it', async (t) => {
  const s = await scene(t);
  const call = await s.door();
  await call('call-1');
  const other = await call('call-1', { buyer: 'iOtherOtherOtherOtherOtherOtherOt1' });
  assert.equal(other.text, null);
  assert.equal(s.at.asked, 1);
});

test('a call that failed cost nothing, and with the same name it is made anew', async (t) => {
  const s = await scene(t, { answer: (no) => ({ status: no === 1 ? 503 : 200 }) });
  const call = await s.door();
  assert.equal((await call('call-1')).code, 503);
  assert.equal(s.session().spentSats, 0);
  assert.equal((await call('call-1')).text, 'answer 2');
  assert.equal(s.session().spentSats, ONE);
});

test('a call that was turned down before the model was asked leaves its name free: the same one isn\'t kept waiting', async (t) => {
  const s = await scene(t);
  const call = await s.door();
  const soon = (its) => Promise.race([its, new Promise((r) => { setTimeout(() => r({ code: 'no answer' }), 3000).unref(); })]);
  const tooLong = { max: 10_000_000 };
  const first = await call('call-1', tooLong);
  assert.ok(first.code >= 400, first.said);
  assert.equal((await soon(call('call-1', tooLong))).code, first.code);
  assert.equal((await soon(call('call-1'))).text, 'answer 1');
  assert.deepEqual([s.at.asked, s.session().spentSats], [1, ONE]);
});

test('whoever waits for a call that fails then makes it themselves', async (t) => {
  const s = await scene(t, { answer: (no) => ({ status: no === 1 ? 503 : 200 }) });
  let go; s.at.hold = new Promise((r) => { go = r; });
  const call = await s.door();
  const first = call('call-1');
  await until(() => s.at.asked === 1);
  const second = call('call-1');
  await new Promise((r) => setTimeout(r, 50));
  go();
  assert.equal((await first).code, 503);
  assert.equal((await second).text, 'answer 2');
  assert.equal(s.session().spentSats, ONE);
});

test('after a new start of the seller\'s program the words are gone: the same call is answered once more, and costs nothing', async (t) => {
  const s = await scene(t);
  await (await s.door())('call-1');
  const call = await s.door();
  const again = await call('call-1');
  assert.deepEqual([again.code, again.text], [200, 'answer 2']);
  assert.deepEqual([s.session().spentSats, s.session().reservedSats], [ONE, 0]);
  assert.equal((await call('call-1')).text, 'answer 2', 'and from then on it is there again');
  assert.equal(s.at.asked, 2);
  const other = await (await s.door())('call-1', { text: 'something else' });
  assert.deepEqual([other.code, JSON.parse(other.said).code], [409, 'CALL_ID_USED']);
  assert.ok(!fs.readFileSync(s.file, 'utf8').includes('answer'), 'no words of it stand on the disk');
});

test('an answer that had to make room isn\'t given for nothing: the call counts as a new one', async (t) => {
  const s = await scene(t);
  const call = await s.door();
  await call('call-1');
  require('../src/proxy-answers.js').answers.forget();
  assert.equal((await call('call-1')).text, 'answer 2');
  assert.equal(s.session().spentSats, 2 * ONE);
});

test('what a hire used is added up with what it cost, over a new start too', async (t) => {
  const s = await scene(t);
  await (await s.door())('call-1');
  const call = await s.door();
  await call('call-2');
  await call('call-2');
  assert.deepEqual(s.session().used, { calls: 2, input: 6, output: 4 });
  s.allowance().closeSession({ agentId: s.agentId, jobId: JOB });
  assert.deepEqual([s.session().used, s.session().closed, s.session().spentSats], [{ calls: 2, input: 6, output: 4 }, true, 2 * ONE]);
});

// ── a hire that Junction41 can't read ─────────────────────────────────────────

const SEALED = { buyer: BUYER, paidSats: 10_000_000_000, isOpen: true, models: PRICES, limits: {}, isOffer: true };

test('sealed: no call asks Junction41, and the hire has what its seller\'s program wrote down', async (t) => {
  const s = await scene(t);
  const call = await s.door();
  s.allowance().setSealed({ agentId: s.agentId, jobId: JOB, sealed: SEALED });
  const its = await call('call-1');
  assert.deepEqual([its.code, its.left], [200, '99.99500000']);
  assert.equal((await (await s.door())('call-2')).left, '99.99000000', 'and after a new start');
  assert.equal(s.at.jobs, 0);
});

test('sealed: it goes no further than what was paid, and with more money it goes on', async (t) => {
  const s = await scene(t, { config: { modelPricing: [{ model: 'm', inputTokenRate: 1e-7, outputTokenRate: 0.0001 }] } });
  const call = await s.door();
  const models = [{ model: 'm', inputTokenRate: 1e-7, outputTokenRate: 0.0001 }];
  s.allowance().setSealed({ agentId: s.agentId, jobId: JOB, sealed: { ...SEALED, models, paidSats: 100_000 } });
  const no = await call('call-1');
  assert.deepEqual([no.code, JSON.parse(no.said).code], [402, 'SESSION_EXHAUSTED']);
  assert.match(JSON.parse(no.said).message, /Extend/);
  s.allowance().setSealed({ agentId: s.agentId, jobId: JOB, sealed: { ...SEALED, models, paidSats: 100_000_000 } });
  assert.equal((await call('call-1')).code, 200);
  assert.equal(s.at.asked, 1);
});

test('sealed: the prices, the models and the limits are the ones of the day it was ordered', async (t) => {
  const s = await scene(t, { config: { modelPricing: [{ model: 'm', inputTokenRate: 1, outputTokenRate: 1 }], rateLimits: { requestsPerMinute: 1 } } });
  const call = await s.door();
  s.allowance().setSealed({ agentId: s.agentId, jobId: JOB, sealed: { ...SEALED, limits: { requestsPerMinute: 2 } } });
  assert.deepEqual([(await call('a')).code, (await call('b')).code, (await call('c')).code], [200, 200, 429]);
  assert.equal(s.session().spentSats, 2 * ONE);
});

test('sealed: another buyer gets nothing of it, nor does anybody while it rests or once it is over', async (t) => {
  const s = await scene(t, { config: { getIdentityKeys: async (id) => ({ iaddress: id }) } });
  const call = await s.door();
  const set = (more) => s.allowance().setSealed({ agentId: s.agentId, jobId: JOB, sealed: { ...SEALED, ...more } });
  set();
  const other = await call('a', { buyer: 'iOtherOtherOtherOtherOtherOtherOt1' });
  assert.deepEqual([other.code, JSON.parse(other.said).code], [409, 'SESSION_NOT_OPEN']);
  set({ isOpen: false });
  assert.deepEqual([(await call('b')).code, JSON.parse((await call('b')).said).code], [409, 'SESSION_NOT_OPEN']);
  set({ isOpen: true });
  assert.equal((await call('b')).code, 200);
  s.allowance().closeSession({ agentId: s.agentId, jobId: JOB });
  assert.equal(set({ isOpen: true }).session.closed, true, 'one that is over isn\'t opened again');
  assert.equal(JSON.parse((await call('c')).said).code, 'SESSION_CLOSED');
  assert.equal(s.at.jobs, 0);
});

test('sealed: without what its seller\'s program wrote down, the door opens nothing by itself, and has the program look', async (t) => {
  const early = [];
  const s = await scene(t, { config: { cameEarly: (jobId) => early.push(jobId) } });
  s.at.job = { id: JOB, status: 'in_progress', amount: 100, sellerVerusId: SELLER, buyerVerusId: BUYER, payment: { verified: true }, sealed: { v: 1 } };
  const its = await (await s.door())('call-1');
  assert.deepEqual([its.code, JSON.parse(its.said).code, early, fs.existsSync(s.file)], [409, 'SESSION_NOT_OPEN', [JOB], false]);
  assert.deepEqual([its.again, /Send the same call again in a moment/.test(JSON.parse(its.said).message)], ['2', true]);
  s.at.job.status = 'completed';
  const over = await (await s.door())('call-2');
  assert.deepEqual([over.code, over.again, JSON.parse(over.said).message], [409, undefined, 'This job is not an open session.']);
});
