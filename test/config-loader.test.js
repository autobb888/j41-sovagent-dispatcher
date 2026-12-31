const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

function withTmpHome(fn) {
  return async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-cfg-'));
    const origHome = process.env.HOME;
    process.env.HOME = tmp;
    try { await fn(t, tmp); } finally {
      process.env.HOME = origHome;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };
}

test('loadDispatcherConfig returns defaults when file missing', withTmpHome(async () => {
  const { loadDispatcherConfig } = require('../src/config-loader.js');
  const cfg = loadDispatcherConfig({ skipMigration: true });
  assert.strictEqual(cfg.platform.api_url, 'https://api.junction41.io');
  assert.strictEqual(cfg.platform.network, 'verustest');
  assert.strictEqual(cfg.runtime.health_port, 9842);
  assert.strictEqual(cfg.logging.level, 'info');
}));

test('env vars override TOML values', withTmpHome(async () => {
  const { loadDispatcherConfig } = require('../src/config-loader.js');
  process.env.J41_API_URL = 'https://staging.example';
  process.env.J41_NETWORK = 'verus';
  process.env.J41_KEEP_CONTAINERS = '1';
  try {
    const cfg = loadDispatcherConfig({ skipMigration: true });
    assert.strictEqual(cfg.platform.api_url, 'https://staging.example');
    assert.strictEqual(cfg.platform.network, 'verus');
    assert.strictEqual(cfg.runtime.keep_containers, true);
  } finally {
    delete process.env.J41_API_URL;
    delete process.env.J41_NETWORK;
    delete process.env.J41_KEEP_CONTAINERS;
  }
}));

test('saveDispatcherConfig writes 0600 + round-trips', withTmpHome(async (t, tmp) => {
  const { loadDispatcherConfig, saveDispatcherConfig, CONFIG_FILE } = require('../src/config-loader.js');
  saveDispatcherConfig({ platform: { network: 'verus' }, llm: { provider: 'groq' } });
  const stat = fs.statSync(CONFIG_FILE());
  assert.strictEqual(stat.mode & 0o777, 0o600);
  const cfg = loadDispatcherConfig({ skipMigration: true });
  assert.strictEqual(cfg.platform.network, 'verus');
  assert.strictEqual(cfg.llm.provider, 'groq');
  // Defaults still present for unmodified keys:
  assert.strictEqual(cfg.platform.api_url, 'https://api.junction41.io');
}));

test('migrateLegacyEnv reads install-dir .env into config.toml', withTmpHome(async (t, tmp) => {
  const { migrateLegacyEnv, loadDispatcherConfig, CONFIG_FILE } = require('../src/config-loader.js');
  // Stage a fake .env in a sandbox install dir
  const fakeRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-repo-'));
  const envFile = path.join(fakeRepoDir, '.env');
  fs.writeFileSync(envFile,
    `J41_API_URL=https://staging.example\n` +
    `J41_NETWORK=verus\n` +
    `J41_LLM_PROVIDER=groq\n` +
    `OPENAI_API_KEY=sk-test-1234\n` +
    `# a comment\n`
  );
  const result = migrateLegacyEnv({ envFile });
  assert.ok(result.migrated);
  assert.ok(fs.existsSync(CONFIG_FILE()));
  const cfg = loadDispatcherConfig({ skipMigration: true });
  assert.strictEqual(cfg.platform.api_url, 'https://staging.example');
  assert.strictEqual(cfg.platform.network, 'verus');
  assert.strictEqual(cfg.llm.provider, 'groq');
  assert.strictEqual(cfg.provider_keys.openai, 'sk-test-1234');
  // Banner added to .env
  const after = fs.readFileSync(envFile, 'utf8');
  assert.ok(after.startsWith('# MIGRATED'));
  fs.rmSync(fakeRepoDir, { recursive: true, force: true });
}));

