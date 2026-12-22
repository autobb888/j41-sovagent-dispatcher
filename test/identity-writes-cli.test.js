'use strict';
/**
 * Every command and screen that writes on a sovagent's identity, run for real, signs with the key of that sovagent. Where a
 * write of test/helpers/write-scenes.js says the same, it sends the stored transaction, byte for byte.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const utxolib = require('@bitgo/utxo-lib');
const { VDXF_KEYS } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { identityOfTx } = require('./helpers/real-identity');
const g = require('./helpers/signing-goldens');
const { ME } = require('./helpers/write-scenes');

const stored = (kind) => g.readGoldens().writes.find((w) => w.kind === kind).sent[0];
const ORCHARD = { id: 'orchard-2026', file: 'data/orchard.json', title: 'Orchard 2026', description: 'Apples of 2026.', edition: 1, fields: [{ name: 'name', type: 'string' }], price: { currency: 'VRSCTEST', amount: '0.5' } };

/** Runs the driver (test/fixtures/write-driver.js) in a home of its own with the sovagent `a`; gives what was broadcast. */
async function run(t, args, { kind = 'agent', env = {} } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'writes-cli-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, '.j41', 'dispatcher', 'agents', 'a');
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({ wif: g.goldenWif(), address: g.GOLDEN_ADDRESS, network: 'verustest', identity: 'golden.agentplatform@', iAddress: ME, kind }), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, ORCHARD.file), JSON.stringify({ items: [{ name: 'Elstar' }] }));
  if (kind === 'data') fs.writeFileSync(path.join(dir, 'agent-config.json'), JSON.stringify({ kind, datasets: [ORCHARD] }));
  const SENT = path.join(home, 'sent');
  fs.writeFileSync(SENT, '');
  const said = await new Promise((resolve) => {
    const child = execFile(process.execPath, ['--require', path.join(__dirname, 'helpers', 'no-network.js'), path.join(__dirname, 'fixtures', 'write-driver.js'), ...args], {
      timeout: 60_000,
      env: { ...process.env, HOME: home, SENT, NODE_ENV: '', J41_API_URL: 'http://127.0.0.1:9', J41_NETWORK: 'verustest', J41_CONTRACT_MODES: 'pass', J41_ACTIVATE_CONFIRM_MS: '0', ...env },
    }, (e, out, err) => resolve(`${e ? `${e.message}\n` : ''}${out}${err}`));
    child.stdin.end();
  });
  assert.equal(said.includes(g.goldenWif()), false, 'shows no key');
  const sent = fs.readFileSync(SENT, 'utf8').split('\n').filter(Boolean);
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
const OTHERS = [
  { args: ['activate', 'a'], key: status, says: /active/ },
  { args: ['activate-all'], key: status, says: /active/ },
  { args: ['datasets', 'publish', 'a', '--yes'], kind: 'data', key: services, says: /"catalog":"[0-9a-f]{64}"/ },
  { args: ['data-setup', 'a', '--website', 'https://data.example.com'], kind: 'data', key: profileWebsite, says: /https:\/\/data\.example\.com/ },
  { args: ['tunnel-setup', 'a', '--http-host', 'proxy.example.com', '--ssh-host', 'gpu.example.com'], key: networkEndpoints, says: /https:\/\/proxy\.example\.com/ },
  { args: ['screen', 'configureServicesScreen', JSON.stringify({ agentId: ['a'], action: ['add_api', '__back'], apiName: ['Raw API'], apiUrl: ['https://api.example.com/v1'], model: ['llama'], confirm: [true] })], key: models, says: /llama/ },
  { args: ['screen', 'apiEndpointSetupScreen', JSON.stringify({ agentId: ['a'], serverType: ['custom'], cont: [true], modelName: ['llama'], tunChoice: ['custom'], customUrl: ['https://proxy.example.com'], confirm: [true] })], key: models, says: /llama/ },
];
for (const { args, kind, key, says } of OTHERS) {
  test(`${args.slice(0, 2).join(' ')} signs its write with the sovagent's key`, async (t) => {
    const hex = await run(t, args, { kind });
    assert.equal(signerOf(hex), g.GOLDEN_ADDRESS);
    assert.match(textOf(hex, key), says);
  });
}
