'use strict';
/**
 * Mass-use doctor — single classifier for CLI `doctor`, `--json`, and the TUI.
 * Read-only. Never prints secrets. Never recommends `config --runtime local`.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { parseListingKind, kindFromIdentityName, sellsCatalog } = require('./listing-kind');
const { DEFAULT_FLOOR_WRITES } = require('./fee-tank');
const { jobImage } = require('./job-image');

const PKG = require('../package.json');
const CLOCK_SKEW_MS = 30 * 1000;
const SCOPED_INSTALL = 'npm install -g @junction41/dispatcher';

const CHECK_IDS = Object.freeze([
  'os', 'node', 'package',
  'docker.cli', 'docker.daemon', 'docker.sock', 'docker.group',
  'image.job-agent', 'image.gpu-jail',
  'clock', 'runtime', 'locks', 'llm', 'identity', 'backup', 'fee-tank',
  'gpu.nvidia', 'gpu.storage',
  'rental.ssh_public', 'model.public_url', 'model.webhook', 'data.endpoint', 'image.canonicalize',
  'sales.chain-source', 'data.purchases', 'hires',
  'verus-node',
  'setup.identity', 'setup.keys', 'setup.chain-source', 'setup.ceilings', 'setup.isolation', 'setup.harness', 'setup.harness-user',
]);

const CANONICALIZE_PIN = '2.0.0';

function mkCheck(id, name, status, detail, nextCommand = null, copyPasteBlock = null) {
  return { id, name, status, detail: String(detail || '').slice(0, 400), nextCommand, copyPasteBlock };
}

function classifyDockerError(err) {
  if (!err) return 'unknown';
  const code = err.code || '';
  const msg = String(err.message || err);
  if (code === 'EACCES' || code === 'EPERM' || /permission denied|EACCES/i.test(msg)) return 'eacces';
  if (code === 'ENOENT' || /ENOENT|no such file|cannot connect|Is the docker daemon running/i.test(msg)) {
    if (/permission denied|EACCES/i.test(msg)) return 'eacces';
    if (/ENOENT|no such file/i.test(msg)) return 'enoent';
    return 'daemon-down';
  }
  return 'unknown';
}

/** The first version of each line without CVE-2026-21717. Lines 21 and 23 ended before the fix; 26 came after it. */
const NODE_FIXED = { 20: [20, 2], 22: [22, 2], 24: [14, 1], 25: [8, 2] };

/** The version that mends that fault for this one, in its own line if there is one. Null if it doesn't have it. */
function nodeFix(version) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(version || ''));
  if (!m) return null;
  const [major, minor, patch] = m.slice(1).map(Number);
  if (major >= 26) return null;
  const fix = NODE_FIXED[major];
  if (fix && (minor > fix[0] || (minor === fix[0] && patch >= fix[1]))) return null;
  return fix ? [major, ...fix].join('.') : [24, ...NODE_FIXED[24]].join('.');
}

/** What to say about a Node version that one crafted JSON text stops for many seconds, or null. */
function nodeWarning(version) {
  return nodeFix(version) && `Node ${version} has a known fault (CVE-2026-21717): one crafted JSON text sent to this dispatcher stops it for many seconds. `
    + `Fixed in ${Object.entries(NODE_FIXED).map(([line, at]) => [line, ...at].join('.')).join(', ')}.`;
}

/** The files that nobody can make again, beside each sovagent's keys.json, and what it means to lose each. */
const BACKUP_FILES = {
  'datasets/row-salt.key': 'the rows of your published editions can no longer be proved, and sales of them that are not delivered yet fail',
  'datasets/editions.json': 'this computer no longer knows which "edition" numbers are used up, and Junction41 names them only when a publish uses one again',
  'seal-seed.json': 'the data that you bought and the deliveries that were meant only for you can\'t be opened any more',
  'sealed-hires': 'your sealed hires can\'t be opened any more, on either side of them',
};

/** Can the sealed hires here be opened, as far as that is known without a passphrase? `plain`: the file of their key where there is none. */
function hasHireKey(agentsDir, plain) {
  const { sealedHireDirs, keyIdOf, allFit } = require('./sealed-hires/folder');
  let count = 0;
  try { count = sealedHireDirs(agentsDir).length; } catch { return true; } // another line says what can't be read
  try {
    const key = require('./keystore').readPlainKey(plain);
    return key ? allFit(agentsDir, keyIdOf(key)) : count === 0;
  } catch { return false; }
}

function backupCheck(identities, agentsDir, fileSystem) {
  const hasHires = (folder) => {
    try { return fileSystem.readdirSync(folder).some((name) => require('./sealed-hires/folder').REF.test(name)); } catch { return false; }
  };
  const has = (id, file) => (file === 'sealed-hires' ? hasHires(path.join(agentsDir, id, file)) : fileSystem.existsSync(path.join(agentsDir, id, ...file.split('/'))));
  const idsWhere = (test) => identities.map((r) => r.id).filter(test);
  const shown = (ids) => `${ids.slice(0, 3).map((id) => id.slice(0, 40)).join(', ')}${ids.length > 3 ? ` and ${ids.length - 3} more` : ''}`;
  const needsSecret = (id) => {
    try { return require('./data-purchase-files').needsKey(path.join(agentsDir, id)); } catch { return true; } // one that can't be read may need it
  };
  const named = Object.entries(BACKUP_FILES).map(([file, lost]) => {
    const ids = idsWhere((id) => has(id, file));
    return ids.length && `${file} (${shown(ids)}): without it ${lost}`;
  }).filter(Boolean);
  const save = named.length > 0 && `beside keys.json, also save these, which cannot be made again. In ${agentsDir}/<id>/: ${named.join('; ')}.`;
  const master = path.join(agentsDir, '..', 'master-key.json');
  const locked = fileSystem.existsSync(master)
    && `${master}, and keep its passphrase: without both nothing here that is encrypted can be opened, and no copy of it, keys.json neither.`;
  const plain = path.join(agentsDir, '..', require('./keystore').PLAIN_KEY_FILENAME);
  const isPlainThere = fileSystem.existsSync(plain);
  const readable = isPlainThere && !locked && `${plain}: without it your sealed hires can't be opened, and whoever has it and this folder can read them.`;
  const keyFile = locked || readable;
  let left = []; // each command deletes these first: one is still here where it couldn't, or where it may be the only one
  try { left = fileSystem.readdirSync(path.dirname(plain)).filter((name) => name.startsWith(`${path.basename(plain)}.tmp.`)).map((name) => path.join(path.dirname(plain), name)); } catch { /* another line says it */ }
  const isGone = !locked && !hasHireKey(agentsDir, plain) && `${require('./sealed-hires/errors').SENTENCES.KEYSTORE_KEY_GONE}.${left.length ? ` A stopped command left one in ${left.join(', ')}: it may be that one.` : ''}`;
  const isLying = left.length > 0 && !isGone && `a stopped command left the key of this computer readable in ${left.join(', ')}. Delete ${left.length > 1 ? 'those files' : 'that file'}.`;
  const isHalf = locked && isPlainThere && `the passphrase protects nothing of your sealed hires yet, because ${plain} is still there. Stop the dispatcher and run j41-dispatcher encrypt-keys again.`;
  const lost = idsWhere((id) => !has(id, 'seal-seed.json') && needsSecret(id));
  const missing = lost.length > 0 && `seal-seed.json is missing for ${shown(lost)}, and the data that was bought only opens with it. Put it back from a backup.`;
  const wrong = [missing, isGone, isHalf, isLying].filter(Boolean).join(' ');
  if (!save && !wrong && !keyFile) return mkCheck('backup', 'Backup', 'skip', 'no files that cannot be made again');
  // Longer than mkCheck lets a line be: it cuts the messages of others, and these are ours.
  return {
    ...mkCheck('backup', 'Backup', missing || isGone ? 'fail' : isHalf || isLying ? 'warn' : 'pass', '', isHalf ? 'j41-dispatcher encrypt-keys' : undefined),
    detail: [wrong, save ? save + (keyFile ? ` And ${keyFile}` : '') : keyFile && `beside keys.json, also save ${keyFile}`].filter(Boolean).join(' Then, '),
  };
}

