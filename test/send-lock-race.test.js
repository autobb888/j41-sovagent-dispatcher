'use strict';
/**
 * The send lock must admit exactly one process, even under a true race.
 *
 * `acquireSendLock` guards `attemptPendingRefund` (money to an EXTERNAL buyer
 * address) and `wallet send`. Two holders means two broadcasts.
 *
 * This needs REAL concurrent processes. In-process sequential calls cannot
 * reproduce it — the second call sees the first's completed state and correctly
 * refuses, which is exactly the false negative that let three broken
 * implementations look fine:
 *
 *   unlink-then-create        12/15 rounds had 2-5 winners
 *   rename-ours + read back   15/15 rounds had 7-9 winners
 *   rename-the-stale-lock-away 15/20 rounds had 2-7 winners
 *
 * All three decided "stale" against the old lock and then acted on whatever
 * occupied the path by that point — often a peer's fresh, live lock.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const RACER = path.join(__dirname, 'fixtures', 'lock-racer.js');

function raceRound({ racers, lockContent, gateContent, files = {}, prep = null, after = null }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-lockrace-'));
  const locks = path.join(home, '.j41', 'dispatcher', 'refund-locks');
  fs.mkdirSync(locks, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(locks, 'job-race.lock'), lockContent);
  // Optionally seed an ORPHANED steal gate — the reclaim path, which the
  // original stress never touched because a gate is only ever held for
  // microseconds and never survives a clean run.
  if (gateContent != null) fs.writeFileSync(path.join(locks, 'job-race.lock.steal'), gateContent);
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(locks, name), body);
  if (prep) prep(locks);

  const startAt = Date.now() + 1500; // children spin to this instant
  const kids = Array.from({ length: racers }, () =>
    require('child_process').spawn(process.execPath, [RACER, 'job-race', String(startAt)],
      { env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'ignore'] }));

  // Resolve once every child has REPORTED, then kill them all. A winner holds
  // the lock until killed, so no late starter can ever find it free — the
  // assertion never depends on how long a spawn took.
  return new Promise((resolve) => {
    const results = new Array(kids.length).fill(null);
    let reported = 0;
    let backstop;
    const finish = () => {
      clearTimeout(backstop);
      for (const c of kids) { try { c.kill('SIGKILL'); } catch { /* already gone */ } }
      if (after) after(locks);
      fs.rmSync(home, { recursive: true, force: true });
      resolve(results.filter((r) => r && r.includes('ACQUIRED')).length);
    };
    let done = false;
    const maybeFinish = () => { if (!done && reported === kids.length) { done = true; finish(); } };
    kids.forEach((c, i) => {
      let buf = '';
      c.stdout.on('data', (d) => {
        buf += d;
        if (buf.includes('\n') && results[i] === null) { results[i] = buf; reported++; maybeFinish(); }
      });
      c.on('close', () => { if (results[i] === null) { results[i] = buf || 'refused'; reported++; maybeFinish(); } });
    });
    // Backstop: never hang the suite if a child dies without reporting.
    backstop = setTimeout(() => { if (!done) { done = true; finish(); } }, 20000);
  });
}

test('exactly one process wins a race for a STALE lock', async () => {
  // A lock left behind by a dead process — the only case a steal is allowed.
  const deadHolder = `999999:${Date.now()}`;
  for (let round = 0; round < 4; round++) {
    const winners = await raceRound({ racers: 10, lockContent: deadHolder });
    assert.equal(winners, 1, `round ${round + 1}: ${winners} processes believed they held the lock`);
  }
});

test('NO process wins a race for a lock held by a LIVE process', async () => {
  // The live holder here is this very test process, with a deliberately ancient
  // timestamp: `wallet send` holds the lock across an interactive prompt, so a
  // slow human must never look like a crash.
  const liveButSlow = `${process.pid}:${Date.now() - 60 * 60 * 1000}`;
  const winners = await raceRound({ racers: 10, lockContent: liveButSlow });
  assert.equal(winners, 0, `${winners} processes robbed a live holder`);
});

