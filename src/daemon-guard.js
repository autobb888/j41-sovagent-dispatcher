'use strict';
/**
 * Fix round 3, (d): one dispatcher per ~/.j41.
 *
 * src/steal-gate.js judges a lock or marker of an EARLIER daemon boot's pid namespace dead because a
 * later boot replaced that daemon. A second daemon running at the same time against the same ~/.j41
 * breaks that: its boot makes the first daemon's live namespace an "earlier boot", and the first
 * one's locks read as dead. Two checks at `start`, both before the pid file is written or the boot
 * is recorded. Since fix round 4 (F1) the second one runs inside control.bindControlSocket, under
 * its bind lock, and is followed at once by this daemon's own listen: a daemon is visible on
 * control.sock from before it writes anything, not minutes later.
 *  - previousDaemon: the pid in dispatcher.pid. A pid this process cannot signal (EPERM: another
 *    user's, or another namespace's) is alive and cannot be stopped, so `start` refuses. Pid 1 is
 *    never signalled from a process that is not pid 1 itself: it was written inside a container,
 *    and here it is the host's init.
 *    Pid 1 is reported with containerInit on Linux: `start` does not refuse on it alone, it lets
 *    the control socket decide (live → refuse; stale → that container's daemon is gone). On other
 *    hosts it still refuses: a container's socket cannot be reached through Docker's VM.
 *  - probeControlSocket: connect to control.sock. A daemon answering there (a container, or a host
 *    daemon of another pid namespace sharing ~/.j41) is live. Only ENOENT (no socket) and
 *    ECONNREFUSED (a socket nobody listens on: its daemon is gone) are stale. No answer within the
 *    bound, or any other error, counts as live (fail closed).
 */

const net = require('net');

const STALE_SOCKET_CODES = new Set(['ENOENT', 'ECONNREFUSED']);

/** Is a daemon listening on `socketPath`? Resolves { live, code }; never rejects. */
function probeControlSocket(socketPath, { timeoutMs = 2000, connect = net.createConnection } = {}) {
  return new Promise((resolve) => {
    let sock = null;
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      try { if (sock && typeof sock.destroy === 'function') sock.destroy(); } catch { /* closing only */ }
      resolve(r);
    };
    const byError = (e) => {
      const code = (e && e.code) || 'ERROR';
      return STALE_SOCKET_CODES.has(code) ? { live: false, code } : { live: true, code };
    };
    try {
      sock = connect(socketPath);
      sock.once('connect', () => finish({ live: true, code: 'CONNECTED' }));
      sock.once('error', (e) => finish(byError(e)));
      // The socket's own timeout, not the global setTimeout: Node schedules it on its internal timer
      // list, so a test's virtual clock (test/helpers/virtual-clock.js) cannot fire it early.
      sock.once('timeout', () => finish({ live: true, code: 'TIMEOUT' }));
      sock.setTimeout(timeoutMs);
    } catch (e) {
      finish(byError(e));
    }
  });
}

/**
 * Final review lane B, M7: is live process `pid` a dispatcher? `start` sends SIGTERM to the pid in
 * dispatcher.pid; a pid file left by an unclean reboot, or written inside a container, can name an
 * unrelated process of this user. Returns 'dispatcher', 'other' or 'unknown':
 *  - /proc/<pid>/cmdline readable: a dispatcher runs `<...>cli.js start` or `j41-dispatcher start`;
 *  - else a daemon-boots record of this pid in our pid namespace (the daemon records every boot);
 *  - else unknown (callers refuse: fail closed).
 */
