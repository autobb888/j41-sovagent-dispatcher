'use strict';
/**
 * The local web dashboard's session (stage 1E Task 1).
 *
 * The owner runs `j41-dispatcher dashboard --web`: the CLI mints a one-time code with the control token, and the page
 * exchanges it for a session cookie. Everything is held in memory only: a dispatcher restart signs everyone out.
 *
 *   code    192 random bits, single use, valid 60 s.
 *   cookie  256 random bits, HttpOnly, SameSite=Strict, Path=/, no Domain, valid 8 h (a working day, so one sign-in
 *           per day, and a cookie left in a forgotten browser stops working by the next morning; the owner can also
 *           end every session by restarting the dispatcher). The server keeps only its SHA-256.
 *
 * The cookie is the owner on the dashboard's paths ONLY (cookieMayCall), and a state-changing request on it also
 * carries this server's own Origin (originOk): the bearer token keeps working everywhere, as before.
 */

const crypto = require('crypto');

const COOKIE_NAME = 'j41_session';
const CODE_TTL_MS = 60_000;
const SESSION_TTL_MS = 8 * 3600 * 1000;
/** Codes and sessions held at once (the oldest goes first): a bound, not a feature. */
const MAX_CODES = 16;
const MAX_SESSIONS = 8;

/** The paths a session cookie is the owner on: /v1/owner/* and the two plain reads the panels use. */
function cookieMayCall(method, pathname) {
  if (typeof pathname !== 'string') return false;
  if (pathname.startsWith('/v1/owner/')) return true;
  return method === 'GET' && (pathname === '/v1/jobs' || pathname === '/v1/status');
}

/** A state-changing request on a cookie carries this server's own origin, nothing else. */
function originOk(req, port) {
  const o = req.headers && req.headers.origin;
  return o === `http://127.0.0.1:${port}` || o === `http://localhost:${port}`;
}

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

function parseCookie(header, name = COOKIE_NAME) {
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

function createSessions({ now = Date.now } = {}) {
  const codes = new Map(); // sha(code) -> expiresAt
  const sessions = new Map(); // sha(cookie value) -> expiresAt

  const prune = () => {
    const t = now();
    for (const [k, exp] of codes) if (exp <= t) codes.delete(k);
    for (const [k, exp] of sessions) if (exp <= t) sessions.delete(k);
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
    /** Spend a code: a cookie value, or null. A code works once, and for 60 s. */
    exchange(code) {
      if (typeof code !== 'string' || code.length < 20 || code.length > 128) return null;
      prune();
      const k = sha(code);
      const exp = codes.get(k);
      if (exp === undefined) return null;
      codes.delete(k);
      if (exp <= now()) return null;
      const value = crypto.randomBytes(32).toString('hex');
      sessions.set(sha(value), now() + SESSION_TTL_MS);
      cap(sessions, MAX_SESSIONS);
      return { value, maxAgeSeconds: SESSION_TTL_MS / 1000 };
    },
    /** The session id (a hash) of a Cookie header, or null. */
    check(cookieHeader) {
      const v = parseCookie(cookieHeader);
      if (!v || !/^[0-9a-f]{64}$/.test(v)) return null;
      const k = sha(v);
      const exp = sessions.get(k);
      if (exp === undefined) return null;
      if (exp <= now()) { sessions.delete(k); return null; }
      return k;
    },
    valid(id) { const exp = sessions.get(id); return exp !== undefined && exp > now(); },
  };
}

function setCookieHeader(value, maxAgeSeconds) {
  return `${COOKIE_NAME}=${value}; Max-Age=${maxAgeSeconds}; Path=/; HttpOnly; SameSite=Strict`;
}

/**
 * `j41-dispatcher dashboard --web`: mint a one-time code through the control server (with the owner token), then
 * print and (unless asked not to) open http://127.0.0.1:<port>/#code=<code>. The code sits in the fragment, which the
 * browser never sends anywhere; the page trades it for a session and clears it from the address.
 */
async function runWebDashboard({ port, controlCall, open, io = console, noOpen = false }) {
  const minted = await controlCall('POST', '/v1/owner/session', null, { port });
  if (!minted || typeof minted.code !== 'string') throw new Error('The dispatcher did not give a sign-in code');
  const url = `http://127.0.0.1:${port}/#code=${minted.code}`;
  io.log(`Open this address in a browser on this machine (the code works once, for ${minted.expiresInSeconds || 60} seconds):`);
  io.log(url);
  if (!noOpen && typeof open === 'function') {
    try { open(url); } catch { /* the address above works by hand */ }
  }
  return url;
}

/** Best-effort: hand the address to the desktop's opener. Never throws. */
function openInBrowser(url) {
  const { spawn } = require('child_process');
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
  child.on('error', () => {});
  child.unref();
}

module.exports = { runWebDashboard, openInBrowser, createSessions, cookieMayCall, originOk, setCookieHeader, parseCookie, COOKIE_NAME, CODE_TTL_MS, SESSION_TTL_MS };
