'use strict';
/**
 * Stage 1D Task 2: the harness registry (spec §5.2, R5, R15).
 *
 * A harness is a program the owner registered to buy through this dispatcher. Its record lives in
 * ~/.j41/dispatcher/harnesses.json (0600): {id, name, tokenHash, callbackUrl, callbackPin, callbackSecretEnc, aliases,
 * createdAt, revokedAt}. The token is shown once and only its sha256 is kept; the callback secret is encrypted under
 * the keystore's master key when the keystore is unlocked (as the contract store keeps its keys).
 *
 * Writers: the owner (CLI, or the owner routes in the running dispatcher). A rotation or revocation made by another
 * process takes effect at once: byToken re-reads the file whenever it changed (inode, mtime, size).
 * lastUsedAt is kept apart, in harness-usage.json, written only by the dispatcher and at most once a minute per
 * harness, so the dispatcher's own writes never race the owner's edits of harnesses.json.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const dns = require('dns');

const DEFAULT_DIR = () => path.join(os.homedir(), '.j41', 'dispatcher');
const TOKEN_PREFIX = 'j41h_';
const TOKEN_RE = /^j41h_[0-9a-f]{64}$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
const ALIAS_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const AGENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const USAGE_EVERY_MS = 60_000;
const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

const BOUNDARY = 'A harness that can read ~/.j41 (your files) is the owner: run it as another user or in a sandbox '
  + 'without ~/.j41. How it buys: https://docs.junction41.io/dispatcher/local-door';

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

function isLinkLocal(ip) {
  const v = net.isIP(ip);
  if (v === 4) return ip.startsWith('169.254.');
  if (v === 6) {
    const lo = ip.toLowerCase();
    return lo.startsWith('fe8') || lo.startsWith('fe9') || lo.startsWith('fea') || lo.startsWith('feb')
      || /^::ffff:169\.254\./.test(lo);
  }
  return false;
}

/**
 * R5: a callback on loopback is always allowed (http or https, pinned to 127.0.0.1). Anything else needs https, no
 * credentials in the URL, and is resolved now and pinned to that one address. A private address is allowed only when
 * the owner typed the URL; a link-local one (cloud metadata) never.
 */
