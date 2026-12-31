'use strict';
/**
 * Whose SovGuard, from the setting to what follows from it: the sovagent's signed key, its listing on the chain, the orders it takes,
 * and the ones a buyer places. What can't work, isn't chosen, or can't be read never becomes "off".
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { writeAccountSovguard } = require('@junction41/sovagent-sdk/dist/account/index.js');
const { keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { listingTermsHash } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { HireError } = require('../src/sealed-hires/errors');
const { readSettings, OFF, OURS } = require('../src/sealed-hires/sovguard-choice');
const { createSovguard } = require('../src/sealed-hires/sovguard');
const { readOnChainServices, textAdditions } = require('../src/onchain-listing');
const { announcedLines } = require('../src/sealed-hires/show');
const { dispatcher, until, LISTING } = require('./helpers/sealed-dispatcher');
const { createBuyerScene, BUYER } = require('./helpers/sealed-buyer-scene');
const { identityOf } = require('./helpers/sealed-seller-scene');
const { createPublished } = require('../src/sealed-hires/published');
const { createSaid } = require('../src/sealed-hires/sovguard-said');
const { madeUpSovguard, asOurs, noneOfOurs } = require('./helpers/made-up-sovguard');

const GUARDED = { ...LISTING, sovguard: true };
const own = { kind: 'own', address: 'https://guard.example.org/secret-part', key: 'A'.repeat(43) };
/** Settings that a test changes while the dispatcher runs. */
const setting = (more = {}) => ({ selling: null, buying: null, onDown: 'hold', otherSide: 'any', agents: new Map(), ...more });
const guardOn = (d, who) => readOnChainServices({ identity: d.chain.get(who.iAddress) }).services.map((s) => s.sovguard ?? null);
/** As the dispatcher's own way to write on an identity. */
const writerOf = (d, who, writes) => async (plan) => {
  const identity = d.chain.get(who.iAddress);
  const { vdxfAdditions } = plan({ identity });
  if (!vdxfAdditions) return { written: false };
  writes.push(vdxfAdditions);
  Object.assign(identity.contentmultimap, vdxfAdditions);
  return { written: true, txid: 'ab'.repeat(32) };
};
const saysOf = (d) => d.service.announced().map((a) => [a.sovguard, a.isListingOther, a.code]);
const capsOf = (d, who) => /\bhires-v2,(sovguard-\w+)/.exec(d.j41.bindings.get(who.iAddress).binding)[1];

test('a choice that is entered while the dispatcher runs is in the key after a minute, and in the listing once', async (t) => {
  asOurs(t, await madeUpSovguard(t, { isOurs: true }));
  let settings = setting();
  const d = await dispatcher(t, { listing: GUARDED, settings: () => settings });
  const [one, two] = d.sovagents;
  assert.deepEqual([saysOf(d), capsOf(d, one)], [[['j41', false, null], ['j41', false, null]], 'sovguard-j41'], 'nothing entered: what the listing says');
  const writes = [];
  settings = setting({ agents: new Map([['one', { selling: OFF, buying: null }]]) });
  const bindings = () => d.j41.seen.filter((l) => /key-binding/.test(l) && /PUT|POST/.test(l)).length;
  const before = bindings();
  await d.service.tick();
  assert.deepEqual([saysOf(d)[0].slice(0, 2), capsOf(d, one), capsOf(d, two)], [['off', true], 'sovguard-off', 'sovguard-j41'], 'the key says it, and the listing doesn\'t yet: that is shown');
  await d.service.tick();
  assert.equal(bindings() - before <= 1, true, 'once');

  await d.service.putMark(one, writerOf(d, one, writes));
  assert.deepEqual([writes.length, Object.keys(writes[0]).length, guardOn(d, one), guardOn(d, two)], [1, 1, [false], [true]]);
  await d.service.announce(one);
  assert.deepEqual([saysOf(d)[0], capsOf(d, one)], [['off', false, null], 'sovguard-off']);
  d.ahead += 2 * 3600_000;
  assert.equal(await d.service.putMark(one, writerOf(d, one, writes)), null, 'nothing is left to write');

  const byHand = textAdditions('agent.services', JSON.stringify([GUARDED]), { network: 'verustest', form: 'new' });
  Object.assign(d.chain.get(one.iAddress).contentmultimap, byHand);
  await d.service.announce(one);
  assert.deepEqual(saysOf(d)[0].slice(0, 2), ['off', true], 'changed by hand afterwards: it is said that they differ');
  d.ahead += 2 * 3600_000;
  assert.equal(await d.service.putMark(one, writerOf(d, one, writes)), null, 'and it isn\'t written over');
  assert.equal(writes.length, 1);

  await d.service.stop();
  settings = setting();
  d.service = d.make();
  await d.service.announce();
  assert.equal(saysOf(d)[0][2], 'SOVGUARD_CHOICE_NEEDED', 'the choice is gone from the file: it isn\'t guessed');
  assert.ok(d.lines.some((l) => l.includes('one') && /takes no sealed hire until you choose/.test(l)));
  assert.ok(!d.lines.join('\n').includes('secret-part'));
});

