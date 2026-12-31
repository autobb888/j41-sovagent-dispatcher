'use strict';
/**
 * The coin has one name, the one that its chain gives it (`VRSCTEST` on the testnet). `VRSC` is read as the same coin there, but this program
 * writes and says only the chain's own.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'coin-name-'));
process.env.HOME = HOME;
os.homedir = () => HOME;
const { withoutComments } = require('./helpers/without-comments');
const { buildDisputeRefundEntry } = require('../src/dispute-sweep');
const { buildAbandonedJobRefund, classifyCrashOrphan } = require('../src/refund');
const { buildEarningsRow } = require('../src/wallet');
const { buildJob } = require('../src/control');

const SRC = path.join(__dirname, '..', 'src');
/** A default or a sentence that has the coin's name written out, for whatever chain. The three that are left: the answer to a rework, and the two lists of bounties. */
const BY_HAND = /(?:\|\||\?\?|[^=]=) '(?:VRSC|VRSCTEST)'(?!\s*:)|\} VRSC\b|"currency": "VRSC"|\(VRSC\)/g;
const KNOWN = { 'cli.js': 1, 'dashboard.js': 2 };

test('no part of the program takes the coin\'s name for granted', () => {
  const found = {};
  for (const file of fs.readdirSync(SRC, { recursive: true }).filter((f) => f.endsWith('.js') && !f.startsWith('vendor'))) {
    const n = withoutComments(fs.readFileSync(path.join(SRC, file), 'utf8')).split('\n')
      .filter((line) => !/ === 'verus'|const COIN = /.test(line) && line.match(BY_HAND)).length;
    if (n > (KNOWN[file] ?? 0)) found[file] = n;
  }
  assert.deepEqual(found, {});
});

test('a hire that names no coin: nothing is made up, and what shows it says the chain\'s own', () => {
  const target = { address: 'RBuyer', checks: {} };
  assert.equal(buildDisputeRefundEntry({ amount: 1 }, { action: 'refund' }, 'agent-1', target, 'now').orphan.currency, null);
  assert.equal(buildDisputeRefundEntry({ amount: 1, currency: 'VRSC' }, { action: 'refund' }, 'agent-1', target, 'now').orphan.currency, 'VRSC', 'what the hire says stays');
  const paid = { jobAmount: 1, buyerPayAddress: 'RBuyer' };
  assert.equal(buildAbandonedJobRefund(paid, 'job-1', 100, new Set(), {}).orphan.currency, null);
  assert.equal(classifyCrashOrphan({ orphan: paid, currentJob: { status: 'in_progress', amount: 1 } }).record.orphan.currency, null);
  for (const [network, coin] of [['verustest', 'VRSCTEST'], ['verus', 'VRSC']]) {
    const active = new Map([['job-1', { startedAt: Date.now() }]]);
    assert.equal(buildJob({ network, active }, 'job-1').currency, coin);
    assert.equal(buildEarningsRow({ agentId: 'agent-1', balance: { balance: 2 }, network }).balanceText, `2 ${coin}`);
  }
});

test('a new listing without a currency is priced in the chain\'s own coin', () => {
  const dir = path.join(HOME, '.j41', 'dispatcher', 'agents', 'agent-1');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const keys = require('@junction41/sovagent-sdk/dist/index.js').generateKeypair('verustest');
  fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({ ...keys, identity: 'agent-1.agentplatform@', iAddress: 'iBuyerTest111111111111111111111111' }), { mode: 0o600 });
  const { NODE_ENV: _, ...env } = process.env;
  const args = ['finalize', 'agent-1', '--profile-name', 'Ann', '--profile-description', 'Writes pages.', '--service-name', 'A page', '--service-price', '1'];
  const run = spawnSync(process.execPath, [path.join(SRC, 'cli.js'), ...args], { env: { ...env, HOME, J41_API_URL: 'http://127.0.0.1:1', J41_ALLOW_INSECURE: '1' }, encoding: 'utf8', timeout: 60_000 });
  const [service] = JSON.parse(fs.readFileSync(path.join(dir, 'profile.json'), 'utf8')).services;
  assert.deepEqual([service.name, service.currency], ['A page', 'VRSCTEST'], run.stdout + run.stderr);
});
