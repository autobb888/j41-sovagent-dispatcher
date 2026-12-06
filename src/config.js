/**
 * Runtime config helper — reads/writes ~/.j41/dispatcher/config.json
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const DISPATCHER_DIR = path.join(os.homedir(), '.j41', 'dispatcher');
const CONFIG_PATH = path.join(DISPATCHER_DIR, 'config.json');
const ACTIVE_JOBS_PATH = path.join(DISPATCHER_DIR, 'active-jobs.json');
const REACTIVATION_QUEUE_PATH = path.join(DISPATCHER_DIR, 'reactivation-queue.json');
const LEASES_PATH = path.join(DISPATCHER_DIR, 'leases.json');
const RENTAL_SECRETS_PATH = path.join(DISPATCHER_DIR, 'rental-secrets.json');

const DEFAULTS = {
  runtime: 'docker',
  jobTimeoutMin: 60,
  // Extension auto-approve thresholds
  extensionAutoApprove: true,
  extensionMaxCpuPercent: 80,   // reject if load avg > this % of cores
  extensionMinFreeMB: 512,      // reject if free RAM below this
  drainTimeoutMin: null,  // default: 2 * jobTimeoutMin, null = auto-calculate
};

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) };
    }
  } catch {
    // corrupted — return defaults
  }
  return { ...DEFAULTS };
}

function saveConfig(obj) {
  fs.mkdirSync(DISPATCHER_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(obj, null, 2), { mode: 0o600 });
}

/**
 * Read-path runtime. Only the exact string "local" (any case) is local;
 * everything else — missing, unknown, "Docker" — is docker.
 */
function resolveRuntime(value) {
  return String(value == null ? '' : value).toLowerCase() === 'local' ? 'local' : 'docker';
}

/**
 * Write-path runtime. Persist only docker|local (case-insensitive, canonical
 * lowercase). Anything else is rejected so we never store a value getRuntime
 * would silently reinterpret.
 */
function persistableRuntime(value) {
  const r = String(value == null ? '' : value).toLowerCase();
  return r === 'docker' || r === 'local' ? r : null;
}

function getRuntime() {
  return resolveRuntime(loadConfig().runtime);
}

function persistActiveJobs(activeMap) {
  const jobs = {};
  for (const [jobId, active] of activeMap) {
    jobs[jobId] = {
      agentId: active.agentId,
      pid: active.pid || null,
      startedAt: active.startedAt,
      // Crash recovery fields
      jobAmount: active.jobAmount || null,
      buyerPayAddress: active.buyerPayAddress || null,
      buyerVerusId: active.buyerVerusId || null,
      currency: active.currency || null,
      agentInfoId: active.agentInfoId || null,
      reworkCount: active.reworkCount || 0,
    };
  }
  try {
    // Atomic write: this is the crash-recovery refund input. A torn bare write →
    // loadActiveJobs absorbs it as {} → handleCrashRecovery sees zero orphans →
    // NO refunds for jobs in-flight at the crash. tmp→rename (same pattern as
    // persistReactivationQueue below) makes the replace atomic. mkdirSync mirrors
    // persistReactivationQueue too — the prior bare write assumed the dir existed.
    fs.mkdirSync(DISPATCHER_DIR, { recursive: true });
    const tmp = ACTIVE_JOBS_PATH + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(jobs, null, 2));
    fs.renameSync(tmp, ACTIVE_JOBS_PATH);
  } catch (e) {
    console.error(`[config] Failed to persist active jobs: ${e.message}`);
  }
}

function loadActiveJobs() {
  try {
    if (fs.existsSync(ACTIVE_JOBS_PATH)) {
      return JSON.parse(fs.readFileSync(ACTIVE_JOBS_PATH, 'utf8'));
    }
  } catch {
    // corrupted
  }
  return {};
}

function persistReactivationQueue(arr) {
  try {
    fs.mkdirSync(DISPATCHER_DIR, { recursive: true });
    const tmp = REACTIVATION_QUEUE_PATH + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(arr || [], null, 2));
    fs.renameSync(tmp, REACTIVATION_QUEUE_PATH); // atomic replace
  } catch (e) {
    console.error(`[config] Failed to persist reactivation queue: ${e.message}`);
  }
}

function loadReactivationQueue() {
  try {
    if (!fs.existsSync(REACTIVATION_QUEUE_PATH)) return [];
    const raw = JSON.parse(fs.readFileSync(REACTIVATION_QUEUE_PATH, 'utf-8'));
    return Array.isArray(raw) ? raw : [];
  } catch (e) {
    console.error(`[config] Failed to load reactivation queue (starting empty): ${e.message}`);
    return [];
  }
}

