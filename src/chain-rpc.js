'use strict';
/**
 * Side task CS: a Verus daemon JSON-RPC 1.0 client, the transport under the key check's second source (owner decision
 * D5: a key is used only where this source and Junction41 agree).
 *
 * - Before first use, and again after any failed call and every RECHECK_MS, `getinfo` must say the node is on the
 *   dispatcher's chain: name, testnet flag and chain id (testnet VRSCTEST/true, mainnet VRSC/false). Anything else
 *   throws CHAIN_RPC_WRONG_CHAIN on every call and no other method is asked. (https://api.verus.services/testnet
 *   answers mainnet data: this is the check that catches it.)
 * - Bounded: a timeout over the request and its body (default 10 s), a body cap (default 1 MB), no redirects.
 * - https only, except a loopback node by address (127.0.0.1 or [::1]; not the name localhost): a local verusd with its
 *   rpc user and password. A verusd in a sibling container (http://verusd:18843) is not loopback: refused.
 * - Credentials go only in the Authorization header, and only to the node rpc_url names: set without an rpc_url they
 *   are refused, never sent to the default node. No message, error or description carries them, or a URL's userinfo,
 *   path or query.
 *
 * Every failure is a thrown Error with a `code` (CHAIN_RPC_*): the key checker refuses on any of them (fail closed).
 * Only getinfo, getblockcount, getidentity, getidentitycontent, getrawtransaction and gettxout are used; a shared public node answers wallet methods
 * "Method not found".
 */

const TESTNET_DEFAULT_RPC_URL = 'https://api.verustest.net';
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BYTES = 1024 * 1024;
const RECHECK_MS = 10 * 60_000;
/** verusd's "Identity not found". */
const RPC_IDENTITY_NOT_FOUND = -5;

/** What getinfo must say, per dispatcher network (chain ids as the live nodes answered, 2026-12-15). */
const CHAINS = Object.freeze({
  verustest: Object.freeze({ name: 'VRSCTEST', testnet: true, chainid: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq' }),
  verus: Object.freeze({ name: 'VRSC', testnet: false, chainid: 'i5w5MuNik5NtLcYmNzcvaoixooEebB6MGV' }),
});

/** Loopback by address only: the name localhost is resolved (and redefinable), so it is not trusted for plain http. */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]']);

function chainRpcError(code, message, extra = {}) {
  const e = new Error(message);
  e.code = code;
  Object.assign(e, extra);
  return e;
}

/**
 * The URL as it may be shown: scheme, host and port only. Userinfo is dropped; a path shows as "/…" and a query as "?…"
 * (hosted endpoints put API keys in either). "(not a URL)" when it does not parse.
 */
function redactUrl(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { return '(not a URL)'; }
  return `${u.protocol}//${u.host}${u.pathname && u.pathname !== '/' ? '/…' : ''}${u.search ? '?…' : ''}`;
}

/** The node of a chain source (access-contract-keycheck.js), as a sentence calls it. The one that is asked where nobody has set another is nobody's own. */
const nodeCalled = (chain) => { const { url } = chain.describe(); return url === redactUrl(TESTNET_DEFAULT_RPC_URL) ? `the node ${url}` : 'your Verus node'; };

/** What a person can do where the node of a chain source stays silent, for the end of a sentence. */
const LOOK_AT = { own: 'see how your own Verus node is: j41-dispatcher node status. If it is off, start it: j41-dispatcher node start', other: 'look at rpc_url under [chain] in config.toml' };
const OWN_NODE = LOOK_AT.own;
const lookAt = (chain) => (chain?.describe?.()?.isOwn ? LOOK_AT.own : LOOK_AT.other);

/** { ok: true, url } for an https URL, or http on a loopback host; else { ok: false, reason } (never echoing secrets). */
function checkRpcUrl(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  let u;
  try { u = new URL(text); } catch {
    return { ok: false, reason: '[chain] rpc_url is not a URL: give the node\'s address, such as https://api.verustest.net or http://127.0.0.1:18843' };
  }
  if (u.username || u.password) {
    return { ok: false, reason: `[chain] rpc_url ${redactUrl(text)} carries a user or password: put them in [chain] rpc_user and rpc_password (J41_CHAIN_RPC_USER, J41_CHAIN_RPC_PASSWORD), not in the URL` };
  }
  if (u.protocol === 'https:') return { ok: true, url: u };
  if (u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname)) return { ok: true, url: u };
  if (u.protocol === 'http:') {
    return { ok: false, reason: `[chain] rpc_url ${redactUrl(text)} is plain http to a host that is not loopback: use https, or http only to a node at 127.0.0.1 or [::1]` };
  }
  return { ok: false, reason: `[chain] rpc_url ${redactUrl(text)} is not http or https` };
}

