'use strict';
/**
 * The door (src/signer) when the Verus node signs, and at every point between: the setting and the mark of a key decide who signs, both are read again
 * each time, and where they don't agree nobody signs. Our own code never steps in.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { inspect } = require('node:util');
const keystore = require('../src/keystore');
const { writeKeysFile } = require('../src/keys-file');
const { createDoor } = require('../src/signer');
const { lightKey } = require('../src/signer/light');
const { fullKey } = require('../src/signer/full');
const { readMark, writeMark } = require('../src/signer/marks');
const g = require('./helpers/signing-goldens');

const golden = lightKey({ id: 'golden', wif: g.goldenWif(), network: 'verustest' });

const PUBLIC = { identity: 'golden.agentplatform@', iAddress: 'i5WpjyEsnU1W93JezQTkL7SqXGHbe2ZZGg', address: g.GOLDEN_ADDRESS, pubkey: '02aa', network: 'verustest' };
const MOVED = 'Who signs was changed. Start this program again. Nothing was signed.';
/** Everything of a handle that signs. `usePermit` uses up what allows a payment, for another key that signs it. */
const SIGNS = ['signMessage', 'signDatahash', 'buildPayment', 'buildMultiPayment', 'buildIdentityUpdate', 'signShieldedInputs', 'requestAccess', 'mintAccess', 'usePermit'];

/** A dispatcher's folder with `ids`, a made-up node, and a door whose setting is `w.mode`. */
function world(t, { ids = ['writer'], mode, mark, node = madeUpNode(), ...more } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'door-full-'));
  t.after(() => { keystore.lock(); keystore.setMasterKeyPath(null); fs.rmSync(home, { recursive: true, force: true }); });
  const agentsDir = path.join(home, 'agents');
  const w = { home, agentsDir, mode, node, dirOf: (id = 'writer') => path.join(agentsDir, id), fileOf: (id = 'writer') => path.join(agentsDir, id, 'keys.json') };
  for (const id of ids) {
    fs.mkdirSync(w.dirOf(id), { recursive: true });
    fs.writeFileSync(w.fileOf(id), JSON.stringify({ wif: g.goldenWif(), ...PUBLIC }));
    if (mark) setMark(w.dirOf(id), mark);
  }
  w.door = createDoor({ agentsDir, network: 'verustest', config: () => (w.mode === undefined ? {} : { signing: { mode: w.mode } }), node, ...more });
  return w;
}
function setMark(dir, state) {
  if (state === 'none') fs.rmSync(path.join(dir, 'signing.json'), { force: true });
  else if (state === 'broken') fs.writeFileSync(path.join(dir, 'signing.json'), '{"state":');
  else writeMark(dir, { state });
}
function madeUpNode({ line = 'The node is ready: block 100, 8 peers.' } = {}) {
  const asked = [];
  const call = async (method, params) => { asked.push(method); if (method === 'signmessage') return { signature: await golden.signMessage(params[1]) }; throw new Error(`nobody asks for ${method}`); };
  return { asked, state: () => ({ code: 'NODE_READY', line, isUp: true, isReady: true }), call };
}
/** Not possible with a node, whether there is one or not. */
const PRIVATE = ['signShieldedInputs', 'usePermit'];
/** What each is asked for: a payment to its own address needs no permit. */
const OWN = { toAddress: g.GOLDEN_ADDRESS, amount: 1, outputs: [{ address: g.GOLDEN_ADDRESS, amount: 1 }], utxos: [], expiryHeight: 5 };
/** A request for access, to ask one and to answer it. */
const ACCESS = { sellerVerusId: PUBLIC.iAddress, ephPub: Buffer.from(g.readGoldens().access.request.ephemeralPubKey, 'hex'), request: g.readGoldens().access.request, payload: g.readGoldens().access.payload };
/** What a function of a handle ends with: its answer or its error. */
const tried = async (key, name) => { try { return await key[name](name.startsWith('build') ? OWN : name.endsWith('Access') ? ACCESS : 'a text'); } catch (e) { return e; } };
const isSigned = async (key) => assert.equal(await tried(key, 'signMessage'), await golden.signMessage('a text'));

