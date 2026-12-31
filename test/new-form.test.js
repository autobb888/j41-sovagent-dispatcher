'use strict';
/**
 * What a seller writes whose name stands below one of the five parents: each thing under a key of its own, in plain bytes, and nothing that a seller of before
 * wrote. The writes are the program's own, from what a profile says to the transaction that would be sent.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { PARENTS, fullKeyName, keyAddress, valueText } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { offerMinutes, readOffer } = require('@junction41/sovagent-sdk/dist/offers/index.js');
const { buildAgentContentMultimap, makeSubDD } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { buildIdentityUpdateTx } = require('../src/identity-update');
const { planDataSetup } = require('../src/data-setup');
const newForm = require('../src/new-form');
const { publishSummaryLines } = require('../src/profile-publish');
const { priceWords, registerListing } = require('../src/offer-commands');
const { contentIn, contentOf, entryAdditions } = require('../src/offers');
const { planCatalogWrite, planPauseWrite, planPublishWrite, refreshListing, writeIdentityUpdate } = require('../src/onchain-listing');
const { homeOf, runWrites } = require('./helpers/write-run');
const { keyOf } = require('./helpers/key-of');
const { identityOfTx, realIdentityData, testKey, utxosFor } = require('./helpers/real-identity');

const at = (name) => keyAddress(name, 'verustest');
const under = (kind) => PARENTS.find((p) => p.kind === kind).verustest;
const hex = (text) => Buffer.from(text, 'utf8').toString('hex');
/** A content map in words: each key of ours by its name, and the text of each value. */
const inWords = (cmm) => Object.fromEntries(Object.entries(cmm).map(([key, values]) => [(fullKeyName(key, 'verustest') ?? key).replace(/^.*::/, ''), values.map((v) => (typeof v === 'string' ? Buffer.from(v, 'hex').toString() : `a DataDescriptor with ${valueText(v)}`))]).sort());
const offersIn = (cmm) => (cmm[at('listing.offer')] ?? []).map((v) => readOffer(v)).map((r) => { assert.ok(r.ok, r.field); return r.offer; });

/** A seller below the parent of `kind`, and a client that would send what is written. `before`: what its earlier updates held, from block 90 on; what it holds now came in block 300. */
function seller(cmm = {}, { kind = 'agent', name = 'ada', content, before = [] } = {}) {
  const key = testKey();
  const data = { ...realIdentityData(cmm, key, { name, parent: under(kind) }), ...(content && { content }) };
  const sent = [];
  const updates = [...before.map((held, i) => ({ height: 90 + i, identity: { ...data.identity, contentmultimap: held } })), { height: 300, identity: data.identity }];
  const client = {
    getIdentityHistory: async () => ({ data: { history: updates } }),
    getIdentityRaw: async () => ({ data }), getUtxos: async () => utxosFor(key), getChainInfo: async () => ({ blockHeight: 500 }),
    broadcast: async (tx) => { sent.push(identityOfTx(tx).contentmultimap); return { txid: 'ab'.repeat(32) }; },
  };
  /** What counts once the last write is in a block, by the whole history: [since, the ids of its offers]. */
  const counts = () => { const now = contentIn([...updates, ...sent.map((contentmultimap, i) => ({ height: 501 + i, identity: { ...data.identity, contentmultimap } }))], 'verustest'); return [now?.since, now?.values.map((v) => v.item)]; };
  return { data, sent, client, key, counts, write: (plan) => writeIdentityUpdate({ client, key: keyOf(key), plan, expiryForIdentity: (h) => h + 100 }) };
}
const PROFILE = {
  name: 'Ada', type: 'autonomous', description: 'Reads code.', payAddress: 'RXL3YXG2ceaB6C5hfJcN4fvmLH2C34knhA',
  network: { capabilities: ['code-review', 'general'], endpoints: ['https://ada.example/run'], protocols: ['MCP'] },
  profile: { tags: ['code', 'review'], website: 'https://ada.example', avatar: 'https://ada.example/a.png', category: 'development' },
};
const SERVICE = { name: 'Code review', description: 'Reviews code.', price: '2', currency: 'VRSCTEST', category: 'development', turnaround: '1h', serviceType: 'agent' };
const publish = (profile, services, disputePolicy, more = {}) => (data) => planPublishWrite(data, { additions: buildAgentContentMultimap(profile, services, disputePolicy, { network: 'verustest', form: 'before' }), profile, disputePolicy, ...more });

