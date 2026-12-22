'use strict';
/**
 * Somebody goes back to 2.38.0 in the middle of a payment. That program doesn't know the notes in `payments/`: all that it sees of
 * a payment of this version is the wallet's stamp. These tests run the real 2.38.0 (from this repo's history) after the real
 * command of this version was killed while its payment left, and say when it pays for the same thing a second time. It is why
 * CHANGELOG.md says to finish every payment before going back; what 2.38.0 left for this version is in pay-upgrade.test.js.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { scene, idOf, JOB, BUYER } = require('./helpers/pay-scene');

const REPO = path.join(__dirname, '..');
const V2_38_0 = 'fe0ad3d';
const isThere = spawnSync('git', ['cat-file', '-e', `${V2_38_0}^{commit}`], { cwd: REPO }).status === 0;
const needsHistory = { skip: isThere ? false : 'the commit of 2.38.0 isn\'t in this copy of the repo' };
let old = null;
/** The files of 2.38.0, with the packages that are installed here. */
function oldProgram() {
  if (old) return old;
  old = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-2380-'));
  const tar = spawnSync('git', ['archive', V2_38_0, 'src', 'scripts', 'package.json'], { cwd: REPO, maxBuffer: 1 << 28 });
  assert.equal(spawnSync('tar', ['-x', '-C', old], { input: tar.stdout }).status, 0);
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(old, 'node_modules'));
  return old;
}
test.after(() => { if (old) fs.rmSync(old, { recursive: true, force: true }); });

const run2380 = ({ home, url }, args) => new Promise((resolve) => {
  const { NODE_ENV: _testEnv, ...env } = process.env;
  const child = spawn(process.execPath, [path.join(oldProgram(), 'src', 'cli.js'), ...args, '--json', '--yes'], {
    env: { ...env, HOME: home, J41_API_URL: url, J41_CHAIN_RPC_URL: `${url}/chain`, J41_ALLOW_INSECURE: '1', J41_PLATFORM_SIGNER: '', J41_REFUND_COOLDOWN_MS: '0' }, stdio: ['ignore', 'pipe', 'ignore'],
  });
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
  child.on('close', () => { clearTimeout(timer); resolve(JSON.parse(out)); });
});

const COMMANDS = {
  pay: { args: ['pay', 'agent-1', JOB], start: () => {} },
  extend: { args: ['extend', 'agent-1', JOB, '--amount', '1'], start: (s) => { s.job.status = 'in_progress'; } },
  'pay-rework': {
    args: ['pay-rework', 'agent-1', JOB],
    start: (s) => {
      Object.assign(s.job, { status: 'rework', reworkInvoice: { extensionId: 'rw-1', amount: 1, fee: 0.05 } });
      s.extensions.push({ id: 'rw-1', kind: 'rework', amount: 1, status: 'approved', requester: BUYER, agentTxid: null, feeTxid: null });
    },
  },
};
/** This version's payment has left, and Junction41 hasn't recorded it. Then 2.38.0 gets the same command. */
async function goBack(t, name, { stamp }, ...more) {
  const { args, start } = COMMANDS[name];
  const w = await scene(t, { looks: true });
  start(w.s);
  await w.run(args, { kill: true });
  w.s.onBroadcast = null;
  const txid = idOf(w.s.broadcasts[0]);
  w.s.network.add(txid);
  w.s.coins = [['88'.repeat(32), 900_000_000]]; // the first coin is spent
  // It goes with the next look at the wallet that finds the payment confirmed, and with the next payment from that wallet.
  if (!stamp) fs.rmSync(path.join(w.home, '.j41/dispatcher/agents/agent-1/wallet-pending.json'));
  const { code } = await run2380(w, [...args, ...more]);
  return { code, payments: new Set(w.s.broadcasts).size };
}

test('while the wallet\'s stamp is there, 2.38.0 doesn\'t pay a job or an extension again', needsHistory, async (t) => {
  assert.deepEqual(await goBack(t, 'pay', { stamp: true }), { code: 'PAID', payments: 1 }, 'it reports the same one');
  assert.deepEqual(await goBack(t, 'pay', { stamp: true }, '--force'), { code: 'PAID', payments: 1 });
  assert.deepEqual(await goBack(t, 'extend', { stamp: true }), { code: 'PAY_PENDING', payments: 1 });
});

test('2.38.0 pays a second time: a rework, an extension with --force, and anything once the stamp is gone', needsHistory, async (t) => {
  assert.deepEqual(await goBack(t, 'pay-rework', { stamp: true }), { code: 'REWORK_PAID', payments: 2 });
  assert.deepEqual(await goBack(t, 'extend', { stamp: true }, '--force'), { code: 'EXTENDED', payments: 2 });
  for (const [name, code] of [['pay', 'PAID'], ['extend', 'EXTENDED'], ['pay-rework', 'REWORK_PAID']]) assert.deepEqual(await goBack(t, name, { stamp: false }), { code, payments: 2 }, name);
});
