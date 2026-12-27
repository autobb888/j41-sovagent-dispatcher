'use strict';
/**
 * What killed processes leave beside the locks of ~/.j41/dispatcher: gates whose owner died inside
 * (src/steal-gate.js keeps those where they are, and eight in a row close the lock for good), and the
 * half-written `<file>.tmp.<pid>.<hex>` of publishExclusive. `doctor` removes them when no dispatcher
 * runs.
 *
 * Another command may still be using a lock at that moment, so a row of gates is removed from INSIDE
 * its own gate: enterStealGate judges every gate dead and adds ours behind them, which keeps everybody
 * else out. The orphans then go in order, the first one first. Whoever judged the row before that finds
 * its first gate gone or changed, and stands down (steal-gate rechecks what it judged).
 */
const fs = require('fs');
const path = require('path');
const sg = require('./steal-gate');

const GATE = /^(.+\.steal)(?:\.[0-9a-f]{16})?$/;
const TMP = /\.tmp\.(\d+)\.[0-9a-f]{12}$/;
const TMP_MIN_AGE_MS = 10 * 60_000; // it lives for microseconds; one of another pid namespace gets time too
const SKIP = new Set(['jobs', 'node_modules']);
const quiet = { log() {}, warn() {}, error() {} };

function* files(dir, depth = 3) {
  let list;
  try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of list) {
    if (e.isFile()) yield path.join(dir, e.name);
    else if (e.isDirectory() && depth > 0 && !SKIP.has(e.name)) yield* files(path.join(dir, e.name), depth - 1);
  }
}

function pidRuns(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function removeGates(root) {
  const gate = sg.enterStealGate(root, { maxDepth: 1000, log: quiet });
  if (!gate) return 0; // somebody is inside, or its owner cannot be judged from here
  let n = 0;
  try {
    for (const orphan of gate.judged) { fs.unlinkSync(orphan); n++; }
  } catch { /* the rest stays, in a row that still holds */ } finally { sg.leaveStealGate(gate); }
  return n;
}

/** Returns { removed, left }: files removed, and gates that stay because their owner may be alive. */
function removeLockLeftovers(dir, { now = Date.now() } = {}) {
  let removed = 0;
  const roots = new Set();
  for (const f of files(dir)) {
    const tmp = path.basename(f).match(TMP);
    const gate = f.match(GATE);
    if (gate) roots.add(gate[1]);
    else if (tmp && !pidRuns(Number(tmp[1]))) {
      try {
        if (now - fs.statSync(f).mtimeMs > TMP_MIN_AGE_MS) { fs.unlinkSync(f); removed++; }
      } catch { /* gone */ }
    }
  }
  for (const root of roots) removed += removeGates(root);
  return { removed, left: [...files(dir)].filter((f) => GATE.test(f)).length };
}

/** Does a dispatcher use this folder? Any doubt says yes. */
async function dispatcherRuns(dir) {
  const { probeControlSocket, previousDaemon } = require('./daemon-guard');
  if ((await probeControlSocket(path.join(dir, 'control.sock'))).live) return true;
  let pid = null;
  try { pid = parseInt(fs.readFileSync(path.join(dir, 'dispatcher.pid'), 'utf8').trim(), 10); } catch { return false; }
  const prev = previousDaemon(pid);
  return prev.state !== 'none' && !prev.containerInit; // pid 1 of a container: its socket above decides
}

/** The same, and does it run with this VerusID? `has` is null where it doesn't say: it is starting, or doesn't answer. */
async function dispatcherRunsWith(dir, id) {
  if (!await dispatcherRuns(dir)) return { runs: false, has: false };
  const said = await require('./control').sendCommand({ action: 'agents' }, path.join(dir, 'control.sock')).catch(() => null);
  return { runs: true, has: Array.isArray(said?.agents) ? said.agents.some((a) => a.id === id) : null };
}

module.exports = { removeLockLeftovers, dispatcherRuns, dispatcherRunsWith };
