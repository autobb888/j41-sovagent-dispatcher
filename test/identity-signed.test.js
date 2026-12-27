'use strict';
/**
 * "Has this VerusID signed this text?" has one answer, the SDK's. Its examples (rules/signatures.json) run here twice: with the SDK that this
 * program ships, and the way a signature under a hire goes, with a state of the identity as the key check reads it.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { identitySigned } = require('@junction41/sovagent-sdk/dist/signing/identity-signed.js');
const { verifyIdentitySig } = require('../src/access-contract-keycheck');
const { testKey } = require('./helpers/real-identity');
const { wholeSignature } = require('./helpers/whole-signature');

const RULES = path.join(path.dirname(require.resolve('@junction41/sovagent-sdk')), '..', 'rules');
const { examples, network } = JSON.parse(fs.readFileSync(path.join(RULES, 'signatures.json'), 'utf8'));
const PHONE = 'dp1:';

test('every example of the rules has its one answer in the SDK that is shipped here', () => {
  assert.ok(examples.length >= 40, `${examples.length}`);
  for (const { what, says, ...asked } of examples) {
    const is = identitySigned({ ...asked, network });
    assert.equal(is.ok ? 'ok' : is.why, says, what);
  }
});

test('the key check says the same of a state that was read just now', () => {
  // Whose keys these are and when they were looked up is what the check itself has asked for. What the chain says of an old block is asked in another way.
  const itsOwn = new Set(['WRONG_IDENTITY', 'KEYS_OLD']);
  let run = 0;
  for (const { what, says, identity, text, signatures, form, at } of examples) {
    if (itsOwn.has(says) || !at.now || typeof signatures !== 'string') continue;
    const isPhone = form !== 'message' && signatures.startsWith(PHONE);
    const { primaryAddresses, minimumSignatures, isRevoked = false } = identity.keys;
    const state = { primaryaddresses: primaryAddresses, minimumsignatures: minimumSignatures, revoked: isRevoked };
    const shown = isPhone ? signatures.slice(PHONE.length) : signatures;
    const is = verifyIdentitySig(state, text, shown, isPhone || form === 'data' ? 'signdata' : 'signmessage', { signerIAddress: identity.iaddress, network });
    assert.equal(is, says === 'ok', what);
    run += 1;
  }
  assert.ok(run >= 25, `${run}`);
});

const WHO = 'iPiVpd42L8USkzhvXNttuQCgioesR3Xf9x';
const [first, second] = [testKey(), testKey()];
const two = { primaryaddresses: [first.address, second.address], minimumsignatures: 2, revoked: false };
const text = 'J41-ACCEPT|Job:1|Ts:1';
const says = (state, signature, form = 'signmessage', who = WHO) => verifyIdentitySig(state, text, signature, form, { signerIAddress: who, network });

test('an identity that asks for two keys has signed with both, by a node or by a phone, and never with one', () => {
  const both = wholeSignature({ keys: [first, second], iAddress: WHO, text });
  const phone = wholeSignature({ keys: [first, second], iAddress: WHO, text, by: 'phone' }).slice(PHONE.length);
  assert.equal(says(two, both), true);
  assert.equal(says(two, phone, 'signdata'), true);
  assert.equal(says(two, wholeSignature({ keys: [first], iAddress: WHO, text })), false);
  assert.equal(says(two, phone, 'signmessage'), false, 'the form that is named counts');
  assert.equal(says(two, both, 'signed'), false, 'and one that nobody knows is none');
  assert.equal(says(two, both, 'signmessage', 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq'), false, 'a namesake with the same keys');
});

test('a revoked identity has signed nothing, and a list where one signature stands is none', () => {
  const both = wholeSignature({ keys: [first, second], iAddress: WHO, text });
  assert.equal(says({ ...two, revoked: true }, both), false);
  assert.equal(says(two, [both]), false);
  assert.equal(says({ ...two, minimumsignatures: undefined }, both), false, 'nobody says how many keys it asks for');
});
