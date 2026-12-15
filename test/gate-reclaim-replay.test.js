'use strict';
/**
 * The orphaned-gate reclaim of the two SIBLING locks, with the breaching interleavings
 * forced. See test/send-lock-replay.test.js for the send lock and the history.
 *
 *  - file-lock.js guards the model-session spend ledger (session-allowance.js). It had the
 *    same rename-away / put-back reclaim as the send lock.
 *  - spend-policy.js `withSendHistoryLock` guards the send-history file behind the per-job
 *    and hourly refund caps. It reclaimed an old gate with stat-then-unlink, so a second
 *    contender's unlink could delete a LIVE gate.
 *
 * Both now use gate-reclaim.js. Real processes; J41_TEST_GATE_PAUSE (read only under
 * NODE_ENV=test) holds a chosen racer at a chosen point.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { claimPathFor, readGateIdentity } = require('../src/gate-reclaim.js');

const RACER = path.join(__dirname, 'fixtures', 'gate-racer.js');
const DEAD_PID = 999997;

/** Spawn racers, release them together once all are READY, collect what each printed. */
function run({ home, racers, inspect, settleMs = 0 }) {
  const kids = racers.map((r) => spawn(process.execPath, [RACER, ...r.args.map(String)], {
    env: { ...process.env, HOME: home, NODE_ENV: 'test', J41_TEST_GATE_PAUSE: r.pause ? JSON.stringify(r.pause) : '' },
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
      racers.forEach((r, i) => { result[r.name] = (out[i] || '').trim() || 'none'; });
      let seen;
      try { seen = inspect ? inspect() : undefined; } finally {
        for (const c of kids) { try { c.kill('SIGKILL'); } catch { /* gone */ } }
        fs.rmSync(home, { recursive: true, force: true });
      }
      resolve({ result, pids: kids.map((c) => c.pid), stderr: err, seen });
    };
    const report = (i, text) => {
      if (out[i] !== null) return;
      out[i] = text;
      reported++;
      if (reported === kids.length) setTimeout(finish, settleMs);
    };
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
            const go = `GO ${Date.now() + 300}\n`;
            for (const k of kids) { try { k.stdin.write(go); } catch { /* gone */ } }
          }
        }
        const after = buf.split('READY\n')[1] || '';
        if (after.includes('\n')) report(i, after);
      });
      c.stderr.on('data', (d) => { err[i] += d; });
      c.on('close', () => report(i, (buf.split('READY\n')[1]) || 'refused'));
    });
    backstop = setTimeout(finish, 90000); // never hang the suite (cleared in finish: a live timer holds the file open)
  });
}

// ── file-lock.js ────────────────────────────────────────────────────────────

function fileBox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-gatereplay-'));
  const lockPath = path.join(home, 'ledger.lock');
  const gatePath = `${lockPath}.steal`;
  fs.writeFileSync(lockPath, `${DEAD_PID}:${Date.now()}:deadtoken`);       // a dead holder
  fs.writeFileSync(gatePath, `${DEAD_PID - 1}:${Date.now()}:deadgate`);    // a dead gate owner
  const inspect = () => ({
    files: fs.readdirSync(home).sort(),
    lockPid: parseInt(fs.readFileSync(lockPath, 'utf8').split(':')[0], 10),
  });
  return { home, lockPath, gatePath, inspect };
}
const fileRacer = (box, name, delayMs, pause, timeoutMs = 9000) => ({ name, pause, args: ['file', box.lockPath, delayMs, timeoutMs] });
const winnersOf = (r) => Object.entries(r.result).filter(([, v]) => v === 'ACQUIRED').map(([k]) => k);

/**
 * Run a forced interleaving. "Exactly one holder" is asserted on EVERY attempt — that is
 * the safety property and it never depends on timing. WHICH racer wins does depend on the
 * pauses holding, and a loaded machine can stall a child past one (seen once in a full
 * suite run: A started over a second late, B won, still one holder). Then the scenario was
 * not exercised, so it is run again rather than passed or failed on a schedule accident.
 */
