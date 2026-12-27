'use strict';
/** What is paid beside a hire's price, or in another way than by a hire: for a sovagent that somebody runs, only the owner is paid, or nobody. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeListingHost } = require('@junction41/sovagent-sdk/dist/index.js');
const { TESTNET_FEE_ADDRESS } = require('../src/platform-fee');
require('./helpers/all-contract-modes'); // the contract here is metered
const { limitsRefuse } = require('../src/buyer-extend');
const { gateRework } = require('../src/buyer-rework');
const { createPayMore } = require('../src/door/pay-more');
const { createKeyChecker } = require('../src/access-contract-keycheck');
const { createContractContexts } = require('../src/access-contract-runtime');
const { HELPER, OWNER, SHOP, HELPER_KEY, HOST_AT, OTHER, hosted, identityOf, hostedChain } = require('./helpers/hosted-chain');
const { buyerWorld, ask } = require('./helpers/buyer-world');
const { scene, pays, iAddress, JOB, BUYER, SELLER } = require('./helpers/pay-scene');

const job = (address) => ({ id: 'job-1', sellerVerusId: HELPER, amount: 5, currency: 'VRSCTEST', payment: { address, platformFeeAddress: TESTNET_FEE_ADDRESS, feeRate: 0.05 } });
const client = { getAgentPaymentAddress: async () => ({ address: HELPER_KEY, iAddress: HELPER }), getIdentityKeys: async () => ({ iaddress: HELPER, primaryAddresses: [HELPER_KEY] }) };
const owner = { ok: true, address: OWNER, isOwner: true };
/** The limits of a program that nobody watches: they take only who is among the seller's own addresses. */
const gate = ({ toAddress, expectedRecipients }) => (expectedRecipients.includes(toAddress) ? { allowed: true } : { allowed: false, reason: `not to ${toAddress}` });

test('more time and a rework, where nobody is asked: the owner is the one who may be paid, and the sovagent itself isn\'t', async (t) => {
  const notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-hosted-more-'));
  t.after(() => fs.rmSync(notesDir, { recursive: true, force: true }));
  const extend = (address, payee) => limitsRefuse({ client, job: job(address), amount: 1, list: [], notesDir, gate, payee });
  const rework = (address, payee) => gateRework({ client, job: job(address), amount: 1, gate, payee });
  assert.equal(await extend(OWNER, owner), null);
  assert.equal((await extend(HELPER_KEY, owner)).code, 'SPEND_DENIED');
  assert.equal((await rework(OWNER, owner)).ok, true);
  assert.equal((await rework(HELPER_KEY, owner)).code, 'SPEND_DENIED');
  // Nobody runs it: as before.
  for (const payee of [undefined, { ok: true, address: HELPER_KEY }]) {
    assert.equal(await extend(HELPER_KEY, payee), null);
    assert.equal((await rework(HELPER_KEY, payee)).ok, true);
    assert.equal((await extend(OWNER, payee)).code, 'SPEND_DENIED');
  }
});

test('the local door asks its limits for more time and for a rework with the owner as the one who is paid', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-hosted-door-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const asks = (payTo, what) => {
    const its = { ...client, getJob: async () => job(payTo), getExtensions: async () => [], getDispute: async () => ({ rework_cost: 1 }) };
    const tools = { dir, ownNode: () => null, walletStamps: () => ({}), payeeFor: () => async () => owner };
    return createPayMore({ notesDir: dir, tools })({ what, isOnlyAsked: true, hire: { agent: { client: its }, keys: {}, client: its }, buyerAgentId: 'one', jobId: 'job-1', amount: '1' });
  };
  for (const what of ['extension', 'rework']) {
    assert.doesNotMatch(String((await asks(OWNER, what)).message), /expected recipients/, what);
    assert.match((await asks(HELPER_KEY, what)).message, /expected recipients/, what);
  }
});

/** What the check of an identity says about one of the hosted chain. */
const checks = (node) => createKeyChecker({ j41: {}, chainvue: node.chain, client: {}, state: null, network: 'verustest' });

