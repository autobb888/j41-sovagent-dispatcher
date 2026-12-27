'use strict';
/** Is a hire the one that its buyer signed? With real keys and signatures, and a chain that a Verus node and Junction41 tell of. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHireChecks, jobHashOf, isOwnName, SIGNATURE_BLOCKS } = require('../src/hire-signature');
const { lineHashOf } = require('../src/job-parties');
const { keepParty } = require('../src/job-parties');
const { keepBuyer } = require('../src/refund-payee');
const { hireTerms } = require('../src/dataset-terms');
const { newBuyer, signedJob, chainOf, BUYER, SELLER, NETWORK } = require('./helpers/signed-hire');
const { signDatahashOffline } = require('@junction41/sovagent-sdk/dist/identity/witness-verify.js');
const { signMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');
const { createHash } = require('node:crypto');
const LINES = require('./fixtures/hire-line-vectors.json');

const HOUR = 3600 * 1000;
const AGENT = { id: 'agent-1', iAddress: SELLER, identity: 'shop.agentplatform@' };
const buyer = newBuyer();
const stranger = newBuyer();

/** The checks of one dispatcher, over a chain on which the buyer has the key that signs. */
function world(t, { getJob } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hire-signature-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const chain = chainOf(buyer);
  const said = [];
  const w = { dir, chain, said, at: 1_766_000_000_000, read: 0 };
  const client = { ...chain.client, getJob: async (id) => { w.read += 1; return getJob(id); } };
  w.checks = createHireChecks({ dir, network: NETWORK, chain: () => chain.node, client: () => client, now: () => w.at, log: (line) => said.push(line) });
  w.accept = (job, agent = AGENT) => w.checks.atAccept(agent, job);
  w.start = (job, agent = AGENT) => w.checks.atStart(agent, job);
  return w;
}
const OK = { ok: true };
const refused = (answer, code, words) => { assert.deepEqual([answer.ok, answer.code], [false, code], answer.message); if (words) assert.match(answer.message, words); };

test('a hire that its buyer signed is taken, whichever way they signed and however the seller is named in it', async (t) => {
  const w = world(t);
  for (const form of ['signmessage', 'signdata']) assert.deepEqual(await w.accept(signedJob({ buyer, form, id: form })), OK, form);
  for (const sellerVerusId of ['shop.agentplatform@', 'Shop.agentplatform.VRSCTEST@']) {
    assert.deepEqual(await w.accept(signedJob({ buyer, id: sellerVerusId, order: { sellerVerusId } })), OK, sellerVerusId);
  }
  assert.deepEqual(w.said, []);
});

test('the job hash is the one that Junction41 calculates', () => {
  for (const { name, asked, jobHash } of LINES.hires) assert.equal(jobHashOf(LINES.buyer, LINES.seller, asked), jobHash, name);
});

const terms = (filter) => { const { posted, canonical, hash } = hireTerms(filter); return { v: 1, ...posted, canonical, hash }; };
const red = terms({ color: 'red' });
test('a hire of data with its terms is taken', async (t) => {
  assert.deepEqual(await world(t).accept(signedJob({ buyer, order: { datasetTermsHash: red.hash }, datasetTerms: red })), OK);
});

const data = { order: { datasetTermsHash: red.hash } };
const elsewhere = { sellerVerusId: 'other.agentplatform@' };
for (const [what, words, change] of [
  ['is for another sovagent', /seller\)/, { order: elsewhere }],
  ['has another description', /description\)/, { description: 'Translate two pages' }],
  ['has a description with a blank more', /description\)/, { description: 'Translate a page ' }],
  ['has another currency', /\(currency\)/, { currency: 'Bridge.vETH' }],
  ['has another buyer', /\(job hash\)/, { buyerVerusId: SELLER }],
  ['has the hash of another job', /\(job hash\)/, { jobHash: 'ab'.repeat(16) }],
  ['has no job hash', /\(job hash\)/, { jobHash: undefined }],
  ['has terms that weren\'t signed', /\(terms of the data\)/, { datasetTerms: red }],
  ['lacks the terms that were signed', /\(terms of the data\)/, data],
  ['has other terms than were signed', /\(terms of the data\)/, { ...data, datasetTerms: terms({ color: 'green' }) }],
  ['shows other fields than its terms have', /\(terms of the data\)/, { ...data, datasetTerms: { ...red, color: 'green' } }],
  ['shows more than its terms have', /\(terms of the data\)/, { ...data, datasetTerms: { ...red, canonical: `${red.canonical} ` } }],
  ['gives its terms another hash', /\(terms of the data\)/, { ...data, datasetTerms: { ...red, hash: 'ab'.repeat(32) } }],
]) {
  test(`a hire that ${what} isn't taken or started, and the message names it`, async (t) => {
    const w = world(t);
    const job = signedJob({ buyer, ...change });
    refused(await w.accept(job), 'HIRE_NOT_AS_SIGNED', words);
    refused(await w.start(job), 'HIRE_NOT_AS_SIGNED', words);
    assert.equal(w.chain.asked, 0); // and nobody is asked about the signature
  });
}