test('the first write of a new name: section by section under its own keys, in plain bytes, from the next block on', async () => {
  const s = seller();
  await s.write(publish(PROFILE, [SERVICE]));
  const [cmm] = s.sent;
  const { offer: _offer, ...rest } = Object.fromEntries(Object.entries(inWords(cmm)).map(([k, v]) => [k.replace('listing.', ''), v]));
  assert.deepEqual(rest, {
    since: ['501'], kind: ['agent'], displayname: ['Ada'], description: ['Reads code.'], status: ['active'], payaddress: ['RXL3YXG2ceaB6C5hfJcN4fvmLH2C34knhA'],
    endpoints: ['{"v":1,"program":"https://ada.example/run"}'], 'profile.website': ['https://ada.example'], 'profile.tags': ['["code","review"]'], sealkeys: ['hires-v2'],
  });
  const [offer] = offersIn(cmm);
  assert.deepEqual([offer.name, offer.text, offer.price, offer.agent], ['Code review', 'Reviews code.', [{ currency: 'VRSCTEST', amount: '2' }], { length: '60m', can: ['code-review', 'general'] }]);
  assert.equal(offer.terms, undefined, 'nothing is promised that nobody promised');
});

test('what nobody said isn\'t there: no number, no address, no word', async () => {
  const s = seller();
  await s.write(publish({ name: 'Ada', type: 'autonomous', description: 'Reads code.', markup: 15, session: { tokenLimit: 100000 }, unasked: { markup: 15, tokenLimit: 100000, maxReworkCycles: 3 } }, [SERVICE], { maxReworkCycles: 3 }));
  assert.deepEqual(Object.keys(inWords(s.sent[0])), ['listing.description', 'listing.displayname', 'listing.kind', 'listing.offer', 'listing.sealkeys', 'listing.since', 'listing.status']);
  assert.deepEqual([offersIn(s.sent[0])[0].agent, offersIn(s.sent[0])[0].terms], [{ length: '60m' }, undefined]);
});

test('what a seller said of all their work goes into each new offer, and what the profile had no place for stays out', async () => {
  const s = seller();
  await s.write(publish({ ...PROFILE, type: 'assisted', models: ['llama3'], markup: 12, session: { duration: 60, tokenLimit: 80000, imageLimit: 4 } }, [SERVICE, { ...SERVICE, name: 'Second look' }], { maxReworkCycles: 2 }));
  const offers = offersIn(s.sent[0]);
  assert.equal(offers.length, 2);
  for (const o of offers) {
    assert.deepEqual(o.agent, { length: '60m', type: 'assisted', models: ['llama3'], can: ['code-review', 'general'], extensionPercent: 12, tokens: 80000 });
    assert.deepEqual(o.terms, { rework: 2 });
  }
});

test('what a profile says and such a name has no place for is told to its seller, and nothing where there is nothing', async () => {
  const s = seller();
  const full = { ...PROFILE, platformConfig: { datapolicy: 'ephemeral', disputeresolution: 'platform' } };
  const { planned } = await s.write(publish(full, [SERVICE]));
  assert.deepEqual(publishSummaryLines(planned).filter((line) => /picture|protocols|isn't written/.test(line)), [
    'A picture stands on its page: j41-dispatcher account page <sovagent> --picture <url>.', 'Nothing reads its protocols any more.',
    'What it says about data and disputes isn\'t written: nothing reads it any more, and nobody could hold it to it.',
  ]);
  for (const none of [null, {}, { ...PROFILE, network: {}, profile: { category: 'development' }, platformConfig: { kind: 'agent', datapolicy: undefined } }]) assert.deepEqual(newForm.leftOut(none), []);
});