function identifyProcess(pid, {
  readCmdline = (p) => require('fs').readFileSync(`/proc/${p}/cmdline`, 'utf8'),
  readBoots = () => require('./steal-gate').readDaemonBoots(),
  pidNs = require('./steal-gate').PID_NS,
} = {}) {
  let cmd = null;
  try { cmd = readCmdline(pid); } catch { cmd = null; }
  if (typeof cmd === 'string' && cmd.length) {
    const args = cmd.split('\0').filter(Boolean);
    const isEntry = args.some((a) => /(^|\/)cli\.js$/.test(a) || /(^|\/)j41-dispatcher$/.test(a));
    return isEntry && args.includes('start') ? 'dispatcher' : 'other';
  }
  try {
    const boots = readBoots();
    if (Array.isArray(boots) && boots.some((b) => b && b.pid === pid && String(b.ns) === String(pidNs))) return 'dispatcher';
  } catch { /* unreadable: unknown */ }
  return 'unknown';
}

/**
 * The dispatcher named by dispatcher.pid: { state: 'none' } (no pid, our own pid, gone, or a live
 * process that is not a dispatcher: M7, never signalled), { state: 'running' } (a dispatcher, ours
 * to signal), or { state: 'foreign', reason } (alive, or not known to be gone, and not ours to
 * signal, or not known to be a dispatcher: refuse to start).
 */
function previousDaemon(oldPid, {
  selfPid = process.pid, kill = (pid, sig) => process.kill(pid, sig), platform = process.platform,
  identify = (pid) => identifyProcess(pid),
} = {}) {
  const pid = Number(oldPid);
  if (!Number.isInteger(pid) || pid <= 0 || pid === selfPid) return { state: 'none' };
  if (pid === 1) {
    // containerInit: `start` lets the control socket decide this one (fix round 4, F1.6). Only on
    // Linux: there a container's socket in a bind-mounted ~/.j41 is the host's too (one kernel).
    // Docker on macOS or Windows runs containers in a VM, and a socket does not connect across
    // that boundary: a live container daemon would look stale, so the pid file keeps refusing.
    return { state: 'foreign', reason: 'it names pid 1: it was written by a dispatcher running as PID 1 of a container, whose pid this process cannot test', containerInit: platform === 'linux' };
  }
  try {
    kill(pid, 0);
  } catch (e) {
    if (e && e.code === 'ESRCH') return { state: 'none' };
    if (e && e.code === 'EPERM') return { state: 'foreign', reason: `process ${pid} exists but is not this user's to stop (EPERM)` };
    return { state: 'foreign', reason: `process ${pid} could not be checked (${(e && e.code) || (e && e.message) || e})` };
  }
  const who = identify(pid);
  if (who === 'dispatcher') return { state: 'running' };
  if (who === 'other') return { state: 'none', notDispatcher: true, reason: `process ${pid} is running but is not a dispatcher (the pid file is stale); it is not signalled` };
  return { state: 'foreign', reason: `process ${pid} is running and could not be confirmed to be a dispatcher (no /proc and no boot record of it)` };
}

/**
 * How many live hires would the stop of the dispatcher that runs now end? One older than 2.38.0
 * delivers every live hire at once when it is stopped; since 2.38.0 a stop sets them aside, and the
 * `status` answer says so with `setAside`. One that answers `starting` is new enough too: the socket
 * is bound that early only since 2.38.0. No answer counts as old: the caller stops nothing then.
 * Rentals (a lease on file) are not counted, a stop keeps them. Resolves the number, or null when
 * the hires cannot be read.
 */
async function hiresAnOldStopEnds({ ask, activeJobs, leases }) {
  let st = null;
  try { st = await ask(); } catch { /* it does not say what it is */ }
  if (st && (Array.isArray(st.setAside) || st.error === require('./control').STARTING_ERROR)) return 0;
  try {
    const rented = (() => { try { return leases() || {}; } catch { return {}; } })();
    return Object.entries(activeJobs() || {}).filter(([id, row]) => !rented[id] && (row && row.kind) !== 'gpu-rental').length;
  } catch { return null; }
}

module.exports = { probeControlSocket, hiresAnOldStopEnds, previousDaemon, identifyProcess, STALE_SOCKET_CODES };
