'use strict';
/**
 * Where our own node signs, the state of a VerusID comes from that node (src/signer/node-identity.js). What Junction41 says of it is held against the
 * node's own bytes before anything is planned: the output that is spent, what stands in it, and which offers count.
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { decodeIdentityScriptHex } = require('../src/identity-update');
const { classifyInboxFailure } = require('../src/inbox-deadletter');
const { addressesOf } = require('../src/key-names');
const { hexOf: offerHex, offerOfEntry } = require('../src/offers');
const { createDoor } = require('../src/signer');
const { writeMark } = require('../src/signer/marks');
const { writeThroughNode } = require('../src/signer/node-identity');
const { Identity, IdentityScript } = require('../src/verus-primitives');
const { writes, replay } = require('./helpers/node-answers');
const { randomZAddress } = require('./helpers/real-identity');

const w = writes()['a status'];
const { identityData } = w.params;
const realHex = identityData.prevOutput.scriptHex;
const real = decodeIdentityScriptHex(realHex).toJson();
const OTHER_ID = 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq';
const OTHER_R = 'RXDBoEiXfngB76uS7J2W3kTnZKKjazjmpq';
const [listing] = addressesOf('listing.displayname', 'verustest').filter((k) => real.contentmultimap[k]);
const hexOf = (json) => IdentityScript.fromIdentity(Identity.fromJson(json)).toBuffer().toString('hex');
const without = (from, key) => Object.fromEntries(Object.entries(from).filter(([k]) => k !== key));

/** The write, with what Junction41 says instead. `said` has what is kept for `status`. */
function write(changed, { answers = {}, params = {} } = {}) {
  const said = [];
  const call = replay(w.calls, { anyQuestion: true, change: (m, a) => answers[m]?.(a) });
  const ask = async (method, p) => (method === 'getidentitycontent' ? answers.getidentitycontent(p) : call(method, p));
  return { call, said, written: writeThroughNode({ call: ask, address: w.address, from: w.from, said: (what) => said.push(what), params: { ...w.params, ...params, identityData: { ...structuredClone(identityData), ...changed } } }) };
}
/** Junction41 says that the output holds this, in both of its words for it. */
const claims = (json) => ({ identity: json, prevOutput: { ...identityData.prevOutput, scriptHex: hexOf(json) } });

async function assertDiffers({ call, said, written }, what, words) {
  await assert.rejects(written, (e) => {
    assert.equal(e.code, 'NODE_IDENTITY_DIFFERS', `${what}: ${e.stack}`);
    assert.ok(!e.isSignerAway && !e.retryable, `${what}: it is no delay`);
    assert.match(e.message, /^Junction41 gave another state of plan1228t9dh@ than the chain has.*Nothing was written\./, what);
    if (words) assert.match(e.message, words, what);
    assert.equal(classifyInboxFailure(e), 'transient', 'nothing is wrong with what waits in the inbox');
    assert.deepEqual(said, [e.message]);
    return true;
  }, what);
  assert.ok(!call.methods().some((m) => ['updateidentity', 'signrawtransaction', 'sendrawtransaction'].includes(m)), `${what}: ${call.methods()}`);
}

test('the state that the chain has is taken', async () => {
  const { said, written } = write({});
  assert.equal(await written, w.hex);
  assert.deepEqual(said, [null], 'what was kept for `status` goes');
});

test('any other state for the same output is refused before the node is asked to write', async () => {
  for (const [what, [lie, words]] of Object.entries({
    'other authorities': [{ ...real, recoveryauthority: OTHER_ID, revocationauthority: OTHER_ID }, /who may revoke it, who may recover it/],
    'a second primary address': [{ ...real, primaryaddresses: [...real.primaryaddresses, OTHER_R] }, /its addresses/],
    'another primary address in place of ours': [{ ...real, primaryaddresses: [OTHER_R] }, /its addresses/],
    'other minimum signatures': [{ ...real, primaryaddresses: [...real.primaryaddresses, OTHER_R], minimumsignatures: 2 }, /its addresses, how many of them sign/],
    'another private address': [{ ...real, privateaddress: randomZAddress() }, /its private address/],
    'no private address': [without(real, 'privateaddress'), /its private address/],
    'content left out': [{ ...real, contentmultimap: without(real.contentmultimap, listing) }, /what stands on it/],
    'no content at all': [{ ...real, contentmultimap: {} }, /what stands on it/],
    'another flag': [{ ...real, flags: 2 }, /its flags/],
    'a time lock': [{ ...real, timelock: 5 }, /its time lock/],
  })) {
    assert.notEqual(hexOf(lie), realHex, what);
    await assertDiffers(write(claims(lie)), what, words);
  }
  // One byte that no field shows.
  await assertDiffers(write({ prevOutput: { ...identityData.prevOutput, scriptHex: `${realHex}00` } }), 'a byte more');
});

