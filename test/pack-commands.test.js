'use strict';
/** `packs add|list|remove|stop` (src/pack-commands.js) on a small chain, for listings that are entries and for offers. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { PACKS_OFF, costOf, planPacks, runPacks, runningLines } = require('../src/pack-commands');
const { readOnChainServices, textAdditions } = require('../src/onchain-listing');
const { createPacksStore } = require('../src/orders/packs-store');
const { keyOf } = require('./helpers/key-of');
const { movedChain, offerChain } = require('./helpers/offer-chain');
const { REVIEW, TRANSLATE } = require('./helpers/offers');
const { LISTING, PACK, packWorld } = require('./helpers/pack-world');
const { testKey } = require('./helpers/real-identity');
const { SELLER } = require('./helpers/signed-hire');

const mine = testKey();
const COIN = { name: 'VRSCTEST', also: ['VRSC'] };
const FIFTY = { units: '50', unit: 'question', days: '30', price: '5' };
const P1 = { id: 'p1', name: '50 questions', unit: 'question', units: 50, days: 30, price: { currency: 'VRSCTEST', amount: '5' } };
/** Entries with fields that this program doesn't know, and an odd one: all of that stays. */
const APPLES = { name: LISTING, description: 'All about apples.', serviceType: 'agent', status: 'active', pricing: [{ currency: 'VRSCTEST', amount: 1 }], colour: { of: ['red', 7] } };
const PEARS = { name: 'Pears', serviceType: 'agent', status: 'inactive', pricing: [{ currency: 'VRSCTEST', amount: 2 }], packs: [PACK] };
/** Where payments go, in the key's older name: that is what most identities have. */
const paysTo = (address) => textAdditions('listing.payaddress', address, { network: 'verustest', form: 'before' });
const entries = (...all) => textAdditions('agent.services', JSON.stringify(all), { network: 'verustest' });

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-commands-'));
test.after(() => fs.rmSync(folder, { recursive: true, force: true }));
const store = createPacksStore({ dir: folder });

async function run(chain, action, { options = {}, answer = true, typed = null, ...over } = {}) {
  const r = { said: [], asked: [], typed: [], done: 0, wrong: null };
  const key = keyOf(mine);
  await runPacks({
    action, options, listing: LISTING, sovagent: 'pippin', coin: COIN, client: chain.client, key, expiryForIdentity: (tip) => tip + 200, cost: 'next to nothing', store, arePacksOn: async () => true,
    model: 'made-up-1', usdPerCoin: async () => 0.5, say: (line) => r.said.push(line), confirm: async (q) => { r.asked.push(q); return answer; },
    ...(typed && { walk: () => ({ ask: async (q, usual) => { r.typed.push([q, usual]); return typed.shift() || usual; }, done: () => { r.done += 1; } }) }), ...over,
  }).catch((e) => { r.wrong = e.message; });
  chain.mine?.();
  return { ...r, text: r.said.join('\n') };
}
const listings = async (chain) => readOnChainServices((await chain.client.getIdentityRaw()).data).all;

test('add: an entry gets the pack and keeps every other field; the listings beside it stay as they are', async () => {
  const chain = offerChain(entries(APPLES, 'odd', PEARS), mine);
  const { asked, said, text, wrong } = await run(chain, 'add', { options: FIFTY });
  assert.deepEqual([wrong, asked, chain.sent.length], [null, ['Write it?'], 1]);
  assert.deepEqual(await listings(chain), [{ ...APPLES, packs: [P1] }, 'odd', PEARS]);
  assert.match(text, /p1 {2}50 questions in 30 days, 5 VRSCTEST\nWhat a buyer reads about their money:\n {2}\S[^]*You can change that once your listings are offers: j41-dispatcher keys move pippin/);
  assert.match(said.at(-2), /^✅ Pack p1 is written \([0-9a-f]{64}\)\. Junction41 shows it once that is in a block\.$/);
  assert.match(said.at(-1), /site add pippin "Questions about apples" --on/);
  // Another one, and the first goes.
  await run(chain, 'add', { options: { ...FIFTY, name: 'Half a hundred', price: '1.50', yes: true } });
  const isOff = (id) => store.isOff('pippin', LISTING, id);
  assert.equal((await run(chain, 'remove', { id: 'p1', answer: false })).wrong, 'Nothing was written.');
  assert.equal(isOff('p1'), false);
  await run(chain, 'remove', { id: 'p1' });
  assert.deepEqual([isOff('p1'), isOff('p2')], [true, false], 'the next start knows that it was meant');
  assert.deepEqual((await listings(chain))[0], { ...APPLES, packs: [{ ...P1, id: 'p2', name: 'Half a hundred', price: { currency: 'VRSCTEST', amount: '1.5' } }] });
  await run(chain, 'remove', { id: 'p2' });
  assert.deepEqual(await listings(chain), [APPLES, 'odd', PEARS]);
  assert.match((await run(chain, 'remove', { id: 'p2' })).wrong, /has no pack p2/);
  await run(chain, 'add', { options: FIFTY });
  assert.deepEqual([(await listings(chain))[0].packs[0].id, isOff('p1'), isOff('p2')], ['p1', false, true], 'a new one has the number again');
});