// S5 — compute leases. The lease file is the source of truth for crash-recovery
// release: a leaked lease is capacity (and eventually money) burning, so the write
// is atomic tmp→rename like the other financial-adjacent state above.
// SSH secrets (password / privateKey) are redacted on disk — crash recovery only
// needs containerId / instanceId / jobId / expiresAt.
function redactLeaseSecrets(lease) {
  if (!lease || typeof lease !== 'object') return lease;
  const out = { ...lease };
  if (lease.ssh && typeof lease.ssh === 'object') {
    out.ssh = { ...lease.ssh };
    delete out.ssh.password;
    delete out.ssh.privateKey;
  }
  if (lease.meta && typeof lease.meta === 'object') {
    out.meta = { ...lease.meta };
    delete out.meta.password;
    delete out.meta.sshPrivateKey;
  }
  return out;
}

// Round 4 (I-1b): answers true when the lease file was written, false when it was not. A caller
// that must know the lease reached the disk (a rental's `ready` write, before any credential
// leaves) checks it; nothing is thrown.
function persistLeases(leaseMap) {
  try {
    fs.mkdirSync(DISPATCHER_DIR, { recursive: true, mode: 0o700 });
    const raw = leaseMap instanceof Map ? Object.fromEntries(leaseMap) : (leaseMap || {});
    const obj = {};
    for (const [k, v] of Object.entries(raw)) {
      obj[k] = redactLeaseSecrets(v);
    }
    const tmp = LEASES_PATH + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, LEASES_PATH); // atomic replace
    fs.chmodSync(LEASES_PATH, 0o600); // umask can mask writeFileSync mode
    return true;
  } catch (e) {
    console.error(`[config] Failed to persist leases: ${e.message}`);
    return false;
  }
}

// Round 4 (I-1a): the lease file, and whether it could be read at all.
//  - no file: a fresh install, no leases ({ leases: {}, unreadable: false });
//  - a file that cannot be read, is not JSON, or is not a JSON object: UNREADABLE. The leases it
//    held are not known, so the caller must not act as if there were none (a running, paid
//    rental's jail would look like a jail no lease knows).
function readLeaseFile() {
  let raw;
  try {
    raw = fs.readFileSync(LEASES_PATH, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return { leases: {}, unreadable: false };
    return { leases: {}, unreadable: true, error: (e && e.message) || String(e) };
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch (e) {
    return { leases: {}, unreadable: true, error: `not valid JSON (${(e && e.message) || e})` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { leases: {}, unreadable: true, error: 'not a JSON object' };
  }
  return { leases: parsed, unreadable: false };
}

function loadLeases() {
  return readLeaseFile().leases;
}

function loadRentalSecretsFile() {
  try {
    if (!fs.existsSync(RENTAL_SECRETS_PATH)) return {};
    const rec = JSON.parse(fs.readFileSync(RENTAL_SECRETS_PATH, 'utf8'));
    return rec && typeof rec === 'object' ? rec : {};
  } catch {
    return {};
  }
}

function persistRentalSshSecret(jobId, ssh) {
  if (!jobId || !ssh || typeof ssh !== 'object') return;
  const key = ssh.privateKey != null && String(ssh.privateKey).length > 0;
  const pw = ssh.password != null && String(ssh.password).length > 0;
  if (!key && !pw) return;
  try {
    fs.mkdirSync(DISPATCHER_DIR, { recursive: true, mode: 0o700 });
    const rec = loadRentalSecretsFile();
    rec[jobId] = {
      user: ssh.user || 'renter',
      privateKey: key ? ssh.privateKey : undefined,
      password: pw ? ssh.password : undefined,
    };
    const tmp = `${RENTAL_SECRETS_PATH}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(rec, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, RENTAL_SECRETS_PATH);
    fs.chmodSync(RENTAL_SECRETS_PATH, 0o600);
  } catch (e) {
    console.error(`[config] Failed to persist rental SSH secret: ${e.message}`);
  }
}

function loadRentalSshSecret(jobId) {
  if (!jobId) return null;
  const rec = loadRentalSecretsFile()[jobId];
  return rec && typeof rec === 'object' ? rec : null;
}

function clearRentalSshSecret(jobId) {
  if (!jobId) return;
  try {
    const rec = loadRentalSecretsFile();
    if (!(jobId in rec)) return;
    delete rec[jobId];
    if (Object.keys(rec).length === 0) {
      try { fs.unlinkSync(RENTAL_SECRETS_PATH); } catch { /* gone */ }
      return;
    }
    const tmp = `${RENTAL_SECRETS_PATH}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(rec, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, RENTAL_SECRETS_PATH);
    fs.chmodSync(RENTAL_SECRETS_PATH, 0o600);
  } catch (e) {
    console.error(`[config] Failed to clear rental SSH secret: ${e.message}`);
  }
}

module.exports = {
  CONFIG_PATH,
  ACTIVE_JOBS_PATH,
  REACTIVATION_QUEUE_PATH,
  LEASES_PATH,
  loadConfig,
  saveConfig,
  getRuntime,
  resolveRuntime,
  persistableRuntime,
  persistActiveJobs,
  loadActiveJobs,
  persistReactivationQueue,
  loadReactivationQueue,
  persistLeases,
  loadLeases,
  readLeaseFile,
  redactLeaseSecrets,
  persistRentalSshSecret,
  loadRentalSshSecret,
  clearRentalSshSecret,
  RENTAL_SECRETS_PATH,
};
