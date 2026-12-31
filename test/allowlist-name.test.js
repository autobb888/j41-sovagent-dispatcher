'use strict';
/** `allowlist add`: only a buyer that there is comes onto the list. What the real command says and writes, against a made-up Verus node. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { scene, SELLER } = require('./helpers/pay-scene');
const { buyerCalled } = require('../src/allowlist-name');

test('a name that nobody has, or that can\'t be asked about, isn\'t added, and the next name to try is said', async (t) => {
  const { s, run } = await scene(t);
  s.names['bob.agentplatform@'] = SELLER;
  s.names['ann.agentplatform@'] = SELLER;
  s.names['ann.sovagent@'] = SELLER;
  const list = async () => (await run(['allowlist', 'agent-1'], { typed: '' })).stdout.trim();
  const add = (who) => run(['allowlist', 'agent-1', 'add', who], { typed: '' });
  const EMPTY = 'Allowlist for agent-1: (empty)';
  for (const [who, says] of [
    ['nobody@', '❌ There is no VerusID "nobody@". Is it written right? Nothing was added.'],
    ['bob', '❌ There is no VerusID "bob@". Did you mean bob.agentplatform@? Nothing was added.'],
    ['ann', '❌ There is no VerusID "ann@". Did you mean ann.agentplatform@ or ann.sovagent@? Nothing was added.'],
  ]) {
    const { status, stdout, stderr } = await add(who);
    assert.deepEqual([status, stderr.trim().split('\n').at(-1), stdout.includes('Added')], [1, says, false]);
    assert.equal(await list(), EMPTY);
  }
  s.chainIsDown = true;
  const away = await add('bob.agentplatform@');
  assert.equal(away.status, 1);
  assert.match(away.stderr, /❌ Whether there is a VerusID "bob\.agentplatform@" couldn't be asked of .* Try again in a few minutes\. Nothing was added\./);
  s.chainIsDown = false;
  assert.equal(await list(), EMPTY);

  const { status, stdout } = await add('bob.agentplatform');
  assert.equal(status, 0);
  assert.match(stdout, new RegExp(`bob\\.agentplatform@ is ${SELLER}\n✅ Added`));
  assert.deepEqual((await list()).split('\n').slice(1).map((l) => l.trim()), ['bob.agentplatform@', SELLER]);
  await run(['allowlist', 'agent-1', 'remove', 'bob.agentplatform'], { typed: '' });
  assert.equal(await list(), EMPTY, 'both forms go');
});

test('without a node of its own Junction41 is asked, and an i-address needs nobody', async () => {
  const chain = { describe: () => ({ state: 'not_configured' }) };
  const junction41 = async (who) => (who === 'bob@' ? SELLER : null);
  assert.deepEqual(await buyerCalled(' bob ', { chain, junction41 }), { who: 'bob@', iAddress: SELLER });
  await assert.rejects(buyerCalled('eve@', { chain, junction41 }), { code: 'ALLOWLIST_NOT_FOUND' });
  await assert.rejects(buyerCalled('eve@', { chain, junction41: async () => { throw new Error('away'); } }), { code: 'ALLOWLIST_NOT_CHECKED', message: /asked of Junction41 \(away\)/ });
  assert.deepEqual(await buyerCalled(SELLER, { chain }), { who: SELLER, iAddress: SELLER });
  const refused = { describe: () => ({ state: 'refused', reason: 'its address carries a password' }) };
  await assert.rejects(buyerCalled('bob@', { chain: refused, junction41 }), { code: 'ALLOWLIST_NOT_CHECKED', message: /its address carries a password/ }, 'Junction41 isn\'t asked in place of a node that is named');
});
