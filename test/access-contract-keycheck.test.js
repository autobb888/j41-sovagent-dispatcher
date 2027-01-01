'use strict';
// Stage 1C Task 5: D5 key checks. An identity's state must agree between chainvue and Junction41 at one height;
// signatures are verified locally against that state; a seller's intake binding is checked (signatures, ek, exp,
// freshness, the per-seller epoch floor) and cached; a seller seen with a v2 binding is refused on the legacy grant
// path (sticky v2).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { keyOf } = require('./helpers/key-of');
const kc = require('../src/access-contract-keycheck');
const intake = require('../src/access-contract-intake');
const { createIntakeSigner } = require('../src/sign-broker');
const { requestAndOpenAccess } = require('../src/buyer-access');
const { testKey } = require('./helpers/real-identity');

const SELLER = 'iL8d9bavSDDCMTm8UDY2NrkbWCo5DDvvvH';
const DAY = 86400;
const H = 1359500;
const T0 = 1_800_000_000;

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'keycheck-')); }
function stateOf(primaries, over = {}) {
  return { atHeight: H, height: 1359000, primaryaddresses: primaries, minimumsignatures: 1,
    revocationauthority: SELLER, recoveryauthority: SELLER, revoked: false, ...over };
}
function sources(state, { cv = state, j41 = state, cvThrows = false, cvHeight = H } = {}) {
  const calls = { cv: 0, j41: 0 };
  return {
    calls,
    j41: { getHeight: async () => H, getIdentityAt: async (iaddr, h) => { calls.j41++; return j41 && { ...j41, atHeight: h }; } },
    chainvue: {
      getHeight: async () => cvHeight,
      getIdentityAt: async (iaddr, h) => { calls.cv++; if (cvThrows) throw new Error('down'); return cv && { ...cv, atHeight: h }; },
    },
  };
}

// A seller whose identity's only primary is a key made here, publishing real signed bindings.
async function seller() {
  const key = testKey();
  const store = intake.createIntakeStore(tmpDir(), { keystore: { isUnlocked: () => false } });
  const signer = createIntakeSigner({ key: keyOf({ wif: key.wif }), seller: SELLER, getHeight: async () => H });
  const sign = async (cur, now, { freshTs = now } = {}) => {
    const t = intake.buildIntakeTexts({ seller: SELLER, intake: cur, now });
    const fresh = freshTs === now ? t.fresh
      : `J41-FRESH|${SELLER}|${crypto.createHash('sha256').update(t.binding).digest('hex')}|${cur.epoch}|${freshTs}`;
    return { binding: t.binding, bindingSig: await signer.signdata(t.binding), fresh, freshSig: await signer.signdata(fresh), ek: t.ek };
  };
  const publish = async (now) => {
    const cur = await intake.currentIntake({ store, seller: SELLER, now });
    return { cur, body: await sign(cur, now) };
  };
  return { key, publish, sign };
}
function checker({ src, client, dir = tmpDir(), now }) {
  return kc.createKeyChecker({ j41: src.j41, chainvue: src.chainvue, client, state: kc.createKeyCheckState(dir), network: 'verustest', now });
}

