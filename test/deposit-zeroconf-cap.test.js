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

test('D7: the dedup ledger never evicts', () => {
  const src = fs.readFileSync(require.resolve('../src/deposit-watcher.js'), 'utf8');
  const fn = src.split('function _rememberCreditedTxid')[1].split('\n}\n')[0];
  assert.doesNotMatch(fn, /splice|shift|slice/);
});

test('D6: the report path decides the tier with the cap, not the bare tier table', () => {
  const src = fs.readFileSync(require.resolve('../src/deposit-watcher.js'), 'utf8');
  const fn = src.split('async function _reportVerifiedDeposit')[1].split('\nasync function ')[0];
  assert.match(fn, /const required = effectiveRequiredConfirmations\(expectedAmount, loadDeposits\(agentId\), txStatus\);/);
  assert.doesNotMatch(fn, /const required = requiredConfirmations\(/);
});
