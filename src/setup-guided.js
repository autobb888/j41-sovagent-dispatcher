'use strict';
/**
 * Stage 1E Task 3: the guided `setup` (no arguments) and the checks `doctor` re-runs for it.
 *
 * Six steps, in order:
 *   1 identity      a sovagent identity registered on Junction41 (existing, or new through the existing register path)
 *   2 keys          that identity's key file, and the signing broker answering
 *   3 chain-source  the chain source (a Verus node over JSON-RPC, [chain] rpc_url) is on the dispatcher's chain, reachable
 *                   AND agrees with Junction41 for the identity (1C's checkIdentity); else stop. Not configured (mainnet
 *                   with no rpc_url) is recorded and setup goes on: every key check is then refused (fail closed).
 *   4 ceilings      starting spend ceilings, and an empty buy list
 *   5 isolation     separate user, container, or same user (the owner's choice, recorded)
 *   6 harness       the first harness token (shown once)
 *
 * Every step checks the real state first and acts only when it is not already done, so a resumed run does exactly the
 * remaining work and ends as a clean run does. Every file this module writes goes through writeAtomic (a temp file in
 * the same directory, then a rename; mode 0600), so an interruption never leaves a half-written file.
 *
 * Everything outside this process (the chain, Junction41, the chain source, the signing probe, the prompts, the register path,
 * /proc) arrives through `deps`, so the tests run offline.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const STATE_FILE = 'setup-state.json';
const DEFAULT_ALIAS = 'brainbox';
const DEFAULT_HARNESS = 'brainbox';
const DEFAULT_AGENT_ID = 'agent-1';
const DEFAULT_PORT = 9843;

/** The key-check modes the dispatcher can be in (what the last step reports). */
const KEY_CHECK_MODES = Object.freeze({
  chainvue_cross_check: 'chain-source cross-check active: a key counts only where the chain source (a Verus node) and Junction41 agree',
  not_configured_fail_closed: 'no chain source configured, failing closed: every key check is refused, so contracts are refused until [chain] rpc_url names a Verus node; nothing else needs fixing',
  unreachable_fail_closed: 'chain source configured but not reachable or not usable, failing closed: every key check is refused',
  wrong_chain_fail_closed: 'the chain source answers for another chain, failing closed: every key check is refused',
  mismatch_fail_closed: 'the chain source and Junction41 disagree about this identity, failing closed: its keys are refused',
});

/** What to set to give the dispatcher a chain source (the settings config-loader reads). */
const CHAIN_SOURCE_SETTING = '[chain] rpc_url in ~/.j41/dispatcher/config.toml (or J41_CHAIN_RPC_URL): a Verus node\'s JSON-RPC, '
  + 'https, or http://127.0.0.1:<port> for a local verusd with [chain] rpc_user and rpc_password';

const STEPS = Object.freeze([
  { n: 1, id: 'identity', name: 'Identity' },
  { n: 2, id: 'keys', name: 'Keys and signing broker' },
  { n: 3, id: 'chain-source', name: 'Chain-source check' },
  { n: 4, id: 'ceilings', name: 'Spend ceilings and buy list' },
  { n: 5, id: 'isolation', name: 'Isolation' },
  { n: 6, id: 'harness', name: 'First harness token' },
]);

/** What a harness running as the dispatcher's own user can reach; said plainly (stage map ruling 10). */
const SAME_USER_WARNING = 'A harness that runs as the same user as the dispatcher can read ~/.j41/dispatcher: the control token '
  + '(it can act as you, owner), every sovagent key, every harness token and your contract records. The harness boundary '
  + 'holds only against a harness that cannot read those files.';

const ISOLATION_CHOICES = Object.freeze({
  '1': 'separate-user',
  '2': 'container',
  '3': 'same-user',
});

const STARTING_CEILINGS = Object.freeze({ max_sends_per_hour: 5 });

// ---------------------------------------------------------------------------------------------------------------------

const homeDir = () => path.join(os.homedir(), '.j41', 'dispatcher');

/** A temp file in the target's directory, then a rename: a reader sees the old file or the whole new one. */
function writeAtomic(file, text, { mode = 0o600, rename = fs.renameSync } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, text, { mode });
  try {
    rename(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    throw e;
  }
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    if (e.code === 'ENOENT') return null;
    return null;
  }
}

function loadState(dir) {
  const s = readJson(path.join(dir, STATE_FILE));
  return s && s.v === 1 && s.steps && typeof s.steps === 'object' ? s : { v: 1, steps: {} };
}