test('add: of a seller who has moved only that offer is written, and what they promise is shown with how to change it', async () => {
  const chain = movedChain([{ ...REVIEW, terms: { stopped: 'unused', refundHours: 96 } }, TRANSLATE], mine);
  const { text, wrong } = await run(chain, 'add', { listing: 'code-review', options: FIFTY });
  assert.equal(wrong, null);
  assert.deepEqual((chain.held().contentmultimap[keyAddress('listing.offer', 'verustest')]).map((hex) => JSON.parse(Buffer.from(hex, 'hex').toString())), [{ ...REVIEW, terms: { stopped: 'unused', refundHours: 96 }, packs: [P1] }]);
  assert.deepEqual(chain.offers().translate, TRANSLATE);
  assert.match(text, /A refund is paid within 4 days\.[^]*offer set pippin code-review --stopped unused/);
  assert.equal((await run(chain, 'remove', { listing: REVIEW.name, id: 'p1' })).wrong, null);
  assert.ok(store.isOff('pippin', 'code-review', 'p1'), 'an order goes by the offer\'s id');
  assert.deepEqual(chain.offers()['code-review'], { ...REVIEW, terms: { stopped: 'unused', refundHours: 96 } });
});

test('add: without options one thing after the other is asked, and what isn\'t right is asked again', async () => {
  const chain = offerChain(entries(APPLES), mine);
  const { typed, done, wrong } = await run(chain, 'add', { typed: ['Two words', 'answer', '0', '20', '', '100', '7.5', ''] });
  assert.deepEqual([wrong, done], [null, 1]);
  assert.deepEqual(typed.map(([, usual]) => usual), ['question', 'question', '50', '50', '30', undefined, undefined, '20 answers']);
  assert.match(typed[5][0], /in VRSCTEST\?$/);
  assert.deepEqual((await listings(chain))[0].packs, [{ id: 'p1', name: '20 answers', unit: 'answer', units: 20, days: 30, price: { currency: 'VRSCTEST', amount: '7.5' } }]);
  assert.match((await run(chain, 'add')).wrong, /Say what is in the pack: --units 50/);
});

