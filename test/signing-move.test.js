'use strict';
/** `signing full` (src/signer/move.js): the keys go to the Verus node, and until the last step our own code signs. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { verifyVerusMessage } = require('@junction41/sovagent-sdk/dist/identity/verus-message.js');
const { signFull, whoCant } = require('../src/signer/move');
const { writeMark } = require('../src/signer/marks');
const { COIN, moving } = require('./helpers/moving');
const { testKey } = require('./helpers/real-identity');

const BUYER = 'iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D';
const FULL = { state: 'full', isGiven: true };
/** `writer` has money from between its registration and its last change, `helper` from before it had a name, and `new` has neither name nor money. */
const THREE = {
  helper: { bornAt: 900, coins: [['R', 2, 500]] },
  new: {},
  writer: { bornAt: 1000, changedAt: 3000, coins: [['i', 5, 2000]] },
};
const signs = async (s, id) => { const text = `${id} says so`; return verifyVerusMessage(text, s.keys[id].address, await s.door.load(id).key.signMessage(text)); };
const pay = (s, id, from, satoshis) => {
  const { key } = s.door.load(id);
  key.permit({ by: 'typed', purpose: 'own', outputs: [{ address: BUYER, amount: satoshis / COIN }] });
  const utxos = s.coins.filter((c) => c.address === from).map(({ height, ...c }) => c);
  return key.buildPayment({ toAddress: BUYER, amount: satoshis / COIN, utxos, fee: 10_000, expiryHeight: 5060, changeAddress: from });
};

test('the keys go in, the node looks back once and as far as the oldest coin, and then it signs what our own code signed: texts and old money', async (t) => {
  const s = await moving(t, THREE);
  assert.ok(await signs(s, 'writer'));
  const during = [];
  s.wallet.answers.importprivkey = async () => { during.push([s.mode, ...s.marks(), await signs(s, 'writer')].join(' ')); };
  assert.equal(await signFull(s.d), 0, s.text());
  assert.deepEqual(during, ['light moving light light true', 'light moving moving light true', 'light moving moving moving true']);
  assert.deepEqual([s.imported(), s.lookedFrom(), s.marks(), s.mode], [['helper', 'new', 'writer'], [500], ['full', 'full', 'full'], 'full']);
  assert.deepEqual(s.events, ['unlock', 'node', 'save full', 'drop']);
  assert.match(s.text(), /Your Verus node will sign for 3 sovagents: helper, new, writer\./);
  assert.match(s.text(), /✓ The node is ready\n✓ 3 keys are in the node\n.*\n✓ The node has looked at the chain from block 500 on\n✓ The node signs for all 3\n\n✅ Your Verus node signs now\. Start again: j41-dispatcher start$/);
  s.wallet.asked.length = 0;
  for (const id of Object.keys(THREE)) assert.ok(await signs(s, id), id);
  assert.equal(s.wallet.methods().filter((m) => m === 'signmessage').length, 3);
  assert.ok((await pay(s, 'writer', s.idOf('writer'), 1 * COIN)).rawhex, 'money from before its last change');
  assert.ok((await pay(s, 'helper', s.keys.helper.address, 1 * COIN)).rawhex, 'money from before it had a name');
});

