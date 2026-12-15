'use strict';
/**
 * The send lock's orphaned-gate reclaim, with the breaching interleavings FORCED.
 *
 * `test/send-lock-race.test.js` waits for the scheduler to produce a bad interleaving. It
 * did, about once in a few dozen full-suite runs: "2 processes believed they held the
 * lock". Two holders of one refund's lock means that refund can be broadcast twice.
 *
 * The old reclaim renamed the gate away, checked what it had moved, and put a live peer's
 * gate back. While that gate was displaced the path was empty and a newcomer created its
 * own. Here each racer is a real process, and J41_TEST_GATE_PAUSE (read only under
 * NODE_ENV=test) holds a chosen racer at a chosen point so the window is seconds wide.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const RACER = path.join(__dirname, 'fixtures', 'lock-racer-gated.js');
const DEAD_LOCK = () => `999999:${Date.now()}`;
const DEAD_GATE = '999998.deadbeefcafe';

function sandbox({ gate = DEAD_GATE } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-lockreplay-'));
  const locks = path.join(home, '.j41', 'dispatcher', 'refund-locks');
  fs.mkdirSync(locks, { recursive: true, mode: 0o700 });
  const lockPath = path.join(locks, 'job-race.lock');
  const gatePath = `${lockPath}.steal`;
  fs.writeFileSync(lockPath, DEAD_LOCK());
  if (gate) fs.writeFileSync(gatePath, gate);
  return { home, locks, lockPath, gatePath };
}

/** The claim file name the dispatcher derives for the gate file now at gatePath. */
function claimPathFor(gatePath) {
  const st = fs.statSync(gatePath);
  const raw = fs.readFileSync(gatePath, 'utf8');
  const id = `${st.ino}:${st.mtimeMs}:${raw}`;
  return `${gatePath}.reclaim.${crypto.createHash('sha256').update(id).digest('hex').slice(0, 32)}`;
}

/**
 * Run named racers. Each: { name, delayMs, pause }. Every racer loads cli.js and reports
 * READY before any of them is released, so the delays below are measured from one shared
 * instant however long startup took. Resolves when every racer has reported; winners are
 * still alive (they hold the lock until killed), so `inspect` sees the directory as the
 * winners left it.
 */
function run(box, racers, inspect, afterGo) {
  const kids = racers.map((r) => spawn(process.execPath, [RACER, 'job-race', String(r.delayMs || 0)], {
    env: {
      ...process.env,
      HOME: box.home,
      NODE_ENV: 'test',
      J41_TEST_GATE_PAUSE: r.pause ? JSON.stringify(r.pause) : '',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  }));
  return new Promise((resolve) => {
    const out = racers.map(() => null);
    const err = racers.map(() => '');
    let ready = 0;
    let reported = 0;
    let done = false;
    let backstop;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(backstop);
      const result = {};
      racers.forEach((r, i) => { result[r.name] = out[i] && out[i].includes('ACQUIRED') ? 'ACQUIRED' : 'refused'; });
      const winners = Object.values(result).filter((v) => v === 'ACQUIRED').length;
      let seen;
      try { seen = inspect ? inspect() : undefined; } finally {
        for (const c of kids) { try { c.kill('SIGKILL'); } catch { /* gone */ } }
        fs.rmSync(box.home, { recursive: true, force: true });
      }
      resolve({ result, winners, pids: kids.map((c) => c.pid), stderr: err, seen });
    };
    const report = (i, text) => { if (out[i] === null) { out[i] = text; reported++; if (reported === kids.length) finish(); } };
    kids.forEach((c, i) => {
      let buf = '';
      let wasReady = false;
      c.stdin.on('error', () => { /* child already gone */ });
      c.stdout.on('data', (d) => {
        buf += d;
        if (!wasReady && buf.includes('READY\n')) {
          wasReady = true;
          ready++;
          if (ready === kids.length) {
            const goAt = Date.now() + 300;
            const go = `GO ${goAt}\n`;
            for (const k of kids) { try { k.stdin.write(go); } catch { /* gone */ } }
            if (afterGo) afterGo(goAt);
          }
        }
        const after = buf.split('READY\n')[1] || '';
        if (after.includes('\n')) report(i, after);
      });
      c.stderr.on('data', (d) => { err[i] += d; });
      c.on('close', () => report(i, (buf.split('READY\n')[1]) || 'refused'));
    });
    backstop = setTimeout(finish, 60000); // never hang the suite (cleared in finish: a live timer holds the file open)
  });
}

const leftovers = (box) => () => ({
  files: fs.readdirSync(box.locks).sort(),
  lockPid: parseInt(fs.readFileSync(box.lockPath, 'utf8').split(':')[0], 10),
});