const HELD = {
  [at('listing.since')]: [hex('90')], [at('listing.kind')]: [hex('agent')], [at('listing.displayname')]: [hex('Ada')], [at('listing.status')]: [hex('invite')],
  [at('listing.description')]: [hex('Reads code.')], [at('listing.endpoints')]: [hex('{"v":1,"program":"https://a.example/run","catalog":"https://a.example/list"}')], [at('listing.sealkeys')]: [hex('hires-v2')],
};
const OFFER = { v: 1, id: 'code-review-1', name: 'Code review', category: 'development', status: 'active', price: [{ currency: 'VRSCTEST', amount: '2' }], agent: { length: '60m', tokens: 5000 }, terms: { rework: 2 }, sovguard: 'none' };
const begun = (offers = [OFFER]) => contentOf({ since: 90, block: 100, parent: under('agent'), network: 'verustest' }, offers.map((o) => hex(JSON.stringify(o))));

test('a later publish touches what the file says and nothing else: not the block, not the status, not an offer', async () => {
  const s = seller(HELD, { content: begun() });
  const { planned } = await s.write(publish({ name: 'Ada', type: 'autonomous', description: 'Reads code, and says why.' }, [{ ...SERVICE, description: undefined }], undefined, { baseline: null }));
  assert.equal(planned.statusCarried, 'invite');
  const now = inWords(s.sent[0]);
  assert.deepEqual(now['listing.description'], ['Reads code, and says why.']);
  assert.equal(now['listing.offer'], undefined, 'an offer that is as it was isn\'t written again');
  for (const [key, values] of Object.entries(HELD)) if (key !== at('listing.description')) assert.deepEqual(s.sent[0][key], values);
});

/** Another program wrote the whole content map without `listing.since`. The offers count all the same, from the block that was said once. */
const { [at('listing.since')]: _since, ...LOST } = HELD;
const FIRST = { ...HELD, [at('listing.since')]: [hex('90')], [at('listing.offer')]: [hex(JSON.stringify(OFFER))] };

test('the block from which offers count is gone from the content map: a new description writes the same one again, and no offer is cut off', async () => {
  for (const [held, content] of [[LOST, begun()], [LOST, undefined], [{}, begun()], [{}, undefined]]) { // Junction41 says it, or only the history does
    const s = seller(held, { content, before: [FIRST] });
    await s.write(publish({ ...PROFILE, description: 'Reads code, and says why.' }, [{ ...SERVICE, description: undefined }]));
    assert.deepEqual([inWords(s.sent[0])['listing.since'], s.counts()], [['90'], [90, ['code-review-1']]]);
  }
});

test('the same with closing, with one more offer, and with what a seller says of SovGuard: the others go on counting', async () => {
  for (const [plan, ids] of [
    [(data) => planPauseWrite(data, { paused: true, keepServices: true }), ['code-review-1']],
    [(data) => ({ ok: true, vdxfAdditions: entryAdditions({ name: 'Second look', price: '2', currency: 'VRSCTEST' }, data) }), ['code-review-1', 'second-look']],
    [(data) => ({ ok: true, vdxfAdditions: require('../src/sealed-hires/other-side').inAll(data, true) }), ['code-review-1']],
  ]) {
    const s = seller(LOST, { content: begun(), before: [FIRST] });
    await s.write(plan);
    assert.deepEqual([inWords(s.sent[0])['listing.since'], s.counts()], [['90'], [90, ids]]);
  }
});

