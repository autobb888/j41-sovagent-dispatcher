'use strict';
/**
 * Every command and screen that writes on a sovagent's identity, run for real, signs with the key of that sovagent. Where a
 * write of test/helpers/write-scenes.js says the same, it sends the stored transaction, byte for byte.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const utxolib = require('@bitgo/utxo-lib');
const { VDXF_KEYS, makeSubDD } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { identityOfTx } = require('./helpers/real-identity');
const g = require('./helpers/signing-goldens');
const { homeOf, runWrites, writeWaits, WAITS } = require('./helpers/write-run');
const { HELD } = require('./helpers/write-scenes');

const stored = (kind) => g.readGoldens().writes.find((w) => w.kind === kind).sent[0];

/** Runs the driver (test/fixtures/write-driver.js) in a home of its own with the sovagent `a`; gives what was broadcast. */
async function run(t, args, { kind, env } = {}) {
  const { said, sent } = await runWrites(homeOf(t, kind), args, { env });
  assert.equal(sent.length, 1, `${args.join(' ')} sends one transaction\n${said}`);
  return sent[0];
}

/** Whose signature is on the coin that pays the fee. */
const signerOf = (hex) => {
  const [, publicKey] = utxolib.script.decompile(utxolib.Transaction.fromHex(hex, utxolib.networks.verustest).ins[0].script);
  return utxolib.ECPair.fromPublicKeyBuffer(publicKey, utxolib.networks.verustest).getAddress();
};
const textOf = (hex, key) => Buffer.from(identityOfTx(hex).contentmultimap[key][0], 'hex').toString('utf8');

const SAME = {
  'a listing': ['function', 'publishVdxf'],
  'a tally': ['function', 'checkPendingInbox'],
  'a price': ['service-price', 'a', 's-0', '--price', '2.25', '--turnaround', '2 hours', '--yes'],
  'a removal': ['service-remove', 'a', 'duskseek', '--yes'],
  terms: ['listing', 'terms', 'a', 'duskseek', '--modes', 'pass', '--terms', '30:20', '--capacity', '10/8', '--daily-units', '100000', '--tokenizer', 'j41-utf8-4', '--yes'],
  'a pause': ['deactivate', 'a', '--yes'],
  'profile fields, by the SDK': ['update-profile', 'a', '--profile-website', 'https://example.com'],
};
for (const [kind, args] of Object.entries(SAME)) {
  test(`${args.filter((a) => !['a', 'function'].includes(a)).slice(0, 2).join(' ')} sends the stored transaction`, async (t) => assert.equal(await run(t, args), stored(kind)));
}

test('deactivate-all, and the dashboard\'s screen, send what deactivate sends', async (t) => {
  assert.equal(await run(t, ['deactivate-all']), stored('a pause'));
  assert.equal(await run(t, ['screen', 'batchActivateScreen:off', JSON.stringify({ selectedIds: [['a']], onChain: [true], confirm: [true] })]), stored('a pause'));
});

const { status, services, profileWebsite, networkEndpoints, models } = VDXF_KEYS.agent;
/** All of it is off, so there is something to bring back. */
const OFF = { ...HELD, [status]: [makeSubDD(status, 'inactive')] };
const OTHERS = [
  { args: ['activate', 'a'], key: status, says: /active/, held: OFF },
  { args: ['activate-all'], key: status, says: /active/, held: OFF },
  { args: ['datasets', 'publish', 'a', '--yes'], kind: 'data', key: services, says: /"catalog":"[0-9a-f]{64}"/ },
  { args: ['data-setup', 'a', '--website', 'https://data.example.com'], kind: 'data', key: profileWebsite, says: /https:\/\/data\.example\.com/ },
  { args: ['tunnel-setup', 'a', '--http-host', 'proxy.example.com', '--ssh-host', 'gpu.example.com'], key: networkEndpoints, says: /https:\/\/proxy\.example\.com/ },
  { args: ['screen', 'configureServicesScreen', JSON.stringify({ agentId: ['a'], action: ['add_api', '__back'], apiName: ['Raw API'], apiUrl: ['https://api.example.com/v1'], model: ['llama'], inputRate: ['2'], outputRate: ['8'], modelPrice: ['5'], confirm: [true] })], key: models, says: /llama/ },
  { args: ['screen', 'apiEndpointSetupScreen', JSON.stringify({ agentId: ['a'], serverType: ['custom'], cont: [true], modelName: ['llama'], inputRate: ['2'], outputRate: ['8'], modelPrice: ['5'], tunChoice: ['custom'], customUrl: ['https://proxy.example.com'], confirm: [true] })], key: models, says: /llama/ },
];
for (const { args, kind, key, says, held } of OTHERS) {
  test(`${args.slice(0, 2).join(' ')} signs its write with the sovagent's key`, async (t) => {
    const hex = await run(t, args, { kind, env: held && { HELD: JSON.stringify(held) } });
    assert.equal(signerOf(hex), g.GOLDEN_ADDRESS);
    assert.match(textOf(hex, key), says);
  });
}

test('activate where everything is active already sends nothing and says so; right after deactivate it waits for that one\'s block, and names nothing that doesn\'t help', async (t) => {
  for (const args of [['activate', 'a'], ['activate-all']]) {
    const { code, said, sent } = await runWrites(homeOf(t), args);
    assert.deepEqual([code, sent], [0, []], said);
    assert.match(said, /It is active on its VerusID already, so nothing was written there, and it cost nothing\./);
  }
  const home = homeOf(t);
  const { code, said, sent } = await runWrites(home, ['activate', 'a'], { env: writeWaits(home) });
  assert.deepEqual([code, sent], [1, []], said);
  assert.match(said, WAITS);
  assert.match(said, /Once it is in a block, mostly within minutes: j41-dispatcher activate a\n/);
  assert.doesNotMatch(said, /--platform-only/);
});

test('while an earlier write waits for its block, no command and no screen writes beside it on a name of before either', async (t) => {
  const beside = [];
  const own = new Set(['a tally']); // the dispatcher's own writes wait for each other in another way (identity-lock.js)
  for (const { args, kind } of [...Object.entries(SAME).filter(([what]) => !own.has(what)).map(([, args]) => ({ args })), { args: ['sales-mode', 'a', 'invite'] }, ...OTHERS]) {
    const home = homeOf(t, kind);
    const { said, sent } = await runWrites(home, args, { env: writeWaits(home) });
    if (sent.length || !WAITS.test(said)) beside.push([args.slice(0, 2).join(' '), sent.length, said.slice(-500)]);
  }
  assert.deepEqual(beside, []);
});