/**
 * Run a forced interleaving. "Exactly one holder" is asserted on EVERY attempt — the
 * safety property never depends on timing. WHICH racer wins depends on the pauses holding,
 * and a loaded machine can stall a child past one; then the scenario was not exercised and
 * is run again rather than passed or failed on a schedule accident.
 */
async function runForced(expected, racers, { box: boxOpts, afterGo } = {}) {
  let r;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const box = sandbox(boxOpts);
    r = await run(box, racers, leftovers(box), afterGo ? (goAt) => afterGo(box, goAt) : undefined);
    assert.equal(r.winners, 1, `exactly one holder, whatever the order — ${JSON.stringify(r.result)}`);
    if (r.result[expected] === 'ACQUIRED') return r;
  }
  return assert.fail(`the forced order was lost three times running — ${JSON.stringify(r.result)}`);
}

test('replay: a contender that judged the orphan, then finds a LIVE gate there, stands down', async () => {
  // A reclaims the orphan and sits in the section, having read the lock as stale.
  // B judged the same orphan dead before A moved, and acts on that judgement now: the
  //   path holds A's live gate. B must touch nothing.
  // D arrives while A is inside.
  // Before the fix B displaced A's gate, D created its own in the gap, and A and D both
  // took the lock.
  const r = await runForced('A', [
    { name: 'A', delayMs: 0, pause: { 'in-section': 3600 } },
    { name: 'B', delayMs: 0, pause: { 'after-judge': 1200 } },
    { name: 'D', delayMs: 2400 },
  ]);
  assert.deepEqual(r.result, { A: 'ACQUIRED', B: 'refused', D: 'refused' }, JSON.stringify(r));
  assert.equal(r.winners, 1);
  assert.equal(r.seen.lockPid, r.pids[0], 'the lock names the one winner');
  assert.deepEqual(r.seen.files, ['job-race.lock'], 'no gate, claim or displaced-gate file is left behind');
});

test('replay: after removing the orphan, a newcomer that took the freed gate first keeps it', async () => {
  // A removes the orphan and is held before creating its own gate. B takes the free path
  // with O_EXCL and sits in the section. A must not open B's gate; D must not get in.
  const r = await runForced('B', [
    { name: 'A', delayMs: 0, pause: { 'after-unlink-orphan': 2400 } },
    { name: 'B', delayMs: 1000, pause: { 'in-section': 3600 } },
    { name: 'D', delayMs: 3400 },
  ]);
  assert.deepEqual(r.result, { A: 'refused', B: 'ACQUIRED', D: 'refused' }, JSON.stringify(r));
  assert.equal(r.seen.lockPid, r.pids[1]);
  assert.deepEqual(r.seen.files, ['job-race.lock']);
});

test('replay: two contenders that both judged the orphan — only the claim holder reclaims it', async () => {
  // A holds the claim (paused inside it). B reaches the claim while A has it: refused,
  // and B must not have touched the orphan. D is refused too. A finishes and wins.
  const r = await runForced('A', [
    { name: 'A', delayMs: 0, pause: { 'after-claim': 3000 } },
    { name: 'B', delayMs: 1000 },
    { name: 'D', delayMs: 2000 },
  ]);
  assert.deepEqual(r.result, { A: 'ACQUIRED', B: 'refused', D: 'refused' }, JSON.stringify(r));
  assert.deepEqual(r.seen.files, ['job-race.lock']);
  assert.ok(!r.stderr[1].includes('LOCK BLOCKED'), 'a LIVE claim holder is not reported as a crash');
});

test('L-1 replay: a lock found ABSENT inside the gate is free, not stale — a plain acquirer that took it keeps it', async () => {
  // Q judged a dead holder's lock stale and stalled on its way into the gate. Meanwhile a
  // peer stole the lock, sent and released it (here: the file is removed). Q enters the
  // gate and reads ENOENT. N, a plain acquirer that never uses the gate, creates the lock.
  // Before the fix Q then unlinked the path — N's LIVE lock — and created its own: two
  // holders, one refund broadcast twice.
  const r = await runForced('N', [
    { name: 'Q', delayMs: 0, pause: { 'before-gate': 1500, 'in-section': 2500 } },
    { name: 'N', delayMs: 2500 },
  ], {
    box: { gate: null },
    afterGo: (box, goAt) => setTimeout(() => { try { fs.unlinkSync(box.lockPath); } catch { /* gone */ } }, Math.max(0, goAt - Date.now()) + 700),
  });
  assert.deepEqual(r.result, { Q: 'refused', N: 'ACQUIRED' }, JSON.stringify(r));
  assert.equal(r.seen.lockPid, r.pids[1], 'the lock still names the plain acquirer');
  assert.deepEqual(r.seen.files, ['job-race.lock']);
});