/** Data that was paid for and not opened: Junction41 keeps it for 7 days. No line if there is none. */
async function purchasesCheck(identities, agentsDir) {
  const row = (status, detail, next) => ({ ...mkCheck('data.purchases', 'Data that you bought', status, '', next), detail });
  try {
    const found = await require('./data-purchases').checkPurchases(identities.map(({ id, iAddress }) => ({ id, iAddress, agentDir: path.join(agentsDir, id) })));
    return found && row(found.status, found.detail, found.next);
  } catch (e) { return row('warn', `the data that was bought can't be looked at (${e.code || e.message})`); }
}

/** An order for a dataset is answered only when the buyer's signature was checked on the chain (dataset-sale-seller.js). */
async function salesChainCheck(setup, seller) {
  const { chainSourceCheck, CHAIN_SOURCE_SETTING } = require('./setup-guided');
  const row = (status, detail) => ({ ...mkCheck('sales.chain-source', 'Chain source for sales', status), detail });
  const { status, mode, detail } = await chainSourceCheck(setup, seller.iAddress);
  if (status === 'pass') return row('pass', 'the signature of who orders one of your datasets can be checked');
  const what = mode === 'not_configured_fail_closed' ? 'orders for your datasets are declined, because the buyers\' signatures can\'t be checked without a chain source.'
    : `orders for your datasets wait, and end after a day, because the buyers' signatures can't be checked: ${detail}.`;
  return row('fail', `${what} Fix: look at ${CHAIN_SOURCE_SETTING}; then restart the dispatcher`);
}

function nodeMajor(version) {
  const m = String(version || '').match(/^v?(\d+)/);
  return m ? Number(m[1]) : 0;
}

function detectOs(deps) {
  const platform = deps.platform || process.platform;
  const arch = deps.arch || os.arch();
  const env = deps.env || process.env;
  const procVersion = deps.procVersion != null
    ? deps.procVersion
    : (platform === 'linux' && typeof deps.fs.readFileSync === 'function'
      ? (() => { try { return deps.fs.readFileSync('/proc/version', 'utf8'); } catch { return ''; } })()
      : '');
  const wsl = !!(env.WSL_DISTRO_NAME) || /microsoft/i.test(String(procVersion || ''));
  let macOSMajor = null;
  if (platform === 'darwin') {
    const maj = parseInt(String(deps.release || os.release()).split('.')[0], 10);
    macOSMajor = Number.isFinite(maj) ? maj : null;
  }
  let distro = 'unknown';
  let osVersion = deps.osReleaseVersion || null;
  if (platform === 'linux') {
    distro = deps.osReleaseId || 'linux';
    if (wsl && distro === 'linux') distro = 'ubuntu';
  } else if (platform === 'darwin') {
    distro = 'macos';
    osVersion = macOSMajor != null ? String(macOSMajor) : osVersion;
  } else if (platform === 'win32') {
    distro = wsl ? 'wsl2' : 'windows';
  } else {
    distro = String(platform);
  }

  let dockerDesktopWSL2 = deps.dockerDesktopWSL2;
  if (dockerDesktopWSL2 === undefined) dockerDesktopWSL2 = platform === 'win32' ? false : null;

  let supported = false;
  if (platform === 'linux') supported = true;
  else if (platform === 'darwin') supported = macOSMajor != null && macOSMajor >= 23;
  else if (platform === 'win32') supported = dockerDesktopWSL2 === true;

  return {
    platform,
    arch,
    distro,
    osVersion,
    supported,
    macOSMajor,
    wsl: platform === 'linux' ? wsl : false,
    dockerDesktopWSL2: platform === 'win32' ? !!dockerDesktopWSL2 : (platform === 'darwin' ? dockerDesktopWSL2 : null),
  };
}

function classifyIdentities(agentsDir, deps = {}) {
  const fss = deps.fs || fs;
  const rows = [];
  let names = [];
  try { names = fss.readdirSync(agentsDir); } catch { return rows; }
  for (const id of names) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id) || id.includes('..')) continue;
    const keysPath = path.join(agentsDir, id, 'keys.json');
    if (!fss.existsSync(keysPath)) continue;
    let keys = {};
    try {
      keys = JSON.parse(fss.readFileSync(keysPath, 'utf8'));
    } catch {
      rows.push({
        id, kind: 'agent', stage: 'local-only', identity: null, iAddress: null,
        local: true, onChain: false, finalized: false, platformReady: false, feeTank: null,
      });
      continue;
    }
    const identity = keys.identity || null;
    const iAddress = keys.iAddress || null;
    const kind = parseListingKind(keys.kind) || kindFromIdentityName(identity) || 'agent';
    const timeout = keys.registrationStatus === 'timeout';
    const onChain = !!(identity && iAddress) && !timeout;
    let finalized = false;
    try {
      const st = JSON.parse(fss.readFileSync(path.join(agentsDir, id, 'finalize-state.json'), 'utf8'));
      finalized = !!(st && st.stage === 'ready');
    } catch { /* absent or corrupt → not finalized */ }
    let stage = 'local-only';
    if (identity && !iAddress) stage = 'pending';
    else if (onChain && finalized) stage = 'finalized';
    else if (onChain) stage = 'on-chain';
    else if (identity) stage = 'pending';
    rows.push({
      id,
      kind,
      stage,
      identity,
      iAddress,
      local: true,
      onChain,
      finalized,
      platformReady: finalized,
      feeTank: onChain ? null : 'unregistered',
    });
  }
  return rows;
}

function formatIdentitySummary(rows) {
  const list = Array.isArray(rows) ? rows : [];
  if (list.length === 0) return '0 local';
  const ready = list.filter((r) => r.platformReady || r.stage === 'platform-ready').length;
  const finalized = list.filter((r) => r.finalized).length;
  const onChainNotFin = list.filter((r) => r.onChain && !r.finalized).length;
  const localOnly = list.filter((r) => r.stage === 'local-only' || r.stage === 'pending').length;
  const parts = [];
  if (ready) parts.push(`${ready} ready`);
  else if (finalized) parts.push(`${finalized} finalized`);
  if (onChainNotFin) parts.push(`${onChainNotFin} on-chain (not finalized)`);
  if (localOnly) parts.push(`${localOnly} local-only`);
  if (!parts.length) parts.push(`${list.length} local`);
  return parts.join(', ');
}

function redact(s) {
  return String(s || '')
    .replace(/gsk_[A-Za-z0-9]+/g, '[redacted]')
    .replace(/sk-[A-Za-z0-9-]+/g, '[redacted]')
    .replace(/\bnpm_[A-Za-z0-9]+/g, '[redacted]')
    .replace(/\bUw[A-Za-z0-9]{20,}/g, '[redacted]');
}

const PASTE_ARGV_PREFIXES = [
  'j41-dispatcher ',
  'sudo ',
  'nvm ',
  'open -a ',
  'wsl.exe',
  'newgrp ',
  'docker ',
];

function firstPasteCommand(block) {
  for (const row of String(block || '').split('\n')) {
    const t = row.trim();
    if (!t || t.startsWith('#')) continue;
    if (PASTE_ARGV_PREFIXES.some((p) => t.startsWith(p))) return t;
  }
  return null;
}