function saveState(dir, state, rename) {
  writeAtomic(path.join(dir, STATE_FILE), JSON.stringify(state, null, 2), { rename });
}

function modeFromReason(reason, configured) {
  if (reason === 'chainvue_unreachable') return configured ? 'unreachable_fail_closed' : 'not_configured_fail_closed';
  if (reason === 'wrong_chain') return 'wrong_chain_fail_closed';
  return 'mismatch_fail_closed';
}

/** Which chain source was checked, and what it answered, from its describe() (no credentials are ever in it). */
function sourceText(desc) {
  if (!desc || typeof desc !== 'object') return null;
  if (desc.state !== 'configured') return desc.reason ? `chain source: ${desc.reason}` : null;
  // Printed to a terminal: no control, C1 or bidi/format characters, whatever a node put in its answer.
  const shown = (v, n) => String(v).replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, n);
  const seen = desc.seen ? `; it answered ${shown(desc.seen.name || '(no name)', 40)}, testnet ${shown(desc.seen.testnet, 20)}` : '';
  const err = desc.lastError && desc.lastError.message ? `; ${shown(desc.lastError.message, 400)}` : '';
  return `checked: Verus node JSON-RPC at ${shown(desc.url, 200)}, expects ${shown(desc.expect, 20)}${seen}${err}`;
}

const res = (step, status, detail, fix = null, extra = {}) => ({ id: `setup.${step.id}`, step: step.n, name: step.name, status, detail, fix, next: 'j41-dispatcher setup', ...extra });
const stepOf = (n) => STEPS[n - 1];

// ---------------------------------------------------------------------------------------------------------------------
// The default dependencies (production). Tests pass their own.

/**
 * Does the signing broker answer, and is whoever signs here there? No key is used for it: the broker is asked for a text that it has to refuse, and whether a
 * sovagent's own key signs shows at its first login. {ok, detail}, with `lacks: 'node' | 'light'` where the broker is fine and nobody can sign.
 */
async function defaultBrokerProbe() {
  if (process.env.J41_SIGNING_BROKER === '0') return { ok: false, detail: 'J41_SIGNING_BROKER=0 turns the signing broker off' };
  try {
    require('./sign-channel-host');
    const r = await require('./sign-broker').signGenericMessage({ message: 'J41-SETUP|probe', key: null });
    if (r.code !== 'PROTOCOL_SHAPED') return { ok: false, detail: `the signing broker didn't refuse what it must never sign (${r.code ?? 'it signed'})` };
  } catch (e) {
    return { ok: false, detail: `the signing broker is not available: ${String((e && e.message) || e).slice(0, 160)}` };
  }
  const { mode, hasLight } = require('./signer/here').doorHere().state();
  if (mode === 'full') {
    const { isUp, line } = await require('./node/parts').here().node.look();
    return isUp ? { ok: true, detail: 'the signing broker answers, and your Verus node signs' } : { ok: false, lacks: 'node', detail: line };
  }
  return hasLight ? { ok: true, detail: 'the signing broker answers, and our own signing code is here' } : { ok: false, lacks: 'light', detail: 'our own signing code isn\'t on this computer' };
}

/** Where the dispatcher's own sockets and its peers' are, on Linux: uids of connections made to the gateway port. */
function defaultProcNetTcp() {
  const out = [];
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    try { out.push(fs.readFileSync(f, 'utf8')); } catch { /* not Linux */ }
  }
  return out.length ? out.join('\n') : null;
}

function defaultConfiguredHourly() {
  try {
    const { CONFIG_FILE } = require('./config-loader');
    const v = require('@iarna/toml').parse(fs.readFileSync(CONFIG_FILE(), 'utf8')).refund_limits;
    return v && Number.isFinite(v.max_sends_per_hour) ? v.max_sends_per_hour : null;
  } catch { return null; }
}

