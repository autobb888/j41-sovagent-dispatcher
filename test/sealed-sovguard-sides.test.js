'use strict';
/**
 * Whose SovGuard, from the setting to what follows from it: the sovagent's signed key, its listing on the chain, the orders it takes,
 * and the ones a buyer places. What can't work, isn't chosen, or can't be read never becomes "off".
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { HireError } = require('../src/sealed-hires/errors');
const { readSettings, OFF, OURS } = require('../src/sealed-hires/sovguard-choice');
const { createSovguard } = require('../src/sealed-hires/sovguard');
const { readOnChainServices, textAdditions } = require('../src/onchain-listing');
const { announcedLines } = require('../src/sealed-hires/show');
const { dispatcher, until, LISTING } = require('./helpers/sealed-dispatcher');
const { createBuyerScene } = require('./helpers/sealed-buyer-scene');
const { madeUpSovguard, asOurs } = require('./helpers/made-up-sovguard');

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
const othersOf = (d) => d.service.announced().map((a) => a.isOthersOurs);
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
  assert.ok(d.lines.some((l) => l.includes('one') && /takes no sealed hire until you choose again/.test(l)));
  assert.ok(!d.lines.join('\n').includes('secret-part'));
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

test('one\'s own reads the sealed hires; the listing isn\'t touched, so Junction41\'s goes on reading the others, and that is no disagreement', async (t) => {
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
    return [capsOf(d, one), guardOn(d, one)[0], saysOf(d)[0][1], othersOf(d)[0], writes.length];
  };
  assert.deepEqual(await next(OURS), ['sovguard-j41', true, false, false, 1]);
  assert.deepEqual(await next(own), ['sovguard-own', true, false, true, 1]);
  assert.match(announcedLines(d.service.announced())[0], /In sealed hires your own SovGuard reads what the buyer sends, in the others Junction41's/);
  Object.assign(d.chain.get(one.iAddress).contentmultimap, textAdditions('agent.services', JSON.stringify([LISTING]), { network: 'verustest', form: 'new' }));
  assert.deepEqual(await next(own), ['sovguard-own', null, false, false, 1], 'by hand: nobody reads the others');
  assert.doesNotMatch(announcedLines(d.service.announced())[0], /in the others|something else/);
  assert.deepEqual(await next(OURS), ['sovguard-j41', true, false, false, 2], 'and the next choice is written again');
  assert.deepEqual(await next(OFF), ['sovguard-off', false, false, false, 3]);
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

test('a seller takes no order when its SovGuard can\'t work, isn\'t chosen, can\'t be read, or the buyer uses Junction41\'s against its will', async (t) => {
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

test('a buyer orders nothing when their SovGuard can\'t work or can\'t be read, or when the seller has Junction41\'s against their will', async (t) => {
  const s = await createBuyerScene(t, { services: [GUARDED] });
  let settings = setting();
  s.sovguard = createSovguard({ agentId: 'buyer', network: 'verustest', client: () => s.client, node: () => s.node, dir: s.root, settings: () => (settings instanceof Error ? (() => { throw settings; })() : settings) });
  s.me = s.makeBuyer();
  const refuses = async (code) => {
    await assert.rejects(s.me.plan(s.wish), (e) => e.code === code, code);
    await assert.rejects(s.orders({ requestId: code }), (e) => e.code === code, code);
    assert.equal(s.j41.jobs.size, 0);
  };
  await refuses('SOVGUARD_NOT_THERE'); // nothing entered is Junction41's, and this version knows none
  settings = setting({ buying: OFF, otherSide: 'not-junction41' });
  await refuses('SOVGUARD_OTHER_SIDE');
  settings = new HireError('SOVGUARD_SETTINGS_WRONG');
  await refuses('SOVGUARD_SETTINGS_WRONG');
  settings = setting({ buying: own });
  const plan = await s.me.plan(s.wish);
  assert.deepEqual([plan.sovguard, plan.isFirstByDefault], [{ toBuyer: null, toSeller: 'j41', mine: 'own', theirs: 'j41' }, false]);
  asOurs(t, await madeUpSovguard(t, { isOurs: true }), { chains: [s.chain], j41: s.j41 });
  settings = setting();
  const first = await s.me.plan(s.wish);
  assert.deepEqual([first.sovguard, first.isFirstByDefault], [{ toBuyer: 'j41', toSeller: 'j41', mine: 'j41', theirs: 'j41' }, true]);
  await first.order();
  assert.equal((await s.me.plan(s.wish)).isFirstByDefault, false, 'it is said with the first one');
});
