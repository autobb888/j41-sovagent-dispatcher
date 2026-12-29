'use strict';
/**
 * A program of a sealed hire is killed (SIGKILL) at every one of its steps: before each file that gets its name or goes away, each
 * lock, each request (sealed-hire-child.js). Started again, it does what was left, and nothing is lost or doubled. And two
 * programs work on one hire at once, alive and killed.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { createScene, reader, BUYER } = require('./helpers/sealed-scene');
const { inboxOf, sellerWork } = require('./helpers/sealed-hire-work');

/** Junction41's limits for a minute have a test of their own. */
const UNLIMITED = { perHire: 1e6, inAll: 1e6, reads: 1e6 };
const CHILD = path.join(__dirname, 'helpers', 'sealed-hire-child.js');

async function run(s, name, work, o = {}) {
  const child = spawn(process.execPath, [CHILD, JSON.stringify({ root: s.root, url: s.j41.url, name, work, ...o })], { stdio: ['ignore', 'pipe', 'inherit'] });
  let said = '';
  child.stdout.on('data', (x) => { said += x; });
  const [code, signal] = await once(child, 'close');
  const lines = said.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { code, signal, lines, last: lines.at(-1) };
}

/** Puts a folder and what Junction41 has back to where they were. */
function snapshot(s, name) {
  const dir = path.join(s.root, name);
  const copy = path.join(s.root, `${name}.before`);
  if (fs.existsSync(dir)) fs.cpSync(dir, copy, { recursive: true });
  const jobs = [...s.j41.jobs.values()].map((j) => ({ j, entries: [...j.entries], last: j.last }));
  return () => {
    fs.rmSync(dir, { recursive: true, force: true });
    if (fs.existsSync(copy)) fs.cpSync(copy, dir, { recursive: true });
    fs.rmSync(path.join(s.root, `${name}.inbox`), { force: true });
    for (const { j, entries, last } of jobs) { Object.assign(j, { entries: [...entries], last }); j.files.clear(); }
    if (!jobs.length) s.j41.jobs.clear();
  };
}

/** Kills the work at its first step, its second … until it comes through. `check(why)` after each second life, which is a program too, or `goOn()`. */
async function killEverywhere(t, s, name, work, o, check, goOn = null) {
  const back = snapshot(s, name);
  let killed = 0;
  for (let killAt = 1; ; killAt++) {
    back();
    const first = await run(s, name, work, { ...o, killAt });
    if (first.signal !== 'SIGKILL') {
      assert.equal(first.code, 0, JSON.stringify(first.last));
      t.diagnostic(`${work}: killed at ${killed} steps`);
      return killed;
    }
    killed++;
    if (goOn) await goOn().catch((e) => assert.fail(`killed at ${killAt}: ${e.stack}`));
    else {
      const second = await run(s, name, work, o);
      assert.equal(second.code, 0, `killed at ${killAt}: ${JSON.stringify(second.last)}`);
    }
    await check(`killed at ${killAt}`);
  }
}

