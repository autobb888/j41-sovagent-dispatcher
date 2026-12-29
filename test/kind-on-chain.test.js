'use strict';
/** Is a listing that Junction41 shows as data, a model or a computer really none of work? What the seller's identity on the chain says to that. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { whyNotThisKind } = require('../src/buy/kind-on-chain');
const { textAdditions } = require('../src/onchain-listing');

const SELLER = 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq';
const listing = (name, serviceType) => ({ name, serviceType, price: 1, currency: 'VRSCTEST' });
const chainOf = (services, more = {}) => ({
  describe: () => ({ state: 'configured' }),
  getIdentityNow: async () => ({ identity: { identityaddress: SELLER, contentmultimap: services.length ? textAdditions('agent.services', JSON.stringify(services), { network: 'verustest', form: 'new' }) : {} } }),
  ...more,
});
const ask = async (chain, name, serviceType) => (await whyNotThisKind({ seller: SELLER, name, serviceType, chain }))?.code ?? null;

test('one listing by its name: of that type, of another one, or not there', async () => {
  const chain = chainOf([listing('Chat', 'api-endpoint'), listing('Writer', 'agent')]);
  assert.deepEqual([await ask(chain, 'Chat', 'api-endpoint'), await ask(chain, 'Writer', 'api-endpoint'), await ask(chain, 'Other', 'api-endpoint'), await ask(chainOf([]), 'Chat', 'api-endpoint')],
    [null, 'LISTING_KIND_DIFFERS', 'LISTING_KIND_DIFFERS', 'LISTING_KIND_DIFFERS']);
});

test('data, whose listing nobody named: who sells work beside it could be asked for that, so every listing counts', async () => {
  const [data, work] = [listing('Rows', 'dataset'), listing('Writer', 'agent')];
  assert.deepEqual([await ask(chainOf([data]), null, 'dataset'), await ask(chainOf([data, work]), null, 'dataset'), await ask(chainOf([]), null, 'dataset')], [null, 'LISTING_KIND_DIFFERS', 'LISTING_KIND_DIFFERS']);
});

test('no answer is no yes, and can be tried again; without a node, which only mainnet allows, Junction41\'s word counts', async () => {
  const away = chainOf([], { getIdentityNow: async () => { throw new Error('it did not answer'); } });
  const is = await whyNotThisKind({ seller: SELLER, name: 'Chat', serviceType: 'api-endpoint', chain: away });
  assert.deepEqual([is.code, is.retryable], ['LISTING_KIND_UNREAD', true]);
  assert.match(is.message, /it did not answer.*Nothing was ordered\./);
  assert.equal(await ask({ describe: () => ({ state: 'not_configured' }) }, 'Chat', 'api-endpoint'), null);
});