test('exactly one process wins when the STEAL GATE itself was orphaned', async () => {
  // Reclaiming an orphaned gate is a steal too, and the first implementation
  // reclaimed it with unlink-then-create — the very pattern this file exists to
  // prove wrong one layer down. It measured 2 bad rounds in 25.
  //
  // The decisive defect found while fixing it: openSync(wx) CREATES the lock
  // file and writeSync fills it a moment later, so a contender reading in that
  // gap sees '' — and an empty lock was being classified as stale. A process
  // could therefore steal a lock that was in the act of being created. Caught by
  // printing which pid each winner's own lock file named: one winner's lock
  // named somebody else.
  //
  // Two different failures hide behind "winners !== 1", and only one is a bug that
  // costs money:
  //   >1  — a genuine lock breach. Two processes would each broadcast a refund.
  //          Never tolerated, in any round, for any reason.
  //   0   — nobody got through this round. That is liveness, and under heavy CPU
  //          contention (the full suite spawns 12 processes here while other tests
  //          run) a round can legitimately starve. Asserting == 1 per round made
  //          this test fail intermittently for a reason that is not a defect,
  //          which is how a money-guarding test gets labelled "flaky" and ignored.
  // So: safety is absolute per round, liveness is asserted across the rounds.
  const deadHolder = `999999:${Date.now()}`;
  const deadGate = '999998.deadbeefcafe';
  let roundsWithAWinner = 0;
  for (let round = 0; round < 4; round++) {
    const winners = await raceRound({ racers: 12, lockContent: deadHolder, gateContent: deadGate });
    assert.ok(winners <= 1, `round ${round + 1}: ${winners} processes believed they held the lock — LOCK BREACH`);
    if (winners === 1) roundsWithAWinner++;
  }
  assert.ok(roundsWithAWinner > 0,
    'no round produced a winner — the orphaned gate is wedging the agent permanently');
});

test('an orphaned gate does not permanently wedge the agent', async () => {
  // Failing closed forever would be safe for money and useless in practice: the
  // refund would never be paid. Exactly one contender must get through.
  const winners = await raceRound({
    racers: 4, lockContent: `999999:${Date.now()}`, gateContent: '999998.abc',
  });
  assert.equal(winners, 1, 'a dead gate must be reclaimable, not a permanent block');
});

