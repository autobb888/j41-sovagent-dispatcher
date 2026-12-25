'use strict';
/**
 * `keys move`: one transaction gives the keys of an identity their new names, and changes nothing else. First the check that
 * stands before the signature (src/identity-update.js), then the command (src/keys-move.js) on a small chain of its own, stopped
 * at every point where it waits for something.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const utxolib = require('@bitgo/utxo-lib');
const prim = require('verus-typescript-primitives');
const { formOf, keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { DATA_DESCRIPTOR_KEY, makeSubDD } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { buildIdentityUpdateTx, decodeIdentityScriptHex, identityInTx, verifyIdentityWrite, MULTIMAPREMOVE_KEY } = require('../src/identity-update');
const { planMove, runKeysMove } = require('../src/keys-move');
const { keyOf } = require('./helpers/key-of');
const { randomZAddress, realIdentityData, testKey, utxosFor, PARENT } = require('./helpers/real-identity');
const { HELD } = require('./helpers/write-scenes');

const at = (name, form = 'new') => keyAddress(name, 'verustest', form);
const mine = testKey();
const FOREIGN = 'i5WpjyEsnU1W93JezQTkL7SqXGHbe2ZZGg'; // a key of somebody else
const [oldReview, newReview, oldStatus, newStatus] = [at('record.review', 'before'), at('record.review'), at('listing.status', 'before'), at('listing.status')];
const review = (n, key = oldReview) => makeSubDD(key, `{"r":${n}}`);
const heldIn = (data) => decodeIdentityScriptHex(data.prevOutput.scriptHex).toJson();
const contentOf = (hex) => identityInTx(hex, 'verustest').toJson().contentmultimap;
/** The transaction of a move of this identity, `change` having had its hands on the new content. */
function moved(data, change = () => {}, more = {}) {
  const { content: contentmultimap } = planMove(heldIn(data), 'verustest');
  change(contentmultimap);
  return buildIdentityUpdateTx({ wif: mine.wif, network: 'verustest', identityData: data, utxos: utxosFor(mine).utxos, vdxfAdditions: contentmultimap, clearContentmultimap: true, expiryHeight: 200, ...more });
}
/** A value as bytes: what it says, and the key that its label names. */
function opened(hex) {
  const value = new prim.VdxfUniValue();
  value.fromBuffer(Buffer.from(hex, 'hex'));
  const dd = value.values[0][DATA_DESCRIPTOR_KEY];
  const label = dd && dd.label;
  if (dd) dd.label = '';
  return { label, rest: value.toBuffer().toString('hex') };
}

test('a move of a real identity: every value is there under the new name, byte for byte, and the rest of the identity is as it was', () => {
  const real = decodeIdentityScriptHex(require('./fixtures/identity-output-21-keys.json').scriptHex).toJson();
  const data = realIdentityData({ ...real.contentmultimap, [FOREIGN]: ['00ff', 'abcd'], [MULTIMAPREMOVE_KEY]: ['00'] }, mine, { privateaddress: randomZAddress() });
  const hex = moved(data);
  const [was, now] = [heldIn(data), identityInTx(hex, 'verustest').toJson()];
  let relabelled = 0;
  for (const [key, values] of Object.entries(was.contentmultimap)) {
    if (key === MULTIMAPREMOVE_KEY) continue;
    const { newPlaceOf } = require('../src/key-names');
    const to = newPlaceOf(key, 'verustest')?.address || key;
    assert.equal(now.contentmultimap[to].length, values.length, key);
    values.forEach((value, i) => {
      if (now.contentmultimap[to][i] === value) return;
      const [a, b] = [opened(value), opened(now.contentmultimap[to][i])];
      assert.deepEqual([a.label, b.label, b.rest], [key, to, a.rest]);
      relabelled += 1;
    });
    if (to !== key) assert.equal(now.contentmultimap[key], undefined, `${key} is gone`);
  }
  assert.ok(relabelled > 10);
  assert.equal(Object.keys(now.contentmultimap).length, Object.keys(was.contentmultimap).length - 1, 'nothing came, and only the removal instruction went');
  assert.deepEqual(now.contentmultimap[FOREIGN], ['00ff', 'abcd']);
  assert.equal(formOf(now.contentmultimap, 'verustest'), 'new');
  assert.deepEqual({ ...now, contentmultimap: 0 }, { ...was, contentmultimap: 0 });
});

