'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { outputScriptFor } = require('../src/shield-live');
const { shieldedPayLine, MINER_FEE_SATS } = require('../src/hire-shield');
const { prepareShieldedHire, buildPreparedHire, shieldedParts } = require('../src/hire-shield-run');
const { createPermits } = require('../src/signer/permits');

const TAG = '00112233445566778899aabbccddeeff';
const SELLER = 'RFzAZGqmJRwYQz3Y7FwYJVD5mnNGZXRDY6';
const FEE = 'RAWwNeTLRg9urgnDPQtPyZ6NRycsmSY2J2';
const HEX = 'ab'.repeat(43);

function input(overrides = {}) {
  return {
    features: ['jobs.shielded-hire-v1'],
    registeredHex: HEX,
    localHex: HEX,
    job: {
      status: 'accepted',
      jobHash: 'jobhash',
      sellerVerusId: 'iSeller',
      amount: '0.05',
      payment: { verified: false },
    },
    qr: {
      shieldPayTag: TAG,
      agentPayment: { address: SELLER, amount: '0.05' },
      feePayment: { address: FEE, amount: '0.0025' },
    },
    notes: [{ txid: '11'.repeat(32), outputIndex: 1, valueSats: 6_000_000, height: 4 }],
    changeAddress: 'zs1testchange',
    networkName: 'verustest',
    ...overrides,
  };
}

test('an identity address is not a transparent script', () => {
  const result = prepareShieldedHire(input({
    qr: {
      shieldPayTag: TAG,
      agentPayment: { address: 'iR7vcjyjdA1RpynjzBggBt7fHe2wmA4gyN', amount: '0.05' },
      feePayment: { address: FEE, amount: '0.0025' },
    },
  }));
  assert.deepEqual(result, { ok: false, code: 'BAD_SCRIPT' });
});

test('a missing feature refuses before any script is built', () => {
  const result = prepareShieldedHire(input({
    features: ['identity.z-address-v1'],
    qr: {
      shieldPayTag: TAG,
      agentPayment: { address: 'zs1nottransparent', amount: '0.05' },
      feePayment: { address: FEE, amount: '0.0025' },
    },
  }));
  assert.deepEqual(result, { ok: false, code: 'SHIELDED_HIRE_OFF' });
});

test('one covering note plans the seller, the fee, the tag, and shielded change', () => {
  const result = prepareShieldedHire(input());
  assert.equal(result.ok, true);
  assert.equal(result.plan.transparentOutputs.length, 3);
  assert.equal(result.plan.transparentOutputs[0].scriptHex, outputScriptFor(SELLER, 'verustest'));
  assert.equal(result.plan.transparentOutputs[0].valueSats, 5_000_000n);
  assert.equal(result.plan.transparentOutputs[1].scriptHex, outputScriptFor(FEE, 'verustest'));
  assert.equal(result.plan.transparentOutputs[1].valueSats, 250_000n);
  assert.equal(result.plan.transparentOutputs[2].valueSats, 0n);
  assert.equal(result.plan.transparentOutputs[2].scriptHex, '6a10' + TAG);
  assert.deepEqual(result.plan.shieldedOutputs, [{ address: 'zs1testchange', valueSats: 740_000n }]);
  assert.equal(result.plan.feeSats, BigInt(MINER_FEE_SATS));
  assert.deepEqual(result.note, { txid: '11'.repeat(32), outputIndex: 1, valueSats: 6_000_000 });
  assert.equal('seedHex' in result, false);
  assert.equal('extskHex' in result, false);
  assert.equal(result.tag, undefined);
  assert.equal(result.shieldPayTag, undefined);
});

test('a QR labour amount that is not the job amount is refused', () => {
  const result = prepareShieldedHire(input({
    qr: {
      shieldPayTag: TAG,
      agentPayment: { address: SELLER, amount: '0.06' },
      feePayment: { address: FEE, amount: '0.0025' },
    },
  }));
  assert.deepEqual(result, { ok: false, code: 'AMOUNT_MISMATCH' });
});

test('the fee is Junction41\'s number for every price, in the plan and in the line that is signed', async () => {
  // Halves up, in satoshis. For the first five a product of floats is one satoshi less.
  const prices = ['0.0000003', '0.0000057', '259.9933005', '345.2353055', '735.9057859', '3', '0.05', '0.1', '19.99999999'];
  for (let i = 1; i < 3000; i++) prices.push(String((i * 7919) / 1e8 + i));
  for (const amount of prices) {
    const labour = Math.round(Number(amount) * 1e8);
    const fee = Number((BigInt(labour) * 5n + 50n) / 100n);
    const job = { ...input().job, id: 'job-1', amount };
    const result = prepareShieldedHire(input({
      job, qr: { shieldPayTag: TAG, agentPayment: { address: SELLER, amount }, feePayment: { address: FEE, amount: fee / 1e8 } }, notes: [{ txid: '11'.repeat(32), outputIndex: 1, valueSats: labour + fee + MINER_FEE_SATS, height: 4 }],
    }));
    assert.equal(result.ok, true, `${amount}: ${result.code}`);
    const lines = [];
    const parts = shieldedParts({ dir: '/nowhere', buyer: 'one', job, client: {}, sign: async (line) => { lines.push(line); return 'signed'; }, post: async (x) => x });
    await parts.report('ab'.repeat(32));
    assert.equal(lines[0], shieldedPayLine({ jobHash: 'jobhash', txid: 'ab'.repeat(32), sellerIAddress: 'iSeller', labourSats: labour, feeSats: fee }), amount);
  }
});

test('no covering note is refused', () => {
  const result = prepareShieldedHire(input({
    notes: [{ txid: '22'.repeat(32), outputIndex: 0, valueSats: 1_000, height: 1 }],
  }));
  assert.deepEqual(result, { ok: false, code: 'NOTE_TOO_SMALL' });
});

test('a payment from the private address needs a permit too, and is the payment that the permit is for', async () => {
  const { plan, note } = prepareShieldedHire(input());
  const outputs = [{ address: SELLER, amount: 0.05 }, { address: FEE, amount: 0.0025 }];
  const permits = createPermits(() => []);
  let proved = 0;
  const build = (over = {}) => buildPreparedHire({
    seedHex: 'cd'.repeat(32), plan, note, outputs, networkName: 'verustest', changeAddress: 'zs1testchange', usePermit: permits.use,
    buildSpend: async () => { proved += 1; throw new Error('the proof failed'); }, ...over,
  });
  await assert.rejects(build(), { code: 'NO_PERMIT' });
  permits.note({ by: 'gate', purpose: 'hire', outputs });
  const [seller, fee, mark] = plan.transparentOutputs;
  for (const [why, over] of [
    ['another amount', { plan: { ...plan, transparentOutputs: [{ ...seller, valueSats: seller.valueSats + 1n }, fee, mark] } }],
    ['another receiver', { plan: { ...plan, transparentOutputs: [{ ...seller, scriptHex: fee.scriptHex }, fee, mark] } }],
    ['one more receiver', { plan: { ...plan, transparentOutputs: [seller, fee, { ...mark, valueSats: 1n }] } }],
    ['the change goes to somebody else', { changeAddress: 'zs1mine' }],
  ]) await assert.rejects(build(over), { code: 'NO_PERMIT' }, why);
  assert.equal(proved, 0);
  await assert.rejects(build(), /the proof failed/);
  await assert.rejects(build(), /the proof failed/, 'what couldn\'t be built left its permit');
  assert.equal(proved, 2);
});