test('a seller\'s program, killed at each step: every message is sent once and handled at least once', { timeout: 900_000 }, async (t) => {
  const s = await createScene(t, UNLIMITED);
  const { buyer, seller, job } = await s.hire();
  await buyer.say({ id: '1', kind: 'chat', text: 'question' });
  const file = path.join(s.root, 'result');
  fs.writeFileSync(file, 'the result');
  const buyerFolder = path.join(s.root, 'buyer');
  fs.cpSync(buyerFolder, `${buyerFolder}.fresh`, { recursive: true });
  const killed = await killEverywhere(t, s, 'seller', 'seller', { ref: seller.ref, file }, async (why) => {
    fs.rmSync(buyerFolder, { recursive: true });
    fs.cpSync(`${buyerFolder}.fresh`, buyerFolder, { recursive: true });
    const got = reader();
    const mine = s.again('buyer').open(buyer.ref);
    assert.deepEqual(await mine.receive(got), { code: null }, why);
    assert.deepEqual(got.messages.map((m) => [m.kind, m.text, m.missing]), [['chat', 'answer', 0], ['file', '', 0], ['delivery', 'done', 0]], why);
    assert.equal(got.messages[2].about.manifest, got.messages[1].hash, why);
    assert.equal(job.entries.length, 4, why);
    assert.deepEqual([...job.files.values()].map((f) => f.complete), [true], why);
    const inbox = fs.readFileSync(path.join(s.root, 'seller.inbox'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(inbox.length === 1 || (inbox.length === 2 && inbox[1][2] === true), `${why}: ${JSON.stringify(inbox)}`);
    assert.deepEqual(fs.readdirSync(path.join(seller.dir, 'up')), [], why);
    const left = await s.again('seller').open(seller.ref).status();
    assert.deepEqual([left.unsent, left.troubles], [0, []], why);
  }, () => sellerWork(s.again('seller'), { ref: seller.ref, file }, inboxOf(s.root, 'seller'))); // 67 programs less to start
  assert.ok(killed > 40, String(killed));
});

test('a buyer\'s order, killed at each step: the hire is whole or was never sent, and there is one', { timeout: 600_000 }, async (t) => {
  const s = await createScene(t, UNLIMITED);
  const intakeKey = Object.fromEntries(Object.entries(s.intake.pub).map(([k, v]) => [k, v instanceof Uint8Array ? `hex:${Buffer.from(v).toString('hex')}` : v]));
  const killed = await killEverywhere(t, s, 'buyer', 'order', { intakeKey }, async (why) => {
    assert.equal(s.j41.jobs.size, 1, why);
    const [job] = s.j41.jobs.values();
    const side = s.again('buyer');
    assert.deepEqual(side.list().map((h) => [h.ref, h.jobId]), [[job.ref, job.id]], why);
    const { line, order } = { line: side.open(job.ref).line, order: job.order };
    assert.equal((await s.seller.openOrder({ line, order, intakeKeys: [s.intake] })).text, 'The order.', why);
  });
  assert.ok(killed > 4, String(killed));
});

test('lost keys, killed at each step: the other side is told once', { timeout: 600_000 }, async (t) => {
  const s = await createScene(t, UNLIMITED);
  const { seller, buyer, job } = await s.hire();
  fs.rmSync(seller.dir, { recursive: true });
  const killed = await killEverywhere(t, s, 'seller', 'lose', { ref: seller.ref, jobId: job.id }, async (why) => {
    assert.deepEqual(job.entries.map((e) => e.event), ['keys_lost'], why);
    const doc = JSON.parse(fs.readFileSync(path.join(s.seller.folders.root, 'lost', `${seller.ref}.json`), 'utf8'));
    assert.deepEqual([doc.text, doc.no], [job.entries[0].text, 1], why);
  });
  assert.ok(killed > 3, String(killed));
  const got = reader();
  await buyer.receive(got);
  assert.deepEqual(got.events.map((e) => [e.event, e.by]), [['keys_lost', 'seller']]);
});

test('a running dispatcher and two commands on one hire at once: all goes out once, each one\'s in order', { timeout: 200_000 }, async (t) => {
  const s = await createScene(t, UNLIMITED);
  const { seller, buyer, job } = await s.hire();
  for (let i = 0; i < 20; i++) await buyer.say({ id: `q${i}`, kind: 'chat', text: `q${i}` });
  const o = { ref: seller.ref, count: 15 };
  const [loop, ...says] = await Promise.all([run(s, 'seller', 'loop', { forMs: 6000 }), run(s, 'seller', 'says', { ...o, as: 'a' }), run(s, 'seller', 'says', { ...o, as: 'b' })]);
  for (const r of [loop, ...says]) assert.equal(r.code, 0, JSON.stringify(r.lines));
  const got = reader();
  await buyer.receive(got);
  assert.equal(got.messages.length, 30);
  assert.ok(got.messages.every((m) => m.missing === 0 && !m.broken));
  for (const as of ['a', 'b']) assert.deepEqual(got.texts().filter((x) => x.startsWith(as)), Array.from({ length: 15 }, (_, i) => `${as}-${i}`));
  const inbox = fs.readFileSync(path.join(s.root, 'seller.inbox'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)[1]);
  assert.deepEqual(inbox, Array.from({ length: 20 }, (_, i) => `q${i}`));
  assert.equal(new Set(job.entries.map((e) => e.hash)).size, 50);
  assert.equal(job.entries.filter((e) => e.by !== BUYER).every((e, i, all) => e.header.seq === i && all[0].header.device === e.header.device), true, 'one device, no number twice');
});

test('two programs change what is kept with the keys: all of it is there', { timeout: 60_000 }, async (t) => {
  const s = await createScene(t, UNLIMITED);
  const { seller } = await s.hire();
  const all = await Promise.all(['a', 'b', 'c'].map((as) => run(s, 'seller', 'keeps', { ref: seller.ref, count: 40, as })));
  for (const r of all) assert.equal(r.code, 0, JSON.stringify(r.lines));
  assert.equal(Object.keys(seller.kept()).length, 120);
});

test('a dispatcher and a command on one hire, both killed again and again: nothing is lost, doubled or out of order', { timeout: 900_000 }, async (t) => {
  const s = await createScene(t, UNLIMITED);
  const { seller, buyer, job } = await s.hire();
  const questions = Array.from({ length: 30 }, (_, i) => `q${i}`);
  for (const q of questions) await buyer.say({ id: q, kind: 'chat', text: q });
  let isOver = false;
  let loops = 0;
  const running = (async () => {
    for (let killAt = 5; !isOver; killAt = killAt % 60 + 7) { await run(s, 'seller', 'loop', { forMs: 60_000, killAt }); loops++; }
  })();
  const said = [];
  try {
    for (let killAt = 1; ; killAt++) {
      const o = { ref: seller.ref, count: 2, as: `k${killAt}` };
      const first = await run(s, 'seller', 'says', { ...o, killAt });
      said.push(`${o.as}-0`, `${o.as}-1`);
      if (first.signal !== 'SIGKILL') { assert.equal(first.code, 0, JSON.stringify(first.last)); break; }
      const second = await run(s, 'seller', 'says', o);
      assert.equal(second.code, 0, `killed at ${killAt}: ${JSON.stringify(second.last)}`);
    }
  } finally { isOver = true; await running; }
  t.diagnostic(`the command was killed at ${said.length / 2 - 1} steps, the dispatcher ${loops} times`);
  assert.ok(loops > 3 && said.length > 30);
  const last = await run(s, 'seller', 'loop', { forMs: 500 });
  assert.equal(last.code, 0, JSON.stringify(last.last));
  const got = reader();
  assert.deepEqual(await buyer.receive(got), { code: null });
  assert.deepEqual([got.texts(), got.messages.filter((m) => m.missing || m.broken)], [said, []]);
  const inbox = fs.readFileSync(path.join(s.root, 'seller.inbox'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.deepEqual([...new Set(inbox.map(([, text]) => text))], questions);
  // One that a killed program had handed on comes once more, and says so.
  inbox.forEach(([, text, isRepeated], i) => { if (inbox.findIndex((x) => x[1] === text) < i) assert.equal(isRepeated, true, text); });
  assert.equal(new Set(job.entries.map((e) => e.hash)).size, job.entries.length);
});

test('a file of 100 MB takes no more memory than one of 25 MB, either way', { timeout: 300_000 }, async (t) => {
  const s = await createScene(t, UNLIMITED);
  const { seller, buyer } = await s.hire();
  const into = path.join(s.root, 'in');
  fs.mkdirSync(into);
  const sum = async (p) => { const h = crypto.createHash('sha256'); for await (const c of fs.createReadStream(p)) h.update(c); return h.digest('hex'); };
  const grew = {};
  for (const size of [25, 100]) {
    const file = path.join(s.root, `large-${size}`);
    const f = fs.openSync(file, 'w');
    const block = crypto.randomBytes(1 << 20);
    for (let i = 0; i < size; i++) { block.writeUInt32LE(i); fs.writeSync(f, block); }
    fs.closeSync(f);
    const up = await run(s, 'seller', 'files', { ref: seller.ref, file });
    assert.deepEqual([up.code, up.lines[0]], [0, { sent: true }], JSON.stringify(up.lines));
    const down = await run(s, 'buyer', 'files', { ref: buyer.ref, into });
    assert.equal(down.code, 0, JSON.stringify(down.lines));
    assert.equal(await sum(down.lines[0].path), await sum(file));
    grew[size] = [up.last.grewMB, down.last.grewMB];
  }
  t.diagnostic(`memory grew by ${grew[25]} MB (up, down) for 25 MB, by ${grew[100]} MB for 100 MB`);
  for (const i of [0, 1]) assert.ok(grew[100][i] - grew[25][i] < 50, JSON.stringify(grew));
});
