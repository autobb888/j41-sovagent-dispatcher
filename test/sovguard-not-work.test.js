'use strict';
process.env.NODE_ENV = 'test';
/**
 * SovGuard in a hire that isn't work: data, a skill, a computer, the calls of a model. Junction41's reads nothing there on either side, whatever is entered or stands in a listing: who buys
 * these reads that Junction41 doesn't get them. A SovGuard of the seller's own does read what the buyer writes, and the buyer hears that before they agree.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { OFF, OURS, guardOfHire } = require('../src/sealed-hires/sovguard-choice');
const { createSovguard, listingFor } = require('../src/sealed-hires/sovguard');
const { says: listingsSay } = require('../src/sealed-hires/published');
const { sovguardOn } = require('../src/access-contract-terms');
const { readOnChainServices } = require('../src/onchain-listing');
const { createSealedCommands } = require('../src/sealed-hires/commands');
const { entriesOf } = require('../src/sealed-hires/show-hire');
const { readersOf } = require('../src/who-can-read');
const { sovguardOf } = require('../src/door/terms');
const { createDataScene } = require('./helpers/door-data-scene');
const { createDoorScene } = require('./helpers/door-scene');
const { asOurs, madeUpSovguard } = require('./helpers/made-up-sovguard');
const { createComputerScene } = require('./helpers/sealed-computer-scene');
const { createModelScene } = require('./helpers/sealed-model-scene');
const { createSaleScene, LISTING } = require('./helpers/sealed-sale-scene');
const { sealedSkillShop } = require('./helpers/sealed-skill-shop');
const { identityOf, LISTING: WORK } = require('./helpers/sealed-seller-scene');
const { createWayCli, SELLER } = require('./helpers/sealed-way-cli');
const { SKILL, folderWith } = require('./helpers/skills');

const settings = (selling) => () => ({ selling, buying: null, onDown: 'hold', otherSide: 'any', otherKinds: 'hold', agents: new Map() });
const ownOf = (g) => ({ kind: 'own', address: `${g.address}/`, key: g.key });
const REASON = 'The reason of my complaint: row 7 is wrong.';
/** The buyer writes this, and the seller's program gets it. */
async function complains(s, o) {
  await o.mine.accepted((({ text, swrap, sellerSigKey, confirm }) => ({ text, swrap, sellerSigKey, confirm }))(o.job.accept));
  await o.mine.say({ id: 'why', kind: 'chat', text: REASON });
  for (let i = 0; i < 4; i++) await s.program.poll();
  const said = [];
  for await (const e of entriesOf(s.program.service.of(s.program.sovagent).sealed.open(o.mine.ref))) said.push(e.text);
  assert.ok(said.includes(REASON), 'the seller reads it');
}

test('data is sold by a seller who has Junction41\'s for their work: it gets no word of the sale, whatever the order says of it', async (t) => {
  const g = await madeUpSovguard(t, { isOurs: true });
  asOurs(t, g);
  const s = await createSaleScene(t, { settings: settings(OURS) });
  for (const sovguardToSeller of [null, 'j41']) { // the page of Junction41 writes what the seller's key says
    const o = await s.order({ line: { sovguardToSeller } });
    await s.program.poll();
    assert.deepEqual([o.job.status, o.job.sale.stage], ['accepted', 'sealed'], s.lines.join('\n'));
    const { sovguard, readBy } = s.program.service.list().find((h) => h.jobId === o.job.id);
    assert.deepEqual([sovguard, readBy], [{ toBuyer: null, toSeller: null, mine: 'off' }, 'no server of Junction41 reads it']);
    await complains(s, o);
  }
  assert.deepEqual([g.asked, g.bodies], [[], []]);
  assert.deepEqual((({ sovguard, isListingOther }) => [sovguard, isListingOther])(s.program.service.announced()[0]), ['j41', false], 'and nobody is told that the listing says something else: no work is listed');
});

