'use strict';
/**
 * A program is killed (SIGKILL) while SovGuard looks at what came in: at each of its steps, and right between an answer and what follows
 * from it. Started again, it asks again. Nothing is handed over that SovGuard didn't let through, and nothing twice without saying so.
 *
 * On a busy machine an answer can come too late. Then the program asks again, as a dispatcher does (sealed-hire-child.js), and says so: `waits`.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { createScene } = require('./helpers/sealed-scene');
const { madeUpSovguard } = require('./helpers/made-up-sovguard');

const CHILD = path.join(__dirname, 'helpers', 'sealed-hire-child.js');
const UNLIMITED = { perHire: 1e6, inAll: 1e6, reads: 1e6 };

async function scene(t) {
  const s = await createScene(t, { ...UNLIMITED, line: { sovguardToBuyer: null, sovguardToSeller: null } });
  const { buyer, seller } = await s.hire();
  const g = await madeUpSovguard(t);
  g.says = ({ words, bytes }) => (/EVIL/.test(words ? words.join() : String(bytes)) ? { result: 'stopped', code: 'attack' } : { result: 'passed', code: 'checked' });
  const into = path.join(s.root, 'files');
  const inboxAt = path.join(s.root, 'seller.inbox');
  const put = (name, text) => { const at = path.join(s.root, name); fs.writeFileSync(at, text); return { path: at, name, type: 'text/plain' }; };
  await buyer.say({ id: '1', kind: 'chat', text: 'good one' });
  await buyer.say({ id: '2', kind: 'chat', text: 'EVIL one' });
  await buyer.sendFiles({ id: '3', files: [put('good.txt', 'a good file')] });
  await buyer.say({ id: '4', kind: 'chat', text: 'good two' });
  const dir = path.join(s.root, 'seller');
  fs.cpSync(dir, `${dir}.before`, { recursive: true });
  const x = {
    g, seller,
    back() {
      for (const at of [dir, into, inboxAt, path.join(s.root, 'sovguard-keys.json')]) fs.rmSync(at, { recursive: true, force: true });
      fs.cpSync(`${dir}.before`, dir, { recursive: true });
      fs.mkdirSync(into);
      g.shutUp();
    },
    async run(more = {}) {
      const child = spawn(process.execPath, [CHILD, JSON.stringify({ root: s.root, url: s.j41.url, name: 'seller', work: 'getsAll', ref: seller.ref, into, guard: { address: `${g.address}/`, key: g.key }, ...more })], { stdio: ['ignore', 'pipe', 'inherit'] });
      let said = '';
      child.stdout.on('data', (d) => { said += d; });
      const [code, signal] = await once(child, 'close');
      const waits = said.split('\n').filter((l) => l.startsWith('{"waits"')).map((l) => JSON.parse(l).waits);
      if (waits.length) t.diagnostic(`it waited: ${waits.join(', ')}`);
      return { code, signal, said, waits };
    },
    inbox: () => (fs.existsSync(inboxAt) ? fs.readFileSync(inboxAt, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
    /** Nothing is here that wasn't asked about before, and nothing that was stopped. */
    onlyLookedAt(why) {
      const words = g.asked.flatMap((q) => q.words ?? []);
      for (const [kind, text] of x.inbox()) if (kind === 'chat') assert.ok(words.includes(text) && !text.includes('EVIL'), `${why}: ${text}`);
      for (const name of fs.readdirSync(into)) assert.ok(g.asked.some((q) => q.file && String(q.bytes) === fs.readFileSync(path.join(into, name), 'utf8')), `${why}: ${name}`);
    },
    async whole(why) {
      x.onlyLookedAt(why);
      const got = x.inbox();
      assert.deepEqual([...new Set(got.map(([kind, text]) => `${kind} ${text}`))], ['chat good one', 'file ', 'chat good two'], why);
      assert.ok(got.length <= 4, `${why}: ${JSON.stringify(got)}`); // killed after it was handed over and before that was noted
      got.forEach((m, i) => { if (got.findIndex((n) => n[3] === m[3]) < i) assert.equal(m[2], true, `${why}: a second time without saying so`); });
      assert.deepEqual(fs.readdirSync(into).length, 1, why);
      assert.deepEqual((await s.again('seller').open(seller.ref).status()).held.map((h) => [h.kind, h.code]), [['chat', 'SOVGUARD_STOPPED']], why);
      assert.deepEqual(fs.readdirSync(path.join(seller.dir, 'down')), [], `${why}: no opened file is left`);
    },
  };
  return x;
}

