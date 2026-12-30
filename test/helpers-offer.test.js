'use strict';
/** `offer set … --helpers-per-hire --helpers-per-day` (src/helpers/offer.js): for how much a sovagent may hire others, in its listing on the chain. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { changeListing, runOffer } = require('../src/offer-commands');
const { keyOf } = require('./helpers/key-of');
const { movedChain } = require('./helpers/offer-chain');
const { COMPUTE, DATA, REVIEW, TRANSLATE } = require('./helpers/offers');
const { testKey } = require('./helpers/real-identity');
const { keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');

const mine = testKey();
const SUMS = { perHire: '3', perDay: '10' };
const withSums = (offer, helpers = SUMS) => ({ ...offer, agent: { ...offer.agent, helpers } });
const sumsOf = (chain, id = 'code-review') => chain.offers()[id].agent.helpers;

/** One run of the command, and what it sent is in a block of `chain`. `wallet`: the VerusID that pays the helpers of this sovagent. */
async function run(chain, action, id, options = {}, { wallet = 'till', answer = true, file = '' } = {}) {
  const r = { said: [], asked: [], wrong: null, code: null };
  await runOffer({
    action, id, options, sovagent: 'maple', client: chain.client, key: keyOf(mine), expiryForIdentity: (tip) => tip + 200, cost: 'next to nothing', say: (line) => r.said.push(line),
    readFile: () => file, confirm: async (q) => { r.asked.push(q); return answer; }, ended: () => {}, wallet,
  }).catch((e) => { r.wrong = e.message; r.code = e.code; });
  chain.mine();
  return { ...r, text: r.said.join('\n') };
}

test('both sums go into the listing, and its seller reads first what they are, who pays, and what a buyer will read', async () => {
  const chain = movedChain([REVIEW, TRANSLATE], mine);
  const { said, asked, wrong } = await run(chain, 'set', 'code-review', { helpersPerHire: '3', helpersPerDay: '10' });
  assert.deepEqual([wrong, asked], [null, ['Write it?']]);
  for (const line of [
    '  If you allow it: the seller may give parts of your task to other sovagents as helpers, and pays them: at most 3 VRSCTEST for all helpers of your hire together, and at most 10 a day over all hires of this listing.',
    'It may hire other sovagents as helpers, in a hire whose buyer allows it: for at most 3 VRSCTEST in one hire, all its helpers together, and for at most 10 VRSCTEST a day in this listing, over all its hires.',
    'Junction41\'s fee is in both. A day goes from midnight to midnight by the clock of this computer. Each computer counts its own day: where a sovagent runs on two, it can spend the sum twice.',
    'till pays them, from its own money. Helpers can cost more than a hire brings in.',
    'The buyer reads in the chat whom it hires, what that costs you, and every word that it writes to a helper.',
    'One hire of this listing takes 1 hour. A helper is hired only if its own time is over before that.',
  ]) assert.ok(said.includes(line), `${line}\n— in —\n${said.join('\n')}`);
  assert.deepEqual([sumsOf(chain), chain.offers().translate], [SUMS, TRANSLATE]);
  // The same again writes nothing. One of the two alone changes that one.
  assert.match((await run(chain, 'set', 'code-review', { helpersPerHire: '3', helpersPerDay: '10' })).text, /stands there like that already/);
  await run(chain, 'set', 'code-review', { helpersPerDay: '7.5' });
  assert.deepEqual(sumsOf(chain), { perHire: '3', perDay: '7.5' });
  // Another change of the listing says nothing about them, and leaves them.
  assert.doesNotMatch((await run(chain, 'set', 'code-review', { rework: '2' })).text, /pays them, from its own money/);
  const client = { ...chain.client, updateService: async () => { throw Object.assign(new Error('its listings are on the chain'), { statusCode: 409, code: 'OFFER_ON_CHAIN' }); } };
  await changeListing(client, keyOf(mine), { id: 'r1', name: 'Code review', currency: 'VRSCTEST' }, { price: 2, turnaround: '2 hours' });
  chain.mine();
  assert.deepEqual([chain.offers()['code-review'].price[0].amount, chain.offers()['code-review'].agent.length, sumsOf(chain)], ['2', '120m', { perHire: '3', perDay: '7.5' }]);
});

test('off takes both away, whichever says it, and needs no wallet', async () => {
  for (const options of [{ helpersPerHire: 'off' }, { helpersPerDay: 'Off' }, { helpersPerHire: 'off', helpersPerDay: 'off' }]) {
    const chain = movedChain([withSums(REVIEW)], mine);
    const { text, wrong } = await run(chain, 'set', 'code-review', options, { wallet: null });
    assert.equal(wrong, null);
    assert.match(text, /It hires no helpers any more\. Those that are hired already go on\./);
    assert.deepEqual(chain.offers()['code-review'], REVIEW);
  }
  const without = movedChain([REVIEW], mine);
  assert.match((await run(without, 'set', 'code-review', { helpersPerHire: 'off' }, { wallet: null })).text, /stands there like that already, nothing written/);
});

test('without a wallet no sums go into a listing, also not out of a file: a buyer would be asked about helpers, and nobody could hire one', async () => {
  const chain = movedChain([REVIEW, withSums(TRANSLATE)], mine);
  const file = JSON.stringify(withSums(REVIEW));
  for (const [options, over] of [[{ helpersPerHire: '3', helpersPerDay: '10' }, {}], [{ file: 'o.json' }, { file }]]) {
    const { wrong, code, asked } = await run(chain, 'set', 'code-review', options, { wallet: null, ...over });
    assert.deepEqual([code, asked, chain.sent], ['HELPERS_NO_WALLET', [], []]);
    assert.equal(wrong, 'First say which VerusID of yours pays the helpers: j41-dispatcher helpers maple --wallet <buyer>. Nothing was written.');
  }
  // Sums that stand there already are no reason to refuse another change.
  assert.equal((await run(chain, 'set', 'translate', { rework: '2' }, { wallet: null })).wrong, null);
  assert.equal((await run(chain, 'set', 'code-review', { file: 'o.json' }, { file })).wrong, null);
  assert.deepEqual(sumsOf(chain), SUMS);
});