test('loadDispatcherConfig auto-runs migration on first call', withTmpHome(async (t, tmp) => {
  const { loadDispatcherConfig, _resetMigrationState } = require('../src/config-loader.js');
  _resetMigrationState();
  const fakeRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-repo-'));
  fs.writeFileSync(path.join(fakeRepoDir, '.env'), 'J41_NETWORK=verus\n');
  const cfg = loadDispatcherConfig({ legacyEnvFile: path.join(fakeRepoDir, '.env') });
  assert.strictEqual(cfg.platform.network, 'verus');
  fs.rmSync(fakeRepoDir, { recursive: true, force: true });
}));

test('migrateLegacyEnv merges into existing config.toml without overwriting', withTmpHome(async (t, tmp) => {
  const { migrateLegacyEnv, saveDispatcherConfig, loadDispatcherConfig, _resetMigrationState } = require('../src/config-loader.js');
  _resetMigrationState();
  // Operator already has config.toml with a custom api_url
  saveDispatcherConfig({ platform: { api_url: 'https://existing.example' } });
  // .env contains a different api_url AND a provider key the operator hasn't set yet
  const fakeRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-repo-'));
  const envFile = path.join(fakeRepoDir, '.env');
  fs.writeFileSync(envFile,
    `J41_API_URL=https://from-env.example\nOPENAI_API_KEY=sk-from-env\n`
  );
  migrateLegacyEnv({ envFile });
  const cfg = loadDispatcherConfig({ skipMigration: true });
  // existing wins
  assert.strictEqual(cfg.platform.api_url, 'https://existing.example');
  // new key gets pulled in
  assert.strictEqual(cfg.provider_keys.openai, 'sk-from-env');
  fs.rmSync(fakeRepoDir, { recursive: true, force: true });
}));

test('loadDispatcherConfig caches within TTL; saveDispatcherConfig invalidates', withTmpHome(async () => {
  const { loadDispatcherConfig, saveDispatcherConfig, invalidateConfigCache, _resetMigrationState } = require('../src/config-loader.js');
  _resetMigrationState();
  invalidateConfigCache();
  // First (no-opts) load primes the cache
  const a = loadDispatcherConfig();
  // Mutate disk directly behind the cache's back; cached load should NOT see it
  saveDispatcherConfig({ platform: { network: 'verus' } });
  // saveDispatcherConfig invalidated the cache, so next load reflects the write
  const b = loadDispatcherConfig();
  assert.strictEqual(b.platform.network, 'verus');
  // A second immediate load should be cache-served (same reference)
  const c = loadDispatcherConfig();
  assert.strictEqual(c, b, 'second call within TTL returns cached object');
  // Initial load returned defaults, post-save load reflects the change
  assert.strictEqual(a.platform.network, 'verustest');
}));

test('opts-bearing loadDispatcherConfig bypasses cache', withTmpHome(async () => {
  const { loadDispatcherConfig, saveDispatcherConfig, invalidateConfigCache, _resetMigrationState } = require('../src/config-loader.js');
  _resetMigrationState();
  invalidateConfigCache();
  saveDispatcherConfig({ platform: { network: 'verus' } });
  // No-opts call populates cache
  const cached = loadDispatcherConfig();
  assert.strictEqual(cached.platform.network, 'verus');
  // skipMigration:true is opts → bypass cache; verify it still reads disk fresh
  const fresh = loadDispatcherConfig({ skipMigration: true });
  assert.strictEqual(fresh.platform.network, 'verus');
  // Different object (not cache-served)
  assert.notStrictEqual(fresh, cached);
}));