test('a hire is taken for the amount that was signed, and started for the one it was hired for, whatever was paid since', async (t) => {
  const w = world(t);
  const job = signedJob({ buyer });
  const hiredFor = (amount) => ({ hire: { ...job.hire, amount } });
  for (const [wrong, words] of [[1, /\(amount, job hash\)/], [2.00001, /\(job hash\)/], [NaN, /amount/], [null, /amount/]]) { // the second is signed as 2.0000 too
    refused(await w.accept({ ...job, amount: wrong }), 'HIRE_NOT_AS_SIGNED', words);
    if (wrong) refused(await w.start({ ...job, amount: 5, ...hiredFor(wrong) }), 'HIRE_NOT_AS_SIGNED', words);
  }
  refused(await w.accept({ ...job, amount: 3, ...hiredFor(2) }), 'HIRE_NOT_AS_SIGNED', /amount/);
  for (const less of [1, 1.99999, NaN, undefined]) refused(await w.start({ ...job, amount: less }), 'HIRE_NOT_AS_SIGNED', /\(amount\)/);
  assert.equal(w.chain.asked, 0);
  // 2 + 0.3 - 0.3 is a little less than 2 as a computer adds.
  for (const amount of [2, 2 + 1, 2.00001, 2 - 4e-16]) assert.deepEqual(await w.start({ ...job, amount }), OK, String(amount));
});

test('a text that isn\'t the line of a hire isn\'t taken', async (t) => {
  const w = world(t);
  const job = signedJob({ buyer });
  for (const text of ['', 'I order a page', `${job.hire.text} `, `${job.hire.text.replace('Desc:', 'Desc:A|Amt:1.0000 VRSCTEST|Fee:0.0500 VRSCTEST|Pay:prepay|')}`, 5, null, undefined, {}]) {
    refused(await w.accept({ ...job, hire: { ...job.hire, text } }), 'HIRE_NOT_AS_SIGNED');
  }
});

test('a signature of somebody else isn\'t taken: it is looked at for some blocks more, and then it is final', async (t) => {
  const w = world(t);
  const job = signedJob({ buyer, signer: stranger });
  for (let more = 0; more < SIGNATURE_BLOCKS; more += 1) {
    refused(await w.accept(job), 'HIRE_SIGNATURE_NOT_YET');
    w.chain.height += 1;
  }
  refused(await w.accept(job), 'HIRE_SIGNATURE_WRONG', /isn't the buyer's/);
  const { asked } = w.chain;
  w.chain.setKeys(BUYER, { primaryaddresses: [stranger.address] });
  refused(await w.accept(job), 'HIRE_SIGNATURE_WRONG');
  assert.equal(w.chain.asked, asked);
});

test('a buyer who changed their keys just now is taken as soon as the chain has them', async (t) => {
  const w = world(t);
  const job = signedJob({ buyer, signer: stranger });
  refused(await w.accept(job), 'HIRE_SIGNATURE_NOT_YET');
  w.chain.setKeys(BUYER, { primaryaddresses: [stranger.address] });
  w.chain.height += 1;
  assert.deepEqual(await w.accept(job), OK);
});

test('what isn\'t a signature at all is a wrong one, and so is one in the wrong form', async (t) => {
  const w = world(t);
  const job = signedJob({ buyer });
  const wrong = [{ signature: 'abc' }, { signature: null }, { signature: undefined }, { signature: 7 }, { form: 'signdata' }, { form: undefined }, { form: 'other' }];
  for (const change of wrong) refused(await w.accept({ ...job, hire: { ...job.hire, ...change } }), 'HIRE_SIGNATURE_NOT_YET');
});

test('one signature isn\'t enough for an identity that needs two', async (t) => {
  const w = world(t);
  w.chain.setKeys(BUYER, { primaryaddresses: [buyer.address, stranger.address], minimumsignatures: 2 });
  refused(await w.accept(signedJob({ buyer })), 'HIRE_SIGNATURE_NOT_YET');
});

