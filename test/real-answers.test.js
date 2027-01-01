'use strict';
/**
 * What Junction41 gave for real identities on a private chain (test/fixtures/real-answers): a seller of each kind, one who moved to offers, and a buyer. Below
 * the five parents every value comes as hex, and a stand-in that puts a bare word there hides what a reader can't read.
 */
process.env.NODE_ENV = 'test';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'real-answers-home-')); // cli.js keeps its files under it
const test = require('node:test');
const assert = require('node:assert/strict');
const { PARENTS, keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { inspectChainSalesStatus } = require('../src/buyer-allowlist');
const { kindSaid, readOnChainServices } = require('../src/onchain-listing');
const { offersOf } = require('../src/offers');
const { createPublished } = require('../src/sealed-hires/published');
const { runAccount } = require('../src/account-commands');
const { contentOf } = require('./helpers/offer-chain');
const { keyOf } = require('./helpers/key-of');
const { testKey } = require('./helpers/real-identity');

const NETWORK = 'verustest';
const KINDS = { agent: 'letters', compute: 'small-box', data: 'datasets', model: 'llama', skill: 'skills' };
/** The `data` of GET /v1/me/identity/raw at that moment. */
const real = (moment) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'real-answers', `${moment}.me-identity-raw.json`), 'utf8')).answer.data;
/** Everything in the blocks up to that moment, as updates of one identity. */
const updatesOf = (...moments) => moments.map((moment) => { const is = real(moment); return { height: is.content?.block ?? is.blockHeight, identity: is.identity }; });
const under = (is, name) => is.identity.contentmultimap[keyAddress(name, NETWORK)];
const statusOf = (is) => { const { status, unparseable } = inspectChainSalesStatus(is, NETWORK); return { status, unparseable }; };
/** Junction41 with this answer. It takes every kind sealed. */
const client = (is) => ({
  getIdentityRaw: async () => ({ data: structuredClone(is) }),
  request: async (method, at) => { assert.equal(`${method} ${at}`, 'GET /v1/version'); return { sealedKinds: ['agent', 'gpu-rental', 'api-endpoint', 'dataset'] }; },
});

const SELLERS = { ...Object.fromEntries(Object.entries(KINDS).map(([kind, id]) => [`seller-${kind}.offer-in-block`, [kind, id]])), 'seller-agent.active-again': ['agent', 'letters'], 'moved-seller.move-in-block': ['agent', 'letters'], 'moved-seller.offer-after-move-in-block': ['agent', 'letters'] };

test('what a seller of each kind says is read: the status, the kind, and the offer that counts, also as an order looks it up', async () => {
  for (const [moment, [kind, id]] of Object.entries(SELLERS)) {
    const is = real(moment);
    assert.deepEqual(statusOf(is), { status: 'active', unparseable: false }, moment);
    assert.equal(kindSaid(is.identity, NETWORK), kind, moment);
    assert.deepEqual(offersOf(is).map((o) => o.id), [id], moment);
    assert.deepEqual([readOnChainServices(is).ok, readOnChainServices(is).services.length], [true, 1], moment);
    const published = createPublished({ me: { iAddress: is.identity.identityaddress }, network: NETWORK, node: () => ({ describe: () => ({ state: 'not_configured' }) }), client: () => client(is), ...(kind !== 'agent' && { isOn: () => true }) }); // by itself it looks for work only
    const its = await published.listing(id);
    assert.deepEqual([its?.form, its?.entry.offerId], ['offer', id], moment);
  }
  assert.deepEqual(statusOf(real('seller-agent.inactive')), { status: 'inactive', unparseable: false });
  assert.deepEqual(statusOf(real('moved-seller.older-form-in-block')), { status: 'active', unparseable: false }, 'an object in the older form');
});

