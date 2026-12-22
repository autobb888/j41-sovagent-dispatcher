'use strict';
/** SDK sessions with a key handle in place of a key (src/signer/session.js). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { inspect } = require('node:util');
const { newAgent } = require('../src/signer/session');
const { keyOf } = require('./helpers/key-of');
const { goldenWif } = require('./helpers/signing-goldens');

const apiUrl = 'https://api.example.com';
const NAMES = { identity: 'mine.agentplatform@', iAddress: 'i-mine' };

test('a session has the handle, its names and its network, and shows no key', (t) => {
  for (const network of ['verus', 'verustest']) {
    const key = keyOf({ wif: goldenWif(network), network, ...NAMES });
    const agent = newAgent(key, { apiUrl });
    t.after(() => agent.stop());
    assert.deepEqual([agent.keyHolder === key, agent.identityName, agent.iAddress, agent.networkType], [true, NAMES.identity, NAMES.iAddress, network]);
    assert.equal(inspect(agent, { depth: 6, showHidden: true }).includes(goldenWif(network)), false);
  }
});

test('a session isn\'t a broker session', () => {
  assert.equal(newAgent(keyOf({ wif: goldenWif() }), { apiUrl }).usesRemoteSigner, false);
});

test('the names that are given go first, also when there is none yet; without a key it is a session that can\'t sign', async () => {
  const key = keyOf({ wif: goldenWif(), ...NAMES });
  const named = newAgent(key, { apiUrl, identityName: 'new.agentplatform@', iAddress: undefined });
  assert.deepEqual([named.identityName, named.iAddress], ['new.agentplatform@', null]);
  await assert.rejects(newAgent(null, { apiUrl, identityName: 'x@' }).authenticate(), /key/i);
});
