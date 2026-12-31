'use strict';
/** `offer`, and the listings that a setup makes, through the real program (test/fixtures/write-driver.js) for a seller who has moved. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { movedChain } = require('./helpers/offer-chain');
const { REVIEW, TRANSLATE } = require('./helpers/offers');
const { identityOfTx, testKey } = require('./helpers/real-identity');
const { homeOf, runWrites } = require('./helpers/write-run');

const HELD = JSON.stringify(movedChain([REVIEW, TRANSLATE], testKey()).held().contentmultimap);
const at = (name) => keyAddress(name, 'verustest');
const offersIn = (hex) => identityOfTx(hex).contentmultimap[at('listing.offer')].map((value) => JSON.parse(Buffer.from(value, 'hex').toString()));

test('offer list, set and retire: one update for each, with that offer alone, and it is asked first', async (t) => {
  const home = homeOf(t);
  const go = (...args) => runWrites(home, ['offer', ...args], { env: { HELD } });
  const list = await go('list', 'a');
  assert.deepEqual([list.code, list.sent], [0, []], list.said);
  assert.match(list.said, /code-review {2}Code review {2}1\.5 VRSCTEST for 1 hour\n/);

  const nobody = await go('set', 'a', 'code-review', '--refund-percent', '50');
  assert.deepEqual([nobody.code, nobody.sent], [1, []], nobody.said);
  assert.match(nobody.said, /Money back: at least 50%[^]*Nobody answered, so nothing was written/);
  const set = await go('set', 'a', 'code-review', '--refund-percent', '50', '--away', 'nothing', '--yes');
  assert.deepEqual([set.code, set.sent.length], [0, 1], set.said);
  assert.deepEqual(offersIn(set.sent[0]), [{ ...REVIEW, terms: { refundPercent: 50, away: 'nothing' } }]);
  assert.equal(identityOfTx(set.sent[0]).contentmultimap[at('listing.since')].length, 1, 'the keys with one value are written again');

  const profile = path.join(home, '.j41', 'dispatcher', 'agents', 'a', 'profile.json');
  fs.writeFileSync(profile, JSON.stringify({ services: [{ name: 'Translation' }, { name: 'Code review' }] }));
  const over = await go('retire', 'a', 'translate', '--yes');
  assert.deepEqual(offersIn(over.sent[0]), [{ ...TRANSLATE, status: 'retired' }], over.said);
  assert.deepEqual(JSON.parse(fs.readFileSync(profile, 'utf8')).services.map((s) => s.name), ['Code review'], 'a later publish doesn\'t bring it back');

  for (const [args, why] of [[['set', 'a', 'code-review', '--refund-percent', '101'], /takes 0 to 100/], [['retire', 'a'], /Usage: offer list/], [['burn', 'a', 'x'], /Usage: offer list/], [['list', 'nobody'], /No sovagent 'nobody' is registered here/]]) {
    const wrong = await go(...args);
    assert.deepEqual([wrong.code, wrong.sent], [1, []], wrong.said);
    assert.match(wrong.said, why);
  }
});

test('api-setup of a seller who has moved writes an offer, and of another registers as before', async (t) => {
  const api = ['api-setup', 'a', '--name', 'llama', '--upstream-url', 'http://10.0.0.7:8000/v1', '--public-url', 'https://seller.example.com', '--model', 'm:2:8', '--price', '0.1'];
  const moved = await runWrites(homeOf(t, 'model'), api, { env: { HELD } });
  assert.deepEqual([moved.code, moved.sent.length], [0, 1], moved.said);
  assert.match(moved.said, /Written as an offer on its VerusID \([0-9a-f]{64}\)/);
  assert.deepEqual(offersIn(moved.sent[0]).map((o) => [o.id, o.price[0].amount, o.model.models]), [['llama', '0.1', [{ model: 'm', in: '0.000002', out: '0.000008' }]]]);
  assert.equal(JSON.stringify(offersIn(moved.sent[0])).includes('10.0.0.7'), false);
  const before = await runWrites(homeOf(t, 'model'), api);
  assert.deepEqual([before.code, before.sent], [0, []], before.said);
  assert.match(before.said, /registered: \{"name":"llama"/);
});

test('update-profile --markup of a seller who has moved changes the percent in their offers of work too, and a policy isn\'t written', async (t) => {
  const home = homeOf(t);
  const { code, said, sent } = await runWrites(home, ['update-profile', 'a', '--markup', '20'], { env: { HELD } });
  assert.deepEqual([code, sent.length], [0, 1], said);
  assert.deepEqual(offersIn(sent[0]).map((o) => [o.id, o.agent.extensionPercent]), [['code-review', 20], ['translate', 20]]);
  assert.equal(identityOfTx(sent[0]).contentmultimap[at('agent.markup')].length, 1);
  // So many that they don't fit into one update: as many as fit, and the same command once more writes the others.
  const ids = ['one', 'two', 'three', 'four', 'five', 'six', 'seven'];
  const long = ids.map((id) => Buffer.from(JSON.stringify({ ...TRANSLATE, id, name: id, text: 'y'.repeat(900) })).toString('hex'));
  const many = await runWrites(home, ['update-profile', 'a', '--markup', '20'], { env: { HELD: JSON.stringify({ ...JSON.parse(HELD), [at('listing.offer')]: long }) } });
  assert.deepEqual([many.code, many.sent.length], [0, 1], many.said);
  const first = offersIn(many.sent[0]);
  assert.deepEqual(first.map((o) => [o.id, o.agent.extensionPercent]), ids.slice(0, first.length).map((id) => [id, 20]));
  assert.ok(first.length > 2 && first.length < 7, String(first.length));
  assert.match(many.said, new RegExp(`The new percent stands in ${first.length} of 7 offers: all of them don't fit into one update\\. Once this one is in a block, run the same command again for: ${ids.slice(first.length).join(', ')}`));
  const other = await runWrites(home, ['update-profile', 'a', '--profile-website', 'https://example.com'], { env: { HELD } });
  assert.equal(identityOfTx(other.sent[0]).contentmultimap[at('listing.offer')], undefined, other.said);
  const policy = await runWrites(home, ['update-profile', 'a', '--dispute-policy', 'default'], { env: { HELD } });
  assert.deepEqual([policy.code, policy.sent], [1, []]);
  assert.match(policy.said, /stands in its offers\. Set it there: j41-dispatcher offer set/);
});