test('all twelve: the setting and the mark. Where they don\'t agree nobody signs, and the error names the command that puts it right', async (t) => {
  const NODE = /isn't with your Verus node yet\. This goes on with it: j41-dispatcher signing full\. Nothing was signed\.$/;
  const BOTH = /Say who it is: j41-dispatcher signing full \(your node\) or j41-dispatcher signing light \(our own code\)\. Nothing was signed\.$/;
  const table = {
    light: { light: 'light', moving: 'light', full: BOTH, broken: BOTH },
    full: { light: NODE, moving: NODE, full: 'full', broken: NODE },
    none: { light: 'light', moving: 'light', full: BOTH, broken: BOTH }, // keys and no setting: light, and nobody chose it
  };
  for (const [mode, row] of Object.entries(table)) {
    for (const [mark, who] of Object.entries(row)) {
      const what = `${mode}, ${mark}`;
      const w = world(t, { mode: mode === 'none' ? undefined : mode, mark });
      const key = w.door.key('writer');
      assert.equal(key.address, g.GOLDEN_ADDRESS, `${what}: who it is can be read at once`);
      const said = await tried(key, 'signMessage');
      if (who === 'light') assert.equal(typeof said, 'string', `${what}: ${said}`);
      else if (who === 'full') assert.equal(said, await golden.signMessage('a text'), `${what}: ${said}`);
      else {
        for (const name of SIGNS) {
          const e = await tried(key, name);
          assert.deepEqual([e.code, e.isSignerAway], ['SIGNING_MOVED', true], `${what}, ${name}: ${e}`);
          assert.match(e.message, who, `${what}, ${name}`);
        }
        assert.match(said.message, /writer/);
      }
      assert.deepEqual(w.node.asked, who === 'full' ? ['signmessage'] : [], what);
    }
  }
});

