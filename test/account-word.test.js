'use strict';
/** What an account says on its VerusID of who checks what comes in when it buys (src/account-word.js), and what may be ordered then. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { writeAccountSovguard } = require('@junction41/sovagent-sdk/dist/account/index.js');
const { keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { accountWord, assertKept, whyNotKept } = require('../src/account-word');

const ME = 'iTesterAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const KEY = keyAddress('account.sovguard', 'verustest');
const identity = (word, who = ME) => ({ identityaddress: who, contentmultimap: word === null ? {} : { [KEY]: [word === 'odd' ? '6f6464' : writeAccountSovguard(word)] } });
const client = (is) => ({ getIdentityRaw: async () => { if (!is) throw new Error('away'); return { data: { identity: is } }; } });
const node = (is, state = 'ok') => ({ describe: () => ({ state }), getIdentityNow: async () => { if (!is) throw new Error('away'); return { identity: is }; } });
const word = (o) => accountWord({ iAddress: ME, network: 'verustest', ...o });

test('of two answers the one counts that asks for more; without a node of one\'s own Junction41 says it alone', async () => {
  for (const [ours, theirs, is] of [[null, null, null], [null, 'none', 'none'], ['none', null, 'none'], ['none', 'junction41', 'junction41'], ['junction41', 'none', 'junction41'], ['odd', 'junction41', 'unreadable'], ['none', 'odd', 'unreadable']]) {
    assert.equal(await word({ node: node(identity(ours)), client: client(identity(theirs)) }), is, `${ours}, ${theirs}`);
  }
  assert.equal(await word({ client: client(identity('junction41')) }), 'junction41');
  assert.equal(await word({ node: node(null, 'not_configured'), client: client(identity('junction41')) }), 'junction41');
  assert.equal(await word({ node: node(identity('none')), client: client(null) }), 'none', 'the node says it');
});

test('nobody knows it without the node\'s answer, and an answer about another identity is none', async () => {
  const unread = (e) => e.code === 'ACCOUNT_UNREAD' && e.laterMs > 0;
  await assert.rejects(word({ node: node(null), client: client(identity('none')) }), unread);
  await assert.rejects(word({ client: client(null) }), unread);
  await assert.rejects(word({ node: { describe: () => ({ state: 'refused' }) }, client: client(identity('none')) }), unread, 'a node whose settings are wrong');
  await assert.rejects(word({ client: client(identity('none', 'iAnotherAAAAAAAAAAAAAAAAAAAAAAAAAA')) }), unread);
  await assert.rejects(word({ node: node(identity('none', 'iAnotherAAAAAAAAAAAAAAAAAAAAAAAAAA')), client: client(identity('none')) }), unread);
});

test('an order can ask for more than the account, and never for less', async () => {
  assert.deepEqual([null, 'none', 'junction41', 'unreadable'].map((is) => [whyNotKept(is, true), whyNotKept(is, false)]), [
    [null, null], [null, null], [null, 'ACCOUNT_ASKS_FOR_SOVGUARD'], [null, 'ACCOUNT_SOVGUARD_UNREADABLE'],
  ]);
  const buys = (is, what) => assertKept({ iAddress: ME, network: 'verustest', client: client(identity(is)) }, what);
  await buys('none', 'data');
  await buys(null, 'data');
  await assert.rejects(buys('junction41', 'a skill'), { code: 'ACCOUNT_ASKS_FOR_SOVGUARD', message: /can't look into a skill\. Nothing was ordered\..*account sovguard <account> none/ });
  await assert.rejects(buys('odd', 'data'), { code: 'ACCOUNT_SOVGUARD_UNREADABLE' });
});