test('a sealed hire of each kind isn\'t held for its seller\'s status, nor one of data or of a computer for a price that isn\'t the listing\'s; one of a seller who is closed is', async () => {
  const cli = require('../src/cli.js');
  fs.mkdirSync(path.join(process.env.HOME, '.j41', 'dispatcher', 'agents', 'agent-1'), { recursive: true });
  fs.writeFileSync(path.join(process.env.HOME, '.j41', 'dispatcher', 'agents', 'agent-1', 'agent-config.json'), JSON.stringify({ executor: 'local-llm', llmProvider: 'custom', llmBaseUrl: 'https://model.example/v1', llmModel: 'm' }));
  const rules = async (is, kind = 'agent') => {
    const who = { id: 'agent-1', identity: is.identity.name, iAddress: is.identity.identityaddress, ...testKey() };
    const me = { ...who, kind, key: keyOf(who) };
    const listing = { id: 'svc-1', name: 'It', serviceType: { compute: 'compute', data: 'dataset', model: 'api-endpoint', skill: 'dataset' }[kind] ?? 'agent', price: 1, currency: 'VRSCTEST', sessionParams: { duration: 60 } };
    const state = {
      agents: [me], agentSessions: new Map([['agent-1', { agent: { client: client(is) }, authedAt: Date.now() }]]), capabilities: new Map([['agent-1', { services: [listing] }]]), llmHealth: new Map([['agent-1', { ok: true, at: Date.now() }]]),
      disputePolicy: new Map(), agentMarkup: new Map(), seen: new Map(), active: new Map(), pendingPayment: new Map(), heldHires: new Map(), modelWatch: { check: async () => {} },
      chainSource: { describe: () => ({ state: 'not_configured' }) },
    };
    return cli.sealedHireRules(state, me, { id: 'job-1', serviceId: 'svc-1', buyerVerusId: 'iBuyerTest111111111111111111111111', amount: kind === 'agent' ? 1 : 7, currency: 'VRSCTEST' }, null, { agent: 'work', compute: 'computer', model: 'model' }[kind] ?? 'data');
  };
  for (const [moment, [kind]] of Object.entries(SELLERS)) assert.equal(await rules(real(moment), kind), null, moment);
  assert.match((await rules(real('seller-agent.inactive'))).message, /doesn't take this buyer's hires now/);
});

test('a name that was only registered isn\'t empty: its kind stands there, and no offer counts yet', () => {
  for (const kind of Object.keys(KINDS)) {
    const is = real(`seller-${kind}.registered`);
    assert.deepEqual([under(is, 'listing.kind'), kindSaid(is.identity, NETWORK), Object.keys(is.identity.contentmultimap).length, 'content' in is], [[Buffer.from(kind).toString('hex')], kind, 1, false]);
    assert.deepEqual(statusOf(is), { status: null, unparseable: false }, 'and no status, which isn\'t one that can\'t be read');
  }
});

test('Junction41 gives the state from before an update for as long as that waits, and the stand-in of the tests adds up the updates as it does', () => {
  const [waiting, before] = ['offer-waiting', 'first-write-in-block'].map((moment) => real(`seller-agent.${moment}`));
  assert.deepEqual({ ...waiting, blockHeight: null }, { ...before, blockHeight: null }); // that one is the tip of the chain
  for (const [kind, moments] of Object.entries({ agent: ['first-write-in-block', 'offer-in-block'], compute: ['first-write-in-block', 'offer-in-block'], data: ['first-write-in-block', 'website-in-block', 'offer-in-block'], model: ['first-write-in-block', 'offer-in-block'], skill: ['first-write-in-block', 'website-in-block', 'offer-in-block'] })) {
    for (let n = 1; n <= moments.length; n += 1) {
      const so = moments.slice(0, n).map((moment) => `seller-${kind}.${moment}`);
      assert.deepEqual(contentOf(updatesOf(...so)), real(so.at(-1)).content, so.at(-1));
    }
  }
  assert.ok(PARENTS.some((p) => p[NETWORK] === real('seller-agent.registered').identity.parent));
});

test('a page isn\'t written again with the next update, so it is read out of the history, and a change builds on that one', async () => {
  const page = real('buyer.sovguard-waiting'); // the page is in a block, the word about SovGuard isn't
  const now = real('buyer.sovguard-in-block');
  assert.deepEqual([under(page, 'account.page')?.length, under(now, 'account.page')], [1, undefined]);
  const said = [];
  const history = ['buyer.registered', 'buyer.sovguard-waiting', 'buyer.sovguard-in-block'].map((moment) => ({ height: real(moment).blockHeight, txid: real(moment).txid, identity: real(moment).identity }));
  const run = (action, options = {}) => runAccount({
    action, options: { link: [], ...options }, id: 'exab', client: { ...client(now), getIdentityHistory: async () => ({ data: { history } }) }, network: NETWORK, cost: 'next to nothing', say: (line) => said.push(line), sayWhoReads: () => {},
    expiryForIdentity: (tip) => tip + 200, confirm: async () => false, key: { network: NETWORK },
  });
  const { tagline } = JSON.parse(Buffer.from(under(page, 'account.page')[0], 'hex').toString());
  await run('show');
  assert.ok(said.join('\n').includes(tagline), said.join('\n'));
  said.length = 0;
  await assert.rejects(run('page', { contact: 'somewhere' }), /not confirmed; nothing was written/);
  assert.ok(said.join('\n').includes(tagline) && said.join('\n').includes('somewhere'), said.join('\n'));
});
