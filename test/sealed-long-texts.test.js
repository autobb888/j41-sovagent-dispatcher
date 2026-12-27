'use strict';
/**
 * Long answers in a sealed hire: the real worker, a made-up model that says as much as the test wants. A text that doesn't fit into one
 * message goes in parts, long work goes as a file, and nothing of either is left out.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createWorkScene } = require('./helpers/sealed-work-scene');
const { GOT_IT } = require('../src/model-outage');

const stateOf = (s, h) => s.program.seller.list().find((x) => x.jobId === h.job.id);
const LINES = Array.from({ length: 5000 }, (_, i) => `${i % 10}`).join('\n'); // 10,000 bytes, and half of them line ends
const TEXTS = {
  '5 KB': 'Five thousand. '.repeat(340), '15 KB with many line ends': `${LINES}\n${LINES.slice(0, 5000)}`, '20 KB': 'Words of the work. '.repeat(1100),
  '70 KB': 'A long report, line by line.\n'.repeat(2500), Japanese: '翻訳した手紙です。'.repeat(1500),
};
const joined = (parts) => parts.map((x) => x.replace(/^\(part \d+\/\d+\)\n/, '')).join('');

/** What the buyer has of a delivery: its words, and its files by their names. */
async function gotIn(s, h, m) {
  const into = path.join(s.root, `got-${m.hash.slice(0, 8)}`);
  fs.mkdirSync(into, { recursive: true });
  const list = h.got.messages.filter((x) => x.kind === 'file').find((x) => x.hash === m.about.manifest);
  const files = {};
  for (const file of list?.files ?? []) { const { path: at } = await h.buyer.getFile({ file, into }); files[file.name] = fs.readFileSync(at); }
  return { text: m.text, files };
}

for (const [name, text] of Object.entries(TEXTS)) {
  test(`the work is ${name} long: the buyer has all of it, in the message or in answer.txt`, async (t) => {
    const s = await createWorkScene(t);
    s.model.answer = () => text;
    const h = await s.works('Write it.');
    await s.goes(async () => joined(await h.texts()).includes(text.trim()), 'the answer never came whole');
    await h.ends();
    await s.goes(() => h.job.status === 'delivered', 'it never delivered');
    const is = await gotIn(s, h, (await h.delivered())[0]);
    if (is.files['answer.txt']) {
      assert.ok(is.files['answer.txt'].toString('utf8').includes(text.trim()));
      assert.match(is.text, /answer\.txt/);
      assert.ok(is.text.length < 200);
    } else assert.ok(is.text.includes(text.trim()));
    assert.equal(s.boxes.length, 1, 'one worker was enough');
  });
}

test('an answer of 40 KB in the chat comes in parts, in order, once, and whole', async (t) => {
  const s = await createWorkScene(t);
  const long = Array.from({ length: 1000 }, (_, i) => `Line ${i} of the answer, with some words.`).join('\n');
  s.model.answer = (asked) => (asked.includes('all of it') ? long : 'Yes.');
  const h = await s.works('Translate.');
  await h.hears('Yes.');
  await h.buyer.say({ id: 'q', kind: 'chat', text: 'Now all of it.' });
  await s.goes(async () => joined((await h.texts()).filter((x) => x.startsWith('(part '))) === long, 'the parts never came');
  const parts = (await h.texts()).filter((x) => x.startsWith('(part '));
  assert.deepEqual(parts.map((x) => x.split('\n')[0]), parts.map((_, i) => `(part ${i + 1}/${parts.length})`));
  assert.ok(parts.length <= 3, 'each holds as much as a message can');
});

test('more files than one list holds go as one zip, and none is left out', async (t) => {
  const s = await createWorkScene(t);
  const h = await s.works('Many files, please.');
  await h.hears('Answer to: Many files, please.');
  fs.mkdirSync(path.join(h.work, 'out'), { recursive: true });
  for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(h.work, 'out', `file-${i}.txt`), `words ${i}`);
  await h.ends();
  await s.goes(() => h.job.status === 'delivered', 'it never delivered');
  const { text, files } = await gotIn(s, h, (await h.delivered())[0]);
  assert.deepEqual(Object.keys(files), ['files.zip']);
  assert.match(text, /files\.zip/);
  for (const i of [0, 59]) assert.ok(files['files.zip'].includes(`file-${i}.txt`) && files['files.zip'].includes(`words ${i}`));
});