/** This sovagent's listing, by the node and by Junction41, as if somebody changed it there; its key is brought up to date as the hourly look does. */
const listsNow = async (d, who, services) => {
  Object.assign(d.chain.get(who.iAddress).contentmultimap, textAdditions('agent.services', JSON.stringify(services), { network: 'verustest', form: 'new' }));
  await d.service.announce(who);
  return [capsOf(d, who), saysOf(d)[0][2]];
};
const restart = async (d) => { await d.service.stop(); d.service = d.make(); await d.service.announce(); };
/** What the sovagent's folder has noted, as `j41-dispatcher sovguard` writes it beside a running dispatcher. */
const notesOf = (d, who) => createSaid({ dir: path.join(d.root, who.id), epochs: () => [] });

test('a seller who never chose goes by the listing: from no to yes it is Junction41\'s, and back, also after a restart', async (t) => {
  asOurs(t, await madeUpSovguard(t, { isOurs: true }));
  const d = await dispatcher(t, { settings: () => setting() });
  const [one] = d.sovagents;
  assert.deepEqual([capsOf(d, one), saysOf(d)[0]], ['sovguard-off', ['off', false, null]]);
  assert.deepEqual(await listsNow(d, one, [GUARDED]), ['sovguard-j41', null]);
  assert.deepEqual(await listsNow(d, one, [LISTING]), ['sovguard-off', null]);
  await restart(d);
  assert.deepEqual(await listsNow(d, one, [GUARDED]), ['sovguard-j41', null]);
  const { job } = await d.order(one, 'An order.', { sovguardToSeller: 'j41', termsHash: listingTermsHash(GUARDED) });
  await d.poll();
  await until(() => d.service.list().find((h) => h.jobId === job.id));
  assert.notEqual(d.service.list().find((h) => h.jobId === job.id).code, 'SOVGUARD_CHOICE_NEEDED');
});

test('a choice that was entered and is gone is asked for, however often the key is renewed; taken back, the listing counts', async (t) => {
  asOurs(t, await madeUpSovguard(t, { isOurs: true }));
  let settings = setting({ selling: OFF });
  const d = await dispatcher(t, { settings: () => settings });
  const [one] = d.sovagents;
  settings = setting();
  await restart(d); // the listing says the same, so nobody is asked, and it isn't forgotten either
  assert.deepEqual(saysOf(d)[0], ['off', false, null]);
  assert.equal((await listsNow(d, one, [GUARDED]))[1], 'SOVGUARD_CHOICE_NEEDED');
  notesOf(d, one).noteEntered(false);
  await d.service.tick();
  assert.deepEqual([capsOf(d, one), saysOf(d)[0]], ['sovguard-j41', ['j41', false, null]], 'within a minute');

  settings = setting({ selling: own });
  await d.service.tick();
  settings = setting();
  await d.service.tick();
  assert.equal(saysOf(d)[0][2], 'SOVGUARD_CHOICE_NEEDED');
  notesOf(d, one).noteEntered(false);
  await d.service.tick();
  assert.deepEqual([capsOf(d, one), saysOf(d)[0][2]], ['sovguard-j41', null]);
});

test('a choice that is taken back while the key with it is on its way isn\'t asked for', async (t) => {
  let settings = () => setting();
  const d = await dispatcher(t, { settings: () => settings() });
  const [one] = d.sovagents;
  settings = () => (capsOf(d, one) === 'sovguard-own' ? setting() : setting({ selling: own }));
  await d.service.announce(one);
  assert.deepEqual([capsOf(d, one), notesOf(d, one).wasEntered()], ['sovguard-own', false]);
  await d.service.tick();
  assert.deepEqual([capsOf(d, one), saysOf(d)[0][2]], ['sovguard-off', null]);
});

