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
 * The dispatcher named by dispatcher.pid: { state: 'none' } (no pid, our own pid, or gone),
 * { state: 'running' } (alive and ours to signal), or { state: 'foreign', reason } (alive, or not
 * known to be gone, and not ours to signal: refuse to start).
 */
function previousDaemon(oldPid, { selfPid = process.pid, kill = (pid, sig) => process.kill(pid, sig), platform = process.platform } = {}) {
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
    return { state: 'running' };
  } catch (e) {
    if (e && e.code === 'ESRCH') return { state: 'none' };
    if (e && e.code === 'EPERM') return { state: 'foreign', reason: `process ${pid} exists but is not this user's to stop (EPERM)` };
    return { state: 'foreign', reason: `process ${pid} could not be checked (${(e && e.code) || (e && e.message) || e})` };
  }
}

module.exports = { probeControlSocket, previousDaemon, STALE_SOCKET_CODES };
