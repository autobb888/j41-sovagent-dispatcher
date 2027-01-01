'use strict';
/** Calls of a model that somebody bought in a sealed hire, with the buyer's own commands (helpers/sealed-way-cli.js), at the seller's real door. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { mintApiKey } = require('../src/api-key-manager');
const { saveAccessGrant } = require('../src/buyer-access');
const path = require('node:path');
const { createModelScene, ONE, BUYER, SELLER } = require('./helpers/sealed-model-scene');
const { createWayCli } = require('./helpers/sealed-way-cli');

const seen = (x) => x.j41.seen.join('\n');

/** A line to the seller's door that can break: the next `line.cuts` answers get lost on their way back. */
async function lineTo(t, port) {
  const line = { cuts: 0, passed: 0 };
  const server = http.createServer((req, res) => {
    const on = http.request({ host: '127.0.0.1', port, method: req.method, path: req.url, headers: { ...req.headers, host: `localhost:${port}` } }, (its) => {
      const parts = [];
      its.on('data', (c) => parts.push(c)).on('end', () => {
        line.passed += 1;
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

/** `x.line`: the way to the door; the buyer has a key for it. */
async function scene(t, o) {
  const x = await createWayCli(t, () => createModelScene(t, o), { kind: 'model' });
  x.line = await lineTo(t, x.s.port);
  saveAccessGrant(path.join(x.dir, 'agents'), 'one', SELLER, { apiKey: mintApiKey(x.s.id, BUYER).key, endpointUrl: x.line.url, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), models: ['small'] });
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
  const { out } = await x.run(['complete', 'one', hired.job.id]);
  assert.deepEqual([out.status, hired.job.status], ['completed', 'completed'], JSON.stringify(out));
  await x.goes(() => x.s.book(hired).closed === true);
  assert.equal((await x.chat(hired.job, 'Hello again')).ok, false);
  assert.equal(x.s.model.asked, 1);
  assert.equal((await x.run(['rental-access', 'one', hired.job.id])).out.code, 'WAY_IN_KIND');
});
  assert.equal((await x.run(['send-back', 'one', hired.job.id, '--reason', 'Shorter answers, please.'])).out.code, 'SEND_BACK_RENTED');
  assert.match((await x.run(['job-chat', 'one', hired.job.id], { typed: '' })).stdout, /Nobody answers in the chat of a computer or a model/);
