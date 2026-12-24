'use strict';
/**
 * A sealed hire in which nothing was made: nothing is delivered, the buyer is told once, and the next worker does the work. The real
 * worker as a program of its own.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createWorkScene } = require('./helpers/sealed-work-scene');
const { GOT_IT, NO_WORK } = require('../src/model-outage');

const times = (texts, text) => texts.filter((x) => x === text).length;
const stateOf = (s, h) => s.program.seller.list().find((x) => x.jobId === h.job.id);

test('the model is away until the end: no delivery, and the work once it is back', async (t) => {
  const s = await createWorkScene(t);
  s.model.isAway = true;
  const h = await s.works('Translate MARKER-ORDER.');
  await s.goes(() => s.model.asked('MARKER-ORDER') > 0, 'the model was never asked');
  await h.ends();
  await h.hears(NO_WORK);
  await s.goes(() => s.boxes[0].isEnded, 'it stayed');
  assert.deepEqual([h.job.status, h.job.deliveries ?? 0], ['in_progress', 0]);
  await s.goes(() => stateOf(s, h).code === 'WORKER_ENDED', 'the seller doesn\'t see it');

  s.model.isAway = false;
  s.pass(61_000); // it is tried again after a minute
  await s.goes(() => h.job.status === 'delivered', 'the next worker never delivered');
  const [work] = await h.delivered();
  assert.match(work.text, /^Answer to: Translate MARKER-ORDER\./);
  assert.equal(times(await h.texts(), NO_WORK), 1);
});

test('a backend of the seller\'s that says nothing at first: its later answer reaches the buyer', async (t) => {
  let says = {};
  const events = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const { event } = JSON.parse(body);
    events.push(event);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(event === 'message' ? says : {}));
  });
  await new Promise((go) => { server.listen(0, '127.0.0.1', go); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const s = await createWorkScene(t, { env: { J41_EXECUTOR: 'webhook', J41_EXECUTOR_URL: `http://127.0.0.1:${server.address().port}` } });
  const h = await s.works('Translate MARKER-ORDER.');
  await h.hears(GOT_IT);
  await h.ends();
  await h.hears(NO_WORK);
  await s.goes(() => s.boxes[0].isEnded, 'it stayed');
  assert.equal(h.job.status, 'in_progress');
  await s.goes(() => stateOf(s, h).code === 'WORKER_ENDED');
  s.pass(61_000);
  says = { message: 'Übersetzt.' };
  await s.goes(() => h.job.status === 'delivered', 'the next worker never delivered');
  assert.equal((await h.delivered())[0].text, 'Übersetzt.');
  const texts = await h.texts();
  assert.deepEqual([times(texts, 'Übersetzt.'), times(texts, NO_WORK), times(texts, GOT_IT)], [1, 1, 1]);
});
