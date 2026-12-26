'use strict';
/**
 * The send-history lock must not lose a write, even under a true race.
 *
 * `withSendHistoryLock` serializes the read-modify-write of send-history.json,
 * which backs the LIFETIME "max 3 sends per job" cap and the hourly global cap.
 * A lost update is not a cosmetic counter glitch: it under-counts sends, and the
 * cap then permits an extra refund broadcast to a buyer. A send that isn't in the
 * list yet has a file of its own and counts (send-records.test.js); here both are counted
 * by the reader that the limits use, and after one more look all of them are in the list.
 *
 * This needs REAL concurrent processes. Sequential in-process calls cannot
 * reproduce it — each one sees the previous call's committed file and appends
 * correctly. That is the same false negative documented in send-lock-race.test.js,
 * where it let three broken implementations of the sibling lock look fine.
 *
 * The two seeded scenarios matter more than the clean one: an unheld lock file
 * left by a crashed process is what pushes contenders down the STEAL path, and
 * the steal is where the defect lived — it judged the holder by age and then
 * unlink-then-created, so a second contender's unlink could delete the FIRST's
 * freshly created live lock and put both inside the critical section.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');

const RACER = path.join(__dirname, 'fixtures', 'send-history-racer.js');
const JOB = 'job-history-race';

/** A pid that is certainly not running, so the lock reads as stealable. */
const DEAD_PID = 999997;

function raceRound({ racers, seedLock }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-histrace-'));
  const dispatcherDir = path.join(home, '.j41', 'dispatcher');
  fs.mkdirSync(dispatcherDir, { recursive: true, mode: 0o700 });
  const historyPath = path.join(dispatcherDir, 'send-history.json');
  if (seedLock) fs.writeFileSync(`${historyPath}.lock`, seedLock);

  const startAt = Date.now() + 1200; // children spin to this instant
  const kids = Array.from({ length: racers }, () =>
    spawn(process.execPath, [RACER, JOB, String(startAt)],
      { env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] }));

  return new Promise((resolve) => {
    let exited = 0;
    const outs = new Array(kids.length).fill('');
    const errs = new Array(kids.length).fill('');
    const finish = () => {
      const read = `const R = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'send-records.js'))}); const n = () => (R.loadSendHistory().perJob['${JOB}'] || []).length;
        const before = n(); R.foldSendRecords({ timeoutMs: 5000 }); console.log(JSON.stringify([before, n()]));`;
      const [recorded, folded] = JSON.parse(execFileSync(process.execPath, ['-e', read], { env: { ...process.env, HOME: home }, encoding: 'utf8' }));
      const inList = JSON.parse(fs.readFileSync(historyPath, 'utf8')).perJob[JOB].length;
      const reported = outs.filter((o) => o.includes('RECORDED')).length;
      fs.rmSync(home, { recursive: true, force: true });
      resolve({ recorded, folded, inList, reported, errs });
    };
    kids.forEach((c, i) => {
      c.stdout.on('data', (d) => { outs[i] += String(d); });
      c.stderr.on('data', (d) => { errs[i] += String(d); });
      c.on('exit', () => { if (++exited === kids.length) finish(); });
    });
  });
}

test('concurrent recorders do not lose a send record (clean lock)', async () => {
  const { recorded, folded, inList, reported, errs } = await raceRound({ racers: 8 });
  assert.equal(reported, 8, 'every child should have completed its record call');
  assert.deepEqual([recorded, folded, inList], [8, 8, 8],
    `a lost read-modify-write under-counts the per-job cap and grants an extra refund send. stderr: ${JSON.stringify(errs)}`);
});

test('concurrent recorders do not lose a send record when a DEAD holder must be stolen', async () => {
  // The steal path: a crashed process left its lock behind. Every contender
  // judges it dead at the same instant and races to reclaim it — which is where
  // unlink-then-create let two of them into the critical section at once.
  const { recorded, folded, inList, reported, errs } = await raceRound({
    racers: 8,
    seedLock: `${DEAD_PID}:${Date.now() - 60_000}:1`,
  });
  assert.equal(reported, 8);
  assert.deepEqual([recorded, folded, inList], [8, 8, 8], `the steal path lost a write. stderr: ${JSON.stringify(errs)}`);
});

test('a stale lock with unparseable content is still reclaimed by age', async () => {
  // Legacy or torn content: no usable pid, so the liveness check cannot apply and
  // the age fallback is all there is.
  //
  // The window has to be shorter than the time that somebody waits, or the lock is never
  // taken over and nothing gets into the list again.
  const { recorded, folded, inList, reported, errs } = await raceRound({ racers: 4, seedLock: 'garbage-no-pid' });
  assert.equal(reported, 4);
  assert.deepEqual([recorded, folded, inList], [4, 4, 4], `stderr: ${JSON.stringify(errs)}`);
});

test('a lock held by a LIVE process is never stolen', async () => {
  // The inverse guard. A live holder's lock must survive: if contenders steal it,
  // the fix has traded one lost-update path for another.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-histlive-'));
  const dispatcherDir = path.join(home, '.j41', 'dispatcher');
  fs.mkdirSync(dispatcherDir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(dispatcherDir, 'send-history.json.lock');
  // Our own pid is unambiguously alive, and the timestamp is old enough that a
  // purely age-based implementation would steal it.
  const content = `${process.pid}:${Date.now() - 60_000}:1`;
  fs.writeFileSync(lockPath, content);

  const startAt = Date.now() + 400;
  const kid = spawn(process.execPath, [RACER, JOB, String(startAt)],
    { env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise((r) => kid.on('exit', r));

  const after = fs.existsSync(lockPath) ? fs.readFileSync(lockPath, 'utf8') : null;
  fs.rmSync(home, { recursive: true, force: true });
  assert.equal(after, content, 'a live holder\'s lock must not be stolen or replaced');
});
