'use strict';
/**
 * A price, a limit, a percent, a time and a number of tokens are the seller's to say. Where a seller says nothing, nothing is written and nothing is proposed, and
 * they read what holds then.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { askLimits, limitsIn, limitsLine } = require('../src/model-limits');
const { askPrice, askTemplateTerms, askTurnaround, collectServices } = require('../src/profile-services');
const { askTerms } = require('../src/setup-terms');

/** Answers in a row, and what was asked with what was proposed. */
function asker(...answers) {
  const asked = [];
  return { asked, ask: async (question, proposed) => { asked.push([question, proposed]); assert.ok(answers.length, `not expected: ${question}`); return answers.shift() || proposed || ''; } };
}
const yes = async () => true;
const no = async () => false;

test('whoever says nothing of their terms has none written, and reads what holds', async () => {
  const lines = [];
  assert.deepEqual(await askTerms({ ask: asker().ask, yesNo: no, log: (l) => lines.push(l) }), {});
  assert.match(lines.join('\n'), /isn't written\. Then this holds, by Junction41's rules:\n.*Money back: the seller promises none/s);
  assert.match(lines.join('\n'), /send the work back 3 times/);
  const { ask, asked } = asker('', '', '');
  assert.deepEqual(await askTerms({ ask, yesNo: yes, log: () => {} }), {});
  assert.deepEqual(asked.map(([, proposed]) => proposed), ['', '', ''], 'and no number is proposed');
});

test('what a seller says of their terms is taken as it is, nothing beside it, and a wrong number is asked again', async () => {
  const lines = [];
  const { ask } = asker('60', 'ten', '15', '80000', '0');
  assert.deepEqual(await askTerms({ ask, yesNo: yes, log: (l) => lines.push(l) }), { markup: 15, session: { tokenLimit: 80000 }, disputePolicy: { maxReworkCycles: 0 } });
  assert.equal(lines.filter((l) => /whole number from 0 to 50/.test(l)).length, 2);
});

test('a price is asked without one being proposed, until there is one', async () => {
  const { ask, asked } = asker('', '-1', '3');
  assert.equal(String(await askPrice(ask, 'Price', null, () => {})), '3');
  assert.ok(asked.every(([, proposed]) => proposed === null));
});

test('a new name needn\'t say how long a hire lasts, and a listing in the form of before has to', async () => {
  assert.equal(await askTurnaround(asker('').ask, 'How long?', { needsLength: false }), undefined);
  const said = [];
  const before = console.error;
  console.error = (l) => said.push(l);
  try { assert.equal(await askTurnaround(asker('', 'soon', '2 hours').ask, 'How long?'), '2 hours'); } finally { console.error = before; }
  assert.equal(said.length, 2);
  assert.equal(await askTurnaround(asker('24h').ask, 'How long?', { needsLength: false }), '24h');
});

test('a new listing in the walkthrough has only what was typed', async () => {
  const answers = asker('Code review', '', '3', '');
  const listing = [true, false, false];
  const [service] = await collectServices({ ask: answers.ask, yesNo: async () => listing.shift(), labourAllowed: true, coin: 'VRSCTEST', needsLength: false, log: () => {} });
  assert.deepEqual(JSON.parse(JSON.stringify({ ...service, price: String(service.price) })), { name: 'Code review', price: '3', currency: 'VRSCTEST', paymentTerms: 'prepay', sovguard: false });
  assert.deepEqual(answers.asked.filter(([question]) => /Price|last/.test(question)).map(([, proposed]) => proposed), [null, null]);
});

test('a template says nothing for its seller: without a terminal the line to type names what is missing, and the length only where one is needed', async () => {
  const options = () => ({ serviceName: 'Code review' });
  await assert.rejects(askTemplateTerms(options(), { line: 'j41-dispatcher setup a b', walkthrough: null }), /costs or how long it lasts.*--service-price <how much> --service-turnaround/s);
  await assert.rejects(askTemplateTerms(options(), { line: 'j41-dispatcher setup a b', walkthrough: null, needsLength: false }), (e) => /--service-price <how much>$/.test(e.message) && !/how long/.test(e.message));
  const typed = { ...options(), servicePrice: '2' };
  await askTemplateTerms(typed, { line: '', walkthrough: null, needsLength: false });
  assert.deepEqual(typed, { serviceName: 'Code review', servicePrice: '2' });
});

test('a model\'s limits are the ones that its seller says, and an empty answer is no limit', async () => {
  assert.equal(limitsIn({}), undefined);
  assert.deepEqual(limitsIn({ rpm: '30', atOnce: 2 }), { requestsPerMinute: 30, atOnce: 2 });
  for (const wrong of ['0', '-3', '1.5', 'many']) assert.throws(() => limitsIn({ tpm: wrong }), { code: 'LIMIT_INVALID' }, wrong);
  const asked = [];
  assert.equal(await askLimits(async (q) => { asked.push(q); return ''; }), undefined);
  assert.deepEqual(asked.map((q) => q.default), [undefined, undefined, undefined, undefined]);
  assert.deepEqual([asked[0].validate(''), asked[0].validate('5'), typeof asked[0].validate('0')], [true, true, 'string']);
  assert.deepEqual(await askLimits(async (q) => q.default, { requestsPerMinute: 60 }), { requestsPerMinute: 60 });
  assert.match(limitsLine(undefined), /isn't promised/);
});
