'use strict';
/**
 * Two buyers of one model at once, over real connections: nobody waits for another's answer where the provider takes more than one
 * call at a time, and nothing is sent or paid for a caller who has gone while they waited.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-proxy-line-'));
process.env.HOME = HOME;
os.homedir = () => HOME;
process.env.J41_ALLOW_LOCAL_UPSTREAM = '1';

const undici = require('undici');
const { mintApiKey } = require('../src/api-key-manager.js');
const { readSession } = require('../src/session-allowance.js');
const { poolFor, poolStats, _resetPools } = require('../src/access-contract-admission.js');
const { handleProxyRequest } = require('../src/proxy-handler.js');

const SELLER = 'iSellerSellerSellerSellerSellerSe1';
const buyerId = (n) => `iBuyer${n.repeat(28)}`;
const jobId = (n) => `00000000-0000-4000-8000-0000000000${n.charCodeAt(0).toString(16).padStart(2, '0')}`;
const nap = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, is, ms = 5000) {
  for (const end = Date.now() + ms; !is();) { if (Date.now() > end) throw new Error(`timed out: ${what}`); await nap(10); }
}
const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));

/** A model that answers when it is told to, and a seller's door before it. `host`: what the seller's address of the model says. */
async function shop(t, { host = null, agentId = `agent-${Math.random().toString(36).slice(2, 8)}` } = {}) {
  _resetPools();
  const at = []; // the calls that are at the model now: { who, answer() }
  const came = [];
  const model = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => { b += d; });
    req.on('end', () => {
      const body = JSON.parse(b);
      const who = body.messages[0].content;
      came.push(who);
      const call = { who, answer() {
        at.splice(at.indexOf(call), 1);
        const usage = { prompt_tokens: 100, completion_tokens: 1000 };
        if (body.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: 'hello' } }], usage })}\n\ndata: [DONE]\n\n`);
        } else { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { content: 'hello' } }], usage })); }
      } };
      at.push(call);
    });
  });
  const port = await listen(model);
  const endpointUrl = host ? `https://${host}` : `http://127.0.0.1:${port}`;
  if (host) { // the only thing that is made up: where that name leads
    const { fetch } = undici;
    t.mock.method(undici, 'fetch', (url, o) => fetch(String(url).replace(endpointUrl, `http://127.0.0.1:${port}`), { ...o, dispatcher: undefined }));
  }
  const configs = new Map([[agentId, {
    endpointUrl, allowPrivate: true, identity: SELLER, iAddress: SELLER, modelPricing: [{ model: 'm', inputTokenRate: 0.001, outputTokenRate: 0.001 }],
    getJob: async (id) => ({ id, status: 'in_progress', amount: 100, sellerVerusId: SELLER, buyerVerusId: buyerId(String.fromCharCode(parseInt(id.slice(-2), 16))) }),
  }]]);
  const door = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => { b += d; });
    req.on('end', () => handleProxyRequest(req, res, configs, b));
  });
  const doorPort = await listen(door);
  t.after(() => { for (const s of [door, model]) { s.closeAllConnections(); s.close(); } });
  for (const how of ['log', 'warn', 'error']) t.mock.method(console, how, () => {});
  /** One call of the buyer `n`: { said, code, done, leave() } */
  function call(n, { stream = false } = {}) {
    const c = { said: '', code: null };
    c.done = new Promise((resolve) => {
      const r = http.request({ agent: false, port: doorPort, host: '127.0.0.1', method: 'POST', path: '/j41/proxy/v1/chat/completions', headers: { authorization: `Bearer ${mintApiKey(agentId, buyerId(n)).key}` } }, (res) => {
        c.code = res.statusCode;
        res.on('data', (d) => { c.said += d; });
        res.on('end', resolve);
        res.on('error', resolve);
      });
      r.on('error', resolve);
      r.end(JSON.stringify({ model: 'm', stream, j41JobId: jobId(n), max_tokens: 1000, messages: [{ role: 'user', content: n }] }));
      c.leave = () => r.destroy();
    });
    return c;
  }
  /** What the hire of `n` has used up, and what is kept back for calls that are under way. */
  const hire = (n) => { const h = readSession(agentId, jobId(n)); return h && { spent: h.spentSats, kept: h.reservedSats }; };
  return { at, came, call, hire, endpointUrl, answer: (n) => at.find((c) => c.who === n).answer() };
}

test('a buyer\'s call goes to the model at once while another buyer\'s is still being answered', async (t) => {
  const s = await shop(t);
  const a = s.call('A');
  await until('A at the model', () => s.at.length === 1);
  const b = s.call('B');
  await until('B at the model beside A', () => s.at.length === 2);
  s.answer('B');
  await b.done;
  assert.equal(b.code, 200);
  assert.equal(a.code, null, 'A still waits for its own');
  s.answer('A');
  await a.done;
  assert.equal(a.code, 200);
});

test('NVIDIA takes one call at a time: who waits is told so, and who leaves meanwhile pays nothing and holds no place', async (t) => {
  const s = await shop(t, { host: 'integrate.api.nvidia.com' });
  const a = s.call('A');
  await until('A at the model', () => s.at.length === 1);
  const b = s.call('B', { stream: true });
  await until('B hears that it waits', () => b.said.includes(': j41-wait'));
  assert.deepEqual([b.code, s.came], [200, ['A']]);
  assert.ok(s.hire('B').kept > 0);
  b.leave();
  await until('B has back what was kept for it', () => s.hire('B').kept === 0);
  assert.equal(poolStats()[0].active, 1, 'only A holds a place');
  const c = s.call('C');
  await until('C has its place', () => poolStats()[0].active === 2);
  assert.deepEqual(s.came, ['A']);
  s.answer('A');
  await until('C at the model', () => s.at.length === 1);
  s.answer('C');
  await Promise.all([a.done, c.done]);
  assert.deepEqual([s.came, c.code, s.hire('B')], [['A', 'C'], 200, { spent: 0, kept: 0 }]);
  assert.ok(s.hire('A').spent > 0);
});

test('who leaves while they wait for a free place of the seller: nothing is sent, nothing is paid', async (t) => {
  const s = await shop(t);
  poolFor(s.endpointUrl, { maxConcurrent: 1 });
  const a = s.call('A');
  await until('A at the model', () => s.at.length === 1);
  const b = s.call('B');
  await until('B in the line', () => poolStats()[0].queued === 1);
  b.leave();
  await b.done;
  await nap(50); // the door hears of it
  s.answer('A');
  await a.done;
  await until('B has back what was kept for it', () => s.hire('B').kept === 0);
  assert.equal(s.hire('B').spent, 0);
  assert.deepEqual([s.came, poolStats()[0].active, poolStats()[0].queued], [['A'], 0, 0]);
  const again = s.call('B'); // and nothing of B's hangs
  await until('B at the model', () => s.at.length === 1);
  s.answer('B');
  await again.done;
  assert.equal(again.code, 200);
});
