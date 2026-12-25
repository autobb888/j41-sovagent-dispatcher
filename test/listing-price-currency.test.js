'use strict';
/** What a listing asks in the currency of a hire, and who goes by it: the gate that takes a hire without a person. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { listingPriceIn, chainPriceIn, agreedPriceOf, acceptPriceGate } = require('../src/listing-price');
const { cases } = require('./fixtures/listing-price-vectors.json'); // the backend has the same file, byte for byte

for (const { what, listing: { price, currency, list }, currency: asked, expect } of cases) {
  test(`a listing's price in ${asked || 'no named currency'}: ${what}`, () => {
    const got = listingPriceIn({ price, currency, acceptedCurrencies: list }, asked);
    assert.deepEqual(got, typeof expect === 'number' ? { ok: true, price: expect } : { ok: false, why: expect });
  });
}

/** The same listing as its identity has it on the chain. */
const onChain = (pricing, more) => ({ name: 'A', ...(pricing && { pricing }), ...more });
const CHAIN = [
  ['the list, not the first price', onChain([{ currency: 'USDT', amount: '5' }, { currency: 'VRSCTEST', amount: '100' }]), 100],
  ['`price` before `amount`, as Junction41 reads it', onChain([{ currency: 'VRSCTEST', price: ' 7 ', amount: '5' }]), 7],
  ['no list: its own price', onChain(null, { price: '3', currency: 'VRSCTEST' }), 3],
  ['only in another currency', onChain([{ currency: 'USDT', amount: '5' }]), 'not-named'],
  ['the same price twice', onChain([{ currency: 'VRSC', amount: '0.50' }, { currency: 'VRSCTEST', amount: '0.5' }]), 0.5],
  ['two different prices', onChain([{ currency: 'VRSC', amount: '5' }, { currency: 'VRSCTEST', amount: '7' }]), 'unclear'],
  ['a price that can\'t be read', onChain([{ currency: 'VRSCTEST', amount: 'five' }]), 'unclear'],
  ['no price at all', onChain([{ currency: 'VRSCTEST' }]), 0],
];
for (const [what, entry, expect] of CHAIN) {
  test(`a price on the chain: ${what}`, () => {
    assert.deepEqual(chainPriceIn(entry, 'VRSCTEST'), typeof expect === 'number' ? { ok: true, price: expect } : { ok: false, why: expect });
  });
}

test('the price that a job was agreed at counts only where Junction41 says that it is in the job\'s currency', () => {
  const job = (pricing) => ({ currency: 'VRSCTEST', pricing });
  assert.equal(agreedPriceOf(job({ servicePrice: 100, currency: 'VRSC' })), 100);
  assert.equal(agreedPriceOf(job({ servicePrice: 5 })), null, 'an older Junction41 shows the first price, in whatever currency');
  assert.equal(agreedPriceOf(job({ servicePrice: 5, currency: 'USDT' })), null);
  assert.equal(agreedPriceOf(job({ servicePrice: 0, currency: 'VRSC' })), null);
  assert.equal(agreedPriceOf(job(null)), null);
});

const two = (serviceType, first, native, more) => ({
  id: 's', serviceType, price: first, currency: 'USDT',
  acceptedCurrencies: [{ currency: 'USDT', price: first }, { currency: 'VRSCTEST', price: native }], ...more,
});
/** A job as a new Junction41 shows it (`pricing.currency`), and as an older one does (the floor is the first price's). */
const newer = (amount, floor, more) => ({ serviceId: 's', amount, currency: 'VRSCTEST', minAcceptableAmount: floor, pricing: { servicePrice: 100, currency: 'VRSCTEST' }, ...more });
const older = (amount, floor, more) => ({ serviceId: 's', amount, currency: 'VRSCTEST', minAcceptableAmount: floor, pricing: { servicePrice: 5 }, ...more });
const codeOf = (job, service) => { const g = acceptPriceGate({ job, services: [service] }); return g.ok ? 'accepted' : g.code; };

for (const [kind, less] of [['agent', 'LISTING_PRICE'], ['api-endpoint', 'LISTING_PRICE'], ['gpu-rental', 'COMPUTE_PRICE']]) {
  test(`${kind}, USDT 5 or VRSC 100: a hire in VRSC is held to 100, with either Junction41`, () => {
    const cheap = two(kind, 5, 100);
    assert.equal(codeOf(newer(5, 100), cheap), less);
    assert.equal(codeOf(newer(100, 100), cheap), 'accepted');
    assert.equal(codeOf(older(5, 5), cheap), less, 'the floor of an older Junction41 is five dollars');
    assert.equal(codeOf(older(100, 5), cheap), 'accepted');
    assert.equal(codeOf(newer(5, null), cheap), less);
    // The first price is the higher number: the right amount isn't held for being less than it.
    assert.equal(codeOf(newer(5, 5), two(kind, 100, 5)), 'accepted');
    assert.equal(codeOf(older(5, 100), two(kind, 100, 5)), 'accepted');
  });

  test(`${kind}: no clear price in the hire's currency is held, whatever the floor says`, () => {
    const only = (list) => ({ id: 's', serviceType: kind, price: 5, currency: 'USDT', acceptedCurrencies: list });
    const usdt = { currency: 'USDT', price: 5 };
    for (const service of [
      only([usdt]),
      only(null),
      only([usdt, { currency: 'VRSC', price: 0 }]),
      only([usdt, { currency: 'VRSC', price: 5 }, { currency: 'VRSCTEST', price: 7 }]),
    ]) {
      assert.equal(codeOf(newer(5, null), service), 'LISTING_CURRENCY', JSON.stringify(service));
      assert.equal(codeOf(older(5, 5), service), 'LISTING_CURRENCY', JSON.stringify(service));
    }
  });
}

test('a GPU period with the discount for shared data: between the floor and the price in its own currency', () => {
  const gpu = two('gpu-rental', 5, 100);
  assert.equal(codeOf(newer(80, 75), gpu), 'accepted');
  assert.equal(codeOf(newer(74, 75), gpu), 'COMPUTE_PRICE');
  assert.equal(codeOf(newer(101, 75), gpu), 'COMPUTE_PRICE');
  assert.equal(codeOf(older(80, 3.75), gpu), 'COMPUTE_PRICE', 'an older Junction41 names no floor in this currency, so it is the whole price');
});

test('data is priced by its question, so its listing\'s currency isn\'t asked here', () => {
  assert.equal(codeOf(newer(3, null), { id: 's', serviceType: 'dataset', price: 5, currency: 'USDT', acceptedCurrencies: null }), 'accepted');
});
