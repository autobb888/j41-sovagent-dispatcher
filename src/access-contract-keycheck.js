'use strict';
/**
 * Stage 1C Task 5: key checks (owner decision D5), the per-seller epoch floor and sticky v2.
 *
 * - checkIdentity: an identity's state (primary addresses, minimumsignatures, revocation and recovery, the height of
 *   the entry in force) must agree between the chain source ("chainvue") and Junction41 at one height. Junction41's
 *   state is the last entry of GET /v1/identity/:id/history?heightStart=0&heightEnd=H at or below H (preflight step 2).
 *   Side task CS: the chain source is a Verus node over JSON-RPC (rpcChainSource, [chain] rpc_url; the testnet default
 *   is https://api.verustest.net, mainnet has none). Unset, every check answers chainvue_unreachable (fail closed); a
 *   node on another chain answers wrong_chain.
 * - verifyIdentitySig: a `signdata` or `signmessage` signature, held against that state by the SDK's one answer (identitySigned).
 * - checkSellerIntake: the seller's served intake binding (both signatures, sha256(ek), exp, the freshness statement)
 *   and the epoch floor, which never goes down and lives on disk. A pass is cached until the earlier of the binding's
 *   exp and one hour, and records the seller as v2 (sticky): the legacy grant path then refuses it (use_contract).
 *
 * Reasons: chain_mismatch, chainvue_unreachable, wrong_chain, height_mismatch, revoked, bad_signature, stale, expired, clock (signed later than it is here),
 * epoch_rollback, and no_binding when Junction41 serves none for the seller. `caps` is what the binding says that the seller
 * takes, also of one that is refused, and `keysSince` the height since which the seller has the keys that it was checked with.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { computeKeyId, SUITE } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/index.js');
const { identitySigned } = require('@junction41/sovagent-sdk/dist/signing/identity-signed.js');
const { keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { sinceNow } = require('@junction41/sovagent-sdk/dist/offers/index.js');
const { createChainRpc, lookAt, resolveChainRpc, chainRpcError, RPC_IDENTITY_NOT_FOUND } = require('./chain-rpc');
const { contentOf } = require('./offers');
const { payeesOf } = require('./hosting/runner');

const DAY = 86400;
/** verusd's "No information available about transaction" (the same number as its "Identity not found"). */
const RPC_NOT_FOUND = -5;
const CACHE_SECONDS = 3600;
const FRESH_MAX_AGE_SECONDS = 7 * DAY;
const CLOCK_SKEW_SECONDS = 300;
const EK_BYTES = 1184;
const STATE_FILE = 'contract-keychecks.json';

const BINDING_RE = /^J41-KEY-V2\|intake\|j41-seal-v2\|(i[1-9A-HJ-NP-Za-km-z]{20,60})\|-\|([0-9]{1,10})\|([0-9a-f]{86})\|([0-9a-f]{64})\|([a-z0-9-]+(?:,[a-z0-9-]+)*)\|([0-9]{1,12})\|([0-9]{1,12})$/;
const FRESH_RE = /^J41-FRESH\|(i[1-9A-HJ-NP-Za-km-z]{20,60})\|([0-9a-f]{64})\|([0-9]{1,10})\|([0-9]{1,12})$/;

/** The identity flag a revoked identity carries (verus-wiki command-reference/identity.md). */
const IDENTITY_REVOKED = 0x8000;
/** Review 4: Junction41's and chainvue's chain tips may differ by this many blocks; the lower is used. */
const TIP_SLACK = 3;

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function normalState(identity, entryHeight, atHeight) {
  return {
    atHeight,
    height: entryHeight,
    primaryaddresses: Array.isArray(identity.primaryaddresses) ? identity.primaryaddresses : [],
    minimumsignatures: identity.minimumsignatures,
    revocationauthority: identity.revocationauthority,
    recoveryauthority: identity.recoveryauthority,
    revoked: (Number(identity.flags) & IDENTITY_REVOKED) !== 0,
  };
}

