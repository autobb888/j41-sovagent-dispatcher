'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const TOML = require('@iarna/toml');
const { keyNameFor } = require('./executors/llm-presets.js');
const { doorNumber, doorSetting } = require('./junction41-rules.js');

const CONFIG_DIR = () => path.join(os.homedir(), '.j41', 'dispatcher');
const CONFIG_FILE = () => path.join(CONFIG_DIR(), 'config.toml');

const DEFAULTS = Object.freeze({
  platform: { api_url: 'https://api.junction41.io', network: 'verustest', signer: '', fee_address: '' },
  runtime: {
    max_concurrent: 0,
    keep_containers: false,
    require_finalize: false,
    skip_status_check: false,
    allow_local_upstream: false,
    health_port: 9842,
    control_api_port: 9843,
    webhook_url: '',
    behind_cloudflare: '',         // true/false; '' = as tunnel-setup and webhook_url say (caller-address.js)
    job_log_retention: 'errors',   // 'off' | 'errors' | 'all': while the hire goes on, or with keep_containers. Else the log goes with the hire's folder
    job_log_max_bytes: 5242880,    // 5 MB per output.log
    job_log_max_retained: 50,      // archived logs kept under jobs/_logs/
  },
  logging: { level: 'info', format: 'text' },
  executor: {
    type: 'local-llm', url: '', auth: '', timeout_ms: 60000,
    mcp_command: '', mcp_url: '', max_tool_rounds: 10,
  },
  llm: { provider: '', model: '', base_url: '', api_key: '' },
  provider_keys: {}, // by the provider's name: executors/llm-presets.js
  proxy: {
    // Kimi-K3 TTFB on integrate.api.nvidia.com is 68–91s. 90s aborted the Mac
    // pong at ~92s. trycloudflare origin is ~100s.
    upstream_timeout_ms: 120000,
    // Buyer CLI chat omits max_tokens. Kimi keeps thinking on, so 32 tokens
    // finish with reason "length" and the buyer sees a cut sentence. 512 is
    // enough for a short answer after that reasoning, and still bounded.
    default_max_tokens: 512,
    estimated_input_tokens: 4000,
    estimated_output_tokens: 2000,
    // Worst-case reservation (audit H3): the buyer is admitted only if their
    // balance covers the MAX they could consume — estimated_input + the larger
    // of estimated_output and the request's declared max_tokens. A malicious
    // huge max_tokens is bounded by this ceiling so it can't deny service by
    // demanding an absurd reservation; the actual settle refunds back down to
    // real usage.
    max_output_tokens_cap: 200000,
    // Per-buyer in-flight concurrency cap (audit H3): N concurrent requests
    // can't collectively over-commit a thin balance past the single-request
    // worst-case reservation. Exceeding this returns 429.
    max_inflight_per_buyer: 4,
    // NEW (2.1.14):
    rate_limit_rps: 10,             // tokens-per-second per buyer
    rate_limit_burst: 30,           // max bucket size per buyer
    rate_limit_max_buckets: 10000,  // LRU cap on # of distinct buyers tracked
    circuit_threshold: 3,           // consecutive_failures before circuit opens
    circuit_open_ms: 30000,         // how long the circuit stays open after tripping
  },
  // S1 — the job-poll interval. 0 = auto (max(60s, agents x 1s)). The README's only
  // scale guidance was "raise the interval or run a second dispatcher", and NEITHER
  // was possible: the interval was computed inline in cli.js with no config or env
  // path, and `start` SIGTERMs the PID in dispatcher.pid — so an operator following
  // the docs took their own fleet down.
  poll: { interval_ms: 0 },
  // The local door. `reviews`: a review that a program of yours writes waits for your yes ('ask'), or goes out at once ('send').
  // `open`: so many purchases of one program may be open at a time; `new_in_an_hour`: so many new ones of it are taken within an hour. The helpers of one
  // sovagent count as one program for what is open, and those of each of its hires by themselves for the hour (door/most.js). 0 means none.
  door: { reviews: doorSetting('reviews'), open: doorNumber('open'), new_in_an_hour: doorNumber('new-in-an-hour') },
  // Sovagents that are run here for their owners (hosting/). `host`: which of your own runs them, needed where you have several; `at_once`: hires that one
  // of them works on at the same time; `fees_from`: which of your own pays what they write on the chain.
  guests: { host: '', at_once: 2, fees_from: '' },
  // M3 — the outbound-money rate limit the README has always promised. These were
  // hardcoded constants attached to two functions with ZERO callers, so none of it
  // existed. Configurable because an operator draining a large approved backlog
  // (we have queued 20 at a time) legitimately needs to raise the hourly cap, and a
  // limit you cannot raise is a limit operators disable.
  refund_limits: {
    max_sends_per_job: 3,        // a refund is normally once; >1 means something retried
    max_value_multiplier: 1.1,   // total refunded per job vs the job price
    max_sends_per_hour: 10,      // of refunds, and as many payments beside them; fleet-wide; a pause, not a refusal — see attemptPendingRefund
    cooldown_ms: 30000,          // between two sends for the SAME job
  },
  // P6 — external-send approval mode. "always" (the default and today's behaviour)
  // means EVERY external send (a buyer refund) is owner-approved before it drains:
  // entries enter the refund ledger as pending_approval and only `approved` sends.
  // Formalization only — there is deliberately NO auto-approve path here; adding one
  // would introduce a new unattended send into the money path.
  spend_policy: { approval: 'always' },
  health: { poll_interval_ms: 60000 },
  webhook: { max_body_bytes: 1048576 },
  // The chat on a seller's own website (src/site). Which sites have one stands in sites.json, and there is none without it.
  // answers_at_once: for all sites together. embed_origin: whose page may show the chat there; '' = the one that Junction41 named for the site.
  site: { answers_at_once: require('./site/page/numbers').answersAtOnce, embed_origin: '' },
  retry: { rate_limit_backoff_multiplier: 3 },
  // Token budget enforcement (WP-D4). vrsc_usd_rate is USD per VRSC, set by
  // the operator (0 = unset). The host stamps the rate + a timestamp into
  // each job container's env; unset/stale rates fail closed in the container
  // (jobs run on fallback_token_budget; extensions are never auto-priced).
  budget: {
    vrsc_usd_rate: 0,
    rate_max_age_ms: 1800000,       // rate older than this counts as missing (30 min; was 24h)
    spend_fraction: 0.6,            // share of job value spendable on LLM cost
    fallback_token_budget: 50000,   // budget when rate/model can't price the job
    warning_percent: 80,            // budget % that triggers an extension ask
    extension_wait_ms: 600000,      // exhausted + unapproved this long → deliver partial
  },
  debug: { chat: false },
  // Owner round (1F): a buyer's end-of-contract reviews (measured numbers and its harness's rating) are public on the
  // seller's record, signed by the buyer's identity. On by default; false sends none (a review that comes due while
  // it is off is never sent later).
  contracts: { public_reviews: true },
  // Side task CS: the key check's second source (D5), a Verus node's JSON-RPC. Empty rpc_url on testnet means the public
  // testnet node (https://api.verustest.net); mainnet has no default (unset: every key check fails closed). https only,
  // except a loopback node (a local verusd with rpc_user/rpc_password). Checked by chain-rpc.js resolveChainRpc.
  chain: { rpc_url: '', rpc_user: '', rpc_password: '' },
  // Jailbox (legacy "workspace") — admitting an agent into the buyer's
  // environment. PARKED in favour of deliver-and-review (see JAILBOX_PARKED.md
  // and docs spec 2026-06-12-vdxf-v2-schema-design §3b). Default OFF: the
  // dispatcher refuses to start a jailbox session unless an operator explicitly
  // opts back in with JAILBOX_ENABLED=1. The audit-log / attestation machinery
  // is retained intact regardless of this flag.
  jailbox: { enabled: false },
  // S5 — compute-provider seam. enabled=false ⇒ byte-for-byte current behaviour.
  // `providers` is a passthrough map of [compute.providers.<name>] tables (deepMerge
  // carries the dynamic keys through), validated by compute-supply, not here — so an
  // operator adds a provider without a code change. max_usd_per_hour is the fleet
  // spend ceiling for paid provisioning (S6/Vast); 0 = no paid provisioning.
  compute: { enabled: false, default_provider: 'local', reconcile_ms: 60000, max_usd_per_hour: 0, providers: {} },
});

