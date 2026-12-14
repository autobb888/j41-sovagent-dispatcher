'use strict';
/**
 * Stage 1E Task 3: the guided `setup` (no arguments) and the checks `doctor` re-runs for it.
 *
 * Six steps, in order:
 *   1 identity      a sovagent identity registered on Junction41 (existing, or new through the existing register path)
 *   2 keys          that identity's key file, and the signing broker answering
 *   3 chain-source  chainvue is reachable AND agrees with Junction41 for the identity (1C's checkIdentity); else stop
 *   4 ceilings      starting spend ceilings, and an empty buy list
 *   5 isolation     separate user, container, or same user (the owner's choice, recorded)
 *   6 harness       the first harness token (shown once)
 *
 * Every step checks the real state first and acts only when it is not already done, so a resumed run does exactly the
 * remaining work and ends as a clean run does. Every file this module writes goes through writeAtomic (a temp file in
 * the same directory, then a rename; mode 0600), so an interruption never leaves a half-written file.
 *
 * Everything outside this process (the chain, Junction41, chainvue, the signing probe, the prompts, the register path,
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
  chainvue_cross_check: 'chainvue cross-check active: a key counts only where chainvue and Junction41 agree',
  not_configured_fail_closed: 'chainvue not configured, failing closed: every key check is refused, so no contract is accepted',
  unreachable_fail_closed: 'chainvue configured but not reachable, failing closed: every key check is refused',
  mismatch_fail_closed: 'chainvue and Junction41 disagree about this identity, failing closed: its keys are refused',
});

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
  return 'mismatch_fail_closed';
}

const res = (step, status, detail, fix = null, extra = {}) => ({ id: `setup.${step.id}`, step: step.n, name: step.name, status, detail, fix, ...extra });
const stepOf = (n) => STEPS[n - 1];

// ---------------------------------------------------------------------------------------------------------------------
// The default dependencies (production). Tests pass their own.

function defaultBrokerProbe() {
  if (process.env.J41_SIGNING_BROKER === '0') return { ok: false, detail: 'J41_SIGNING_BROKER=0 turns the signing broker off' };
  try {
    require('./sign-channel-host');
    const { signGenericMessage } = require('./sign-broker');
    const { generateKeypair } = require('./keygen');
    // A throwaway key: the probe never touches a real one.
    const k = generateKeypair('verustest');
    const r = signGenericMessage({ message: 'j41 setup probe', wif: k.wif, network: 'verustest' });
    return r.ok ? { ok: true, detail: 'the signing broker signs' } : { ok: false, detail: `the signing broker refused a probe: ${r.reason}` };
  } catch (e) {
    return { ok: false, detail: `the signing broker is not available: ${String((e && e.message) || e).slice(0, 160)}` };
  }
}

/** Where the dispatcher's own sockets and its peers' are, on Linux: uids of connections made to the gateway port. */
function defaultProcNetTcp() {
  const out = [];
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    try { out.push(fs.readFileSync(f, 'utf8')); } catch { /* not Linux */ }
  }
  return out.length ? out.join('\n') : null;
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
    registerIdentity: deps.registerIdentity || null,
    // () => ({ j41, chainvue }): the two sources checkIdentity compares. chainvue {} = not configured.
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

function identityRow(d, state) {
  const { classifyIdentities } = require('./doctor');
  const rows = classifyIdentities(path.join(d.dir, 'agents'));
  const want = state.steps.identity && state.steps.identity.agentId;
  const ready = (r) => r.onChain;
  return (want && rows.find((r) => r.id === want && ready(r))) || rows.find(ready) || null;
}

function checkIdentity(d, state) {
  const step = stepOf(1);
  const row = identityRow(d, state);
  if (row) return res(step, 'pass', `${row.identity} (${row.iAddress}) is registered, held by ${row.id}`, null, { row });
  return res(step, 'fail', 'no sovagent identity is registered on this machine', 'j41-dispatcher setup (answer the name), or: j41-dispatcher setup <agent-id> <identity-name>');
}