function withDefaults(deps = {}) {
  const dir = deps.dir || homeDir();
  return {
    dir,
    now: deps.now || (() => Date.now()),
    io: deps.io || console,
    ask: deps.ask || (async () => ''),
    port: deps.port || DEFAULT_PORT,
    uid: deps.uid !== undefined ? deps.uid : (typeof process.getuid === 'function' ? process.getuid() : null),
    brokerProbe: deps.brokerProbe || defaultBrokerProbe,
    procNetTcp: deps.procNetTcp || defaultProcNetTcp,
    // (text) => { iAddress, name } | null: does this VerusID exist on chain (through Junction41)?
    identityExists: deps.identityExists || null,
    // () => number | null: a max_sends_per_hour written in config.toml (not the default).
    configuredHourly: deps.configuredHourly || defaultConfiguredHourly,
    // () => ({ j41, chainvue }): the two sources checkIdentity compares. chainvue without getIdentityAt = not configured;
    // its describe(), when present, says which source (URL redacted) and why.
    sources: deps.sources || null,
    saveConfig: deps.saveConfig || ((partial) => require('./config-loader').saveDispatcherConfig(partial)),
    loadConfig: deps.loadConfig || (() => require('./config-loader').loadDispatcherConfig()),
    keystore: deps.keystore || undefined,
    afterStep: deps.afterStep || (() => {}),
    rename: deps.rename || fs.renameSync,
    chainvueHint: deps.chainvueHint || null,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The checks. Each answers one step from real state: { id, step, name, status: pass|warn|fail, detail, fix }.

/** The owner's VerusID: the one step 1 recorded, else one already registered by the dispatcher on this machine. */
function identityOf(d, state) {
  const rec = state.steps.identity;
  if (rec && rec.iAddress) return { name: rec.name, iAddress: rec.iAddress, agentId: rec.agentId || null, primaries: Array.isArray(rec.primaryAddresses) ? rec.primaryAddresses : null };
  const { classifyIdentities } = require('./doctor');
  const row = classifyIdentities(path.join(d.dir, 'agents')).find((r) => r.onChain);
  return row ? { name: row.identity, iAddress: row.iAddress, agentId: row.id, primaries: null } : null;
}

/** True when the slot's secret is in an encrypted envelope: its address cannot be derived without decrypting. */
function slotEncrypted(d, id) {
  const { encrypted } = readJson(path.join(d.dir, 'agents', id, 'keys.json')) || {};
  return encrypted !== undefined && encrypted !== null;
}

/**
 * The R-address of a slot's key: derived from its key (as the spend side does), and the stored address only when the
 * slot has no key, or an encrypted one. A key that will not derive gives null, never a fallback. The key stays behind the door.
 */
function slotAddress(d, id) {
  const door = require('./signer/here').doorHere({ agentsDir: path.join(d.dir, 'agents') });
  try {
    const key = slotEncrypted(d, id) ? null : door.key(id);
    const address = key ? key.address : door.facts(id).address;
    return typeof address === 'string' ? address : null;
  } catch { return null; }
}

/**
 * The slot whose key signs for this identity: its R-address must be one of the identity's primary addresses. The
 * recorded slot first, then any matching slot; never an unrelated one. { slots } lists what was found when none match.
 */
function localAgent(d, ident) {
  const base = path.join(d.dir, 'agents');
  let ids = [];
  try { ids = fs.readdirSync(base).sort(); } catch { return { agentId: null, addresses: [] }; }
  const keyed = ids.filter((id) => /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id) && readJson(path.join(base, id, 'keys.json')));
  const order = [...(ident.agentId && keyed.includes(ident.agentId) ? [ident.agentId] : []), ...keyed.filter((id) => id !== ident.agentId)];
  const addresses = [];
  for (const id of order) {
    const a = slotAddress(d, id);
    if (a) addresses.push(a);
    if (a && ident.primaries && ident.primaries.includes(a)) return { agentId: id, addresses, storedOnly: slotEncrypted(d, id) };
  }
  return { agentId: null, addresses, anyKey: keyed.length > 0 };
}

const NOT_DONE = 'finish step 1 first: j41-dispatcher setup';

function checkIdentity(d, state) {
  const step = stepOf(1);
  const ident = identityOf(d, state);
  if (ident && ident.primaries) return res(step, 'pass', `${ident.name} (${ident.iAddress})`, null, { ident });
  if (ident) return res(step, 'fail', `${ident.name} was recorded without its primary addresses`, 'run j41-dispatcher setup again: it looks the VerusID up once more');
  return res(step, 'fail', 'no VerusID is recorded for this dispatcher', 'get a VerusID in Verus Mobile (the Verus wallet app), then run j41-dispatcher setup again and give its name or i-address');
}

async function checkKeys(d, state) {
  const step = stepOf(2);
  const ident = identityOf(d, state);
  if (!ident) return res(step, 'fail', 'no VerusID recorded to hold keys', NOT_DONE);
  if (!ident.primaries) {
    return res(step, 'fail', `${ident.name} was recorded without its primary addresses`, 'run j41-dispatcher setup again: it looks the VerusID up once more', { next: 'j41-dispatcher setup' });
  }
  const found = localAgent(d, ident);
  const agentId = found.agentId;
  if (!agentId && !found.anyKey) {
    return res(step, 'fail', `this machine holds no key for ${ident.name}`, 'make this machine\'s key with j41-dispatcher init, then run j41-dispatcher setup again', { next: 'j41-dispatcher init' });
  }
  if (!agentId) {
    return res(step, 'fail', `this machine's key (${found.addresses.join(', ') || 'no address'}) is not a primary key of ${ident.name}`,
      `in Verus Mobile, add this machine's R-address as a primary address of ${ident.name} (update identity), or run j41-dispatcher setup again with the VerusID this machine's key belongs to`, { next: 'j41-dispatcher setup' });
  }
  const probe = await d.brokerProbe();
  if (probe.lacks === 'node') return res(step, 'fail', `your Verus node can't sign now: ${probe.detail}`, 'j41-dispatcher node status', { next: 'j41-dispatcher node status' });
  if (probe.lacks === 'light') {
    return res(step, 'fail', `nobody signs here yet: ${probe.detail}`,
      'j41-dispatcher signing full (a Verus node of your own, the usual way) or j41-dispatcher signing light (our own code, which is fetched for it), then j41-dispatcher setup', { next: 'j41-dispatcher signing' });
  }
  if (!probe.ok) {
    return res(step, 'fail', `signing broker missing: ${probe.detail}`, 'reinstall the dispatcher (npm install -g @junction41/dispatcher) and unset J41_SIGNING_BROKER=0, then run: j41-dispatcher doctor', { next: 'npm install -g @junction41/dispatcher' });
  }
  if (found.storedOnly) {
    return res(step, 'pass', `this machine's key in ${agentId}: the stored address for an encrypted key matches a primary address (not derived: the key is encrypted) of ${ident.name}; ${probe.detail}`, null, { agentId });
  }
  return res(step, 'pass', `this machine's key in ${agentId} is a primary key of ${ident.name}; ${probe.detail}`, null, { agentId });
}

/** Step 3 is the one live check: the chain source on our chain, reachable AND agreeing with Junction41 for the identity. */
async function checkChainSource(d, state) {
  const step = stepOf(3);
  const row = identityOf(d, state);
  if (!row) return res(step, 'fail', 'no VerusID recorded to check', NOT_DONE);
  const fixFor = (mode, desc) => {
    if (mode === 'not_configured_fail_closed') return `to allow contracts, set ${CHAIN_SOURCE_SETTING}; then run j41-dispatcher setup again`;
    if (mode === 'wrong_chain_fail_closed') {
      const want = (desc && desc.expect) || 'this dispatcher\'s chain';
      return `point [chain] rpc_url at a ${want} node (on testnet, leave it empty for the default https://api.verustest.net), then run j41-dispatcher setup again`;
    }
    if (mode === 'unreachable_fail_closed') {
      if (desc && desc.state === 'refused') return `${desc.reason}; then run j41-dispatcher setup again`;
      if (desc && desc.isOwn) return 'see how your own Verus node is with j41-dispatcher node status; once it is ready, run j41-dispatcher setup again';
      return 'check that the chain source ([chain] rpc_url) answers from this machine, and its [chain] rpc_user and rpc_password if it needs them, then run j41-dispatcher setup again';
    }
    return `the chain source and Junction41 disagree about ${row.iAddress}; wait a few blocks and run j41-dispatcher setup again, and if it persists tell Junction41 support`;
  };
  const withSource = (text, desc) => { const t = sourceText(desc); return t ? `${text} (${t})` : text; };
  const notConfigured = (desc) => res(step, 'warn', withSource(KEY_CHECK_MODES.not_configured_fail_closed, desc), fixFor('not_configured_fail_closed', desc), { mode: 'not_configured_fail_closed', next: 'j41-dispatcher start' });
  if (!d.sources) return notConfigured(null);
  const { createKeyChecker, createKeyCheckState, chainvueSource } = require('./access-contract-keycheck');
  let src;
  try { src = await d.sources(); } catch (e) {
    return res(step, 'fail', `${KEY_CHECK_MODES.unreachable_fail_closed} (${String((e && e.message) || e).slice(0, 120)})`, fixFor('unreachable_fail_closed'), { mode: 'unreachable_fail_closed' });
  }
  const cv = src.chainvue || {};
  const describe = () => (typeof cv.describe === 'function' ? cv.describe() : null);
  const configured = typeof cv.getIdentityAt === 'function';
  const checker = createKeyChecker({
    j41: src.j41, chainvue: chainvueSource(cv), client: src.client || null,
    state: createKeyCheckState(d.dir), network: src.network || 'verustest',
  });
  let r;
  try { r = await checker.checkIdentity(row.iAddress); } catch (e) {
    return res(step, 'fail', `Junction41 could not be read: ${String((e && e.message) || e).slice(0, 120)}`, 'check that Junction41 answers from this machine (j41-dispatcher doctor), then run j41-dispatcher setup again', { mode: 'unreachable_fail_closed' });
  }
  const desc = describe();
  if (r.ok !== true) {
    const mode = modeFromReason(r.reason, configured);
    if (mode === 'not_configured_fail_closed') return notConfigured(desc);
    return res(step, 'fail', withSource(`${KEY_CHECK_MODES[mode]} [${r.reason}]`, desc), fixFor(mode, desc), { mode });
  }
  return res(step, 'pass', withSource(KEY_CHECK_MODES.chainvue_cross_check, desc), null, { mode: 'chainvue_cross_check' });
}

/** The same check for one identity, where no guided setup ran. */
const chainSourceCheck = (deps, iAddress) => checkChainSource(withDefaults(deps), { steps: { identity: { iAddress } } });

function checkCeilings(d, state) {
  const step = stepOf(4);
  const rec = state.steps.ceilings;
  let configured = rec && rec.max_sends_per_hour;
  try { const c = d.loadConfig().refund_limits || {}; if (Number.isFinite(c.max_sends_per_hour)) configured = c.max_sends_per_hour; } catch { /* the recorded value stands */ }
  const buylists = path.join(d.dir, 'buylists.json');
  if (!rec || !fs.existsSync(buylists)) return res(step, 'fail', 'starting spend ceilings and the empty buy list are not written', 'j41-dispatcher setup');
  const lists = (readJson(buylists) || {}).lists || {};
  const open = Object.entries(lists).filter(([, rules]) => Array.isArray(rules) && rules.some((r) => r && r.effect === 'allow'));
  const note = open.length ? `; ${open.length} harness(es) have allow rules you wrote: review them with j41-dispatcher buylist show <id>` : '; the buy list starts empty, so every purchase waits for your approval';
  return res(step, open.length ? 'warn' : 'pass', `at most ${configured} sends an hour${note}`, open.length ? 'j41-dispatcher buylist show <harness-id>' : null);
}

function checkIsolation(d, state) {
  const step = stepOf(5);
  const rec = state.steps.isolation;
  if (!rec) return res(step, 'warn', 'no isolation choice recorded', 'j41-dispatcher setup');
  if (rec.choice === 'same-user') return res(step, 'warn', `you chose same user. ${rec.warning || SAME_USER_WARNING}`, 'run the harness as another user or in a container without ~/.j41, then run j41-dispatcher setup to record it');
  return res(step, 'pass', `you chose ${rec.choice}; doctor cannot verify it, only that the harness is not seen running as your user (see the next line)`);
}

function checkHarness(d, state) {
  const step = stepOf(6);
  const rec = state.steps.harness;
  const { createHarnessRegistry } = require('./harness-registry');
  let reg = null;
  try { reg = createHarnessRegistry({ dir: d.dir, ...(d.keystore ? { keystore: d.keystore } : {}) }).list(); } catch { /* unreadable: no harness */ }
  const h = rec && reg && reg.find((x) => x.id === rec.id && !x.revokedAt);
  if (!h) return res(step, 'fail', 'no harness token has been issued', 'j41-dispatcher setup (or: j41-dispatcher harness add brainbox)');
  return res(step, 'pass', `harness ${h.name} (${h.id}) exists; last used ${h.lastUsedAt || 'never'}`, null, { harness: h });
}

/**
 * Is a connection to the gateway port made by the dispatcher's own user? Reads /proc/net/tcp text: an established
 * (st 01) socket whose REMOTE port is the gateway port is a client; its uid is that client's owner. Null when unreadable.
 */
function harnessUsers(text, port) {
  if (typeof text !== 'string') return null;
  const hexPort = port.toString(16).toUpperCase().padStart(4, '0');
  const uids = new Set();
  for (const line of text.split('\n').slice(0)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 8 || !/^[0-9]+:$/.test(f[0])) continue;
    const remPort = (f[2] || '').split(':')[1];
    if (f[3] === '01' && remPort && remPort.toUpperCase() === hexPort) { const u = Number(f[7]); if (Number.isInteger(u) && u >= 0) uids.add(u); }
  }
  return [...uids];
}