test('identity state must agree between chainvue and Junction41 on keys, threshold, authorities and height', async () => {
  const s = stateOf(['RKZoTNUUFqWHRuiCaeQAgdWTBFHgnY7KGP']);
  const ok = await checker({ src: sources(s), now: () => T0 }).checkIdentity(SELLER);
  assert.equal(ok.ok, true);
  assert.equal(ok.state.atHeight, H);
  for (const cv of [
    { ...s, primaryaddresses: ['RFgbPkbeFADR2tMk6sAW9teTKtzTbWnTMT'] },
    { ...s, minimumsignatures: 2 },
    { ...s, revocationauthority: 'iPiVpd42L8USkzhvXNttuQCgioesR3Xf9x' },
    { ...s, recoveryauthority: 'iPiVpd42L8USkzhvXNttuQCgioesR3Xf9x' },
    { ...s, height: 1359001 },
    null,
  ]) {
    const r = await checker({ src: sources(s, { cv }), now: () => T0 }).checkIdentity(SELLER);
    assert.deepEqual(r, { ok: false, reason: 'chain_mismatch' }, JSON.stringify(cv));
  }
  // The same keys in another order agree.
  const two = stateOf(['RFgbPkbeFADR2tMk6sAW9teTKtzTbWnTMT', 'RSCo6N67YCBTv6M2u8XmXbQo63EEqD148v']);
  const swapped = { ...two, primaryaddresses: [...two.primaryaddresses].reverse() };
  assert.equal((await checker({ src: sources(two, { cv: swapped }), now: () => T0 }).checkIdentity(SELLER)).ok, true);
  assert.deepEqual(await checker({ src: sources(s, { cvThrows: true }), now: () => T0 }).checkIdentity(SELLER), { ok: false, reason: 'chainvue_unreachable' });
  // Unconfigured chainvue fails closed.
  const unconfigured = kc.createKeyChecker({ j41: sources(s).j41, chainvue: kc.chainvueSource({}), client: {}, state: kc.createKeyCheckState(tmpDir()), network: 'verustest', now: () => T0 });
  assert.deepEqual(await unconfigured.checkIdentity(SELLER), { ok: false, reason: 'chainvue_unreachable' });
});

test('the identity as it was at an earlier height: both sources are asked for the same one, and they must agree there too', async () => {
  const s = stateOf(['RPrimary1xxxxxxxxxxxxxxxxxxxxxxxxx']);
  const src = sources(s, { cvHeight: H - 1 });
  const { state } = await checker({ src, now: () => T0 }).checkIdentity(SELLER, { at: H - 101 });
  assert.equal(state.atHeight, H - 101);
  assert.equal((await checker({ src, now: () => T0 }).checkIdentity(SELLER, { at: 10 * H })).state.atHeight, H - 1, 'never one that isn\'t there yet');
  const other = sources(s, { cv: stateOf(['ROther11111111111111111111111111111']) });
  assert.equal((await checker({ src: other, now: () => T0 }).checkIdentity(SELLER, { at: 5 })).ok, false);
});

test('Junction41\'s state is the last history entry at or below the height', async () => {
  const entry = (height, primaries) => ({ height, identity: { primaryaddresses: primaries, minimumsignatures: 1, revocationauthority: SELLER, recoveryauthority: SELLER } });
  const client = { getChainInfo: async () => ({ blockHeight: H }), getIdentityHistory: async (p) => {
    assert.deepEqual(p, { identity: SELLER, heightStart: 0, heightEnd: 1359400 });
    return { data: { history: [entry(1359000, ['Rb']), entry(1359401, ['Rc']), entry(100, ['Ra'])] } };
  } };
  const src = kc.j41Source(client);
  assert.equal(await src.getHeight(), H);
  assert.deepEqual(await src.getIdentityAt(SELLER, 1359400), { atHeight: 1359400, height: 1359000, primaryaddresses: ['Rb'], minimumsignatures: 1, revocationauthority: SELLER, recoveryauthority: SELLER, revoked: false });
});

