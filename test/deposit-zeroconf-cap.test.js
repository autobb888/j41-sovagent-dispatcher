'use strict';
// Payment-gaming review D6/D7 (2026-12-04).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-zcap-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
delete process.env.J41_ZEROCONF_OPEN_CAP;

const dw = require('../src/deposit-watcher.js');

const open = (...amts) => ({ processed: amts.map((a, i) => ({ txid: 't' + i, amount: a, unconfirmed: true })) });

test('D6: a small deposit is 0-conf only while open unconfirmed credit stays under the cap', () => {
  assert.equal(dw.zeroConfOpenCap(), 5);
  assert.equal(dw.effectiveRequiredConfirmations(1.5, open(), {}), 0);
  assert.equal(dw.effectiveRequiredConfirmations(1.5, open(1.9, 1.5), {}), 0); // 4.9
  assert.equal(dw.effectiveRequiredConfirmations(1.5, open(1.9, 1.9), {}), 1); // 5.3 > 5
  // confirmed credits don't count
  assert.equal(dw.effectiveRequiredConfirmations(1.5, { processed: [{ amount: 100 }] }, {}), 0);
  // tiers above 0 are unchanged
  assert.equal(dw.effectiveRequiredConfirmations(5, open(), {}), 1);
  assert.equal(dw.effectiveRequiredConfirmations(50, open(), {}), 6);
});

test('D6: an orphaned tx is never 0-conf money', () => {
  assert.equal(dw.effectiveRequiredConfirmations(0.5, open(), { orphaned: true, confirmations: 0 }), 1);
});

test('D6: the cap is configurable, 0 disables 0-conf', () => {
  process.env.J41_ZEROCONF_OPEN_CAP = '0';
  try { assert.equal(dw.effectiveRequiredConfirmations(0.1, open(), {}), 1); }
  finally { delete process.env.J41_ZEROCONF_OPEN_CAP; }
});

test('D7: an unreadable ledger throws instead of loading empty, and a report is refused', async () => {
  assert.deepEqual(dw.loadDeposits('agent-z').creditedTxids, []); // missing file → empty is fine
  const dir = path.join(TEST_HOME, '.j41', 'dispatcher', 'agents', 'agent-z');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'deposits.json'), '{"processed":[{"txid":"aa"'); // torn
  assert.throws(() => dw.loadDeposits('agent-z'), (e) => e.code === 'DEPOSIT_LEDGER_UNREADABLE');
  const a = dw.listDepositAnomaliesForAgent('agent-z');
  assert.equal(a.needsOperator[0].state, 'ledger_unreadable');
});

// D6 / D7 through reportDeposit (these were source scans of the report path).
const crypto = require('crypto');
const { generateKeypair, signMessage, buildDepositReportMessage } = require('@junction41/sovagent-sdk/dist/index.js');
const NET = 'verustest';
function reporter(agentId, { confirmations = 0 } = {}) {
  const kp = generateKeypair(NET);
  const buyer = `buyer-${agentId}@`;
  const client = {
    async getIdentityKeys(id) { return { iaddress: 'i' + id, name: id, primaryAddresses: [kp.address], minimumSignatures: 1 }; },
    async verifyPayment() { return { verified: true, senderVerified: true, senderVerusId: buyer }; },
    async getTxStatus() { return { confirmations }; },
  };
  return async (txid, amount) => {
    const report = { buyerVerusId: buyer, sellerVerusId: 'seller@', txid, amount: String(amount), nonce: crypto.randomBytes(8).toString('hex'), timestamp: Math.floor(Date.now() / 1000) };
    report.signature = signMessage(kp.wif, buildDepositReportMessage(report), NET);
    return dw.reportDeposit(agentId, client, report, 'RpayAddr', NET);
  };
}

test('D6: reported 0-conf deposits are credited only while the open unconfirmed total stays under the cap', async () => {
  const report = reporter('agent-d6-report');
  assert.equal((await report('d6-a', 1.9)).credited, true);
  assert.equal((await report('d6-b', 1.9)).credited, true); // 3.8 open
  const third = await report('d6-c', 1.5); // 5.3 > 5: needs a confirmation
  assert.equal(third.credited, false, JSON.stringify(third));
  assert.match(third.message, /Waiting for 1 more confirmation/);
  assert.equal(dw.loadDeposits('agent-d6-report').pending.find((d) => d.txid === 'd6-c').requiredConfirmations, 1);
});

test('D7: a txid credited long ago (past the dedup ledger cap) is still refused when reported again', async () => {
  const agentId = 'agent-d7-cap';
  const dir = path.join(TEST_HOME, '.j41', 'dispatcher', 'agents', agentId);
  fs.mkdirSync(dir, { recursive: true });
  const old = Array.from({ length: 10000 - 1 }, (_, i) => `old-${i}`);
  fs.writeFileSync(path.join(dir, 'deposits.json'), JSON.stringify({ processed: [], pending: [], creditedTxids: old }));
  const report = reporter(agentId, { confirmations: 10 });
  const orig = console.warn;
  console.warn = () => {};
  try {
    assert.equal((await report('new-1', 1)).credited, true); // the ledger reaches the cap
    assert.equal((await report('new-2', 1)).credited, true); // and passes it
    const again = await report('old-0', 1);
    assert.equal(again.credited, false, 'the oldest credited txid is never evicted');
    assert.match(again.message, /already processed/);
  } finally { console.warn = orig; }
  assert.equal(dw.loadDeposits(agentId).creditedTxids.length, 10001);
});