// Found by the full suite (round 3 of 3, 2026-12-07): two winners with an orphaned gate. Forced
// here, deterministically. B judges the orphan dead; A reclaims it and goes inside; B then renamed
// the path it had judged, which by then held A's LIVE gate, and the path stood empty until B put it
// back. C walked into that gap, so A and C were inside together, and A's unlink-then-create
// replaced the lock C had just taken: both returned true. Nothing may move or delete a gate file
// another process created.
test('a racer that judged the orphaned gate before a peer reclaimed it cannot let a third process in (scripted interleaving)', async () => {
  const { spawn } = require('child_process');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-lockinterleave-'));
  const sync = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-lockinterleave-sync-'));
  const locks = path.join(home, '.j41', 'dispatcher', 'refund-locks');
  fs.mkdirSync(locks, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(locks, 'job-race.lock'), `999999:${Date.now()}`);
  fs.writeFileSync(path.join(locks, 'job-race.lock.steal'), '999998.deadbeefcafe');
  const racer = path.join(__dirname, 'fixtures', 'lock-interleave-racer.js');
  const run = (role) => new Promise((resolve) => {
    const c = spawn(process.execPath, [racer, role, sync], { env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    c.stdout.on('data', (d) => { out += d; if (out.includes('\n')) resolve(out.trim()); });
    c.on('close', () => resolve(out.trim() || `${role}:no answer`));
  });
  const results = [];
  for (const role of ['B', 'A', 'C']) {
    results.push(run(role));
    await new Promise((r) => setTimeout(r, 300)); // B is at the gate before A starts
  }
  const answers = await Promise.all(results);
  try {
    const winners = answers.filter((a) => a.endsWith(':ACQUIRED'));
    assert.equal(winners.length, 1, `exactly one holder: ${answers.join(', ')} — LOCK BREACH if more`);
    const lock = fs.readFileSync(path.join(locks, 'job-race.lock'), 'utf8');
    assert.ok(Number(lock.split(':')[0]) > 0 && !lock.startsWith('999999:'), 'the dead holder\'s lock was replaced');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(sync, { recursive: true, force: true });
  }
});

// The successor of an orphaned gate is named by the orphan's file name and exact bytes (enterStealGate).
const successor = (raw, name = 'job-race.lock.steal') => `job-race.lock.steal.${require('crypto').createHash('sha256').update(`${name}\0${raw}`).digest('hex').slice(0, 16)}`;

test('orphans two deep: exactly one process wins, and no orphan is moved or deleted', async () => {
  const g1 = '999998.deadbeefcafe';
  const g2 = '999997.0123456789ab';
  let left = null;
  const winners = await raceRound({
    racers: 12, lockContent: `999999:${Date.now()}`, gateContent: g1, files: { [successor(g1)]: g2 },
    after: (locks) => { left = [fs.readFileSync(path.join(locks, 'job-race.lock.steal'), 'utf8'), fs.readFileSync(path.join(locks, successor(g1)), 'utf8')]; },
  });
  assert.equal(winners, 1);
  assert.deepEqual(left, [g1, g2], 'orphans are left exactly as they were');
});

test('a live process at the successor gate is never robbed: nobody steals', async () => {
  const g1 = '999998.deadbeefcafe';
  const winners = await raceRound({
    racers: 8, lockContent: `999999:${Date.now()}`, gateContent: g1, files: { [successor(g1)]: `${process.pid}.livegate0000` },
  });
  assert.equal(winners, 0);
});

test('eight orphans in a row: fail closed, nobody steals', async () => {
  const files = {};
  let raw = '999990.orphan0';
  const first = raw;
  let name = 'job-race.lock.steal';
  for (let i = 1; i < 8; i++) { const next = `99999${i}.orphan${i}`; const at = successor(raw, name); files[at] = next; raw = next; name = at; }
  const winners = await raceRound({ racers: 4, lockContent: `999999:${Date.now()}`, gateContent: first, files });
  assert.equal(winners, 0);
});

test('an EMPTY gate is a peer mid-write while young (nobody steals) and debris once old (one steal)', async () => {
  const young = await raceRound({ racers: 6, lockContent: `999999:${Date.now()}`, gateContent: '' });
  assert.equal(young, 0, 'a gate with no owner yet may be a peer between create and write');
  const old = await raceRound({
    racers: 6, lockContent: `999999:${Date.now()}`, gateContent: '',
    prep: (locks) => { const t = (Date.now() - 120_000) / 1000; fs.utimesSync(path.join(locks, 'job-race.lock.steal'), t, t); },
  });
  assert.equal(old, 1, 'an empty gate minutes old is a crash between create and write');
});

test('two EMPTY orphans one after the other still lead on to a third gate (one steal)', async () => {
  const old = (locks, name) => { const t = (Date.now() - 120_000) / 1000; fs.utimesSync(path.join(locks, name), t, t); };
  const second = successor('');
  const winners = await raceRound({
    racers: 6, lockContent: `999999:${Date.now()}`, gateContent: '', files: { [second]: '' },
    prep: (locks) => { old(locks, 'job-race.lock.steal'); old(locks, second); },
  });
  assert.equal(winners, 1, 'an empty orphan whose successor is also an empty orphan must not lead back to itself');
});

test('a steal leaves no gate of its own behind (a live process\'s leftover gate would block every later steal)', async () => {
  let left = null;
  const winners = await raceRound({
    racers: 3, lockContent: `999999:${Date.now()}`,
    after: (locks) => { left = fs.readdirSync(locks).filter((f) => f.includes('.steal')); },
  });
  assert.equal(winners, 1);
  assert.deepEqual(left, []);
});

// ── Fix round 1, I2: scripted interleavings (test/fixtures/lock-script-racer.js) ──────────────
const SCRIPT_RACER = path.join(__dirname, 'fixtures', 'lock-script-racer.js');
const LOCK_CLI = process.env.J41_LOCK_CLI || path.join(__dirname, '..', 'src', 'cli.js');

/** Run one script: spawn roles in order (`gapMs` apart), let the parent do its part, collect answers. */
async function runScript(script, roles, { lockContent = `999999:${Date.now()}`, env = {}, gapMs = 200, parent = null } = {}) {
  const { spawn } = require('child_process');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `j41-lockscript-${script}-`));
  const sync = fs.mkdtempSync(path.join(os.tmpdir(), `j41-lockscript-sync-`));
  const locks = path.join(home, '.j41', 'dispatcher', 'refund-locks');
  fs.mkdirSync(locks, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(locks, 'job-race.lock'), lockContent);
  const kids = [];
  const run = (role) => new Promise((resolve) => {
    const c = spawn(process.execPath, [SCRIPT_RACER, script, role, sync, LOCK_CLI], { env: { ...process.env, ...env, HOME: home }, stdio: ['ignore', 'pipe', 'inherit'] });
    kids.push(c);
    let out = '';
    const answer = () => (out.split('\n').find((l) => l.startsWith(`${role}:`)) || '').trim();
    c.stdout.on('data', (d) => { out += d; if (answer()) resolve(answer()); });
    c.on('exit', () => { try { fs.writeFileSync(path.join(sync, `${role}-exited`), 'parent'); } catch { /* the round is over */ } resolve(answer() || `${role}:no answer`); });
  });
  const answers = [];
  const parentDone = parent ? parent({ sync, locks }) : Promise.resolve();
  for (const role of roles) {
    answers.push(run(role));
    await new Promise((r) => setTimeout(r, gapMs));
  }
  const out = await Promise.all(answers);
  await parentDone;
  for (const c of kids) { try { c.kill('SIGKILL'); } catch { /* gone */ } }
  const gates = fs.readdirSync(locks).filter((f) => f.includes('.steal'));
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(sync, { recursive: true, force: true });
  return { answers: out, gates };
}
const acquired = (answers, roles) => answers.filter((a) => roles.some((r) => a === `${r}:ACQUIRED`));