test('while SovGuard doesn\'t answer, the program of these tests asks again and says why; not for ever, and for no other reason', { timeout: 300_000 }, async (t) => {
  const x = await scene(t);
  const checks = (is, times = Infinity) => { let n = 0; x.g.lie = ({ at, pass }) => (at === 'POST /sealed/check' && ++n <= times ? is : pass()); };
  x.back();
  checks('cut', 2);
  const soon = await x.run();
  assert.deepEqual([soon.code, soon.waits], [0, Array(2).fill('SOVGUARD_NOT_CHECKED (no_answer)')], soon.said);
  await x.whole('twice no answer');
  assert.equal(x.inbox().length, 3);
  x.back();
  checks('cut');
  const never = await x.run();
  assert.deepEqual([never.code, never.waits.length, /"failed":"SOVGUARD_NOT_CHECKED \(no_answer\)"/.test(never.said), x.inbox()], [1, 5, true, []], never.said);
  x.back();
  checks({ status: 400, body: { error: 'form' } }, 1);
  const refused = await x.run();
  assert.deepEqual([refused.code, refused.waits, x.inbox()], [1, ['SOVGUARD_NOT_CHECKED (refused)'], []], 'that isn\'t the machine\'s doing');
});

test('killed right between an answer and what follows from it', { timeout: 300_000 }, async (t) => {
  const x = await scene(t);
  // 'good one', 'EVIL one', the list of the files, the file, 'good two'
  for (let n = 1; ; n++) {
    x.back();
    const first = await x.run({ killAfterAnswer: n });
    const isOnTime = !first.waits.length; // else it asked more than once, and answer n is another one than in the table here; all that follows holds for any
    if (first.signal !== 'SIGKILL') { assert.equal(first.code, 0, first.said); if (isOnTime) assert.equal(n, 6); break; }
    if (isOnTime) {
      assert.equal(x.inbox().length, [0, 1, 1, 1, 2][n - 1], `answer ${n}: what was just answered isn't handed over yet`);
      assert.equal(fs.readdirSync(path.join(x.seller.dir, '..', '..', '..', 'files')).length, n > 4 ? 1 : 0, `answer ${n}: no file that isn't through`);
    }
    x.onlyLookedAt(`answer ${n}`);
    const second = await x.run();
    assert.equal(second.code, 0, `answer ${n}: ${second.said}`);
    await x.whole(`answer ${n}`);
    assert.equal(x.inbox().length, 3, `answer ${n}: each once`);
    const late = first.waits.length + second.waits.length;
    if (!late) assert.equal(x.g.asked.length, n === 4 ? 7 : 6, `answer ${n}: that one is asked about again, and no other`); // a file goes with its message, which wasn't handed over either
    else assert.ok(x.g.asked.length <= 7 + 2 * late, `answer ${n}: and what came too late, a file with its message: ${x.g.asked.length} questions, ${late} too late`);
  }
});

test('killed at each step', { timeout: 900_000 }, async (t) => {
  const x = await scene(t);
  let killed = 0;
  for (let killAt = 1; ; killAt++) {
    x.back();
    const first = await x.run({ killAt });
    if (first.signal !== 'SIGKILL') { assert.equal(first.code, 0, first.said); break; }
    killed += 1;
    x.onlyLookedAt(`step ${killAt}`);
    const second = await x.run();
    assert.equal(second.code, 0, `step ${killAt}: ${second.said}`);
    await x.whole(`step ${killAt}`);
  }
  t.diagnostic(`killed at ${killed} steps`);
  assert.ok(killed > 25, String(killed));
});