test('the check before the signature refuses a move that would do anything else', () => {
  const data = () => realIdentityData({ [oldReview]: [review(1), review(2)], [oldStatus]: [makeSubDD(oldStatus, 'invite')], [FOREIGN]: ['00ff'], [at('agent.models', 'before')]: ['5b5d'] }, mine);
  assert.doesNotThrow(() => moved(data()));
  const cases = {
    'a value changed': (c) => { c[newStatus] = [makeSubDD(newStatus, 'active')]; },
    'a value gone': (c) => { c[newReview] = c[newReview].slice(1); },
    'the order changed': (c) => { c[newReview] = [...c[newReview]].reverse(); },
    'one value twice': (c) => { c[newReview] = [...c[newReview], c[newReview][0]]; },
    'a key gone': (c) => { delete c[newReview]; },
    'a key left under its old name': (c) => { c[oldReview] = [review(1), review(2)]; delete c[newReview]; },
    'and one more under its old name': (c) => { c[oldReview] = [review(1), review(2)]; },
    'a key of ours that wasn\'t there': (c) => { c[at('agent.type')] = [makeSubDD(at('agent.type'), 'autonomous')]; },
    'a key of somebody else that wasn\'t there': (c) => { c[PARENT] = ['00']; },
    'a removal instruction': (c) => { c[MULTIMAPREMOVE_KEY] = ['00']; },
    'a label that names another key': (c) => { c[newStatus] = [makeSubDD(newReview, 'invite')]; },
    'a label left at the old name': (c) => { c[newStatus] = [makeSubDD(oldStatus, 'invite')]; },
    'bytes that aren\'t labelled': (c) => { c[at('agent.models')] = ['5b205d']; },
  };
  for (const [what, change] of Object.entries(cases)) assert.throws(() => moved(data(), change), /never clears[^]*Nothing was written/, what);
  // Bytes that would come out different when they are written again: 0x37 as a length of three bytes.
  const plain = heldIn(data()).contentmultimap[oldStatus][0];
  const long = plain.replace(/^(.{40}01)37/, '$1fd3700');
  assert.notEqual(long, plain);
  assert.throws(() => moved(realIdentityData({ [oldStatus]: [long] }, mine)), /never clears/);
  assert.throws(() => moved(data(), undefined, { recoveryauthority: FOREIGN }), /an authority/);
  assert.throws(() => moved(data(), undefined, { revocationauthority: FOREIGN }), /an authority/);
  // Whatever the content says of a key that isn't ours: what stands there goes along.
  assert.deepEqual(contentOf(moved(data(), (c) => { delete c[FOREIGN]; }))[FOREIGN], ['00ff']);
  assert.deepEqual(contentOf(moved(data(), (c) => { c[FOREIGN] = ['11']; }))[FOREIGN], ['00ff']);
});

test('no move where nothing has an old name, and none on mainnet', () => {
  const held = { [newStatus]: [makeSubDD(newStatus, 'active')], [FOREIGN]: ['00ff'] };
  const build = (network, cmm, additions) => () => buildIdentityUpdateTx({
    wif: utxolib.ECPair.fromWIF(mine.wif, utxolib.networks.verustest).toWIF(), network, identityData: realIdentityData(cmm, mine), utxos: utxosFor(mine).utxos, vdxfAdditions: additions, clearContentmultimap: true, expiryHeight: 200,
  });
  assert.throws(build('verustest', held, held), /no key of it has an old name/);
  assert.throws(build('verustest', held, {}), /never clears/);
  assert.throws(build('verus', { [oldStatus]: [makeSubDD(oldStatus, 'active')] }, { [newStatus]: [makeSubDD(newStatus, 'active')] }), /never clears/);
});