function checkHarnessUser(d, state, anyHarness = false) {
  const id = 'setup.harness-user';
  const base = { id, step: 6, name: 'Harness user', next: 'j41-dispatcher harness list' };
  const reg = anyHarness ? { status: 'pass' } : checkHarness(d, state);
  if (reg.status !== 'pass') return { ...base, status: 'skip', detail: 'no harness registered', fix: null };
  const users = harnessUsers(d.procNetTcp(), d.port);
  if (users === null || d.uid === null) {
    return { ...base, status: 'warn', detail: 'doctor cannot tell which user the harness runs as on this system; if it runs as you it can read your keys and act as the owner', fix: 'run the harness as another user or in a container without ~/.j41' };
  }
  if (users.includes(0) && d.uid !== 0) {
    return { ...base, status: 'warn', detail: `a connection to the gateway on port ${d.port} runs as root (uid 0); root can read ~/.j41/dispatcher and act as the owner`, fix: 'run the harness as an ordinary separate user or in a container without ~/.j41' };
  }
  if (users.includes(d.uid)) {
    return { ...base, status: 'warn', detail: `a connection to the gateway on port ${d.port} runs as your user (uid ${d.uid}); if it is a harness (not your own dashboard or j41-dispatcher command), it can read the dispatcher's keys, tokens and records and act as the owner`, fix: 'run the harness as another user or in a container without ~/.j41' };
  }
  if (!users.length) {
    return { ...base, status: 'warn', detail: 'no harness is connected right now, so doctor cannot tell which user it runs as', fix: 'start the harness and run j41-dispatcher doctor again' };
  }
  return { ...base, status: 'pass', detail: `the harness connection runs as uid ${users.join(', ')}, not your user (uid ${d.uid})`, fix: null };
}