test('hires that are open: they go on only while something can sign, and it says which way that is', async (t) => {
  const goesOn = /Hires that are open go on\. Your dispatcher has to stop for a moment at the end\./;
  const s = await moving(t, THREE);
  s.yes = false;
  assert.equal(await signFull(s.d), 1);
  assert.match(s.text(), goesOn);
  s.said.length = 0;
  s.hasLight = false; // after an update
  assert.equal(await signFull(s.d), 1);
  assert.doesNotMatch(s.text(), /go on\. Your|for a moment/);
  assert.match(s.text(), /Until it's done your dispatcher can't start.*\n.*Hires that are open wait that long, and their time runs on.*\n.*Do you have some\? Then say no here, and call these: j41-dispatcher signing light, then j41-dispatcher start\n.*And signing full while that runs\./);
  const none = await moving(t, { new: {} });
  [none.hasLight, none.mode, none.yes] = [false, 'full', false];
  await signFull(none.d);
  assert.doesNotMatch(none.text(), /can't start|for a moment/, 'the node signs here already, so nothing stops');
});

test('looking back only from the last change of a VerusID would miss its older money', async (t) => {
  const s = await moving(t, { writer: { ...THREE.writer, coins: [['i', 5, 2000]] } });
  s.wallet.answers.rescanfromheight = () => { s.wallet.from = 3000; return {}; };
  assert.equal(await signFull(s.d), 0, s.text());
  await assert.rejects(pay(s, 'writer', s.idOf('writer'), 1 * COIN)); // so the test above would see it
});

test('no name and no money yet: it goes along without looking back. A name that is on its way counts as one', async (t) => {
  const s = await moving(t, { new: {} });
  assert.equal(await signFull(s.d), 0);
  assert.deepEqual([s.imported(), s.lookedFrom(), s.marks()], [['new'], [], ['full']]);
  assert.match(s.text(), /✓ 1 key is in the node\n✓ The node signs for new\n/);

  const late = await moving(t, { late: { bornAt: 1500 }, other: {} });
  const keysOf = (id) => path.join(late.agentsDir, id, 'keys.json');
  const { identity, iAddress, ...keys } = JSON.parse(fs.readFileSync(keysOf('late'), 'utf8'));
  late.ids[0].identity.name = 'sovalate';
  const { identity: name } = require('./helpers/public-key');
  const { addressOfName } = require('../src/verus-primitives');
  late.ids[0].iAddress = addressOfName('sovalate.agentplatform@', 'verustest'); // below which parent it stands, keys.json doesn't know
  assert.equal(typeof name, 'function');
  fs.writeFileSync(keysOf('late'), JSON.stringify({ ...keys, pendingName: 'sovalate' }));
  fs.writeFileSync(keysOf('other'), JSON.stringify({ ...JSON.parse(fs.readFileSync(keysOf('other'), 'utf8')), pendingName: 'nobody-has-it' }));
  assert.equal(await signFull(late.d), 0, late.text());
  assert.deepEqual(late.lookedFrom(), [1500]);
});

test('a registration that was cut off, and its whole name is noted: that is the VerusID that is looked for', async (t) => {
  const s = await moving(t, { late: { bornAt: 1500 } });
  const file = path.join(s.agentsDir, 'late', 'keys.json');
  const { identity: _identity, iAddress: _iAddress, ...keys } = JSON.parse(fs.readFileSync(file, 'utf8'));
  s.ids[0].identity.name = 'sovalate';
  s.ids[0].iAddress = require('../src/verus-primitives').addressOfName('sovalate.sovdata@', 'verustest');
  fs.writeFileSync(file, JSON.stringify({ ...keys, registeringAs: 'sovalate.sovdata@' }));
  assert.equal(await signFull(s.d), 0, s.text());
  assert.deepEqual(s.lookedFrom(), [1500]);
});

test('updated from a version that had our own code in it: the keys go to the node, and none of it is fetched', async (t) => {
  const s = await moving(t, THREE, { mode: null });
  s.hasLight = false;
  assert.equal(await signFull(s.d), 0, s.text());
  assert.deepEqual([s.events, s.mode, s.marks()], [['unlock', 'node', 'save full', 'drop'], 'full', ['full', 'full', 'full']]);
});

test('the node goes away while it is asked what is under way: nothing changes', async (t) => {
  const s = await moving(t, THREE);
  s.wallet.answers.getaddressmempool = () => { throw Object.assign(new Error('The connection to the node broke.'), { code: 'NODE_ANSWER' }); };
  await assert.rejects(signFull(s.d), { code: 'NODE_ANSWER' });
  assert.deepEqual([s.mode, s.marks()], ['light', ['moving', 'moving', 'moving']]);
});

test('the answer no: nothing has changed', async (t) => {
  const s = await moving(t, THREE);
  for (const no of [false, null]) {
    const before = s.files();
    s.yes = no;
    assert.equal(await signFull(s.d), 1);
    assert.deepEqual([s.files(), s.events, s.wallet.asked], [before, [], []]);
  }
  assert.equal(await signFull(s.d, { isYes: true }), 0);
  assert.equal(s.asked.length, 2, '--yes answers');
});

test('the dispatcher runs: the node has everything already, our own code signs on, and the second call asks and does none of that again', async (t) => {
  const s = await moving(t, THREE);
  s.runs = true;
  await assert.rejects(signFull(s.d), { code: 'SIGNING_RUNS', message: 'Your dispatcher runs and still signs the old way. Stop it, then call this once more: j41-dispatcher ctl shutdown' });
  assert.deepEqual([s.mode, s.marks(), s.lookedFrom(), s.hasLight], ['light', ['moving', 'moving', 'moving'], [500], true]);
  s.wallet.asked.length = 0;
  assert.ok(await signs(s, 'writer'));
  assert.deepEqual(s.wallet.asked, [], 'the node isn\'t asked');
  s.runs = false;
  assert.equal(await signFull(s.d), 0);
  assert.deepEqual([s.asked.length, s.imported(), s.lookedFrom(), s.marks(), s.mode], [1, [], [], ['full', 'full', 'full'], 'full']);
  // It was started while the chain was looked at for what is open.
  const late = await moving(t, THREE);
  late.wallet.answers.getaddressmempool = () => { late.runs = true; return []; };
  await assert.rejects(signFull(late.d), { code: 'SIGNING_RUNS' });
  assert.equal(late.mode, 'light');
});

const TXID = 'ab'.repeat(32);
const minutesAgo = (n) => Date.now() - n * 60_000;
const put = (s, file, content) => { const at = path.join(s.dir, file); fs.mkdirSync(path.dirname(at), { recursive: true }); fs.writeFileSync(at, typeof content === 'string' ? content : JSON.stringify(content)); };
const note = (more) => ({ v: 1, jobId: 'job-1', buyer: 'writer', state: 'sent', txid: TXID, rawhex: 'aa', expiryHeight: 5030, at: minutesAgo(500), ...more });
/** Each: what puts it there, and what the sentence says. */
const OPEN = {
  'a payment for a hire': [(s) => put(s, 'payments/job-1.json', note()), /A payment of writer is on its way \((?:ab){32}\)\. It has to be through first: j41-dispatcher wallet show writer/],
  'one for more time': [(s) => put(s, 'payments/extensions-job-1/ext-1.json', note()), /A payment of writer is on its way/],
  'one without a transaction, a moment ago': [(s) => put(s, 'payments/job-1.json', note({ txid: null, rawhex: undefined, expiryHeight: undefined, state: 'sending', at: minutesAgo(5) })), /A payment of writer is on its way \(of job job-1\)/],
  'a private one': [(s) => put(s, 'payments/job-1.json', note({ isShielded: true })), /A payment of writer is on its way/],
  'one of the wallet': [(s) => put(s, 'agents/writer/wallet-pending.json', { txid: TXID, at: minutesAgo(5) }), /A payment of writer is on its way \((?:ab){32}\)/],
  'a stamp of the wallet that can\'t be read': [(s) => put(s, 'agents/writer/wallet-pending.json', '{'), /A payment of writer is on its way \(wallet-pending\.json\)/],
  'a refund': [(s) => put(s, 'refund-locks/job-2.inflight.json', { jobId: 'job-2', at: minutesAgo(5), amount: 1 }), /A refund is being sent, or may have been \(job-2\)\. It has to be through first: j41-dispatcher refunds list/],
  'a refund that waits for a block': [(s) => { put(s, 'pending-refunds.json', { 'job-7': { status: 'approved', agentInfoId: 'writer', refundAmount: 1 } }); put(s, 'refund-locks/job-7.inflight.json', { jobId: 'job-7', at: minutesAgo(5), amount: 1, txid: TXID, rawhex: 'aa', sentAt: minutesAgo(4) }); }, /A refund of writer is being sent, or may have been \(job-7\)/],
  'a refund whose block was replaced': [(s) => put(s, 'refund-locks/job-8.kept.json', { jobId: 'job-8', agentInfoId: 'writer', at: minutesAgo(50), amount: 1, txid: TXID, rawhex: 'aa', sentAt: minutesAgo(40), goneAt: minutesAgo(1) }), /A refund of writer is being sent, or may have been \(job-8\)/],
  'a refund whose note can\'t be read': [(s) => put(s, 'refund-locks/job-2.inflight.json', '{'), /A refund is being sent, or may have been \(job-2\)/],
  'a refund for a hosted sovagent': [(s) => put(s, 'hosted-refunds.json', { 'dispute:job-3:1': { jobId: 'job-3', txid: TXID, rawhex: 'zz', at: new Date(minutesAgo(5)).toISOString() } }), /A refund is being sent, or may have been \(job-3\)/],
  'what a host passes on': [(s) => put(s, 'agents/writer/guest.json', { step: 'live', passedOn: [{ txid: TXID, rawhex: 'zz', at: new Date(minutesAgo(5)).toISOString() }] }), /A payment of writer is on its way \((?:ab){32}\)/],
  'a write on the chain': [(s) => { s.wallet.answers.getaddressmempool = ([{ addresses }]) => [{ address: addresses[0], txid: TXID, satoshis: -5, spending: true }, { address: addresses[0], txid: 'cd'.repeat(32), satoshis: 5, spending: false }]; }, /Something of helper isn't in a block yet \((?:ab){32}\)\. That takes a few minutes\.\n {3}Then call the same command again\.$/],
};

test('while something is open nothing changes, and the sentence names it with its command; without our own code also how it gets through', async (t) => {
  for (const [what, [begin, says]] of Object.entries(OPEN)) {
    const s = await moving(t, THREE);
    begin(s);
    await assert.rejects(signFull(s.d), (e) => { assert.equal(e.code, 'SIGNING_OPEN', what); assert.match(e.message, says, what); assert.doesNotMatch(e.message, /isn't here any more/, what); return true; });
    assert.deepEqual([s.mode, s.marks(), s.hasLight], ['light', ['moving', 'moving', 'moving'], true], what);
    s.hasLight = false;
    await assert.rejects(signFull(s.d), (e) => { assert.equal(/What our own code began it also brings to its end.*signing light, and j41-dispatcher start\./.test(e.message), what !== 'a write on the chain', what); return true; });
    assert.ok(!s.events.includes('fetch'), 'nobody fetches it by themselves');
  }
});

test('what is through, or can\'t get into a block any more, holds up nothing', async (t) => {
  const s = await moving(t, THREE);
  put(s, 'payments/job-1.json', note({ expiryHeight: 4990 })); // ten blocks ago
  put(s, 'payments/job-2.json', note({ jobId: 'job-2', toldAt: 1 }));
  put(s, 'payments/job-3.json', { v: 1, txid: null, state: 'building', at: minutesAgo(1) });
  put(s, 'payments/job-4.json', note({ jobId: 'job-4', txid: 'cd'.repeat(32) })); // the node has it in a block
  put(s, 'agents/writer/wallet-pending.json', { txid: 'cd'.repeat(32), at: minutesAgo(5) });
  put(s, 'refund-locks/job-9.kept.json', { jobId: 'job-9', agentInfoId: 'writer', at: minutesAgo(130), txid: TXID, rawhex: 'aa', sentAt: minutesAgo(121), goneAt: minutesAgo(90) }); // too long ago for any block
  put(s, 'refund-locks/job-6.kept.json', { jobId: 'job-6', agentInfoId: 'writer', at: minutesAgo(5), txid: TXID, rawhex: 'aa', sentAt: minutesAgo(4), countedAt: minutesAgo(1) }); // a block has it
  put(s, 'refund-locks/job-5.inflight.json', { jobId: 'job-5', at: minutesAgo(121) }); // nobody knows how it ended, and nothing of it can come any more
  s.wallet.answers.getrawtransaction = ([txid]) => (txid === 'cd'.repeat(32) ? { txid, confirmations: 1 } : undefined);
  assert.equal(await signFull(s.d), 0, s.text());
  put(s, 'payments/job-1.json', note({ expiryHeight: 4991 }));
  await assert.rejects(signFull(Object.assign(s, { mode: 'light' }).d), { code: 'SIGNING_OPEN' });
});

const WRONG = {
  'signs with another key': (s, address) => { s.wallet.answers.signmessage = async ([a, text]) => (a === address ? { signature: await s.door.load('new').key.signMessage(text) } : undefined); },
  'can\'t sign': (s, address) => { s.wallet.answers.signmessage = ([a]) => { if (a === address) throw Object.assign(new Error('Private key not available'), { rpcCode: -4 }); }; },
  'has another key for the address': (s, address) => { s.wallet.answers.validateaddress = ([a]) => (a === address && s.wallet.keys.has(a) ? { ismine: true, pubkey: '02'.repeat(33) } : undefined); },
  'doesn\'t list its VerusID': (s) => { s.wallet.answers.listidentities = () => [{ identity: { identityaddress: s.idOf('writer') }, canspendfor: true, cansignfor: true }]; },
  'can\'t pay for its VerusID': (s) => { s.wallet.answers.listidentities = () => ['writer', 'helper'].map((id) => ({ identity: { identityaddress: s.idOf(id) }, canspendfor: id === 'writer', cansignfor: true })); },
  'can\'t sign for its VerusID': (s) => { s.wallet.answers.listidentities = () => ['writer', 'helper'].map((id) => ({ identity: { identityaddress: s.idOf(id) }, canspendfor: true, cansignfor: id === 'writer' })); },
};

test('the node can\'t do it for one of three: that one is named, nothing changes for any, and the next call looks back for it again', async (t) => {
  for (const [what, break_] of Object.entries(WRONG)) {
    const s = await moving(t, THREE);
    break_(s, s.keys.helper.address);
    await assert.rejects(signFull(s.d), (e) => { assert.equal(e.code, 'NODE_PROOF', what); assert.match(e.message, /^Your Verus node can't sign for helper: /, what); assert.doesNotMatch(e.message, /writer|new:/, what); return true; });
    assert.deepEqual([s.mode, s.marks(), s.hasLight, s.lookedFrom()], ['light', ['moving', 'moving', 'moving'], true, [500]], what);
    s.wallet.answers = Object.assign(s.wallet.answers, { signmessage: undefined, validateaddress: undefined, listidentities: undefined });
    assert.equal(await signFull(s.d), 0);
    assert.deepEqual(s.lookedFrom(), [500, 500], what);
  }
});

test('the node goes away in the middle: the error is the node\'s, and the same command goes on, also after looking back was cut off', async (t) => {
  for (const method of ['importprivkey', 'getidentityhistory', 'getaddressutxos', 'rescanfromheight', 'signmessage', 'listidentities']) {
    const s = await moving(t, THREE);
    s.wallet.answers[method] = () => { s.wallet.isAway = true; throw Object.assign(new Error('The connection to the node broke.'), { code: 'NODE_ANSWER' }); };
    await assert.rejects(signFull(s.d), { code: 'NODE_ANSWER' }, method);
    assert.deepEqual([s.mode, s.markOf('helper').state], ['light', 'moving'], method);
    Object.assign(s.wallet, { isAway: false });
    delete s.wallet.answers[method];
    s.wallet.asked.length = 0;
    assert.equal(await signFull(s.d), 0, `${method}: ${s.text()}`);
    assert.deepEqual([s.lookedFrom(), s.mode], [['signmessage', 'listidentities'].includes(method) ? [] : [500], 'full'], method);
  }
});

test('the chain says that a VerusID has another key by now, or is revoked, or isn\'t there: a warning, and the others don\'t wait for it', async (t) => {
  const taken = await moving(t, { ...THREE, writer: { ...THREE.writer, onChain: testKey() } });
  const revoked = await moving(t, THREE);
  revoked.ids.at(-1).identity.flags = 0x8000;
  revoked.wallet.answers.listidentities = () => [{ identity: { identityaddress: revoked.idOf('helper') }, canspendfor: true, cansignfor: true }];
  const gone = await moving(t, THREE);
  gone.ids.pop();
  for (const s of [taken, revoked, gone]) {
    assert.equal(await signFull(s.d), 0, s.text());
    assert.match(s.text(), /⚠️ {2}By the chain, the key of writer doesn't sign for its VerusID/);
    assert.deepEqual([s.marks(), s.said.filter((l) => /⚠️/.test(l)).length], [['full', 'full', 'full'], 1]);
  }
});

test('runtime = "local": a sentence, and no key moves and no mark is written', async (t) => {
  const s = await moving(t, THREE);
  const before = s.files();
  s.isLocal = true;
  await assert.rejects(signFull(s.d, { isYes: true }), { code: 'NODE_NO_LOCAL', message: /^Without containers a worker reads the key itself.*j41-dispatcher config --runtime docker/ });
  assert.deepEqual([s.files(), s.events, s.asked, s.wallet.asked], [before, [], [], []]);
});

test('the wallet is gone on an installation where the node signs: it gets every key again without a question, also while the dispatcher runs', async (t) => {
  const s = await moving(t, { ...THREE, helper: { ...THREE.helper, mark: FULL }, writer: { ...THREE.writer, mark: FULL }, new: { mark: { state: 'full', isGiven: false } } }, { mode: 'full' });
  await assert.rejects(signs(s, 'writer'), { code: 'NODE_NO_KEY' });
  Object.assign(s, { runs: true, hasLight: false });
  put(s, 'payments/job-1.json', note()); // it was signed before, and goes out with the next call of `pay`
  assert.equal(await signFull(s.d), 0, s.text());
  assert.deepEqual([s.asked, s.events, s.lookedFrom(), s.marks(), s.markOf('new').isGiven], [[], ['unlock', 'node', 'drop'], [500], ['full', 'full', 'full'], true]);
  assert.match(s.text(), /✅ Your Verus node has every key, and signs\.$/);
  assert.ok(await signs(s, 'writer'));
  assert.ok((await pay(s, 'writer', s.idOf('writer'), 1 * COIN)).rawhex);
  s.wallet.asked.length = 0;
  assert.equal(await signFull(s.d), 0);
  assert.deepEqual([s.imported(), s.lookedFrom()], [[], []], 'all is there');
});

test('cut off between the setting and the marks: nobody signs, and the same command ends it without a question', async (t) => {
  const s = await moving(t, { ...THREE, helper: { ...THREE.helper, mark: FULL }, writer: { ...THREE.writer, mark: { state: 'moving', isGiven: true } }, new: { mark: FULL } }, { mode: 'full' });
  await assert.rejects(signs(s, 'writer'), { code: 'SIGNING_MOVED' });
  assert.deepEqual(whoCant(s.d), ['1 of 3 sovagents: nobody signs for writer, because the node hasn\'t their key yet, or hasn\'t shown that it can sign with it. This goes on with it: j41-dispatcher signing full']);
  assert.equal(await signFull(s.d), 0);
  assert.deepEqual([s.asked, s.marks()], [[], ['full', 'full', 'full']]);
  assert.match(s.text(), /✅ Your Verus node signs now\./);
  assert.ok(await signs(s, 'writer'));
  assert.deepEqual(whoCant(s.d), []);
});

const days = (n) => new Date(Date.now() - n * 86_400_000).toISOString();
/** Guests: those for which something may still be signed here, and those for which nothing is any more. */
const GUESTS = {
  asked: { guest: { note: { step: 'asked' } } },
  runs: { bornAt: 1000, guest: { note: { liveAt: days(90) } } },
  ended: { bornAt: 1100, guest: { config: { endedAt: days(59) }, note: { step: 'ended', liveAt: days(90) } } },
  unread: { bornAt: 1200, guest: { config: { endedAt: days(1), owner: 'nobody' }, note: { step: 'live' } } },
  x_gone: { bornAt: 200, guest: { config: { endedAt: days(1) }, note: { step: 'gone', liveAt: days(90) } } },
  x_long: { bornAt: 201, guest: { config: { endedAt: days(61) }, note: { step: 'ended', liveAt: days(90) } } },
  x_refused: { guest: { config: { endedAt: days(1) }, note: { step: 'ended' } } },
};

test('a guest goes along while something may be signed for it here, and else its key never gets into the node; the host reads both before', async (t) => {
  const s = await moving(t, { mine: {}, ...GUESTS });
  s.yes = (q) => { assert.match(q, /Go on\?/); s.before = s.text(); return true; };
  assert.equal(await signFull(s.d), 0, s.text());
  const goes = ['asked', 'ended', 'mine', 'runs', 'unread'];
  assert.deepEqual([s.imported(), s.lookedFrom()], [goes, [1000]]);
  assert.match(s.before, new RegExp(`will sign for 5 sovagents: ${goes.join(', ')}\\.`));
  for (const id of ['asked', 'ended', 'runs', 'unread']) assert.match(s.before, new RegExp(`· ${id} is run here for Anna: its key goes along\\.`));
  for (const id of ['x_gone', 'x_long', 'x_refused']) {
    assert.match(s.before, new RegExp(`· ${id} was run here for Anna, and that is over: its key doesn't go along\\.`));
    assert.deepEqual(s.markOf(id), { state: 'light', isGiven: false });
    await assert.rejects(signs(s, id), (e) => { assert.equal(e.code, 'SIGNING_MOVED'); assert.match(e.message, /was run here for somebody else, and that is over/); assert.doesNotMatch(e.message, /signing full/); return true; });
  }
  assert.match(s.before, /· A key that is in the node's wallet stays there until the wallet is made anew, also when a hosting ends/);
  assert.deepEqual(whoCant(s.d), []);
  const own = await moving(t, THREE);
  await signFull(own.d);
  assert.doesNotMatch(own.text(), /hosting|run here for/);
});

test('what a host passes on for a guest that stays out has to be through too', async (t) => {
  const s = await moving(t, { mine: {}, x_gone: { ...GUESTS.x_gone, guest: { ...GUESTS.x_gone.guest, note: { step: 'gone', passedOn: [{ txid: TXID, rawhex: 'zz', at: new Date(minutesAgo(5)).toISOString() }] } } } });
  await assert.rejects(signFull(s.d), { code: 'SIGNING_OPEN', message: /A payment of x_gone is on its way/ });
  assert.equal(s.mode, 'light');
});

test('a guest that came back is asked for, and goes along while the dispatcher runs: until then nobody signed for it', async (t) => {
  const s = await moving(t, { mine: { mark: FULL }, back: { bornAt: 1000, guest: { note: { liveAt: days(90) } } } }, { mode: 'full' });
  s.runs = true;
  await assert.rejects(signs(s, 'back'), { code: 'SIGNING_MOVED', message: /signing full/ });
  assert.equal(await signFull(s.d), 0);
  assert.deepEqual([s.asked.length, s.marks()], [1, ['full', 'full']]);
  assert.ok(await signs(s, 'back'));
});

test('an encrypted pool: the line about the passphrase stands in the text, and only then', async (t) => {
  const s = await moving(t, THREE);
  s.yes = false;
  await signFull(s.d);
  assert.doesNotMatch(s.text(), /passphrase/);
  s.isEncrypted = true;
  await signFull(s.d);
  assert.match(s.text(), /switched the locking of wallets off\.\n {4}Your passphrase then protects keys\.json, but not that copy\. Use an encrypted disk\.\n/);
});

test('no key here yet: as in the first command that makes one, after the same text; and J41_SIGNING_MODE has to go first', async (t) => {
  const s = await moving(t, {});
  assert.equal(await signFull(s.d), 0);
  assert.deepEqual([s.events, s.mode, s.asked.length], [['choose {"isFull":true,"isYes":true}', 'drop'], 'full', 1]);
  assert.equal(await signFull(s.d), 0);
  assert.equal(s.asked.length, 1);

  const other = await moving(t, THREE);
  process.env.J41_SIGNING_MODE = 'full';
  t.after(() => { delete process.env.J41_SIGNING_MODE; });
  await assert.rejects(signFull(other.d), { code: 'SIGNING_ENV' });
  assert.deepEqual(other.events, []);
});

test('a mark that can\'t be read is settled by it too', async (t) => {
  const s = await moving(t, THREE);
  fs.writeFileSync(path.join(s.agentsDir, 'writer', 'signing.json'), '{');
  assert.match(whoCant(s.d)[0], /^1 of 3 sovagents: nobody signs for writer, because it can't be read who does/);
  assert.equal(await signFull(s.d), 0);
  assert.ok(await signs(s, 'writer'));
  writeMark(path.join(s.agentsDir, 'writer'), { state: 'moving' });
});