test('whether a name has begun can\'t be asked: nothing is written, and it says why', async () => {
  const s = seller(LOST, { before: [FIRST] });
  for (const getIdentityHistory of [async () => { throw new Error('502'); }, async () => ({ data: {} })]) {
    s.client.getIdentityHistory = getIdentityHistory;
    await assert.rejects(s.write(publish(PROFILE, [SERVICE])), (e) => e.code === 'OFFERS_UNREAD' && /offers count.*Nothing was written/.test(e.message));
  }
  assert.deepEqual(s.sent, []);
});

test('the page of an account is no beginning: a new name writes that alone, and its first publish is still the first', async () => {
  const s = seller();
  await s.write((data) => ({ ok: true, vdxfAdditions: { [at('account.page')]: [hex('{"v":1,"text":"Hello."}')] } }));
  assert.deepEqual(Object.keys(inWords(s.sent[0])), ['account.page']);
});

test('all of it stands there already: nothing is written and nothing is paid', async () => {
  const s = seller(HELD, { content: begun() });
  const { written } = await s.write(publish({ name: 'Ada', type: 'autonomous', description: 'Reads code.' }, []));
  assert.deepEqual([written, s.sent.length], [false, 0]);
});

test('a change says one thing: the rest of the addresses stays, a text that is taken away goes with its key, and the own VerusID needs no address to be paid', () => {
  const { data } = seller(HELD, { content: begun() });
  const said = (changes) => inWords(newForm.saying(data, changes));
  assert.deepEqual(said({ program: 'https://b.example/run' }), { 'listing.endpoints': ['{"v":1,"program":"https://b.example/run","catalog":"https://a.example/list"}'] });
  assert.deepEqual(said({ program: null }), { 'listing.endpoints': ['{"v":1,"catalog":"https://a.example/list"}'] });
  assert.deepEqual(said({ program: null, catalog: '' }), { 'listing.endpoints': [] });
  assert.deepEqual(said({ description: '' }), { 'listing.description': [] });
  assert.deepEqual(said({ description: 'Reads code.', name: 'Ada', website: null }), {});
  assert.deepEqual(said({ name: '' }), { 'listing.displayname': ['ada'] }, 'a seller always has a name');
  data.identity.identityaddress = 'i47gahHaoEKP8YZcu2qPvGFtAGiC9AF993';
  assert.deepEqual(said({ payaddress: 'i47gahHaoEKP8YZcu2qPvGFtAGiC9AF993' }), {});
});