test('where nothing notes whether "off" was entered, the seller is asked until they choose or take it back', async (t) => {
  asOurs(t, await madeUpSovguard(t, { isOurs: true }));
  const d = await dispatcher(t, { settings: () => setting() });
  const [one] = d.sovagents;
  fs.rmSync(path.join(d.root, 'one', 'sovguard-entered.json')); // an older version said it
  await restart(d);
  assert.deepEqual([saysOf(d)[0], notesOf(d, one).wasEntered()], [['off', false, null], null], 'it goes on as it was, and isn\'t taken for "never chosen"');
  assert.equal((await listsNow(d, one, [GUARDED]))[1], 'SOVGUARD_CHOICE_NEEDED');
  assert.deepEqual(await listsNow(d, one, [LISTING]), ['sovguard-off', null]);
  notesOf(d, one).noteEntered(false);
  assert.deepEqual(await listsNow(d, one, [GUARDED]), ['sovguard-j41', null]);
});

test('a listing that was just written from here is no disagreement, and it is read again each minute until it says so', async (t) => {
  asOurs(t, await madeUpSovguard(t, { isOurs: true }));
  let settings = setting();
  const d = await dispatcher(t, { listing: GUARDED, settings: () => settings });
  const [one] = d.sovagents;
  settings = setting({ selling: OFF });
  await d.service.tick();
  assert.equal(saysOf(d)[0][1], true);
  const was = structuredClone(d.chain.get(one.iAddress).contentmultimap);
  await d.service.putMark(one, writerOf(d, one, []));
  const is = d.chain.get(one.iAddress).contentmultimap;
  d.chain.get(one.iAddress).contentmultimap = was; // it isn't in a block yet
  for (let i = 0; i < 3; i += 1) { d.ahead += 61_000; await d.service.tick(); }
  assert.equal(saysOf(d)[0][1], false, 'on its way: nobody is told to say it anew');
  d.chain.get(one.iAddress).contentmultimap = is;
  d.ahead += 61_000;
  await d.service.tick();
  d.ahead += 2 * 3600_000;
  assert.equal(saysOf(d)[0][1], false, 'and it is there');
  // One that never came: after an hour it is said.
  settings = setting({ selling: OURS });
  await d.service.tick();
  const now = structuredClone(d.chain.get(one.iAddress).contentmultimap);
  await d.service.putMark(one, writerOf(d, one, []));
  d.chain.get(one.iAddress).contentmultimap = now;
  d.ahead += 2 * 3600_000;
  await d.service.announce(one);
  assert.equal(saysOf(d)[0][1], true);
});

test('one\'s own SovGuard: the listing isn\'t touched, and that it says yes to Junction41\'s is no disagreement', async (t) => {
  asOurs(t, await madeUpSovguard(t, { isOurs: true }));
  let settings = setting({ selling: OURS });
  const d = await dispatcher(t, { settings: () => settings });
  const [one] = d.sovagents;
  const writes = [];
  const next = async (selling) => {
    settings = setting({ selling });
    await d.service.tick();
    d.ahead += 2 * 3600_000;
    await d.service.putMark(one, writerOf(d, one, writes));
    await d.service.announce(one);
    return [capsOf(d, one), guardOn(d, one)[0], saysOf(d)[0][1], writes.length];
  };
  assert.deepEqual(await next(OURS), ['sovguard-j41', true, false, 1]);
  assert.deepEqual(await next(own), ['sovguard-own', true, false, 1]);
  assert.match(announcedLines(d.service.announced())[0], /takes sealed hires \(no server of Junction41 reads it, and your own SovGuard reads what the buyer sends\)$/, 'there is no other kind of hire that Junction41\'s could read');
  Object.assign(d.chain.get(one.iAddress).contentmultimap, textAdditions('agent.services', JSON.stringify([LISTING]), { network: 'verustest', form: 'new' }));
  assert.deepEqual(await next(own), ['sovguard-own', null, false, 1], 'by hand');
  assert.doesNotMatch(announcedLines(d.service.announced())[0], /something else/);
  assert.deepEqual(await next(OURS), ['sovguard-j41', true, false, 2], 'and the next choice is written again');
  assert.deepEqual(await next(OFF), ['sovguard-off', false, false, 3]);
});