async function runForced(expected, make) {
  let r;
  for (let attempt = 1; attempt <= 3; attempt++) {
    r = await run(make());
    const w = winnersOf(r);
    assert.equal(w.length, 1, `exactly one holder, whatever the order — ${JSON.stringify(r.result)}`);
    if (w[0] === expected) return r;
  }
  return assert.fail(`the forced order was lost three times running — ${JSON.stringify(r.result)}`);
}

test('file-lock replay: a contender that judged the orphan, then finds a LIVE gate there, stands down', async () => {
  // A reclaims the orphan and sits in the section having read the lock as stale. B judged
  // the same orphan before A moved and acts now: the path holds A's live gate. D arrives
  // while A is inside. The old put-back let two of them install a token and read it back.
  const r = await runForced('A', () => {
    const box = fileBox();
    return {
      home: box.home,
      inspect: box.inspect,
      racers: [
        fileRacer(box, 'A', 0, { 'in-section': 3600 }),
        fileRacer(box, 'B', 0, { 'after-judge': 1200 }),
        fileRacer(box, 'D', 2400),
      ],
    };
  });
  assert.deepEqual(winnersOf(r), ['A'], JSON.stringify(r.result));
  assert.equal(r.seen.lockPid, r.pids[0], 'the lock names the one winner');
  assert.deepEqual(r.seen.files, ['ledger.lock'], 'no gate, claim, tmp or displaced-gate file is left');
});

test('file-lock replay: after removing the orphan, a newcomer that took the freed gate first keeps it', async () => {
  const r = await runForced('B', () => {
    const box = fileBox();
    return {
      home: box.home,
      inspect: box.inspect,
      racers: [
        fileRacer(box, 'A', 0, { 'after-unlink-orphan': 2400 }),
        fileRacer(box, 'B', 1000, { 'in-section': 3600 }),
        fileRacer(box, 'D', 3400),
      ],
    };
  });
  assert.deepEqual(winnersOf(r), ['B'], JSON.stringify(r.result));
  assert.equal(r.seen.lockPid, r.pids[1]);
  assert.deepEqual(r.seen.files, ['ledger.lock']);
});

test('file-lock replay: only the claim holder reclaims the orphan', async () => {
  const r = await runForced('A', () => {
    const box = fileBox();
    return {
      home: box.home,
      inspect: box.inspect,
      racers: [
        fileRacer(box, 'A', 0, { 'after-claim': 3000 }),
        fileRacer(box, 'B', 1000, null, 1500), // gives up while A still holds the claim
        fileRacer(box, 'D', 1200, null, 1500),
      ],
    };
  });
  assert.deepEqual(winnersOf(r), ['A'], JSON.stringify(r.result));
  assert.deepEqual(r.seen.files, ['ledger.lock']);
  assert.equal(r.stderr.join(''), '', 'a LIVE claim holder is not reported as a crash, and no racer crashed');
});

test('file-lock stress: with every window widened, twelve staggered racers end with exactly one holder', async () => {
  const pause = { 'after-judge': 4, 'after-claim': 25, 'in-section': 40 };
  for (let round = 0; round < 6; round++) {
    const box = fileBox();
    const racers = Array.from({ length: 12 }, (_, i) => fileRacer(box, `r${i}`, Math.floor((i * 40) / 12), pause, 3000));
    const r = await run({ home: box.home, inspect: box.inspect, racers });
    const winners = winnersOf(r);
    assert.equal(winners.length, 1, `round ${round + 1}: ${winners.length} processes hold the lock — ${JSON.stringify(r.result)}`);
    assert.deepEqual(r.seen.files, ['ledger.lock'], `round ${round + 1}: leftover files`);
  }
});