/** Junction41 as a source: the chain height, and the identity in force at a height (preflight step 2's route). */
function j41Source(client) {
  return {
    async getHeight() {
      const ci = await client.getChainInfo();
      const h = ci && ci.blockHeight;
      if (!Number.isInteger(h) || h <= 0) throw new Error('Junction41 gave no chain height');
      return h;
    },
    async getIdentityAt(iaddr, height) {
      const res = await client.getIdentityHistory({ identity: iaddr, heightStart: 0, heightEnd: height });
      const history = (res && res.data && Array.isArray(res.data.history)) ? res.data.history : [];
      let found = null;
      for (const e of history) {
        if (e && Number.isInteger(e.height) && e.height <= height && e.identity && (!found || e.height >= found.height)) found = e;
      }
      return found ? normalState(found.identity, found.height, height) : null;
    },
  };
}

/**
 * chainvue as a source. Its address is an open owner question (preflight step 1); until one is configured every call
 * throws, and checks answer chainvue_unreachable. `getIdentityAt(iaddr, height)` may be passed in directly, and
 * `getIdentityNow(iaddr)`, which a contract's payment needs: without it checkOwnPay says that it can't be told.
 */
function chainvueSource({ getIdentityAt, getHeight, getIdentityNow, getTime } = {}) {
  const unconfigured = () => {
    const e = new Error('chainvue is not configured');
    e.code = 'CHAINVUE_UNCONFIGURED';
    return e;
  };
  return {
    async getHeight() {
      if (typeof getHeight !== 'function') throw unconfigured();
      return getHeight();
    },
    async getIdentityAt(iaddr, height) {
      if (typeof getIdentityAt !== 'function') throw unconfigured();
      return getIdentityAt(iaddr, height);
    },
    ...(typeof getIdentityNow === 'function' && { getIdentityNow }),
    ...(typeof getTime === 'function' && { getTime }),
  };
}

const I_ADDRESS_RE = /^i[1-9A-HJ-NP-Za-km-z]{20,60}$/;

/**
 * Side task CS: a Verus node over JSON-RPC as the chain source, giving the same state shape as j41Source. Its chain is
 * checked (getinfo) before any answer is used (chain-rpc.js). "Identity not found" is null, as j41Source gives null for
 * no entry at or below the height: checkIdentity refuses a null on either side (chain_mismatch). Every other failure
 * throws a coded error, which checkIdentity refuses.
 * @param {{url: string, user?: string, password?: string, network: string, fetchImpl?: Function, timeoutMs?: number, rpc?: object}} opts `rpc`: what asks
 *   the node, if it isn't one at a URL (node/chain-source.js)
 */
