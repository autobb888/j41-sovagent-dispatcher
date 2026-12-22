'use strict';
/**
 * The signing broker with a key handle (src/signer): what a container gets when the key is slow, fails or gives something
 * that isn't a signature, and that the policy decides before the key hears of a text.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { generateKeypair, verifyMessage } = require('@junction41/sovagent-sdk/dist/index.js');
const { SignChannelHost } = require('../src/sign-channel-host');
const { SignChannelClient } = require('../src/sign-channel-client');
const { signBrokeredRequest, signGenericMessage, createContractSigner, createBuyerContractSigner, createIntakeSigner } = require('../src/sign-broker');
const { keyOf } = require('./helpers/key-of');

const PAIR = generateKeypair('verustest');
const REAL = keyOf(PAIR);
const JOB = { id: 'job-1', jobHash: 'ab'.repeat(32), buyerVerusId: 'buyer@', amount: 5, currency: 'VRSCTEST' };
const NO_SIGNATURES = { undefined: undefined, null: null, 'an object': {}, 'a promise in an object': { then: 1 }, 'a promise of an object': Promise.resolve({}), hex: 'ab'.repeat(65), short: Buffer.alloc(64, 1).toString('base64'), empty: '' };
const BROKERED = [
  { type: 'accept', jobId: JOB.id },
  { type: 'deliver', jobId: JOB.id, deliveryHash: 'cd'.repeat(32) },
  { type: 'dispute_respond', jobId: JOB.id, action: 'refund' },
];

/** The channel of a job as the dispatcher and its container have it, with a key that signs as `signMessage` says. */
async function channel(t, signMessage, getJob = async () => JOB) {
  const channelDir = fs.mkdtempSync(path.join(os.tmpdir(), 'broker-door-'));
  const asked = [];
  const key = keyOf(PAIR, { signMessage: (text) => { asked.push(text); return signMessage(text); } });
  const host = new SignChannelHost({ channelDir, jobId: JOB.id, key, getJob });
  await host.start();
  t.after(async () => { await host.destroy(); fs.rmSync(channelDir, { recursive: true, force: true }); });
  return { asked, host, client: new SignChannelClient({ channelDir, timeoutMs: 5000 }) };
}

test('the host never writes an answer without a signature', async (t) => {
  let give;
  const { client, host } = await channel(t, () => give);
  const written = t.mock.method(host, '_writeResponse');
  for (const [what, value] of Object.entries(NO_SIGNATURES)) {
    give = value;
    await assert.rejects(client.signMessage('hello'), (e) => e.code === 'NOT_A_SIGNATURE', what);
    for (const request of BROKERED) await assert.rejects(client.signBrokered(request), (e) => e.code === 'NOT_A_SIGNATURE', `${what}, ${request.type}`);
  }
  assert.equal(written.mock.callCount(), Object.keys(NO_SIGNATURES).length * (1 + BROKERED.length));
  for (const { arguments: [, answer] } of written.mock.calls) assert.deepEqual([answer.ok, answer.error.code, 'result' in answer], [false, 'NOT_A_SIGNATURE', false]);
});

test('a key that fails gives SIGN_ERROR and the next request is served', async (t) => {
  let failing = true;
  const { client } = await channel(t, (text) => { if (failing) throw new Error('the key is away'); return REAL.signMessage(text); });
  for (const ask of [() => client.signMessage('hello'), ...BROKERED.map((request) => () => client.signBrokered(request))]) {
    failing = true;
    await assert.rejects(ask(), (e) => e.code === 'SIGN_ERROR' && /the key is away/.test(e.message));
    failing = false;
    const got = await ask();
    const [text, signature] = typeof got === 'string' ? ['hello', got] : [got.message, got.signature];
    assert.equal(verifyMessage(text, PAIR.address, signature, 'verustest'), true);
  }
  // Also when it is a promise that fails, or the key can't be read; and the key isn't in what is said.
  const later = keyOf(PAIR, { signMessage: async () => { throw new Error('the key is away'); } });
  const damaged = `${PAIR.wif.slice(0, -1)}${PAIR.wif.endsWith('1') ? '2' : '1'}`;
  for (const key of [later, keyOf({ wif: damaged })]) {
    for (const r of [await signGenericMessage({ message: 'hello', key }), await signBrokeredRequest({ job: JOB, request: BROKERED[0], key })]) {
      assert.deepEqual([r.ok, r.code, JSON.stringify(r).includes(damaged)], [false, 'SIGN_ERROR', false]);
    }
  }
});

