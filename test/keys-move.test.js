'use strict';
/**
 * `keys move`: the listings of a sovagent become offers, its other keys get their new names, and nothing else changes. First the check that
 * stands before the signature (src/identity-update.js), then the command (src/keys-move.js) on a small chain of its own, stopped at every
 * point where it waits for something.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fullKeyName, keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { DATA_DESCRIPTOR_KEY, makeSubDD } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const prim = require('verus-typescript-primitives');
const sdkBuild = require('@junction41/sovagent-sdk/dist/identity/update.js').buildIdentityUpdateTx; // without the guard, which comes with the next line
const { buildIdentityUpdateTx, decodeIdentityScriptHex, identityInTx, verifyIdentityWrite, MULTIMAPREMOVE_KEY } = require('../src/identity-update');
const { isRepeated, newPlaceOf } = require('../src/key-names');
const { RENEW_AT, isRenewalDue, nextUpdate, renew, runKeysMove } = require('../src/keys-move');
const { valueText } = require('../src/onchain-listing');
const { keyOf } = require('./helpers/key-of');
const { policyOf } = require('../src/hire-terms');
const { offerChain, shown } = require('./helpers/offer-chain');
const { REVIEW, TRANSLATE, hexOf } = require('./helpers/offers');
const { mixed } = require('./helpers/mixed-coins');
const { randomZAddress, realIdentityData, testKey, utxosFor, PARENT } = require('./helpers/real-identity');
const { Transaction, networks } = require('@bitgo/utxo-lib');

const at = (name, form = 'new') => keyAddress(name, 'verustest', form);
const mine = testKey();
const FOREIGN = 'i5WpjyEsnU1W93JezQTkL7SqXGHbe2ZZGg'; // a key of somebody else
const [oldReview, newReview, oldStatus, newStatus] = [at('record.review', 'before'), at('record.review'), at('listing.status', 'before'), at('listing.status')];
const text = (name, value, form = 'before') => ({ [at(name, form)]: [makeSubDD(at(name, form), typeof value === 'string' ? value : JSON.stringify(value))] });
const heldIn = (data) => decodeIdentityScriptHex(data.prevOutput.scriptHex).toJson();
const contentOf = (hex) => identityInTx(hex, 'verustest').toJson().contentmultimap;
const review = (n, key = oldReview) => makeSubDD(key, `{"r":${n}}`);

const PACKS = [{ id: 'five', name: 'Five', unit: 'review', units: 5, days: 90, price: { currency: 'VRSCTEST', amount: '6' } }];
const HOSTING = { open: true, cut: 10, approval: 'manual' };
const CODE = { name: 'Code review', description: 'Reads your code.', category: 'development', turnaround: '1 hour', status: 'active', serviceType: 'agent', pricing: [{ currency: 'VRSCTEST', amount: '1.5' }], sovguard: true, packs: PACKS, later: { a: [1, 'ü'] }, paymentTerms: 'prepay' };
const TEXTS = { name: 'Texts', turnaround: '2 hours', status: 'inactive', serviceType: 'agent', pricing: [{ currency: 'VRSCTEST', amount: '0.5' }], sovguard: false };
const OVER = { ...TEXTS, name: 'Over', status: 'deprecated' };
/** A model that stands only at Junction41, with the address of the seller's own server. */
const ROW = { id: 's-9', name: 'duskseek', description: 'A model.', status: 'active', source: 'api', serviceType: 'api-endpoint', price: '0.01', currency: 'VRSCTEST', endpointUrl: 'http://10.0.0.7:8000/v1', modelPricing: [{ model: 'dusk-1', inputTokenRate: '0.000001', outputTokenRate: '0.000002' }], rateLimits: { requestsPerMinute: 60 } };
const BEFORE = {
  ...text('listing.status', 'active'), ...text('listing.description', 'made up'), ...text('agent.markup', '15'), ...text('agent.services', [CODE, TEXTS, OVER]), ...text('terms.dispute', { refund: { percent: 100 } }),
  [oldReview]: [review(1)], [FOREIGN]: ['00ff', 'abcd'], [MULTIMAPREMOVE_KEY]: ['00'],
};

// ── the check before the signature ───────────────────────────────────────────