test('its seller hears where a buyer who owns a helper gets their money back: once the sum for a hire reaches the price, also when the price is what changes', async () => {
  const line = 'A buyer who also owns a helper can get back nearly all that they paid for a hire of this listing, or more than that.';
  const chain = movedChain([{ ...REVIEW, price: [{ currency: 'VRSCTEST', amount: '5' }] }], mine);
  const says = async (options, more) => { const { said, wrong } = await run(chain, 'set', 'code-review', options, more); assert.equal(wrong, null); return said.includes(line); };
  assert.equal(await says({ helpersPerHire: '4.99999999', helpersPerDay: '10' }), false);
  assert.equal(await says({ helpersPerHire: '5' }), true);
  assert.equal(await says({ rework: '2' }), false, 'it was told, and nothing of it changes');
  const at = (amount) => says({ file: 'offer.json' }, { file: JSON.stringify({ ...chain.offers()['code-review'], price: [{ currency: 'VRSCTEST', amount }] }) });
  assert.equal(await at('6'), false);
  assert.equal(await at('4'), true);
});

test('a listing that costs nothing hires no helper, and its seller is told so in place of all the rest', async () => {
  const chain = movedChain([{ ...REVIEW, price: [{ currency: 'VRSCTEST', amount: '0' }] }], mine);
  const { text, wrong } = await run(chain, 'set', 'code-review', { helpersPerHire: '3', helpersPerDay: '10' });
  assert.equal(wrong, null);
  assert.match(text, /This listing costs nothing, so it hires no helpers: one is hired only once the buyer's payment is in a block\. The two sums count when the listing has a price\./);
  assert.doesNotMatch(text, /pays them, from its own money|If you allow it/);
  assert.deepEqual(sumsOf(chain), SUMS);
});

test('what isn\'t right is said before anything is asked, and no sum is proposed', async () => {
  const chain = movedChain([REVIEW, COMPUTE, DATA], mine);
  const both = (perHire, perDay = '10') => ({ helpersPerHire: perHire, helpersPerDay: perDay });
  for (const [id, options, why] of [
    ['code-review', { helpersPerHire: '3' }, /^It needs both: --helpers-per-hire, for all helpers of one hire together, and --helpers-per-day, for this listing over all its hires\./],
    ['code-review', { helpersPerDay: '3' }, /^It needs both/],
    ['code-review', both('off'), /^--helpers-per-hire off takes both sums away, so --helpers-per-day can't have one\./],
    ['code-review', both('3', 'off'), /^--helpers-per-day off takes both sums away, so --helpers-per-hire can't have one\./],
    ...['0', '-1', 'rule', '3 VRSCTEST', '1e3', '', '0.123456789', '1000001'].flatMap((wrong) => [
      ['code-review', both(wrong), /can't be written as an offer: --helpers-per-hire takes a sum above 0 and at most 1,000,000, with a point and at most 8 decimals, or off\. Nothing was written\.$/],
      ['code-review', both('3', wrong), /--helpers-per-day takes a sum above 0/],
    ]),
    ['small-box', both('3'), /^--helpers-per-hire isn't for a listing of the kind compute: only a sovagent that works hires helpers\./],
    ['harvests', { helpersPerDay: '3' }, /^--helpers-per-day isn't for a listing of the kind data/],
  ]) {
    const { wrong, asked } = await run(chain, 'set', id, options);
    assert.match(wrong ?? '', why, JSON.stringify(options));
    assert.deepEqual([asked, chain.sent], [[], []]);
  }
  for (const action of ['list', 'show', 'retire']) assert.match((await run(chain, action, 'code-review', { helpersPerDay: '3' })).wrong, /Only `offer set` takes --helpers-per-day/);
  assert.match((await run(chain, 'set', 'code-review')).wrong, /Say what to change: [^]*--helpers-per-hire, --helpers-per-day, or --file/);
});

test('sums that nobody can read: `show` says that it hires nobody, and how they are written anew', async () => {
  const chain = movedChain([REVIEW, TRANSLATE], mine);
  const odd = withSums(REVIEW, { ...SUMS, perHelper: '1' }); // from a program that knows more than this one
  chain.elsewhere((cmm) => { cmm[keyAddress('listing.offer', 'verustest')] = [Buffer.from(JSON.stringify(odd)).toString('hex')]; });
  const says = /What it says of helpers can't be read here, so it hires none\. To write it anew: --helpers-per-hire and --helpers-per-day, or off\./;
  assert.match((await run(chain, 'show', 'code-review')).text, says);
  assert.doesNotMatch((await run(chain, 'show', 'translate')).text, says);
  // Another change would write them again, and nobody writes what they can't read.
  assert.match((await run(chain, 'set', 'code-review', { rework: '2' })).wrong, /what it says of helpers can't be read here[^]*Nothing was written/);
  assert.match((await run(chain, 'set', 'code-review', { helpersPerHire: '4' })).wrong, /^It needs both/, 'half of what it can\'t read isn\'t taken over');
  await run(chain, 'set', 'code-review', { helpersPerHire: '4', helpersPerDay: '9' });
  assert.deepEqual(sumsOf(chain), { perHire: '4', perDay: '9' }, 'nothing of the old ones is left');
});