function rpcChainSource(opts) {
  const rpc = opts.rpc ?? createChainRpc(opts);
  const bad = (what) => chainRpcError('CHAIN_RPC_BAD_RESPONSE', `the chain source gave ${what}`);
  /** {iAddress, name, state, identity} of an identity at a height, or as it is now; null if the node knows none. */
  async function readIdentity(iaddr, height = null) {
    let r;
    try {
      r = await rpc.call('getidentity', height === null ? [iaddr] : [iaddr, height]);
    } catch (e) {
      if (e && e.code === 'CHAIN_RPC_ERROR' && e.rpcCode === RPC_IDENTITY_NOT_FOUND) return null;
      throw e;
    }
    const id = r && r.identity;
    if (!id || typeof id !== 'object' || Array.isArray(id) || !Number.isInteger(r.blockheight)) throw bad('a malformed identity');
    // The entry in force at `height` is at or below it; a node that ignored the height gives today's entry.
    if ((height !== null && r.blockheight > height) || r.blockheight <= 0) throw bad('an entry above the height asked');
    if (I_ADDRESS_RE.test(String(iaddr)) && id.identityaddress !== iaddr) throw bad('another identity');
    const state = normalState(id, r.blockheight, height);
    if (r.status === 'revoked') state.revoked = true;
    // The whole name, with those above it. `name` alone is only its first part.
    const name = [r.fullyqualifiedname, r.friendlyname].find((n) => typeof n === 'string' && n.endsWith('@')) || null;
    return { iAddress: id.identityaddress, name, state, identity: id };
  }
  return {
    describe: () => rpc.describe(),
    async getHeight() {
      const h = await rpc.call('getblockcount', []);
      if (!Number.isInteger(h) || h <= 0) throw bad('no chain height');
      return h;
    },
    /** When the newest block was made, in seconds; null where the node doesn't say. */
    async getTime() {
      const { tiptime } = await rpc.call('getinfo', []);
      return Number.isInteger(tiptime) && tiptime > 0 ? tiptime : null;
    },
    async getIdentityAt(iaddr, height) {
      if (!Number.isInteger(height) || height <= 0) throw bad('no height to read at');
      const found = await readIdentity(iaddr, height);
      return found && found.state;
    },
    /** As it is now, for one question: {iAddress, name, state, identity}, or null. `who` may be a name. `identity` is the whole one, with its contentmultimap. */
    getIdentityNow: (who) => readIdentity(who),
    /**
     * The offers of a seller that count now, as `content` of GET /v1/me/identity/raw has them; null for one who hasn't moved to offers. They stand
     * in more than one update, and an identity shows only its last one: so the node is asked for every value under the key, oldest first.
     */
    async getContentNow(iaddr) {
      const written = async (name, from) => {
        const key = keyAddress(name, opts.network);
        const r = await rpc.call('getidentitycontent', [iaddr, from, 0, false, 0, key]);
        if (r?.identity?.identityaddress !== iaddr || !Number.isInteger(r.blockheight)) throw bad('the content of another identity');
        const values = r.identity.contentmultimap?.[key] ?? [];
        return { block: r.blockheight, parent: r.identity.parent, values: Array.isArray(values) ? values : [values] };
      };
      const { block, parent, values } = await written('listing.since', 0);
      const since = sinceNow(values);
      return since === undefined ? null : contentOf({ since, block, parent, network: opts.network }, since !== null && since <= block ? (await written('listing.offer', since)).values : []);
    },
    /** Is this output unspent, by what the blocks have? A transaction that waits for one doesn't count. The node says the same of a spent one and of one that it doesn't know. */
    isUnspent: async (txid, n) => await rpc.call('gettxout', [txid, n, false]) !== null,
    /** A transaction as the node holds it (contract-tx-check.js); null when it has none by that id. */
    async getTransaction(txid) {
      let tx;
      try {
        tx = await rpc.call('getrawtransaction', [txid, 1]);
      } catch (e) {
        if (e && e.code === 'CHAIN_RPC_ERROR' && e.rpcCode === RPC_NOT_FOUND) return null;
        throw e;
      }
      if (!tx || typeof tx !== 'object' || Array.isArray(tx)) throw bad('a malformed transaction');
      return tx;
    },
  };
}

/**
 * The chain source the [chain] settings name (resolveChainRpc). Not configured (mainnet with no rpc_url): an object
 * with no getIdentityAt, so callers see "not configured" exactly as before. Refused (an http URL off loopback, a URL
 * carrying credentials, an unknown network): every call throws CHAIN_RPC_CONFIG, and there is no getIdentityNow. Each says
 * why through describe().
 * Where our own node signs, it is the one, unless the person has named another. The public default isn't their choice. How our own node is judged itself
 * (node/parts.js) never comes through here.
 * `log` gets one line, never a credential.
 */
function chainSourceFromConfig(cfg, { mainnet = false, fetchImpl, timeoutMs, log = () => {}, ownNode = () => require('./node/parts').here().node } = {}) {
  const r = resolveChainRpc(cfg, { mainnet });
  if (cfg?.signing?.mode === 'full' && (r.defaulted || r.state === 'not_configured')) {
    log('key checks: your own Verus node says what is on the chain');
    return rpcChainSource({ network: r.network, rpc: require('./node/chain-source').ownNodeRpc({ node: ownNode, network: r.network }) });
  }
  if (r.state === 'configured') {
    const src = rpcChainSource({ url: r.url, user: r.user, password: r.password, network: r.network, fetchImpl, timeoutMs });
    const d = src.describe();
    log(`key checks: chain source ${d.url}${r.defaulted ? ' (the testnet default)' : ''}, expects ${d.expect}, auth ${d.auth}`);
    return src;
  }
  const described = { kind: 'verusd-rpc', state: r.state, url: null, network: r.network, reason: r.reason };
  log(`key checks: ${r.state === 'refused' ? 'chain source refused' : 'no chain source'}: ${r.reason}; every key check is refused`);
  if (r.state === 'not_configured') return { describe: () => ({ ...described }) };
  const refused = async () => { throw chainRpcError('CHAIN_RPC_CONFIG', r.reason); };
  return { describe: () => ({ ...described }), getHeight: refused, getIdentityAt: refused, getTransaction: refused };
}

/** A failure of the chain source, as checkIdentity names it: another chain, or not reachable/usable. */
function sourceFailure(e) {
  return e && e.code === 'CHAIN_RPC_WRONG_CHAIN' ? 'wrong_chain' : 'chainvue_unreachable';
}