test('add: what can\'t be sold is refused before anything is asked or written', async () => {
  const elsewhere = { ...entries(APPLES), ...paysTo('RKKwSpKd2nbmYYvGYfsZKa1LbKpDXpYmHs') };
  const five = { ...APPLES, packs: [1, 2, 3, 4, 5].map((n) => ({ ...PACK, id: `p${n}` })) };
  for (const [content, over, why] of [
    [entries(APPLES), { options: { ...FIFTY, price: '0.49' } }, /--price takes an amount from 0\.5 to 50/],
    [entries(APPLES), { options: { ...FIFTY, price: '50.00000001' } }, /--price takes/],
    [entries(APPLES), { options: { ...FIFTY, price: '1e1' } }, /--price takes/],
    [entries(APPLES), { options: { ...FIFTY, units: '0' } }, /--units takes/],
    [entries(APPLES), { options: { ...FIFTY, days: '366' } }, /--days takes/],
    [entries(five), { options: FIFTY }, /at most 5 packs/],
    [entries({ ...APPLES, serviceType: 'dataset' }), { options: FIFTY }, /Only the work of a sovagent/],
    [entries(PEARS), { options: FIFTY }, /has no listing "Questions about apples"\. There is: "Pears"/],
    [elsewhere, { options: FIFTY }, /payments go to RKKwSpKd2nbmYYvGYfsZKa1LbKpDXpYmHs[^]*paid to the VerusID itself/],
    [entries({ ...APPLES, description: 'a'.repeat(6000) }), { options: FIFTY }, /too (big|large|long)|limit|bytes/i],
    [entries(APPLES), { options: FIFTY, arePacksOn: async () => false }, new RegExp(PACKS_OFF.slice(0, 40))],
    [entries(APPLES), { options: FIFTY, answer: false, isAsked: true }, /^Nothing was written\.$/],
  ]) {
    const chain = offerChain(content, mine);
    const { wrong, asked } = await run(chain, 'add', over);
    assert.match(String(wrong), why);
    assert.equal(chain.sent.length, 0, String(why));
    if (!over.isAsked && !/limit/.test(String(why))) assert.deepEqual(asked, [], String(why));
  }
  // The same address as the VerusID's own is none that is elsewhere.
  const { data } = await offerChain({ ...entries(APPLES), ...paysTo(SELLER) }, mine).client.getIdentityRaw();
  const plan = (iAddress) => planPacks(data, { listing: LISTING, coin: COIN, iAddress, change: () => [P1] });
  assert.deepEqual([plan(SELLER).ok, plan('iAnother').ok], [true, false]);
});

test('add: a pack that can cost more than it brings is said, and so is a listing with SovGuard on', async () => {
  assert.equal(costOf({ units: 50 }, 'made-up-1', 0.5), null);
  const dear = await run(offerChain(entries({ ...APPLES, sovguard: true }), mine), 'add', { options: { ...FIFTY, units: '1000', price: '0.5' }, model: 'claude-sonnet-4-6' });
  assert.equal(dear.wrong, null);
  assert.match(dear.text, /⚠️ {2}All 1000 can cost you about 57\.00 VRSCTEST at claude-sonnet-4-6, and the pack brings 0\.5\./);
  assert.match(dear.text, /⚠️ {2}This listing has SovGuard on/);
  const fine = await run(offerChain(entries(APPLES), mine), 'add', { options: { ...FIFTY, units: '1', price: '50' }, model: 'claude-sonnet-4-6' });
  assert.doesNotMatch(fine.text, /⚠️/);
});

test('list shows every pack, and one sentence where packs aren\'t on', async () => {
  const chain = offerChain(entries(APPLES, PEARS), mine);
  const none = offerChain(entries(APPLES), mine);
  const over = { sovagents: ['pippin', 'plum', 'fig'], clientOf: async (id) => { if (id === 'plum') throw new Error('It isn\'t registered.'); return (id === 'fig' ? none : chain).client; } };
  assert.deepEqual((await run(chain, 'list', over)).said, [
    'pippin, "Pears"', '  p1  50 questions in 30 days, 1.5 VRSCTEST', '⚠️  plum: its listings can\'t be read: It isn\'t registered.', 'fig sells no packs. Add one: j41-dispatcher packs add fig <listing>',
  ]);
  assert.deepEqual((await run(chain, 'list', { ...over, arePacksOn: async () => false })).said, [PACKS_OFF]);
});

const GIVES_BACK = { v: 1, id: 'apples', name: LISTING, status: 'active', price: [{ currency: 'VRSCTEST', amount: '1' }], sovguard: 'none', agent: {}, packs: [PACK], terms: { stopped: 'unused' } };
const stop = (w, code, over = {}) => run({ client: w.client }, 'stop', { code, orders: w.orders, agents: [{ id: 'agent-0' }, w.agent], ...over });