test('a key under both names: of one value the new one stays, many values are put together, and the check knows both', () => {
  const data = () => realIdentityData({
    [oldStatus]: [makeSubDD(oldStatus, 'active')], [newStatus]: [makeSubDD(newStatus, 'invite')],
    [oldReview]: [review(1), review(2)], [newReview]: [review(2, newReview), review(3, newReview)],
  }, mine);
  const now = contentOf(moved(data()));
  assert.deepEqual(Object.keys(now).sort(), [newStatus, newReview].sort());
  assert.match(Buffer.from(now[newStatus][0], 'hex').toString(), /invite/);
  assert.deepEqual(now[newReview].map((v) => /\{"r":\d\}/.exec(Buffer.from(v, 'hex').toString())[0]).sort(), ['{"r":1}', '{"r":2}', '{"r":3}']);
  // A value that stands under the new name already, with a label of the old one: the label goes along.
  const half = realIdentityData({ [oldReview]: [review(1)], [newStatus]: [makeSubDD(oldStatus, 'invite')] }, mine);
  assert.equal(opened(contentOf(moved(half))[newStatus][0]).label, newStatus);
  const cases = {
    'the old one put in the place of the new one': (c) => { c[newStatus] = [makeSubDD(newStatus, 'active')]; },
    'a review of the old name lost': (c) => { c[newReview] = [review(2, newReview), review(3, newReview)]; },
    'a review of the new name lost': (c) => { c[newReview] = [review(1, newReview), review(2, newReview)]; },
    'one made up': (c) => { c[newReview] = [1, 2, 3, 4].map((n) => review(n, newReview)); },
    'one there twice': (c) => { c[newReview] = [1, 2, 3, 3].map((n) => review(n, newReview)); },
    'one with a label of its old key': (c) => { c[newReview] = [review(1), review(2, newReview), review(3, newReview)]; },
  };
  for (const [what, change] of Object.entries(cases)) assert.throws(() => moved(data(), change), /never clears/, what);
});

test('the check on the finished transaction finds the same, whoever built it', () => {
  const data = realIdentityData({ [oldStatus]: [makeSubDD(oldStatus, 'invite')] }, mine);
  const good = moved(data);
  assert.doesNotThrow(() => verifyIdentityWrite({ identityData: data, txHex: good, network: 'verustest', clearContentmultimap: true }));
  assert.throws(() => verifyIdentityWrite({ identityData: data, txHex: good, network: 'verustest', vdxfAdditions: { [newReview]: ['00'] } }), /would change what it does not own/, 'as an update it isn\'t one');
  const other = buildIdentityUpdateTx({ wif: mine.wif, network: 'verustest', identityData: data, utxos: utxosFor(mine).utxos, vdxfAdditions: { [oldStatus]: [makeSubDD(oldStatus, 'active')] }, expiryHeight: 200 });
  assert.throws(() => verifyIdentityWrite({ identityData: data, txHex: other, network: 'verustest', clearContentmultimap: true }), /would change what it does not own/);
});

// ── The command ──────────────────────────────────────────────────────────────

/** A chain with one identity: what is broadcast waits until `mine` puts it into a block. */
function chainOf(content = { ...HELD, [FOREIGN]: ['00ff'] }, key = mine) {
  const chain = {
    data: realIdentityData(content, key), waiting: null, blocks: [], sent: [], refuse: null,
    mine() {
      if (!chain.waiting) return;
      const tx = utxolib.Transaction.fromHex(chain.waiting, utxolib.networks.verustest);
      const identity = identityInTx(chain.waiting, 'verustest').toJson();
      chain.blocks.push(tx.getId());
      chain.data = { identity, blockHeight: 101, prevOutput: { txid: tx.getId(), vout: 0, value: 0, scriptHex: tx.outs[0].script.toString('hex') } };
      chain.waiting = null;
    },
    client: {
      getIdentityRaw: async () => ({ data: structuredClone(chain.data) }),
      getUtxos: async () => utxosFor(key),
      getChainInfo: async () => ({ blockHeight: 100 }),
      async broadcast(hex) {
        const txid = utxolib.Transaction.fromHex(hex, utxolib.networks.verustest).getId();
        const no = chain.refuse && chain.refuse(txid);
        if (no) throw no;
        chain.sent.push(txid);
        chain.waiting = hex;
        return { txid };
      },
      refreshAgent: async () => ({}),
    },
  };
  return chain;
}

