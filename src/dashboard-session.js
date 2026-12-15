'use strict';
/**
 * The local web dashboard's session (stage 1E Task 1).
 *
 * The owner runs `j41-dispatcher dashboard --web`: the CLI mints a one-time code with the control token, and the page
 * exchanges it for a session token. NO COOKIE: a cookie is not isolated by port, so every other service on 127.0.0.1
 * would receive it. The token is returned in the body, kept by the page in sessionStorage (isolated by origin, so by
 * port) and sent as `Authorization: Session <token>`. Everything is held in memory only: a restart signs everyone out.
 *
 *   code     192 random bits, single use, valid 60 s.
 *   session  256 random bits; the server keeps only its SHA-256. Ends after 30 minutes idle (every authenticated
 *            owner request extends it; a request marked X-J41-Background: 1, the page's own refresh and its event stream, does not) and 8 hours after sign-in, whichever is first, and on DELETE /v1/owner/session.
 *
 * A session is the owner on the dashboard's paths ONLY (sessionMayCall), and a state-changing request on it also
 * carries this server's own Origin (originOk): the bearer token keeps working everywhere, as before.
 */

const crypto = require('crypto');

const SCHEME = 'Session';
const CODE_TTL_MS = 60_000;
const IDLE_MS = 30 * 60 * 1000;
const ABSOLUTE_MS = 8 * 3600 * 1000;
/** Codes and sessions held at once (the oldest goes first): a bound, not a feature. */
const MAX_CODES = 16;
const MAX_SESSIONS = 8;
/** The one request the server answers without a credential: the code exchange. */
const ANONYMOUS = [['POST', '/v1/owner/session']];

/** The paths a session is the owner on: /v1/owner/* and the two plain reads the panels use. */
function sessionMayCall(method, pathname) {
  if (typeof pathname !== 'string') return false;
  if (pathname.startsWith('/v1/owner/')) return true;
  return method === 'GET' && (pathname === '/v1/jobs' || pathname === '/v1/status');
}

/** The one method+path that needs no credential (the exchange proves itself with its code and this page's Origin). */
function allowsAnonymous(method, pathname) {
  return ANONYMOUS.some(([m, p]) => m === method && p === pathname);
}

/** A state-changing request on a session carries this server's own origin, nothing else. */
function originOk(req, port) {
  const o = req.headers && req.headers.origin;
  return o === `http://127.0.0.1:${port}` || o === `http://localhost:${port}`;
}

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

/** The token of an `Authorization: Session <token>` header, or null. */
function sessionTokenOf(req) {
  const m = /^Session\s+([0-9a-f]{64})$/.exec((req.headers && req.headers['authorization']) || '');
  return m ? m[1] : null;
}

function createSessions({ now = Date.now } = {}) {
  const codes = new Map(); // sha(code) -> expiresAt
  const sessions = new Map(); // sha(token) -> { created, last }

  const alive = (x, t) => t - x.created < ABSOLUTE_MS && t - x.last < IDLE_MS;
  const prune = () => {
    const t = now();
    for (const [k, exp] of codes) if (exp <= t) codes.delete(k);
    for (const [k, x] of sessions) if (!alive(x, t)) sessions.delete(k);
  };
  const cap = (map, max) => { while (map.size > max) map.delete(map.keys().next().value); };

  return {
    /** A new one-time code. */
    mintCode() {
      prune();
      const code = crypto.randomBytes(24).toString('base64url');
      codes.set(sha(code), now() + CODE_TTL_MS);
      cap(codes, MAX_CODES);
      return { code, expiresInSeconds: CODE_TTL_MS / 1000 };
    },
    /** Spend a code: a session token, or null. A code works once, and for 60 s. */
    exchange(code) {
      if (typeof code !== 'string' || code.length < 20 || code.length > 128) return null;
      prune();
      const k = sha(code);
      const exp = codes.get(k);
      if (exp === undefined) return null;
      codes.delete(k);
      if (exp <= now()) return null;
      const token = crypto.randomBytes(32).toString('hex');
      const t = now();
      sessions.set(sha(token), { created: t, last: t });
      cap(sessions, MAX_SESSIONS);
      return { token, idleSeconds: IDLE_MS / 1000, absoluteSeconds: ABSOLUTE_MS / 1000 };
    },
    /** The session id (a hash) of a token, or null. A live session is extended: idle time counts from now. */
    check(token) {
      if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) return null;
      const k = sha(token);
      const x = sessions.get(k);
      if (x === undefined) return null;
      const t = now();
      if (!alive(x, t)) { sessions.delete(k); return null; }
      x.last = t;
      return k;
    },
    /** The session id of a token if it is alive, WITHOUT extending it: a background poll or the event stream must not keep it open. */
    peek(token) {
      if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) return null;
      const k = sha(token);
      const x = sessions.get(k);
      if (x === undefined) return null;
      if (!alive(x, now())) { sessions.delete(k); return null; }
      return k;
    },
    /** Still alive, without extending it (a held stream checks this). */
    valid(id) { const x = sessions.get(id); return x !== undefined && alive(x, now()); },
    /** Sign out. */
    end(id) { return sessions.delete(id); },
  };
}