function sameState(a, b) {
  if (!a || !b) return false;
  const keys = (s) => [...s.primaryaddresses].map(String).sort().join(',');
  return a.atHeight === b.atHeight && a.height === b.height && keys(a) === keys(b)
    && a.minimumsignatures === b.minimumsignatures
    && a.revocationauthority === b.revocationauthority && a.recoveryauthority === b.recoveryauthority
    && typeof a.revoked === 'boolean' && a.revoked === b.revoked;
}

/** The form of a signature, as it is named here and as the SDK names it. */
const FORMS = new Map([['signdata', 'data'], ['signmessage', 'message']]);

/**
 * Has this identity signed the text, by the keys of this state? The answer is the SDK's, the same as in every other program. Whoever asks has
 * read the state just before, so its keys are those of now.
 */
function verifyIdentitySig(state, text, sig, form, { signerIAddress, network }) {
  if (!FORMS.has(form) || typeof sig !== 'string') return false;
  const now = Math.floor(Date.now() / 1000);
  const keys = {
    iaddress: signerIAddress, primaryAddresses: state.primaryaddresses, minimumSignatures: state.minimumsignatures, isRevoked: state.revoked, readAt: now,
  };
  return identitySigned({ identity: { iaddress: signerIAddress, keys }, text, signatures: sig, form: FORMS.get(form), at: { now }, network }).ok;
}

/** Per-seller epoch floors and the sellers seen with a v2 binding, in `<dir>/contract-keychecks.json` (0600). */
function createKeyCheckState(dir) {
  const file = path.join(dir, STATE_FILE);
  const read = () => {
    if (!fs.existsSync(file)) return { v: 1, floors: {}, v2: {} };
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!doc || doc.v !== 1 || typeof doc.floors !== 'object' || typeof doc.v2 !== 'object') {
      const e = new Error(`${STATE_FILE} is not usable`);
      e.code = 'KEYCHECK_STATE';
      throw e;
    }
    return doc;
  };
  const write = (doc) => {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(doc), { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  };
  return {
    floor(seller) {
      const f = read().floors[seller];
      return Number.isInteger(f) ? f : 0;
    },
    raiseFloor(seller, epoch) {
      const doc = read();
      if (!(Number.isInteger(doc.floors[seller]) && doc.floors[seller] >= epoch)) {
        doc.floors[seller] = epoch;
        write(doc);
      }
    },
    isV2(seller) {
      return Object.prototype.hasOwnProperty.call(read().v2, seller);
    },
    markV2(seller, now) {
      const doc = read();
      if (!Object.prototype.hasOwnProperty.call(doc.v2, seller)) {
        doc.v2[seller] = now;
        write(doc);
      }
    },
  };
}

function refuse(reason) {
  return { ok: false, reason };
}

/**
 * @param {{j41, chainvue, client, state, network, now?: () => number}} deps  now is unix seconds.
 */