/** What `keys move` gets from the machine: `over` changes it, `said` is what a person reads. */
function machine(t, chain, over = {}) {
  const dir = over.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'keys-move-'));
  if (!over.dir) t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const m = { dir, said: [], asked: [], stamps: [], held: 0, clock: 0 };
  m.deps = {
    network: 'verustest', agentDir: () => dir, newNames: async () => true, olderDispatcher: async () => null, writing: async () => null,
    clientOf: async () => chain.client, expiryForIdentity: (tip) => tip + 200, refresh: async () => ({ refreshed: true }),
    coins: async () => { m.held += 1; return { stamp: (s) => m.stamps.push(s.txid), unstamp: (txid) => { m.stamps = m.stamps.filter((s) => s !== txid); }, release: () => { m.held -= 1; } }; },
    confirm: async (q) => { m.asked.push(q); return true; },
    say: (line) => m.said.push(line), now: () => m.clock, sleep: async (ms) => { m.clock += ms; chain.mine(); },
    ...over.deps,
  };
  m.note = path.join(dir, 'keys-move.json');
  m.run = (more) => runKeysMove({ agents: [{ id: 'maple', identity: 'maple.agentplatform@', iAddress: PARENT, key: keyOf(mine) }], deps: m.deps, ...more });
  m.text = () => m.said.join('\n');
  return m;
}