test('file-lock: a process that died mid-claim blocks the steal, and says which files to remove', async () => {
  const box = fileBox();
  const claimPath = claimPathFor(box.gatePath, readGateIdentity(box.gatePath));
  fs.writeFileSync(claimPath, String(DEAD_PID - 2));
  const r = await run({
    home: box.home,
    inspect: () => fs.readdirSync(box.home).sort(),
    racers: [fileRacer(box, 'A', 0, null, 1500), fileRacer(box, 'B', 200, null, 1500)],
  });
  assert.deepEqual(winnersOf(r), [], 'fails closed: nobody takes over a dead claim');
  assert.equal(r.seen.length, 3, 'the stale lock, the orphan and the claim are left as found');
  const said = r.stderr[0];
  assert.match(said, /LOCK BLOCKED — file lock /);
  assert.equal(said.split('LOCK BLOCKED').length - 1, 1, 'reported once, not once per retry');
  assert.ok(said.includes(`rm -f '${box.gatePath}' '${claimPath}'`), 'with the command that clears it');
});

// ── spend-policy.js withSendHistoryLock ─────────────────────────────────────

function historyBox({ gate = `${DEAD_PID - 1}.deadbeefcafe`, gateAgeMs = 60000 } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-gatereplay-'));
  const dir = path.join(home, '.j41', 'dispatcher');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(dir, 'send-history.json.lock');
  const gatePath = `${lockPath}.steal`;
  const logPath = path.join(home, 'section.log');
  fs.writeFileSync(lockPath, `${DEAD_PID}:${Date.now()}:1`);                // a dead holder
  if (gate !== null) {
    fs.writeFileSync(gatePath, gate);                                       // a dead gate owner, by default
    const old = new Date(Date.now() - gateAgeMs);
    fs.utimesSync(gatePath, old, old);
  }
  const inspect = () => ({
    log: fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').trim().split('\n') : [],
    files: fs.readdirSync(dir).sort(),
  });
  return { home, dir, lockPath, gatePath, logPath, inspect };
}
const historyRacer = (box, name, delayMs, holdMs, pause) => ({ name, pause, args: ['history', box.logPath, delayMs, holdMs] });

/** enter/exit lines must strictly alternate and pair up: nobody enters while another is inside. */
function assertSerialised(log, expectedSections, context) {
  assert.equal(log.length, expectedSections * 2, `${context}: every racer ran its section once — ${JSON.stringify(log)}`);
  for (let i = 0; i < log.length; i += 2) {
    const [e, pidIn] = log[i].split(' ');
    const [x, pidOut] = (log[i + 1] || '').split(' ');
    assert.ok(e === 'enter' && x === 'exit' && pidIn === pidOut,
      `${context}: two processes were inside the send-history section at once — ${JSON.stringify(log)}`);
  }
}

test('send-history replay: a contender that judged the old gate, then finds a LIVE gate there, stands down', async () => {
  // A reclaims the old gate and sits in the section having read the lock as stale. B judged
  // the same gate old before A moved. The previous code then unlinked the PATH — A's live
  // gate — walked in, installed its token and ran the section; A woke and did the same.
  const box = historyBox();
  const r = await run({
    home: box.home,
    inspect: box.inspect,
    racers: [
      historyRacer(box, 'A', 0, 400, { 'in-section': 1200 }),
      historyRacer(box, 'B', 0, 1500, { 'after-judge': 300 }),
      historyRacer(box, 'D', 600, 300),
    ],
  });
  assert.deepEqual(r.result, { A: 'DONE', B: 'DONE', D: 'DONE' });
  assert.ok(!r.stderr.join('').includes('UNSERIALIZED'), `nobody fell back to an unserialized write: ${r.stderr.join('')}`);
  assertSerialised(r.seen.log, 3, 'stand-down');
  assert.deepEqual(r.seen.files, [], 'no lock, gate or claim file is left');
});

test('send-history replay: after removing the old gate, a newcomer that took the freed gate first keeps it', async () => {
  const box = historyBox();
  const r = await run({
    home: box.home,
    inspect: box.inspect,
    racers: [
      historyRacer(box, 'A', 0, 1500, { 'after-unlink-orphan': 1000 }),
      historyRacer(box, 'B', 300, 400, { 'in-section': 1200 }),
      historyRacer(box, 'D', 700, 300),
    ],
  });
  assert.deepEqual(r.result, { A: 'DONE', B: 'DONE', D: 'DONE' });
  assert.ok(!r.stderr.join('').includes('UNSERIALIZED'), r.stderr.join(''));
  assertSerialised(r.seen.log, 3, 'freed gate');
  assert.deepEqual(r.seen.files, []);
});

