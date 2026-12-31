'use strict';
/** `offer list|show|set|retire` (src/offer-commands.js) on a small chain, and the listings that other commands make for a seller who has moved. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { changeListing, registerListing, runOffer } = require('../src/offer-commands');
const { keyOf } = require('./helpers/key-of');
const { movedChain, offerChain } = require('./helpers/offer-chain');
const { COMPUTE, DATA, MODEL, REVIEW, TRANSLATE } = require('./helpers/offers');
const { testKey } = require('./helpers/real-identity');
const { keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');

const mine = testKey();
const OVER = { ...TRANSLATE, id: 'old', name: 'Old one', status: 'retired' };
const ALL = [REVIEW, TRANSLATE, COMPUTE, DATA, MODEL, OVER];

/** One run of the command. Gives { said, asked, wrong, ended }, and what it sent is in a block of `chain`. */
async function run(chain, action, id, options = {}, over = {}) {
  const r = { said: [], asked: [], ended: [], wrong: null };
  await runOffer({
    action, id, options, sovagent: 'maple', client: chain.client, key: keyOf(mine), expiryForIdentity: (tip) => tip + 200, cost: 'next to nothing', say: (line) => r.said.push(line),
    readFile: (name) => { if (name === 'gone.json') throw new Error('ENOENT'); return over.file ?? ''; }, confirm: async (q) => { r.asked.push(q); return over.answer ?? true; }, ended: (name) => r.ended.push(name),
  }).catch((e) => { r.wrong = e.message; });
  chain.mine();
  return { ...r, text: r.said.join('\n') };
}
const lastWrite = (chain) => (chain.held().contentmultimap[keyAddress('listing.offer', 'verustest')] ?? []).map((hex) => JSON.parse(Buffer.from(hex, 'hex').toString()));