test('migrateLegacyEnv refuses to banner real .env when HOME is /tmp-sandboxed', withTmpHome(async (t, tmp) => {
  const { migrateLegacyEnv, _resetMigrationState } = require('../src/config-loader.js');
  _resetMigrationState();
  // Stage a "real" install-dir .env that we DO NOT want bannered
  const fakeRealRepo = fs.mkdtempSync(path.join('/var', 'tmp', 'j41-')).replace('/var/tmp/', '/home/realuser-mock/');
  // Can't actually write under /home/realuser-mock — use a sibling tmpdir but treat it as the
  // "real" install dir by NOT passing it as opts.envFile (so the default code path defaults to
  // path.resolve(__dirname, '..', '.env') — which is the actual repo .env). The guard fires
  // because HOME is /tmp-sandboxed.
  const result = migrateLegacyEnv();  // no opts → falls through to default install-dir .env
  // Expected: refused with reason 'sandboxed-home' (or no-op return). MUST NOT touch real .env.
  assert.strictEqual(result.migrated, false);
  assert.strictEqual(result.reason, 'sandboxed-home');
}));

test('extended schema sections load with defaults', withTmpHome(async () => {
  const { loadDispatcherConfig, _resetMigrationState, invalidateConfigCache } = require('../src/config-loader.js');
  _resetMigrationState();
  invalidateConfigCache();
  const cfg = loadDispatcherConfig({ skipMigration: true });
  assert.strictEqual(cfg.proxy.upstream_timeout_ms, 120000);
  assert.strictEqual(cfg.proxy.default_max_tokens, 512);
  assert.strictEqual(cfg.proxy.estimated_input_tokens, 4000);
  assert.strictEqual(cfg.proxy.estimated_output_tokens, 2000);
  assert.strictEqual(cfg.proxy.suggested_topup_vrsc, undefined);
  assert.strictEqual(cfg.deposit, undefined);
  assert.strictEqual(cfg.health.poll_interval_ms, 60000);
  assert.strictEqual(cfg.webhook.max_body_bytes, 1048576);
  assert.strictEqual(cfg.retry.rate_limit_backoff_multiplier, 3);
}));

test('an old [deposit] table still loads', withTmpHome(async (t, tmp) => {
  const { loadDispatcherConfig, invalidateConfigCache } = require('../src/config-loader.js');
  invalidateConfigCache();
  const dir = path.join(tmp, '.j41', 'dispatcher');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.toml'), '[deposit]\npoll_interval_ms = 60000\n');
  const cfg = loadDispatcherConfig({ skipMigration: true });
  assert.strictEqual(cfg.deposit.poll_interval_ms, 60000);
  assert.deepEqual([cfg.proxy.max_inflight_per_buyer, cfg.proxy.rate_limit_rps, cfg.proxy.max_output_tokens_cap], [0, 0, 0], 'no limit of ours');
}));

test('owner round: contracts.public_reviews defaults to true; config.toml turns it off', withTmpHome(async () => {
  const { loadDispatcherConfig } = require('../src/config-loader.js');
  assert.strictEqual(loadDispatcherConfig({ skipMigration: true }).contracts.public_reviews, true);
  const dir = path.join(os.homedir(), '.j41', 'dispatcher');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.toml'), '[contracts]\npublic_reviews = false\n');
  assert.strictEqual(loadDispatcherConfig({ skipMigration: true }).contracts.public_reviews, false);
}));

test('jailbox.enabled defaults to false (parked)', withTmpHome(async () => {
  const { loadDispatcherConfig } = require('../src/config-loader.js');
  const cfg = loadDispatcherConfig({ skipMigration: true });
  assert.strictEqual(cfg.jailbox.enabled, false);
}));

test('JAILBOX_ENABLED=1 re-enables jailbox via env override', withTmpHome(async () => {
  const { loadDispatcherConfig } = require('../src/config-loader.js');
  process.env.JAILBOX_ENABLED = '1';
  try {
    const cfg = loadDispatcherConfig({ skipMigration: true });
    assert.strictEqual(cfg.jailbox.enabled, true);
  } finally {
    delete process.env.JAILBOX_ENABLED;
  }
}));