test('send-history stress: with every window widened, eight staggered recorders never overlap', async () => {
  const pause = { 'after-judge': 4, 'after-claim': 25, 'in-section': 40 };
  for (let round = 0; round < 4; round++) {
    const box = historyBox();
    const racers = Array.from({ length: 8 }, (_, i) => historyRacer(box, `r${i}`, Math.floor((i * 40) / 8), 60, pause));
    const r = await run({ home: box.home, inspect: box.inspect, racers });
    assert.ok(!r.stderr.join('').includes('UNSERIALIZED'), `round ${round + 1}: ${r.stderr.join('')}`);
    assertSerialised(r.seen.log, 8, `round ${round + 1}`);
  }
});

// ── Lock review 12-12: L-2 (a live stalled gate owner) and L-3 (a stuck claim) ──

test('L-2 replay: a LIVE gate owner stalled past the old age limit is not robbed', async () => {
  // L takes the gate and stalls 3.5 s inside it — longer than the 2 s by which the gate
  // used to be judged dead. A arrives at 2.4 s. By age, A reclaimed L's gate, installed its
  // token and ran; L woke, renamed its own token over A's live lock and ran too.
  const box = historyBox({ gate: null });
  const r = await run({
    home: box.home,
    inspect: box.inspect,
    racers: [
      historyRacer(box, 'L', 0, 300, { 'in-section': 3500 }),
      historyRacer(box, 'A', 2400, 300),
    ],
  });
  assert.deepEqual(r.result, { L: 'DONE', A: 'DONE' });
  assert.ok(!r.stderr.join('').includes('UNSERIALIZED'), r.stderr.join(''));
  assertSerialised(r.seen.log, 2, 'stalled live gate owner');
  assert.deepEqual(r.seen.log.map((l) => l.split(' ')[0]), ['enter', 'exit', 'enter', 'exit']);
  assert.equal(r.seen.log[0], `enter ${r.pids[0]}`, 'the stalled owner went first; the newcomer waited for it');
  assert.deepEqual(r.seen.files, []);
});

test('L-2: a gate that names no pid is still reclaimed by age, and a young one is left alone', async () => {
  const old = historyBox({ gate: 'no-pid-here', gateAgeMs: 60000 });
  const a = await run({ home: old.home, inspect: old.inspect, racers: [historyRacer(old, 'A', 0, 100)] });
  assert.deepEqual(a.result, { A: 'DONE' });
  assert.ok(!a.stderr.join('').includes('UNSERIALIZED'), 'an old gate with no pid is debris, and is reclaimed');
  assert.deepEqual(a.seen.files, []);

  // A gate with no pid that stays YOUNG (a peer between its create and its write): never reclaimed.
  const young = historyBox({ gate: '', gateAgeMs: 0 });
  const keepYoung = setInterval(() => { try { const t = new Date(); fs.utimesSync(young.gatePath, t, t); } catch { /* gone */ } }, 200);
  let b;
  try {
    b = await run({ home: young.home, inspect: () => ({ gate: fs.existsSync(young.gatePath), ...young.inspect() }), racers: [historyRacer(young, 'A', 0, 100)] });
  } finally { clearInterval(keepYoung); }
  assert.equal(b.seen.gate, true, 'the young gate is still there');
  assert.match(b.stderr.join(''), /UNSERIALIZED/, 'the caller could not take the lock, and said so');
});