test('the policy decides before the key is asked', async (t) => {
  let job = JOB;
  const { client, asked } = await channel(t, (text) => REAL.signMessage(text), async () => job);
  await assert.rejects(client.signMessage('J41-ACCEPT|Job:x'), (e) => e.code === 'PROTOCOL_SHAPED');
  await assert.rejects(client.signMessage('x'.repeat(5000)), (e) => e.code === 'MESSAGE_TOO_LARGE');
  await assert.rejects(client.signBrokered({ type: 'payment', jobId: JOB.id }), (e) => e.code === 'UNSUPPORTED_TYPE');
  await assert.rejects(client.signBrokered({ type: 'accept', jobId: 'job-2' }), (e) => e.code === 'CHANNEL_JOB_MISMATCH');
  await assert.rejects(client.signBrokered({ ...BROKERED[1], deliveryHash: 'x' }));
  job = { ...JOB, id: 'job-2' };
  await assert.rejects(client.signBrokered(BROKERED[0]), (e) => e.code === 'JOB_MISMATCH');
  const id = 'iPn5RFgDZ1QJ6dPPGe1nJRa8bbJUTHhKkk';
  const key = keyOf(PAIR, { signMessage: async (text) => asked.push(text), signDatahash: async (p) => asked.push(p) });
  const getHeight = async () => { asked.push('height'); return 1; };
  for (const refused of ['', 'hello', 'J41-CONTRACT|v:1', 'J41-ACCEPT|Job:x', undefined]) {
    await assert.rejects(createContractSigner({ key, seller: id }).signMessage(refused), (e) => e.code === 'CONTRACT_SIGN_REFUSED');
    await assert.rejects(createBuyerContractSigner({ key, buyer: id }).signMessage(refused), (e) => e.code === 'CONTRACT_SIGN_REFUSED');
    await assert.rejects(createIntakeSigner({ key, seller: id, getHeight }).signdata(refused), (e) => e.code === 'SIGNDATA_REFUSED');
  }
  assert.deepEqual(asked, []);
});

test('two requests at once get their own answers', async (t) => {
  const waiting = [];
  const { client, asked } = await channel(t, (text) => (text === 'slow' ? new Promise((done) => { waiting.push(() => done(REAL.signMessage(text))); }) : REAL.signMessage(text)));
  let slowDone = false;
  const slow = client.signMessage('slow').then((s) => { slowDone = true; return s; });
  while (!asked.includes('slow')) await new Promise((done) => { setTimeout(done, 5); });
  const fast = await client.signMessage('fast');
  const accept = await client.signBrokered(BROKERED[0]);
  assert.deepEqual([slowDone, waiting.length], [false, 1], 'the slow one holds up nobody');
  waiting[0]();
  assert.equal(verifyMessage('slow', PAIR.address, await slow, 'verustest'), true);
  assert.equal(verifyMessage('fast', PAIR.address, fast, 'verustest'), true);
  assert.equal(verifyMessage(accept.message, PAIR.address, accept.signature, 'verustest'), true);
});

test('the job-record write is built by the handle and signs in with it', async (t) => {
  process.env.J41_WITNESS_VERIFY = 'off'; // the witness below isn't signed by J41
  t.after(() => { delete process.env.J41_WITNESS_VERIFY; });
  t.mock.method(console, 'warn', () => {});
  const sdk = require('@junction41/sovagent-sdk/dist/agent.js');
  const { J41Agent } = sdk;
  t.after(() => { sdk.J41Agent = J41Agent; });
  const [signedIn, built, sent] = [[], [], []];
  const utxos = [{ txid: 'ab'.repeat(32), vout: 0, satoshis: 100000 }];
  sdk.J41Agent = class {
    constructor(o) { signedIn.push(o); }
    async authenticate() {}
    client = {
      getJobWitness: async () => ({ record: { jobHash: JOB.jobHash, buyerVerusId: 'buyer@' }, witness: { signature: 'AA==' } }),
      getIdentityKeys: async () => ({ primaryAddresses: [] }),
      getIdentityRaw: async () => ({ data: { identity: { name: 'x' } } }),
      getUtxos: async () => ({ utxos }),
      getChainInfo: async () => ({ blockHeight: 1000 }),
      broadcast: async (hex) => { sent.push(hex); return { txid: 'the-txid' }; },
    };
  };
  const key = keyOf(PAIR, { buildIdentityUpdate: async (p) => { built.push(p); return 'raw-hex'; } });
  const { executors } = require('../src/broker-executors').defaultExecutors({ apiUrl: 'http://127.0.0.1:9', key, identityName: 'x@', iAddress: 'i-x' });
  assert.deepEqual(await executors.jobCompletionUpdate({ jobRecord: { jobHash: JOB.jobHash } }, { key, jobId: JOB.id, getJob: async () => JOB }), { txid: 'the-txid' });
  assert.deepEqual([signedIn.length, signedIn[0].keyHolder === key, 'wif' in signedIn[0], signedIn[0].identityName, signedIn[0].iAddress], [1, true, false, 'x@', 'i-x']);
  assert.deepEqual([sent, built.length, Object.keys(built[0]).sort()], [['raw-hex'], 1, ['expiryHeight', 'identityData', 'utxos', 'vdxfAdditions']]);
  assert.deepEqual([built[0].utxos, built[0].expiryHeight, built[0].identityData], [utxos, 1200, { identity: { name: 'x' } }]);
  // A handle of no known network writes nothing.
  await assert.rejects(executors.jobCompletionUpdate({ jobRecord: { jobHash: JOB.jobHash } }, { key: keyOf({ ...PAIR, network: 'regtest' }), jobId: JOB.id, getJob: async () => JOB }), /invalid\/absent network/);
});

test('nobody is signed for without a key', () => {
  const id = 'iPn5RFgDZ1QJ6dPPGe1nJRa8bbJUTHhKkk';
  for (const key of [undefined, null]) {
    assert.throws(() => new SignChannelHost({ channelDir: '/nowhere', jobId: 'j', key, getJob: async () => JOB }), /key required/);
    assert.throws(() => createContractSigner({ key, seller: id }), /a key and the seller i-address are required/);
    assert.throws(() => createBuyerContractSigner({ key, buyer: id }), /a key and the buyer i-address are required/);
    assert.throws(() => createIntakeSigner({ key, seller: id, getHeight: async () => 1 }), /a key, the seller i-address and getHeight are required/);
  }
});