/** True when guided setup has run here, or a harness is registered: the only times doctor shows these rows. */
function setupRowsApply(dir) {
  if (fs.existsSync(path.join(dir, STATE_FILE))) return true;
  const doc = readJson(path.join(dir, 'harnesses.json'));
  return Boolean(doc && Array.isArray(doc.harnesses) && doc.harnesses.some((h) => h && !h.revokedAt));
}

/**
 * Every step's check, one result per step (plus the harness-user line); [] when setup never ran and no harness exists.
 * A step that was never completed is a warning, not a failure: a stopped setup does not fail doctor for good.
 */
async function setupChecks(deps = {}) {
  const d = withDefaults(deps);
  if (!setupRowsApply(d.dir)) return [];
  const state = loadState(d.dir);
  const started = fs.existsSync(path.join(d.dir, STATE_FILE));
  if (!started) return [{ ...checkHarnessUser(d, state, true), next: 'j41-dispatcher harness list' }];
  const id = state.steps.identity;
  const done = { identity: id, keys: id && id.agentId, 'chain-source': state.steps.chainsource, ceilings: state.steps.ceilings, harness: state.steps.harness };
  const rows = [
    checkIdentity(d, state), await checkKeys(d, state), await checkChainSource(d, state), checkCeilings(d, state),
    checkIsolation(d, state), checkHarness(d, state), checkHarnessUser(d, state),
  ];
  return rows.map((r) => {
    const key = r.id.slice('setup.'.length);
    const never = Object.prototype.hasOwnProperty.call(done, key) && !done[key];
    return { ...r, status: r.status === 'fail' && never ? 'warn' : r.status, next: r.next || 'j41-dispatcher setup' };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// The actions.

async function actIdentity(d, state) {
  if (!d.identityExists) throw new Error('this build cannot look a VerusID up');
  const known = identityOf(d, state);
  // Recorded by an earlier build without its primary addresses: look it up again, by its i-address, without asking.
  const text = known ? known.iAddress : (await d.ask('Your VerusID (its name or i-address; leave empty if you have none): ')).trim();
  if (!text) return;
  const found = await d.identityExists(text);
  if (!found || !found.iAddress) {
    d.io.log(`  No VerusID "${text}" was found on chain.`);
    return;
  }
  const primaryAddresses = Array.isArray(found.primaryAddresses) ? found.primaryAddresses.filter((a) => typeof a === 'string') : [];
  if (!primaryAddresses.length) {
    d.io.log(`  Junction41 gave no primary addresses for "${text}".`);
    return;
  }
  state.steps.identity = { ...(known && known.agentId ? { agentId: known.agentId } : {}), name: found.name || text, iAddress: found.iAddress, primaryAddresses };
}

function actCeilings(d, state) {
  // The refund limit is global (seller refund sends use it too): a value the owner configured is never touched.
  const configured = d.configuredHourly();
  let hourly = configured;
  if (!Number.isFinite(configured)) {
    hourly = STARTING_CEILINGS.max_sends_per_hour;
    d.saveConfig({ refund_limits: { max_sends_per_hour: hourly } });
  } else {
    d.io.log(`  Keeping your configured refund_limits.max_sends_per_hour (${configured}).`);
  }
  const buylists = path.join(d.dir, 'buylists.json');
  if (!fs.existsSync(buylists)) writeAtomic(buylists, JSON.stringify({ v: 1, lists: {} }, null, 2), { rename: d.rename });
  state.steps.ceilings = { max_sends_per_hour: hourly };
}

async function actIsolation(d, state) {
  d.io.log('Where will the harness run?');
  d.io.log('  1  as a separate user on this machine (recommended): create one with   sudo useradd -m j41-harness   and run the harness as it');
  d.io.log('  2  in a container that does not mount ~/.j41');
  d.io.log('  3  as your own user (the same user as the dispatcher)');
  d.io.log(`Plainly: ${SAME_USER_WARNING}`);
  const answer = (await d.ask('Choose 1, 2 or 3: ')).trim();
  const choice = ISOLATION_CHOICES[answer];
  if (!choice) return;
  const rec = { choice, at: new Date(d.now()).toISOString() };
  if (choice === 'same-user') {
    rec.warning = SAME_USER_WARNING;
    d.io.log(`Recorded: same user. ${SAME_USER_WARNING}`);
  } else {
    d.io.log(`Recorded: ${choice}. Doctor cannot verify it; it only warns when a harness is seen running as your user.`);
  }
  state.steps.isolation = rec;
}

/**
 * Step 6 returns the token when this run issued one, else null. It rotates nothing: a harness this run did not create
 * keeps its token (adopted as is), and a token that was shown, or lost before it was shown, is replaced only by the
 * owner (`harness rotate`). `tokenShown` is saved BEFORE the token is printed, so a crash never makes a later run
 * kill a token the owner may already have copied.
 */
async function actHarness(d, state, save) {
  const { createHarnessRegistry } = require('./harness-registry');
  const { createBuyLists } = require('./harness-buylist');
  const reg = createHarnessRegistry({ dir: d.dir, ...(d.keystore ? { keystore: d.keystore } : {}) });
  const agentId = state.steps.identity && state.steps.identity.agentId;
  const rec = state.steps.harness;
  const live = reg.list().filter((h) => !h.revokedAt);
  let h = rec && live.find((x) => x.id === rec.id);
  let token = null;
  if (!h) {
    h = live.find((x) => x.name === DEFAULT_HARNESS);
    if (h) {
      state.steps.harness = { id: h.id, name: h.name, alias: h.aliases[0] || DEFAULT_ALIAS, createdBySetup: false, tokenShown: true };
      d.io.log(`  The harness ${h.name} (${h.id}) already existed; setup keeps its token as it is.`);
    } else {
      const r = await reg.addHarness({ name: DEFAULT_HARNESS, aliases: [DEFAULT_ALIAS], buyerAgent: agentId || null });
      h = r.harness;
      token = r.token;
      state.steps.harness = { id: h.id, name: h.name, alias: DEFAULT_ALIAS, createdBySetup: true, tokenShown: true };
    }
    save();
  }
  const lists = createBuyLists({ dir: d.dir });
  lists.put(h.id, lists.get(h.id)); // an explicit entry: empty unless the owner already wrote rules
  return token;
}

// ---------------------------------------------------------------------------------------------------------------------

const stopped = (step, r) => ({ ok: false, step: step.n, stepId: step.id, detail: r.detail, fix: r.fix, mode: r.mode || null });

function announce(d, step, r) {
  const mark = r.status === 'pass' ? 'ok ' : r.status === 'warn' ? 'warn' : 'stop';
  d.io.log(`Step ${step.n}/6 ${step.name}: ${mark}  ${r.detail}`);
}

/** The guided setup. Resolves {ok:true, ...printed facts} or {ok:false, step, fix}: it prints the same. */
async function runGuidedSetup(deps = {}) {
  const d = withDefaults(deps);
  fs.mkdirSync(d.dir, { recursive: true, mode: 0o700 });
  const state = loadState(d.dir);
  const save = () => saveState(d.dir, state, d.rename);
  d.io.log('Junction41 dispatcher: guided setup (6 steps). It is safe to run again; a finished step is checked, not redone.');

  /** Check; if not done, act, save and check again; stop (with the fix printed) when still not done. */
  const runStep = async (step, check, act, done = (x) => x.status === 'pass') => {
    let r = await check();
    if (!done(r)) {
      if (act) {
        try {
          await act();
        } catch (e) {
          if (e && e.code === 'INPUT_CLOSED') {
            save();
            d.io.log(`Stopped at step ${step.n} (${step.name}): the input closed. Run \`j41-dispatcher setup\` again to resume.`);
            return stopped(step, { detail: 'the input closed', fix: 'run j41-dispatcher setup again to resume' });
          }
          throw e;
        }
        save();
        r = await check();
      }
      if (!done(r)) {
        announce(d, step, r);
        d.io.log(`  Fix: ${r.fix}`);
        return stopped(step, r);
      }
    }
    announce(d, step, r);
    return r;
  };
  const after = (n) => { save(); return d.afterStep(n); };

  let r = await runStep(stepOf(1), () => checkIdentity(d, state), () => actIdentity(d, state));
  if (r.ok === false) return r;
  await after(1);

  r = await runStep(stepOf(2), () => checkKeys(d, state), null);
  if (r.ok === false) return r;
  state.steps.identity.agentId = r.agentId;
  await after(2);

  r = await runStep(stepOf(3), () => checkChainSource(d, state), null, (x) => x.status === 'pass' || x.mode === 'not_configured_fail_closed');
  if (r.ok === false) return r;
  state.steps.chainsource = { mode: r.mode };
  await after(3);

  r = await runStep(stepOf(4), () => checkCeilings(d, state), () => actCeilings(d, state), (x) => x.status !== 'fail');
  if (r.ok === false) return r;
  await after(4);

  r = await runStep(stepOf(5), () => checkIsolation(d, state), () => actIsolation(d, state), () => Boolean(state.steps.isolation));
  if (r.ok === false) return r;
  await after(5);

  let token = null;
  r = await runStep(stepOf(6), () => checkHarness(d, state), async () => { token = await actHarness(d, state, save); });
  if (r.ok === false) return r;
  save();
  await d.afterStep(6);

  const mode = state.steps.chainsource.mode;
  const out = printEnd(d, state, token, mode);
  return { ok: true, mode, ...out };
}

function printEnd(d, state, token, mode) {
  const base = `http://127.0.0.1:${d.port}`;
  const alias = (state.steps.harness && state.steps.harness.alias) || DEFAULT_ALIAS;
  const baseUrl = `${base}/v1/harness/models/${alias}/v1`;
  const key = token || '<your harness token>';
  d.io.log('');
  d.io.log('Setup is done. Use these:');
  if (token) {
    d.io.log('');
    d.io.log('Brainbox (any OpenAI-compatible client):');
    d.io.log(`  base_url: ${baseUrl}`);
    d.io.log(`  key:      ${token}`);
    d.io.log('  The key is shown once. Keep it in the harness\'s own secret store. To get a new one: j41-dispatcher harness rotate ' + state.steps.harness.id);
  } else {
    d.io.log('');
    d.io.log('Brainbox: the harness token is not shown again (an earlier run showed it, or the harness existed before setup).');
    d.io.log(`  base_url: ${baseUrl}`);
    d.io.log(`  If you did not capture it, make a new one: j41-dispatcher harness rotate ${state.steps.harness.id}`);
  }
  d.io.log('');
  d.io.log('Junction41 MCP server (add to your MCP client config):');
  d.io.log(JSON.stringify({ mcpServers: { j41: { command: 'j41-mcp-server', env: { J41_GATEWAY_URL: base, J41_HARNESS_TOKEN: key } } } }, null, 2));
  d.io.log('');
  d.io.log('Try it (lists the models behind an alias once you hold a contract for it):');
  d.io.log('  (put the key from above in your shell first, so it is never inside a command line others can read:');
  d.io.log('   export J41_HARNESS_TOKEN=<the key shown above>)');
  d.io.log(`  curl -s -H "Authorization: Bearer $J41_HARNESS_TOKEN" ${baseUrl}/models`);
  d.io.log('');
  d.io.log(`Key-check mode: ${mode}: ${KEY_CHECK_MODES[mode]}`);
  const iso = state.steps.isolation;
  if (iso && iso.choice === 'same-user') d.io.log(`Isolation: same user. ${SAME_USER_WARNING}`);
  d.io.log('Check any time with: j41-dispatcher doctor');
  return { baseUrl, key: token, mode };
}

module.exports = {
  runGuidedSetup, setupChecks, chainSourceCheck, CHAIN_SOURCE_SETTING, setupRowsApply, harnessUsers, loadState, writeAtomic,
  KEY_CHECK_MODES, SAME_USER_WARNING, STEPS, STATE_FILE, DEFAULT_ALIAS,
};
