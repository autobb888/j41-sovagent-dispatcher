'use strict';
/** The buyer's call of a model at its seller's door: a line that breaks is asked again with the same name, so nothing is paid twice (src/sealed-model-call.js). */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { callModel } = require('../src/sealed-model-call');

/** `answers`: what each request gets, in turn: 'cut', 'half', or [status, body, headers]. */
async function door(t, answers) {
  const got = [];
  const server = http.createServer((req, res) => {
    const parts = [];
    req.on('data', (c) => parts.push(c)).on('end', () => {
      got.push({ url: req.url, name: req.headers['idempotency-key'], key: req.headers.authorization, body: JSON.parse(Buffer.concat(parts)) });
      const is = answers.shift();
      if (is === 'cut') return void res.destroy();
      if (is === 'half') { res.writeHead(200, { 'content-type': 'application/json', 'content-length': 100 }); res.write('{"id":'); return void setTimeout(() => res.destroy(), 20); }
      const [status, body, headers = {}] = is;
      res.writeHead(status, headers);
      return void res.end(typeof body === 'string' ? body : JSON.stringify(body));
    });
  });
  await new Promise((go) => { server.listen(0, '127.0.0.1', go); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { got, url: `http://127.0.0.1:${server.address().port}/j41/proxy/v1/chat/completions` };
}
const BODY = { model: 'small', messages: [{ role: 'user', content: 'Hello' }], j41JobId: 'x' };
const call = (d, more) => callModel({ url: d.url, apiKey: 'sk-1', body: BODY, callId: 'c-1', sleep: async () => {}, ...more });

test('a line that broke, before the answer or in the middle of it, is asked again as the same call', async (t) => {
  const d = await door(t, ['cut', 'half', [502, '<html>the tunnel is down</html>'], [200, { id: 'a' }, { 'x-j41-session': 's', 'x-j41-session-remaining': '1.5' }]]);
  const is = await call(d);
  assert.deepEqual([is.status, is.body, is.sessionId, is.headers['x-j41-session-remaining']], [200, { id: 'a' }, 's', '1.5']);
  assert.deepEqual(d.got.map((g) => g.name), ['c-1', 'c-1', 'c-1', 'c-1']);
  assert.deepEqual([d.got[3].key, d.got[3].body], ['Bearer sk-1', BODY]);
});

test('what the seller says itself is the answer, also when it is a no: it isn\'t asked again', async (t) => {
  for (const [status, code] of [[402, 'SESSION_EXHAUSTED'], [502, 'UPSTREAM_FAILED'], [409, 'CALL_ID_USED']]) {
    const d = await door(t, [[status, { code, message: 'No.' }]]);
    await assert.rejects(call(d), (e) => e.statusCode === status && e.responseBody.code === code);
    assert.equal(d.got.length, 1);
  }
});

test('when no answer comes at all, the name of the call is said, so that the same one can be asked later', async (t) => {
  const d = await door(t, ['cut', 'cut', 'cut', 'cut', 'cut']);
  await assert.rejects(call(d), (e) => e.code === 'CHAT_NO_ANSWER' && e.callId === 'c-1' && /--request-id c-1/.test(e.message) && /isn't paid twice/.test(e.message));
  assert.equal(d.got.length, 4);
});