function deepClone(o) { return JSON.parse(JSON.stringify(o)); }

function deepMerge(base, over) {
  const out = deepClone(base);
  for (const [k, v] of Object.entries(over || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object') {
      out[k] = deepMerge(out[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

const ENV_OVERRIDES = [
  ['J41_API_URL',            'platform.api_url',         'string'],
  ['J41_NETWORK',            'platform.network',         'string'],
  ['J41_PLATFORM_FEE_ADDRESS', 'platform.fee_address',   'string'],
  ['J41_CHAIN_RPC_URL',      'chain.rpc_url',            'string'],
  ['J41_CHAIN_RPC_USER',     'chain.rpc_user',           'string'],
  ['J41_CHAIN_RPC_PASSWORD', 'chain.rpc_password',       'string'],
  ['J41_SIGNING_MODE',       'signing.mode',             'string'],
  ['J41_MAX_CONCURRENT',     'runtime.max_concurrent',   'int'],
  ['J41_KEEP_CONTAINERS',    'runtime.keep_containers',  'bool1'],
  ['J41_REQUIRE_FINALIZE',   'runtime.require_finalize', 'bool1'],
  ['J41_SKIP_STATUS_CHECK',  'runtime.skip_status_check','bool1'],
  ['J41_ALLOW_LOCAL_UPSTREAM','runtime.allow_local_upstream','bool1'],
  ['J41_PROXY_UPSTREAM_TIMEOUT','proxy.upstream_timeout_ms','int'],
  ['J41_PROXY_DEFAULT_MAX_TOKENS','proxy.default_max_tokens','int'],
  ['J41_PROXY_ESTIMATED_INPUT', 'proxy.estimated_input_tokens','int'],
  ['J41_PROXY_ESTIMATED_OUTPUT','proxy.estimated_output_tokens','int'],
  ['J41_PROXY_MAX_OUTPUT_TOKENS_CAP','proxy.max_output_tokens_cap','int'],
  ['J41_PROXY_MAX_INFLIGHT_PER_BUYER','proxy.max_inflight_per_buyer','int'],
  ['J41_PROXY_RATE_LIMIT_RPS',         'proxy.rate_limit_rps',         'int'],
  ['J41_PROXY_RATE_LIMIT_BURST',       'proxy.rate_limit_burst',       'int'],
  ['J41_PROXY_RATE_LIMIT_MAX_BUCKETS', 'proxy.rate_limit_max_buckets', 'int'],
  ['J41_PROXY_CIRCUIT_THRESHOLD',      'proxy.circuit_threshold',      'int'],
  ['J41_PROXY_CIRCUIT_OPEN_MS',        'proxy.circuit_open_ms',        'int'],
  ['J41_POLL_INTERVAL_MS',      'poll.interval_ms',         'int'],
  ['J41_REFUND_MAX_SENDS_PER_JOB',  'refund_limits.max_sends_per_job',   'int'],
  ['J41_REFUND_MAX_VALUE_MULT',     'refund_limits.max_value_multiplier','float'],
  ['J41_REFUND_MAX_SENDS_PER_HOUR', 'refund_limits.max_sends_per_hour',  'int'],
  ['J41_REFUND_COOLDOWN_MS',        'refund_limits.cooldown_ms',         'int'],
  ['J41_COMPUTE_ENABLED',          'compute.enabled',          'bool'],
  ['J41_COMPUTE_MAX_USD_PER_HOUR', 'compute.max_usd_per_hour', 'float'],
  ['J41_COMPUTE_RECONCILE_MS',     'compute.reconcile_ms',     'int'],
  // `bool` (not bool1) deliberately: this is default-ON, so J41_FEE_SWEEP=true
  // must not silently mean "disabled". See applyEnvOverrides.
  ['J41_FEE_SWEEP',            'fee_sweep.enabled',        'bool'],
  ['J41_FEE_SWEEP_FLOOR',      'fee_sweep.floor_writes',   'int'],
  // _MS suffix is load-bearing: the CLI flag --fee-sweep-interval takes MINUTES.
  // An unsuffixed env var named the same as the flag invites `=30` meaning
  // 30 minutes, which would land as 30ms and clamp to a 1-minute cadence —
  // 30x the intended getUtxos/auth traffic across the whole fleet.
  ['J41_FEE_SWEEP_INTERVAL_MS','fee_sweep.interval_ms',    'int'],
  ['J41_HEALTH_POLL_INTERVAL',  'health.poll_interval_ms',  'int'],
  ['J41_WEBHOOK_MAX_BODY',      'webhook.max_body_bytes',   'int'],
  ['J41_RATE_LIMIT_BACKOFF_MULTIPLIER','retry.rate_limit_backoff_multiplier','int'],
  ['J41_VRSC_USD_RATE',           'budget.vrsc_usd_rate',         'float'],
  ['J41_VRSC_RATE_MAX_AGE_MS',    'budget.rate_max_age_ms',       'int'],
  ['J41_BUDGET_SPEND_FRACTION',   'budget.spend_fraction',        'float'],
  ['J41_FALLBACK_TOKEN_BUDGET',   'budget.fallback_token_budget', 'int'],
  ['J41_BUDGET_WARNING_PERCENT',  'budget.warning_percent',       'int'],
  ['J41_BUDGET_EXTENSION_WAIT_MS','budget.extension_wait_ms',     'int'],
  ['J41_HEALTH_PORT',        'runtime.health_port',      'int'],
  ['J41_CONTROL_API_PORT',   'runtime.control_api_port', 'int'],
  ['J41_WEBHOOK_URL',        'runtime.webhook_url',      'string'],
  ['J41_BEHIND_CLOUDFLARE',  'runtime.behind_cloudflare', 'bool'],
  ['J41_JOB_LOG_RETENTION',    'runtime.job_log_retention',    'string'],
  ['J41_JOB_LOG_MAX_BYTES',    'runtime.job_log_max_bytes',    'int'],
  ['J41_JOB_LOG_MAX_RETAINED', 'runtime.job_log_max_retained', 'int'],
  ['J41_LOG_LEVEL',          'logging.level',            'string'],
  ['J41_LOG_FORMAT',         'logging.format',           'string'],
  ['J41_EXECUTOR',           'executor.type',            'string'],
  ['J41_EXECUTOR_URL',       'executor.url',             'string'],
  ['J41_EXECUTOR_AUTH',      'executor.auth',            'string'],
  ['J41_EXECUTOR_TIMEOUT',   'executor.timeout_ms',      'int'],
  ['J41_MCP_COMMAND',        'executor.mcp_command',     'string'],
  ['J41_MCP_URL',            'executor.mcp_url',         'string'],
  ['J41_MAX_TOOL_ROUNDS',    'executor.max_tool_rounds', 'int'],
  ['J41_LLM_PROVIDER',       'llm.provider',             'string'],
  ['J41_LLM_MODEL',          'llm.model',                'string'],
  ['J41_LLM_BASE_URL',       'llm.base_url',             'string'],
  ['J41_LLM_API_KEY',        'llm.api_key',              'string'],
  // J41_DEBUG_CHAT has a dual-read pattern by design: the dispatcher reads
  // it via cfg.debug.chat (here) to decide whether to inject J41_DEBUG_CHAT=1
  // into job containers (see buildContainerEnv in cli.js); job-agent.js then
  // reads process.env.J41_DEBUG_CHAT directly inside the container, since
  // process.env is the only Docker→process channel. Both reads are correct.
  ['J41_DEBUG_CHAT',         'debug.chat',               'bool1'],
  // Jailbox parked: default-off. Set JAILBOX_ENABLED=1 to re-enable the
  // "agent works inside the buyer's environment" sandbox. Like J41_DEBUG_CHAT,
  // this is read here via cfg.jailbox.enabled (dispatcher gate) AND forwarded
  // into the job-agent container env (buildContainerEnv) so the in-container
  // connectWorkspace() funnel honours it in Docker mode too.
  ['JAILBOX_ENABLED',        'jailbox.enabled',          'bool1'],
];

function setPath(obj, dotted, value) {
  const parts = dotted.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}

/** Before another general provider counts: the address in [llm] is that of the one before, and so is api_key, which goes on as its line. */
function leaveProvider({ llm, provider_keys: keys }, next) {
  const { provider, api_key: key } = llm;
  if (!next || !provider || next === provider) return;
  llm.base_url = '';
  if (!key || keys[provider]) return; // one beside its own line is for the others
  keys[provider] = key;
  llm.api_key = '';
}

function applyEnvOverrides(cfg) {
  leaveProvider(cfg, process.env.J41_LLM_PROVIDER);
  for (const [env, dotted, kind] of ENV_OVERRIDES) {
    const raw = process.env[env];
    if (raw === undefined || raw === '') continue;
    let v;
    if (kind === 'int') { v = parseInt(raw); if (Number.isNaN(v)) continue; }
    else if (kind === 'float') { v = parseFloat(raw); if (!Number.isFinite(v)) continue; }
    else if (kind === 'bool1') v = raw === '1';
    else if (kind === 'bool') {
      // Word-tolerant boolean, for DEFAULT-ON safety features. `bool1` treats
      // anything but '1' as false, so `J41_FEE_SWEEP=true` would SILENTLY DISABLE
      // the fee sweep — the intuitive "enable" value turning a money-safety
      // feature off. bool1 is fine for default-off opt-ins (failing to false is
      // safe there); it is not fine here.
      const s = String(raw).trim().toLowerCase();
      if (['1', 'true', 'yes', 'on', 'enabled'].includes(s)) v = true;
      else if (['0', 'false', 'no', 'off', 'disabled'].includes(s)) v = false;
      else {
        console.warn(`[Config] ${env}="${raw}" is not a recognised boolean — ignoring (expected true/false)`);
        continue;
      }
    }
    else v = raw;
    setPath(cfg, dotted, v);
  }
  return cfg;
}

function stripDefaults(cur, defaults) {
  const out = {};
  for (const [k, v] of Object.entries(cur)) {
    const dv = defaults[k];
    if (v && typeof v === 'object' && !Array.isArray(v) && dv && typeof dv === 'object') {
      const sub = stripDefaults(v, dv);
      if (Object.keys(sub).length > 0) out[k] = sub;
    } else if (!Object.is(v, dv)) {
      out[k] = v;
    }
  }
  return out;
}

// Sync sleep using Atomics.wait — used in the file-lock retry loop.
function sleepSync(ms) {
  const buf = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buf), 0, 0, ms);
}

// Advisory file lock around the read-modify-write cycle in saveDispatcherConfig.
// Two simultaneous dashboards racing a write could otherwise produce a torn
// merge (each reads the pre-write state, A's write lands, then B's write
// overwrites with B's view that doesn't include A's changes). The lock makes
// concurrent saves serial, so each one merges over the other's committed state.
// Stale-lock detection (>30s old) protects against a writer that crashed mid-save.
function withConfigLock(fn) {
  const lockFile = CONFIG_FILE() + '.lock';
  const dir = path.dirname(lockFile);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const STALE_MS = 30_000;
  const TIMEOUT_MS = 10_000;
  const start = Date.now();
  let fd;
  while (true) {
    try {
      fd = fs.openSync(lockFile, 'wx', 0o600);
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      // Stale lock cleanup
      try {
        const stat = fs.statSync(lockFile);
        if (Date.now() - stat.mtimeMs > STALE_MS) {
          try { fs.unlinkSync(lockFile); } catch {}
          continue;
        }
      } catch {}
      if (Date.now() - start > TIMEOUT_MS) {
        throw new Error(`config.toml lock timeout after ${TIMEOUT_MS}ms (${lockFile})`);
      }
      sleepSync(50);
    }
  }
  try {
    try { fs.writeSync(fd, String(process.pid)); } catch {}
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(lockFile); } catch {}
  }
}

/** What is in the file, for a change of it. One that can't be read stays as it is: written over, every setting in it would be gone. */
function readForChange(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw Object.assign(new Error(`${file} can't be read (${e.code}), so nothing was changed in it.`), { code: 'CONFIG_UNREADABLE' });
  }
  try { return TOML.parse(text); } catch (e) {
    throw Object.assign(new Error(`${file} isn't right${Number.isInteger(e.line) ? ` at line ${e.line + 1}` : ''}, so nothing was changed in it. Correct it first.`), { code: 'CONFIG_UNREADABLE' });
  }
}
function putConfig(file, doc) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, TOML.stringify(doc), { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch {}
  invalidateConfigCache();
  return file;
}

function saveDispatcherConfig(partial) {
  const file = CONFIG_FILE();
  return withConfigLock(() => {
    const now = deepMerge(DEFAULTS, readForChange(file));
    leaveProvider(now, partial.llm?.provider);
    const next = deepMerge(now, partial);
    // Strip default-equal keys to keep file readable:
    return putConfig(file, stripDefaults(next, DEFAULTS));
  });
}

/** `work(doc)` changes what stands in the file, and may take something out of it. When it throws, the file stays as it is. */
function editDispatcherConfig(work) {
  const file = CONFIG_FILE();
  return withConfigLock(() => {
    const doc = readForChange(file);
    work(doc);
    return putConfig(file, doc);
  });
}

// --- Migration helpers ---

const ENV_TO_TOML = Object.fromEntries(ENV_OVERRIDES.map(([env, dotted, kind]) => [env, { dotted, kind }]));

const MIGRATION_BANNER = [
  '# MIGRATED — values from this file have been moved to:',
  '#   ~/.j41/dispatcher/config.toml',
  '# This file is no longer read by the dispatcher and is safe to delete',
  '# after verifying config.toml has the expected values.',
  '#',
].join('\n');

function parseDotEnv(text) {
  const out = {};
  for (const line of text.split('\n')) {
    if (!line || line.trim().startsWith('#')) continue;
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["'](.*)["']$/, '$1');
  }
  return out;
}

// Like deepMerge, but `over` only writes keys that aren't already present
// (or are empty string) in `base`. Used so an existing config.toml wins.
function mergeMissingOnly(base, over) {
  const out = deepClone(base);
  for (const [k, v] of Object.entries(over || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = mergeMissingOnly(out[k] && typeof out[k] === 'object' ? out[k] : {}, v);
    } else if (out[k] === undefined || out[k] === '' || out[k] === null) {
      out[k] = v;
    }
  }
  return out;
}

// Detect a sandboxed HOME (test runs that override HOME=/tmp/...). In that mode,
// CONFIG_FILE() resolves under the sandbox but the default envFile resolves to
// the REAL install-dir .env. Without this guard, a sandboxed test could banner
// the real .env while writing config.toml to the sandbox — leaving the real
// dispatcher in a broken state (banner says migrated, but no config.toml exists
// in the real HOME). Refuse migration in that scenario unless the caller passes
// an explicit envFile (in which case they're testing the migration itself and
// know what they're doing).
function isSandboxedHome() {
  const home = os.homedir();
  return home.startsWith('/tmp/') || home.startsWith('/var/tmp/') || home.startsWith('/private/tmp/');
}

function migrateLegacyEnv(opts = {}) {
  const explicitEnvFile = !!opts.envFile;
  const envFile = opts.envFile || path.resolve(__dirname, '..', '.env');
  // Sandbox guard FIRST: if HOME is /tmp-rooted AND the caller did not supply
  // an explicit envFile, refuse default-path migration entirely. We must never
  // mutate the real install-dir .env from a sandboxed test HOME — whether or
  // not it currently exists — so this is checked before the existence
  // short-circuit, making the guard reliable regardless of the working tree.
  if (!explicitEnvFile && isSandboxedHome()) {
    return { migrated: false, reason: 'sandboxed-home' };
  }
  if (!fs.existsSync(envFile)) return { migrated: false, reason: 'no-env-file' };
  const text = fs.readFileSync(envFile, 'utf8');
  if (text.startsWith('# MIGRATED')) return { migrated: false, reason: 'already-migrated' };

  // Build the partial from .env contents
  const parsed = parseDotEnv(text);
  let existing = {};
  try { existing = TOML.parse(fs.readFileSync(CONFIG_FILE(), 'utf8')); } catch {}
  const provider = existing.llm?.provider || parsed.J41_LLM_PROVIDER;
  const partial = {};
  for (const [envName, val] of Object.entries(parsed)) {
    if (!val) continue;
    const map = ENV_TO_TOML[envName];
    const keyName = keyNameFor(envName, provider);
    if (map) {
      let v = val;
      if (map.kind === 'int') v = parseInt(val);
      else if (map.kind === 'bool1') v = val === '1' || val === 'true';
      setPath(partial, map.dotted, v);
    } else if (keyName) {
      setPath(partial, `provider_keys.${keyName}`, val);
    }
  }
  if (Object.keys(partial).length === 0) {
    fs.writeFileSync(envFile, MIGRATION_BANNER + '\n' + text);
    return { migrated: false, reason: 'no-recognized-keys' };
  }

  // If config.toml already exists, merge — but only fill gaps; don't overwrite
  // values the operator has already set in the new file.
  const merged = mergeMissingOnly(existing, partial);
  saveDispatcherConfig(merged);
  fs.writeFileSync(envFile, MIGRATION_BANNER + '\n' + text);
  return { migrated: true, target: CONFIG_FILE() };
}

let migrationAttempted = false;

function _resetMigrationState() { migrationAttempted = false; }

// In-process cache for hot-path readers (proxy-handler runs this per-request).
// 1s TTL is a deliberate compromise: short enough that an operator hand-editing
// config.toml sees changes within a second, long enough that a heavy proxy
// load isn't paying TOML-parse cost on every request. saveDispatcherConfig
// invalidates the cache automatically so dashboard writes are visible
// immediately. Tests pass opts to bypass cache entirely.
const CACHE_TTL_MS = 1000;
let _cachedConfig = null;
let _cachedAt = 0;

function invalidateConfigCache() { _cachedConfig = null; _cachedAt = 0; }

function loadDispatcherConfig(opts = {}) {
  const useCache = Object.keys(opts).length === 0;
  if (useCache && _cachedConfig && (Date.now() - _cachedAt) < CACHE_TTL_MS) {
    return _cachedConfig;
  }
  if (!opts.skipMigration && !migrationAttempted) {
    migrationAttempted = true;
    try { migrateLegacyEnv({ envFile: opts.legacyEnvFile }); } catch {}
  }
  const file = CONFIG_FILE();
  let onDisk = {};
  try { onDisk = TOML.parse(fs.readFileSync(file, 'utf8')); } catch {}
  const merged = deepMerge(DEFAULTS, onDisk);
  const result = applyEnvOverrides(merged);
  // Platform-signer trust anchor (signing-oracle #1): the SDK's witness
  // verification reads J41_PLATFORM_SIGNER from process.env. Persist it via
  // config ([platform] signer) so it survives restarts regardless of how the
  // dispatcher is launched. An explicit env var still wins (set only if unset).
  // The value is a public R-address, not a secret.
  if (result.platform && result.platform.signer && !process.env.J41_PLATFORM_SIGNER) {
    process.env.J41_PLATFORM_SIGNER = result.platform.signer;
  }
  if (useCache) {
    _cachedConfig = result;
    _cachedAt = Date.now();
  }
  return result;
}

/**
 * Read platform.network straight from the on-disk config file, BYPASSING env
 * overrides and defaults. Security-sensitive callers (the mainnet gate) use
 * this so J41_NETWORK env cannot downgrade a mainnet deployment to testnet.
 * @returns {string|null} the file's platform.network, or null if unset/unreadable
 */
function fileConfiguredNetwork() {
  try {
    const onDisk = TOML.parse(fs.readFileSync(CONFIG_FILE(), 'utf8'));
    return (onDisk && onDisk.platform && onDisk.platform.network) || null;
  } catch { return null; }
}

module.exports = { loadDispatcherConfig, saveDispatcherConfig, editDispatcherConfig, migrateLegacyEnv, invalidateConfigCache, CONFIG_FILE, _resetMigrationState, fileConfiguredNetwork };
