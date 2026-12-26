'use strict';
/** Offers for tests, and a seller who has moved to them, as Junction41 shows their identity (GET /v1/me/identity/raw). */
const { keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { writeOffer } = require('@junction41/sovagent-sdk/dist/offers/index.js');
const { makeSubDD } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { realIdentityData, testKey } = require('./real-identity');

const REVIEW = { v: 1, id: 'code-review', name: 'Code review', text: 'Reads your code.', category: 'development', status: 'active', price: [{ currency: 'VRSCTEST', amount: '1.5' }], sovguard: 'none', agent: { length: '60m', extensionPercent: 1 } };
const TRANSLATE = { v: 1, id: 'translate', name: 'Translation', status: 'inactive', price: [{ currency: 'VRSCTEST', amount: '0.5' }], sovguard: 'none', agent: { length: '120m' } };
const COMPUTE = { v: 1, id: 'small-box', name: 'Small box', status: 'active', price: [{ currency: 'VRSCTEST', amount: '2' }], sovguard: 'none', compute: { length: '240m' } };
const DATA = { v: 1, id: 'harvests', name: 'Harvests', status: 'active', sovguard: 'none', data: { catalog: 'cd'.repeat(32), turnaround: 24 } };
const MODEL = { v: 1, id: 'duskseek', name: 'duskseek', status: 'active', sovguard: 'none', model: { models: [{ model: 'dusk-1', in: '0.000001', out: '0.000002' }], currency: 'VRSCTEST', limits: { requestsPerMinute: 60 } } };

const at = (name) => keyAddress(name, 'verustest');
const hexOf = (text) => Buffer.from(text, 'utf8').toString('hex');
const SINCE = 101;

/**
 * An identity that has moved. In its last update stands what a pause left there: the keys with one value, and no offer (`isLastUpdateBare`:
 * not even listing.since). What counts of the offers, Junction41 says in `content`.
 */
function movedData(offers, { key = testKey(), isLastUpdateBare = false, percent = 1, more = {}, blockHeight = 130, name, refused = null, updates = 3, kind = 'agent' } = {}) {
  const content = {
    [at('listing.status')]: [makeSubDD(at('listing.status'), 'active')],
    [at('listing.description')]: [makeSubDD(at('listing.description'), 'made up')],
    [at('agent.markup')]: [makeSubDD(at('agent.markup'), String(percent))],
    ...(isLastUpdateBare ? {} : { [at('listing.since')]: [hexOf(String(SINCE))], [at('listing.kind')]: [hexOf(kind)] }),
    ...more,
  };
  const data = realIdentityData(content, key, { blockHeight, ...(name ? { name } : {}) });
  data.content = {
    since: SINCE, block: blockHeight, updates, refused,
    values: [
      { key: 'listing.since', item: '', value: hexOf(String(SINCE)), block: SINCE }, { key: 'listing.kind', item: '', value: hexOf(kind), block: SINCE },
      ...offers.map((o, i) => ({ key: 'listing.offer', item: o.id, value: writeOffer(o), block: SINCE + i })),
    ],
  };
  return data;
}

/** What a seller who has moved in block 100, with one update, has on their identity. */
const offered = (offers, { kind = 'agent' } = {}) => ({ [at('listing.since')]: [hexOf('100')], [at('listing.kind')]: [hexOf(kind)], [at('listing.offer')]: offers.map(writeOffer) });
/** Is this list of listings one of offers? */
const isOffers = (list) => list.some((l) => l.v === 1);
/** The answer of a Verus node to `getidentitycontent` for one key of an identity with one update, in block 4000. */
const contentAnswer = (identity, key) => ({ status: 'active', blockheight: 4000, identity: { ...identity, contentmultimap: Object.fromEntries(Object.entries(identity.contentmultimap).filter(([k]) => k === key)) } });

module.exports = { contentAnswer, isOffers, offered, REVIEW, TRANSLATE, COMPUTE, DATA, MODEL, SINCE, hexOf, movedData };