/**
 * The [chain] settings as the dispatcher will use them. `mainnet` (the dispatcher's mainnet gate) forces the mainnet
 * chain: a mainnet deployment never gets the testnet default.
 * @returns {{state: 'configured', url, user, password, network, defaulted} | {state: 'not_configured'|'refused', reason, network}}
 */
function resolveChainRpc(cfg, { mainnet = false } = {}) {
  const chain = (cfg && cfg.chain) || {};
  const network = mainnet ? 'verus' : String((cfg && cfg.platform && cfg.platform.network) || '');
  if (!CHAINS[network]) {
    return { state: 'refused', network, reason: `platform.network "${nodeText(network).slice(0, 40)}" is neither verustest nor verus, so no chain source can be checked against it` };
  }
  // A value that is present but not a string (a TOML number, array or table) is a mistake, never "unset".
  for (const key of ['rpc_url', 'rpc_user', 'rpc_password']) {
    if (chain[key] !== undefined && chain[key] !== null && typeof chain[key] !== 'string') {
      return { state: 'refused', network, reason: `[chain] ${key} must be a string${key === 'rpc_url' ? ' (a URL)' : ''}` };
    }
  }
  const set = typeof chain.rpc_url === 'string' ? chain.rpc_url.trim() : '';
  const user = typeof chain.rpc_user === 'string' ? chain.rpc_user : '';
  const password = typeof chain.rpc_password === 'string' ? chain.rpc_password : '';
  // Credentials belong to one node: with no rpc_url they would go to the default (public) node. Refused, never sent.
  if (!set && (user || password)) {
    return { state: 'refused', network, reason: 'rpc_user/rpc_password are set but rpc_url is empty: name the node they belong to' };
  }
  if (!set && network === 'verus') {
    return { state: 'not_configured', network, reason: 'mainnet has no default chain source: set [chain] rpc_url (J41_CHAIN_RPC_URL) to a VRSC node\'s JSON-RPC (https, or http://127.0.0.1:<port> for a local verusd with [chain] rpc_user and rpc_password)' };
  }
  const url = set || TESTNET_DEFAULT_RPC_URL;
  const checked = checkRpcUrl(url);
  if (!checked.ok) return { state: 'refused', network, reason: checked.reason };
  if (user.includes(':')) return { state: 'refused', network, reason: '[chain] rpc_user may not contain ":" (HTTP basic auth cannot carry it)' };
  return { state: 'configured', url, user, password, network, defaulted: !set };
}

/** A transport failure named by its code only (ECONNREFUSED, ENOTFOUND, AbortError, …): never the raw message. */
function failureName(e) {
  const c = (e && e.cause && e.cause.code) || (e && e.code) || (e && e.name) || 'error';
  return /^[A-Za-z0-9_]{1,40}$/.test(String(c)) ? String(c) : 'error';
}

/** A node's error text, bounded and printable. */
function nodeText(s) {
  return String(s == null ? '' : s).replace(/[^\x20-\x7e]/g, ' ').slice(0, 200);
}