test('an identity whose keys of ours have no new name, or that has none of ours: it says so, and does nothing', async (t) => {
  const { VDXF_KEYS, PARENT_KEYS } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
  const [jailbox, group] = [VDXF_KEYS.workspace.capability, PARENT_KEYS.agent];
  for (const [content, says] of [
    [{ [jailbox]: ['00'], [group]: ['01'], [FOREIGN]: ['00ff'] }, /^✅ maple: there is no new name for the keys that it has \((agentplatform::workspace\.capability, agentplatform::agent|agentplatform::agent, agentplatform::workspace\.capability)\), so there is nothing to move\. What is written to it next goes under the old names, which Junction41 reads too\. After that, this command can move it\.$/],
    [{ [FOREIGN]: ['00ff'] }, /^✅ maple: it has none of Junction41's keys yet, so there is nothing to move\. The first ones get the new names\.$/],
    [{}, /^✅ maple: it has none of Junction41's keys yet/],
    [{ [newStatus]: [makeSubDD(newStatus, 'active')], [jailbox]: ['00'] }, /^✅ maple: its keys have the new names already\. There is nothing to do\.$/],
  ]) {
    for (const dryRun of [true, false]) {
      const chain = chainOf(content);
      const m = machine(t, chain);
      assert.equal(await m.run({ dryRun }), true);
      assert.equal(m.said.length, 1, m.text());
      assert.match(m.said[0], says);
      assert.deepEqual([chain.sent, m.asked, m.held], [[], [], 0]);
    }
  }
});

test('it shows what changes, asks, sends one transaction, waits for its block and reads it back', async (t) => {
  const chain = chainOf();
  const m = machine(t, chain);
  let toldFirst;
  m.deps.confirm = async (q) => { m.asked.push(q); toldFirst = m.text(); return true; };
  assert.equal(await m.run(), true);
  assert.deepEqual(m.asked, ['Move the keys of maple?']);
  assert.match(toldFirst, /maple {2}maple\.agentplatform@/);
  assert.match(toldFirst, /agentplatform::agent\.status +→ {2}agentplatform\.vrsctest::listing\.status/);
  assert.match(toldFirst, /new names \(3\)/);
  assert.match(toldFirst, new RegExp(`stay as they are \\(1\\): ${FOREIGN}`));
  assert.match(toldFirst, /costs 0\.0007 VRSCTEST/);
  assert.match(toldFirst, /no way back[^]*2\.41\.0 or newer: an older one takes no hires for\sit/);
  assert.match(m.text(), /✅ maple: moved, and read back from the chain\.$/);
  assert.equal(chain.blocks.length, 1);
  const now = heldIn(chain.data).contentmultimap;
  assert.deepEqual([formOf(now, 'verustest'), Object.keys(now).length, now[FOREIGN]], ['new', 4, ['00ff']]);
  assert.deepEqual([m.held, m.stamps, fs.existsSync(m.note)], [0, chain.blocks, false], 'the wallet knows of the coin that is spent');

  assert.equal(await m.run(), true);
  assert.match(m.said.at(-1), /✅ maple: its keys have the new names already\. There is nothing to do\./);
  assert.deepEqual([chain.sent.length, m.asked.length], [1, 1], 'nothing is asked or sent again');
});

test('what keeps it from sending: no feature, an older dispatcher, a write on its way, coins in use, a no, no coins, no room', async (t) => {
  const cases = [
    [{ newNames: async () => false }, /doesn't read the new key names yet/],
    [{ olderDispatcher: async () => 'It is older than 2.41.0.' }, /older than 2\.41\.0/],
    [{ writing: async () => 'the dispatcher wrote on it just now.' }, /maple: the dispatcher wrote on it just now\. Nothing was changed/],
    [{ coins: async () => ({ no: 'another command is using its wallet.' }) }, /using its wallet\. Nothing was changed/],
    [{ confirm: async () => false }, /Nothing was changed\.$/],
    [{ clientOf: async (a, chain) => ({ ...chain.client, getUtxos: async () => ({ utxos: [] }) }) }, /no coins to pay the 0\.000\d with/],
    [{ clientOf: async (a, chain) => ({ ...chain.client, getIdentityRaw: async () => { throw new Error('no answer'); } }) }, /maple: no answer/],
  ];
  for (const [over, why] of cases) {
    const chain = chainOf();
    if (over.clientOf) { const { clientOf } = over; over.clientOf = (a) => clientOf(a, chain); }
    const m = machine(t, chain, { deps: over });
    assert.equal(await m.run(), false, String(why));
    assert.match(m.text(), why);
    assert.deepEqual([chain.sent, m.held, m.stamps, fs.existsSync(m.note)], [[], 0, [], false], String(why));
  }
  // Junction41 gives the output of another identity of the same key: the handle refuses it, and so does the look at what another builder made.
  const agent = { id: 'maple', identity: 'maple.agentplatform@', iAddress: FOREIGN };
  for (const key of [keyOf({ ...mine, iAddress: FOREIGN }), keyOf({ ...mine, iAddress: FOREIGN }, { buildIdentityUpdate: (p) => keyOf(mine).buildIdentityUpdate(p) })]) {
    const chain = chainOf();
    const m = machine(t, chain);
    assert.equal(await m.run({ agents: [{ ...agent, key }] }), false);
    assert.match(m.text(), new RegExp(`this one is ${FOREIGN}\\. Nothing was written`));
    assert.deepEqual([chain.sent, m.held, m.stamps, fs.existsSync(m.note)], [[], 0, [], false]);
  }
  const full = chainOf({ [oldReview]: Array.from({ length: 60 }, (_, i) => makeSubDD(oldReview, JSON.stringify({ i, x: 'x'.repeat(20) }))) });
  const m = machine(t, full);
  assert.equal(await m.run(), false);
  assert.match(m.text(), /would take \d+ bytes/);
  assert.deepEqual([full.sent, m.asked], [[], []], 'nobody is asked');
  const main = machine(t, chainOf(), { deps: { network: 'verus' } });
  assert.equal(await main.run(), true);
  assert.match(main.text(), /On mainnet every key has its new name/);
});

test('--dry-run shows it and sends nothing; --yes doesn\'t ask', async (t) => {
  const chain = chainOf();
  const m = machine(t, chain);
  assert.equal(await m.run({ dryRun: true }), true);
  assert.match(m.text(), /→[^]*This was a look only\. Nothing was sent\.$/);
  assert.deepEqual([chain.sent, m.asked, m.held], [[], [], 0]);
  assert.equal(await m.run({ yes: true }), true);
  assert.deepEqual([chain.blocks.length, m.asked], [1, []]);
});

test('a key under both names: a person is told which one counts', async (t) => {
  const m = machine(t, chainOf({ [oldStatus]: [makeSubDD(oldStatus, 'active')], [newStatus]: [makeSubDD(newStatus, 'invite')], [oldReview]: [review(1)], [newReview]: [review(2, newReview)] }));
  await m.run({ dryRun: true });
  assert.match(m.text(), /status is there under both names: agentplatform\.vrsctest::listing\.status counts, and the old one goes/);
  assert.match(m.text(), /is there under both names: the values are put together/);
});

test('it is stopped at any point: the next run finishes it or says that it is done, and only one transaction ever counts', async (t) => {
  /** One run in which the `stop`-th thing it waits for never comes, as when the program is killed there. Gives whether it got that far. */
  async function killedAt(chain, m, stop, arrives) {
    let n = 0;
    const never = new Promise(() => {});
    let reached;
    const isThere = new Promise((r) => { reached = r; });
    const stopping = (name, fn) => async (...args) => {
      n += 1;
      if (n === stop) {
        if (arrives && name === 'broadcast') await fn(...args);
        reached(name);
        await never;
      }
      return fn(...args);
    };
    const client = Object.fromEntries(Object.entries(chain.client).map(([name, fn]) => [name, stopping(name, fn)]));
    const deps = { ...m.deps, clientOf: async () => client };
    for (const name of ['coins', 'confirm', 'refresh', 'sleep', 'writing']) deps[name] = stopping(name, m.deps[name]);
    return Promise.race([isThere, m.run({ deps }).then(() => null)]);
  }
  const seen = [];
  for (const arrives of [false, true]) {
    for (const blockMeanwhile of [false, true]) {
      for (let stop = 1; ; stop += 1) {
        const chain = chainOf();
        const m = machine(t, chain);
        const where = await killedAt(chain, m, stop, arrives);
        if (where === null) break;
        seen.push(where);
        const what = `stopped at ${where} (${stop})${arrives ? ', which arrived' : ''}${blockMeanwhile ? ', and a block came' : ''}`;
        if (blockMeanwhile) chain.mine();
        const next = machine(t, chain, { dir: m.dir });
        assert.equal(await next.run(), true, `${what}\n${next.text()}`);
        assert.equal(chain.blocks.length, 1, what);
        assert.equal(new Set(chain.sent).size, 1, `${what}: the same transaction`);
        assert.equal(formOf(heldIn(chain.data).contentmultimap, 'verustest'), 'new', what);
        assert.equal(fs.existsSync(next.note), false, what);
        assert.match(next.text(), /✅ maple: (moved, and read back|its keys have the new names already)/, what);
      }
    }
  }
  for (const where of ['getIdentityRaw', 'getUtxos', 'getChainInfo', 'broadcast', 'coins', 'confirm', 'refresh', 'sleep', 'writing']) assert.ok(seen.includes(where), where);
});

test('begun before: it isn\'t asked again, and what the network doesn\'t take any more is made anew', async (t) => {
  const chain = chainOf();
  const m = machine(t, chain, { deps: { sleep: async () => { throw new Error('stopped'); } } });
  await m.run();
  const first = chain.sent[0];
  assert.equal(JSON.parse(fs.readFileSync(m.note, 'utf8')).txid, first);
  chain.waiting = null; // it fell out of the pool, and has expired
  chain.refuse = (txid) => (txid === first ? new Error('tx-expiring-soon') : null);
  const next = machine(t, chain, { dir: m.dir, deps: { expiryForIdentity: () => 999 } });
  assert.equal(await next.run(), true);
  assert.match(next.text(), new RegExp(`its move was begun before \\(${first}\\)[^]*doesn't take that one any more \\(tx-expiring-soon\\)`));
  assert.deepEqual([next.asked, chain.sent.length, chain.blocks], [[], 2, [chain.sent[1]]]);
  assert.notEqual(chain.sent[1], first);
  assert.deepEqual(next.stamps, [chain.sent[1]]);
});

test('a refusal leaves nothing behind; no answer to the broadcast is no refusal', async (t) => {
  const chain = chainOf();
  chain.refuse = () => new Error('bad-txns-inputs-spent');
  const m = machine(t, chain);
  assert.equal(await m.run(), false);
  assert.match(m.text(), /wasn't taken \(bad-txns-inputs-spent\)\. Nothing was changed\./);
  assert.deepEqual([fs.existsSync(m.note), m.stamps, m.held], [false, [], 0]);

  const { broadcast } = chain.client;
  chain.refuse = null;
  chain.client.broadcast = async (hex) => { await broadcast(hex); throw Object.assign(new Error('timeout'), { broadcastAmbiguous: true }); };
  const next = machine(t, chain, { dir: m.dir });
  assert.equal(await next.run(), true);
  assert.match(next.text(), /isn't known whether [0-9a-f]{64} arrived[^]*✅ maple: moved/);
});

test('another write came first: before the question was answered nothing is sent, after it the move is not called done', async (t) => {
  const elsewhere = (chain) => { chain.data = { ...chain.data, prevOutput: { ...chain.data.prevOutput, txid: '33'.repeat(32) } }; chain.waiting = null; };
  const chain = chainOf();
  const m = machine(t, chain, { deps: { confirm: async () => { elsewhere(chain); return true; } } });
  assert.equal(await m.run(), false);
  assert.match(m.text(), /was changed since you were shown it\. Nothing was moved/);
  assert.equal(chain.sent.length, 0);

  const later = chainOf();
  const n = machine(t, later, { deps: { sleep: async () => elsewhere(later) } });
  assert.equal(await n.run(), false);
  assert.match(n.text(), /another write on its identity came first/);
  assert.equal(fs.existsSync(n.note), false);
  n.deps.sleep = async () => later.mine();
  assert.equal(await n.run(), true, 'and the next run moves them');
});

test('what stands on chain is compared with what was signed, and a block that doesn\'t come is said', async (t) => {
  const chain = chainOf();
  const m = machine(t, chain, { deps: { sleep: async () => {
    chain.mine();
    const other = realIdentityData({ [newStatus]: [makeSubDD(newStatus, 'active')] }, mine);
    chain.data.prevOutput.scriptHex = other.prevOutput.scriptHex;
  } } });
  assert.equal(await m.run(), false);
  assert.match(m.text(), /isn't what was signed/);

  const still = chainOf();
  const n = machine(t, still);
  n.deps.sleep = async (ms) => { n.clock += ms; };
  assert.equal(await n.run(), false);
  assert.match(n.text(), /isn't in a block yet\. Nothing is lost/);
  assert.equal(fs.existsSync(n.note), true);
  assert.equal(n.clock, 20 * 60 * 1000);
});

test('--all: one that goes wrong doesn\'t keep the others, one question for all, and one that is done isn\'t in it', async (t) => {
  const chains = { maple: chainOf(), birch: chainOf(), cedar: chainOf({ [newStatus]: [makeSubDD(newStatus, 'active')] }), aspen: chainOf() };
  chains.birch.client.getUtxos = async () => ({ utxos: [] });
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'keys-move-all-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  for (const id of Object.keys(chains)) fs.mkdirSync(path.join(base, id));
  const m = machine(t, chains.maple, { deps: {
    agentDir: (id) => path.join(base, id), clientOf: async ({ id }) => chains[id].client, sleep: async () => { for (const c of Object.values(chains)) c.mine(); },
  } });
  const agents = Object.keys(chains).map((id) => ({ id, identity: `${id}.agentplatform@`, iAddress: PARENT, key: keyOf(mine) }));
  assert.equal(await runKeysMove({ agents, deps: m.deps }), false, 'not all of it is done');
  assert.deepEqual(m.asked, ['Move the keys of these 3 sovagents?']);
  assert.deepEqual(Object.values(chains).map((c) => c.blocks.length), [1, 0, 0, 1]);
  assert.match(m.text(), /❌ birch: it has no coins/);
  assert.match(m.text(), /✅ cedar: its keys have the new names already/);
});
