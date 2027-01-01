'use strict';
/**
 * What a listing of a model or a computer says, and what becomes of an order where it says something else by then: with the real command `hire`, in a sealed hire. The seller's listing
 * is what stands on the chain (`lists`), which may change between the moment when a person reads it and the one when it is ordered.
 */
process.env.NODE_ENV = 'test';
require('./helpers/own-home');
const test = require('node:test');
const assert = require('node:assert/strict');
const { writeAccountSovguard } = require('@junction41/sovagent-sdk/dist/account/index.js');
const { keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { listingTermsHash } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { createComputerScene } = require('./helpers/sealed-computer-scene');
const { createModelScene } = require('./helpers/sealed-model-scene');
const { identityOf } = require('./helpers/sealed-seller-scene');
const { createWayCli, BUYER, SELLER } = require('./helpers/sealed-way-cli');
const { offerFacts } = require('./helpers/signed-hire');

const KINDS = { model: { kind: 'model', make: createModelScene, amount: '1' }, computer: { kind: 'compute', make: createComputerScene, amount: '0.5' } };

async function world(t, name = 'model') {
  const { kind, make, amount } = KINDS[name];
  const x = await createWayCli(t, () => make(t), { kind });
  x.hire = (more = [], how) => x.run(['hire', 'one', SELLER, '--service', 'svc-1', '--amount', amount, '--currency', 'VRSCTEST', ...more], how);
  /** This is on the chain from now on, in place of what was there. */
  x.sells = (...list) => {
    const is = { ...x.s.identity, contentmultimap: identityOf(list, { iAddress: SELLER }).contentmultimap };
    x.s.chain[SELLER] = is;
    x.s.j41.identities.set(SELLER, is);
  };
  /** The same, in the moment when the next order is on its way: Junction41 looks at the chain too, and says that it is another listing by now. */
  x.sellsSoon = (...list) => {
    let isDone = false;
    x.front = ({ at }) => {
      if (at !== 'POST /v1/jobs' || isDone) return undefined;
      isDone = true;
      x.sells(...list);
      return { status: 409, code: 'OFFER_CHANGED' };
    };
  };
  x.orders = () => [...x.s.j41.jobs.values()].map(({ line }) => line);
  return x;
}

for (const name of Object.keys(KINDS)) {
  test(`the listing of a ${name} changes while a program orders it: nothing is ordered, and it hears what is different. The same command again is for the new one`, async (t) => {
    const x = await world(t, name);
    const now = { ...x.s.listing, description: 'Without the pictures.' };
    x.sellsSoon(now);
    const { out } = await x.hire(['--request-id', 'r-1']);
    assert.deepEqual([out.ok, out.code, out.ordered, out.changes, x.orders().length], [false, 'OFFER_CHANGED', false, [{ what: 'description', before: x.s.listing.description, now: now.description }], 0], JSON.stringify(out));
    assert.equal((await x.hire(['--request-id', 'r-1'])).out.code, 'HIRED');
    assert.deepEqual(x.orders().map((l) => l.termsHash), [listingTermsHash(now)]);
  });
}

test('the same with a person: they read what is different and are asked again', async (t) => {
  const x = await world(t);
  const now = { ...x.s.listing, description: 'Without the pictures.' };
  x.sellsSoon(now);
  const no = await x.hire([], { typed: ['yes', 'no'] });
  assert.match(no.stdout, /The listing has changed just now, and nothing was ordered\. What is different:\n\s+description: .* → Without the pictures\./);
  assert.equal(x.orders().length, 0, no.stdout);
  const then = { ...now, description: 'With the pictures.' };
  x.sellsSoon(then);
  const yes = await x.hire([], { typed: ['yes', 'yes'] });
  assert.deepEqual(x.orders().map((l) => l.termsHash), [listingTermsHash(then)], `${yes.stdout}${yes.stderr}`);
  x.sellsSoon({ ...then, price: '2' });
  const dearer = await x.hire([], { typed: ['yes', 'yes'] });
  assert.match(dearer.stdout + dearer.stderr, /On the chain this listing costs 2 VRSCTEST, and you offer 1\. Nothing was ordered/);
  assert.equal(x.orders().length, 1, 'never for a price that was too little by then');
});

test('nothing is ordered against what the buyer\'s account says of SovGuard, nor where nobody can read what it says', async (t) => {
  const x = await world(t);
  const KEY = keyAddress('account.sovguard', 'verustest');
  const says = (who, value) => { const is = { ...who, contentmultimap: value === null ? {} : { [KEY]: [value] } }; return is; };
  const both = (value) => { x.s.chain[BUYER] = says({}, value); x.s.j41.identities.set(BUYER, says(x.s.j41.identities.get(BUYER), value)); };
  both('6f6464');
  const { out } = await x.hire();
  assert.deepEqual([out.code, out.ordered, x.orders().length], ['ACCOUNT_SOVGUARD_UNREADABLE', false, 0], JSON.stringify(out));
  both(writeAccountSovguard('junction41'));
  const asked = (await x.hire()).out; // it isn't there for sealed hires: an order without it would go against the account
  assert.deepEqual([asked.code, asked.ordered, x.orders().length], ['ACCOUNT_ASKS_FOR_SOVGUARD', false, 0], JSON.stringify(asked));
  // Junction41 reads a block later than the node: the word counts from the block that has it.
  both(null);
  x.s.chain[BUYER] = says({}, writeAccountSovguard('junction41'));
  assert.equal((await x.hire()).out.code, 'ACCOUNT_ASKS_FOR_SOVGUARD', 'the word of the node, which Junction41 doesn\'t have yet');
  both(writeAccountSovguard('none'));
  assert.equal((await x.hire()).out.code, 'HIRED');
  assert.deepEqual(x.orders().map((l) => l.sovguardToBuyer), [null]);
});

test('the answer to an order is lost: the same command finds the hire, and there is one', async (t) => {
  const x = await world(t);
  x.s.j41.lie.answer = ({ path, stage }) => (path === '/v1/jobs' && stage === 'after' ? { status: 502, code: 'BAD_GATEWAY' } : null);
  const lost = (await x.hire(['--request-id', 'r-1'])).out;
  x.s.j41.lie.answer = null;
  const { out } = await x.hire(['--request-id', 'r-1']);
  assert.deepEqual([out.code, out.jobId, x.orders().length], ['HIRED', [...x.s.j41.jobs.keys()][0], 1], JSON.stringify([lost, out]));
});

const WARNING = [{ kind: 'not_delivered', times: 2, last: '2026-12-01', text: '2 buyers paid and got nothing, the last on 1 December.', sellerSays: 'My server was away.' }];
/** A seller who has moved has offers in place of listings. */
const OFFER = {
  v: 1, id: 'small', name: 'small model', text: 'Answers questions.', status: 'active', price: [{ currency: 'VRSCTEST', amount: '1' }], sovguard: 'none',
  model: { models: [{ model: 'small', in: '0.1', out: '0.2' }], currency: 'VRSCTEST' }, terms: { refundPercent: 50, rework: 2 },
};
async function moved(t, offer = OFFER) {
  const x = await world(t);
  x.sells(offer);
  x.listing = { ...x.listing, offer: { id: offer.id }, warning: null };
  return x;
}

test('a seller who has moved: the buyer reads the warning and the terms before the yes, and the order names the offer', async (t) => {
  const x = await moved(t);
  x.listing.warning = WARNING;
  const no = await x.hire([], { typed: ['no'] });
  assert.match(no.stdout, /\[!\] Warning: 2 buyers paid and got nothing, the last on 1 December\.\n +The seller says: My server was away\.\n +What holds for this hire:\n +Money back: at least 50% if you are right/);
  assert.ok(no.stdout.indexOf('What holds') < no.stdout.indexOf('Amount:'), no.stdout);
  assert.equal(x.orders().length, 0);
  assert.equal((await x.hire()).out.code, 'HIRED');
  const [{ service, form, termsHash }] = x.orders();
  assert.deepEqual({ service, form, termsHash }, (({ value, ...is }) => is)(offerFacts(OFFER)));
});

test('a seller who gives nothing back: that is what the buyer reads first', async (t) => {
  const x = await moved(t, { ...OFFER, terms: { refundPercent: 0 } });
  assert.match((await x.hire([], { typed: ['no'] })).stdout, /What holds for this hire:\n +⚠️ {2}No money back, even if nothing is delivered\./);
});

test('for a program: the terms stand in the answer, and with --terms nothing is ordered on other ones', async (t) => {
  const x = await moved(t);
  const { termsHash } = offerFacts(OFFER);
  const other = (await x.hire(['--terms', 'a'.repeat(64)])).out;
  assert.deepEqual([other.code, other.terms?.sha256, other.ordered, x.orders().length], ['OFFER_CHANGED', termsHash, false, 0], JSON.stringify(other));
  assert.equal((await x.hire(['--terms', 'no'])).out.code, 'BAD_TERMS');
  const { out } = await x.hire(['--terms', termsHash]);
  const is = out.terms ?? {};
  assert.deepEqual([out.code, is.form, is.id, is.sha256, is.refundPercent, is.givesNothingBack, is.warning], ['HIRED', 'offer', 'small', termsHash, 50, false, null], JSON.stringify(out));
});

test('an offer that changes while it is ordered: a person reads what is different, and with --terms nobody is asked', async (t) => {
  const x = await moved(t);
  const now = { ...OFFER, terms: { refundPercent: 20 } };
  x.sellsSoon(now);
  const is = await x.hire([], { typed: ['yes', 'no'] });
  assert.match(is.stdout, /What is different:\n +terms\.refundPercent: 50 → 20\n +terms\.rework: 2 → \(nothing\)\n +What holds for this hire:\n +Money back: at least 20%/);
  assert.equal(x.orders().length, 0);
  x.sellsSoon(OFFER);
  const no = await x.hire(['--terms', offerFacts(now).termsHash], { typed: ['yes', 'yes'] });
  assert.deepEqual([x.orders().length, /listing has changed since it was read/.test(no.stdout + no.stderr)], [0, true], no.stdout + no.stderr);
});
