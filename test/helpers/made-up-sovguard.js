'use strict';
/**
 * A SovGuard over HTTP, made of the SDK's own half of a server (dist/sealed-hire/sovguard/server.js), with keys of its own. It finds
 * nothing by itself: `g.says(asked)` gives { result, code } for each question, or { busy: seconds }; `g.asked` has all that it read.
 *
 * `g.lie(call)` stands before it: `call` is { at, body, pass() }. It gives what goes out: { status, body, headers }, 'cut', 'silent' (the
 * request stays open for good) 'endless' (an answer without an end) or 'huge' (one of 1 GB). `pass()` is what the honest one says.
 */
const { createHash } = require('node:crypto');
const http = require('node:http');
const bs58check = require('bs58check').default || require('bs58check');
const { signDatahashOffline } = require('@junction41/sovagent-sdk/dist/identity/witness-verify.js');
const { askHash, loadSovguardKeys, makeSealingKey, makeSigningKey, openAsk } = require('@junction41/sovagent-sdk/dist/sealed-hire/sovguard/server.js');
const known = require('@junction41/sovagent-sdk/dist/sealed-hire/sovguard/identity.js');
const { testKey } = require('./real-identity');

const sha = (b) => createHash('sha256').update(b).digest();
/** No such identity is on any chain. */
const GUARD_ID = bs58check.encode(Buffer.concat([Buffer.from([102]), sha('a made-up SovGuard for the dispatcher').subarray(0, 20)]));
const NETWORK = 'verustest';
const RULES = 'ab'.repeat(32);
const DAY = 86_400;

/** @param {{isOurs?: boolean}} [o] - `isOurs`: its keys are signed by a made-up VerusID, as those of the one that Junction41 runs */
async function madeUpSovguard(t, { isOurs = false } = {}) {
  const seconds = () => Math.floor(Date.now() / 1000);
  const owner = testKey();
  const signingKey = () => {
    const { secret, key, text, datahash } = makeSigningKey({ identity: isOurs ? GUARD_ID : null, from: isOurs ? seconds() - DAY : 0 });
    return { secret, key, binding: text, sig: text && signDatahashOffline({ wif: owner.wif, signerIAddress: GUARD_ID, datahashHex: datahash, blockHeight: 1000, network: NETWORK }) };
  };
  const signing = signingKey();
  const next = signingKey();
  const kept = { signing: [signing], sealing: [await makeSealingKey({ signing, now: seconds() - 3600 })] };
  const keys = await loadSovguardKeys(kept, isOurs ? { identity: GUARD_ID, primaryAddresses: [owner.address], minimumSignatures: 1, network: NETWORK } : null, seconds());
  const files = new Map();
  const g = {
    key: signing.key, asked: [], calls: [], bodies: [], isDown: false, lie: null,
    says: () => ({ result: 'passed', code: 'checked' }),
    identity: { identityaddress: GUARD_ID, name: 'sovguard', primaryaddresses: [owner.address], minimumsignatures: 1, flags: 0, contentmultimap: {} },
  };

  async function honest(at, body) {
    if (at === 'GET /sealed/keys') return { status: 200, body: keys.list };
    if (at !== 'POST /sealed/check') return { status: 404, body: { error: 'none' } };
    try {
      const before = files.get(askHash(body));
      const asked = before?.asked ?? await openAsk(body, keys);
      const { content, last } = asked.take(body);
      const parts = [...(before?.parts ?? []), Buffer.from(content)];
      if (!last) { files.set(asked.hash, { asked, parts }); return { status: 202, body: { next: body.piece + 1 } }; }
      files.delete(asked.hash);
      const is = {
        what: asked.what, mode: asked.mode, words: asked.words && [...asked.words], file: asked.file && { ...asked.file }, bytes: asked.file ? Buffer.concat(parts) : null,
        pass: asked.pass, canaries: [...asked.canaries], exceptions: [...asked.exceptions],
      };
      g.asked.push(is);
      const { busy, status = 503, ...said } = await g.says(is);
      if (busy) return { status, body: { error: 'busy' }, headers: { 'retry-after': String(busy) } };
      return { status: 200, body: asked.answer({ ...said, rules: RULES, now: seconds() }) };
    } catch (e) {
      if (e?.name === 'SovguardRefusal') return { status: e.status, body: e.body };
      throw e;
    }
  }

  const server = http.createServer(async (req, res) => {
    const parts = [];
    for await (const c of req) parts.push(c);
    const at = `${req.method} ${new URL(req.url, 'http://x').pathname}`;
    g.calls.push(at);
    const raw = Buffer.concat(parts).toString();
    if (raw) g.bodies.push(raw);
    if (g.isDown) { req.socket.destroy(); return; }
    const pass = () => honest(at, raw ? JSON.parse(raw) : null);
    const is = g.lie ? await g.lie({ at, body: raw ? JSON.parse(raw) : null, pass }) : await pass();
    if (is === 'silent') return;
    if (is === 'cut') { req.socket.destroy(); return; }
    if (is === 'endless' || is === 'huge') {
      res.writeHead(200, { 'content-type': 'application/json', ...(is === 'huge' && { 'content-length': 2 ** 30 }) });
      let n = 0;
      const more = () => { while (!res.destroyed && n < 1000 && res.write(Buffer.alloc(1 << 20, 32))) { n += 1; g.sent = (g.sent ?? 0) + 1; } };
      res.on('drain', more).on('error', () => {});
      more();
      return;
    }
    res.writeHead(is.status, { 'content-type': 'application/json', ...is.headers });
    res.end(JSON.stringify(is.body));
  });
  server.keepAliveTimeout = 600_000; // else a question of a busy machine meets a connection that is just being closed
  await new Promise((go) => { server.listen(0, '127.0.0.1', go); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  g.address = `http://127.0.0.1:${server.address().port}`;
  g.shutUp = () => { g.asked = []; g.calls = []; g.bodies = []; };
  /** As the SDK names it in identity.js. */
  g.known = { identity: GUARD_ID, signingKeys: [signing.key, next.key], address: g.address };
  /** The settings of somebody whose own SovGuard this is. */
  g.toml = (more = '') => `[sovguard]\n${more}\n[sovguard.keys]\n"${g.address}" = "${g.key}"\n`;
  return g;
}

/**
 * Which SovGuard of Junction41's the SDK names depends on its version: none, or one. A test that means one of the two says so, with one of these,
 * and is right with every version. As it is shipped it is again after the test.
 */
const { SOVGUARD, SOVGUARD_IDENTITY } = known;
function names(t, is) {
  known.SOVGUARD = { ...SOVGUARD, [NETWORK]: is };
  known.SOVGUARD_IDENTITY = { ...SOVGUARD_IDENTITY, [NETWORK]: is?.identity ?? null };
  t.after(() => { Object.assign(known, { SOVGUARD, SOVGUARD_IDENTITY }); });
}

/** From here on the SDK in this process names none of Junction41's. For the commands of a scene: `x.ours = noneOfOurs(t)`. */
function noneOfOurs(t) {
  names(t, null);
  return { known: null };
}

/** From here on the SDK in this process names that one as Junction41's; the chain of a scene has its VerusID. */
function asOurs(t, g, { chains = [], j41 = null } = {}) {
  names(t, g.known);
  for (const chain of chains) if (chain instanceof Map) chain.set(GUARD_ID, g.identity); else chain[GUARD_ID] = g.identity;
  j41?.identities.set(GUARD_ID, g.identity);
  return g;
}

module.exports = { madeUpSovguard, asOurs, noneOfOurs, GUARD_ID, RULES };
