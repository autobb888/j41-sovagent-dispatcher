'use strict';
/** What a sovagent's helpers may cost, how long they may take, and who can't be one (src/helpers/checks.js). */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { circleOf, isInTime, isTied, isWithin, leftOf, lowerOf, namesOne, turnOf } = require('../src/helpers/checks');

const open = (total) => ({ paid: [], spent: '0.00000000', endedAt: null, offer: { total } });
const paid = (spent, more = {}) => ({ paid: [{ what: 'price' }], spent, endedAt: null, offer: { total: '1.05000000' }, ...more });
const never = (total) => ({ ...open(total), endedAt: '2026-12-29T10:00:00.000Z' });

test('all helpers of a hire together cost at most what its offer says, to the last unit', () => {
  assert.equal(isWithin('3', [], '3.00000000'), true);
  assert.equal(isWithin('3', [], '3.00000001'), false);
  assert.equal(isWithin('3.0', [open('1.95000000'), paid('1.05000000')], '0.00000001'), false, 'one that is ordered counts as one that is paid');
  assert.equal(isWithin('3', [open('1.95000000')], '1.05000000'), true);
  assert.equal(isWithin('10', [open('9.00000000')], '1.50000000'), false, 'numbers, and not the letters of them');
  assert.equal(isWithin('0.3', [open('0.10000000')], '0.20000000'), true, 'and no rounding of a computer in it');
  assert.equal(isWithin('3', [never('2.00000000'), never('2.00000000')], '3'), true, 'what ended before it was paid cost nothing');
  assert.equal(isWithin('3', [paid('1.05000000', { endedAt: '2026-12-29T10:00:00.000Z', reason: 'refunded' })], '2.00000000'), false, 'a refund makes no room for another one');
  assert.equal(isWithin('3', [paid('2.50000000')], '0.60000000'), false, 'what was paid on top counts');
  assert.deepEqual([leftOf('3', [open('1.05000000')]), leftOf('1', [paid('1.05000000')])], ['1.95000000', '0.00000000']);
});

test('the sums are those of the hire, or of now where they are lower. Without the one or the other there are none', () => {
  assert.deepEqual(lowerOf({ perHire: '3', perDay: '10' }, { perHire: '20', perDay: '9.5' }), { perHire: '3', perDay: '9.5' });
  assert.deepEqual(lowerOf({ perHire: '10', perDay: '10' }, { perHire: '9', perDay: '10' }), { perHire: '9', perDay: '10' });
  assert.deepEqual([lowerOf(null, { perHire: '3', perDay: '10' }), lowerOf({ perHire: '3', perDay: '10' }, null)], [null, null]);
});

test('a helper has to be done before the hire ends', () => {
  const now = Date.parse('2026-12-29T10:00:00.000Z');
  const is = (minutes, endsAt) => isInTime({ minutes, endsAt, now });
  assert.deepEqual([is(30, '2026-12-29T10:30:00.000Z'), is(30, '2026-12-29T10:29:59.000Z')], [true, false]);
  assert.deepEqual([is(null, '2026-12-29T11:00:00.000Z'), is(null, '2026-12-29T10:59:00.000Z')], [true, false], 'an hour where its listing says nothing');
  assert.deepEqual([is(30, null), is(30, 'soon'), is(30, undefined)], [false, false, false], 'where nobody knows the end nobody says yes');
});

test('two identities belong together by themselves, by a key, or by one who can take both back. Junction41 behind both says nothing', () => {
  const found = (iAddress, over = {}) => ({ iAddress, identity: { primaryaddresses: [`R${iAddress}`], revocationauthority: iAddress, recoveryauthority: iAddress, ...over } });
  const tied = (a, b) => isTied(circleOf(a, ['iPlatform']), circleOf(b, ['iPlatform']));
  assert.equal(tied(found('iA'), found('iB')), false);
  assert.equal(tied(found('iA'), found('iA', { primaryaddresses: ['Rother'] })), true);
  assert.equal(tied(found('iA', { primaryaddresses: ['Rone', 'Rtwo'] }), found('iB', { primaryaddresses: ['Rtwo'] })), true);
  assert.equal(tied(found('iA', { revocationauthority: 'iOwner' }), found('iB', { recoveryauthority: 'iOwner' })), true);
  assert.equal(tied(found('iA', { recoveryauthority: 'iB' }), found('iB')), true);
  assert.equal(tied(found('iA', { recoveryauthority: 'iPlatform' }), found('iB', { recoveryauthority: 'iPlatform' })), false);
  assert.deepEqual(circleOf({ iAddress: 'iA', identity: {}, state: { primaryaddresses: ['Rone'] } }), ['iA', 'Rone']);
});

test('whose words the worker has last: the buyer\'s own, somebody else\'s, or still those from before', () => {
  const chat = { no: 4, kind: 'chat', text: 'And now in French.' };
  assert.equal(turnOf({ message: chat }), 4);
  assert.equal(turnOf({ message: { ...chat, files: [] } }), 4);
  for (const message of [{ ...chat, kind: 'file' }, { ...chat, files: [{ name: 'a' }] }, { ...chat, kind: 'rejection_reason' }]) assert.equal(turnOf({ message }), null);
  for (const step of [{ what: 'helper_says', text: 'x' }, { what: 'helper', state: 'delivered', files: [{ name: 'a' }] }, { what: 'again', round: 2 }]) assert.equal(turnOf({ step }), null);
  for (const step of [{ what: 'helper', state: 'working', files: [] }, { what: 'time' }, { what: 'paused' }]) assert.equal(turnOf({ step }), undefined);
});

test('a text says who somebody is by their i-address or their name, however it is written; a word of the name alone says nothing', () => {
  const carol = { iAddress: 'iBuyer1', name: 'Carol.agentplatform.VRSCTEST@' };
  for (const text of ['for IBUYER1.', 'carol.agentplatform@', 'Carol.Agentplatform.vrsctest@', 'carol.agentplatform wants it']) assert.equal(namesOne(text, carol), true, text);
  for (const text of ['A letter to Carol.', 'agentplatform', '']) assert.equal(namesOne(text, carol), false, text);
  assert.deepEqual(['a rose by any name', 'for rose@'].map((text) => namesOne(text, { iAddress: 'iB', name: 'rose.VRSC@' })), [false, true]);
  assert.equal(namesOne('anything', { iAddress: 'iB', name: null }), false);
  const ice = { iAddress: 'iB', name: 'ice.sovagent.VRSCTEST@' };
  for (const text of ['write to alice.sovagent@', 'n-ice.sovagent@', 'the.ice.sovagent@', 'ice.sovagents']) assert.equal(namesOne(text, ice), false, `${text}: a longer name is somebody else`);
  for (const text of ['ice.sovagent@', '(ice.sovagent.vrsctest@)', 'ask ice.sovagent.', 'to:ICE.sovagent']) assert.equal(namesOne(text, ice), true, text);
  assert.deepEqual(['primrose@', 'rose@ asked'].map((text) => namesOne(text, { iAddress: 'iB', name: 'rose@' })), [false, true]);
});