test('full and no node: every function says so, and nothing is signed light', async (t) => {
  for (const node of [null, () => null]) {
    const w = world(t, { mode: 'full', mark: 'full', node });
    const key = w.door.key('writer');
    for (const name of SIGNS) {
      const e = await tried(key, name);
      if (PRIVATE.includes(name)) assert.equal(e.code, 'NODE_NO_PRIVATE');
      else assert.deepEqual([e.code, e.isSignerAway], ['SIGNER_NO_NODE', true], `${name}: ${e}`);
    }
    assert.match(w.door.state().line, /^Signing: your own Verus node\. This program doesn't know it\.$/);
  }
});

test('whatever goes wrong while a payment or a write is built, nothing left: the error says so, with the node and with our own code', async (t) => {
  const { wasNeverSent } = require('../src/money-outcome');
  const sayNo = (code) => async (method) => {
    if (method === 'validateaddress') return { ismine: true, pubkey: '02aa' };
    if (method === 'getblockcount') return 100;
    throw Object.assign(new Error('expiryheight must be at least 104'), { code, rpcCode: -8, wasSent: true });
  };
  const coins = [{ txid: 'ab'.repeat(32), vout: 0, satoshis: 5e8, address: g.GOLDEN_ADDRESS, script: '' }];
  for (const [mode, mark, code] of [['full', 'full', 'NODE_SAID_NO'], ['full', 'full', 'NODE_ANSWER'], ['light', 'light', undefined]]) {
    const w = world(t, { mode, mark, node: { ...madeUpNode(), call: sayNo(code) } });
    const key = w.door.key('writer');
    for (const [name, p] of [
      ['buildPayment', { ...OWN, utxos: coins }], ['buildMultiPayment', { ...OWN, utxos: coins }], ['buildPayment', { ...OWN, toAddress: 'nobody', utxos: coins }],
      ['buildIdentityUpdate', { utxos: coins }],
    ]) {
      const e = await key[name](p).then(() => null, (x) => x);
      if (mode === 'light' && name !== 'buildIdentityUpdate' && p.toAddress !== 'nobody') { assert.equal(e, null, 'our own code can build it'); continue; }
      assert.ok(e, `${mode}, ${name}`);
      assert.equal(wasNeverSent(e), true, `${mode}, ${name}: ${e.message}`);
      assert.equal(wasNeverSent(Object.assign(e, { broadcastAmbiguous: true })), false, 'but where it may have left');
    }
  }
});

test('a full handle has the names of a light one, and no key in it', async (t) => {
  const w = world(t, { mode: 'full', mark: 'full' });
  const full = w.door.key('writer');
  const light = lightKey({ id: 'writer', wif: g.goldenWif(), network: 'verustest', iAddress: PUBLIC.iAddress, identity: PUBLIC.identity });
  const names = (key) => Reflect.ownKeys(key).sort();
  assert.deepEqual(names(fullKey({ id: 'writer', network: 'verustest', node: () => null })), names(light));
  assert.deepEqual(names(full), [...names(light), 'reads'].sort(), 'the door adds what its session says that it reads');
  assert.deepEqual([Object.isFrozen(full), Object.isFrozen(w.door.key('writer'))], [true, true]);
  assert.deepEqual([full.id, full.identity, full.iAddress, full.address, full.publicKey, full.network], ['writer', PUBLIC.identity, PUBLIC.iAddress, g.GOLDEN_ADDRESS, '02aa', 'verustest']);
  assert.equal(JSON.stringify(full), JSON.stringify(light));
  for (const text of [JSON.stringify({ full }), inspect(full, { depth: 9, showHidden: true, getters: true }), inspect(w.door.load('writer'), { showHidden: true, getters: false })]) assert.ok(!text.includes(g.goldenWif()));
  const without = fullKey({ id: 'writer', address: g.GOLDEN_ADDRESS, network: 'verustest', node: () => null });
  const said = [without.signMessage('t'), without.buildPayment(OWN), without.mintAccess(ACCESS)].map((p) => p.catch((e) => e.code));
  assert.deepEqual(await Promise.all(said), ['SIGNER_NO_NODE', 'SIGNER_NO_NODE', 'SIGNER_NO_NODE'], 'an answer of a promise, never a throw');
});

test('in full an encrypted pool stays locked: who it is stands in the open', (t) => {
  const w = world(t, { mode: 'full', mark: 'full' });
  const master = path.join(w.home, 'master-key.json');
  keystore.initMasterKey('a passphrase', master);
  writeKeysFile(w.fileOf(), { wif: g.goldenWif(), ...PUBLIC });
  keystore.lock();
  keystore.setMasterKeyPath(master);
  const { key } = w.door.load('writer');
  assert.deepEqual([key.address, key.publicKey, keystore.isUnlocked()], [g.GOLDEN_ADDRESS, '02aa', false]);
  w.mode = 'light';
  writeMark(w.dirOf(), { state: 'light' });
  assert.throws(() => w.door.key('writer'), { code: 'ELOCKED' }, 'light has to open it');
});

test('a keys.json without a key, and one that doesn\'t say its address', (t) => {
  const w = world(t, { mode: 'full', mark: 'full' });
  fs.writeFileSync(w.fileOf(), JSON.stringify({ identity: 'x@' }));
  assert.equal(w.door.key('writer'), null);
  fs.writeFileSync(w.fileOf(), JSON.stringify({ wif: g.goldenWif(), identity: 'x@' }));
  assert.throws(() => w.door.key('writer').address, (e) => e.code === 'KEYS_FILE_INCOMPLETE' && e.isSignerAway && !e.message.includes(g.goldenWif()));
});

test('the setting and the mark are read again before each signature', async (t) => {
  // From light to the node, while a program goes on with the handle that it has.
  const w = world(t, { mode: 'light', ids: ['writer', 'helper'] });
  const old = w.door.key('writer');
  const permit = { by: 'typed', purpose: 'refund', outputs: [{ address: 'RWHyJCRS9uZmXkC73MuMZMwdQB14hQMx1P', amount: 1 }] };
  old.permit(permit);
  assert.equal(typeof await old.signMessage('t'), 'string');
  writeMark(w.dirOf(), { state: 'moving', isGiven: true });
  assert.equal(typeof await old.signMessage('t'), 'string', 'until the last step the old way signs');
  w.mode = 'full';
  for (const name of SIGNS) assert.deepEqual([(await tried(old, name)).code, (await tried(old, name)).message], ['SIGNING_MOVED', MOVED], name);
  writeMark(w.dirOf(), { state: 'full' });
  for (const name of SIGNS) assert.deepEqual([(await tried(old, name)).code, (await tried(old, name)).message], ['SIGNING_MOVED', MOVED], name);
  w.mode = 'light'; // half a way back: the mark still says that the node signs
  for (const name of SIGNS) assert.equal((await tried(old, name)).message, MOVED, name);
  writeMark(w.dirOf(), { state: 'light' });
  assert.equal(typeof await old.signMessage('t'), 'string');
  assert.doesNotThrow(() => old.usePermit(permit.outputs), 'what was refused used up no permit');

  // From the node to light.
  Object.assign(w, { mode: 'full' });
  writeMark(w.dirOf('helper'), { state: 'full' });
  const full = w.door.key('helper');
  for (const state of ['light', 'none', 'moving', 'broken']) {
    setMark(w.dirOf('helper'), state);
    for (const name of SIGNS) assert.equal((await tried(full, name)).message, MOVED, `${state}, ${name}`);
    setMark(w.dirOf('helper'), 'full');
    await isSigned(full);
  }
  assert.deepEqual(w.node.asked, Array(4).fill('signmessage'), 'only when both say so');
  w.mode = 'fast';
  assert.equal((await tried(full, 'signMessage')).code, 'SIGNING_MODE');
});

test('state(): who signs, whether somebody chose it, and the words', (t) => {
  const w = world(t, { ids: [] });
  const say = ({ mode, isChosen, experimental, more }) => [mode, isChosen, experimental, more];
  assert.deepEqual(say(w.door.state()), [null, false, false, []]);
  assert.equal(w.door.state().line, 'Signing: nobody has said yet who signs here. j41-dispatcher signing');
  w.mode = 'full';
  assert.deepEqual(say(w.door.state()), ['full', true, false, ['Encryption is our own code in both ways.', 'Private payments are off with your Verus node.']]);
  assert.equal(w.door.state().line, 'Signing: your own Verus node. The node is ready: block 100, 8 peers.');
  w.mode = 'light';
  assert.deepEqual(say(w.door.state()), ['light', true, false, []]);
  w.mode = '';
  fs.mkdirSync(w.dirOf(), { recursive: true });
  assert.equal(w.door.state().mode, null, 'a folder isn\'t a sovagent yet');
  fs.writeFileSync(w.fileOf(), '{}');
  assert.deepEqual(say(w.door.state()), ['light', false, false, []]);
  assert.match(w.door.state().line, /^Signing: light\. Our own code signs/);
  w.mode = 'fast';
  assert.throws(() => w.door.state(), { code: 'SIGNING_MODE' });
  const main = world(t, { mode: 'full', network: 'verus', isMainnet: true });
  assert.equal(main.door.state().experimental, false, 'the word is about our own code');
});

test('nobody makes a key before somebody has said who signs', async (t) => {
  const w = world(t, { ids: [] });
  await assert.rejects(w.door.create('writer'), (e) => e.code === 'SIGNING_NOT_CHOSEN' && e.message === 'Nobody has said yet who signs here: j41-dispatcher signing');
  assert.equal(fs.existsSync(w.dirOf()), false);
  w.mode = 'light'; // said in this very program
  await w.door.create('writer');
  assert.deepEqual(fs.readdirSync(w.dirOf()), ['keys.json'], 'light needs no mark');
  assert.equal(typeof await w.door.key('writer').signMessage('t'), 'string');
  w.mode = undefined;
  await w.door.create('helper');
  assert.equal(readMark(w.dirOf('helper')).state, 'light', 'who has keys and no setting goes on as before');
});

test('in full a new key has its mark, also a guest\'s, and no node has it yet', async (t) => {
  const w = world(t, { ids: [], mode: 'full' });
  fs.mkdirSync(w.dirOf('guest'), { recursive: true });
  fs.writeFileSync(path.join(w.dirOf('guest'), 'guest.json'), JSON.stringify({ step: 'offered', owner: PUBLIC.iAddress })); // as hosting/host.js does before it makes the key
  for (const id of ['writer', 'guest']) {
    const facts = await w.door.create(id);
    assert.deepEqual(readMark(w.dirOf(id)), { state: 'full', isGiven: false });
    const key = w.door.key(id);
    assert.deepEqual([key.address, key.publicKey], [facts.address, facts.pubkey]);
    assert.equal((await tried(key, 'signMessage')).code, 'NODE_WRONG_ANSWER', 'the node here signs with another key');
  }
  await assert.rejects(w.door.create('writer'), { code: 'KEY_EXISTS' });
});

test('cut off anywhere while a key is made: nothing signs light in full, and the same call goes on', async (t) => {
  const w = world(t, { ids: [], mode: 'full' });
  const writes = ['signing.json', 'keys.json'];
  for (const [i, at] of writes.entries()) {
    const id = `cut-${i}`;
    const { renameSync } = fs;
    t.mock.method(fs, 'renameSync', (from, to) => { if (path.basename(to) === at) throw new Error('killed'); return renameSync(from, to); });
    await assert.rejects(w.door.create(id), /killed/);
    t.mock.restoreAll();
    assert.equal(w.door.key(id), null, `${at}: no key without its mark`);
    const { address } = await w.door.create(id);
    assert.deepEqual([w.door.key(id).address, readMark(w.dirOf(id))], [address, { state: 'full', isGiven: false }]);
  }
  // A key that has none, however that came: `signing full` is named, and it isn't light.
  fs.rmSync(path.join(w.dirOf('cut-0'), 'signing.json'));
  const e = await tried(w.door.key('cut-0'), 'signMessage');
  assert.match(e.message, /^The key of cut-0 isn't with your Verus node yet\. This goes on with it: j41-dispatcher signing full\./);

  // The other way round: a mark that was left behind, and then light was chosen.
  fs.mkdirSync(w.dirOf('left'), { recursive: true });
  writeMark(w.dirOf('left'), { state: 'full', isGiven: true });
  w.mode = 'light';
  await w.door.create('left');
  assert.deepEqual(readMark(w.dirOf('left')), { state: 'light', isGiven: false });
  assert.equal(typeof await w.door.key('left').signMessage('t'), 'string');
});

test('light can still be taken while nothing here has a name and no key may be in a node', async (t) => {
  const w = world(t, { ids: [], mode: 'full' });
  assert.equal(w.door.mayTakeLight(), true, 'an empty folder');
  await w.door.create('writer');
  await w.door.create('helper');
  assert.equal(w.door.mayTakeLight(), true, 'keys that nobody has seen yet');
  for (const facts of [{ pendingName: 'writer' }, { iAddress: PUBLIC.iAddress }, { identity: 'writer.agentplatform@' }]) {
    w.door.saveFacts('writer', facts);
    assert.equal(w.door.mayTakeLight(), false, Object.keys(facts)[0]);
    w.door.saveFacts('writer', Object.fromEntries(Object.keys(facts).map((name) => [name, undefined])));
    assert.equal(w.door.mayTakeLight(), true);
  }
  writeMark(w.dirOf('helper'), { isGiven: true });
  assert.equal(w.door.mayTakeLight(), false, 'a key that may be in a node');
  setMark(w.dirOf('helper'), 'broken');
  assert.equal(w.door.mayTakeLight(), false, 'nobody knows');
  setMark(w.dirOf('helper'), 'none');
  assert.equal(w.door.mayTakeLight(), true);
  fs.writeFileSync(w.fileOf('helper'), '{');
  assert.equal(w.door.mayTakeLight(), false, 'one that can\'t be read may have a name');
});