async function readCapped(res, maxBytes) {
  const tooLarge = () => chainRpcError('CHAIN_RPC_TOO_LARGE', `the chain source answered more than ${maxBytes} bytes`);
  const declared = Number(res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : NaN);
  if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge();
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let n = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.byteLength;
      if (n > maxBytes) {
        try { await reader.cancel(); } catch { /* already closed */ }
        throw tooLarge();
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  const text = typeof res.text === 'function' ? await res.text() : '';
  if (Buffer.byteLength(text) > maxBytes) throw tooLarge();
  return text;
}

/**
 * @param {object} o
 * @param {string} o.url - https, or http on loopback; no userinfo
 * @param {string} [o.user] [o.password] - sent as HTTP basic auth when either is set
 * @param {'verustest'|'verus'} o.network - the chain getinfo must name
 * @returns {{call(method, params): Promise<any>, describe(): object}}
 */
function createChainRpc({
  url, user = '', password = '', network, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBytes = DEFAULT_MAX_BYTES, now = () => Date.now(),
} = {}) {
  const expect = CHAINS[network];
  if (!expect) throw chainRpcError('CHAIN_RPC_CONFIG', 'the chain source needs network verustest or verus');
  const checked = checkRpcUrl(url);
  if (!checked.ok) throw chainRpcError('CHAIN_RPC_CONFIG', checked.reason);
  if (String(user).includes(':')) throw chainRpcError('CHAIN_RPC_CONFIG', '[chain] rpc_user may not contain ":" (HTTP basic auth cannot carry it)');
  if (typeof fetchImpl !== 'function') throw chainRpcError('CHAIN_RPC_CONFIG', 'fetch is not available');
  const target = checked.url.href;
  const label = redactUrl(target);
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (user || password) headers.Authorization = `Basic ${Buffer.from(`${user}:${password}`, 'utf8').toString('base64')}`;
  const auth = user || password ? 'basic' : 'none';

  let seq = 0;
  let verifiedAt = null;
  let inflight = null;
  let seen = null;
  let lastError = null;

  async function exchange(method, params, id, signal) {
    let res;
    try {
      res = await fetchImpl(target, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '1.0', id, method, params }), redirect: 'error', signal });
    } catch (e) {
      if (signal.aborted) throw chainRpcError('CHAIN_RPC_UNREACHABLE', `the chain source at ${label} did not answer within ${timeoutMs} ms`);
      throw chainRpcError('CHAIN_RPC_UNREACHABLE', `the chain source at ${label} could not be reached (${failureName(e)})`);
    }
    const status = Number(res && res.status);
    if (status === 401 || status === 403) {
      throw chainRpcError('CHAIN_RPC_HTTP', `the chain source at ${label} refused the request (HTTP ${status}): check [chain] rpc_user and rpc_password`, { status });
    }
    if (status >= 300 && status < 400) throw chainRpcError('CHAIN_RPC_HTTP', `the chain source at ${label} redirected (HTTP ${status}); redirects are not followed`, { status });
    const text = await readCapped(res, maxBytes);
    let body;
    try { body = JSON.parse(text); } catch { body = undefined; }
    // verusd answers an RPC error as HTTP 500 (404 for an unknown method) with the error in a JSON-RPC body.
    const rpcBody = body !== null && typeof body === 'object' && !Array.isArray(body);
    const rpcError = rpcBody && body.error !== undefined && body.error !== null;
    if (status !== 200 && !((status === 500 || status === 404) && rpcError)) {
      throw chainRpcError('CHAIN_RPC_HTTP', `the chain source at ${label} answered HTTP ${Number.isFinite(status) ? status : '?'}`, { status });
    }
    if (!rpcBody) throw chainRpcError('CHAIN_RPC_BAD_RESPONSE', `the chain source at ${label} did not answer JSON-RPC (${method})`);
    if (body.id !== undefined && body.id !== null && body.id !== id) {
      throw chainRpcError('CHAIN_RPC_BAD_RESPONSE', `the chain source at ${label} answered another request (${method})`);
    }
    if (rpcError) {
      if (typeof body.error !== 'object' || !Number.isInteger(body.error.code)) {
        throw chainRpcError('CHAIN_RPC_BAD_RESPONSE', `the chain source at ${label} gave a malformed error (${method})`);
      }
      throw chainRpcError('CHAIN_RPC_ERROR', `the chain source at ${label} refused ${method}: ${body.error.code} ${nodeText(body.error.message)}`, { rpcCode: body.error.code });
    }
    if (!Object.prototype.hasOwnProperty.call(body, 'result')) {
      throw chainRpcError('CHAIN_RPC_BAD_RESPONSE', `the chain source at ${label} gave no result (${method})`);
    }
    return body.result;
  }

  /** One request, bounded in time end to end (the body too), whatever the fetch does with its signal. */
  async function rawCall(method, params) {
    const id = ++seq;
    const ctrl = new AbortController();
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        ctrl.abort();
        reject(chainRpcError('CHAIN_RPC_UNREACHABLE', `the chain source at ${label} did not answer within ${timeoutMs} ms`));
      }, timeoutMs);
    });
    const work = exchange(method, params, id, ctrl.signal);
    work.catch(() => { /* settled after the timeout: already answered */ });
    try {
      return await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function verifyChain() {
    const info = await rawCall('getinfo', []);
    // What the node said is printed later: its testnet flag is kept as is only when boolean, else sanitized and bounded.
    seen = info && typeof info === 'object'
      ? {
        name: nodeText(info.name).slice(0, 40),
        testnet: typeof info.testnet === 'boolean' ? info.testnet : nodeText(JSON.stringify(info.testnet)).slice(0, 20),
        chainid: nodeText(info.chainid).slice(0, 64),
      }
      : null;
    if (!info || typeof info !== 'object' || info.name !== expect.name || info.testnet !== expect.testnet || info.chainid !== expect.chainid) {
      const said = seen ? `${seen.name || '(no name)'} (testnet: ${String(seen.testnet)}, chain id ${seen.chainid || '(none)'})` : 'no chain';
      throw chainRpcError('CHAIN_RPC_WRONG_CHAIN',
        `the chain source at ${label} is on ${said}, not ${expect.name} (testnet: ${expect.testnet}, chain id ${expect.chainid}): its answers are not used`);
    }
    verifiedAt = now();
  }

  async function ensureChain() {
    if (verifiedAt !== null && now() - verifiedAt < RECHECK_MS) return;
    verifiedAt = null;
    if (!inflight) inflight = verifyChain().finally(() => { inflight = null; });
    await inflight;
  }

  async function call(method, params) {
    try {
      await ensureChain();
      const result = await rawCall(method, params);
      lastError = null;
      return result;
    } catch (e) {
      // "Identity not found" is an answer; anything else puts the chain check first in line again.
      if (!(e && e.code === 'CHAIN_RPC_ERROR' && e.rpcCode === RPC_IDENTITY_NOT_FOUND)) {
        verifiedAt = null;
        lastError = { code: (e && e.code) || 'CHAIN_RPC_UNREACHABLE', message: e && e.code ? e.message : `the chain source at ${label} failed (${failureName(e)})` };
      }
      if (e && typeof e.code === 'string' && e.code.startsWith('CHAIN_RPC_')) throw e;
      throw chainRpcError('CHAIN_RPC_UNREACHABLE', `the chain source at ${label} failed (${failureName(e)})`);
    }
  }

  function describe() {
    return {
      kind: 'verusd-rpc', state: 'configured', url: label, network, expect: expect.name, auth,
      seen: seen ? { ...seen } : null, verified: verifiedAt !== null, lastError: lastError ? { ...lastError } : null,
    };
  }

  return { call, describe };
}

module.exports = {
  TESTNET_DEFAULT_RPC_URL, DEFAULT_TIMEOUT_MS, DEFAULT_MAX_BYTES, RECHECK_MS, RPC_IDENTITY_NOT_FOUND, CHAINS,
  OWN_NODE, chainRpcError, lookAt, nodeCalled, redactUrl, checkRpcUrl, resolveChainRpc, createChainRpc,
};