test('list: one line for each, with what it costs and what stands out; show: what a buyer reads, and the whole of it', async () => {
  const chain = movedChain([{ ...REVIEW, terms: { refundPercent: 0 } }, ...ALL.slice(1)], mine);
  chain.elsewhere((cmm) => { cmm[keyAddress('listing.offer', 'verustest')] = [Buffer.from('{"v":2,"id":"odd"}').toString('hex')]; });
  const { said } = await run(chain, 'list');
  assert.deepEqual(said, [
    'code-review  Code review  1.5 VRSCTEST for 1 hour  no money back',
    'translate    Translation  0.5 VRSCTEST for 2 hours  paused',
    'small-box    Small box  2 VRSCTEST for 4 hours',
    'harvests     Harvests  priced in its catalog',
    'duskseek     duskseek  paid by use, in VRSCTEST',
    'old          Old one  0.5 VRSCTEST for 2 hours  ENDED',
    'odd          can\'t be read (at v), so nobody can order it',
  ]);
  const one = await run(chain, 'show', 'code-review');
  assert.match(one.text, /^Code review \(code-review, active\): 1\.5 VRSCTEST for 1 hour\nWhat a buyer reads before they order:\n {2}No money back, even if nothing is delivered\.\n[^]*\(Junction41's rule\)[^]*"refundPercent": 0/);
  assert.match((await run(chain, 'show', 'odd')).wrong, /can't be read \(at v\)[^]*\{"v":2,"id":"odd"\}/);
  assert.match((await run(chain, 'show', 'nothing')).wrong, /It has no offer "nothing"\. There are: code-review, translate/);
  assert.deepEqual((await run(movedChain([], mine), 'list')).said, ['It has no offers.']);
  assert.equal(chain.sent.length, 0);
});

test('set: the seller reads what a buyer will read and is asked once; one update writes that offer and nothing else of what they sell', async () => {
  const chain = movedChain(ALL, mine);
  const { said, asked, text } = await run(chain, 'set', 'code-review', { refundPercent: '50', refundHours: '96', complainHours: '48', rework: '3', away: 'nothing', stopped: 'Unused' });
  assert.deepEqual(asked, ['Write it?']);
  assert.match(text, /Money back: at least 50% if you are right[^]*A refund is paid within 4 days\.[^]*complain up to 48 hours after a delivery\.\n[^]*3 times[^]*Hires that are open keep the terms[^]*costs next to nothing/);
  assert.match(said.at(-1), /^✅ code-review is written \([0-9a-f]{64}\)\. Junction41 shows it once that is in a block\.$/);
  const now = { ...REVIEW, terms: { refundPercent: 50, refundHours: 96, complainHours: 48, rework: 3, away: 'nothing', stopped: 'unused' } };
  assert.deepEqual([lastWrite(chain), chain.offers().translate], [[now], TRANSLATE]);
  // The same again writes nothing and asks nothing.
  const again = await run(chain, 'set', 'code-review', { refundPercent: '50' });
  assert.deepEqual([again.asked, again.said, chain.sent.length], [[], ['✅ code-review stands there like that already, nothing written.'], 1]);
  // Junction41's rule again, for some and then for all.
  await run(chain, 'set', 'code-review', { refundPercent: 'rule', away: 'rule', stopped: 'rule' });
  assert.deepEqual(chain.offers()['code-review'].terms, { refundHours: 96, complainHours: 48, rework: 3 });
  await run(chain, 'set', 'code-review', { refundHours: 'rule', complainHours: 'rule', rework: 'rule' });
  assert.equal(Object.hasOwn(chain.offers()['code-review'], 'terms'), false);
});

test('set: who gives nothing back is asked just that; a no writes nothing; --yes isn\'t asked', async () => {
  const chain = movedChain([REVIEW], mine);
  const no = await run(chain, 'set', 'code-review', { refundPercent: '0' }, { answer: false });
  assert.deepEqual([no.asked, no.wrong, chain.sent], [['You give no money back, whatever happens, and a buyer reads that first. Write it?'], 'Nothing was written.', []]);
  const yes = await run(chain, 'set', 'code-review', { refundPercent: '0', yes: true });
  assert.deepEqual([yes.asked, chain.offers()['code-review'].terms], [[], { refundPercent: 0 }]);
});

test('set: what isn\'t right is said by its option, before anything is asked', async () => {
  const chain = movedChain(ALL, mine);
  for (const [id, options, why] of [
    ['code-review', { refundPercent: '101' }, /--refund-percent takes 0 to 100, or "rule"/],
    ['code-review', { refundPercent: '12.5' }, /--refund-percent takes/],
    ['code-review', { refundPercent: '-1' }, /--refund-percent takes/],
    ['code-review', { refundHours: '71' }, /--refund-hours takes 72 to 168/],
    ['code-review', { complainHours: '23' }, /--complain-hours takes 24 to 168/],
    ['code-review', { rework: '11' }, /--rework takes 0 to 10/],
    ['code-review', { away: 'time' }, /--away takes nothing, or "rule"/],
    ['code-review', { redoHours: '12' }, /--redo-hours isn't for a listing of the kind agent/],
    ['small-box', { complainHours: '48' }, /--complain-hours isn't for a listing of the kind compute: a buyer can complain as long as the rented time runs/],
    ['harvests', { rework: '2' }, /--rework isn't for a listing of the kind data/],
    ['old', { rework: '2' }, /old has ended, and that is for good/],
    ['nothing', { rework: '2' }, /It has no offer "nothing"/],
    [undefined, { rework: '2' }, /Say which offer/],
    ['code-review', {}, /Say what to change: --refund-percent, [^]*service-price/],
    ['code-review', { file: 'gone.json' }, /gone\.json can't be read as an offer \(ENOENT\)/],
  ]) {
    const { wrong, asked } = await run(chain, 'set', id, options);
    assert.match(wrong ?? '', why);
    assert.deepEqual([asked, chain.sent], [[], []]);
  }
  assert.match((await run(chain, 'list', undefined, { rework: '2' })).wrong, /Only `offer set` takes --rework/);
  await run(chain, 'set', 'harvests', { redoHours: '12', refundPercent: '100' });
  assert.deepEqual(chain.offers().harvests, { ...DATA, data: { ...DATA.data, redo: { hours: 12 } }, terms: { redoHours: 12, refundPercent: 100 } });
  await run(chain, 'set', 'harvests', { redoHours: 'rule' });
  assert.deepEqual([chain.offers().harvests.data, chain.offers().harvests.terms], [DATA.data, { refundPercent: 100 }]);
});

test('set --file: a whole offer, new or in place of one; it keeps its id and its kind', async () => {
  const chain = movedChain([REVIEW, OVER], mine);
  const file = (o) => ({ file: JSON.stringify(o) });
  const { v: _v, id: _id, status: _status, ...plain } = { ...REVIEW, name: 'Code review', later: 'x' };
  const made = await run(chain, 'set', undefined, { file: 'o.json', refundPercent: '20' }, file(plain));
  assert.equal(made.wrong, null);
  assert.deepEqual(chain.offers()['code-review-2'], { ...plain, v: 1, id: 'code-review-2', status: 'active', terms: { refundPercent: 20 } });
  assert.match(made.text, /^A new offer:/);
  await run(chain, 'set', 'code-review', { file: 'o.json' }, file({ ...plain, name: 'Review of code' }));
  assert.equal(chain.offers()['code-review'].name, 'Review of code');
  const sent = chain.sent.length;
  for (const [id, body, why] of [
    ['code-review', { ...TRANSLATE }, /has the offer "translate", and you named code-review/],
    ['code-review', { name: 'x y z', compute: { length: '60m' }, price: REVIEW.price }, /code-review is of the kind agent, and stays one/],
    ['old', { ...plain }, /old has ended/],
    [undefined, { ...OVER, status: 'active' }, /old has ended/],
    [undefined, [REVIEW], /has to hold one offer/],
    [undefined, { ...plain, text: 'x'.repeat(1001) }, /its description has 1,001 characters/],
    [undefined, { ...plain, terms: { refundHours: 10 } }, /what it promises isn't right at refundHours/],
    ['Not An Id', { ...plain }, /id isn't right/],
  ]) {
    const { wrong, asked } = await run(chain, 'set', id, { file: 'o.json' }, file(body));
    assert.match(wrong ?? 'nothing was wrong', why);
    assert.deepEqual([asked, chain.sent.length], [[], sent]);
  }
});

test('retire: it is asked, ends for good, and this computer forgets it', async () => {
  const chain = movedChain([REVIEW, TRANSLATE], mine);
  const { asked, ended, text } = await run(chain, 'retire', 'translate');
  assert.deepEqual([asked, ended, lastWrite(chain)], [['End translate?'], ['Translation'], [{ ...TRANSLATE, status: 'retired' }]]);
  assert.match(text, /nothing else can have its id\. Hires that are open go on[^]*✅ translate has ended/);
  assert.match((await run(chain, 'retire', 'translate')).wrong, /has ended already/);
  assert.equal(chain.sent.length, 1);
});

test('a seller who hasn\'t moved is told to, and nothing is written', async () => {
  const chain = offerChain({ [keyAddress('listing.status', 'verustest', 'before')]: ['00'] }, mine);
  for (const action of ['list', 'show', 'set', 'retire']) assert.match((await run(chain, action, 'code-review', action === 'set' ? { rework: '1' } : {})).wrong, /aren't offers yet[^]*keys move/);
  assert.equal(chain.sent.length, 0);
});

// ── listings that other commands make ────────────────────────────────────────

const RENTAL = { name: 'Big box', description: 'One payment holds it.', price: 3, currency: 'VRSCTEST', turnaround: '4 hours', paymentTerms: 'prepay', sovguard: false, serviceType: 'gpu-rental' };
const API = { name: 'llama', description: 'A model.', category: 'infrastructure-ops', price: 0.1, currency: 'VRSCTEST', turnaround: 'real-time', paymentTerms: 'postpay', sovguard: false, serviceType: 'api-endpoint', endpointUrl: 'http://10.0.0.7:8000/v1', modelPricing: [{ model: 'm', inputTokenRate: 0.000002, outputTokenRate: 0.000008 }], rateLimits: { requestsPerMinute: 60, tokensPerMinute: 1000 } };
const onChain = async () => { throw Object.assign(new Error('What you sell stands on your VerusID'), { statusCode: 409, code: 'OFFER_ON_CHAIN' }); };

test('a setup registers a listing at Junction41, or writes an offer where the seller has moved, without the address of their own server', async () => {
  const chain = movedChain([REVIEW], mine);
  const key = keyOf(mine);
  assert.deepEqual(await registerListing({ client: chain.client, registerService: async () => ({ id: 's-1' }) }, key, API), { result: { id: 's-1' } });
  assert.equal(chain.sent.length, 0);
  await assert.rejects(registerListing({ client: chain.client, registerService: async () => { throw new Error('no'); } }, key, API), /^Error: no$/);
  const agent = { client: chain.client, registerService: onChain };
  assert.match((await registerListing(agent, key, API)).txid, /^[0-9a-f]{64}$/);
  chain.mine();
  assert.deepEqual(chain.offers().llama, { v: 1, id: 'llama', name: 'llama', status: 'active', model: { models: [{ model: 'm', in: '0.000002', out: '0.000008' }], currency: 'VRSCTEST', limits: API.rateLimits }, text: 'A model.', category: 'infrastructure-ops', price: [{ currency: 'VRSCTEST', amount: '0.1' }], sovguard: 'none' });
  assert.deepEqual(await registerListing(agent, key, API), { txid: null }, 'it stands there already');
  // The same name again with another price changes that one, and what its seller promises stays.
  await run(chain, 'set', 'llama', { refundPercent: '30' });
  await registerListing(agent, key, { ...API, price: 0.2 });
  chain.mine();
  assert.deepEqual([chain.offers().llama.price, chain.offers().llama.terms, Object.keys(chain.offers()).length], [[{ currency: 'VRSCTEST', amount: '0.2' }], { refundPercent: 30 }, 2]);
  await registerListing(agent, key, RENTAL);
  chain.mine();
  assert.deepEqual([chain.offers()['big-box'].compute, chain.offers()['big-box'].price], [{ length: '240m' }, [{ currency: 'VRSCTEST', amount: '3' }]]);

  const row = { id: 's-9', name: 'Big box', currency: 'VRSCTEST', serviceType: 'gpu-rental' };
  const client = { ...chain.client, updateService: onChain };
  assert.deepEqual(await changeListing({ ...client, updateService: async () => ({ id: 's-9' }) }, key, row, { price: 9 }), { result: { id: 's-9' } });
  await changeListing(client, key, row, { name: 'Bigger box', price: 4, turnaround: '8 hours' });
  chain.mine();
  const { name, price, compute } = chain.offers()['big-box'];
  assert.deepEqual([name, price, compute.length, Object.keys(chain.offers()).length], ['Bigger box', [{ currency: 'VRSCTEST', amount: '4' }], '480m', 3]);
});

test('a setup that finds the listing on the chain counts it as listed', async () => {
  const { registerServiceOrChainListed } = require('../src/onchain-listing');
  assert.deepEqual(await registerServiceOrChainListed({ registerService: onChain }, API), { listed: 'chain' });
});

test('set: a pause is only what the seller says of it, and it needs how long and how often', async () => {
  const chain = movedChain([REVIEW, COMPUTE, DATA, MODEL], mine);
  const wrong = async (id, options) => (await run(chain, 'set', id, options)).wrong;
  assert.match(await wrong('code-review', { pause: '60' }), /^A pause needs both: --pause, for how many minutes at most, and --pause-times, how often in one hire\.$/);
  assert.match(await wrong('code-review', { pauseFee: '0.1' }), /needs both/);
  for (const options of [{ pause: '0', pauseTimes: '1' }, { pause: '10081', pauseTimes: '1' }, { pause: '60', pauseTimes: '11' }, { pause: '60', pauseTimes: '1', pauseFee: '-1' }, { pause: '60', pauseTimes: '1', pauseFee: '0.123456789' }]) {
    assert.match(await wrong('code-review', options), /^--pause/, JSON.stringify(options));
  }
  assert.match(await wrong('harvests', { pause: '60', pauseTimes: '2' }), /A listing of the kind data has no pause/);
  assert.match(await wrong('duskseek', { pause: '60', pauseTimes: '2' }), /A listing of the kind model has no pause/);
  assert.equal(chain.sent.length, 0);
  const { text } = await run(chain, 'set', 'code-review', { pause: '60', pauseTimes: '2', pauseFee: '0.1' });
  assert.match(text, /[Pp]ause[^]*0\.1/);
  assert.deepEqual(chain.offers()['code-review'].terms.pause, { minutes: 60, times: 2, fee: '0.1' });
  await run(chain, 'set', 'code-review', { pauseTimes: '3', pauseFee: 'rule' });
  assert.deepEqual(chain.offers()['code-review'].terms.pause, { minutes: 60, times: 3 }, 'one alone changes that one, and no fee is said any more');
  await run(chain, 'set', 'code-review', { pause: '10080', pauseTimes: '10' });
  assert.deepEqual(chain.offers()['code-review'].terms.pause, { minutes: 10080, times: 10 });
  assert.match(await wrong('small-box', { pause: '60', pauseTimes: '2' }), /^A computer can't be paused from this program/, 'nobody could keep that promise from here');
  await run(chain, 'set', 'code-review', { pause: 'rule' });
  assert.equal(chain.offers()['code-review'].terms?.pause, undefined);
});

test('set: how many tokens the price is for and which languages it speaks stand in a listing of work, and nowhere else', async () => {
  const chain = movedChain([REVIEW, COMPUTE], mine);
  const { text } = await run(chain, 'set', 'code-review', { tokens: '50000', speaks: 'EN, pt-br,de,en,zh-hant' });
  assert.match(text, /50,?000/);
  const { agent } = chain.offers()['code-review'];
  assert.deepEqual([agent.tokens, agent.speaks, agent.length], [50000, ['en', 'pt-BR', 'de', 'zh-Hant'], REVIEW.agent.length]);
  const wrong = async (id, options) => (await run(chain, 'set', id, options)).wrong;
  for (const options of [{ tokens: '0' }, { tokens: '1.5' }, { tokens: '1000000000001' }]) assert.match(await wrong('code-review', options), /^--tokens/);
  for (const speaks of ['english', 'en,', 'de_DE', Array.from({ length: 21 }, (_, i) => `a${String.fromCharCode(97 + i)}`).join(',')]) assert.match(await wrong('code-review', { speaks }), /^--speaks/, speaks);
  assert.match(await wrong('small-box', { tokens: '5' }), /--tokens is only for a listing of work, and this one is of the kind compute/);
  await run(chain, 'set', 'code-review', { tokens: 'rule', speaks: 'rule' });
  assert.deepEqual(chain.offers()['code-review'].agent, REVIEW.agent);
});