function checkKeys(d, state) {
  const step = stepOf(2);
  const row = identityRow(d, state);
  if (!row) return res(step, 'fail', 'no registered identity to hold keys', 'finish step 1 first: j41-dispatcher setup');
  const keysFile = path.join(d.dir, 'agents', row.id, 'keys.json');
  const keys = readJson(keysFile);
  if (!keys) return res(step, 'fail', `${keysFile} is missing or unreadable`, `j41-dispatcher setup ${row.id} ${row.identity}`);
  const probe = d.brokerProbe();
  if (!probe.ok) {
    return res(step, 'fail', `signing broker missing: ${probe.detail}`, 'reinstall the dispatcher (npm install -g @junction41/dispatcher) and unset J41_SIGNING_BROKER=0, then run: j41-dispatcher doctor');
  }
  return res(step, 'pass', `keys for ${row.id} present; ${probe.detail}`);
}

/** Step 3 is the one live check: chainvue reachable AND agreeing with Junction41 for the owner's identity. */
async function checkChainSource(d, state) {
  const step = stepOf(3);
  const row = identityRow(d, state);
  if (!row) return res(step, 'fail', 'no registered identity to check', 'finish step 1 first: j41-dispatcher setup');
  const fixFor = (mode) => {
    if (mode === 'not_configured_fail_closed') {
      return 'this dispatcher version has no chainvue source yet, so this step stays closed (fail closed, no contract is accepted) until a version with one is installed; nothing else is wrong with your setup';
    }
    if (mode === 'unreachable_fail_closed') return 'check that the chainvue source answers from this machine, then run j41-dispatcher setup again';
    return `chainvue and Junction41 disagree about ${row.iAddress}; wait a few blocks and run j41-dispatcher setup again, and if it persists tell Junction41 support`;
  };
  if (!d.sources) {
    return res(step, 'fail', KEY_CHECK_MODES.not_configured_fail_closed, fixFor('not_configured_fail_closed'), { mode: 'not_configured_fail_closed' });
  }
  const { createKeyChecker, createKeyCheckState } = require('./access-contract-keycheck');
  let src;
  try { src = await d.sources(); } catch (e) {
    return res(step, 'fail', `${KEY_CHECK_MODES.unreachable_fail_closed} (${String((e && e.message) || e).slice(0, 120)})`, fixFor('unreachable_fail_closed'), { mode: 'unreachable_fail_closed' });
  }
  const configured = Boolean(src.chainvue && typeof src.chainvue.getIdentityAt === 'function');
  const checker = createKeyChecker({
    j41: src.j41, chainvue: require('./access-contract-keycheck').chainvueSource(src.chainvue || {}), client: src.client || null,
    state: createKeyCheckState(path.join(d.dir, 'agents', row.id)), network: src.network || 'verustest',
  });
  let r;
  try { r = await checker.checkIdentity(row.iAddress); } catch (e) {
    return res(step, 'fail', `Junction41 could not be read: ${String((e && e.message) || e).slice(0, 120)}`, 'check that Junction41 answers from this machine (j41-dispatcher doctor), then run j41-dispatcher setup again', { mode: 'unreachable_fail_closed' });
  }
  if (r.ok !== true) {
    const mode = modeFromReason(r.reason, configured);
    return res(step, 'fail', `${KEY_CHECK_MODES[mode]} [${r.reason}]`, fixFor(mode), { mode });
  }
  return res(step, 'pass', KEY_CHECK_MODES.chainvue_cross_check, null, { mode: 'chainvue_cross_check' });
}