test('the right bytes at another place are not the state either', async () => {
  for (const at of [{ txid: '00'.repeat(32) }, { vout: 1 }]) {
    const { call, said, written } = write({ prevOutput: { ...identityData.prevOutput, ...at } });
    await assert.rejects(written, { code: 'NODE_IDENTITY_BEHIND', isSignerAway: true });
    assert.ok(!call.methods().includes('updateidentity'));
    assert.deepEqual(said, [], 'one of the two can be behind: that is no fault');
  }
  // The node names an output that its own transaction doesn't have.
  const { call, written } = write({}, { answers: { getrawtransaction: (a) => { if (a.txid === identityData.prevOutput.txid) a.vout = a.vout.slice(1); } } });
  await assert.rejects(written, { code: 'NODE_IDENTITY_BEHIND' });
  assert.ok(!call.methods().includes('updateidentity'));
});

test('our node knows this VerusID only from Junction41\'s next block on: that is a delay', async () => {
  const { call, written } = write({}, { answers: { getidentity: () => { throw Object.assign(new Error('Identity not found'), { code: 'NODE_SAID_NO', rpcCode: -5, wasSent: true }); } } });
  await assert.rejects(written, { code: 'NODE_IDENTITY_BEHIND', isSignerAway: true });
  assert.deepEqual(call.methods(), ['getblockcount', 'getidentity']);
});