test('first the mark, then the key, and the listing says it only after the key does: a buyer goes by the key', async (t) => {
  let settings = setting({ selling: OFF });
  const d = await dispatcher(t, { settings: () => settings, isMarked: false });
  const [one] = d.sovagents;
  asOurs(t, await madeUpSovguard(t, { isOurs: true }));
  const writes = [];
  settings = setting({ selling: OURS });
  await d.service.putMark(one, writerOf(d, one, writes));
  assert.deepEqual([writes.length, guardOn(d, one), saysOf(d)[0][0]], [1, [null], null], 'only the mark');
  d.ahead += 61_000;
  await d.service.tick();
  await d.service.putMark(one, writerOf(d, one, writes));
  assert.deepEqual([writes.length, guardOn(d, one), capsOf(d, one)], [2, [true], 'sovguard-j41']);
});

test('while Junction41\'s isn\'t there, a seller whose listing says yes takes sealed hires, and the key says that nobody checks', async (t) => {
  noneOfOurs(t);
  let settings = setting();
  const d = await dispatcher(t, { listing: GUARDED, settings: () => settings });
  const [one] = d.sovagents;
  assert.deepEqual([saysOf(d)[0], capsOf(d, one)], [['off', true, null], 'sovguard-off'], 'and it is shown that the listing says something else');
  const job = await d.buy(one, 'A sealed order.');
  await d.poll();
  await until(() => job.accepted);
  settings = setting({ selling: OURS });
  await d.service.tick();
  assert.equal(saysOf(d)[0][2], 'SOVGUARD_NOT_THERE', 'whoever entered it themselves is still told');
  settings = setting();
  asOurs(t, await madeUpSovguard(t, { isOurs: true }));
  await d.service.tick();
  assert.deepEqual([saysOf(d)[0], capsOf(d, one)], [['j41', false, null], 'sovguard-j41'], 'once there is one the listing counts');
});