test('L-3: a claim older than a minute blocks and is REPORTED even though its pid is alive; it is never taken over', async () => {
  const box = fileBox();
  const claimPath = claimPathFor(box.gatePath, readGateIdentity(box.gatePath));
  fs.writeFileSync(claimPath, '1'); // pid 1 is always running: a reused pid looks exactly like this
  const old = new Date(Date.now() - 2 * 60 * 1000);
  fs.utimesSync(claimPath, old, old);
  const r = await run({
    home: box.home,
    inspect: () => ({ files: fs.readdirSync(box.home).sort(), claim: fs.readFileSync(claimPath, 'utf8') }),
    racers: [fileRacer(box, 'A', 0, null, 1500), fileRacer(box, 'B', 200, null, 1500)],
  });
  assert.deepEqual(winnersOf(r), [], 'fails closed');
  assert.equal(r.seen.files.length, 3, 'the stale lock, the orphan and the claim are left as found');
  assert.equal(r.seen.claim, '1', 'the claim was not taken over');
  const said = r.stderr[0];
  assert.match(said, /LOCK BLOCKED — file lock /);
  assert.match(said, /was started \d+s ago \(pid 1\) and never finished/);
  assert.equal(said.split('LOCK BLOCKED').length - 1, 1, 'once inside the repeat interval');
  assert.ok(said.includes(`rm -f '${box.gatePath}' '${claimPath}'`));
});

test('L-3: the blocked-lock report repeats on its interval, and health lists the lock until its files are removed', () => {
  const gr = require('../src/gate-reclaim.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-gatereplay-'));
  try {
    const gatePath = path.join(home, 'x.lock.steal');
    const claimPath = `${gatePath}.reclaim.abc`;
    fs.writeFileSync(gatePath, `${DEAD_PID}.tag`);
    const lines = [];
    const log = { error: (l) => lines.push(l) };
    const blocks = () => lines.filter((l) => /LOCK BLOCKED/.test(l)).length;
    const t0 = Date.now();

    // A young claim with a live pid is a peer mid-reclaim: not blocked, not reported, not listed.
    fs.writeFileSync(claimPath, String(process.pid));
    assert.equal(gr.reportDeadClaim('the x lock', gatePath, claimPath, log, t0), false);
    assert.equal(blocks(), 0);
    assert.deepEqual(gr.listBlockedLocks(t0), []);

    // The same claim a minute on: blocked, whatever the pid says.
    const later = t0 + gr.CLAIM_STALE_MS + 1000;
    assert.equal(gr.reportDeadClaim('the x lock', gatePath, claimPath, log, later), true);
    assert.equal(blocks(), 1);
    assert.match(lines.join('\n'), /never finished/);
    // Callers spin: inside the interval it is not said again.
    for (let i = 1; i <= 50; i++) gr.reportDeadClaim('the x lock', gatePath, claimPath, log, later + i * 1000);
    assert.equal(blocks(), 1);
    // After the interval it is said again, and again after the next one.
    gr.reportDeadClaim('the x lock', gatePath, claimPath, log, later + gr.REPORT_REPEAT_MS);
    assert.equal(blocks(), 2);
    gr.reportDeadClaim('the x lock', gatePath, claimPath, log, later + 2 * gr.REPORT_REPEAT_MS + 1);
    assert.equal(blocks(), 3);
    assert.ok(gr.REPORT_REPEAT_MS >= 60 * 1000 && gr.REPORT_REPEAT_MS <= 10 * 60 * 1000, 'every few minutes');
    assert.ok(gr.CLAIM_STALE_MS >= 30 * 1000 && gr.CLAIM_STALE_MS <= 120 * 1000, 'about a minute');

    const listed = gr.listBlockedLocks(later);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].lock, 'the x lock');
    assert.equal(listed[0].claimPath, claimPath);
    assert.equal(listed[0].why, 'stale');
    assert.equal(listed[0].clearWith, `rm -f '${gatePath}' '${claimPath}'`);

    // A claim whose pid is dead is blocked at once, and listed as that.
    const deadClaim = `${gatePath}.reclaim.def`;
    fs.writeFileSync(deadClaim, String(DEAD_PID));
    assert.equal(gr.reportDeadClaim('the x lock', gatePath, deadClaim, log, Date.now()), true);
    assert.equal(gr.listBlockedLocks().find((b) => b.claimPath === deadClaim).why, 'dead');

    // The operator removes the files: the lock leaves the list with no further call.
    fs.rmSync(claimPath);
    fs.rmSync(deadClaim);
    assert.deepEqual(gr.listBlockedLocks(), []);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
