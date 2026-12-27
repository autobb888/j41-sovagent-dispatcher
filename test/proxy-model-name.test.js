'use strict';
/** An answer names the model that made it. A seller may let another one answer than the buyer asked for; the price stays that of the one asked for. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-proxy-model-'));
process.env.HOME = HOME;
os.homedir = () => HOME;
process.env.J41_ALLOW_LOCAL_UPSTREAM = '1';

const undici = require('undici');
const { mintApiKey } = require('../src/api-key-manager.js');
const { _resetPools } = require('../src/access-contract-admission.js');
const { handleProxyRequest } = require('../src/proxy-handler.js');

const SELLER = 'iSellerSellerSellerSellerSellerSe1';
const BUYER = 'iBuyerBuyerBuyerBuyerBuyerBuyerBu1';
const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));

/** One call for `m` at a seller whose provider names itself `names` (or not at all). */
async function answerOf(t, { names, alias, stream = false, host = null }) {
  _resetPools();
  const asked = [];
  const model = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => { b += d; });
    req.on('end', () => {
      const body = JSON.parse(b);
      asked.push(body.model);
      const said = { ...(names && { model: names }), choices: [{ [body.stream ? 'delta' : 'message']: { content: 'hello' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } };
      if (body.stream) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(`data: ${JSON.stringify(said)}\n\ndata: [DONE]\n\n`); return; }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(said));
    });
  });
  const port = await listen(model);
  const endpointUrl = host ? `https://${host}/v1` : `http://127.0.0.1:${port}/v1`;
  if (host) {
    const { fetch } = undici;
    t.mock.method(undici, 'fetch', (url, o) => fetch(String(url).replace(endpointUrl, `http://127.0.0.1:${port}/v1`), { ...o, dispatcher: undefined }));
  }
  const agentId = `agent-${port}`;
  const configs = new Map([[agentId, {
    endpointUrl, allowPrivate: true, identity: SELLER, iAddress: SELLER, modelPricing: [{ model: 'm', inputTokenRate: 0.001, outputTokenRate: 0.001 }], upstreamModelAlias: alias ? { m: alias } : {},
    getJob: async (id) => ({ id, status: 'in_progress', amount: 100, sellerVerusId: SELLER, buyerVerusId: BUYER }),
  }]]);
  const door = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => { b += d; });
    req.on('end', () => handleProxyRequest(req, res, configs, b));
  });
  const doorPort = await listen(door);
  t.after(() => { for (const s of [door, model]) { s.closeAllConnections(); s.close(); } });
  for (const how of ['log', 'warn', 'error']) if (!console[how].mock) t.mock.method(console, how, () => {});
  const said = await new Promise((resolve, reject) => {
    const r = http.request({ agent: false, port: doorPort, host: '127.0.0.1', method: 'POST', path: '/j41/proxy/v1/chat/completions', headers: { authorization: `Bearer ${mintApiKey(agentId, BUYER).key}` } }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; });
      res.on('end', () => resolve({ code: res.statusCode, named: res.headers['x-j41-model'], text }));
    });
    r.on('error', reject);
    r.end(JSON.stringify({ model: 'm', stream, j41JobId: '00000000-0000-4000-8000-000000000001', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }));
  });
  assert.equal(said.code, 200, said.text);
  return { asked: asked[0], named: said.named, body: stream ? JSON.parse(/data: (\{.*\})/.exec(said.text)[1]).model : JSON.parse(said.text).model };
}

test('where another model answers than the one asked for, the head and the answer name that one', async (t) => {
  assert.deepEqual(await answerOf(t, { names: 'small', alias: 'small' }), { asked: 'small', named: 'small', body: 'small' });
  assert.deepEqual(await answerOf(t, { names: 'small', alias: 'small', stream: true }), { asked: 'small', named: 'small', body: 'small' });
  assert.deepEqual(await answerOf(t, { names: 'm' }), { asked: 'm', named: 'm', body: 'm' });
});

test('the provider\'s own word on it comes first, and without one it is the model that was asked there', async (t) => {
  assert.deepEqual(await answerOf(t, { names: 'm-2026-12' }), { asked: 'm', named: 'm-2026-12', body: 'm-2026-12' });
  assert.equal((await answerOf(t, { alias: 'small' })).named, 'small');
  assert.equal((await answerOf(t, { names: 'a\r\nb', alias: 'small' })).named, 'small', 'a name that can\'t stand in a head');
  // NVIDIA is asked for a stream, and the buyer gets one answer.
  assert.deepEqual(await answerOf(t, { alias: 'small', host: 'integrate.api.nvidia.com' }), { asked: 'small', named: 'small', body: 'small' });
});