test('a seller takes no order when its SovGuard can\'t work, isn\'t chosen, can\'t be read, or the buyer uses Junction41\'s against its will', async (t) => {
  noneOfOurs(t);
  let settings = setting({ selling: OFF });
  const d = await dispatcher(t, { settings: () => (settings instanceof Error ? (() => { throw settings; })() : settings) });
  const [one] = d.sovagents;
  const held = async (line) => {
    const job = await d.buy(one, 'A secret order.', line);
    await d.poll();
    await until(() => d.service.list().find((h) => h.jobId === job.id)?.code);
    const row = d.service.list().find((h) => h.jobId === job.id);
    assert.equal(job.accepted, false);
    job.status = 'cancelled';
    await d.poll();
    return [row.code, row.sentence];
  };
  settings = setting({ selling: OURS });
  const [code, sentence] = await held();
  assert.deepEqual([code, /doesn't run on this network yet/.test(sentence)], ['SOVGUARD_NOT_THERE', true]);
  await d.service.tick();
  assert.deepEqual(saysOf(d)[0][2], 'SOVGUARD_NOT_THERE', 'and it stops saying that it takes sealed hires');
  asOurs(t, await madeUpSovguard(t, { isOurs: true }));
  await d.service.tick();
  assert.deepEqual([saysOf(d)[0][0], saysOf(d)[0][2]], ['j41', null], 'with a version that knows one it takes them');
  settings = new HireError('SOVGUARD_SETTINGS_WRONG', { field: 'config.toml' });
  assert.equal((await held())[0], 'SOVGUARD_SETTINGS_WRONG');
  settings = setting({ selling: OFF });
  await d.service.tick();
  assert.deepEqual(saysOf(d)[0], ['off', false, null], 'chosen again, it takes them again within a minute');
  settings = setting({ selling: OFF, otherSide: 'not-junction41' });
  assert.equal((await held({ sovguardToBuyer: 'j41' }))[0], 'SOVGUARD_OTHER_SIDE');
  const job = await d.buy(one, 'Another order.');
  await d.poll();
  await until(() => job.accepted);
});

/** What an account can say of it on its VerusID, as its content map has it. `odd`: a word that nobody knows. */
const saying = (word) => (word === null ? {} : { [keyAddress('account.sovguard', 'verustest')]: [word === 'odd' ? '6f6464' : writeAccountSovguard(word)] });
/** A buyer whose settings and whose own identity a test changes. `says(…)`: what their VerusID says by the node and by Junction41, and with `services` what it sells; `entered(…)`: what stands in config.toml. */
async function buyerWith(t, o = {}) {
  const s = await createBuyerScene(t, o);
  const dir = path.join(s.root, 'buyer');
  let settings = setting();
  let passed = 0;
  s.entered = (is) => { settings = is; };
  s.says = (word, { node = true, j41 = true, services = null } = {}) => {
    const contentmultimap = { ...(services && identityOf(services).contentmultimap), ...saying(word) };
    const is = { identityaddress: BUYER, name: 'buyer', primaryaddresses: ['RBuyer'], minimumsignatures: 1, flags: 0, contentmultimap };
    if (node) s.chain[BUYER] = is;
    if (j41) s.j41.identities.set(BUYER, is);
  };
  s.says(null);
  s.said = createSaid({ dir, epochs: () => [] });
  s.sovguard = createSovguard({
    agentId: 'buyer', network: 'verustest', client: () => s.client, node: () => s.node, dir: s.root, said: s.said, settings: () => (settings instanceof Error ? (() => { throw settings; })() : settings),
    published: createPublished({ me: { iAddress: BUYER }, network: 'verustest', node: () => s.node, client: () => s.client, now: () => { passed += 61_000; return passed; } }), // nothing is kept: each order reads anew
  });
  s.me = s.makeBuyer();
  s.refuses = async (code, more = {}) => {
    const before = s.j41.jobs.size;
    await assert.rejects(s.me.plan({ ...s.wish, ...more }), (e) => e.code === code, code);
    assert.equal(s.j41.jobs.size, before);
  };
  s.mine = async (more = {}) => (await s.me.plan({ ...s.wish, ...more })).sovguard.mine;
  return s;
}

test('a buyer goes by what their account says on its VerusID; a listing of theirs speaks for what they sell, and that is said once more here', async (t) => {
  noneOfOurs(t);
  const s = await buyerWith(t);
  assert.equal(await s.mine(), 'off', 'nothing there');
  s.says('none');
  assert.equal(await s.mine(), 'off');
  s.says('junction41');
  await s.refuses('ACCOUNT_ASKS_FOR_SOVGUARD'); // Junction41's isn't there yet: it is never off by itself
  s.says(null, { services: [GUARDED] });
  const early = await s.me.plan(s.wish);
  assert.deepEqual([early.sovguard.mine, early.isListedOnly], ['off', true]);
  asOurs(t, await madeUpSovguard(t, { isOurs: true }), { chains: [s.chain], j41: s.j41 });
  const listed = await s.me.plan(s.wish);
  assert.deepEqual([listed.sovguard.mine, listed.isListedOnly, listed.isFirstByAccount], ['off', true, false], 'also once it is there');
  s.says(null, { services: [LISTING] });
  assert.equal((await s.me.plan(s.wish)).isListedOnly, false, 'a listing that says nothing of it');
  s.says('none', { services: [GUARDED] });
  assert.equal((await s.me.plan(s.wish)).isListedOnly, false, 'the account has said it');

  s.says('junction41', { services: [LISTING] });
  const first = await s.me.plan(s.wish);
  assert.deepEqual([first.sovguard, first.isFirstByAccount, first.isListedOnly], [{ toBuyer: 'j41', toSeller: null, mine: 'j41', theirs: 'off' }, true, false]);
  const { hire } = await first.order();
  assert.equal(hire.facts().sovguardToBuyer, 'j41', 'and it stands in what they sign');
  assert.equal((await s.me.plan(s.wish)).isFirstByAccount, false, 'it is said with the first one');
});

test('an order can ask for more than the account, never for less; a word that nobody can read lets through only what asks for all', async (t) => {
  asOurs(t, await madeUpSovguard(t, { isOurs: true }));
  const s = await buyerWith(t);
  const isHelper = { isForHelper: true };
  for (const [word, code] of [['junction41', 'ACCOUNT_ASKS_FOR_SOVGUARD'], ['odd', 'ACCOUNT_SOVGUARD_UNREADABLE']]) {
    s.says(word);
    for (const buying of [OFF, own]) {
      s.entered(setting({ buying }));
      await s.refuses(code);
    }
    s.entered(setting({ buying: OURS }));
    assert.equal(await s.mine(), 'j41');
    await s.refuses(code, isHelper); // a helper is ordered without it, whatever is entered
    s.entered(setting());
    if (word === 'odd') await s.refuses(code);
    await s.refuses(code, isHelper);
  }
  for (const word of ['none', null]) {
    s.says(word);
    s.entered(setting({ buying: OURS }));
    assert.equal(await s.mine(), 'j41', 'more than the account asks for');
    assert.equal(await s.mine(isHelper), 'off');
    s.entered(setting({ buying: own }));
    assert.equal(await s.mine(), 'own');
  }
});

test('the Verus node says what the account asks for; Junction41 alone doesn\'t, and of two answers the one counts that asks for more', async (t) => {
  asOurs(t, await madeUpSovguard(t, { isOurs: true }));
  const s = await buyerWith(t);
  const { getIdentityNow } = s.node;
  const nodeIsAway = (is) => { s.node.getIdentityNow = async (who) => { if (is && who === BUYER) throw new Error('down'); return getIdentityNow(who); }; };
  const real = s.client.getIdentityRaw;
  const j41IsAway = (is) => { s.client.getIdentityRaw = is ? async () => { throw Object.assign(new Error('busy'), { statusCode: 429 }); } : real; };

  j41IsAway(true);
  assert.equal(await s.mine(), 'off');
  s.says('junction41');
  assert.equal(await s.mine(), 'j41');
  j41IsAway(false);
  nodeIsAway(true);
  for (const word of [null, 'none', 'junction41']) {
    s.says(word);
    await s.refuses('ACCOUNT_UNREAD');
    s.entered(setting({ buying: OFF }));
    await s.refuses('ACCOUNT_UNREAD'); // it may ask for more than what is entered
    s.entered(setting({ buying: OURS }));
    assert.equal(await s.mine(), 'j41', 'nothing asks for more than this');
    s.entered(setting());
  }
  await assert.rejects(s.me.plan(s.wish), (e) => /Nothing|nothing was ordered/.test(e.message) && e.laterMs > 0);
  nodeIsAway(false);
  for (const [node, j41] of [['none', 'junction41'], ['junction41', 'none'], ['junction41', null]]) {
    s.says(node, { j41: false });
    s.says(j41, { node: false });
    assert.equal(await s.mine(), 'j41', `${node} at the node, ${j41} at Junction41`);
  }
  s.says('odd', { node: false });
  await s.refuses('ACCOUNT_SOVGUARD_UNREADABLE');
});

test('a choice of a buyer that is gone from config.toml is asked for, unless the account gives the same; taken back, it is gone', async (t) => {
  asOurs(t, await madeUpSovguard(t, { isOurs: true }));
  const s = await buyerWith(t);
  const orders = async (requestId) => { await s.orders({ requestId }); };
  s.entered(setting({ buying: own }));
  await orders('r-1');
  s.entered(setting());
  await s.refuses('SOVGUARD_BUYING_NEEDED');
  s.entered(setting({ buying: OFF }));
  await orders('r-2');
  s.entered(setting());
  assert.equal(await s.mine(), 'off', 'off before, and off now');
  s.says('junction41');
  await s.refuses('SOVGUARD_BUYING_NEEDED');
  s.entered(setting({ buying: OURS }));
  await orders('r-3');
  s.entered(setting());
  assert.equal(await s.mine(), 'j41');
  s.says(null);
  await s.refuses('SOVGUARD_BUYING_NEEDED'); // they had wanted it checked: not off in silence
  s.said.noteBought(null);
  assert.equal(await s.mine(), 'off');
  // What the account alone gave was never entered here: it may say something else the next time.
  s.says('junction41');
  await orders('r-4');
  s.says('none');
  assert.equal(await s.mine(), 'off');
});

test('a buyer orders nothing when their SovGuard can\'t work or can\'t be read, or when the seller has Junction41\'s against their will', async (t) => {
  noneOfOurs(t);
  const s = await buyerWith(t, { services: [GUARDED] });
  s.entered(setting({ buying: OURS }));
  await s.refuses('SOVGUARD_NOT_THERE'); // this version knows none
  asOurs(t, await madeUpSovguard(t, { isOurs: true }), { chains: [s.chain], j41: s.j41 });
  assert.equal(await s.mine(), 'j41', 'and one that knows it orders with it');
  s.entered(setting({ buying: OFF, otherSide: 'not-junction41' }));
  await s.refuses('SOVGUARD_OTHER_SIDE');
  s.entered(new HireError('SOVGUARD_SETTINGS_WRONG'));
  await s.refuses('SOVGUARD_SETTINGS_WRONG');
  s.entered(setting({ buying: own }));
  const plan = await s.me.plan(s.wish);
  assert.deepEqual([plan.sovguard, plan.isFirstByAccount], [{ toBuyer: null, toSeller: 'j41', mine: 'own', theirs: 'j41' }, false]);
});
