'use strict';
/** `packs` and `site` through the real program (test/fixtures/write-driver.js), and a Junction41 that says whether orders are on. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { PACKS_OFF } = require('../src/pack-commands');
const { movedChain } = require('./helpers/offer-chain');
const { REVIEW, TRANSLATE } = require('./helpers/offers');
const { identityOfTx, testKey } = require('./helpers/real-identity');
const { homeOf, runWrites } = require('./helpers/write-run');

const HELD = JSON.stringify(movedChain([REVIEW, TRANSLATE], testKey()).held().contentmultimap);
const offersIn = (hex) => identityOfTx(hex).contentmultimap[keyAddress('listing.offer', 'verustest')].map((value) => JSON.parse(Buffer.from(value, 'hex').toString()));

/** Junction41's list of what it can do. */
async function junction(t, features) {
  const server = http.createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ version: '1', features })); });
  await new Promise((go) => { server.listen(0, '127.0.0.1', go); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

test('packs add, list, remove and stop: what is typed, one update each, and one sentence where orders are off', async (t) => {
  const home = homeOf(t);
  const J41_API_URL = await junction(t, ['orders.v1']);
  const go = (...args) => runWrites(home, ['packs', ...args], { env: { HELD, J41_API_URL } });
  const add = ['add', 'a', 'code-review', '--units', '50', '--days', '30', '--price', '5'];
  const nobody = await go(...add);
  assert.deepEqual([nobody.code, nobody.sent], [1, []], nobody.said);
  assert.match(nobody.said, /p1 {2}50 questions in 30 days, 5 VRSCTEST[^]*Nobody answered, so nothing was changed/);
  const added = await go(...add, '--yes');
  assert.deepEqual([added.code, added.sent.length], [0, 1], added.said);
  assert.deepEqual(offersIn(added.sent[0]), [{ ...REVIEW, packs: [{ id: 'p1', name: '50 questions', unit: 'question', units: 50, days: 30, price: { currency: 'VRSCTEST', amount: '5' } }] }]);
  const list = await go('list');
  assert.deepEqual([list.code, list.said.trim()], [0, 'a sells no packs. Add one: j41-dispatcher packs add a <listing>'], list.said);

  const off = (await junction(t, []));
  for (const [args, code] of [[['list', 'a'], 0], [[...add, '--yes'], 1]]) {
    const r = await runWrites(home, ['packs', ...args], { env: { HELD, J41_API_URL: off } });
    assert.deepEqual([r.code, r.sent, r.said.includes(PACKS_OFF)], [code, [], true], r.said);
  }
  for (const [args, why] of [[['add', 'a'], /Usage: packs add/], [['remove', 'a', 'code-review'], /Usage: packs add/], [['burn'], /Usage: packs add/], [['stop', 'J41-7K2M9QXR'], /No sovagent here has sold an order J41-7K2M9QXR/],
    [['add', 'nobody', 'x'], /No sovagent 'nobody' is registered here/], [['remove', 'a', 'code-review', 'p1'], /has no pack p1/]]) {
    const wrong = await go(...args);
    assert.deepEqual([wrong.code, wrong.sent], [1, []], wrong.said);
    assert.match(wrong.said, why);
  }
});

test('site: what is there, and what a chat needs before it can be turned on', async (t) => {
  const home = homeOf(t);
  const go = (...args) => runWrites(home, ['site', ...args], { env: { HELD } });
  assert.match((await go('list')).said, /No chat on a website is on/);
  for (const [args, why] of [[['add', 'a'], /Usage: site add/], [['pause'], /Usage: site add/], [['add', 'a', 'Code review'], /on which website/], [['add', 'a', 'Code review', '--on', 'https://shop.example'], /so it can't answer\. Give it a model first/],
    [['remove', 'site0001'], /There is no chat site0001/]]) {
    const wrong = await go(...args);
    assert.equal(wrong.code, 1, wrong.said);
    assert.match(wrong.said, why);
  }
  assert.equal(fs.existsSync(path.join(home, '.j41', 'dispatcher', 'sites.json')), false);
});