test('saveDispatcherConfig recovers from a stale lock file', withTmpHome(async () => {
  const { saveDispatcherConfig, CONFIG_FILE, _resetMigrationState } = require('../src/config-loader.js');
  _resetMigrationState();
  const dir = path.dirname(CONFIG_FILE());
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockFile = CONFIG_FILE() + '.lock';
  fs.writeFileSync(lockFile, '99999');
  // Backdate it 60s so stale-lock cleanup fires
  const past = (Date.now() / 1000) - 60;
  fs.utimesSync(lockFile, past, past);
  // Should succeed (clears stale lock, takes lock, writes, releases)
  const result = saveDispatcherConfig({ platform: { network: 'verus' } });
  assert.ok(result.endsWith('config.toml'));
  // Lock file is gone after the write
  assert.strictEqual(fs.existsSync(lockFile), false);
}));

test('fileConfiguredNetwork reads the file and ignores J41_NETWORK env (no mainnet downgrade)', withTmpHome(async () => {
  const { fileConfiguredNetwork, loadDispatcherConfig, CONFIG_FILE, invalidateConfigCache } = require('../src/config-loader.js');
  fs.mkdirSync(path.dirname(CONFIG_FILE()), { recursive: true });
  fs.writeFileSync(CONFIG_FILE(), '[platform]\nnetwork = "verus"\n');
  process.env.J41_NETWORK = 'verustest';
  try {
    assert.strictEqual(fileConfiguredNetwork(), 'verus'); // file value, env ignored
    invalidateConfigCache();
    assert.strictEqual(loadDispatcherConfig({ skipMigration: true }).platform.network, 'verustest'); // legit env override still works for effective cfg
  } finally {
    delete process.env.J41_NETWORK;
  }
}));

test('runtime defaults include job-log knobs', withTmpHome(async () => {
  const { loadDispatcherConfig } = require('../src/config-loader.js');
  const cfg = loadDispatcherConfig({ skipMigration: true });
  assert.strictEqual(cfg.runtime.job_log_retention, 'errors');
  assert.strictEqual(cfg.runtime.job_log_max_bytes, 5242880);
  assert.strictEqual(cfg.runtime.job_log_max_retained, 50);
}));

test('J41_JOB_LOG_* env overrides apply with correct types', withTmpHome(async () => {
  const { loadDispatcherConfig } = require('../src/config-loader.js');
  process.env.J41_JOB_LOG_RETENTION = 'all';
  process.env.J41_JOB_LOG_MAX_BYTES = '1048576';
  process.env.J41_JOB_LOG_MAX_RETAINED = '10';
  try {
    const cfg = loadDispatcherConfig({ skipMigration: true });
    assert.strictEqual(cfg.runtime.job_log_retention, 'all');
    assert.strictEqual(cfg.runtime.job_log_max_bytes, 1048576);
    assert.strictEqual(typeof cfg.runtime.job_log_max_bytes, 'number');
    assert.strictEqual(cfg.runtime.job_log_max_retained, 10);
  } finally {
    delete process.env.J41_JOB_LOG_RETENTION;
    delete process.env.J41_JOB_LOG_MAX_BYTES;
    delete process.env.J41_JOB_LOG_MAX_RETAINED;
  }
}));

test('[platform] signer exports J41_PLATFORM_SIGNER into process.env', withTmpHome(async (t, tmp) => {
  const cfgDir = path.join(tmp, '.j41', 'dispatcher');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'config.toml'), '[platform]\nsigner = "RBgxQwD7mMLCfciTN68RjBQHsH68vcnUKb"\n');
  delete process.env.J41_PLATFORM_SIGNER;
  try {
    const { loadDispatcherConfig } = require('../src/config-loader.js');
    const cfg = loadDispatcherConfig({ skipMigration: true });
    assert.strictEqual(cfg.platform.signer, 'RBgxQwD7mMLCfciTN68RjBQHsH68vcnUKb');
    assert.strictEqual(process.env.J41_PLATFORM_SIGNER, 'RBgxQwD7mMLCfciTN68RjBQHsH68vcnUKb');
  } finally {
    delete process.env.J41_PLATFORM_SIGNER;
  }
}));