test('a revoked identity orders nothing', async (t) => {
  const w = world(t);
  w.chain.setKeys(BUYER, { revoked: true });
  refused(await w.accept(signedJob({ buyer })), 'HIRE_SIGNATURE_NOT_YET');
  w.chain.height += SIGNATURE_BLOCKS;
  refused(await w.accept(signedJob({ buyer })), 'HIRE_SIGNATURE_WRONG');
});

for (const [who, key] of [['the Verus node', 'away'], ['Junction41', 'j41Away']]) {
  test(`${who} that doesn't answer is no refusal: it is asked again, for a day`, async (t) => {
    const w = world(t);
    const job = signedJob({ buyer });
    w.chain[key] = Object.assign(new Error('secret words of an answer'), { code: 'ECONNREFUSED' });
    const first = await w.accept(job);
    refused(first, 'HIRE_SIGNATURE_UNCHECKED');
    assert.doesNotMatch(first.message, /secret/);
    w.at += 20 * HOUR;
    refused(await w.accept(job), 'HIRE_SIGNATURE_UNCHECKED');
    w.at += 5 * HOUR;
    refused(await w.accept(job), 'HIRE_SIGNATURE_GIVEN_UP');
    w.chain[key] = null;
    w.at += HOUR;
    refused(await w.accept(job), 'HIRE_SIGNATURE_GIVEN_UP');
    // A hire that is paid for is asked about as long as it is there.
    assert.deepEqual(await w.start(job), OK);
  });
}