test('stop: what is left and what comes back is said before the yes; a no changes nothing, and money leaves by the list of refunds only', async (t) => {
  const w = packWorld(t, { offer: GIVES_BACK, stopped: 'unused' });
  const { code, secret } = await w.begun();
  for (const mark of ['a', 'b']) (await w.orders.hold(w.agent, code, secret, mark)).done('answered');
  assert.match(runningLines(w.orders, 'agent-1', LISTING)[0], new RegExp(`^${code} {2}agent-1, "${LISTING}": 48 of 50 questions left until 2027-01-25$`));
  assert.deepEqual([runningLines(w.orders, 'agent-0'), runningLines(w.orders, 'agent-1', 'Pears')], [[], []]);

  const no = await stop(w, code, { answer: false });
  assert.deepEqual([no.wrong, no.asked, w.orders.store.read(code).state], ['It goes on.', [`End ${code}?`], 'open']);
  const sats = w.orders.store.read(code).sats;
  assert.match(no.text, new RegExp(`48 left until 2027-01-25[^]*the unused share goes back: ${(Math.round((sats * 48) / 50) / 1e8).toFixed(8)} VRSCTEST of the ${(sats / 1e8).toFixed(8)} that you got[^]*refunds list[^]*when you approve it there`));

  const yes = await stop(w, code);
  assert.match(yes.said.at(-1), /has ended, and Junction41 has your signed note/);
  assert.deepEqual([w.orders.store.read(code).state, w.j41.orders.get(code).used.used, runningLines(w.orders)], ['stopped', 2, []]);
  assert.match((await stop(w, code)).wrong, /has ended already \(stopped\)/);
});

test('stop: a listing that gives nothing back says so; one that hasn\'t begun and one that nobody knows can\'t be ended; an answer that fails isn\'t "unknown"', async (t) => {
  const w = packWorld(t);
  const { code } = await w.begun();
  w.away = Object.assign(new Error('away'), { code: 'AWAY' });
  const r = await stop(w, code);
  assert.match(r.text, /nothing goes back of a pack that had begun[^]*the running dispatcher sends it again by itself/);
  w.away = null;
  const waiting = w.j41.order().code;
  await w.orders.sign(w.agent, waiting);
  assert.match((await stop(w, waiting)).wrong, /hasn't begun, so there is nothing to end\. If its buyer never begins it, their money goes back/);
  assert.equal(w.orders.store.read(waiting).state, null);
  assert.match((await stop(w, 'J41-99999999')).wrong, /No sovagent here has sold an order J41-99999999/);
  w.away = Object.assign(new Error('away'), { code: 'AWAY' });
  const orders = { store: w.orders.store, atStop: (agent, its) => (agent.id === 'agent-0' ? w.orders.atStop(agent, its) : Promise.reject(Object.assign(new Error('x'), { code: 'ORDER_NOT_FOUND' }))) };
  assert.match((await stop(w, 'J41-99999999', { orders })).wrong, /can't be looked at just now/);
});

test('others see packs: `hire` says that a program can\'t buy one, and `listings` says where they are sold', () => {
  const { readBefore } = require('../src/terms-shown');
  const lines = (value) => readBefore({ service: { serviceType: 'agent' }, facts: { form: 'offer', service: 'apples', termsHash: null, value } }).lines.filter((line) => /packs/.test(line));
  assert.deepEqual(lines(JSON.stringify(GIVES_BACK)), ['  It sells packs too, on its seller\'s own website. Programs can\'t buy those yet: this is a hire.']);
  const { packs, ...without } = GIVES_BACK;
  assert.deepEqual([lines(JSON.stringify(without)), lines(null)], [[], []]);

  const { listingRowFromService, listingTableLine } = require('../src/hire');
  const row = (more) => listingTableLine(listingRowFromService({ id: 's-1', verusId: SELLER, serviceType: 'agent', price: 1, currency: 'VRSCTEST', ...more }));
  assert.match(row({ packs: [P1, PACK], soldOn: ['https://shop.example', 'https://\u001bbad'] }), /1 VRSCTEST {2}packs from 1\.5 VRSCTEST, sold on https:\/\/shop\.example, https:\/\/\?bad$/);
  for (const none of [{}, { packs: [P1] }, { packs: [null], soldOn: ['https://shop.example'] }, { packs: 'x', soldOn: 7 }]) assert.doesNotMatch(row(none), /packs/);
});