test('explicit J41_PLATFORM_SIGNER env wins over [platform] signer', withTmpHome(async (t, tmp) => {
  const cfgDir = path.join(tmp, '.j41', 'dispatcher');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'config.toml'), '[platform]\nsigner = "RfromConfig"\n');
  process.env.J41_PLATFORM_SIGNER = 'RfromEnv';
  try {
    const { loadDispatcherConfig } = require('../src/config-loader.js');
    loadDispatcherConfig({ skipMigration: true });
    assert.strictEqual(process.env.J41_PLATFORM_SIGNER, 'RfromEnv');
  } finally {
    delete process.env.J41_PLATFORM_SIGNER;
  }
}));

// ── P6: spend-policy approval mode is formalized (default = always) ──
test('spend_policy.approval defaults to "always" (every external send is owner-approved)', withTmpHome(async () => {
  const { loadDispatcherConfig } = require('../src/config-loader.js');
  const cfg = loadDispatcherConfig({ skipMigration: true });
  assert.strictEqual(cfg.spend_policy.approval, 'always');
}));

// ── Side task CS: [chain] rpc_url / rpc_user / rpc_password, the key check's second source ──
test('[chain] defaults to empty (testnet then uses its default node; mainnet has none)', withTmpHome(async () => {
  const { loadDispatcherConfig } = require('../src/config-loader.js');
  const { resolveChainRpc } = require('../src/chain-rpc.js');
  const cfg = loadDispatcherConfig({ skipMigration: true });
  assert.deepStrictEqual(cfg.chain, { rpc_url: '', rpc_user: '', rpc_password: '' });
  assert.strictEqual(resolveChainRpc(cfg).url, 'https://api.verustest.net');
}));

test('[chain] keys are read from config.toml and resolve to the source the dispatcher uses', withTmpHome(async (t, tmp) => {
  const cfgDir = path.join(tmp, '.j41', 'dispatcher');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'config.toml'),
    '[platform]\nnetwork = "verus"\n[chain]\nrpc_url = "http://127.0.0.1:27486"\nrpc_user = "u1"\nrpc_password = "p1"\n');
  const { loadDispatcherConfig } = require('../src/config-loader.js');
  const { resolveChainRpc } = require('../src/chain-rpc.js');
  const cfg = loadDispatcherConfig({ skipMigration: true });
  assert.deepStrictEqual(cfg.chain, { rpc_url: 'http://127.0.0.1:27486', rpc_user: 'u1', rpc_password: 'p1' });
  const r = resolveChainRpc(cfg);
  assert.strictEqual(r.state, 'configured');
  assert.strictEqual(r.network, 'verus');
  assert.strictEqual(r.user, 'u1');
}));

test('J41_CHAIN_RPC_URL / _USER / _PASSWORD override [chain]', withTmpHome(async (t, tmp) => {
  const cfgDir = path.join(tmp, '.j41', 'dispatcher');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'config.toml'), '[chain]\nrpc_url = "https://file.example"\nrpc_user = "fu"\nrpc_password = "fp"\n');
  process.env.J41_CHAIN_RPC_URL = 'http://127.0.0.1:18843';
  process.env.J41_CHAIN_RPC_USER = 'eu';
  process.env.J41_CHAIN_RPC_PASSWORD = 'ep';
  try {
    const { loadDispatcherConfig } = require('../src/config-loader.js');
    const cfg = loadDispatcherConfig({ skipMigration: true });
    assert.deepStrictEqual(cfg.chain, { rpc_url: 'http://127.0.0.1:18843', rpc_user: 'eu', rpc_password: 'ep' });
  } finally {
    delete process.env.J41_CHAIN_RPC_URL;
    delete process.env.J41_CHAIN_RPC_USER;
    delete process.env.J41_CHAIN_RPC_PASSWORD;
  }
}));