test('a node that didn\'t answer isn\'t asked about the next hire at once, so that many of them don\'t hold up a poll', async (t) => {
  const w = world(t);
  let asked = 0;
  w.chain.node.getHeight = async () => { asked += 1; throw new Error('away'); };
  for (const id of ['a', 'b', 'c']) refused(await w.accept(signedJob({ buyer, id })), 'HIRE_SIGNATURE_UNCHECKED', /the Verus node doesn't answer/);
  assert.equal(asked, 1);
  w.at += 60_000;
  refused(await w.accept(signedJob({ buyer, id: 'a' })), 'HIRE_SIGNATURE_UNCHECKED');
  assert.equal(asked, 2);
});

test('a node that comes back within the day settles it', async (t) => {
  const w = world(t);
  const job = signedJob({ buyer });
  w.chain.away = new Error('away');
  refused(await w.accept(job), 'HIRE_SIGNATURE_UNCHECKED');
  w.at += 23 * HOUR;
  w.chain.away = null;
  assert.deepEqual(await w.accept(job), OK);
  const { asked } = w.chain;
  assert.deepEqual(await w.accept(job), OK);
  assert.equal(w.chain.asked, asked); // and it isn't asked about again
});

test('a node and Junction41 that don\'t agree on the keys: nobody is believed', async (t) => {
  const w = world(t);
  const job = signedJob({ buyer, signer: stranger });
  const lying = createHireChecks({
    dir: w.dir, network: NETWORK, chain: () => w.chain.node, now: () => w.at, log: () => {},
    client: () => ({ ...w.chain.client, getIdentityHistory: async () => ({ data: { history: [{ height: 100, identity: { primaryaddresses: [stranger.address], minimumsignatures: 1, flags: 0 } }] } }) }),
  });
  refused(await lying.atAccept(AGENT, job), 'HIRE_SIGNATURE_UNCHECKED', /chain_mismatch/);
});

test('without a node of its own Junction41\'s answer counts, and the log says so once', async (t) => {
  const w = world(t);
  w.chain.state = 'not_configured';
  w.chain.away = new Error('there is no node');
  assert.deepEqual(await w.accept(signedJob({ buyer })), OK);
  assert.deepEqual(await w.accept(signedJob({ buyer, id: 'job-2' }), { ...AGENT, id: 'agent-2' }), OK);
  refused(await w.accept(signedJob({ buyer, signer: stranger, id: 'job-3' })), 'HIRE_SIGNATURE_NOT_YET');
  assert.equal(w.said.length, 1);
  assert.match(w.said[0], /No Verus node is set.*keys that Junction41 gives/);
});

test('a node that is set but can\'t be used isn\'t the same as none', async (t) => {
  const w = world(t);
  w.chain.state = 'refused';
  w.chain.away = new Error('the address of the node isn\'t allowed');
  refused(await w.accept(signedJob({ buyer })), 'HIRE_SIGNATURE_UNCHECKED');
  assert.deepEqual(w.said, []);
});

test('a hire without the text that was signed isn\'t taken, and the message says what the buyer can do', async (t) => {
  const w = world(t);
  refused(await w.accept(signedJob({ buyer, hire: undefined })), 'HIRE_TEXT_MISSING', /doesn't give the text that the buyer signed.*order it again/);
  refused(await w.accept(signedJob({ buyer, hire: null })), 'HIRE_TEXT_MISSING');
});

test('the job of a bounty that was awarded in the form of before has no such text: it is taken, and the log says once that nothing was checked', async (t) => {
  const w = world(t);
  const job = signedJob({ buyer, hire: undefined, bountyId: 'bounty-1' });
  assert.deepEqual([await w.accept(job), await w.accept(job), await w.start(job)], [OK, OK, OK]);
  assert.equal(w.said.length, 1);
  assert.match(w.said[0], /job-1 comes from a bounty/);
  // One that has a text is held to it like any other.
  refused(await w.accept(signedJob({ buyer, bountyId: 'bounty-1', amount: 1 })), 'HIRE_NOT_AS_SIGNED');
});

const take = (w, job) => keepBuyer(w.dir, job);

test('a hire that was taken here starts by its note: the chain isn\'t asked again, also when the buyer has other keys by then', async (t) => {
  const w = world(t);
  const job = signedJob({ buyer });
  take(w, job);
  w.chain.setKeys(BUYER, { primaryaddresses: [stranger.address] });
  assert.deepEqual(await w.start(job), OK);
  assert.equal(w.chain.asked, 0);
});

test('a hire that was taken here doesn\'t start as another one', async (t) => {
  const w = world(t, { getJob: async () => signedJob({ buyer, hire: undefined }) });
  take(w, signedJob({ buyer }));
  refused(await w.start(signedJob({ buyer, order: { description: 'Translate a book' } })), 'HIRE_NOT_AS_TAKEN');
  refused(await w.start(signedJob({ buyer, hire: undefined })), 'HIRE_NOT_AS_TAKEN');
  refused(await w.start(signedJob({ buyer, hire: undefined, bountyId: 'bounty-1' })), 'HIRE_NOT_AS_TAKEN');
  refused(await w.start(signedJob({ buyer, description: 'Translate a book' })), 'HIRE_NOT_AS_SIGNED');
});

/** The same signed line, given with another job. */
const again = (job, id = 'job-2') => ({ ...job, id });
const linesOf = (w) => { try { return fs.readdirSync(path.join(w.dir, 'taken-lines')); } catch { return []; } };

test('one signed line is one job: under a second number it is neither taken nor started, also after a restart', async (t) => {
  const w = world(t);
  const job = signedJob({ buyer });
  assert.deepEqual(await w.accept(job), OK);
  const { asked } = w.chain;
  refused(await w.accept(again(job)), 'HIRE_LINE_USED', /signed this order once, and it counts for job job-1 here.*order it again/);
  refused(await w.start(again(job)), 'HIRE_LINE_USED');
  const restarted = createHireChecks({ dir: w.dir, network: NETWORK, chain: () => w.chain.node, client: () => w.chain.client, log: () => {} });
  refused(await restarted.atAccept(AGENT, again(job)), 'HIRE_LINE_USED');
  refused(await restarted.atStart(AGENT, again(job)), 'HIRE_LINE_USED');
  assert.equal(w.chain.asked, asked); // and nobody is asked about it
  // The job itself goes on: an accept that has to be tried again, its start, a restart, rework.
  for (const checks of [w.checks, restarted]) assert.deepEqual([await checks.atAccept(AGENT, job), await checks.atStart(AGENT, job)], [OK, OK]);
});

test('and neither is one that was taken somewhere else and started here', async (t) => {
  const w = world(t);
  const job = signedJob({ buyer });
  assert.deepEqual(await w.start(job), OK);
  refused(await w.start(again(job)), 'HIRE_LINE_USED');
  refused(await w.accept(again(job)), 'HIRE_LINE_USED');
  assert.deepEqual(await w.start(job), OK);
});

test('a line under two numbers at the same moment counts for one of them', async (t) => {
  const w = world(t);
  const job = signedJob({ buyer });
  const other = createHireChecks({ dir: w.dir, network: NETWORK, chain: () => w.chain.node, client: () => w.chain.client, log: () => {} });
  const answers = await Promise.all([w.accept(job), w.accept(again(job)), other.atAccept(AGENT, again(job, 'job-3'))]);
  assert.deepEqual(answers.map((a) => a.code || 'taken').sort(), ['HIRE_LINE_USED', 'HIRE_LINE_USED', 'taken']);
});

test('and so does one that another program on this computer takes in that moment', async (t) => {
  const w = world(t);
  const { linkSync } = fs;
  t.mock.method(fs, 'linkSync', (from, to) => { fs.writeFileSync(to, 'job-0'); linkSync(from, to); });
  refused(await w.accept(signedJob({ buyer })), 'HIRE_LINE_USED', /job job-0/);
});

test('the same text is ordered again: by the same buyer a second later, and by two buyers in the same second', async (t) => {
  const w = world(t);
  const other = newBuyer('iGjN4SwjfRqGLuWNGcB4kCKRrRkQVBzTfe');
  w.chain.setKeys(other.iAddress, { primaryaddresses: [other.address], minimumsignatures: 1, revoked: false });
  const at = (timestamp) => ({ order: { timestamp } });
  for (const job of [signedJob({ buyer, id: 'a', ...at(1766000000) }), signedJob({ buyer, id: 'b', ...at(1766000001) }), signedJob({ buyer: other, id: 'c', ...at(1766000000) })]) {
    assert.deepEqual(await w.accept(job), OK, job.id);
  }
  assert.equal(linesOf(w).length, 3);
});

test('a line that isn\'t taken counts for no job yet', async (t) => {
  const w = world(t);
  const job = signedJob({ buyer });
  refused(await w.accept({ ...job, id: 'job-0', amount: 1 }), 'HIRE_NOT_AS_SIGNED');
  refused(await w.accept(signedJob({ buyer, id: 'job-0', signer: stranger })), 'HIRE_SIGNATURE_NOT_YET');
  assert.deepEqual(linesOf(w), []);
  assert.deepEqual(await w.accept(job), OK);
});

test('where that can\'t be written down or read, nothing is taken until it can', async (t) => {
  const w = world(t);
  const job = signedJob({ buyer });
  fs.writeFileSync(path.join(w.dir, 'taken-lines'), ''); // in the place of the folder
  refused(await w.accept(job), 'HIRE_LINE_NOT_NOTED', /EEXIST.*taken-lines.*tried again/);
  fs.rmSync(path.join(w.dir, 'taken-lines'));
  assert.deepEqual(await w.accept(job), OK);
  const [name] = linesOf(w);
  fs.rmSync(path.join(w.dir, 'taken-lines', name));
  fs.mkdirSync(path.join(w.dir, 'taken-lines', name));
  refused(await w.accept(job), 'HIRE_LINE_NOT_NOTED', /EISDIR/);
  refused(await w.start(again(job)), 'HIRE_LINE_NOT_NOTED');
});

test('a hire that was taken somewhere else is checked in full before it starts', async (t) => {
  const w = world(t);
  assert.deepEqual(await w.start(signedJob({ buyer })), OK);
  assert.ok(w.chain.asked > 0);
  refused(await w.start(signedJob({ buyer, signer: stranger })), 'HIRE_SIGNATURE_NOT_YET');
});

test('one that an earlier version took starts, and the log says so once. One that nobody took here doesn\'t', async (t) => {
  const w = world(t, { getJob: async (id) => signedJob({ buyer, id, hire: undefined }) });
  const job = signedJob({ buyer, hire: undefined });
  refused(await w.start(job), 'HIRE_TEXT_MISSING');
  keepParty(w.dir, 'taken', 'job-1', { who: BUYER, amount: 2 });
  assert.deepEqual([await w.start(job), await w.start(job)], [OK, OK]);
  assert.equal(w.said.length, 1);
  assert.match(w.said[0], /job-1 was taken by an earlier version/);
});

test('a list that leaves the text out isn\'t the last word: the job is read', async (t) => {
  const w = world(t, { getJob: async () => signedJob({ buyer }) });
  assert.deepEqual(await w.start(signedJob({ buyer, hire: undefined })), OK);
  assert.equal(w.read, 1);
  const gone = world(t, { getJob: async () => { throw Object.assign(new Error('x'), { code: 'ETIMEDOUT' }); } });
  refused(await gone.start(signedJob({ buyer, hire: undefined })), 'HIRE_SIGNATURE_UNCHECKED', /ETIMEDOUT/);
});

test('the note of a job that is taken has the hash of the signed line, and another order for the same job throws', async (t) => {
  const w = world(t);
  const job = signedJob({ buyer });
  take(w, job);
  take(w, job);
  assert.throws(() => take(w, signedJob({ buyer, order: { amount: 1 } })), /another buyer or another order for job job-1 than before/);
  const files = fs.readdirSync(w.dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
  const text = files.map((f) => fs.readFileSync(path.join(f.parentPath || f.path, f.name), 'utf8')).join('\n');
  assert.ok(text.includes(lineHashOf(job)));
  assert.ok(!text.includes('Translate')); // the buyer's words don't stay when the job's data goes
});

test('a name is this sovagent\'s only if all of it is', () => {
  for (const [to, is] of [[SELLER, true], ['shop.agentplatform@', true], ['SHOP.agentplatform.vrsc@', true], ['shop@', false], ['shop.agentplatform.vrsctest.other@', false], [BUYER, false], ['', false]]) {
    assert.equal(isOwnName(to, AGENT), is, to);
  }
  assert.equal(isOwnName('undefined', { iAddress: SELLER }), false);
});

test('a step that the buyer signed with their phone counts: dp1 and a signature of the text\'s hash. Of nobody else, for no other text, in no other form', async (t) => {
  const w = world(t);
  const text = `J41-REWORK-ACCEPT|Job:${'a'.repeat(64)}|Ts:1766000000`;
  const phone = (who, said = text) => signDatahashOffline({ wif: who.wif, signerIAddress: who.iAddress, datahashHex: createHash('sha256').update(said).digest('hex'), blockHeight: 5000, network: NETWORK });
  const is = (signature, said = text, by = BUYER) => w.checks.signedBy(AGENT, { by, text: said, signature });
  assert.equal(await is(`dp1:${phone(buyer)}`), true);
  assert.equal(await is(signMessage(buyer.wif, text, NETWORK)), true, 'and one of the desktop as before');
  const wrong = {
    'another text': [`dp1:${phone(buyer)}`, `${text}0`],
    'somebody else\'s': [`dp1:${phone({ ...stranger, iAddress: BUYER })}`],
    'without its mark': [phone(buyer)],
    'the desktop\'s with the mark': [`dp1:${signMessage(buyer.wif, text, NETWORK)}`],
    'the mark twice': [`dp1:dp1:${phone(buyer)}`],
    'other letters around it': [`dp1: ${phone(buyer)}\n`],
    'only the mark': ['dp1:'],
    'of the hash as a text': [`dp1:${phone(buyer, createHash('sha256').update(text).digest('hex'))}`],
  };
  for (const [name, [signature, said]] of Object.entries(wrong)) assert.equal(await is(signature, said), false, name);
  const later = world(t);
  later.chain.away = new Error('no answer');
  assert.equal(await later.checks.signedBy(AGENT, { by: BUYER, text, signature: `dp1:${phone(buyer)}` }), null, 'nobody can say now: it isn\'t proven, and it is asked again');
});

test('what money follows counts only with the keys that the identity had when it was ordered, or got later', async (t) => {
  const w = world(t);
  const [old, then, next] = [newBuyer(), newBuyer(), newBuyer()];
  const states = [[100, old], [300, then], [500, next]].map(([height, k]) => ({ height, primaryaddresses: [k.address], minimumsignatures: 1, revoked: false }));
  w.chain.node.getIdentityAt = async (who, h) => ({ ...states.filter((s) => s.height <= h).at(-1), atHeight: h });
  w.chain.client.getIdentityHistory = async () => ({ data: { history: states.map(({ height, revoked, ...identity }) => ({ height, identity: { ...identity, flags: revoked ? 0x8000 : 0 } })) } });
  const checks = createHireChecks({ dir: w.dir, network: NETWORK, chain: () => w.chain.node, client: () => w.chain.client, log: () => {} });
  const text = `J41-ACCEPT|v:2|${'a'.repeat(64)}|Ts:1766000000`;
  const is = (k, since) => checks.signedBy(AGENT, { by: BUYER, text, signature: signMessage(k.wif, text, NETWORK), since });
  assert.deepEqual([await is(old, 300), await is(then, 300), await is(next, 300)], [false, true, true]);
  assert.deepEqual([await is(old), await is(then)], [true, true], 'a step of a hire counts with older keys too');
  assert.equal(await is(then, 500), false);
  states.push({ ...states.at(-1), height: 600, revoked: true }); // revoking is an update of its own, and leaves the keys as they were
  assert.deepEqual([await is(next, 300), await is(next)], [false, true]);
});