test('files with names so long that their list doesn\'t fit go as one zip too', async (t) => {
  const s = await createWorkScene(t);
  const h = await s.works('Long names, please.');
  await h.hears('Answer to: Long names, please.');
  fs.mkdirSync(path.join(h.work, 'out'), { recursive: true });
  for (let i = 0; i < 45; i++) fs.writeFileSync(path.join(h.work, 'out', `${i}-${'n'.repeat(190)}.txt`), `words ${i}`);
  await h.ends();
  await s.goes(() => h.job.status === 'delivered', 'it never delivered');
  assert.deepEqual(Object.keys((await gotIn(s, h, (await h.delivered())[0])).files), ['files.zip']);
  assert.equal(s.boxes.length, 1);
});

test('a worker that ends three times without its work: the hire ends as failed, both sides hear why, and no fourth one starts', async (t) => {
  const failed = [];
  let says = {}; // a program of the seller's own, that takes each message and never answers
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(JSON.parse(body).event === 'message' ? says : {}));
  });
  await new Promise((go) => { server.listen(0, '127.0.0.1', go); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const s = await createWorkScene(t, { env: { J41_EXECUTOR: 'webhook', J41_EXECUTOR_URL: `http://127.0.0.1:${server.address().port}` }, onFailed: (x) => { failed.push(x); } });
  const h = await s.works('Translate MARKER-ORDER.');
  await h.hears(GOT_IT);
  await h.ends();
  for (let i = 1; i <= 3; i++) {
    await s.goes(() => s.boxes.length === i && s.boxes[i - 1].isEnded, `worker ${i} didn't end`);
    if (i < 3) { await s.goes(() => stateOf(s, h).code === 'WORKER_ENDED'); s.pass(31 * 60_000); }
  }
  await s.goes(() => stateOf(s, h).stage === 'failed', 'it is never given up');
  await h.hears('three times');
  assert.match((await h.texts()).at(-1), /dispute/);
  assert.ok(s.lines.some((x) => /HIRE_FAILED.*refunds list.*refunds reject/.test(x)));
  assert.equal(failed.length, 1);
  assert.deepEqual([failed[0].jobId, failed[0].code], [h.job.id, 'WORKER_ENDED']);
  for (let i = 0; i < 3; i++) { s.pass(31 * 60_000); await s.program.poll(); }
  assert.equal(s.boxes.length, 3);
  assert.equal((await h.texts()).filter((x) => x.includes('three times')).length, 1);
  // Another start of the dispatcher changes nothing, and once the seller refuses the refund the work goes on.
  await s.restart();
  await s.goes(() => stateOf(s, h)?.stage === 'failed');
  assert.equal(s.boxes.length, 3);
  assert.equal(failed.length, 1);
  says = { message: 'Übersetzt.' };
  s.o.goesOnAfterFailing = () => true;
  s.pass(31 * 60_000);
  await s.goes(() => h.job.status === 'delivered', 'it never went on');
});

test('a hire that is given up for somebody else\'s sovagent: the log says whose the refund is, and names no command that pays it', async (t) => {
  const OWNERS = 'Its owner gives the money back, and not you.';
  const s = await createWorkScene(t, { env: { J41_EXECUTOR: 'webhook', J41_EXECUTOR_URL: 'http://127.0.0.1:1' }, onFailed: () => OWNERS });
  const h = await s.works('Translate MARKER-ORDER.');
  for (let i = 1; i <= 3; i++) {
    await s.goes(() => s.boxes.length === i, `worker ${i} never began`);
    await s.goes(() => s.boxes[i - 1].isEnded, `worker ${i} didn't end`);
    if (i < 3) { await s.goes(() => stateOf(s, h).code === 'WORKER_ENDED'); s.pass(31 * 60_000); }
  }
  await s.goes(() => stateOf(s, h).stage === 'failed', 'it is never given up');
  const line = s.lines.find((x) => /HIRE_FAILED/.test(x));
  assert.ok(line.endsWith(OWNERS), line);
  assert.doesNotMatch(line, /refunds/);
});

test('an outage of the model isn\'t counted: the hire is tried again however long it lasts', async (t) => {
  const s = await createWorkScene(t);
  s.model.isAway = true;
  const h = await s.works('Translate MARKER-ORDER.');
  await s.goes(() => s.model.asked('MARKER-ORDER') > 0);
  await h.ends();
  for (let i = 1; i <= 4; i++) {
    await s.goes(() => s.boxes.length === i && s.boxes[i - 1].isEnded, `worker ${i} didn't end`);
    await s.goes(() => s.program.seller.workingOn().length === 0 && stateOf(s, h).until > Date.now());
    if (i < 4) s.pass(31 * 60_000);
  }
  assert.notEqual(stateOf(s, h).stage, 'failed');
  s.model.isAway = false;
  s.pass(31 * 60_000);
  await s.goes(() => h.job.status === 'delivered', 'it never went on');
});