async function validateCallbackUrl(raw, { typedByOwner = false, lookup = dns.promises.lookup } = {}) {
  let u;
  try { u = new URL(String(raw)); } catch { throw new Error('The callback is not a URL'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('A callback is https (or http on loopback)');
  if (u.username || u.password) throw new Error('A callback URL carries no credentials');
  const host = u.hostname;
  if (LOOPBACK_NAMES.has(host)) {
    return { url: u.toString(), host, address: host === '[::1]' || host === '::1' ? '::1' : '127.0.0.1', family: host.includes(':') ? 6 : 4, loopback: true };
  }
  if (u.protocol !== 'https:') throw new Error('A callback off this machine needs https');
  let a;
  try { a = await lookup(host, { verbatim: true }); } catch (e) { throw new Error(`The callback host did not resolve: ${e.message}`); }
  if (!a || !net.isIP(a.address)) throw new Error('The callback host did not resolve');
  if (isLinkLocal(a.address)) throw new Error(`The callback resolves to a link-local (private) address ${a.address}`);
  const { isPrivateIp } = require('./proxy-handler.js');
  if (isPrivateIp(a.address) && !typedByOwner) throw new Error(`The callback resolves to a private address ${a.address}`);
  return { url: u.toString(), host, address: a.address, family: a.family === 6 ? 6 : 4, loopback: false };
}

function createHarnessRegistry({ dir = DEFAULT_DIR(), keystore = require('./keystore'), now = Date.now, lookup = dns.promises.lookup } = {}) {
  const FILE = path.join(dir, 'harnesses.json');
  const USAGE = path.join(dir, 'harness-usage.json');
  let cache = null; // { key, list, byHash }
  let usage = null; // { key, map }

  const statKey = (p) => {
    try { const s = fs.statSync(p); return `${s.ino}:${s.mtimeMs}:${s.size}`; } catch { return 'none'; }
  };
  function writeAtomic(p, value) {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${p}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    // A new file, created 0600: the secret-bearing file is never readable by others, not even briefly.
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, p);
  }
  function load() {
    const key = statKey(FILE);
    if (cache && cache.key === key) return cache;
    let list = [];
    try {
      const doc = JSON.parse(fs.readFileSync(FILE, 'utf8'));
      list = Array.isArray(doc.harnesses) ? doc.harnesses : [];
    } catch (e) {
      if (e.code !== 'ENOENT') throw new Error(`harnesses.json is unreadable: ${e.message}`);
    }
    const byHash = new Map(list.filter((h) => !h.revokedAt).map((h) => [h.tokenHash, h]));
    cache = { key, list, byHash };
    return cache;
  }
  function save(list) {
    writeAtomic(FILE, { v: 1, harnesses: list });
    cache = null;
  }
  function loadUsage() {
    const key = statKey(USAGE);
    if (usage && usage.key === key) return usage;
    let map = {};
    try { map = JSON.parse(fs.readFileSync(USAGE, 'utf8')) || {}; } catch { map = {}; }
    usage = { key, map };
    return usage;
  }

  const sealSecret = (hex) => {
    const buf = Buffer.from(hex, 'hex');
    return keystore.isUnlocked() ? { encrypted: keystore.encryptSecret(keystore.getMasterKey(), buf) } : { hex };
  };
  const newToken = () => `${TOKEN_PREFIX}${crypto.randomBytes(32).toString('hex')}`;

  function view(h) {
    const u = loadUsage().map[h.id];
    return {
      id: h.id, name: h.name, buyerAgent: h.buyerAgent || null, callbackUrl: h.callbackUrl || null, aliases: [...(h.aliases || [])],
      createdAt: h.createdAt, lastUsedAt: (u && u.lastUsedAt) || null, revokedAt: h.revokedAt || null,
    };
  }
  function must(id) {
    const h = load().list.find((x) => x.id === id);
    if (!h) throw Object.assign(new Error(`No harness ${id}`), { status: 404, code: 'harness_not_found' });
    return h;
  }

  /** `buyerAgent`: the fleet agent this harness buys as (its wallet pays, its key signs); null: the only agent, if one. */
  async function addHarness({ name, callbackUrl = null, aliases = [], typedByOwner = true, buyerAgent = null } = {}) {
    if (typeof name !== 'string' || !NAME_RE.test(name)) throw new Error('A harness name is 1–64 letters, digits, space, dot, dash or underscore');
    if (!Array.isArray(aliases) || aliases.some((a) => typeof a !== 'string' || !ALIAS_RE.test(a))) {
      throw new Error('An alias is 1–64 lowercase letters, digits, dot, dash or underscore');
    }
    if (buyerAgent !== null && (typeof buyerAgent !== 'string' || !AGENT_RE.test(buyerAgent))) throw new Error('A buying agent is an agent id');
    if (load().list.some((h) => !h.revokedAt && h.name === name)) throw new Error(`A harness named ${name} already exists`);
    let pin = null;
    if (callbackUrl) pin = await validateCallbackUrl(callbackUrl, { typedByOwner, lookup });
    const token = newToken();
    const callbackSecret = crypto.randomBytes(32).toString('hex');
    const rec = {
      id: `h_${crypto.randomBytes(8).toString('hex')}`, name, buyerAgent, tokenHash: sha256(token),
      callbackUrl: pin ? pin.url : null, callbackPin: pin ? { address: pin.address, family: pin.family } : null,
      callbackSecretEnc: sealSecret(callbackSecret), aliases: [...new Set(aliases)], createdAt: new Date(now()).toISOString(), revokedAt: null,
    };
    // Read again just before writing: another process may have written since.
    cache = null;
    save([...load().list, rec]);
    return { harness: view(rec), token, callbackSecret };
  }

  async function rotateToken(id) {
    const h = must(id);
    if (h.revokedAt) throw new Error(`Harness ${id} is revoked`);
    const token = newToken();
    save(load().list.map((x) => (x.id === id ? { ...x, tokenHash: sha256(token) } : x)));
    return { token };
  }

  function revoke(id) {
    const h = must(id);
    const revokedAt = h.revokedAt || new Date(now()).toISOString();
    save(load().list.map((x) => (x.id === id ? { ...x, revokedAt } : x)));
    return { revokedAt };
  }

  /** The harness a token belongs to, or null (revoked, rotated away, or unknown). Marks it used, once a minute. */
  function byToken(token) {
    if (typeof token !== 'string') return null;
    const h = load().byHash.get(sha256(token));
    if (!h) return null;
    const t = now();
    const u = loadUsage();
    const last = u.map[h.id] && Date.parse(u.map[h.id].lastUsedAt);
    if (!last || t - last >= USAGE_EVERY_MS) {
      try {
        writeAtomic(USAGE, { ...u.map, [h.id]: { lastUsedAt: new Date(t).toISOString() } });
        usage = null;
      } catch { /* a lost usage stamp never blocks a call */ }
    }
    return { id: h.id, name: h.name, buyerAgent: h.buyerAgent || null, aliases: [...(h.aliases || [])] };
  }

  function callbackSecret(id) {
    const env = must(id).callbackSecretEnc;
    if (!env) return null;
    if (env.hex) return env.hex;
    if (!keystore.isUnlocked()) throw new Error('The callback secret is encrypted and the keystore is locked');
    return Buffer.from(keystore.decryptSecret(keystore.getMasterKey(), env.encrypted)).toString('hex');
  }

  return {
    addHarness, rotateToken, revoke, byToken, callbackSecret,
    list: () => load().list.map(view),
    get: (id) => { const h = must(id); return { ...view(h), callbackPin: h.callbackPin || null }; },
    FILE,
  };
}

/** `j41-dispatcher harness add|list|rotate|revoke`: the CLI twin of the owner routes (1E checks parity). */
async function runHarnessCommand(action, args = [], options = {}, io = console, regOpts = {}) {
  const reg = createHarnessRegistry(regOpts);
  switch ((action || 'list').toLowerCase()) {
    case 'add': {
      const aliases = options.alias ? String(options.alias).split(',').map((s) => s.trim()).filter(Boolean) : [];
      const r = await reg.addHarness({ name: args[0], callbackUrl: options.callback || null, aliases, typedByOwner: true, buyerAgent: options.as || null });
      io.log(`Harness ${r.harness.name} added (${r.harness.id}), buying as ${r.harness.buyerAgent || 'the only agent of this dispatcher (name one with --as when there are several)'}.`);
      io.log(`Token (shown once; store it in the harness's own secret store): ${r.token}`);
      if (r.harness.callbackUrl) io.log(`Callback secret (shown once; the harness checks X-J41-Signature with it): ${r.callbackSecret}`);
      io.log(BOUNDARY);
      return r;
    }
    case 'list': {
      const rows = reg.list();
      if (!rows.length) io.log('No harnesses. Add one: j41-dispatcher harness add <name> [--callback <url>] [--alias <name>]');
      for (const h of rows) {
        io.log(`${h.id}  ${h.name}${h.revokedAt ? '  (revoked)' : ''}  aliases: ${h.aliases.join(',') || '-'}  last used: ${h.lastUsedAt || 'never'}${h.callbackUrl ? `  callback: ${h.callbackUrl}` : ''}`);
      }
      return rows;
    }
    case 'rotate': {
      const r = await reg.rotateToken(args[0]);
      io.log(`New token for ${args[0]} (shown once; the old one no longer works): ${r.token}`);
      return r;
    }
    case 'revoke': {
      const r = reg.revoke(args[0]);
      io.log(`Harness ${args[0]} revoked at ${r.revokedAt}; its token no longer works. Its live contracts run to their end with no renewal or top-up; end one early with the owner routes.`);
      return r;
    }
    default:
      throw new Error(`Unknown harness action ${action}: add | list | rotate | revoke`);
  }
}

module.exports = { createHarnessRegistry, validateCallbackUrl, runHarnessCommand, BOUNDARY, TOKEN_RE };