test('signatures verify locally against the agreed state, in both forms', async () => {
  const ari = { primaryaddresses: ['RFgbPkbeFADR2tMk6sAW9teTKtzTbWnTMT', 'RSCo6N67YCBTv6M2u8XmXbQo63EEqD148v'], minimumsignatures: 2 };
  const msgSig = 'AVW+FAACQR8GkBLBVGmkvnGb94oHoQUYaMfPYim0N+B+71BQNxoTUwz3/f+Fm8jHXKLStnYz2iY7hIplhExgsEYjzPEqC76dQSB9NtFNuChmCkCcN2IiwTMiJ8OX0hXJoSU5Azk5U8iPLVjegeMReVPufy909xW/D5r0phZAx2O+UUSyQI5E0kOO';
  const dataSig = 'AgVVvhQAAkEfRL2MNyJve9UL+MF5xcS7Wefhw9AAEo/lg0nFp5SeYcpkBvLyRN9MwqesNQSLStdpXksArfysa63BMeqWcWjQGkEgABchg0+zJNDVmWLFFNnteVKFYRZJUeLyBVN6pp8/Nr461U1MqfLSIea6GGhfpL4bxeD/sXTOiv5eRX6KYF77/w==';
  const opts = { signerIAddress: 'iG711VyeYrRLBWoH88yMQuB6XFrB6TY2Km', network: 'verustest' };
  const text = 'J41 stage 1C preflight vector';
  assert.equal(kc.verifyIdentitySig(ari, text, msgSig, 'signmessage', opts), true);
  assert.equal(kc.verifyIdentitySig(ari, text, dataSig, 'signdata', opts), true);
  assert.equal(kc.verifyIdentitySig(ari, `${text}!`, msgSig, 'signmessage', opts), false);
  assert.equal(kc.verifyIdentitySig(ari, `${text}!`, dataSig, 'signdata', opts), false);
  assert.equal(kc.verifyIdentitySig(ari, text, dataSig, 'signmessage', opts), false);
  assert.equal(kc.verifyIdentitySig({ ...ari, primaryaddresses: [ari.primaryaddresses[0]] }, text, dataSig, 'signdata', opts), false);
  assert.equal(kc.verifyIdentitySig(ari, text, dataSig, 'other', opts), false);
  // A primary key's compact signature (the SDK's signMessage, as a dispatcher signs): enough at a threshold of 1 only.
  const { signMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');
  const key = testKey();
  const compact = signMessage(key.wif, text, 'verustest');
  const single = { primaryaddresses: [key.address, 'RFgbPkbeFADR2tMk6sAW9teTKtzTbWnTMT'], minimumsignatures: 1 };
  assert.equal(kc.verifyIdentitySig(single, text, compact, 'signmessage', opts), true);
  assert.equal(kc.verifyIdentitySig(single, `${text}!`, compact, 'signmessage', opts), false);
  assert.equal(kc.verifyIdentitySig({ ...single, minimumsignatures: 2 }, text, compact, 'signmessage', opts), false);
  assert.equal(kc.verifyIdentitySig({ ...single, primaryaddresses: ['RFgbPkbeFADR2tMk6sAW9teTKtzTbWnTMT'] }, text, compact, 'signmessage', opts), false);
  assert.equal(kc.verifyIdentitySig(single, text, compact, 'signdata', opts), false);
});

test('a good binding passes and gives the seller\'s public key; each failure has its reason', async () => {
  const sel = await seller();
  const { cur, body } = await sel.publish(T0);
  const s = stateOf([sel.key.address]);
  const client = (b) => ({ getKeyBinding: async (owner) => { assert.equal(owner, SELLER); return b; } });
  const good = await checker({ src: sources(s), client: client(body), now: () => T0 + 60 }).checkSellerIntake(SELLER);
  assert.equal(good.ok, true, good.reason);
  assert.equal(good.epoch, cur.epoch);
  assert.equal(Buffer.from(good.pub.ek).toString('hex'), Buffer.from(cur.keypair.pub.ek).toString('hex'));
  assert.equal(Buffer.from(good.pub.verusAddress).toString('hex'), Buffer.from(cur.keypair.pub.verusAddress).toString('hex'));
  assert.equal(Buffer.from(good.pub.keyId).toString('hex'), Buffer.from(cur.keypair.pub.keyId).toString('hex'));

  const reason = async (b, { now = T0 + 60, src = sources(s) } = {}) => (await checker({ src, client: client(b), now: () => now }).checkSellerIntake(SELLER)).reason;
  assert.equal(await reason({ ...body, bindingSig: body.freshSig }), 'bad_signature');
  assert.equal(await reason({ ...body, freshSig: body.bindingSig }), 'bad_signature');
  assert.equal(await reason({ ...body, ek: Buffer.from(crypto.randomBytes(1184)).toString('base64url') }), 'bad_signature');
  assert.equal(await reason(body, { src: sources(stateOf([testKey().address])) }), 'bad_signature');
  assert.equal(await reason(body, { now: T0 + 7 * DAY }), 'expired');
  assert.equal(await reason(body, { src: sources(s, { cv: stateOf(['RFgbPkbeFADR2tMk6sAW9teTKtzTbWnTMT']) }) }), 'chain_mismatch');
  assert.equal(await reason(body, { src: sources(s, { cvThrows: true }) }), 'chainvue_unreachable');
  // The freshness statement is over 7 days old, though the binding has not expired.
  const staleBody = await sel.sign(cur, T0, { freshTs: T0 - 7 * DAY - 1 });
  assert.equal(await reason(staleBody), 'stale');
  assert.equal(await reason(await sel.sign(cur, T0, { freshTs: T0 + 60 - 7 * DAY })), undefined, 'exactly 7 days old passes');
  assert.equal(await reason(await sel.sign(cur, T0, { freshTs: T0 + 60 - 7 * DAY - 1 })), 'stale');
  assert.equal(await reason(await sel.sign(cur, T0, { freshTs: T0 + 60 + 300 })), undefined, 'five minutes ahead passes');
  assert.equal(await reason(await sel.sign(cur, T0, { freshTs: T0 + 60 + 301 })), 'clock', 'from the future');
  const exp = Number(body.binding.split('|')[9]);
  assert.equal(await reason(body, { now: exp - 1 }), undefined);
  assert.equal(await reason(body, { now: exp }), 'expired');

  // Texts signed by the seller's own key that still are not its binding: another owner, a statement for another
  // binding or epoch, caps without seal-v2.
  const { signDatahashOffline } = require('@junction41/sovagent-sdk/dist/identity/witness-verify.js');
  const signRaw = (text) => signDatahashOffline({ wif: sel.key.wif, signerIAddress: SELLER, datahashHex: crypto.createHash('sha256').update(text, 'utf8').digest('hex'), blockHeight: H, network: 'verustest' });
  const OTHER = 'iPiVpd42L8USkzhvXNttuQCgioesR3Xf9x';
  const forged = (binding, fresh) => ({ ...body, binding, bindingSig: signRaw(binding), fresh, freshSig: signRaw(fresh) });
  const freshFor = (binding, { owner = SELLER, epoch = cur.epoch } = {}) => `J41-FRESH|${owner}|${crypto.createHash('sha256').update(binding).digest('hex')}|${epoch}|${T0}`;
  const otherOwner = body.binding.replace(`|${SELLER}|`, `|${OTHER}|`);
  assert.equal(await reason(forged(otherOwner, freshFor(otherOwner, { owner: OTHER }))), 'bad_signature');
  assert.equal(await reason(forged(otherOwner, freshFor(otherOwner))), 'bad_signature');
  assert.equal(await reason(forged(body.binding, freshFor(body.binding, { owner: OTHER }))), 'bad_signature');
  assert.equal(await reason(forged(body.binding, freshFor(otherOwner))), 'bad_signature');
  assert.equal(await reason(forged(body.binding, freshFor(body.binding, { epoch: cur.epoch + 1 }))), 'bad_signature');
  const noCaps = body.binding.replace('|seal-v2|', '|seal-v1|');
  assert.equal(await reason(forged(noCaps, freshFor(noCaps))), 'bad_signature');
  assert.equal(await reason(forged(body.binding, freshFor(body.binding))), undefined, 'the same texts re-signed pass');
});

test('an older, unexpired binding served after a newer one is epoch_rollback (the floor persists)', async () => {
  const sel = await seller();
  const e1 = await sel.publish(T0);
  const e2 = (await sel.publish(T0 + 28 * DAY)).body;
  const s = stateOf([sel.key.address]);
  const now = T0 + 28 * DAY + 60;
  let serve = e2;
  const client = { getKeyBinding: async () => serve };
  const dir = tmpDir();
  const first = await checker({ src: sources(s), client, dir, now: () => now }).checkSellerIntake(SELLER);
  assert.equal(first.ok, true);
  assert.equal(first.epoch, 2);
  // Epoch 1 re-issued now (so it has not expired), served to a new checker reading the same folder.
  serve = await sel.sign(e1.cur, now);
  const rolled = await checker({ src: sources(s), client, dir, now: () => now }).checkSellerIntake(SELLER);
  assert.deepEqual(rolled, { ok: false, reason: 'epoch_rollback', caps: ['seal-v2'] });
  assert.equal(kc.createKeyCheckState(dir).floor(SELLER), 2);
  // A checker with no floor yet takes it.
  assert.equal((await checker({ src: sources(s), client, now: () => now }).checkSellerIntake(SELLER)).ok, true);
});

test('the result is cached for an hour or until exp; a newer epoch asked for refetches', async () => {
  const sel = await seller();
  const { body } = await sel.publish(T0);
  const src = sources(stateOf([sel.key.address]));
  let fetches = 0;
  const client = { getKeyBinding: async () => { fetches++; return body; } };
  let now = T0 + 60;
  const c = checker({ src, client, now: () => now });
  assert.equal((await c.checkSellerIntake(SELLER)).ok, true);
  now += 3599 - 60;
  assert.equal((await c.checkSellerIntake(SELLER)).ok, true);
  assert.equal(fetches, 1);
  assert.equal(src.calls.cv, 1, 'no network call within the hour');
  now = T0 + 60 + 3600;
  assert.equal((await c.checkSellerIntake(SELLER)).ok, true);
  assert.equal(fetches, 2, 'an hour after the check it refetches');
  assert.equal((await c.checkSellerIntake(SELLER, { minEpoch: 2 })).reason, 'epoch_rollback', 'the served binding is older than the epoch asked for');
  assert.equal(fetches, 3, 'a newer epoch skips the cache');
  // Checked half an hour before exp: cached only until exp.
  const exp = Number(body.binding.split('|')[9]);
  now = exp - 1800;
  const late = checker({ src, client, now: () => now });
  assert.equal((await late.checkSellerIntake(SELLER)).ok, true);
  now = exp;
  assert.equal((await late.checkSellerIntake(SELLER)).reason, 'expired');
});

test('the epoch floor never goes down', () => {
  const st = kc.createKeyCheckState(tmpDir());
  assert.equal(st.floor(SELLER), 0);
  st.raiseFloor(SELLER, 5);
  st.raiseFloor(SELLER, 3);
  assert.equal(st.floor(SELLER), 5);
});

test('sticky v2: once a seller\'s v2 binding has passed, the legacy grant path refuses it; others are unaffected', async () => {
  const sel = await seller();
  const { body } = await sel.publish(T0);
  const dir = tmpDir();
  const state = kc.createKeyCheckState(dir);
  assert.equal(state.isV2(SELLER), false);
  const c = kc.createKeyChecker({ ...sources(stateOf([sel.key.address])), client: { getKeyBinding: async () => body }, state, network: 'verustest', now: () => T0 + 60 });
  assert.equal((await c.checkSellerIntake(SELLER)).ok, true);
  assert.equal(kc.createKeyCheckState(dir).isV2(SELLER), true, 'recorded on disk');
  const legacy = (seller) => requestAndOpenAccess({ agent: { client: { requestApiAccess: async () => { throw new Error('must not request'); } } }, keys: {}, key: keyOf({ wif: 'x' }),
    seller, apiUrl: 'https://api.junction41.io', signer: 'platform', sdk: { generateEphemeralKeypair() {}, openAccessEnvelope() {} },
    keyState: kc.createKeyCheckState(dir) });
  const refused = await legacy(SELLER);
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'use_contract');
  const other = await legacy('iPiVpd42L8USkzhvXNttuQCgioesR3Xf9x');
  assert.notEqual(other.code, 'use_contract');
  const cli = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');
  const count = (what) => (cli.match(what) || []).length;
  assert.deepEqual([count(/await requestAndOpenAccess\(/g), count(/keyState: createKeyCheckState\(path\.join\(AGENTS_DIR, buyerAgentId\)\)/g)], [1, 1],
    'there is one place that asks the old way, for both commands, and it passes the buyer\'s key-check state');
});

test('review 4: a revoked identity is refused, and both sources must agree on the revoked flag', async () => {
  const s = stateOf(['RKZoTNUUFqWHRuiCaeQAgdWTBFHgnY7KGP']);
  const gone = { ...s, revoked: true };
  assert.deepEqual(await checker({ src: sources(gone), now: () => T0 }).checkIdentity(SELLER), { ok: false, reason: 'revoked', state: gone });
  assert.deepEqual(await checker({ src: sources(s, { cv: gone }), now: () => T0 }).checkIdentity(SELLER), { ok: false, reason: 'chain_mismatch' });
  assert.deepEqual(await checker({ src: sources(s, { cv: { ...s, revoked: undefined } }), now: () => T0 }).checkIdentity(SELLER), { ok: false, reason: 'chain_mismatch' },
    'a source that does not say is not taken as unrevoked');
  const silent = { ...s, revoked: undefined };
  assert.deepEqual(await checker({ src: sources(silent), now: () => T0 }).checkIdentity(SELLER), { ok: false, reason: 'chain_mismatch' },
    'nor are two sources that both do not say');
  // Junction41's source reads the flag (0x8000) from the history entry.
  const entry = (flags) => ({ height: 1359000, identity: { primaryaddresses: ['Rb'], minimumsignatures: 1, revocationauthority: SELLER, recoveryauthority: SELLER, flags } });
  for (const [flags, revoked] of [[0x8000, true], [0x8002, true], [0x2, false], [0, false]]) {
    const src = kc.j41Source({ getIdentityHistory: async () => ({ data: { history: [entry(flags)] } }) });
    assert.equal((await src.getIdentityAt(SELLER, 1359400)).revoked, revoked, `flags ${flags}`);
  }
});

test('review 4: the chain tip comes from both sources; more than 3 blocks apart is refused, else the lower is used', async () => {
  const s = stateOf(['RKZoTNUUFqWHRuiCaeQAgdWTBFHgnY7KGP']);
  const near = await checker({ src: sources(s, { cvHeight: H - 3 }), now: () => T0 }).checkIdentity(SELLER);
  assert.equal(near.ok, true);
  assert.equal(near.state.atHeight, H - 3, 'the lower tip');
  assert.equal((await checker({ src: sources(s, { cvHeight: H + 3 }), now: () => T0 }).checkIdentity(SELLER)).state.atHeight, H);
  assert.deepEqual(await checker({ src: sources(s, { cvHeight: H - 4 }), now: () => T0 }).checkIdentity(SELLER), { ok: false, reason: 'height_mismatch' });
  assert.deepEqual(await checker({ src: sources(s, { cvHeight: H + 4 }), now: () => T0 }).checkIdentity(SELLER), { ok: false, reason: 'height_mismatch' });
  const noTip = sources(s);
  delete noTip.chainvue.getHeight;
  assert.deepEqual(await checker({ src: noTip, now: () => T0 }).checkIdentity(SELLER), { ok: false, reason: 'chainvue_unreachable' });
  assert.deepEqual(await kc.chainvueSource({ getIdentityAt: async () => s }).getHeight().catch((e) => e.code), 'CHAINVUE_UNCONFIGURED');
});