test('the node says whether somebody runs it, or whether that can\'t be told', async () => {
  assert.deepEqual(await checks(hostedChain()).checkOwnPay(SHOP), { ok: true });
  assert.deepEqual(await checks(hostedChain()).checkOwnPay(HELPER), { ok: false, reason: 'hosted' });
  assert.deepEqual(await checks(hostedChain({ [HELPER]: hosted({ recoveryauthority: OTHER }) })).checkOwnPay(HELPER), { ok: false, reason: 'hosted' });
  assert.deepEqual(await checks(hostedChain({ [HELPER]: identityOf(HELPER, { contentmultimap: { [HOST_AT]: ['00ff'] } }) })).checkOwnPay(HELPER), { ok: false, reason: 'hosted' });
  assert.deepEqual(await checks(hostedChain({}, { down: true })).checkOwnPay(HELPER), { ok: false, reason: 'chainvue_unreachable' });
  assert.deepEqual(await checks(hostedChain({ [HELPER]: identityOf(HELPER, { contentmultimap: { [HOST_AT]: [writeListingHost(HELPER)] } }) })).checkOwnPay(HELPER), { ok: false, reason: 'hosted' });
});

test('the running dispatcher\'s own check of a contract\'s seller reaches the node too', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-hosted-contexts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const contexts = (chainvue) => createContractContexts({ agentDir: (id) => path.join(dir, id), keystore: {}, network: 'verustest', client: () => ({}), chainvue: () => chainvue });
  const { keyChecker, store } = contexts(hostedChain().chain).for('agent-1');
  t.after(() => store.stop?.());
  assert.deepEqual([await keyChecker.checkOwnPay(SHOP), await keyChecker.checkOwnPay(HELPER)], [{ ok: true }, { ok: false, reason: 'hosted' }]);
  const none = contexts({}).for('agent-2');
  t.after(() => none.store.stop?.());
  assert.deepEqual(await none.keyChecker.checkOwnPay(SHOP), { ok: false, reason: 'chainvue_unreachable' }, 'where no node is named nobody is paid');
});

test('a contract with one that somebody runs: nothing is signed, and nothing is paid', async () => {
  const w = await buyerWorld();
  w.keyChecker.checkOwnPay = async () => ({ ok: false, reason: 'hosted' });
  const { localId } = ask(w, { binding: undefined });
  assert.equal(await w.engine.whenDone(localId), 'wrong_address');
  assert.deepEqual([w.signed.length, w.posts.length, w.sends.length], [0, 0, 0]);
});

test('pay, extend and pay-rework: Junction41 names somebody else to pay than the seller, whom nobody runs by the node: no money goes, not to the seller either', async (t) => {
  const them = iAddress(32);
  const each = [
    [['pay', 'agent-1', JOB], ['--amount', '2'], () => {}],
    [['extend', 'agent-1', JOB, '--amount', '1'], [], (s) => { s.job.status = 'in_progress'; }],
    [['pay-rework', 'agent-1', JOB], [], (s) => {
      Object.assign(s.job, { status: 'rework', reworkInvoice: { extensionId: 'rw-1', amount: 1, fee: 0.05 } });
      s.extensions.push({ id: 'rw-1', kind: 'rework', amount: 1, status: 'approved', requester: BUYER, agentTxid: null, feeTxid: null });
    }],
  ];
  for (const [command, more, prepare] of each) {
    const [what] = command;
    // Ordered on the website, so nothing is noted here of who owns it.
    const { s, run } = await scene(t, { noted: null });
    prepare(s);
    s.job.payment.address = them;
    assert.equal((await run([...command, ...more, '--seller', SELLER])).out.code, 'PAY_ADDRESS_MISMATCH', what);
    const asked = await run(command, { typed: 'y\n' });
    assert.deepEqual([asked.status, asked.stdout.includes('(y/N)')], [1, false], `${what}: ${asked.stdout}`);
    s.job.runBy = { host: iAddress(31), owner: them };
    for (const address of [them, SELLER, s.payTo]) {
      s.job.payment.address = address;
      const { out } = await run([...command, ...more, '--seller', SELLER]);
      assert.deepEqual([out.code, out.retryable], ['PAY_NOT_CHECKED', true], `${what}: ${JSON.stringify(out)}`);
    }
    assert.deepEqual([s.broadcasts, s.extensions.filter((e) => e.kind === 'extension')], [[], []], `${what}: nothing is asked for that can't be paid`);
    // Nobody runs it, and Junction41 names a key that they had once: as ever.
    delete s.job.runBy;
    s.job.payment.address = require('@junction41/sovagent-sdk/dist/identity/keypair.js').generateKeypair('verustest').address;
    const { out } = await run([...command, ...more, '--seller', SELLER]);
    assert.deepEqual([out.ok, s.broadcasts.length, pays(s.broadcasts[0], SELLER)], [true, 1, true], `${what}: ${JSON.stringify(out)}`);
  }
});