for (const release of ['0', '1']) {
  test(`I2a: a gate owner that leaves between a contender's read and its liveness check cannot let two in (reviewer probe, R_RELEASE=${release})`, async () => {
    const { answers } = await runScript('gate-left', ['R', 'Y', 'Z'], { env: { R_RELEASE: release } });
    assert.equal(acquired(answers, ['Y', 'Z']).length, 1, `exactly one live holder: ${answers.join(', ')}`);
    assert.ok(answers.includes('Y:refused'), `Y judged a gate that changed under it, so it stands down: ${answers.join(', ')}`);
  });
}

test('I2a: every gate before ours is checked, not only the last (an orphan in between)', async () => {
  const { answers } = await runScript('deep', ['R', 'X', 'Y', 'Z']);
  assert.equal(acquired(answers, ['Y', 'Z']).length, 1, `exactly one live holder: ${answers.join(', ')}`);
  assert.ok(answers.includes('Y:refused'), `Y stands down: ${answers.join(', ')}`);
});

test('I2b: a lock released while a contender is inside the gate is competed for, never deleted', async () => {
  const { answers } = await runScript('enoent', ['A', 'B'], {
    gapMs: 0,
    parent: async ({ sync, locks }) => {
      const t = Date.now();
      while (!fs.existsSync(path.join(sync, 'A-judged')) && Date.now() - t < 6000) await new Promise((r) => setTimeout(r, 5));
      fs.rmSync(path.join(locks, 'job-race.lock'), { force: true });
      fs.writeFileSync(path.join(sync, 'lock-removed'), 'parent');
    },
  });
  assert.deepEqual(answers.slice().sort(), ['A:refused', 'B:ACQUIRED'], `B holds the lock it took; A did not delete it: ${answers.join(', ')}`);
});