test('L-1: a lock found absent inside the gate, with nobody else there, is still taken', async () => {
  const r = await runForced('Q', [
    { name: 'Q', delayMs: 0, pause: { 'before-gate': 1200 } },
  ], {
    box: { gate: null },
    afterGo: (box, goAt) => setTimeout(() => { try { fs.unlinkSync(box.lockPath); } catch { /* gone */ } }, Math.max(0, goAt - Date.now()) + 500),
  });
  assert.deepEqual(r.result, { Q: 'ACQUIRED' });
  assert.equal(r.seen.lockPid, r.pids[0]);
});

test('stress: with every window widened, twelve staggered racers never produce two holders', async () => {
  // The pauses the re-review used to get 1 breach in 25 rounds on the old code.
  const pause = { 'after-judge': 4, 'after-claim': 25, 'in-section': 40 };
  let roundsWithAWinner = 0;
  for (let round = 0; round < 8; round++) {
    const box = sandbox();
    const racers = Array.from({ length: 12 }, (_, i) => ({ name: `r${i}`, delayMs: Math.floor((i * 40) / 12), pause }));
    const r = await run(box, racers, leftovers(box));
    assert.ok(r.winners <= 1, `round ${round + 1}: ${r.winners} processes believed they held the lock — LOCK BREACH ${JSON.stringify(r.result)}`);
    if (r.winners === 1) {
      roundsWithAWinner++;
      assert.deepEqual(r.seen.files, ['job-race.lock'], `round ${round + 1}: leftover files`);
    }
  }
  assert.ok(roundsWithAWinner > 0, 'no round produced a winner');
});

test('a process that died mid-claim blocks the lock, and says which files to remove', async () => {
  // Fails closed: nobody may take over a dead claim (that would be unlink-then-create
  // again). The operator is told the exact files and the command.
  const box = sandbox();
  const claimPath = claimPathFor(box.gatePath);
  fs.writeFileSync(claimPath, '999997'); // a dead pid
  const blocked = await run(box, [{ name: 'A' }, { name: 'B', delayMs: 300 }], () => ({
    files: fs.readdirSync(box.locks).sort(),
  }));
  assert.equal(blocked.winners, 0, 'nothing is sent while the claim is unresolved');
  assert.equal(blocked.seen.files.length, 3, 'the orphan, the claim and the stale lock are all left as found');
  const said = blocked.stderr[0];
  assert.match(said, /LOCK BLOCKED — refund send lock for job job-race/);
  assert.match(said, /nothing is sent for it meanwhile/);
  assert.match(said, /pid 999997/);
  assert.ok(said.includes(box.gatePath) && said.includes(claimPath), 'both file names are logged');
  assert.ok(said.includes(`rm -f '${box.gatePath}' '${claimPath}'`), 'and the command that clears them');

  // The operator runs that command: the lock is obtainable again.
  const box2 = sandbox();
  const claim2 = claimPathFor(box2.gatePath);
  fs.writeFileSync(claim2, '999997');
  fs.rmSync(box2.gatePath);
  fs.rmSync(claim2);
  const healed = await run(box2, [{ name: 'A' }, { name: 'B', delayMs: 50 }]);
  assert.equal(healed.winners, 1);
});

test('the pause hook does nothing outside NODE_ENV=test', () => {
  // The racer fixtures set NODE_ENV=test themselves, so prove the gate in this process:
  // with NODE_ENV unset and a 2-second pause requested, nothing waits.
  const { testPause } = require('../src/gate-reclaim.js');
  const prevEnv = process.env.NODE_ENV;
  const prevSpec = process.env.J41_TEST_GATE_PAUSE;
  process.env.J41_TEST_GATE_PAUSE = JSON.stringify({ here: 2000 });
  try {
    for (const env of ['production', '', 'development']) {
      process.env.NODE_ENV = env;
      const t0 = Date.now();
      testPause('here');
      assert.ok(Date.now() - t0 < 500, `NODE_ENV=${JSON.stringify(env)} must not pause`);
    }
    process.env.NODE_ENV = 'test';
    process.env.J41_TEST_GATE_PAUSE = JSON.stringify({ here: 150 });
    const t1 = Date.now();
    testPause('here');
    assert.ok(Date.now() - t1 >= 140, 'and under NODE_ENV=test it does');
  } finally {
    if (prevEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevEnv;
    if (prevSpec === undefined) delete process.env.J41_TEST_GATE_PAUSE; else process.env.J41_TEST_GATE_PAUSE = prevSpec;
  }
  // The env var is read in exactly one place in the source tree.
  const srcDir = path.join(__dirname, '../src');
  const readers = fs.readdirSync(srcDir).filter((f) => f.endsWith('.js'))
    .filter((f) => fs.readFileSync(path.join(srcDir, f), 'utf8').includes('process.env.J41_TEST_GATE_PAUSE'));
  assert.deepEqual(readers, ['gate-reclaim.js']);
});