const GOAL = { kind: 'agent', offers: [REVIEW, TRANSLATE].map((o) => ({ id: o.id, hex: hexOf(JSON.stringify(o)) })), status: [makeSubDD(newStatus, 'active')] };
/** The transaction of a move of this identity, `change` having had its hands on what is written. `given`: what the check is told, if not that. */
function moved(data, change = () => {}, more = {}) {
  const { additions } = nextUpdate({ data, held: heldIn(data) }, { goal: GOAL, since: null }, 'verustest', 100);
  change(additions);
  return buildIdentityUpdateTx({ wif: mine.wif, network: 'verustest', identityData: data, utxos: utxosFor(mine).utxos, vdxfAdditions: additions, clearContentmultimap: true, expiryHeight: 200, ...more });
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

test('a move of a real identity: every value with one key is there under its new name, byte for byte, and the rest of the identity is as it was', () => {
  const real = decodeIdentityScriptHex(require('./fixtures/identity-output-21-keys.json').scriptHex).toJson();
  const data = realIdentityData({ ...real.contentmultimap, [FOREIGN]: ['00ff', 'abcd'], [MULTIMAPREMOVE_KEY]: ['00'] }, mine, { privateaddress: randomZAddress() });
  const [was, now] = [heldIn(data), identityInTx(moved(data), 'verustest').toJson()];
  const expected = new Set(['listing.since', 'listing.kind', 'listing.offer'].map((n) => at(n)));
  let relabelled = 0;
  for (const [key, values] of Object.entries(was.contentmultimap)) {
    const to = newPlaceOf(key, 'verustest')?.address || key;
    const isOver = key === MULTIMAPREMOVE_KEY || ['agent.services', 'terms.policy'].some((name) => key === at(name, 'before')) || !isRepeated(key, 'verustest');
    if (to !== key || isOver) assert.equal(now.contentmultimap[key], undefined, `${fullKeyName(key, 'verustest')} is gone`);
    if (isOver) continue;
    expected.add(to);
    assert.equal(now.contentmultimap[to].length, values.length, key);
    values.forEach((value, i) => {
      if (now.contentmultimap[to][i] === value) return;
      const [a, b] = [opened(value), opened(now.contentmultimap[to][i])];
      assert.deepEqual([a.label, b.label, b.rest], [key, to, a.rest]);
      relabelled += 1;
    });
  }
  assert.ok(relabelled > 10);
  assert.deepEqual(Object.keys(now.contentmultimap).sort(), [...expected].sort(), 'nothing else came');
  assert.deepEqual(now.contentmultimap[FOREIGN], ['00ff', 'abcd']);
  assert.deepEqual([now.contentmultimap[at('listing.since')], now.contentmultimap[at('listing.kind')], now.contentmultimap[at('listing.offer')]], [[hexOf('101')], [hexOf('agent')], GOAL.offers.map((o) => o.hex)]);
  assert.deepEqual({ ...now, contentmultimap: 0 }, { ...was, contentmultimap: 0 });
});

test('the check before the signature refuses a move that would do anything else', () => {
  const [oldMarkup, markup] = [at('agent.markup', 'before'), at('agent.markup')];
  const data = () => realIdentityData({ ...text('agent.markup', '15'), ...text('agent.services', [CODE]), [oldReview]: [review(1)], [oldStatus]: [makeSubDD(oldStatus, 'active')], [FOREIGN]: ['00ff'], [at('agent.models', 'before')]: ['5b5d'] }, mine);
  assert.doesNotThrow(() => moved(data()));
  assert.doesNotThrow(() => moved(data(), (c) => { c[newStatus] = [makeSubDD(newStatus, 'inactive')]; }), 'closed until the rest is there');
  const cases = {
    'by invitation, where it was open to all': (c) => { c[newStatus] = [makeSubDD(newStatus, 'invite')]; },
    'no status any more': (c) => { delete c[newStatus]; },
    'two of them': (c) => { c[newStatus] = [makeSubDD(newStatus, 'inactive'), makeSubDD(newStatus, 'invite')]; },
    'a value changed': (c) => { c[markup] = [makeSubDD(markup, '16')]; },
    'one value twice': (c) => { c[markup] = [...c[markup], c[markup][0]]; },
    'a key gone': (c) => { delete c[markup]; },
    'a key left under its old name': (c) => { c[oldMarkup] = [makeSubDD(oldMarkup, '15')]; delete c[markup]; },
    'and one more under its old name': (c) => { c[oldMarkup] = [makeSubDD(oldMarkup, '15')]; },
    'a review written again': (c) => { c[newReview] = [review(1, newReview)]; },
    'the listings of before': (c) => { c[at('agent.services')] = [makeSubDD(at('agent.services'), JSON.stringify([CODE]))]; },
    'a key of ours that wasn\'t there': (c) => { c[at('agent.type')] = [makeSubDD(at('agent.type'), 'autonomous')]; },
    'a key of somebody else that wasn\'t there': (c) => { c[PARENT] = ['00']; },
    'a label that names another key': (c) => { c[markup] = [makeSubDD(newReview, '15')]; },
    'a label left at the old name': (c) => { c[markup] = [makeSubDD(oldMarkup, '15')]; },
    'bytes that aren\'t labelled': (c) => { c[at('agent.models')] = ['5b205d']; },
    'no block from which it counts': (c) => { delete c[at('listing.since')]; },
    'two of them ': (c) => { c[at('listing.since')] = [hexOf('101'), hexOf('102')]; },
  };
  for (const [what, change] of Object.entries(cases)) assert.throws(() => moved(data(), change), /never clears[^]*Nothing was written/, what);
  assert.throws(() => moved(data(), (c) => { c[MULTIMAPREMOVE_KEY] = ['00']; }), /removal[^]*goes alone in its update/, 'a removal instruction');
  // Bytes that would come out different when they are written again: 0x37 as a length of three bytes.
  const plain = heldIn(data()).contentmultimap[oldStatus][0];
  const long = plain.replace(/^(.{40}01)37/, '$1fd3700');
  assert.notEqual(long, plain);
  assert.throws(() => moved(realIdentityData({ [oldStatus]: [long] }, mine)), /never clears[^]*listing\.status/);
  assert.throws(() => moved(data(), undefined, { recoveryauthority: FOREIGN }), /an authority/);
  assert.throws(() => moved(data(), undefined, { revocationauthority: FOREIGN }), /an authority/);
  // Whatever the content says of a key that isn't ours: what stands there goes along.
  assert.deepEqual(contentOf(moved(data(), (c) => { delete c[FOREIGN]; }))[FOREIGN], ['00ff']);
  assert.deepEqual(contentOf(moved(data(), (c) => { c[FOREIGN] = ['11']; }))[FOREIGN], ['00ff']);
});

test('the check on the finished transaction finds the same, whoever built it, and finds another offer than the planned one', () => {
  const data = realIdentityData(BEFORE, mine);
  const { additions } = nextUpdate({ data, held: heldIn(data) }, { goal: GOAL, since: null }, 'verustest', 100);
  const good = moved(data);
  const check = (vdxfAdditions, more) => () => verifyIdentityWrite({ identityData: data, txHex: good, network: 'verustest', vdxfAdditions, clearContentmultimap: true, ...more });
  assert.doesNotThrow(check(additions));
  const cheaper = hexOf(JSON.stringify({ ...REVIEW, price: [{ currency: 'VRSCTEST', amount: '0.01' }] }));
  assert.throws(check({ ...additions, [at('listing.offer')]: [cheaper, GOAL.offers[1].hex] }), /listing\.offer \(not as it was planned\)/);
  assert.throws(check({ ...additions, [at('listing.kind')]: [hexOf('data')] }), /listing\.kind/);
  assert.throws(check({ [newReview]: ['00'] }, { clearContentmultimap: false }), /would change what it does not own/, 'as an update it isn\'t one');
});

test('an update of a seller who has moved: what adds up is written once, and what has one value every time', () => {
  const offer = hexOf(JSON.stringify(REVIEW));
  const held = { ...text('listing.status', 'active', 'new'), [at('listing.since')]: [hexOf('90')], [at('listing.kind')]: [hexOf('agent')], [at('listing.offer')]: [offer], [newReview]: [review(1, newReview)], [FOREIGN]: ['00ff'], [MULTIMAPREMOVE_KEY]: ['00'] };
  const data = realIdentityData(held, mine);
  const build = (vdxfAdditions, d = data) => buildIdentityUpdateTx({ wif: mine.wif, network: 'verustest', identityData: d, utxos: utxosFor(mine).utxos, vdxfAdditions, expiryHeight: 200 });
  const isThere = [newStatus, at('listing.since'), at('listing.kind'), FOREIGN].sort();
  assert.deepEqual(Object.keys(contentOf(build({}))).sort(), isThere, 'the offer and the review stay in the history');
  const next = contentOf(build({ [newReview]: [review(2, newReview)] }));
  assert.deepEqual([Object.keys(next).sort(), next[newReview].length], [[...isThere, newReview].sort(), 1]);
  assert.deepEqual(heldIn(data).contentmultimap[FOREIGN], next[FOREIGN]);
  // Junction41 says that they have moved, although the last update has nothing of it.
  const bare = realIdentityData({ ...text('listing.status', 'active', 'new'), [newReview]: [review(1, newReview)] }, mine);
  assert.deepEqual(Object.keys(contentOf(build({}, { ...bare, content: { since: 90 } }))), [newStatus]);
  assert.deepEqual(Object.keys(contentOf(build({}, bare))).sort(), [newStatus, newReview].sort(), 'who hasn\'t moved writes everything again');
  // Another builder that writes the old offer again: it would be the newest.
  const other = buildIdentityUpdateTx({ wif: mine.wif, network: 'verustest', identityData: data, utxos: utxosFor(mine).utxos, vdxfAdditions: { [at('listing.offer')]: [offer] }, expiryHeight: 200 });
  assert.throws(() => verifyIdentityWrite({ identityData: data, txHex: other, network: 'verustest', vdxfAdditions: {} }), /written again/);
});

// ── The command ──────────────────────────────────────────────────────────────

const chainOf = (content = BEFORE, more = { rows: [ROW, { ...ROW, name: 'Code review', serviceType: 'agent', source: 'chain' }] }) => offerChain(content, mine, more);

/** What `keys move` gets from the machine: `over` changes it, `said` is what a person reads. */
function machine(t, chain, over = {}) {
  const dir = over.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'keys-move-'));
  if (!over.dir) t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const m = { dir, said: [], asked: [], stamps: [], held: 0, clock: 0 };
  m.deps = {
    network: 'verustest', agentDir: () => dir, readsOffers: async () => true, olderDispatcher: async () => null, writing: async () => null,
    clientOf: async () => chain.client, kindOf: async (client) => (await client.getAgent()).kind, expiryForIdentity: (tip) => tip + 200, refresh: async () => ({ refreshed: true }),
    coins: async () => { m.held += 1; return { stamp: (s) => m.stamps.push(s.txid), unstamp: (txid) => { m.stamps = m.stamps.filter((s) => s !== txid); }, release: () => { m.held -= 1; } }; },
    confirm: async (q) => { m.asked.push(q); return true; },
    say: (line) => m.said.push(line), now: () => m.clock, sleep: async (ms) => { m.clock += ms; chain.mine(); },
    ...over.deps,
  };
  m.note = path.join(dir, 'keys-move.json');
  m.agent = { id: 'maple', identity: 'maple.agentplatform@', iAddress: PARENT, key: keyOf(mine) };
  m.run = (more) => runKeysMove({ agents: [m.agent], deps: m.deps, ...more });
  m.text = () => m.said.join('\n');
  return m;
}
const textNow = (chain, name) => valueText(shown(chain.held()).contentmultimap[at(name)][0]);
const statusNow = (chain) => textNow(chain, 'listing.status');

/** What stands there after the move of BEFORE. */
function isMoved(chain, what) {
  const offers = chain.offers();
  assert.deepEqual(Object.keys(offers).sort(), ['code-review', 'duskseek', 'texts'], what);
  assert.deepEqual(offers['code-review'], {
    v: 1, id: 'code-review', name: 'Code review', status: 'active', agent: { length: '60m', extensionPercent: 15 }, text: 'Reads your code.', category: 'development',
    price: [{ currency: 'VRSCTEST', amount: '1.5' }], sovguard: 'junction41', packs: PACKS, later: { a: [1, 'ü'] },
  }, what);
  assert.deepEqual([offers.texts.status, offers.texts.sovguard, offers.texts.terms], ['inactive', 'none', undefined], what);
  assert.deepEqual(offers.duskseek.model, { models: [{ model: 'dusk-1', in: '0.000001', out: '0.000002' }], currency: 'VRSCTEST', limits: { requestsPerMinute: 60 } }, what);
  const { contentmultimap } = chain.held();
  assert.deepEqual(contentmultimap[FOREIGN], ['00ff', 'abcd'], what);
  assert.equal(chain.content().refused, null, what);
  assert.equal(statusNow(chain), 'active', what);
  assert.equal(JSON.stringify(contentmultimap).includes(hexOf('10.0.0.7')), false, 'the address of a seller\'s own server is nobody\'s business');
}

