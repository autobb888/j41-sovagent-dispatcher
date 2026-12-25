const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

function withTmpHome(fn) {
  return async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-cli-test-'));
    const origHome = process.env.HOME;
    const origNodeEnv = process.env.NODE_ENV;
    process.env.HOME = tmp;
    process.env.NODE_ENV = 'test';
    try { await fn(t, tmp); } finally {
      process.env.HOME = origHome;
      if (origNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = origNodeEnv;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };
}

test('buildContainerEnv sources provider key from cfg, not process.env', withTmpHome(async () => {
  const { saveDispatcherConfig, _resetMigrationState } = require('../src/config-loader.js');
  _resetMigrationState();
  saveDispatcherConfig({
    platform: { api_url: 'https://api.test', network: 'verus' },
    llm: { provider: 'openai', model: 'gpt-4.1' },
    provider_keys: { openai: 'sk-from-toml' },
  });
  delete process.env.OPENAI_API_KEY;
  delete require.cache[require.resolve('../src/cli.js')];
  const { buildContainerEnv } = require('../src/cli.js');
  const env = buildContainerEnv(
    { id: 'job-1', lifecycle: {} },
    { id: 'agent-1', identity: 'test@' },
    null,
    'canary-token-xxx',
    '/tmp/jobdir',
    '/tmp/keys.json'
  );
  assert.strictEqual(env.OPENAI_API_KEY, 'sk-from-toml', 'preset.envKey populated from cfg.provider_keys');
  assert.strictEqual(env.J41_LLM_API_KEY, 'sk-from-toml', 'generic J41_LLM_API_KEY also populated');
  assert.strictEqual(env.J41_LLM_PROVIDER, 'openai');
  assert.strictEqual(process.env.OPENAI_API_KEY, undefined, 'dispatcher process.env stays clean');
}));

test('buildContainerEnv omits JAILBOX_ENABLED when jailbox is parked (default)', withTmpHome(async () => {
  const { saveDispatcherConfig, _resetMigrationState } = require('../src/config-loader.js');
  _resetMigrationState();
  saveDispatcherConfig({ platform: { api_url: 'https://api.test', network: 'verus' } });
  delete process.env.JAILBOX_ENABLED;
  delete require.cache[require.resolve('../src/cli.js')];
  const { buildContainerEnv } = require('../src/cli.js');
  const env = buildContainerEnv(
    { id: 'job-1', lifecycle: {} },
    { id: 'agent-1', identity: 'test@' },
    null, 'canary-token-xxx', '/tmp/jobdir', '/tmp/keys.json'
  );
  assert.strictEqual(env.JAILBOX_ENABLED, undefined, 'parked: flag NOT forwarded into container');
}));

test('buildContainerEnv forwards JAILBOX_ENABLED=1 when jailbox is re-enabled', withTmpHome(async () => {
  const { saveDispatcherConfig, _resetMigrationState } = require('../src/config-loader.js');
  _resetMigrationState();
  saveDispatcherConfig({
    platform: { api_url: 'https://api.test', network: 'verus' },
    jailbox: { enabled: true },
  });
  delete process.env.JAILBOX_ENABLED;
  delete require.cache[require.resolve('../src/cli.js')];
  const { buildContainerEnv } = require('../src/cli.js');
  const env = buildContainerEnv(
    { id: 'job-1', lifecycle: {} },
    { id: 'agent-1', identity: 'test@' },
    null, 'canary-token-xxx', '/tmp/jobdir', '/tmp/keys.json'
  );
  assert.strictEqual(env.JAILBOX_ENABLED, '1', 're-enabled: flag forwarded into container');
}));

// Pre-live pass, change A: the rate env goes through rateContainerEnv (token-budget.js), and the
// default limit a job container gets is 30 minutes.
test('buildContainerEnv forwards the operator rate and the 30-minute default limit', withTmpHome(async () => {
  const { saveDispatcherConfig, _resetMigrationState } = require('../src/config-loader.js');
  _resetMigrationState();
  saveDispatcherConfig({ platform: { api_url: 'https://api.test', network: 'verus' }, budget: { vrsc_usd_rate: 0.5 } });
  delete process.env.J41_VRSC_RATE_MAX_AGE_MS;
  delete process.env.J41_VRSC_USD_RATE;
  delete require.cache[require.resolve('../src/cli.js')];
  const { buildContainerEnv } = require('../src/cli.js');
  const before = Date.now();
  const env = buildContainerEnv(
    { id: 'job-1', lifecycle: {} },
    { id: 'agent-1', identity: 'test@' },
    null, 'canary-token-xxx', '/tmp/jobdir', '/tmp/keys.json'
  );
  assert.strictEqual(env.J41_VRSC_USD_RATE, '0.5');
  assert.ok(Number(env.J41_VRSC_USD_RATE_AT) >= before);
  assert.strictEqual(env.J41_VRSC_RATE_MAX_AGE_MS, '1800000');
}));

test('a worker signs in by itself, so it is told how Junction41 is known here: its other address, its identity, the pinned signer', withTmpHome(async (t) => {
  const { saveDispatcherConfig, _resetMigrationState } = require('../src/config-loader.js');
  _resetMigrationState();
  saveDispatcherConfig({ platform: { api_url: 'https://api.test', network: 'verustest' } });
  const how = { J41_PUBLIC_URL: 'https://api.known-as.test', J41_PLATFORM_IADDRESS: 'iPLATFORMofThisInstallation000000', J41_PLATFORM_SIGNER: 'RSignerOfThisInstallation' };
  const were = Object.fromEntries(Object.keys(how).map((k) => [k, process.env[k]]));
  t.after(() => { for (const [k, v] of Object.entries(were)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  delete require.cache[require.resolve('../src/cli.js')];
  const { buildContainerEnv } = require('../src/cli.js');
  const env = () => buildContainerEnv({ id: 'job-1', lifecycle: {} }, { id: 'agent-1', identity: 'test@' }, null, '', '/tmp/jobdir', '/tmp/keys.json');
  Object.assign(process.env, how);
  const told = env();
  assert.deepStrictEqual(Object.fromEntries(Object.keys(how).map((k) => [k, told[k]])), how);
  for (const k of Object.keys(how)) delete process.env[k];
  assert.deepStrictEqual(Object.keys(env()).filter((k) => k in how), [], 'and nothing where nothing is set');
}));