/**
 * `j41-dispatcher dashboard --web`: mint a one-time code through the control server (with the owner token), print the
 * address http://127.0.0.1:<port>/#code=<code> and (unless asked not to) open it. The code must not ride the browser
 * launcher's argument list (any local user can read a process's arguments), so the launcher is handed a 0600 file in the
 * dispatcher dir instead: a page with a meta refresh to the address (no script). The file is removed after 60 s, on exit
 * and on Ctrl-C; this command waits those 60 s so the browser can read it. The code sits in the fragment, which the
 * browser never sends anywhere; the page trades it for a session and clears it from the address.
 */
const LAUNCH_FILE_TTL_MS = 60_000;
async function runWebDashboard({ port, controlCall, open, io = console, noOpen = false, dir = null, setTimer = setTimeout }) {
  const minted = await controlCall('POST', '/v1/owner/session', null, { port });
  if (!minted || typeof minted.code !== 'string') throw new Error('The dispatcher did not give a sign-in code');
  const url = `http://127.0.0.1:${port}/#code=${minted.code}`;
  io.log(`Open this address in a browser on this machine (the code works once, for ${minted.expiresInSeconds || 60} seconds):`);
  io.log(url);
  if (noOpen || typeof open !== 'function') return url;

  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const where = dir || path.join(os.homedir(), '.j41', 'dispatcher');
  fs.mkdirSync(where, { recursive: true });
  const file = path.join(where, `dashboard-open-${crypto.randomBytes(8).toString('hex')}.html`);
  const page = `<!DOCTYPE html>\n<html><head><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${url}"><title>Junction41 dispatcher</title></head>\n<body><p>Opening the dispatcher dashboard.</p></body></html>\n`;
  fs.writeFileSync(file, page, { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* the mode was set at creation */ }
  const cleanup = () => { try { fs.unlinkSync(file); } catch { /* already gone */ } };
  const onSigint = () => { cleanup(); process.exit(130); };
  process.once('exit', cleanup);
  process.once('SIGINT', onSigint);
  try { open(file); } catch { /* the address above works by hand */ }
  io.log('If no browser page opened (a snap or flatpak browser cannot read the launch file), open this address by hand:');
  io.log(url);
  io.log(`(Waiting ${LAUNCH_FILE_TTL_MS / 1000} s while the browser reads the sign-in page; Ctrl-C ends it sooner.)`);
  await new Promise((resolve) => { setTimer(() => { cleanup(); resolve(); }, LAUNCH_FILE_TTL_MS); });
  process.removeListener('exit', cleanup);
  process.removeListener('SIGINT', onSigint);
  return url;
}

/** Best-effort: hand a file (never an address) to the desktop's opener. Never throws. */
function openInBrowser(file) {
  const { spawn } = require('child_process');
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', file] : [file];
  const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
  child.on('error', () => {});
  child.unref();
}

module.exports = { runWebDashboard, openInBrowser, createSessions, sessionMayCall, allowsAnonymous, originOk, sessionTokenOf, SCHEME, CODE_TTL_MS, IDLE_MS, ABSOLUTE_MS };