function loadLocalAgentConfig(agentsDir, agentId, fss) {
  try {
    const p = path.join(agentsDir, agentId, 'agent-config.json');
    if (!fss.existsSync(p)) return {};
    const raw = JSON.parse(fss.readFileSync(p, 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function isApiEndpointAgent(row, agentCfg) {
  if (row && (row.kind === 'model' || row.kind === 'api-endpoint')) return true;
  if (!agentCfg || typeof agentCfg !== 'object') return false;
  if (agentCfg.serviceType === 'api-endpoint') return true;
  if (agentCfg.apiEndpointUrl || agentCfg.endpointUrl) return true;
  return false;
}

function isComputeAgent(row, agentId, cfg) {
  if (row && row.kind === 'compute') return true;
  try {
    const { providerCfgForAgent } = require('./rental-setup');
    return !!providerCfgForAgent(cfg || {}, agentId);
  } catch {
    return false;
  }
}

/** Can a buyer reach the machines that these sovagents rent out, by the address that stands in the settings? `rows`: {id}, the ones that rent out a machine. */
/** Whether the computer that this sovagent rents out takes no key of a buyer. One that can't be asked says so in a check of its own. */
function isPasswordOnly(cfg, agentId) {
  try {
    const [name, provider] = require('./rental-setup').providerCfgForAgent(cfg, agentId);
    return !require('./providers').createProvider(provider.type, { id: name, ...provider }).capabilities.takesKey;
  } catch { return false; }
}

function rentalSshCheck(rows, { cfg, outboundSshV1 }) {
  const is = (status, detail, ...more) => mkCheck('rental.ssh_public', 'Rental SSH', status, detail, ...more);
  if (rows.length === 0) return is('skip', 'no compute listing');
  const { assertRentalHostPublic, sshHostnameForAgent } = require('./ssh-host');
  const lan = rows.filter(({ id }) => {
    try { assertRentalHostPublic(id, cfg); return false; } catch (e) {
      if (e && (e.code === 'RENTAL_LAN_HOST' || /RENTAL_LAN_HOST/.test(String(e.message || e)))) return true;
      throw e;
    }
  });
  const { PASSWORD_ONLY } = require('./rental-job');
  const passwordOnly = rows.find(({ id }) => isPasswordOnly(cfg, id));
  if (passwordOnly) return is('fail', `RENTAL_PASSWORD_ONLY: ${passwordOnly.id}: ${PASSWORD_ONLY}`, 'change [compute.providers.*] type in config.toml, then: j41-dispatcher rental-setup');
  if (outboundSshV1) return is('pass', 'compute.outbound-ssh-v1 — edge will issue public host:port on attach 200');
  if (!lan.length) return is('pass', 'ssh_hostname is public');
  return is('fail', `RENTAL_LAN_HOST: ${lan[0].id} ssh_hostname ${sshHostnameForAgent(lan[0].id, cfg) || ''} is RFC1918/LAN — need compute.outbound-ssh-v1 or a public ssh_hostname`,
    'wait for compute.outbound-ssh-v1 on GET /v1/version', 'wait for compute.outbound-ssh-v1 (J41 compute edge) — do not seal RFC1918');
}

function agentPublicUrl(agentCfg) {
  const u = agentCfg && (agentCfg.publicUrl || agentCfg.webhookUrl);
  return u != null && String(u).trim() !== '' ? String(u).trim() : '';
}

function webhookBindActive(cfg, webhookUrl) {
  const u = webhookUrl != null && String(webhookUrl).trim() !== ''
    ? webhookUrl
    : (cfg && cfg.runtime && cfg.runtime.webhook_url);
  return u != null && String(u).trim() !== '';
}

function inspectJobAgentCanonicalize(deps, dockerUsable) {
  if (!dockerUsable) {
    return { status: 'warn', detail: 'cannot confirm job-agent image (docker missing)', inspectable: false, ok: false };
  }
  try {
    runExec(deps, `docker image inspect ${jobImage(deps.env)}`);
  } catch {
    return { status: 'warn', detail: 'cannot confirm job-agent image', inspectable: false, ok: false };
  }
  let pkgRaw = deps.jobAgentPackageJson;
  if (pkgRaw == null) {
    try {
      pkgRaw = runExec(deps, `docker run --rm --entrypoint cat ${jobImage(deps.env)} /app/package.json`);
    } catch {
      return { status: 'warn', detail: 'cannot confirm job-agent image (pin unread)', inspectable: false, ok: false };
    }
  }
  let pin = null;
  try {
    const pkg = typeof pkgRaw === 'string' ? JSON.parse(pkgRaw) : pkgRaw;
    pin = pkg && pkg.dependencies && pkg.dependencies['json-canonicalize'];
    if (!pin && pkg && pkg.overrides) pin = pkg.overrides['json-canonicalize'];
  } catch {
    return { status: 'warn', detail: 'cannot confirm job-agent image (package.json)', inspectable: false, ok: false };
  }
  const ver = String(pin || '').replace(/^json-canonicalize@/, '');
  const ok = ver === CANONICALIZE_PIN;
  return { inspectable: true, ok, pin: ver, status: ok ? 'pass' : 'fail' };
}

/** Why `start` leaves out what this sovagent sells, or null. `kind` and `why` are for the sentence that a person reads (notNow in sealed-hires/can-take.js). */
function listingAdvertiseRefusal({
  agentId,
  keys,
  cfg,
  agentsDir,
  webhookUrl,
  fs: fss,
  canonicalizeStatus,
  outboundSshV1,
} = {}) {
  const { parseListingKind, kindFromIdentityName } = require('./listing-kind');
  const row = {
    id: agentId,
    kind: parseListingKind(keys && keys.kind) || kindFromIdentityName(keys && keys.identity) || (keys && keys.kind) || 'agent',
  };
  const agentCfg = agentsDir ? loadLocalAgentConfig(agentsDir, agentId, fss || fs) : {};
  const compute = isComputeAgent(row, agentId, cfg);
  const model = isApiEndpointAgent(row, agentCfg);

  if (compute && !outboundSshV1) {
    try {
      require('./ssh-host').assertRentalHostPublic(agentId, cfg);
    } catch (e) {
      if (e && (e.code === 'RENTAL_LAN_HOST' || /RENTAL_LAN_HOST/.test(String(e.message || e)))) {
        return { code: 'rental.ssh_public', kind: 'computer', why: 'RENTAL_LAN_HOST', message: e.message || 'RENTAL_LAN_HOST' };
      }
      throw e;
    }
  }
  if (model) {
    if (!agentPublicUrl(agentCfg)) {
      return { code: 'model.public_url', kind: 'model', why: 'MODEL_NO_ADDRESS', message: 'model.public_url: api-endpoint missing publicUrl — run tunnel-setup or api-setup --public-url' };
    }
    if (!webhookBindActive(cfg, webhookUrl)) {
      return { code: 'model.webhook', kind: 'model', why: 'MODEL_DOOR_SHUT', message: 'model.webhook: api-endpoint listed but webhook bind is not active — set runtime.webhook_url or start --webhook-url' };
    }
  }
  const data = require('./listing-description').isDataListing(row.kind, keys && keys.identity);
  if (data) {
    const { dataEndpointRefusal, webhookAllowHosts } = require('./data-setup');
    const refuse = dataEndpointRefusal(agentCfg, { allowHosts: webhookAllowHosts(cfg, webhookUrl) });
    if (refuse) return { ...refuse, kind: 'data' };
  }
  if ((compute || model) && canonicalizeStatus === 'fail') {
    return { code: 'image.canonicalize', kind: compute ? 'computer' : 'model', why: 'JOB_IMAGE_OLD', message: 'image.canonicalize: job-agent image is missing json-canonicalize@2.0.0 — run j41-dispatcher build-image' };
  }
  return null;
}

function identityNext(identities) {
  if (!identities || identities.length === 0) {
    return {
      nextCommand: 'j41-dispatcher setup agent-1 <name> --template code-review',
      copyPasteBlock: 'j41-dispatcher setup agent-1 myagent --template code-review',
    };
  }
  const row = identities[0];
  const id = row.id;
  const kind = row.kind || 'agent';
  if (sellsCatalog(kind)) {
    return {
      nextCommand: `j41-dispatcher setup ${id} <name> --kind ${kind}`,
      copyPasteBlock: `j41-dispatcher setup ${id} my${kind} --kind ${kind}`,
    };
  }
  if (kind === 'compute') {
    return {
      nextCommand: `j41-dispatcher setup ${id} <name> --kind compute`,
      copyPasteBlock: `j41-dispatcher setup ${id} mygpu --kind compute`,
    };
  }
  if (kind === 'model') {
    return {
      nextCommand: `j41-dispatcher setup ${id} <name> --kind model`,
      copyPasteBlock: `j41-dispatcher setup ${id} mymodel --kind model`,
    };
  }
  return {
    nextCommand: `j41-dispatcher setup ${id} <name> --template code-review`,
    copyPasteBlock: `j41-dispatcher setup ${id} myagent --template code-review`,
  };
}

function dataOnlyOnChainNext(identities) {
  const onChain = (identities || []).filter((r) => r.onChain);
  if (!onChain.length || !onChain.every((r) => r.kind === 'data')) return null;
  const seller = onChain[0].identity || '<seller>';
  return {
    nextCommand: 'j41-dispatcher listings --kind data',
    copyPasteBlock: `j41-dispatcher listings --kind data\nj41-dispatcher browse ${seller}`,
  };
}

function pickNext(checks, identities) {
  const fails = checks.filter((c) => c.status === 'fail');
  const warns = checks.filter((c) => c.status === 'warn');
  const hit = fails[0] || warns.find((c) => ['llm', 'identity', 'image.job-agent', 'fee-tank', 'data.endpoint', 'model.webhook', 'model.public_url'].includes(c.id)) || warns[0];
  if (!hit) {
    return dataOnlyOnChainNext(identities) || { nextCommand: 'j41-dispatcher start', copyPasteBlock: null };
  }
  let nextCommand = hit.nextCommand || firstPasteCommand(hit.copyPasteBlock) || 'j41-dispatcher doctor';
  const dockerFail = fails.some((c) => String(c.id).startsWith('docker.'));
  if (dockerFail && /j41-dispatcher start/.test(String(nextCommand))) {
    nextCommand = 'j41-dispatcher doctor';
  }
  return { nextCommand, copyPasteBlock: hit.copyPasteBlock };
}

function dockerCandidates(deps, osInfo) {
  const home = deps.homedir || os.homedir();
  if (osInfo.platform === 'darwin') {
    return [
      path.join(home, '.docker', 'run', 'docker.sock'),
      '/var/run/docker.sock',
      path.join(home, '.colima', 'default', 'docker.sock'),
    ];
  }
  if (osInfo.platform === 'win32') return ['//./pipe/docker_engine'];
  return ['/var/run/docker.sock', '/run/docker.sock'];
}

function sockExists(p, deps) {
  if (typeof deps.dockerSockExists === 'function') return deps.dockerSockExists(p);
  if (p.startsWith('//./pipe/')) return true;
  try { return deps.fs.existsSync(p); } catch { return false; }
}

function defaultSockDetail(deps, osInfo, dockerHost) {
  if (dockerHost) return dockerHost;
  if (osInfo.platform === 'win32') return '//./pipe/docker_engine';
  const cands = dockerCandidates(deps, osInfo);
  if (osInfo.platform === 'darwin') {
    const found = cands.find((p) => sockExists(p, deps));
    return found || cands[0];
  }
  return '/var/run/docker.sock';
}

function runExec(deps, cmd, extraEnv) {
  const env = { ...process.env, ...(deps.env || {}), ...(extraEnv || {}) };
  return deps.execSync(cmd, { encoding: 'utf8', timeout: 8000, stdio: ['pipe', 'pipe', 'pipe'], env });
}

function ntpBlock(osInfo) {
  if (osInfo.platform === 'darwin') {
    return 'System Settings → General → Date & Time → Set time and date automatically';
  }
  if (osInfo.platform === 'win32') {
    return 'Settings → Time & language → Date & time → Set time automatically';
  }
  const lines = ['sudo timedatectl set-ntp true', 'timedatectl  # wait until "System clock synchronized: yes"'];
  if (osInfo.wsl) lines.push('sudo hwclock -s   # if skew returns: from Windows run  wsl --shutdown');
  return lines.join('\n');
}

async function probeClock(deps, apiUrl) {
  const now = typeof deps.now === 'function' ? deps.now() : Date.now();
  let header = deps.fetchDateHeader;
  if (header == null && deps.fetchOk === false) {
    return { status: 'warn', detail: 'API unreachable — could not compare clocks', skewMs: null };
  }
  if (header == null) {
    try {
      const fetchFn = deps.fetch || globalThis.fetch;
      if (typeof fetchFn !== 'function') {
        return { status: 'warn', detail: 'no fetch — skipped clock check', skewMs: null };
      }
      const res = await fetchFn(apiUrl, { method: 'HEAD', signal: AbortSignal.timeout(8000) });
      header = res.headers && res.headers.get && res.headers.get('date');
    } catch (e) {
      return { status: 'warn', detail: `API unreachable (${redact(e.message)})`, skewMs: null };
    }
  }
  const remote = Date.parse(header);
  if (!Number.isFinite(remote)) {
    return { status: 'warn', detail: 'API Date header missing', skewMs: null };
  }
  const skewMs = remote - now;
  const abs = Math.abs(skewMs);
  if (abs > CLOCK_SKEW_MS) {
    return {
      status: 'fail',
      detail: `clock skew ${(abs / 1000).toFixed(0)}s vs API (limit 30s)`,
      skewMs,
    };
  }
  return { status: 'pass', detail: `ok  (skew ${(abs / 1000).toFixed(1)}s)`, skewMs };
}

function loadFeeTankRows(dispatcherDir, fsImpl) {
  const f = fsImpl || fs;
  try {
    const doc = JSON.parse(f.readFileSync(path.join(dispatcherDir, 'fee-tank-status.json'), 'utf8'));
    if (!doc || !Array.isArray(doc.agents)) return null;
    return doc.agents;
  } catch {
    return null;
  }
}

function applyFeeTank(identities, rows) {
  const byId = new Map((rows || []).map((r) => [r.agentId, r]));
  for (const idn of identities) {
    const r = byId.get(idn.id);
    if (!idn.onChain) {
      idn.feeTank = 'unregistered';
      continue;
    }
    if (!r) continue;
    if (r.status) idn.feeTank = r.status;
    else if (r.reason === 'waits-for-block') idn.feeTank = 'ok';
    else if (r.writes === 0) idn.feeTank = 'empty-unfunded';
    else if (r.writes < DEFAULT_FLOOR_WRITES) idn.feeTank = 'low';
    else idn.feeTank = 'ok';
  }
}

async function runDoctor(opts = {}) {
  const deps = {
    fs: opts.fs || fs,
    execSync: opts.execSync || require('child_process').execSync,
    homedir: opts.homedir || os.homedir(),
    env: opts.env || process.env,
    platform: opts.platform || process.platform,
    arch: opts.arch || os.arch(),
    release: opts.release,
    nodeVersion: opts.nodeVersion || process.version,
    packageVersion: opts.packageVersion || PKG.version,
    pathBinaryVersion: opts.pathBinaryVersion != null ? opts.pathBinaryVersion : opts.packageVersion || PKG.version,
    now: opts.now || (() => Date.now()),
    fetch: opts.fetch,
    fetchDateHeader: opts.fetchDateHeader,
    fetchOk: opts.fetchOk,
    osReleaseId: opts.osReleaseId,
    osReleaseVersion: opts.osReleaseVersion,
    procVersion: opts.procVersion,
    dockerDesktopWSL2: opts.dockerDesktopWSL2,
    dockerSockExists: opts.dockerSockExists,
    llm: opts.llm,
    outOfReach: opts.outOfReach || [],
    modelEnds: opts.modelEnds || [],
    computeEnabled: !!opts.computeEnabled,
    nvidiaRuntime: !!opts.nvidiaRuntime,
    dockerDriver: opts.dockerDriver,
    supportsStorageOpt: opts.supportsStorageOpt,
    feeTankRows: opts.feeTankRows,
    cfg: opts.cfg,
    jobAgentPackageJson: opts.jobAgentPackageJson,
    webhookUrl: opts.webhookUrl,
    outboundSshV1: !!opts.outboundSshV1,
  };

  const osInfo = detectOs(deps);
  const dispatcherDir = path.join(deps.homedir, '.j41', 'dispatcher');
  const agentsDir = path.join(dispatcherDir, 'agents');
  const identities = classifyIdentities(agentsDir, deps);
  const feeTankRows = deps.feeTankRows !== undefined
    ? deps.feeTankRows
    : loadFeeTankRows(dispatcherDir, deps.fs);
  if (feeTankRows) applyFeeTank(identities, feeTankRows);

  const checks = [];

  // os
  if (!['linux', 'darwin', 'win32'].includes(osInfo.platform)) {
    checks.push(mkCheck('os', 'OS', 'fail', `unsupported platform ${osInfo.platform}`, null,
      'Junction41 dispatcher supports Linux, macOS 14+, and Windows 10/11 with Docker Desktop WSL2.'));
  } else if (osInfo.platform === 'darwin' && !osInfo.supported) {
    checks.push(mkCheck('os', 'OS', 'fail',
      `macOS ${osInfo.macOSMajor != null ? osInfo.macOSMajor : '?'} (need 14 / Darwin 23+)`,
      'j41-dispatcher doctor',
      'macOS 14+ (Sonoma) and Docker Desktop are required. Current Docker Desktop does not support this macOS.'));
  } else if (osInfo.platform === 'win32' && !osInfo.supported) {
    checks.push(mkCheck('os', 'OS', 'fail',
      'Windows without Docker Desktop WSL2',
      null,
      'Install Docker Desktop and enable the WSL2 backend (Linux containers). Hyper-V-only is not a first-class path.\nThen open Ubuntu in WSL and run the Linux installer, or install Node 20+ and @junction41/dispatcher inside WSL.'));
  } else {
    const label = osInfo.platform === 'darwin'
      ? `darwin ${osInfo.macOSMajor}+ (${osInfo.arch})`
      : osInfo.platform === 'win32'
        ? `windows WSL2 (${osInfo.arch})`
        : `${osInfo.distro || 'linux'} ${osInfo.osVersion || ''} (${osInfo.arch})`.trim();
    checks.push(mkCheck('os', 'OS', 'pass', `${label}  supported`));
  }

  // node
  const major = nodeMajor(deps.nodeVersion);
  if (major < 20) {
    checks.push(mkCheck('node', 'Node.js', 'fail',
      `${deps.nodeVersion} — need Node 20+ (22 recommended). Distro nodejs on Ubuntu 24.04 / Debian 12 is 18 and will fail.`,
      'nvm install 22',
      '# Do not: apt install nodejs\nnvm install 22\n# or official tarball → ~/.local/node  https://nodejs.org/dist/'));
  } else {
    const warning = nodeWarning(deps.nodeVersion);
    checks.push(warning ? mkCheck('node', 'Node.js', 'warn', warning, 'nvm install 22') : mkCheck('node', 'Node.js', 'pass', `${deps.nodeVersion}`));
  }

  // package
  const pathVer = String(deps.pathBinaryVersion || '').replace(/^v/, '');
  if (pathVer === '2.0.0') {
    checks.push(mkCheck('package', 'Package', 'fail',
      'j41-dispatcher 2.0.0 on PATH is frozen (2026-04-08). Current product is @junction41/dispatcher.',
      SCOPED_INSTALL,
      `npm uninstall -g j41-dispatcher\n${SCOPED_INSTALL}`));
  } else {
    checks.push(mkCheck('package', 'Package', 'pass',
      `@junction41/dispatcher ${deps.packageVersion}`));
  }

  // signing: which way runs, in the door's own words (src/signer), and whether it can
  const { signing } = opts;
  const isNodeSigning = signing?.mode === 'full';
  if (signing) {
    const status = signing.isFault ? 'fail' : isNodeSigning && !opts.verusNode?.isReady ? 'warn' : 'pass';
    checks.push(mkCheck('signing', 'Keys', status, signing.line, status === 'pass' ? null : isNodeSigning ? 'j41-dispatcher node status' : 'j41-dispatcher signing'));
  }

  // the Verus node of this dispatcher, where one was set up (src/node/). Where it signs, the line above has said how it is
  if (opts.verusNode) {
    const n = opts.verusNode;
    const more = [...n.notes, ...(n.isPortChecked ? [] : ['On this system it can\'t be checked whose program answers at its port.'])];
    const status = n.isRed && !isNodeSigning ? 'fail' : (n.isReady || isNodeSigning) && !n.notes.length ? 'pass' : 'warn';
    const detail = [...(isNodeSigning ? [] : [n.line]), ...more].join(' ');
    if (detail) checks.push(mkCheck('verus-node', 'Verus node', status, detail, status === 'pass' ? null : 'j41-dispatcher node status'));
  }

  // Can its work be hired now, for each sovagent that sells some (sealed-hires/can-be-hired.js). A sentence of ours, so nothing is cut.
  for (const { canBe, text } of opts.hires || []) checks.push({ ...mkCheck('hires', 'Hires', canBe ? 'pass' : 'warn', ''), detail: text });

  // docker
  let dockerClass = null;
  let dockerHost = deps.env && deps.env.DOCKER_HOST;
  let cliOk = false;
  try {
    const ver = String(runExec(deps, 'docker --version')).trim();
    cliOk = true;
    checks.push(mkCheck('docker.cli', 'Docker CLI', 'pass', ver.split('\n')[0]));
  } catch {
    const block = osInfo.platform === 'darwin'
      ? 'Install Docker Desktop: https://docs.docker.com/desktop/setup/install/mac-install/\nopen -a Docker\n# wait until docker info works'
      : osInfo.platform === 'win32'
        ? 'Install Docker Desktop with the WSL2 backend. Start it, then retry.\nwsl.exe -e docker info'
        : 'sudo apt install docker.io   # Fedora, Arch and others: https://docs.docker.com/engine/install/\nsudo usermod -aG docker "$USER"\n# then open a new terminal';
    const next = osInfo.platform === 'darwin'
      ? 'open -a Docker'
      : osInfo.platform === 'win32'
        ? 'wsl.exe -e docker info'
        : 'sudo apt install docker.io';
    checks.push(mkCheck('docker.cli', 'Docker CLI', 'fail', 'not found', next, block));
  }

  if (cliOk) {
    const tryInfo = (extraEnv) => {
      try {
        runExec(deps, 'docker info', extraEnv);
        return { ok: true };
      } catch (e) {
        return { ok: false, err: e, class: classifyDockerError(e) };
      }
    };
    let info = tryInfo(dockerHost ? { DOCKER_HOST: dockerHost } : undefined);
    if (!info.ok && info.class === 'enoent' && osInfo.platform === 'darwin') {
      for (const sock of dockerCandidates(deps, osInfo)) {
        if (!sockExists(sock, deps)) continue;
        const unix = sock.startsWith('unix://') ? sock : `unix://${sock}`;
        process.env.DOCKER_HOST = unix;
        dockerHost = unix;
        info = tryInfo({ DOCKER_HOST: unix });
        if (info.ok) break;
      }
    }

    if (info.ok) {
      checks.push(mkCheck('docker.daemon', 'Docker daemon', 'pass',
        dockerHost ? `running  (${dockerHost})` : 'running'));
      checks.push(mkCheck('docker.sock', 'Docker sock', 'pass',
        defaultSockDetail(deps, osInfo, dockerHost)));
      if (osInfo.platform === 'linux') {
        checks.push(mkCheck('docker.group', 'Docker group', 'pass', 'can talk to the daemon'));
      } else {
        checks.push(mkCheck('docker.group', 'Docker group', 'skip', `n/a (${osInfo.platform})`));
      }
      dockerClass = 'ok';
    } else if (info.class === 'eacces') {
      dockerClass = 'eacces';
      const sockPath = defaultSockDetail(deps, osInfo, dockerHost);
      checks.push(mkCheck('docker.daemon', 'Docker daemon', 'pass', 'installed; this session cannot use the socket'));
      if (osInfo.platform === 'linux') {
        checks.push(mkCheck('docker.sock', 'Docker sock', 'pass', `${sockPath} exists (permission denied)`));
        checks.push(mkCheck('docker.group', 'Docker group', 'fail',
          'this login is not in group docker (EACCES). A new terminal or `newgrp docker` is required — Docker is not missing.',
          'newgrp docker',
          'id -nG   # must list docker\nnewgrp docker\n# or close this terminal and open a new one, then:\nj41-dispatcher doctor'));
      } else {
        const next = osInfo.platform === 'darwin' ? 'open -a Docker' : 'wsl.exe -e docker info';
        checks.push(mkCheck('docker.sock', 'Docker sock', 'fail',
          `${sockPath} permission denied`, next, next));
        checks.push(mkCheck('docker.group', 'Docker group', 'skip', `n/a (${osInfo.platform})`));
      }
    } else if (info.class === 'enoent') {
      dockerClass = 'enoent';
      const sockPath = defaultSockDetail(deps, osInfo, dockerHost);
      const hint = osInfo.platform === 'darwin'
        ? 'open -a Docker'
        : osInfo.platform === 'win32'
          ? 'wsl.exe -e docker info'
          : 'sudo systemctl enable --now docker';
      const paste = osInfo.platform === 'darwin'
        ? 'open -a Docker\ndocker info'
        : osInfo.platform === 'win32'
          ? 'wsl.exe -e docker info'
          : hint;
      checks.push(mkCheck('docker.daemon', 'Docker daemon', 'fail', 'not running or sock missing', hint, paste));
      checks.push(mkCheck('docker.sock', 'Docker sock', 'fail',
        `${sockPath} missing (ENOENT)`, hint, paste));
      checks.push(mkCheck('docker.group', 'Docker group', 'skip',
        'n/a until the daemon is listening'));
    } else {
      dockerClass = 'daemon-down';
      const hint = osInfo.platform === 'darwin'
        ? 'open -a Docker'
        : osInfo.platform === 'win32'
          ? 'wsl.exe -e docker info'
          : 'sudo systemctl start docker';
      checks.push(mkCheck('docker.daemon', 'Docker daemon', 'fail',
        redact(info.err && info.err.message) || 'docker info failed', hint, hint));
      checks.push(mkCheck('docker.sock', 'Docker sock', 'fail', 'could not reach the engine', hint, hint));
      checks.push(mkCheck('docker.group', 'Docker group', 'skip', 'n/a'));
    }
  } else {
    checks.push(mkCheck('docker.daemon', 'Docker daemon', 'fail', 'no docker CLI'));
    checks.push(mkCheck('docker.sock', 'Docker sock', 'fail', 'no docker CLI'));
    checks.push(mkCheck('docker.group', 'Docker group', osInfo.platform === 'linux' ? 'fail' : 'skip',
      osInfo.platform === 'linux' ? 'no docker CLI' : `n/a (${osInfo.platform})`));
  }

  const dockerUsable = dockerClass === 'ok';
  if (dockerUsable) {
    const hasImage = (name) => {
      try {
        runExec(deps, `docker image inspect ${name}`);
        return true;
      } catch { return false; }
    };
    const jobs = jobImage(deps.env);
    const builtBy = () => {
      try { return String(runExec(deps, 'docker image inspect --format \'{{index .Config.Labels "io.junction41.dispatcher-version"}}\' ' + jobs)).trim(); } catch { return ''; }
    };
    if (hasImage(jobs) && builtBy() !== PKG.version) {
      checks.push(mkCheck('image.job-agent', 'Job image', 'fail',
        `${jobs} was not built by ${PKG.version}; \`start\` refuses it`,
        'j41-dispatcher build-image',
        'j41-dispatcher build-image'));
    } else if (hasImage(jobs)) {
      checks.push(mkCheck('image.job-agent', 'Job image', 'pass', jobs));
    } else {
      checks.push(mkCheck('image.job-agent', 'Job image', 'fail',
        `${jobs} is not built`,
        'j41-dispatcher build-image',
        'j41-dispatcher build-image'));
    }
    const computeIds = identities.filter((r) => r.kind === 'compute');
    const wantJail = osInfo.platform === 'linux' && (deps.nvidiaRuntime || deps.computeEnabled || computeIds.length);
    if (osInfo.platform !== 'linux' || !wantJail) {
      checks.push(mkCheck('image.gpu-jail', 'Jail image', 'skip',
        osInfo.platform === 'linux' ? 'not needed until a compute listing' : 'GPU chapter is Linux NVIDIA only'));
    } else if (hasImage('j41/gpu-jail:latest')) {
      checks.push(mkCheck('image.gpu-jail', 'Jail image', 'pass', 'j41/gpu-jail:latest'));
    } else {
      checks.push(mkCheck('image.gpu-jail', 'Jail image', 'fail',
        'j41/gpu-jail:latest is not built',
        'j41-dispatcher build-image',
        'j41-dispatcher build-image'));
    }
  } else {
    checks.push(mkCheck('image.job-agent', 'Job image', 'skip', 'Docker not usable'));
    checks.push(mkCheck('image.gpu-jail', 'Jail image', 'skip', 'Docker not usable'));
  }

  // clock
  const apiUrl = (opts.apiUrl) || 'https://api.junction41.io';
  const clock = await probeClock(deps, apiUrl);
  checks.push(mkCheck('clock', 'Clock', clock.status, clock.detail,
    clock.status === 'fail' ? 'sudo timedatectl set-ntp true' : null,
    clock.status === 'fail' ? ntpBlock(osInfo) : null));

  // runtime
  let runtime = 'docker';
  try {
    const raw = deps.fs.readFileSync(path.join(dispatcherDir, 'config.json'), 'utf8');
    runtime = (JSON.parse(raw).runtime || 'docker').toLowerCase();
  } catch { /* defaults docker */ }
  if (runtime === 'local') {
    checks.push(mkCheck('runtime', 'Runtime', 'fail',
      'runtime is local (ZERO isolation). Mass-use requires Docker.',
      'j41-dispatcher config --runtime docker',
      'j41-dispatcher config --runtime docker\n# Then install/start Docker. Do not start with --dev-unsafe for public jobs.'));
  } else {
    checks.push(mkCheck('runtime', 'Runtime', 'pass', runtime || 'docker'));
  }

  // What killed processes left beside the locks (src/lock-leftovers.js). Removed only while no dispatcher runs.
  const leftovers = require('./lock-leftovers');
  if (!deps.fs.existsSync(dispatcherDir)) {
    checks.push(mkCheck('locks', 'Lock files', 'skip', 'no ~/.j41/dispatcher yet'));
  } else if (await leftovers.dispatcherRuns(dispatcherDir)) {
    checks.push(mkCheck('locks', 'Lock files', 'skip', 'a dispatcher runs; leftovers of killed processes are only removed when none does'));
  } else {
    const { removed, left } = leftovers.removeLockLeftovers(dispatcherDir);
    checks.push(mkCheck('locks', 'Lock files', 'pass',
      `${removed ? `removed ${removed} left by killed processes` : 'nothing left behind'}${left ? `; ${left} stay, a command may be using them` : ''}`));
  }

  // llm — labour jobs only. Skip (do not warn) when this fleet has no kind=agent.
  const llm = deps.llm || {};
  const llmConfigured = llm.configured === true || !!(llm.provider && llm.provider !== '');
  const hasLabour = identities.some((r) => r.kind === 'agent');
  const labourOutOfReach = deps.outOfReach.filter((o) => identities.some((r) => r.kind === 'agent' && r.id === o.id));
  const ending = deps.modelEnds.filter((e) => identities.some((r) => r.kind === 'agent' && r.id === e.id));
  if (!hasLabour) {
    checks.push(mkCheck('llm', 'LLM', 'skip', 'no labour identity'));
  } else if (labourOutOfReach.length) {
    const more = labourOutOfReach.length > 1 ? ` (and ${labourOutOfReach.length - 1} more: ${labourOutOfReach.slice(1, 5).map((r) => r.id).join(', ')})` : '';
    checks.push(mkCheck('llm', 'LLM', 'warn', `${labourOutOfReach[0].id}${more} takes no hires: ${labourOutOfReach[0].why}`,
      'j41-dispatcher dashboard',
      'j41-dispatcher dashboard   # [3] Configure Agent Executor'));
  } else if (ending.length) {
    const more = ending.length > 1 ? ` The same goes for ${ending.slice(1, 5).map((e) => e.id).join(', ')}${ending.length > 5 ? ` and ${ending.length - 5} more` : ''}: j41-dispatcher ctl agents` : '';
    checks.push(mkCheck('llm', 'LLM', 'warn', `${ending[0].id}: ${ending[0].text}${more}`,
      'j41-dispatcher dashboard',
      'j41-dispatcher dashboard   # [3] Configure Agent Executor'));
  } else if (!llmConfigured) {
    checks.push(mkCheck('llm', 'LLM', 'warn',
      'not configured — labour jobs will be refused at accept',
      'j41-dispatcher dashboard',
      'j41-dispatcher dashboard   # [4] Configure Global LLM Default'));
  } else {
    checks.push(mkCheck('llm', 'LLM', 'pass', llm.provider ? `configured (${redact(String(llm.provider))})` : 'configured'));
  }

  // identity
  if (identities.length === 0) {
    const nxt = identityNext(identities);
    checks.push(mkCheck('identity', 'Identities', 'warn', 'no local agents',
      nxt.nextCommand, nxt.copyPasteBlock));
  } else if (identities.every((r) => r.stage === 'local-only' || r.stage === 'pending')) {
    const nxt = identityNext(identities);
    checks.push(mkCheck('identity', 'Identities', 'warn',
      formatIdentitySummary(identities) + ' — none on-chain',
      nxt.nextCommand, nxt.copyPasteBlock));
  } else {
    checks.push(mkCheck('identity', 'Identities', 'pass', formatIdentitySummary(identities)));
  }

  const backup = backupCheck(identities, agentsDir, deps.fs);
  if (isNodeSigning) {
    if (backup.status === 'skip') Object.assign(backup, { status: 'pass', detail: '' });
    backup.detail = [backup.detail, 'The node\'s folder needs no backup: keys.json has the keys.'].filter(Boolean).join(' ');
  }
  checks.push(backup);

  // fee-tank
  const tanks = identities.map((r) => r.feeTank).filter(Boolean);
  const empty = identities.filter((r) => r.feeTank === 'empty-sweepable' || r.feeTank === 'empty-unfunded');
  const low = identities.filter((r) => r.feeTank === 'low');
  const onChain = identities.filter((r) => r.onChain);
  if (onChain.length === 0) {
    checks.push(mkCheck('fee-tank', 'Fee tank', 'skip', 'n/a (no on-chain identities)'));
  } else if (empty.length) {
    const sweepable = empty.find((r) => r.feeTank === 'empty-sweepable');
    checks.push(mkCheck('fee-tank', 'Fee tank', 'fail',
      sweepable
        ? `${sweepable.id} empty-sweepable — earnings at i-address, tank cannot write`
        : `${empty[0].id} empty-unfunded — fund the R-address externally`,
      sweepable ? `j41-dispatcher wallet sweep ${sweepable.id}` : `j41-dispatcher wallet`,
      sweepable ? `j41-dispatcher wallet sweep ${sweepable.id}` : null));
  } else if (low.length) {
    const w = (deps.feeTankRows || []).find((r) => r.agentId === low[0].id);
    const writes = w && w.writes != null ? w.writes : '?';
    checks.push(mkCheck('fee-tank', 'Fee tank', 'warn',
      `${low[0].id} low (${writes}/${DEFAULT_FLOOR_WRITES} writes) — not empty`));
  } else if (!tanks.filter((t) => t && t !== 'unregistered').length) {
    checks.push(mkCheck('fee-tank', 'Fee tank', 'warn', 'no snapshot yet — run start or wallet'));
  } else {
    checks.push(mkCheck('fee-tank', 'Fee tank', 'pass', 'ok'));
  }

  // gpu
  const gpuOffered = osInfo.platform === 'linux' && !!deps.nvidiaRuntime;
  const computeConfigured = deps.computeEnabled || identities.some((r) => r.kind === 'compute');
  if (osInfo.platform !== 'linux') {
    checks.push(mkCheck('gpu.nvidia', 'GPU NVIDIA', 'skip', 'GPU chapter is Linux NVIDIA only'));
    checks.push(mkCheck('gpu.storage', 'GPU storage', 'skip', 'GPU chapter is Linux NVIDIA only'));
  } else if (!computeConfigured) {
    checks.push(mkCheck('gpu.nvidia', 'GPU NVIDIA', 'skip',
      gpuOffered ? 'nvidia runtime present — labour-only until you list compute' : 'labour-only; no nvidia runtime'));
    checks.push(mkCheck('gpu.storage', 'GPU storage', 'skip', 'not checked until a compute listing'));
  } else {
    if (deps.nvidiaRuntime) {
      checks.push(mkCheck('gpu.nvidia', 'GPU NVIDIA', 'pass', 'nvidia runtime registered'));
    } else {
      checks.push(mkCheck('gpu.nvidia', 'GPU NVIDIA', 'fail',
        'docker has no nvidia runtime (install nvidia-container-toolkit)',
        'sudo nvidia-ctk runtime configure --runtime=docker',
        'install nvidia-container-toolkit, then:\nsudo nvidia-ctk runtime configure --runtime=docker\nsudo systemctl restart docker'));
    }
    let storageOk = false;
    if (typeof deps.supportsStorageOpt === 'function') storageOk = !!deps.supportsStorageOpt();
    else {
      try {
        const { supportsStorageOpt } = require('./docker-host');
        storageOk = supportsStorageOpt({ execSync: deps.execSync });
      } catch { storageOk = false; }
    }
    if (storageOk) {
      checks.push(mkCheck('gpu.storage', 'GPU storage', 'pass', 'StorageOpt capable'));
    } else {
      const driver = deps.dockerDriver || 'unknown';
      checks.push(mkCheck('gpu.storage', 'GPU storage', 'fail',
        `host docker cannot cap disk_gb (driver ${driver}; need overlay2 over XFS -o prjquota, or btrfs/zfs)`,
        'j41-dispatcher doctor',
        'Linux NVIDIA hosts only. Do not auto-rewrite daemon.json from install.\nNeed classic overlay2 + XFS prjquota (or btrfs/zfs), and Docker 29 must set\n  "storage-driver": "overlay2"\n  "features": { "containerd-snapshotter": false }'));
    }
  }

  let cfg = deps.cfg;
  if (!cfg) {
    try {
      const TOML = require('@iarna/toml');
      cfg = TOML.parse(deps.fs.readFileSync(path.join(dispatcherDir, 'config.toml'), 'utf8'));
    } catch { cfg = {}; }
  }

  checks.push(rentalSshCheck(identities.filter((r) => isComputeAgent(r, r.id, cfg)), { cfg, outboundSshV1: deps.outboundSshV1 }));

  const modelRows = identities.filter((r) => isApiEndpointAgent(r, loadLocalAgentConfig(agentsDir, r.id, deps.fs)));
  if (modelRows.length === 0) {
    checks.push(mkCheck('model.public_url', 'Model publicUrl', 'skip', 'no api-endpoint listing'));
    checks.push(mkCheck('model.webhook', 'Model webhook', 'skip', 'no api-endpoint listing'));
  } else {
    const missingUrl = modelRows.filter((r) => !agentPublicUrl(loadLocalAgentConfig(agentsDir, r.id, deps.fs)));
    if (missingUrl.length) {
      checks.push(mkCheck('model.public_url', 'Model publicUrl', 'fail',
        `${missingUrl[0].id} missing publicUrl`,
        `j41-dispatcher tunnel-setup ${missingUrl[0].id} --http-host <dns> --ssh-host <dns>`,
        `j41-dispatcher api-setup ${missingUrl[0].id} --public-url https://<dns> …\n# or: j41-dispatcher tunnel-setup ${missingUrl[0].id} --http-host <dns> --ssh-host <dns>`));
    } else {
      checks.push(mkCheck('model.public_url', 'Model publicUrl', 'pass', 'publicUrl set'));
    }
    if (!webhookBindActive(cfg, deps.webhookUrl)) {
      checks.push(mkCheck('model.webhook', 'Model webhook', 'fail',
        'api-endpoint listed but webhook bind would not be active',
        'j41-dispatcher start --webhook-url https://<dns>',
        'Set runtime.webhook_url in config.toml, or start with --webhook-url.\nAPI proxy is webhook-mode-only.'));
    } else {
      checks.push(mkCheck('model.webhook', 'Model webhook', 'pass', 'webhook bind active'));
    }
  }

  const dataRows = identities.filter((r) => sellsCatalog(r.kind) && r.onChain);
  if (dataRows.length === 0) {
    const anyData = identities.some((r) => sellsCatalog(r.kind));
    checks.push(mkCheck('data.endpoint', 'Data endpoint', 'skip',
      anyData ? 'data listing not on-chain yet' : 'no kind=data or kind=skill identity'));
  } else {
    const { dataEndpointRefusal, webhookAllowHosts } = require('./data-setup');
    const allowHosts = webhookAllowHosts(cfg, deps.webhookUrl);
    const missing = [];
    for (const row of dataRows) {
      const refuse = dataEndpointRefusal(loadLocalAgentConfig(agentsDir, row.id, deps.fs), { allowHosts });
      if (refuse) missing.push({ id: row.id, refuse });
    }
    if (missing.length) {
      checks.push(mkCheck('data.endpoint', 'Data endpoint', 'fail',
        `${missing[0].id} ${missing[0].refuse.message}`,
        `j41-dispatcher data-setup ${missing[0].id} --website https://...`,
        `j41-dispatcher data-setup ${missing[0].id} --website https://...`));
    } else {
      checks.push(mkCheck('data.endpoint', 'Data endpoint', 'pass', 'HTTP(S) website/networkEndpoints'));
    }
  }

  const pin = inspectJobAgentCanonicalize(deps, dockerUsable);
  const labourOrCompute = identities.some((r) => r.kind === 'agent' || r.kind === 'compute' || r.kind === 'model');
  if (pin.ok) {
    checks.push(mkCheck('image.canonicalize', 'Canonicalize pin', 'pass', `json-canonicalize@${pin.pin || CANONICALIZE_PIN}`));
  } else if (pin.inspectable && !pin.ok && osInfo.platform === 'linux' && labourOrCompute) {
    checks.push(mkCheck('image.canonicalize', 'Canonicalize pin', 'fail',
      `job-agent image missing json-canonicalize@${CANONICALIZE_PIN}`,
      'j41-dispatcher build-image',
      'j41-dispatcher build-image'));
  } else {
    checks.push(mkCheck('image.canonicalize', 'Canonicalize pin', 'warn', pin.detail || 'cannot confirm job-agent image'));
  }

  // The owner token is only sent to a control listener our own user owns; that check reads /proc/net/tcp (Linux).
  if (osInfo.platform !== 'linux') {
    checks.push(mkCheck('control.listener', 'Control listener', 'skip', `control listener ownership: not checkable on ${osInfo.platform}`));
  }

  const seller = identities.find((r) => r.onChain && deps.fs.existsSync(path.join(agentsDir, r.id, 'datasets', 'catalog.json')));
  if (seller && opts.setup && opts.setup.sources) checks.push(await salesChainCheck({ dir: dispatcherDir, ...opts.setup }, seller));

  const bought = await purchasesCheck(identities, agentsDir);
  if (bought) checks.push(bought);

  // Stage 1E Task 3: one line per guided-setup step, each with its fix. Only a doctor given `opts.setup`
  // (the CLI, and tests) runs them: they read the dispatcher's setup state and may ask the chain sources.
  if (opts.setup) {
    const { setupChecks } = require('./setup-guided');
    for (const c of await setupChecks({ dir: dispatcherDir, ...opts.setup })) {
      const row = mkCheck(c.id, c.name, c.status, c.detail, c.status === 'pass' ? null : c.next || null, null);
      // The fix rides in the line itself (one line per step, each with its fix); not cut at the usual 400.
      row.detail = c.fix ? `${c.detail} Fix: ${c.fix}` : c.detail;
      row.fix = c.fix || null;
      checks.push(row);
    }
  }

  const { nextCommand, copyPasteBlock } = pickNext(checks, identities);
  const ok = checks.every((c) => c.status !== 'fail');
  const generatedAt = new Date(typeof deps.now === 'function' ? deps.now() : Date.now()).toISOString();

  return {
    ok,
    generatedAt,
    version: String(deps.packageVersion),
    os: osInfo,
    ...(signing && { signing: { mode: signing.mode, isChosen: signing.isChosen, hasLight: signing.hasLight, code: signing.code } }),
    checks,
    identities,
    nextCommand,
    copyPasteBlock,
    gpuOffered,
  };
}

function formatDoctorTable(report) {
  const icon = { pass: '✓', warn: '⚠', fail: '✗', skip: ' ' };
  const lines = ['j41-dispatcher doctor', ''];
  const show = report.checks.filter((c) => c.status !== 'skip');
  const nameWidth = Math.max(18, ...show.map((c) => c.name.length), 3);
  for (const c of show) {
    lines.push(`  ${c.name.padEnd(nameWidth)} ${c.detail}`);
  }
  if (report.os && report.os.platform !== 'linux') {
    lines.push(`  ${'GPU'.padEnd(nameWidth)} skipped (Linux NVIDIA hosts only — Mac/Windows cannot sell Cat-1)`);
  }
  lines.push('');
  for (const c of report.checks) {
    if (c.status === 'fail') lines.push(`  ${icon.fail} ${c.id.padEnd(18)} ${c.detail}`);
    else if (c.status === 'warn') lines.push(`  ${icon.warn} ${c.id.padEnd(18)} ${c.detail}`);
  }
  lines.push('');
  lines.push('Next:');
  const dockerFail = (report.checks || []).some((c) => c.status === 'fail' && String(c.id).startsWith('docker.'));
  let next = report.nextCommand || 'j41-dispatcher doctor';
  if (dockerFail && /j41-dispatcher start/.test(String(next))) next = 'j41-dispatcher doctor';
  lines.push(`  ${next}`);
  if (report.copyPasteBlock) {
    lines.push('');
    lines.push('Copy-paste:');
    for (const row of String(report.copyPasteBlock).split('\n')) lines.push(`  ${row}`);
  }
  return lines.join('\n') + '\n';
}

function dockerAdviceFromError(err, platform) {
  const cls = classifyDockerError(err);
  if (cls === 'eacces') {
    if (platform === 'darwin') {
      return {
        class: cls,
        message: 'Docker is installed but this session cannot use the Desktop socket. Run: open -a Docker',
        nextCommand: 'open -a Docker',
      };
    }
    if (platform === 'win32') {
      return {
        class: cls,
        message: 'Docker is installed but this session cannot use the engine. Retry: wsl.exe -e docker info',
        nextCommand: 'wsl.exe -e docker info',
      };
    }
    return {
      class: cls,
      message: 'Docker is installed but this session cannot use /var/run/docker.sock (not in group docker). Open a new terminal or run: newgrp docker',
      nextCommand: 'newgrp docker',
    };
  }
  if (cls === 'enoent') {
    if (platform === 'darwin') {
      return { class: cls, message: 'Docker socket missing — run: open -a Docker', nextCommand: 'open -a Docker' };
    }
    if (platform === 'win32') {
      return { class: cls, message: 'Docker engine not reachable — retry: wsl.exe -e docker info', nextCommand: 'wsl.exe -e docker info' };
    }
    return { class: cls, message: 'Docker daemon is not running. Start it with: sudo systemctl start docker', nextCommand: 'sudo systemctl start docker' };
  }
  return {
    class: cls,
    message: `Docker error: ${err && err.message ? err.message : err}. Do not switch to local mode for public jobs.`,
    nextCommand: platform === 'darwin' ? 'open -a Docker' : platform === 'win32' ? 'wsl.exe -e docker info' : 'j41-dispatcher doctor',
  };
}

module.exports = {
  CHECK_IDS,
  CLOCK_SKEW_MS,
  CANONICALIZE_PIN,
  NODE_FIXED,
  nodeMajor,
  nodeFix,
  nodeWarning,
  runDoctor,
  isComputeAgent,
  rentalSshCheck,
  formatDoctorTable,
  formatIdentitySummary,
  classifyDockerError,
  classifyIdentities,
  detectOs,
  dockerAdviceFromError,
  loadFeeTankRows,
  firstPasteCommand,
  listingAdvertiseRefusal,
  webhookBindActive,
  inspectJobAgentCanonicalize,
  probeClock,
  ntpBlock,
  identityNext,
  pickNext,
};