test('an earlier write of ours isn\'t in a block yet: the next one waits, and nothing is at fault', async () => {
  const waiting = 'ab'.repeat(32);
  const fromIt = (method, a) => { if (method === 'decoderawtransaction') for (const i of a.vin) if (i.txid === identityData.prevOutput.txid) i.txid = waiting; };
  const run = (isWaiting) => {
    const heights = [];
    const call = replay(w.calls, { anyQuestion: true, change: fromIt });
    const ask = async (method, p) => { const a = await call(method, p); if (method === 'getidentity') { heights.push(p[1]); if (p[1] === -1 && isWaiting) a.txid = waiting; } return a; };
    return { heights, call, written: writeThroughNode({ call: ask, address: w.address, from: w.from, params: { ...w.params, identityData: structuredClone(identityData) } }) };
  };
  const { heights, call, written } = run(true);
  await assert.rejects(written, (e) => {
    assert.deepEqual([e.code, e.retryable, classifyInboxFailure(e)], ['NODE_WRITE_WAITS', true, 'contention'], String(e));
    assert.match(e.message, /An earlier write of this VerusID isn't in a block yet.*Nothing was written\. Try again in a few minutes\./);
    return true;
  });
  assert.deepEqual([heights, call.methods().includes('signrawtransaction')], [[undefined, -1], false]);
  await assert.rejects(run(false).written, { code: 'IDENTITY_WRITE_REFUSED', message: /it starts from another state/ }, 'nothing waits, so the node did something else than it was asked for');
});

test('what Junction41 reads out of the output has to be what stands in it: the listings are planned from that', async () => {
  const { identity } = identityData;
  const cmm = identity.contentmultimap;
  for (const [what, contentmultimap] of Object.entries({
    'a listing left out': without(cmm, listing), 'nothing on it': undefined,
    'another word': { ...cmm, [listing]: [{ ...cmm[listing][0], i4GC1YGEVD21afWudGoFJVdnfjJ5XWnCQv: { ...Object.values(cmm[listing][0])[0], objectdata: { message: 'Somebody else' } } }] },
    'one more value': { ...cmm, [listing]: [...cmm[listing], ...cmm[listing]] },
    'a value that nobody can read': { ...cmm, [listing]: [{ iWrong: 5 }] },
  })) await assertDiffers(write({ identity: { ...identity, contentmultimap } }), what, /what stands on it/);
  // One that we can't write ourselves is right if our node reads it out the same.
  const odd = { ...cmm, [listing]: [{ iWrong: 5 }] };
  assert.equal(await write({ identity: { ...identity, contentmultimap: odd } }, { answers: { getidentity: (a) => { a.identity = { contentmultimap: structuredClone(odd) }; } } }).written, w.hex);
  // What isn't ours is carried on as its bytes, so nobody plans from how it is read out.
  const foreign = Object.keys(cmm).find((k) => !Object.keys(real.contentmultimap).includes(k)) ?? 'i5r7rxcWGrJxzfovEg3PGKUaMutvfmWCaz';
  assert.equal(await write({ identity: { ...identity, contentmultimap: { ...cmm, [foreign]: ['00'] } } }).written, w.hex);
});

test('which offers count is the node\'s word too', async () => {
  const [since] = addressesOf('listing.since', 'verustest');
  const offer = (id, amount) => offerHex(offerOfEntry({ name: 'Work', description: 'x', serviceType: 'agent', status: 'active', pricing: [{ currency: 'VRSCTEST', amount }] }, { id, network: 'verustest', percent: null }).offer);
  const [one, cheap] = [offer('o1', '5'), offer('o1', '0.01')];
  const answers = {
    getidentitycontent: ([iAddress, , , , , key]) => ({ blockheight: 1625, identity: { identityaddress: iAddress, contentmultimap: { [key]: key === since ? [Buffer.from('900').toString('hex')] : [one] } } }),
  };
  const content = (hex, more = {}) => ({ content: { since: 900, block: 1625, updates: 1, refused: null, values: [{ key: 'listing.since', item: '', value: 'x', block: 900 }, { key: 'listing.offer', item: 'o1', value: hex, block: 900 }], ...more } });
  assert.equal(await write(content(one), { answers }).written, w.hex);
  await assertDiffers(write(content(cheap), { answers }), 'another price', /its offers/);
  await assertDiffers(write(content(one, { since: 1000 }), { answers }), 'another beginning', /its offers/);
  await assertDiffers(write(content(one, { values: [] }), { answers }), 'none', /its offers/);
  const unmoved = { getidentitycontent: ([iAddress]) => ({ blockheight: 1625, identity: { identityaddress: iAddress, contentmultimap: {} } }) };
  await assertDiffers(write(content(one), { answers: unmoved }), 'the chain knows no move', /its offers/);
});

test('it is kept beside the key until the chain and Junction41 say the same again, and `status` says it', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'other-state-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const agentsDir = path.join(home, 'agents');
  const dir = path.join(agentsDir, 'writer');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({ wif: 'x', address: w.address, pubkey: '02aa', iAddress: w.params.iAddress, identity: 'plan1228t9dh@', network: 'verustest' }));
  writeMark(dir, { state: 'full', isGiven: true });
  const config = { signing: { mode: 'full' } };
  const door = createDoor({ agentsDir, network: 'verustest', config: () => config, node: () => ({ state: () => ({ code: 'NODE_READY', line: '', isReady: true }), call: replay(w.calls, { anyQuestion: true }) }) });
  const build = (more) => door.key('writer').buildIdentityUpdate({ ...w.params, identityData: { ...identityData, ...more } });
  assert.deepEqual(door.warnings(), []);
  await assert.rejects(build(claims({ ...real, flags: 2 })), { code: 'NODE_IDENTITY_DIFFERS' });
  const [line, ...rest] = door.warnings();
  assert.match(line, /^writer: Junction41 gave another state of plan1228t9dh@ than the chain has.* \(\d{4}-\d\d-\d\d \d\d:\d\d UTC\)$/);
  assert.deepEqual(rest, []);
  config.signing.mode = 'light';
  assert.deepEqual(door.warnings(), [], 'our own code doesn\'t see it, and couldn\'t say that it is over');
  config.signing.mode = 'full';
  assert.equal(fs.statSync(path.join(dir, 'other-state.json')).mode & 0o777, 0o600);
  await build({});
  assert.deepEqual([door.warnings(), fs.existsSync(path.join(dir, 'other-state.json'))], [[], false]);
  fs.writeFileSync(path.join(dir, 'other-state.json'), '{');
  assert.deepEqual(door.warnings(), [], 'a broken note stops nobody');
});