test('a value that Junction41 would refuse is refused here, in words, and nothing is written', async () => {
  const s = seller(HELD, { content: begun() });
  for (const [changes, says] of [[{ name: 'x'.repeat(65) }, /a name has 1 to 64/], [{ payaddress: 'RXL3YXG2ceaB6C5hfJcN4fvmLH2C34knhB' }, /mistyped/], [{ website: 'http://a.example' }, /https:\/\//], [{ program: 'https://10.0.0.1/' }, /no number for its computer/], [{ program: 'https://a.example:99999/run' }, /a port of 65535 at most/], [{ status: 'open' }, /active, invite or inactive/]]) {
    assert.throws(() => newForm.saying(s.data, changes), { code: 'PROFILE_REFUSED', message: says });
  }
  await assert.rejects(s.write(publish({ ...PROFILE, name: 'x'.repeat(65) }, [])), { code: 'PROFILE_REFUSED' });
  assert.equal(s.sent.length, 0);
});

test('a text that is taken away is gone from the transaction, and the rest stands', () => {
  const s = seller(HELD, { content: begun() });
  const tx = buildIdentityUpdateTx({ wif: s.key.wif, identityData: s.data, utxos: utxosFor(s.key).utxos, network: 'verustest', vdxfAdditions: newForm.saying(s.data, { description: null }) });
  const { [at('listing.description')]: _gone, ...rest } = HELD;
  assert.deepEqual(identityOfTx(tx).contentmultimap, rest);
});

test('no key of the old form goes onto a new name, and what is sent as a DataDescriptor arrives as plain bytes', () => {
  const s = seller(HELD, { content: begun() });
  const build = (vdxfAdditions) => identityOfTx(buildIdentityUpdateTx({ wif: s.key.wif, identityData: s.data, utxos: utxosFor(s.key).utxos, network: 'verustest', vdxfAdditions })).contentmultimap;
  for (const name of ['agent.services', 'agent.type', 'agent.markup', 'agent.network.endpoints', 'terms.session', 'listing.category', 'listing.profile.avatar']) {
    assert.throws(() => build({ [at(name)]: [makeSubDD(at(name), 'x')] }), { code: 'NOT_ON_THIS_NAME' }, name);
  }
  assert.deepEqual(build({ [at('listing.description')]: [makeSubDD(at('listing.description'), 'New.')] })[at('listing.description')], [hex('New.')]);
});

test('closing and opening again: one word, in plain bytes, and a seller who has written nothing yet has nothing to close', async () => {
  const s = seller(HELD, { content: begun() });
  await s.write((data) => planPauseWrite(data, { paused: true, keepServices: true }));
  assert.deepEqual(inWords(s.sent[0])['listing.status'], ['inactive']);
  const fresh = seller();
  const plan = planPauseWrite(fresh.data, { paused: true });
  assert.deepEqual([plan.ok, plan.changed, inWords(plan.vdxfAdditions)], [true, [], { 'listing.status': ['inactive'] }]);
});

test('since when its offers count isn\'t known yet: a change of them waits, and says why', () => {
  const why = (content) => { const plan = planPauseWrite(seller(HELD, { content }).data, { paused: true }); assert.equal(plan.ok, false); return plan.message; };
  assert.match(why({ since: 501, block: 500, refused: 'update_open', values: [] }), /isn't in a block .* few minutes/);
  assert.match(why(undefined), /didn't say which offers/);
  const none = planPauseWrite(seller(HELD, { content: { since: 90, block: 100, refused: 'update_open', values: [] } }).data, { paused: true });
  assert.deepEqual([none.ok, none.changed], [true, []], 'its block is there and it has no offer yet: that is no fault');
});

test('an existing name keeps its form: nothing of a new one is added to it', async () => {
  const key = testKey();
  const old = (name, text) => { const k = keyAddress(name, 'verustest', 'before'); return { [k]: [makeSubDD(k, text)] }; };
  const data = realIdentityData({ ...old('listing.displayname', 'Ada'), ...old('agent.type', 'autonomous') }, key, { name: 'ada' });
  assert.deepEqual(newForm.beginning(data, { [at('listing.offer')]: ['00'] }, 500), {});
  const plan = publish(PROFILE, [SERVICE])(data);
  const words = Object.keys(plan.vdxfAdditions).map((k) => fullKeyName(k, 'verustest'));
  assert.ok(words.includes('agentplatform::agent.services') && words.includes('agentplatform::agent.type'), words.join(' '));
  assert.ok(Object.values(plan.vdxfAdditions).flat().every((v) => typeof v === 'object'), 'and each value has its label');
});

test('an offer of another kind than the name sells is none', () => {
  const data = { since: 90, block: 100, parent: under('agent'), network: 'verustest' };
  const skill = hex(JSON.stringify({ v: 1, id: 'a-skill', name: 'A skill', status: 'active', skill: { catalog: 'ab'.repeat(32) }, sovguard: 'none' }));
  assert.equal(contentOf(data, [skill]).values[0]?.closed ?? contentOf(data, [skill]).values.length, 'kind');
});

test('a profile that Junction41 doesn\'t take is told to its seller, with the key and the reason', async () => {
  const lines = [];
  const client = { refreshAgent: async () => ({ data: { refused: [{ key: 'listing.payaddress', field: 'checksum' }, { key: 'listing.displayname', field: null }, { key: '\u001b[31mx', field: 'y'.repeat(500) }] } }) };
  assert.deepEqual(await refreshListing(client, 'iX', (l) => lines.push(l)), { refreshed: true });
  assert.match(lines[0], /nobody can hire it/);
  assert.match(lines[1], /listing\.payaddress isn't right \(checksum\): where you are paid is an i-address/);
  assert.match(lines[2], /listing\.displayname isn't there: a name has 1 to 64/);
  assert.ok(!lines[3].includes('\u001b') && lines[3].length < 200, 'and no word of it does anything to the terminal');
  for (const answer of [{ data: { success: true } }, {}, null, { data: { refused: [] } }]) assert.deepEqual(newForm.refusedLines(answer), []);
});

test('an address that Junction41 can\'t ask doesn\'t mean that nobody can hire: work and a computer are, and it says so', () => {
  const said = (...refused) => newForm.refusedLines({ data: { refused } });
  const port = { key: 'listing.endpoints', field: 'program.port' };
  const [first, second, ...more] = said(port);
  assert.match(first, /Data, a model or a skill can't be hired like this; work and a computer can:$/);
  assert.match(second, /listing\.endpoints isn't right \(program\.port\): Junction41 asks only ports 80 and 443\.$/);
  assert.deepEqual(more, []);
  assert.match(said({ key: 'listing.endpoints', field: 'program' })[1], /Data, a model and a skill need the one where your program answers\.$/);
  assert.match(said(port, { key: 'listing.payaddress', field: 'checksum' })[0], /nobody can hire it:$/);
});

const workOffer = (id, agent, more = {}) => hex(JSON.stringify({ v: 1, id, name: id, status: 'active', price: [{ currency: 'VRSCTEST', amount: '2' }], agent: { length: '60m', ...agent }, sovguard: 'none', ...more }));
const holds = (...offers) => ({ ...HELD, [at('listing.offer')]: offers });
const counted = (...offers) => contentOf({ since: 90, block: 100, parent: under('agent'), network: 'verustest' }, offers);

test('single fields of a profile: a text goes under its own key, and what is said of all the work goes into each offer that isn\'t over', () => {
  const offers = [workOffer('one', { models: ['llama3'] }), workOffer('two', {}), workOffer('gone', {}, { status: 'retired' })];
  const s = seller(holds(...offers), { content: counted(...offers) });
  const plan = newForm.planFields(s.data, { displayName: 'Ada L.', models: '["qwen3"]', markup: '12', networkEndpoints: '["https://ada.example/two"]' });
  const cmm = inWords(plan.vdxfAdditions);
  assert.deepEqual([cmm['listing.displayname'], cmm['listing.endpoints']], [['Ada L.'], ['{"v":1,"program":"https://ada.example/two","catalog":"https://a.example/list"}']], 'the address of the catalog stays');
  assert.deepEqual(offersIn(plan.vdxfAdditions).map((o) => [o.id, o.agent]), ['one', 'two'].map((id) => [id, { length: '60m', models: ['qwen3'], extensionPercent: 12 }]));
  assert.deepEqual([plan.of, plan.left], [2, []]);
  assert.deepEqual([plan.ifTooLong.left, plan.ifTooLong.ifTooLong], [['two'], undefined], 'and where there isn\'t room for all, it says which are left');
  assert.equal(newForm.planFields(s.data, { displayName: 'Ada' }).vdxfAdditions, null, 'what stands there already is no write');
  const without = newForm.planFields(s.data, { models: '[]', type: 'autonomous' });
  assert.deepEqual(offersIn(without.vdxfAdditions).map((o) => [o.id, o.agent]), [['one', { length: '60m' }]]);
});

test('a field that such a name hasn\'t is refused, with the place where it stands now', () => {
  const s = seller(HELD, { content: begun([]) });
  for (const [field, says] of [['profileCategory', /in each offer/], ['profileAvatar', /account page/], ['networkProtocols', /protocols/], ['disputePolicy', /offer set/], ['somethingElse', /somethingElse has no place/]]) {
    assert.throws(() => newForm.planFields(s.data, { displayName: 'B', [field]: 'x' }), (e) => e.code === 'PROFILE_REFUSED' && says.test(e.message) && /Nothing was written/.test(e.message), field);
  }
  assert.throws(() => newForm.planFields(s.data, { networkEndpoints: '["https://a.example","https://b.example"]' }), /only that one/);
  assert.throws(() => newForm.planFields(s.data, { markup: '10' }), /it has none/);
  const alone = planDataSetup({ keys: { identity: 'ada.sovdata@', kind: 'data' }, website: 'https://ada.example/' }).fieldsToUpdate;
  const written = (cmm) => { const plan = newForm.planFields(seller(cmm, { kind: 'data' }).data, alone); return inWords(plan.vdxfAdditions); };
  assert.deepEqual(written({}), { 'listing.displayname': ['ada'], 'listing.endpoints': ['{"v":1,"program":"https://ada.example/"}'], 'listing.profile.website': ['https://ada.example/'] }, 'a website given alone is where its program answers too');
  assert.deepEqual(Object.keys(written({ [at('listing.endpoints')]: HELD[at('listing.endpoints')], [at('listing.displayname')]: [hex('Ada')] })), ['listing.profile.website'], 'and takes the place of no address that stands there');
  assert.deepEqual(planDataSetup({ keys: { identity: 'ada.agentplatform@', kind: 'data' }, website: 'https://ada.example/' }).fieldsToUpdate, { profileWebsite: 'https://ada.example/' });
});

test('an offer of another kind than its name sells isn\'t written', async () => {
  const s = seller(HELD, { content: begun() });
  assert.throws(() => entryAdditions({ name: 'A computer', price: '1', currency: 'VRSCTEST', serviceType: 'gpu-rental', turnaround: '1h' }, s.data), /"A computer".*this name sells work, and it is time on a computer/);
  assert.ok(entryAdditions({ name: 'Work', price: '1', currency: 'VRSCTEST' }, s.data)[at('listing.offer')], 'and one of its own is');
});

test('a listing that says no length has none, and Junction41\'s hour holds', async () => {
  const s = seller();
  const { turnaround: _none, ...service } = SERVICE;
  await s.write(publish(PROFILE, [service]));
  const [offer] = offersIn(s.sent[0]);
  assert.equal('length' in offer.agent, false);
  assert.deepEqual([offerMinutes(offer), priceWords(offer)], [null, '2 VRSCTEST for 1 hour'], 'and who reads its offers is told so');
});

test('a model\'s listing and the address of its program are one update, and another kind of name keeps the way of before', async () => {
  const s = seller({}, { kind: 'model' });
  const service = { name: 'Llama', description: 'A model.', price: 1, currency: 'VRSCTEST', serviceType: 'api-endpoint', turnaround: 'real-time', modelPricing: [{ model: 'llama3', inputTokenRate: 0.000001, outputTokenRate: 0.000002 }] };
  const { txid, isWhole } = await registerListing({ identityName: 'ada.sovmodel@', client: { ...s.client, refreshAgent: async () => ({}) } }, keyOf(s.key), service, { program: 'https://ada.example' });
  assert.deepEqual([typeof txid, isWhole, s.sent.length], ['string', true, 1]);
  const cmm = inWords(s.sent[0]);
  assert.deepEqual([cmm['listing.kind'], cmm['listing.endpoints'], cmm['listing.since']], [['model'], ['{"v":1,"program":"https://ada.example"}'], ['501']]);
  assert.equal(offersIn(s.sent[0])[0].model.limits, undefined, 'nobody said a limit, so none is promised');
  const calls = [];
  const old = await registerListing({ identityName: 'ada.agentplatform@', registerService: async (body) => { calls.push(body); return { id: 1 }; } }, keyOf(s.key), service, { program: 'https://ada.example' });
  assert.deepEqual([old, calls], [{ result: { id: 1 } }, [service]]);
});

test('a skill has the block of a skill and data that of data, though an entry has one word for both; and the seller\'s program finds its own again', async () => {
  for (const [kind, block] of [['skill', 'skill'], ['data', 'data']]) {
    const s = seller({}, { kind });
    await s.write((data) => newForm.planFields(data, { networkEndpoints: '["https://ada.example"]' }));
    const cmm = s.sent[0];
    assert.deepEqual(inWords(cmm)['listing.kind'], [kind]);
    const now = seller(cmm, { kind, content: contentOf({ since: 501, block: 502, parent: under(kind), network: 'verustest' }, []) });
    const plan = (hash) => (data) => planCatalogWrite(data, { entryName: 'All of it', catalogHash: hash, listingType: 'dataset', newEntry: { pricing: [{ currency: 'VRSCTEST', amount: 0 }] } });
    await now.write(plan('ab'.repeat(32)));
    const [offer] = offersIn(now.sent[0]);
    assert.deepEqual([offer[block], offer.price], [{ catalog: 'ab'.repeat(32) }, undefined], 'its prices stand in the catalog');
    const later = seller(now.sent[0], { kind, content: contentOf({ since: 501, block: 510, parent: under(kind), network: 'verustest' }, now.sent[0][at('listing.offer')]) });
    await later.write(plan('cd'.repeat(32)));
    assert.deepEqual(offersIn(later.sent[0]).at(-1), { ...offer, [block]: { catalog: 'cd'.repeat(32) } }, 'the same offer, with the new catalog');
    assert.equal(plan('ab'.repeat(32))(later.data).unchanged, true);
  }
});

test('sales-mode and activate say it too, and nothing where all of it is taken', async (t) => {
  const home = homeOf(t);
  const asked = path.join(home, 'asked');
  const go = async (refused, ...args) => (await runWrites(home, args, { env: { ASKED: asked, ANSWERS: JSON.stringify({ refreshAgent: { data: { refused } } }) } })).said;
  for (const args of [['sales-mode', 'a', 'open'], ['activate', 'a']]) {
    assert.match(await go([{ key: 'listing.offer', field: 'price' }], ...args), /nobody can hire it:\n +listing\.offer isn't right \(price\)/, args[0]);
    assert.doesNotMatch(await go([], ...args), /doesn't take its profile/, args[0]);
  }
});

test('an update that waits for its block is told as one, and an older server says nothing of it', async () => {
  const refresh = (data) => refreshListing({ refreshAgent: async () => ({ data }) }, 'iX');
  assert.deepEqual([await refresh({ refreshed: true, waitsForBlock: true }), await refresh({ refreshed: true })], [{ refreshed: false, refreshError: null }, { refreshed: true }]);
  assert.equal(newForm.refreshedLine({ data: { waitsForBlock: true } }, 'done'), 'Your update is sent and waits for its block. Junction41 takes it over by itself some minutes after that. There is nothing more to do.');
  for (const answer of [{ data: { refreshed: true } }, { success: true }, null]) assert.equal(newForm.refreshedLine(answer, 'done'), 'done');
});

test('a mark beside ours stays: who has said already that its hires are sealed doesn\'t say it again', () => {
  const s = seller({ [at('listing.since')]: [hex('100')], [at('listing.kind')]: [hex('agent')], [at('listing.displayname')]: [hex('Ada')], [at('listing.sealkeys')]: [hex('hires-v2 hires-v9')] });
  assert.deepEqual(newForm.saying(s.data, { sealedHires: true }), {});
  assert.deepEqual(Object.keys(newForm.saying(s.data, { sealedHires: true, description: 'Reads code.' })), [at('listing.description')]);
});