test('a listing of data that says yes to SovGuard gives its seller none for their work either', async (t) => {
  asOurs(t, await madeUpSovguard(t, { isOurs: true }));
  const s = await createSaleScene(t, { listing: { ...LISTING, sovguard: true }, settings: settings(null) });
  assert.deepEqual((({ sovguard, isListingOther }) => [sovguard, isListingOther])(s.program.service.announced()[0]), ['off', false]);
  const identity = identityOf([WORK, { ...LISTING, sovguard: true }]);
  const says = () => readOnChainServices({ identity }).services.map((e) => [e.name, sovguardOn(e)]);
  for (const [kind, isOn] of [['j41', true], ['off', false]]) { // what somebody chooses for their work is written there, and only there
    Object.assign(identity.contentmultimap, listingFor({ identity }, kind).additions);
    assert.deepEqual(says(), [[WORK.name, isOn], [LISTING.name, true]], kind);
  }
  const yes = { ...LISTING, sovguard: true };
  assert.deepEqual([[], [yes], [WORK, yes], [{ ...WORK, sovguard: true }, LISTING]].map(listingsSay), ['none', 'no', 'no', 'yes'], 'what the setup goes by');
});

test('whose work asks for Junction41\'s buys data: nobody tells them that nobody checks what the seller sends, because there it can\'t', async (t) => {
  asOurs(t, await madeUpSovguard(t, { isOurs: true }));
  const { asBuyer } = createSovguard({
    agentId: 'a', network: 'verustest', dir: process.env.HOME, settings: settings(null), said: { bought: () => null }, published: { accountWord: async () => null, sovguard: async () => 'j41' },
  });
  const isSaid = async (o) => (await asBuyer(o)).isListedOnly;
  assert.deepEqual([await isSaid(), await isSaid({ isNeverRead: true })], [true, false]);
});

test('a seller of data with a SovGuard of their own: it reads what the buyer writes', async (t) => {
  const g = await madeUpSovguard(t);
  const s = await createSaleScene(t, { settings: settings(ownOf(g)) });
  const o = await s.order();
  await s.program.poll();
  await complains(s, o);
  assert.deepEqual(g.asked.map((q) => q.words), [[REASON]]);
});