function createKeyChecker({ j41, chainvue, client, state, network, now = () => Math.floor(Date.now() / 1000) }) {
  const cache = new Map();

  /** The identity as it is now, or as it was `at` a height, as both sources have it. */
  async function checkIdentity(iaddr, { at = Infinity } = {}) {
    // Review 4: the height is not Junction41's alone, so it cannot name an old height where both agree on old keys.
    const ourTip = await j41.getHeight();
    let cvTip;
    try {
      cvTip = await chainvue.getHeight();
    } catch (e) {
      return refuse(sourceFailure(e));
    }
    if (!Number.isInteger(cvTip) || Math.abs(cvTip - ourTip) > TIP_SLACK) return refuse('height_mismatch');
    const h = Math.min(ourTip, cvTip, at);
    let cv;
    try {
      cv = await chainvue.getIdentityAt(iaddr, h);
    } catch (e) {
      return refuse(sourceFailure(e));
    }
    const ours = await j41.getIdentityAt(iaddr, h);
    if (!sameState(cv, ours)) return refuse('chain_mismatch');
    if (ours.revoked) return { ...refuse('revoked'), state: ours };
    return { ok: true, state: ours };
  }

  async function fetchAndCheck(seller, minEpoch) {
    let b;
    try {
      b = await client.getKeyBinding(seller);
    } catch (e) {
      if (e && e.statusCode === 404) return refuse('no_binding');
      throw e;
    }
    const m = BINDING_RE.exec(b && typeof b.binding === 'string' ? b.binding : '');
    if (!m || m[1] !== seller || !m[5].split(',').includes('seal-v2')) return refuse('bad_signature');
    return { ...await checkBinding(seller, minEpoch, b, m), caps: m[5].split(',') };
  }

  async function checkBinding(seller, minEpoch, b, [, , epochS, addrHex, ekHash, , expS]) {
    const epoch = Number(epochS);
    const exp = Number(expS);
    const f = FRESH_RE.exec(typeof b.fresh === 'string' ? b.fresh : '');
    if (!f || f[1] !== seller || f[2] !== sha256Hex(Buffer.from(b.binding, 'utf8')) || Number(f[3]) !== epoch) return refuse('bad_signature');
    let ek;
    try {
      ek = Buffer.from(String(b.ek), 'base64url');
    } catch {
      return refuse('bad_signature');
    }
    if (ek.length !== EK_BYTES || sha256Hex(ek) !== ekHash) return refuse('bad_signature');

    const id = await checkIdentity(seller);
    if (!id.ok) return id;
    const opts = { signerIAddress: seller, network };
    if (!verifyIdentitySig(id.state, b.binding, b.bindingSig, 'signdata', opts)
      || !verifyIdentitySig(id.state, b.fresh, b.freshSig, 'signdata', opts)) {
      return refuse('bad_signature');
    }
    const t = now();
    if (exp <= t) return refuse('expired');
    const freshTs = Number(f[4]);
    if (freshTs < t - FRESH_MAX_AGE_SECONDS) return refuse('stale');
    if (epoch < state.floor(seller) || epoch < minEpoch) return refuse('epoch_rollback');
    if (freshTs > t + CLOCK_SKEW_SECONDS) return refuse('clock'); // signed later than it is here
    state.raiseFloor(seller, epoch);
    state.markV2(seller, t);
    const verusAddress = new Uint8Array(Buffer.from(addrHex, 'hex'));
    const ekU8 = new Uint8Array(ek);
    return { ok: true, epoch, exp, keysSince: id.state.height, pub: { suite: SUITE, verusAddress, ek: ekU8, keyId: computeKeyId(verusAddress, ekU8) } };
  }

  async function checkSellerIntake(seller, { minEpoch = 0 } = {}) {
    const hit = cache.get(seller);
    if (hit && now() < hit.until && hit.result.epoch >= minEpoch) return hit.result;
    const result = await fetchAndCheck(seller, minEpoch);
    if (result.ok) cache.set(seller, { result, until: Math.min(result.exp, now() + CACHE_SECONDS) });
    else cache.delete(seller);
    return result;
  }

  /** The identity before the change at `height`, by the Verus node that this computer asks alone. Null if it had none. Throws when that doesn't answer. */
  const stateBefore = async (iaddr, height) => chainvue.getIdentityAt(iaddr, height - 1);

  /**
   * May a payment go to this identity's own addresses? Not where somebody runs it for its owner (hosting/runner.js), who is paid then, and not where that
   * can't be told. {ok: true}, or {ok: false, reason}. Where no node is named at all, which only mainnet allows, checkIdentity has refused before.
   */
  async function checkOwnPay(iaddr) {
    if (typeof chainvue.getIdentityNow !== 'function') return refuse('chainvue_unreachable');
    try {
      const found = await chainvue.getIdentityNow(iaddr);
      if (!found) return refuse('chain_mismatch');
      const { pay, runs } = payeesOf(found, network);
      return pay.length && !runs ? { ok: true } : refuse('hosted');
    } catch (e) {
      return refuse(sourceFailure(e));
    }
  }

  /** The time of the newest block, by that node, in seconds. Null where it doesn't say. */
  const chainTime = async () => await chainvue.getTime?.() ?? null;

  return { checkIdentity, checkOwnPay, stateBefore, checkSellerIntake, chainTime, lookAt: lookAt(chainvue) };
}

module.exports = {
  TIP_SLACK,
  CACHE_SECONDS,
  FRESH_MAX_AGE_SECONDS,
  j41Source,
  chainvueSource,
  rpcChainSource,
  chainSourceFromConfig,
  verifyIdentitySig,
  createKeyCheckState,
  createKeyChecker,
};