function checkCeilings(d, state) {
  const step = stepOf(4);
  const rec = state.steps.ceilings;
  const buylists = path.join(d.dir, 'buylists.json');
  if (!rec || !fs.existsSync(buylists)) return res(step, 'fail', 'starting spend ceilings and the empty buy list are not written', 'j41-dispatcher setup');
  const lists = (readJson(buylists) || {}).lists || {};
  const open = Object.entries(lists).filter(([, rules]) => Array.isArray(rules) && rules.some((r) => r && r.effect === 'allow'));
  const note = open.length ? `; ${open.length} harness(es) have allow rules you wrote: review them with j41-dispatcher buylist show <id>` : '; the buy list starts empty, so every purchase waits for your approval';
  return res(step, open.length ? 'warn' : 'pass', `at most ${rec.max_sends_per_hour} sends an hour${note}`, open.length ? 'j41-dispatcher buylist show <harness-id>' : null);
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

function checkHarnessUser(d, state) {
  const id = 'setup.harness-user';
  const base = { id, step: 6, name: 'Harness user' };
  const reg = checkHarness(d, state);
  if (reg.status !== 'pass') return { ...base, status: 'skip', detail: 'no harness registered', fix: null };
  const users = harnessUsers(d.procNetTcp(), d.port);
  if (users === null || d.uid === null) {
    return { ...base, status: 'warn', detail: 'doctor cannot tell which user the harness runs as on this system; if it runs as you it can read your keys and act as the owner', fix: 'run the harness as another user or in a container without ~/.j41' };
  }
  if (users.includes(0) && d.uid !== 0) {
    return { ...base, status: 'warn', detail: `a connection to the gateway on port ${d.port} runs as root (uid 0); root can read ~/.j41/dispatcher and act as the owner`, fix: 'run the harness as an ordinary separate user or in a container without ~/.j41' };
  }
  if (users.includes(d.uid)) {
    return { ...base, status: 'warn', detail: `a connection to the gateway on port ${d.port} runs as your user (uid ${d.uid}); that harness can read ~/.j41/dispatcher and act as the owner`, fix: 'run the harness as another user or in a container without ~/.j41' };
  }
  if (!users.length) {
    return { ...base, status: 'warn', detail: 'no harness is connected right now, so doctor cannot tell which user it runs as', fix: 'start the harness and run j41-dispatcher doctor again' };
  }
  return { ...base, status: 'pass', detail: `the harness connection runs as uid ${users.join(', ')}, not your user (uid ${d.uid})`, fix: null };
}

/** Every step's check, one result per step (plus the harness-user line). `doctor` prints them; setup uses them. */
async function setupChecks(deps = {}) {
  const d = withDefaults(deps);
  const state = loadState(d.dir);
  const started = fs.existsSync(path.join(d.dir, STATE_FILE));
  if (!started) {
    return STEPS.map((s) => ({ id: `setup.${s.id}`, step: s.n, name: s.name, status: 'warn', detail: 'guided setup has not run on this machine', fix: 'j41-dispatcher setup' }));
  }
  return [
    checkIdentity(d, state), checkKeys(d, state), await checkChainSource(d, state), checkCeilings(d, state),
    checkIsolation(d, state), checkHarness(d, state), checkHarnessUser(d, state),
  ];
}

// ---------------------------------------------------------------------------------------------------------------------
// The actions.

async function actIdentity(d, state) {
  if (!d.registerIdentity) throw new Error('this build cannot register an identity here');
  const agentId = (await d.ask(`Name for this sovagent's local slot [${DEFAULT_AGENT_ID}]: `)).trim() || DEFAULT_AGENT_ID;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(agentId)) throw new Error('A local slot name is letters, digits, dot, dash or underscore');
  const name = (await d.ask('Identity name to register or reuse (the name your sovagent is known by on Junction41): ')).trim();
  if (!name) return;
  await d.registerIdentity({ agentId, name });
  state.steps.identity = { agentId, name };
}

function actCeilings(d, state) {
  let current = {};
  try { current = d.loadConfig().refund_limits || {}; } catch { /* the defaults apply */ }
  const hourly = Number.isFinite(current.max_sends_per_hour) && current.max_sends_per_hour < 10
    ? current.max_sends_per_hour : STARTING_CEILINGS.max_sends_per_hour;
  if (Number.isFinite(current.max_sends_per_hour) && current.max_sends_per_hour > hourly) {
    d.io.log(`  Lowering refund_limits.max_sends_per_hour from ${current.max_sends_per_hour} to ${hourly} as a starting ceiling; raise it in config.toml when you need to.`);
  }
  d.saveConfig({ refund_limits: { max_sends_per_hour: hourly } });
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
  if (!state.steps.identity) state.steps.identity = { agentId: r.row.id, name: r.row.identity };
  await after(1);

  r = await runStep(stepOf(2), () => checkKeys(d, state), null);
  if (r.ok === false) return r;
  await after(2);

  r = await runStep(stepOf(3), () => checkChainSource(d, state), null);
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
  d.io.log(`  curl -s -H "Authorization: Bearer ${key}" ${baseUrl}/models`);
  d.io.log('');
  d.io.log(`Key-check mode: ${mode}: ${KEY_CHECK_MODES[mode]}`);
  const iso = state.steps.isolation;
  if (iso && iso.choice === 'same-user') d.io.log(`Isolation: same user. ${SAME_USER_WARNING}`);
  d.io.log('Check any time with: j41-dispatcher doctor');
  return { baseUrl, key: token, mode };
}

module.exports = {
  runGuidedSetup, setupChecks, harnessUsers, loadState, writeAtomic,
  KEY_CHECK_MODES, SAME_USER_WARNING, STEPS, STATE_FILE, DEFAULT_ALIAS,
};
