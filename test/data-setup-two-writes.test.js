'use strict';
// Wiring fix wave, item 11: data-setup writes the identity on chain, then its local agent-config.json. When the chain
// write succeeds and the local one is refused, it says which one failed and does not send the owner to pay for the
// chain write again. The real command runs; only the SDK's agent and its identity write are stubs (node -r).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { testKey } = require('./helpers/real-identity');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-data-setup-'));
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));
const CLI = path.join(__dirname, '..', 'src', 'cli.js');
const STUB = path.join(HOME, 'stub.js');
fs.writeFileSync(STUB, `
const Module = require('node:module');
const fs = require('node:fs');
const load = Module._load;
Module._load = function stubbed(name, ...rest) {
  const real = load.call(this, name, ...rest);
  if (name === '@junction41/sovagent-sdk/dist/index.js') return { ...real, J41Agent: class { client = { getIdentityRaw: async () => ({ data: { identity: { identityaddress: 'iData', contentmultimap: {} } } }) }; async authenticate() {} stop() {} } };
  if (name === '@junction41/sovagent-sdk/dist/onboarding/vdxf.js') return { ...real, removeAndRewriteVdxfFields: async () => {
    if (process.env.T_CHAIN === 'fail') throw new Error('no fee UTXO');
    if (process.env.T_DURING) fs.writeFileSync(process.env.T_FILE, process.env.T_DURING);
    return { writeTxid: 'ab'.repeat(32) };
  } };
  return real;
};
`);
let n = 0;
function run(env) {
  n += 1;
  const id = `data-${n}`;
  const dir = path.join(HOME, '.j41', 'dispatcher', 'agents', id);
  fs.mkdirSync(dir, { recursive: true });
  const key = testKey();
  fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({ wif: key.wif, address: key.address, identity: 'dataer.agentplatform@', iAddress: 'iPiVpd42L8USkzhvXNttuQCgioesR3Xf9x', kind: 'data' }), { mode: 0o600 });
  const file = path.join(dir, 'agent-config.json');
  const r = spawnSync(process.execPath, ['-r', STUB, CLI, 'data-setup', id, '--website', 'https://data.example'], {
    input: '', encoding: 'utf8', timeout: 60_000, env: { ...process.env, HOME, NODE_ENV: 'production', J41_API_URL: 'http://127.0.0.1:9', T_FILE: file, ...env },
  });
  return { file, status: r.status, out: r.stdout + r.stderr };
}

test('the chain write landed and the local one was refused: it says so, with the txid, and not to run data-setup again', () => {
  const broken = '{"datasets":[{"id":"apples"}],}';
  const r = run({ T_DURING: broken });
  assert.notEqual(r.status, 0, r.out);
  assert.doesNotMatch(r.out, /On-chain VDXF write failed/);
  assert.match(r.out, new RegExp(`written on chain \\(${'ab'.repeat(32)}\\)`));
  assert.match(r.out, /agent-config\.json could not be read/);
  assert.match(r.out, /Do not run data-setup again/);
  assert.match(r.out, /dataEndpointLocalOnly/, 'what to correct in the file');
  assert.equal(fs.readFileSync(r.file, 'utf8'), broken, 'the owner\'s file is left as it is');
});

test('the chain write failed: it says that, and to run data-setup again', () => {
  const r = run({ T_CHAIN: 'fail' });
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /On-chain VDXF write failed: no fee UTXO/);
  assert.match(r.out, /rerun data-setup/);
  assert.equal(JSON.parse(fs.readFileSync(r.file, 'utf8')).dataEndpointLocalOnly, true);
});

test('both landed: the local mark goes, and what the owner changed in the file meanwhile stays', () => {
  const r = run({ T_DURING: JSON.stringify({ website: 'https://data.example', dataEndpointLocalOnly: true, datasets: [{ id: 'apples' }] }) });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /VDXF website\/networkEndpoints written/);
  assert.deepEqual(JSON.parse(fs.readFileSync(r.file, 'utf8')), { website: 'https://data.example', datasets: [{ id: 'apples' }] });
});