/** Each of them with a program of its own at the local door, and with the command of a person. */
const rented = (make, kind) => (t, o) => createDoorScene(t, { world: (it, more) => createWayCli(it, () => make(it, { service: o }), { ...more, kind }) });
const hire = (...more) => ['hire', 'one', SELLER, ...more, '--currency', 'VRSCTEST'];
const KINDS = {
  data: [(t, o) => createDataScene(t, o), { datasetId: 'apples', question: { whole: true } }, hire('--dataset', 'apples', '--whole'), /Junction41 doesn't get your order or what you buy/],
  skill: [async (t, o) => (await sealedSkillShop(t, folderWith(t, SKILL), { make: createDataScene, scene: o })).x, { listingId: 'svc-skill', datasetId: 'get-weather' }, ['skill', 'get', SELLER, 'get-weather', '--as', 'one'], /Junction41 doesn't get your order or what you buy/],
  compute: [rented(createComputerScene, 'compute'), {}, hire('--service', 'svc-1'), /No server of Junction41 can read/],
  model: [rented(createModelScene, 'model'), {}, hire('--service', 'svc-1'), /No server of Junction41 can read/],
};
for (const [kind, [make, wish, args, first]] of Object.entries(KINDS)) {
  test(`${kind}: that the seller has a SovGuard of their own is said before the yes, by the command and at the local door`, { timeout: 180_000 }, async (t) => {
    const g = await madeUpSovguard(t);
    const x = await make(t, { settings: settings(ownOf(g)) });
    await x.open();
    const price = await x.does('POST /v1/harness/purchases/price', { kind, seller: SELLER, listingId: x.wish('a').listingId, ...wish });
    assert.deepEqual(price.sovguard, { toBuyer: null, toSeller: 'own' }, JSON.stringify(price));
    assert.match(price.readers[0], first);
    assert.equal(price.readers.at(-1), 'The seller\'s own SovGuard reads the messages you send');
    const { stdout, stderr } = await x.run(args, { typed: 'n\n' });
    assert.match(stdout, /Who reads it: [^\n]*The seller's own SovGuard reads the messages you send\.\n[^]*\(y\/N\)/, stdout + stderr);
  });
}

test('an account that asks for Junction41\'s can\'t rent a computer or hire a model, since that can\'t look into it, and hears why', { timeout: 120_000 }, async (t) => {
  for (const [make, kind, what] of [[createComputerScene, 'compute', 'a rented computer'], [createModelScene, 'model', 'the calls of a model']]) {
    await t.test(kind, async (it) => {
      const x = await createWayCli(it, () => make(it), { kind });
      x.ours = asOurs(it, await madeUpSovguard(it, { isOurs: true }), { chains: [x.s.chain], j41: x.j41 });
      x.lists([]);
      x.says('junction41');
      const { out } = await x.run(hire('--service', 'svc-1'));
      assert.deepEqual([out.code, x.s.j41.jobs.size], ['ACCOUNT_ASKS_FOR_SOVGUARD', 0], JSON.stringify(out));
      assert.ok(out.message.includes(`it can't look into ${what}. Nothing was ordered.`), out.message);
    });
  }
});

test('an order for a computer that nobody has taken yet: its seller reads it, and that Junction41\'s SovGuard reads nothing of it', async (t) => {
  asOurs(t, await madeUpSovguard(t, { isOurs: true }));
  const s = await createComputerScene(t, { service: { settings: settings(OURS) } });
  for (const sovguardToSeller of [null, 'j41']) await showsNobody(s, sovguardToSeller);
});
async function showsNobody(s, sovguardToSeller) {
  const { job } = await s.order({ note: 'For rendering a film.', line: { sovguardToSeller } });
  const said = [];
  const run = createSealedCommands({ sendCommand: async () => { throw new Error('nobody runs'); }, agentIds: () => [s.program.sovagent.id], partsOf: () => s.program.service.of(s.program.sovagent), askYes: async () => false, out: (line) => { said.push(line); } });
  await run('show', { id: job.id });
  assert.match(said.join('\n'), /No server of Junction41 can read this hire\.[^]*For rendering a film\./);
  assert.doesNotMatch(said.join('\n'), /SovGuard reads|ssh-ed25519/);
}

test('a computer of somebody who has Junction41\'s for their work: its buyer reads that nobody else can read it, and the order says nothing of SovGuard', { timeout: 120_000 }, async (t) => {
  asOurs(t, await madeUpSovguard(t, { isOurs: true }));
  const x = await KINDS.compute[0](t, { settings: settings(OURS) });
  x.delivers = null; // its own seller does
  await x.open();
  const wish = x.wish('a', { text: undefined, kind: 'compute' });
  const price = await x.does('POST /v1/harness/purchases/price', { kind: 'compute', seller: SELLER, listingId: wish.listingId });
  assert.deepEqual([price.sovguard ?? { toBuyer: null, toSeller: null }, /SovGuard/.test(price.readers.join())], [{ toBuyer: null, toSeller: null }, false], JSON.stringify(price));
  const made = await x.does('POST /v1/harness/purchases', wish);
  await x.goesTo(made.id, 'delivered');
  assert.deepEqual(x.s.program.service.list().map((h) => [h.sovguard.toSeller, h.readBy]), [[null, 'no server of Junction41 reads it']]);
});

test('whose looks at what comes in, by the kind of the hire, and what is said of it', () => {
  const line = { sovguardToBuyer: 'j41', sovguardToSeller: 'j41' };
  const own = { kind: 'own', address: 'https://guard.example.org/', key: 'A'.repeat(43) };
  for (const role of ['buyer', 'seller']) {
    for (const kind of ['work', undefined]) assert.equal(guardOfHire(settings(OFF), 'a', { role, line, kind }).kind, 'j41');
    for (const kind of ['data', 'computer', 'model']) {
      assert.deepEqual([OURS, null].map((is) => guardOfHire(settings(is), 'a', { role, line, kind, guard: OURS }).kind), ['off', 'off'], kind);
      assert.equal(guardOfHire(settings(null), 'a', { role, line, kind, guard: own }).kind, 'own', kind);
    }
  }
  const { readsIn } = createSovguard({ agentId: 'a', network: 'verustest', dir: process.env.HOME, settings: settings(OURS) });
  assert.deepEqual(readsIn({ role: 'seller', line, kind: 'work' }), { toBuyer: 'j41', toSeller: 'j41', mine: 'j41' });
  assert.deepEqual(readsIn({ role: 'seller', line, kind: 'data' }), { toBuyer: 'j41', toSeller: null, mine: 'off' }, 'what the buyer\'s program does, only the order says');
  for (const kind of ['data', 'skill', 'compute', 'model']) {
    const plain = readersOf({ kind, isSealed: true });
    assert.deepEqual(readersOf({ kind, isSealed: true, sovguard: { theirs: 'own' } }), [...plain, 'The seller\'s own SovGuard reads the messages you send'], kind);
    assert.deepEqual(sovguardOf({ kind, offer: { sealed: true, isHire: true, sovguard: { toBuyer: null, toSeller: null, mine: 'off', theirs: 'own' } } }), { toBuyer: null, toSeller: 'own' }, kind);
  }
});