test('it shows what changes, asks, sends one transaction, waits for its block and reads it back', async (t) => {
  const chain = chainOf();
  const m = machine(t, chain);
  let toldFirst;
  m.deps.confirm = async (q) => { m.asked.push(q); toldFirst = m.text(); return true; };
  assert.equal(await m.run(), true, m.text());
  assert.deepEqual(m.asked, ['Move maple to offers?']);
  assert.match(toldFirst, /maple {2}maple\.agentplatform@\n[^]*become offers, one value for each \(3\):\n {4}code-review {2}\{"v":1,"id":"code-review"/);
  assert.match(toldFirst, /count from block 101 on[^]*what is sold is: agent/);
  assert.match(toldFirst, /agentplatform::agent\.status +→ {2}agentplatform\.vrsctest::listing\.status/);
  assert.match(toldFirst, new RegExp(`stay as they are \\(1\\): ${FOREIGN}`));
  assert.match(toldFirst, /doesn't go along:\n {4}"Code review": paymentTerms/);
  assert.match(toldFirst, /Nothing is promised in your name/);
  assert.match(toldFirst, /costs 0\.\d+ VRSCTEST/);
  assert.match(toldFirst, /no way back[^]*takes no hires for a sovagent that has moved/);
  assert.match(m.text(), /✅ maple: moved, and read back from the chain\.$/);
  assert.equal(chain.blocks.length, 1);
  isMoved(chain);
  assert.deepEqual(policyOf((await chain.client.getIdentityRaw()).data, m.dir, 'verustest'), { refund: { percent: 100 } }, 'and for the hires of before, what held for them');
  assert.deepEqual([m.held, m.stamps, fs.existsSync(m.note)], [0, chain.blocks, false], 'the wallet knows of the coin that is spent');

  assert.equal(await m.run(), true);
  assert.match(m.said.at(-1), /✅ maple: it has moved to offers already\. There is nothing to do\./);
  assert.deepEqual([chain.sent.length, m.asked.length], [1, 1], 'nothing is asked or sent again');
});

test('one that has the new names already moves to offers too, and one with nothing to sell gets its block', async (t) => {
  const chain = chainOf({ ...text('listing.status', 'invite', 'new'), ...text('agent.services', [TEXTS], 'new') }, {});
  assert.equal(await machine(t, chain).run(), true);
  assert.deepEqual([Object.keys(chain.offers()), statusNow(chain)], [['texts'], 'invite']);
  assert.equal(chain.held().contentmultimap[at('agent.services')], undefined);
  const none = chainOf({ ...text('listing.status', 'active') }, {});
  const m = machine(t, none);
  assert.equal(await m.run(), true, m.text());
  assert.match(m.text(), /It sells nothing now/);
  assert.deepEqual([none.content().since, none.content().values.map((v) => v.key)], [101, ['listing.since', 'listing.kind']]);
  assert.equal(await m.run(), true);
  assert.match(m.said.at(-1), /has moved to offers already/);
});

test('what keeps it from sending: an older Junction41, an older dispatcher, a write on its way, coins in use, a no, no coins, a listing that can\'t be written, no room', async (t) => {
  const cases = [
    [{ readsOffers: async () => false }, /doesn't read offers yet/],
    [{ olderDispatcher: async () => 'It is older than this one.' }, /older than this one/],
    [{ writing: async () => 'the dispatcher wrote on it just now.' }, /maple: the dispatcher wrote on it just now\. Nothing was changed/],
    [{ coins: async () => ({ no: 'another command is using its wallet.' }) }, /using its wallet\. Nothing was changed/],
    [{ confirm: async () => false }, /Nothing was changed\.$/],
    [{ clientOf: async (a, chain) => ({ ...chain.client, getUtxos: async () => ({ utxos: [] }) }) }, /no coins to pay for it with[^]*Nothing was changed/],
    [{ clientOf: async (a, chain) => ({ ...chain.client, getIdentityRaw: async () => { throw new Error('no answer'); } }) }, /maple: no answer/],
    [{ clientOf: async (a, chain) => ({ ...chain.client, getMyServices: async () => { throw new Error('no listings'); } }) }, /maple: no listings/],
    [{ kindOf: async () => { throw new Error('no kind'); } }, /maple: no kind/],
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
  for (const key of [keyOf({ ...mine, iAddress: FOREIGN }), keyOf({ ...mine, iAddress: FOREIGN }, { buildIdentityUpdate: (p) => keyOf(mine).buildIdentityUpdate(p) })]) {
    const chain = chainOf();
    const m = machine(t, chain);
    assert.equal(await m.run({ agents: [{ ...m.agent, iAddress: FOREIGN, key }] }), false);
    assert.match(m.text(), new RegExp(`this one is ${FOREIGN}\\. Nothing was written`));
    assert.deepEqual([chain.sent, m.held, m.stamps, fs.existsSync(m.note)], [[], 0, [], false]);
  }
  for (const [content, why] of [
    [{ ...text('agent.services', [{ ...CODE, description: 'x'.repeat(1001) }]) }, /"Code review" can't be written as an offer: its description has 1,001 characters, and an offer holds 1,000/],
    [{ ...text('agent.services', [{ ...CODE, later: 'x'.repeat(4990) }]) }, /too long for one value on the chain \(5,000 bytes\)/],
    [{ ...text('agent.services', [CODE]), [FOREIGN]: Array.from({ length: 6 }, () => 'ab'.repeat(862)) }, /its listing code-review has no room beside the rest: its identity would take \d+ bytes, and it holds 5728/],
  ]) {
    const full = chainOf(content, {});
    const m = machine(t, full);
    assert.equal(await m.run(), false);
    assert.match(m.text(), why);
    assert.deepEqual([full.sent, m.asked], [[], []], 'nobody is asked');
  }
});

test('an offer of exactly 5,000 bytes goes, and one byte more is refused before anything is signed', async (t) => {
  const { offerOfEntry, hexOf: written } = require('../src/offers');
  const long = (n) => ({ ...TEXTS, later: 'x'.repeat(n) });
  const room = 5000 - written(offerOfEntry(long(1), { id: 'texts', network: 'verustest' }).offer).length / 2 + 1;
  for (const [n, isWell] of [[room, true], [room + 1, false]]) {
    const chain = chainOf(text('agent.services', [long(n)]), {});
    const m = machine(t, chain);
    assert.equal(await m.run(), isWell, m.text());
    assert.deepEqual([chain.blocks.length, m.held], [isWell ? 1 : 0, 0]);
  }
});

test('--dry-run shows it and sends nothing; --yes doesn\'t ask', async (t) => {
  const chain = chainOf();
  const m = machine(t, chain);
  assert.equal(await m.run({ dryRun: true }), true);
  assert.match(m.text(), /"packs":\[\{"id":"five"[^]*→ {2}agentplatform\.vrsctest::listing\.description {2}"made up"[^]*This was a look only\. Nothing was sent\./);
  assert.doesNotMatch(m.text(), /"hosting":/, 'no offer gets that any more');
  assert.match(m.said.at(-1), /What it didn't look at: whether another command or the dispatcher is writing on its VerusID or paying from its wallet right now\.[^]*the next block then/);
  assert.deepEqual([chain.sent, m.asked, m.held], [[], [], 0]);
  assert.equal(await m.run({ yes: true }), true);
  assert.deepEqual([chain.blocks.length, m.asked], [1, []]);
});

test('--dry-run looks at the coins too: with none, with too few, and with those of another address', async (t) => {
  const { utxos: [utxo] } = utxosFor(mine);
  const cases = [
    [[], /⚠️ {2}maple: it has no coins to pay for it with\. Send at least 0\.\d+ VRSCTEST to R\w+ first/],
    [[{ ...utxo, satoshis: 1000 }], /⚠️ {2}maple: it has 0\.00001 VRSCTEST, and that doesn't pay for it\. Send at least 0\.\d+9 VRSCTEST to R\w+ first/],
    [[{ ...utxo, address: 'RVV1RZzGPEuZHkVKbdjfYhWwnkFMWcXCWJ' }], /it has no coins/],
    [[mixed(mine.address, 5e8)], /it has no coins to pay for it with\. Send at least [^]* 5 VRSCTEST stay where they are, in 1 piece of money that holds another currency too/],
  ];
  for (const content of [BEFORE, LONG]) {
    for (const [utxos, why] of cases) {
      const chain = chainOf(content, { coins: { utxos } });
      const m = machine(t, chain);
      assert.equal(await m.run({ dryRun: true }), false, 'the real run would end there too');
      assert.match(m.text(), why);
      assert.match(m.said.at(-1), /This was a look only/);
      assert.equal(await machine(t, chain).run({ yes: true }), false);
      assert.deepEqual(chain.sent, []);
    }
    const chain = chainOf(content);
    const m = machine(t, chain);
    assert.equal(await m.run({ dryRun: true }), true);
    assert.doesNotMatch(m.text(), /coins|doesn't pay/);
  }
  // Enough for the first of two updates and not for both: that is said before one leaves.
  const whole = machine(t, chainOf(LONG, { rows: [ROW] }));
  await whole.run({ dryRun: true });
  const cost = Math.round(Number(/It takes 2 transactions[^]*costs (0\.\d+)/.exec(whole.text())[1]) * 1e8);
  const short = machine(t, chainOf(LONG, { rows: [ROW], coins: { utxos: [{ ...utxo, satoshis: cost - 1 }] } }));
  assert.equal(await short.run({ dryRun: true }), false);
  assert.match(short.text(), /Send at least 0\.00000001 VRSCTEST/);
});

test('what a seller had promised for disputes goes with the move, and they read how to promise it anew', async (t) => {
  const chain = chainOf({ ...BEFORE, ...text('terms.dispute', { systemCrashRefund: 40 }) });
  const m = machine(t, chain);
  assert.equal(await m.run({ dryRun: true }), true);
  assert.match(m.text(), /These terms go \(1\):\n {4}agentplatform::\S+ {2}\{"systemCrashRefund":40\}\n {2}What they say of money back holds on for the hires of before\. To promise it for the next ones: j41-dispatcher offer set maple <offer> --refund-percent <percent>/);
  const none = machine(t, chainOf({ ...text('listing.status', 'active'), ...text('agent.services', [CODE]) }));
  await none.run({ dryRun: true });
  assert.doesNotMatch(none.text(), /refund-percent|terms/);
});

test('of a seller with more than 100 listings at Junction41, those that have ended among them, all of them go along', async (t) => {
  const ended = Array.from({ length: 230 }, (_, i) => ({ ...ROW, id: `s-${i}`, name: `Old ${i}`, status: 'deprecated' }));
  const rows = [...ended, ROW];
  const chain = chainOf(BEFORE, { rows });
  const asked = [];
  const page = (from) => ({ data: structuredClone(rows.slice(from, from + 100)), meta: { total: rows.length, limit: 100, offset: from, hasMore: from + 100 < rows.length } });
  chain.client.getMyServices = async () => page(0);
  chain.client.request = async (method, url) => { asked.push(`${method} ${url}`); return page(Number(new URL(url, 'http://x').searchParams.get('offset'))); };
  const m = machine(t, chain);
  assert.equal(await m.run(), true, m.text());
  assert.deepEqual(asked, ['GET /v1/me/services?limit=100&offset=100', 'GET /v1/me/services?limit=100&offset=200']);
  isMoved(chain);
  // A page that doesn't come: nothing is moved, or one of them would be gone from the market without a word.
  const short = chainOf(BEFORE, { rows });
  short.client.getMyServices = async () => page(0);
  short.client.request = async () => ({ data: [] });
  const n = machine(t, short);
  assert.equal(await n.run(), false);
  assert.match(n.text(), /has more listings of it, and gave none/);
  assert.deepEqual(short.sent, []);
});

test('a key under both names: the new one counts, and a person is told', async (t) => {
  const chain = chainOf({ [oldStatus]: [makeSubDD(oldStatus, 'active')], [newStatus]: [makeSubDD(newStatus, 'invite')], ...text('agent.markup', '3'), ...text('agent.markup', '4', 'new') }, {});
  const m = machine(t, chain);
  assert.equal(await m.run(), true, m.text());
  assert.match(m.text(), /markup is there under both names: agentplatform\.vrsctest::agent\.markup counts, and the old one goes/);
  assert.deepEqual([statusNow(chain), textNow(chain, 'agent.markup')], ['invite', '4']);
});

test('one with none of our keys: it says so, and does nothing', async (t) => {
  for (const content of [{ [FOREIGN]: ['00ff'] }, {}]) {
    for (const dryRun of [true, false]) {
      const chain = chainOf(content);
      const m = machine(t, chain);
      assert.equal(await m.run({ dryRun }), true);
      assert.deepEqual(m.said, ['✅ maple: it has none of Junction41\'s keys yet, so there is nothing to move. Publish its profile first.']);
      assert.deepEqual([chain.sent, m.asked, m.held], [[], [], 0]);
    }
  }
});

/** So much that it takes two updates, and one listing that only Junction41 has. */
const LONG = { ...BEFORE, [at('agent.services', 'before')]: [makeSubDD(at('agent.services', 'before'), JSON.stringify([CODE, { ...TEXTS, description: 'y'.repeat(900) }]))], [FOREIGN]: ['00ff', 'ab'.repeat(3800)] };

test('what doesn\'t fit goes into the next update, and the sovagent is closed until all is there', async (t) => {
  const chain = chainOf(LONG);
  const m = machine(t, chain);
  const states = [];
  m.deps.sleep = async () => { chain.mine(); states.push([statusNow(chain), Object.keys(chain.offers()).length]); };
  assert.equal(await m.run(), true, m.text());
  assert.match(m.text(), /It takes 2 transactions, one after the other[^]*Until the last one is in a block the sovagent takes no hires/);
  assert.equal(states.length, 2);
  assert.equal(states[0][0], 'inactive');
  assert.ok(states[0][1] < 3);
  assert.deepEqual(states[1], ['active', 3]);
  assert.equal(new Set(chain.updates.slice(1).map((u) => u.identity.contentmultimap[at('listing.since')][0])).size, 1);
});

test('it is stopped at any point: the next run finishes it, and each update counts once', async (t) => {
  /** One run in which the `stop`-th thing it waits for never comes, as when the program is killed there. Gives what that was, or null when it was done before. */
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
  for (const [content, blocks] of [[BEFORE, 1], [LONG, 2]]) {
    const seen = [];
    for (const arrives of [false, true]) {
      for (const blockMeanwhile of [false, true]) {
        for (let stop = 1; ; stop += 1) {
          const chain = chainOf(content);
          const m = machine(t, chain);
          const where = await killedAt(chain, m, stop, arrives);
          if (where === null) break;
          seen.push(where);
          const what = `${blocks} updates, stopped at ${where} (${stop})${arrives ? ', which arrived' : ''}${blockMeanwhile ? ', and a block came' : ''}`;
          if (blockMeanwhile) chain.mine();
          const next = machine(t, chain, { dir: m.dir });
          assert.equal(await next.run(), true, `${what}\n${next.text()}`);
          assert.deepEqual([chain.blocks.length, new Set(chain.sent).size], [blocks, blocks], `${what}: the same transactions`);
          assert.equal(fs.existsSync(next.note), false, what);
          assert.match(next.text(), /✅ maple: (moved, and read back|it has moved to offers already)/, what);
          if (content === BEFORE) isMoved(chain, what);
          else assert.deepEqual([Object.keys(chain.offers()).length, statusNow(chain)], [3, 'active'], what);
        }
      }
    }
    for (const where of ['getIdentityRaw', 'getMyServices', 'getUtxos', 'getChainInfo', 'broadcast', 'coins', 'confirm', 'refresh', 'sleep', 'writing']) assert.ok(seen.includes(where), where);
  }
});

test('its block is below the number, because one was replaced: it is written anew, and what counts is all of it', async (t) => {
  for (const [content, more] of [[BEFORE, 1], [LONG, 2]]) {
    const chain = chainOf(content);
    let isFirst = true;
    const m = machine(t, chain, { deps: { sleep: async () => { chain.mine(isFirst ? { at: 100 } : {}); isFirst = false; } } });
    assert.equal(await m.run(), true, m.text());
    assert.match(m.text(), /its block is below the number that it names, because a block was replaced\. It is written again/);
    assert.ok(chain.blocks.length > more);
    assert.deepEqual([chain.content().refused, Object.keys(chain.offers()).length, statusNow(chain)], [null, 3, 'active']);
  }
});

test('begun before: it isn\'t asked again, and what the network doesn\'t take any more is made anew', async (t) => {
  const chain = chainOf();
  const m = machine(t, chain, { deps: { sleep: async () => { throw new Error('stopped'); } } });
  await m.run();
  const first = chain.sent[0];
  assert.equal(JSON.parse(fs.readFileSync(m.note, 'utf8')).sent.txid, first);
  chain.waiting = null; // it fell out of the pool, and has expired
  chain.refuse = (txid) => (txid === first ? new Error('tx-expiring-soon') : null);
  const look = machine(t, chain, { dir: m.dir });
  assert.equal(await look.run({ dryRun: true }), true);
  assert.match(look.text(), /was begun before \([0-9a-f]{64}\), and this command goes on with it\.\n[^]*Nothing was sent/);
  const next = machine(t, chain, { dir: m.dir, deps: { expiryForIdentity: () => 999 } });
  assert.equal(await next.run(), true);
  assert.match(next.text(), new RegExp(`its move was begun before \\(${first}\\)[^]*doesn't take that one any more \\(tx-expiring-soon\\)`));
  assert.deepEqual([next.asked, chain.sent.length, chain.blocks], [[], 2, [chain.sent[1]]]);
  assert.deepEqual(next.stamps, [chain.sent[1]]);
  isMoved(chain);
});

test('a move that 2.42 began goes first, and then this one', async (t) => {
  const { moveToNewKeys } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
  const older = async () => {
    const chain = chainOf();
    const { data } = await chain.client.getIdentityRaw();
    const { contentmultimap } = moveToNewKeys({ identity: shown(chain.held()), network: 'verustest' });
    const rawhex = sdkBuild({ wif: mine.wif, network: 'verustest', identityData: data, utxos: utxosFor(mine).utxos, vdxfAdditions: contentmultimap, clearContentmultimap: true, expiryHeight: 200 });
    const m = machine(t, chain);
    fs.writeFileSync(m.note, JSON.stringify({ txid: require('@bitgo/utxo-lib').Transaction.fromHex(rawhex, require('@bitgo/utxo-lib').networks.verustest).getId(), spends: chain.output.txid, at: 1, rawhex }));
    return { chain, m };
  };
  const { chain, m } = await older();
  assert.equal(await m.run(), true, m.text());
  assert.match(m.text(), /that one is in a block\. It was made by an older version, and its listings aren't offers yet: run this again/);
  assert.deepEqual([m.asked, chain.content()], [[], undefined]);
  assert.equal(await m.run(), true, m.text());
  isMoved(chain);
  const late = await older();
  late.chain.refuse = () => new Error('tx-expiring-soon');
  assert.equal(await late.m.run(), false);
  assert.match(late.m.text(), /doesn't take [0-9a-f]{64} any more \(tx-expiring-soon\)\. Nothing was changed\. Run this again/);
  late.chain.refuse = null;
  assert.equal(await late.m.run(), true);
  isMoved(late.chain);
});

test('a refusal leaves nothing behind; no answer to the broadcast is no refusal; a refusal of the second update keeps the note', async (t) => {
  const chain = chainOf();
  chain.refuse = () => new Error('bad-txns-inputs-spent');
  const m = machine(t, chain);
  assert.equal(await m.run(), false);
  assert.match(m.text(), /❌ maple: Another program changed this VerusID[^\n]*Nothing was written\. Run the same command again in a minute or two: it reads everything anew\.$/);
  assert.deepEqual([fs.existsSync(m.note), m.stamps, m.held], [false, [], 0]);

  const { broadcast } = chain.client;
  chain.refuse = null;
  chain.client.broadcast = async (hex) => { await broadcast(hex); throw Object.assign(new Error('timeout'), { broadcastAmbiguous: true }); };
  const next = machine(t, chain, { dir: m.dir });
  assert.equal(await next.run(), true);
  assert.match(next.text(), /isn't known whether [0-9a-f]{64} arrived[^]*✅ maple: moved/);

  const two = chainOf(LONG);
  two.refuse = () => (two.blocks.length ? new Error('mempool full') : null);
  const n = machine(t, two);
  assert.equal(await n.run(), false);
  assert.match(n.text(), /wasn't taken \(mempool full\)\. Run this again: it goes on from there/);
  assert.equal(statusNow(two), 'inactive');
  two.refuse = null;
  const again = machine(t, two, { dir: n.dir });
  assert.equal(await again.run(), true, again.text());
  assert.deepEqual([again.asked, statusNow(two), Object.keys(two.offers()).length], [[], 'active', 3]);
});

test('while an update of another command waits for its block, nothing is moved from the state before it', async (t) => {
  const home = process.env.HOME;
  process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'keys-move-home-'));
  t.after(() => { fs.rmSync(process.env.HOME, { recursive: true, force: true }); process.env.HOME = home; });
  const chain = chainOf();
  const m = machine(t, chain);
  const iAddress = prim.Identity.fromJson(chain.held()).getIdentityAddress();
  m.agent.key = keyOf({ ...mine, iAddress });
  const status = chain.client.getTxStatus;
  chain.client.getTxStatus = async (txid) => (txid === 'd'.repeat(64) ? { txid, confirmations: 0 } : status(txid));
  require('../src/last-write').keepWrite(iAddress, 'd'.repeat(64));
  assert.equal(await m.run(), false);
  assert.match(m.text(), /An earlier change of this VerusID isn't in a block yet[^\n]*Nothing was written\. Try again in a few minutes\./);
  assert.deepEqual([chain.sent, fs.existsSync(m.note)], [[], false]);

  chain.client.getTxStatus = async (txid) => (txid === 'd'.repeat(64) ? { txid, confirmations: 1 } : status(txid));
  assert.equal(await m.run(), true, m.text());
  isMoved(chain);
});

test('another write came first: before the question was answered nothing is sent, after it the move is not called done', async (t) => {
  const chain = chainOf();
  const m = machine(t, chain, { deps: { confirm: async () => { chain.elsewhere(); return true; } } });
  assert.equal(await m.run(), false);
  assert.match(m.text(), /was changed since you were shown it\. Nothing was moved/);
  assert.equal(chain.sent.length, 0);

  const later = chainOf();
  const n = machine(t, later, { deps: { sleep: async () => later.elsewhere() } });
  assert.equal(await n.run(), false);
  assert.match(n.text(), /another write on its identity came first/);
  assert.equal(fs.existsSync(n.note), false);

  // It was stopped, and somebody else wrote another price before the next run: that one is moved, not the one that was planned.
  const third = chainOf();
  const o = machine(t, third, { deps: { sleep: async () => { throw new Error('stopped'); } } });
  await o.run();
  third.elsewhere((cmm) => Object.assign(cmm, text('agent.services', [{ ...TEXTS, pricing: [{ currency: 'VRSCTEST', amount: '7' }] }])));
  const p = machine(t, third, { dir: o.dir });
  assert.equal(await p.run(), true, p.text());
  assert.deepEqual([p.asked.length, third.offers().texts.price], [1, [{ currency: 'VRSCTEST', amount: '7' }]]);

  // After the first of two updates somebody writes a review: the second one goes on from that.
  const two = chainOf(LONG);
  const q = machine(t, two, { deps: { sleep: async () => { two.mine(); throw new Error('stopped'); } } });
  await q.run();
  two.elsewhere((cmm) => { delete cmm[at('listing.offer')]; cmm[newReview] = [review(2, newReview)]; });
  const r = machine(t, two, { dir: q.dir });
  assert.equal(await r.run(), true, r.text());
  assert.deepEqual([r.asked, statusNow(two), Object.keys(two.offers()).length], [[], 'active', 3]);
});

test('what stands on chain is compared with what was signed, and a block that doesn\'t come is said', async (t) => {
  const chain = chainOf();
  const m = machine(t, chain, { deps: { sleep: async () => {
    chain.mine();
    chain.output.scriptHex = realIdentityData(text('listing.status', 'active', 'new'), mine).prevOutput.scriptHex;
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
  const chains = { maple: chainOf(), birch: chainOf(BEFORE, { coins: { utxos: [] } }), cedar: chainOf({ ...text('listing.status', 'active', 'new'), [at('listing.since')]: [hexOf('90')], [at('listing.offer')]: [hexOf(JSON.stringify(REVIEW))] }, {}), aspen: chainOf() };
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'keys-move-all-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  for (const id of Object.keys(chains)) fs.mkdirSync(path.join(base, id));
  const m = machine(t, chains.maple, { deps: {
    agentDir: (id) => path.join(base, id), clientOf: async ({ id }) => chains[id].client, sleep: async () => { for (const c of Object.values(chains)) c.mine(); },
  } });
  const agents = Object.keys(chains).map((id) => ({ ...m.agent, id, identity: `${id}.agentplatform@` }));
  assert.equal(await runKeysMove({ agents, deps: m.deps }), false, 'not all of it is done');
  assert.deepEqual(m.asked, ['Move these 3 sovagents to offers?']);
  assert.deepEqual(Object.values(chains).map((c) => c.blocks.length), [1, 0, 0, 1]);
  assert.match(m.text(), /❌ birch: it has no coins/);
  assert.match(m.text(), /✅ cedar: it has moved to offers already/);
});

// ── a long history ───────────────────────────────────────────────────────────

/** A seller who has moved and had so many updates since: their first listing ended, and the price of the second changed. */
function longChain(updates) {
  const { [FOREIGN]: foreign } = BEFORE;
  const chain = offerChain({ ...text('listing.status', 'active', 'new'), [at('listing.since')]: [hexOf('100')], [at('listing.kind')]: [hexOf('agent')], [at('listing.offer')]: [REVIEW, TRANSLATE].map((o) => hexOf(JSON.stringify(o))), [FOREIGN]: foreign }, mine);
  const write = (offer) => chain.elsewhere((cmm) => { if (offer) cmm[at('listing.offer')] = [hexOf(JSON.stringify(offer))]; else delete cmm[at('listing.offer')]; });
  write({ ...REVIEW, status: 'retired' });
  write({ ...TRANSLATE, price: [{ currency: 'VRSCTEST', amount: '0.75' }] });
  while (chain.updates.length < updates) write();
  return chain;
}

test(`after ${RENEW_AT} updates it begins anew by itself, with everything that counts, and says it once`, async (t) => {
  assert.equal(RENEW_AT, 150);
  const chain = longChain(149);
  const m = machine(t, chain);
  const go = () => renew({ agent: m.agent, client: chain.client, deps: m.deps });
  assert.equal(await go(), false);
  assert.deepEqual([chain.sent, m.said], [[], []]);
  chain.elsewhere();
  const before = chain.offers().translate;
  assert.equal(await go(), true);
  assert.deepEqual([chain.content().since, chain.content().updates, chain.offers()], [250, 1, { translate: before }], 'one that has ended stays in the history');
  assert.deepEqual([statusNow(chain), chain.held().contentmultimap[FOREIGN], m.asked], ['active', ['00ff', 'abcd'], []]);
  assert.equal(m.said.filter((line) => /its VerusID had many updates \(150\), so its offers were written anew, as they were/.test(line)).length, 1);
  assert.equal(await go(), false);
});

test('a renewal leaves no offer standing that isn\'t in it: what ended is gone from the VerusID, also where nothing is for sale any more', async (t) => {
  const chain = longChain(147);
  const stood = { ...TRANSLATE, id: 'not-mine', name: 'Not mine' };
  for (const offer of [stood, { ...TRANSLATE, status: 'retired' }, { ...stood, status: 'retired' }]) chain.elsewhere((cmm) => { cmm[at('listing.offer')] = [hexOf(JSON.stringify(offer))]; });
  assert.equal(chain.held().contentmultimap[at('listing.offer')].length, 1, 'the last one stands there still');
  const m = machine(t, chain);
  assert.equal(await renew({ agent: m.agent, client: chain.client, deps: m.deps }), true, m.text());
  assert.deepEqual([Object.hasOwn(chain.held().contentmultimap, at('listing.offer')), chain.offers()], [false, {}]);
});

test('a renewal that was cut off goes on, and one that Junction41 doesn\'t add up any more is read out of the history', async (t) => {
  const chain = longChain(150);
  const m = machine(t, chain, { deps: { sleep: async () => { throw new Error('stopped'); } } });
  await assert.rejects(renew({ agent: m.agent, client: chain.client, deps: m.deps }), /stopped/);
  chain.mine();
  const next = machine(t, chain, { dir: m.dir });
  assert.equal(isRenewalDue((await chain.client.getIdentityRaw()).data, m.dir), true);
  assert.equal(await renew({ agent: next.agent, client: chain.client, deps: next.deps }), true);
  assert.deepEqual([chain.blocks.length, fs.existsSync(next.note), Object.keys(chain.offers())], [1, false, ['translate']]);

  for (const ask of ['renew', 'keys move']) {
    const long = longChain(203);
    assert.equal(long.content().refused, 'history_too_long');
    const n = machine(t, long);
    assert.equal(ask === 'renew' ? await renew({ agent: n.agent, client: long.client, deps: n.deps }) : await n.run(), true, n.text());
    assert.deepEqual([long.content().refused, long.offers().translate.price[0].amount, Object.keys(long.offers()).length], [null, '0.75', 1]);
  }
  // Another write came between the plan and the block: it is planned anew, with that in it.
  const third = longChain(150);
  const o = machine(t, third, { deps: { sleep: async () => { throw new Error('stopped'); } } });
  await assert.rejects(renew({ agent: o.agent, client: third.client, deps: o.deps }), /stopped/);
  third.elsewhere((cmm) => { cmm[at('listing.offer')] = [hexOf(JSON.stringify({ ...TRANSLATE, price: [{ currency: 'VRSCTEST', amount: '9' }] }))]; });
  const p = machine(t, third, { dir: o.dir });
  assert.equal(await renew({ agent: p.agent, client: third.client, deps: p.deps }), true, p.text());
  assert.equal(third.offers().translate.price[0].amount, '9');
});

test('a history that ends before what stands there now: nothing is made of it, for a renewal nor for a move that was cut off', async (t) => {
  const withOutputs = (chain, last) => {
    const { getIdentityHistory } = chain.client;
    chain.client.getIdentityHistory = async (o) => {
      const { data: { history } } = await getIdentityHistory(o);
      return { data: { history: history.map((e, i) => ({ ...e, output: { txid: i === history.length - 1 ? chain.output.txid : String(i).padStart(64, '0'), voutnum: 0 } })).slice(0, last) } };
    };
    return chain;
  };
  const long = withOutputs(longChain(203), -1);
  const m = machine(t, long);
  await assert.rejects(renew({ agent: m.agent, client: long.client, deps: m.deps }), /its newest update isn't among those that can be read yet\. Try again in a few minutes/);
  assert.equal(await machine(t, long).run(), false);
  const chain = chainOf();
  await machine(t, chain).run();
  const n = machine(t, withOutputs(chain, -1));
  assert.equal(await n.run(), false);
  assert.match(n.said.at(-1), /whether all of it is there can't be said \(its newest update isn't among those that can be read yet/);
  assert.deepEqual([long.sent.length, chain.sent.length], [0, 1]);

  const whole = withOutputs(longChain(203));
  const w = machine(t, whole);
  assert.equal(await renew({ agent: w.agent, client: whole.client, deps: w.deps }), true, w.text());
});

// ── two of them at once ──────────────────────────────────────────────────────

const txidOf = (hex) => Transaction.fromHex(hex, networks.verustest).getId();
/** The wallet of one sovagent as cli.js keeps it: one command at a time, and what isn't in a block yet stops everybody but the one who names it. */
function walletOf(chain) {
  const wallet = { stamp: null, isLocked: false };
  wallet.coins = async (client, id, ours) => {
    if (wallet.isLocked) return { no: 'another command is using its wallet right now.' };
    if (wallet.stamp && chain.waiting && wallet.stamp !== ours) return { no: 'a transaction of its wallet isn\'t in a block yet.' };
    wallet.isLocked = true;
    return { stamp: (s) => { wallet.stamp = s.txid; }, unstamp: (txid) => { if (wallet.stamp === txid) wallet.stamp = null; }, release: () => { wallet.isLocked = false; } };
  };
  return wallet;
}
/** All of LONG, and the sovagent takes hires. */
const isAllThere = (chain) => assert.deepEqual([Object.keys(chain.offers()).sort(), chain.content().refused, statusNow(chain)], [['code-review', 'duskseek', 'texts'], null, 'active']);
/** As a node does it: while one transaction waits, no other that spends the same output is taken. */
const asNode = (chain) => { chain.refuse = (txid) => (chain.waiting && txidOf(chain.waiting) !== txid ? new Error('18: txn-mempool-conflict') : null); };

for (const isStampThere of [true, false]) {
  test(`two runs at once, and the first is closed while it waits: the second leaves its note alone, and the next run finishes it (${isStampThere ? 'the wallet knows of it' : 'the wallet doesn\'t know of it any more'})`, async (t) => {
    const chain = chainOf(LONG);
    asNode(chain);
    const wallet = walletOf(chain);
    let hasSent;
    const firstHasSent = new Promise((r) => { hasSent = r; });
    const a = machine(t, chain, { deps: { coins: wallet.coins, sleep: async () => { hasSent(); await new Promise(() => {}); } } }); // closed there with Ctrl-C
    const b = machine(t, chain, { dir: a.dir, deps: { coins: wallet.coins, confirm: async () => {
      a.run();
      await firstHasSent;
      chain.height += 1; // a block without it, so the second one's transaction would be another
      if (!isStampThere) wallet.stamp = null;
      return true;
    } } });
    assert.equal(await b.run(), false);
    assert.match(b.said.at(-1), isStampThere ? /a transaction of its wallet isn't in a block yet/ : /a move of it is on its way already \([0-9a-f]{64}\)[^]*Run this again/);
    assert.deepEqual([chain.sent.length, JSON.parse(fs.readFileSync(a.note, 'utf8')).sent.txid], [1, chain.sent[0]], 'the note is that of the first run');
    chain.mine();
    const c = machine(t, chain, { dir: a.dir });
    assert.equal(await c.run(), true, c.text());
    assert.deepEqual([c.asked, chain.blocks.length], [[], 2]);
    isAllThere(chain);
  });
}

test('two runs that go on with the same move: the slower one doesn\'t write over what the other has sent', async (t) => {
  const chain = chainOf(LONG);
  asNode(chain);
  const wallet = walletOf(chain);
  const first = machine(t, chain, { deps: { coins: wallet.coins, sleep: async () => { throw new Error('stopped'); } } });
  await first.run();
  let hasSent;
  const otherHasSent = new Promise((r) => { hasSent = r; });
  let looks = 0;
  const other = machine(t, chain, { dir: first.dir, deps: { coins: wallet.coins, sleep: async () => { looks += 1; if (looks === 1) { chain.mine(); return; } hasSent(); await new Promise(() => {}); } } });
  const slow = machine(t, chain, { dir: first.dir, deps: { coins: wallet.coins, sleep: async () => {
    if (looks) throw new Error('it waits for one of its own');
    other.run();
    await otherHasSent;
    chain.height += 1;
    wallet.stamp = null;
  } } });
  assert.equal(await slow.run(), false);
  assert.match(slow.said.at(-1), /is on its way already/);
  assert.equal(JSON.parse(fs.readFileSync(first.note, 'utf8')).sent.txid, chain.sent.at(-1));
  chain.mine();
  const last = machine(t, chain, { dir: first.dir });
  assert.equal(await last.run(), true, last.text());
  assert.equal(chain.blocks.length, 2, 'and nothing is written twice');
  isAllThere(chain);
});

test('a move that was cut off and whose note is gone: it says what is missing, asks, and writes only that', async (t) => {
  const chain = chainOf(LONG);
  const m = machine(t, chain, { deps: { sleep: async () => { chain.mine(); throw new Error('stopped'); } } });
  await m.run();
  assert.deepEqual([statusNow(chain), Object.keys(chain.offers()).length < 3], ['inactive', true]);
  const { since } = chain.content();

  const look = machine(t, chain); // another folder, so without the note
  assert.equal(await look.run({ dryRun: true }), true, look.text());
  assert.doesNotMatch(look.text(), /nothing to do/);
  assert.match(look.text(), /its move was cut off/);
  const n = machine(t, chain);
  assert.equal(await n.run(), true, n.text());
  assert.deepEqual(n.asked, ['Finish the move of maple?']);
  assert.match(n.text(), /These listings aren't there yet[^]*texts {2}\{/);
  assert.match(n.text(), /takes hires again[^]*It takes 1 transaction and costs/);
  assert.deepEqual([chain.blocks.length, chain.content().since], [2, since], 'what counts already isn\'t written again');
  isAllThere(chain);
  assert.equal(await n.run(), true);
  assert.match(n.said.at(-1), /it has moved to offers already\. There is nothing to do/);
});

test('a move that was cut off and whose note is gone: a listing that Junction41 has paused since then is named, with how it is opened again', async (t) => {
  for (const [status, isNamed] of [['inactive', true], ['active', false]]) {
    const rows = [{ ...ROW }];
    const chain = chainOf(LONG, { rows });
    chain.client.getMyServices = async () => ({ data: structuredClone(rows) });
    await machine(t, chain, { deps: { sleep: async () => { chain.mine(); throw new Error('stopped'); } } }).run();
    assert.equal(chain.offers().duskseek, undefined, 'the one that only Junction41 has is still missing');
    rows[0].status = status; // Junction41 pauses what isn't among the offers
    const look = machine(t, chain);
    assert.equal(await look.run({ dryRun: true }), true, look.text());
    const n = machine(t, chain);
    assert.equal(await n.run(), true, n.text());
    for (const m of [look, n]) assert.equal(/Paused at Junction41, and so in its offer too: duskseek\.[^]*j41-dispatcher activate maple/.test(m.text()), isNamed, m.text());
    assert.equal(chain.offers().duskseek.status, status);
  }
});

test('a move that was cut off, and whose listings came there by another way: it is still closed, so the rest is that it opens again', async (t) => {
  const chain = chainOf(LONG);
  const m = machine(t, chain, { deps: { sleep: async () => { chain.mine(); throw new Error('stopped'); } } });
  await m.run();
  const { goal } = JSON.parse(fs.readFileSync(m.note, 'utf8'));
  chain.elsewhere((cmm) => { cmm[at('listing.offer')] = goal.offers.filter(({ id }) => !chain.offers()[id]).map(({ hex }) => hex); });
  assert.equal(statusNow(chain), 'inactive');
  const n = machine(t, chain);
  assert.equal(await n.run(), true, n.text());
  assert.deepEqual([n.asked, chain.sent.length], [['Finish the move of maple?'], 2]);
  assert.match(n.text(), /It takes no hires since then/);
  assert.doesNotMatch(n.text(), /aren't there yet/);
  isAllThere(chain);
});

test('one that was closed before its move stays closed, and nothing is left to do', async (t) => {
  for (const content of [BEFORE, LONG]) {
    const chain = chainOf({ ...content, ...text('listing.status', 'inactive', 'before') });
    assert.equal(await machine(t, chain).run(), true);
    const n = chain.sent.length;
    const m = machine(t, chain);
    assert.equal(await m.run(), true, m.text());
    assert.match(m.said.at(-1), /it has moved to offers already\. There is nothing to do/);
    assert.deepEqual([m.asked, chain.sent.length, statusNow(chain)], [[], n, 'inactive']);
  }
});

test('it has moved already: also where the seller closed it, ended a listing or renamed one, and not where their listings of before can\'t be read', async (t) => {
  const chain = chainOf();
  await machine(t, chain).run();
  const write = (offer, status) => chain.elsewhere((cmm) => {
    delete cmm[at('listing.offer')];
    if (offer) cmm[at('listing.offer')] = [hexOf(JSON.stringify({ ...chain.offers()[offer.id], ...offer }))];
    if (status) cmm[newStatus] = [makeSubDD(newStatus, status)];
  });
  write({ id: 'texts', status: 'retired' });
  write({ id: 'code-review', name: 'Reviews' }, 'inactive');
  const m = machine(t, chain);
  assert.equal(await m.run(), true, m.text());
  assert.match(m.said.at(-1), /✅ maple: it has moved to offers already\. There is nothing to do/);
  chain.client.getIdentityHistory = async () => { throw new Error('no answer'); };
  assert.equal(await m.run(), false);
  assert.match(m.said.at(-1), /❌ maple: it has moved to offers, but whether all of it is there can't be said \(no answer\)\. Nothing was changed/);
  assert.equal(chain.sent.length, 1);
});

test('a renewal that was cut off and whose note is gone: every offer comes back as it was last, and what is on the disk holds all of them', async (t) => {
  const offer = (id, more) => ({ ...REVIEW, id, name: id, text: 'y'.repeat(900), ...more });
  const write = (chain, one) => chain.elsewhere((cmm) => { delete cmm[at('listing.offer')]; if (one) cmm[at('listing.offer')] = [hexOf(JSON.stringify(one))]; });
  const chain = offerChain({ ...text('listing.status', 'active', 'new'), [at('listing.since')]: [hexOf('100')], [at('listing.kind')]: [hexOf('agent')], [at('listing.offer')]: [hexOf(JSON.stringify(offer('one')))], [FOREIGN]: ['ab'.repeat(3500)] }, mine);
  const price = [{ currency: 'VRSCTEST', amount: '7' }];
  for (const one of [offer('two'), offer('three'), offer('over'), offer('over', { status: 'retired' }), offer('one', { price }), offer('three', { price })]) write(chain, one);
  while (chain.updates.length < 150) write(chain);
  const stopped = () => { throw new Error('stopped'); };
  const m = machine(t, chain, { deps: { sleep: async () => { chain.mine(); stopped(); } } });
  await assert.rejects(renew({ agent: m.agent, client: chain.client, deps: m.deps }), /stopped/);
  assert.deepEqual([statusNow(chain), Object.keys(chain.offers()).length < 3], ['inactive', true]);

  const n = machine(t, chain, { deps: { sleep: async () => stopped() } });
  assert.equal(await n.run(), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(n.note, 'utf8')).goal.offers.map((o) => o.id).sort(), ['one', 'three', 'two'], 'if its block is replaced, all of them are written anew');
  chain.mine();
  const o = machine(t, chain, { dir: n.dir });
  assert.equal(await o.run(), true, o.text());
  const now = chain.offers();
  assert.deepEqual([Object.keys(now).sort(), now.one.price, now.three.price, now.two.price, statusNow(chain), chain.content().refused], [['one', 'three', 'two'], price, price, REVIEW.price, 'active', null]);
});

test('one that was set up with offers and never turned on wasn\'t closed by a move', async (t) => {
  const first = { [at('listing.since')]: [hexOf('101')], [at('listing.kind')]: [hexOf('agent')], [at('listing.offer')]: [hexOf(JSON.stringify(REVIEW))], ...text('listing.status', 'inactive', 'new') };
  for (const before of [{}, { [FOREIGN]: ['00ff'] }]) {
    const chain = offerChain(before, mine);
    chain.elsewhere((cmm) => { Object.assign(cmm, first); });
    const m = machine(t, chain);
    assert.equal(await m.run(), true, m.text());
    assert.match(m.said.at(-1), /it has moved to offers already\. There is nothing to do/);
    assert.deepEqual([chain.sent, m.asked], [[], []]);
  }
});

test('a renewal goes by what stands there when it is sent', async (t) => {
  const chain = longChain(150);
  const m = machine(t, chain);
  // While its plan is made and before the wallet is its own, the seller ends their listing, and that gets its block.
  let isDone = false;
  m.deps.writing = async () => { if (!isDone) chain.elsewhere((cmm) => { cmm[at('listing.offer')] = [hexOf(JSON.stringify({ ...TRANSLATE, status: 'retired' }))]; }); isDone = true; return null; };
  await assert.rejects(renew({ agent: m.agent, client: chain.client, deps: m.deps }), /its identity was changed at the same time/);
  assert.deepEqual([chain.sent.length, chain.offers().translate.status, fs.existsSync(m.note)], [0, 'retired', false]);
  assert.equal(await renew({ agent: m.agent, client: chain.client, deps: m.deps }), true);
  assert.equal(chain.offers().translate, undefined);
});

// ── What is sold: listing.kind ───────────────────────────────────────────────

const CATALOG = 'a'.repeat(64);
const SHELF = { name: 'Prices', turnaround: '1 day', status: 'active', serviceType: 'dataset', pricing: [{ currency: 'VRSCTEST', amount: '1' }], sovguard: false, catalog: CATALOG };
const DATA = { ...text('listing.status', 'active'), ...text('terms.policy', { kind: 'data' }), ...text('agent.services', [SHELF]) };
const kindNow = (chain) => textNow(chain, 'listing.kind');

test('what it sells comes from its VerusID; where Junction41 or keys.json says something else, nothing is written, and a person can name it', async (t) => {
  // Junction41 hasn't read its first updates yet, so to it this seller is what everybody is at first.
  const chain = chainOf(DATA, { kind: 'agent' });
  const m = machine(t, chain);
  assert.equal(await m.run(), false);
  assert.match(m.text(), /its VerusID says data, Junction41 says agent[^]*may not have read[^]*in a few minutes[^]*keys move maple --kind data\. Nothing was changed\./);
  assert.deepEqual([chain.sent, m.asked], [[], []]);
  assert.equal(await m.run({ kind: 'agent' }), false, 'the VerusID counts');
  assert.match(m.said.at(-1), /its VerusID says that it sells data/);
  assert.equal(await m.run({ kind: 'data' }), true, m.text());
  assert.deepEqual([kindNow(chain), Object.keys(chain.offers())], ['data', ['prices']]);

  const here = machine(t, chainOf(DATA, { kind: 'data' }));
  here.agent.kind = 'model';
  assert.equal(await here.run(), false);
  assert.match(here.text(), /its VerusID says data, keys\.json here says model/);
  here.agent.kind = 'data';
  assert.equal(await here.run(), true, here.text());

  // One from before the kinds: its VerusID says nothing, and then the other two have to agree.
  const old = machine(t, chainOf(undefined, { kind: 'agent' }));
  old.agent.kind = 'compute';
  assert.equal(await old.run(), false);
  assert.match(old.text(), /keys\.json here says compute, Junction41 says agent/);
  assert.equal(await old.run({ kind: 'data' }), false, 'a kind that nobody says');
  assert.equal(await old.run({ kind: 'compute' }), true, old.text());
});

/** One whose move wrote the wrong kind: `offers` stand there after it, and `before` is what its VerusID said until then. */
function wronglyMoved(offers, { before = DATA, kind = 'agent' } = {}) {
  const chain = chainOf(before, { kind });
  chain.elsewhere((c) => {
    for (const key of Object.keys(c)) delete c[key];
    Object.assign(c, { ...text('listing.status', 'active', 'new'), [at('listing.since')]: [hexOf('101')], [at('listing.kind')]: [hexOf(kind)], ...(offers.length && { [at('listing.offer')]: offers.map((o) => hexOf(JSON.stringify(o))) }) });
  });
  return chain;
}
const SHELF_OFFER = { v: 1, id: 'prices', name: 'Prices', status: 'active', data: { catalog: CATALOG } };

test('a move that wrote the wrong kind is put right by the same command, where everything that it offers is of the kind from before', async (t) => {
  for (const offers of [[SHELF_OFFER], []]) {
    const chain = wronglyMoved(offers, { before: offers.length ? DATA : { ...DATA, ...text('agent.services', []) } });
    const look = machine(t, chain);
    assert.equal(await look.run({ dryRun: true }), true, look.text());
    assert.match(look.text(), /listing\.kind says agent, and before its move its VerusID said data/);
    assert.doesNotMatch(look.text(), /cut off/);
    const m = machine(t, chain);
    m.agent.kind = 'data';
    assert.equal(await m.run(), true, m.text());
    assert.deepEqual([m.asked, kindNow(chain), statusNow(chain), chain.content().since, Object.keys(chain.offers()), chain.sent.length], [['Put this right for maple?'], 'data', 'active', 101, offers.map((o) => o.id), 1]);
    assert.equal(await m.run(), true);
    assert.match(m.said.at(-1), /There is nothing to do/);
  }
  // It sells work since then, or keys.json says the same as the VerusID now: nobody can say that this is wrong.
  const both = machine(t, wronglyMoved([SHELF_OFFER, REVIEW]));
  assert.equal(await both.run(), true);
  assert.match(both.text(), /There is nothing to do/);
  const same = machine(t, wronglyMoved([SHELF_OFFER]));
  same.agent.kind = 'agent';
  assert.equal(await same.run(), true);
  assert.match(same.text(), /There is nothing to do/);
});
