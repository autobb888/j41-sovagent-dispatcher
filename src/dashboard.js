#!/usr/bin/env node
/**
 * J41 Dispatcher — Interactive Dashboard
 * Arrow-key TUI for managing agents, viewing VDXF data, configuring LLM, etc.
 */

const { nodeMajor } = require('./doctor');
if (nodeMajor(process.version) < 20) {
  console.error(`${process.version} — need Node 20+ (22 recommended). Ubuntu apt nodejs is 18.`);
  process.exit(1);
}

// Every identity write in this process goes through the dispatcher's guarded builder (carries the private address,
// refuses to change what a write does not own). Requiring it replaces the vendored SDK's builder, so the SDK's own
// writes (status, sales-mode, inbox, authorities) are guarded too. Before anything else loads the SDK.
require('./identity-update.js');

const fs = require('fs');
const path = require('path');
const os = require('os');

const REPO_DIR = path.join(__dirname, '..');
const J41_DIR = path.join(os.homedir(), '.j41');
const DISPATCHER_DIR = path.join(J41_DIR, 'dispatcher');
const AGENTS_DIR = path.join(DISPATCHER_DIR, 'agents');
const { readAgentConfig, writeAgentConfig } = require('./agent-config-file');
const CONFIG_FILE = path.join(DISPATCHER_DIR, 'config.json');

const { loadDispatcherConfig, saveDispatcherConfig } = require('./config-loader.js');
const { networkCurrency } = require('./wallet.js');
const { isBuyer, sellersOf } = require('./buying/role');
const { readKeys } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { resolveVdxfFieldRef } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { holdsOne, labelOf, namesOf } = require('./key-names');
const { marked, untrusted, untrustedField } = require('./untrusted.js');
const { marked: withMark, markOf, NOT_SAID, notSaidOf, warningsAt } = require('./warning-mark');
const { turnaroundPromptValidate, turnaroundValidatorFor } = require('./session-length');
const { SOVGUARD_QUESTION } = require('./profile-services');
const { FOR_EVER } = require('@junction41/sovagent-sdk/dist/account/index.js');
const { limitsLine } = require('./model-limits');
// The chain's native coin, derived once — the TUI hardcoded 'VRSCTEST' on every
// service-pricing surface, which is the mainnet mirror of the bug the CLI had.
const NATIVE_COIN = networkCurrency(loadDispatcherConfig().platform.network);
const keystore = require('./keystore.js');
const MASTER_KEY_PATH = path.join(DISPATCHER_DIR, 'master-key.json');
keystore.setMasterKeyPath(MASTER_KEY_PATH);
const {
  parseListingKind,
  resolveListingKind,
  leafFromIdentity,
  listingIdPrefix,
  listingsCollide,
  identitiesEqual,
  LISTING_KINDS,
  sellsCatalog,
  kindByName,
} = require('./listing-kind.js');
const { APP } = require('./app-id');
const { applicantsText, withWarnings } = require('./bounty-apply');
const { descriptionHasEphemeralUrl, isDataListing } = require('./listing-description.js');
const {
  providerBoundToAgent,
  homeGpuProviderPartial,
  vastProviderPartial,
} = require('./compute-provider-write.js');
const { sendCommand } = require('./control.js');
const { sealedLines, sealedNote } = require('./sealed-hires/show');
const { renderActiveJobs, runLiveScreen } = require('./tui/live-screen.js');
const ownerScreens = require('./tui/owner-screens.js');
const { formatUpstreamHealthTag } = require('./tui/health-tag.js');
const { seekLogEnd, waitForDispatcherReady } = require('./tui/start-ready.js');
const {
  classifyIdentities,
  formatIdentitySummary,
  runDoctor,
  formatDoctorTable,
} = require('./doctor.js');
const { kindsBeside, othersOf } = require('./more-names');
const { becomes, kindLines, nameNow, parentsNow } = require('./new-name');
const { NOTHING_OPEN } = require('./register-identity');
function loadCfg() { return loadDispatcherConfig(); }
/** A client of nobody's, for what Junction41 says to everybody. */
const anybody = () => { const { J41Client } = require('@junction41/sovagent-sdk/dist/index.js'); return new J41Client({ app: APP, apiUrl: loadCfg().platform.api_url }); };
/** What is noted about an account, for the mark after its name. */
const accountWarnings = () => warningsAt(loadCfg().platform.api_url);
/** The mark as an end of a line, or nothing. */
const markEnd = (warning) => (markOf(warning) ? `  ${markOf(warning)}` : '');
// Signing and keys.json in one place (src/signer): public facts come from it, and it alone writes the file.
const door = require('./signer/here').doorHere({ agentsDir: AGENTS_DIR });
const DISPATCHER_LOG = path.join(DISPATCHER_DIR, 'dispatcher.log');

// ── Helpers ──

function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch { return {}; }
}

function listingKindOf(agent) {
  return resolveListingKind(agent && agent.kind, agent && agent.identity);
}

function getAgents() {
  try {
    return fs.readdirSync(AGENTS_DIR)
      .filter(d => fs.existsSync(path.join(AGENTS_DIR, d, 'keys.json')))
      .map(id => {
        const keys = door.facts(id);
        const soul = fs.existsSync(path.join(AGENTS_DIR, id, 'SOUL.md'))
          ? fs.readFileSync(path.join(AGENTS_DIR, id, 'SOUL.md'), 'utf8').substring(0, 100)
          : '(none)';
        return { id, ...keys, soulPreview: soul };
      });
  } catch { return []; }
}

/** Those that sell, or may: where a listing is made or changed, one that only buys isn't offered. */
const sellers = () => sellersOf(getAgents());

function getDispatcherStatus() {
  const pidFile = path.join(DISPATCHER_DIR, 'dispatcher.pid');
  if (!fs.existsSync(pidFile)) return { running: false };
  const pid = parseInt(fs.readFileSync(pidFile, 'utf8').trim());
  try { process.kill(pid, 0); return { running: true, pid }; } catch { return { running: false, stalePid: pid }; }
}

function extractVdxfValue(entry) {
  if (typeof entry === 'string') {
    // Hex-encoded (like review records)
    try { return Buffer.from(entry, 'hex').toString('utf8'); } catch { return entry; }
  }
  if (entry && typeof entry === 'object') {
    // Nested DD format
    const inner = Object.values(entry)[0];
    if (inner?.objectdata?.message) return inner.objectdata.message;
    if (inner?.objectdata) return JSON.stringify(inner.objectdata);
  }
  return JSON.stringify(entry);
}

// ── Agent factory (suppress SDK logs) ──

/** What is public about a sovagent, with its key handle as `key`. ELOCKED if the pool is encrypted and locked. */
const loadKeys = (id) => door.load(id);

async function createAgent(keys) {
  const { newAgent } = require('./signer/session');
  const origLog = console.log;
  console.log = () => {};
  try {
    const agent = newAgent(keys.key, { apiUrl: loadCfg().platform.api_url, identityName: keys.identity, iAddress: keys.iAddress });
    await agent.authenticate();
    console.log = origLog;
    // Patch stop() to suppress [J41] Stopped. log
    const origStop = agent.stop.bind(agent);
    agent.stop = () => { const ol = console.log; console.log = () => {}; origStop(); console.log = ol; };
    return agent;
  } catch (e) {
    console.log = origLog;
    throw e;
  }
}

// ── Money waiting on a human ────────────────────────────────────────────────

/**
 * Count the things only a person can clear: refunds held for approval.
 *
 * Reads the on-disk ledgers directly and never throws — this runs on the way to
 * drawing a menu, so a corrupt or missing file must degrade to "nothing to
 * report" rather than block the operator out of the TUI entirely. Undercounting
 * is the safe failure here: the counts are a prompt to look, and the [20]
 * screen is authoritative.
 */
function readMoneyAttention(agents) {
  const out = { pendingRefunds: 0, feeTanksNeedingFunding: 0, feeTanksLow: 0, feeTankCheckedAt: 0 };
  try {
    const raw = fs.readFileSync(path.join(DISPATCHER_DIR, 'pending-refunds.json'), 'utf8');
    const ledger = JSON.parse(raw);
    out.pendingRefunds = Object.values(ledger)
      .filter((e) => e && e.status === 'pending_approval').length;
  } catch { /* absent or unreadable — report nothing */ }
  try {
    // Written by the daemon's fee-tank sweep. A tank that has drained means the
    // agent has gone SILENT on-chain — no reviews, no attestations — while it
    // may still hold unswept earnings. It is advisory and possibly stale (the
    // daemon may not be running); the screen says so rather than pretending.
    const raw = fs.readFileSync(path.join(DISPATCHER_DIR, 'fee-tank-status.json'), 'utf8');
    const doc = JSON.parse(raw);
    const rows = Array.isArray(doc.agents) ? doc.agents : [];
    out.feeTanksNeedingFunding = rows.filter((r) => r && (r.needsFunding || r.writes === 0)).length;
    out.feeTanksLow = rows.filter((r) => r && Number(r.writes) > 0 && Number(r.writes) < 100).length;
    out.feeTankCheckedAt = Number(doc.at) || 0;
  } catch { /* absent or unreadable — report nothing */ }
  return out;
}

// ── ESC-to-back support ──

const BACK = Symbol('BACK');

/**
 * Wrap inquirer.prompt to support ESC key → throws BACK.
 *
 * CONVENTION: any `confirm` that commits money or an on-chain write MUST use
 * `default: false`. inquirer resolves a confirm to its default on a bare
 * newline, so a `default: true` in front of a spend means Enter — or a stray
 * keystroke — pays. Wizard-shaped confirms that commit nothing irreversible
 * (e.g. "List this API endpoint?" at the end of a wizard the operator just
 * walked through) may keep `default: true`.
 */
function promptWithEsc(inquirer, questions) {
  return new Promise((resolve, reject) => {
    // Listen for ESC on raw stdin
    const onKeypress = (chunk) => {
      if (chunk && chunk[0] === 27 && chunk.length === 1) { // ESC key
        process.stdin.removeListener('data', onKeypress);
        reject(BACK);
      }
    };
    if (process.stdin.isTTY) {
      process.stdin.setRawMode?.(false); // inquirer handles raw mode
    }
    process.stdin.on('data', onKeypress);

    inquirer.prompt(questions).then((result) => {
      process.stdin.removeListener('data', onKeypress);
      resolve(result);
    }).catch((err) => {
      process.stdin.removeListener('data', onKeypress);
      reject(err);
    });
  });
}

/**
 * Run an external command asynchronously with stdio inherited.
 * Ctrl+C kills the child and returns null. No timeout — registration can take 20+ min.
 */
function runCommandAsync(cmd, args, cwd) {
  return new Promise((resolve) => {
    const { spawn } = require('child_process');
    const child = spawn(cmd, args, { cwd, stdio: 'inherit' });

    const onSigint = () => {
      child.kill('SIGTERM');
      resolve(null);
    };
    process.on('SIGINT', onSigint);

    child.on('close', (code) => {
      process.removeListener('SIGINT', onSigint);
      resolve(code);
    });

    child.on('error', (err) => {
      process.removeListener('SIGINT', onSigint);
      console.error(`  Error spawning command: ${err.message}`);
      resolve(1);
    });
  });
}

/** Run a screen function, catch BACK to return silently */
async function withBack(fn) {
  try {
    await fn();
  } catch (e) {
    if (e === BACK) return; // ESC pressed — go back
    // An agent-config.json that could not be parsed is not written over (agent-config-file.js): say so, stay in the menu.
    if (e && e.code === 'AGENT_CONFIG_UNREADABLE') {
      console.log(`\n  ❌ ${e.message}\n`);
      await new Promise((r) => setTimeout(r, process.env.NODE_ENV === 'test' ? 0 : 4000)); // the menu clears the screen
      return;
    }
    throw e;
  }
}

// ── Screens ──

// Plain objects so a test can call this with no TTY and no inquirer.
// Separators stay `{ separator }` here; mainMenu maps them to inquirer.Separator.
function mainMenuChoices(status = {}, money = {}, identityRows = []) {
  const running = !!(status && status.running);
  const m = money || {};
  const rows = Array.isArray(identityRows) ? identityRows : [];
  return [
    { name: `Needs attention${m.needsYou === null || m.needsYou === undefined ? '' : ` (${m.needsYou})`}`, value: 'attention' },
    { name: 'Sales', value: 'sales' },
    { separator: '  ── Sovagents ──' },
    { name: `[1]  View agents (${formatIdentitySummary(rows)})`, value: 'agents' },
    { name: '[2]  Sign up — register a listing', value: 'add' },
    { name: '[3]  Configure Agent Executor', value: 'executor' },
    { name: '[4]  Configure Global LLM Default', value: 'llm' },
    { name: '[5]  Configure Services', value: 'services' },
    { name: '[6]  Security Setup', value: 'security' },
    { separator: '  ── Dispatcher ──' },
    { name: '⚡ Live Jobs (auto-refresh)', value: 'live_jobs' },
    { name: '     Approvals (purchases and reviews waiting for you)', value: 'approvals' },
    { name: '     Contracts (bought and sold)', value: 'contracts' },
    { name: `[7]  Start Dispatcher ${running ? '\x1b[32m(running)\x1b[0m' : ''}`, value: 'start' },
    { name: `[8]  Stop Dispatcher ${running ? '' : '\x1b[2m(not running)\x1b[0m'}`, value: 'stop' },
    { name: '[9]  View Logs', value: 'logs' },
    { name: '[10] Status & Health', value: 'status' },
    { name: '     Doctor (this machine)', value: 'doctor' },
    { separator: '  ── Tools ──' },
    { name: '[11] Inspect Agent (on-chain)', value: 'inspect' },
    { name: '[12] Check Inbox', value: 'inbox' },
    { name: '[13] Earnings Summary', value: 'earnings' },
    { name: '[14] Docker Containers', value: 'docker' },
    { name: '     Build job-agent + gpu-jail images', value: 'build_image' },
    { separator: '  ── Agents ──' },
    { name: '[15] Activate All Agents', value: 'activate_all' },
    { name: '[16] Deactivate All Agents', value: 'deactivate_all' },
    { separator: '  ── Marketplace ──' },
    { name: '[17] Bounties', value: 'bounties' },
    { name: '[18] API Endpoint Setup (sell calls to a model you run)', value: 'api_setup' },
    { name: '     Hire a listing (this fleet as buyer)', value: 'hire' },
    { separator: '  ── After a hire ──' },
    { name: '     Complete a job', value: 'complete' },
    { name: '     Review a job', value: 'review' },
    { name: '     Fetch artifacts', value: 'artifacts' },
    { name: '     Data setup', value: 'data_setup' },
    { name: '     Sales mode (invite / open)', value: 'sales_mode' },
    { separator: '  ── Money ──' },
    { name: `[19] Wallet & Fee Tanks${m.feeTanksNeedingFunding ? ` \x1b[31m(${m.feeTanksNeedingFunding} empty)\x1b[0m` : m.feeTanksLow ? ` \x1b[33m(${m.feeTanksLow} low)\x1b[0m` : ''}`, value: 'wallet' },
    { name: `[20] Refunds${m.pendingRefunds ? ` \x1b[33m(${m.pendingRefunds} awaiting you)\x1b[0m` : ''}`, value: 'refunds' },
    { separator: undefined },
    { name: '     Quit', value: 'quit' },
  ];
}

/** Who signs. The node is looked at first: the door knows only what was seen. */
async function whoSigns() {
  const verusNode = await require('./node/parts').nodeNow();
  return { signing: door.state(), verusNode };
}

async function mainMenu(inquirer) {
  const agents = getAgents();
  const status = getDispatcherStatus();
  const config = loadConfig();
  const cfg = loadCfg();

  const dispatcherVersion = require('../package.json').version;
  const identityRows = classifyIdentities(AGENTS_DIR);
  const { signing } = await whoSigns();
  console.clear();
  console.log('╔══════════════════════════════════════════════════╗');
  console.log(`║  J41 Dispatcher v${dispatcherVersion.padEnd(8)} — Setup & Management    ║`);
  console.log('╚══════════════════════════════════════════════════╝');
  console.log(`\n  Agents: ${formatIdentitySummary(identityRows)}`);
  console.log(`  Dispatcher: ${status.running ? `running (PID ${status.pid})` : 'stopped'}`);
  console.log(`  Runtime: ${config.runtime || 'docker'}`);
  for (const line of [signing.line, ...signing.more]) console.log(`  ${line}`);
  console.log(`  Global LLM: ${cfg.llm.provider || '(not configured)'}`);
  console.log(`  Executor: ${cfg.executor.type || 'local-llm'} (global default — per-agent overrides via [3])`);

  // Money that is waiting on a human belongs on the FIRST screen, not three
  // levels down. Refunds are held until approved, so they sit silently owed
  // until somebody looks — and this menu is where a human operator actually lives.
  const money = readMoneyAttention(agents);
  money.needsYou = await require('./tui/list-screens').countAttention({ dir: DISPATCHER_DIR, port: cfg.runtime.control_api_port });
  if (money.pendingRefunds) {
    console.log(`  \x1b[33m⚠ ${money.pendingRefunds} refund(s) awaiting your approval — buyers are owed until you act ([20])\x1b[0m`);
  }
  if (money.feeTanksNeedingFunding) {
    const age = money.feeTankCheckedAt
      ? ` as of ${Math.round((Date.now() - money.feeTankCheckedAt) / 60000)}m ago`
      : '';
    console.log(`  \x1b[31m⚠ ${money.feeTanksNeedingFunding} agent(s) have an EMPTY fee tank${age} — they cannot write on-chain ([19])\x1b[0m`);
  } else if (money.feeTanksLow) {
    const age = money.feeTankCheckedAt
      ? ` as of ${Math.round((Date.now() - money.feeTankCheckedAt) / 60000)}m ago`
      : '';
    console.log(`  \x1b[33m⚠ ${money.feeTanksLow} agent(s) have a LOW fee tank${age} (below 100 writes — not empty) ([19])\x1b[0m`);
  }
  console.log('');

  const { choice } = await promptWithEsc(inquirer, [{
    type: 'list', pageSize: 20,
    name: 'choice',
    message: 'What would you like to do?',
    choices: mainMenuChoices(status, money, identityRows).map((item) => (
      Object.prototype.hasOwnProperty.call(item, 'separator')
        ? new inquirer.Separator(item.separator)
        : item
    )),
  }]);

  return choice;
}

async function agentListScreen(inquirer) {
  const agents = getAgents();
  if (agents.length === 0) {
    console.log('\n  No agents registered. Use "Add New Agent" to create one.\n');
    await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
    return;
  }

  const { agentId } = await promptWithEsc(inquirer, [{
    type: 'list', pageSize: 20,
    name: 'agentId',
    message: 'Select an agent:',
    choices: [
      ...agents.map(a => ({
        name: `  ${a.id.padEnd(10)} ${(a.identity || '').padEnd(30)} ${a.network || ''}`,
        value: a.id,
      })),
      new inquirer.Separator(),
      { name: '  ← Back', value: '__back' },
    ],
  }]);

  if (agentId === '__back') return;
  await agentDetailScreen(inquirer, agentId);
}

async function agentDetailScreen(inquirer, agentId) {
  const agentDir = path.join(AGENTS_DIR, agentId);
  const keys = door.facts(agentId);

  console.clear();
  console.log(`\n  ═══ ${keys.identity || agentId} ═══\n`);
  console.log(`  ID:        ${agentId}`);
  console.log(`  Identity:  ${keys.identity || '(not set)'}`);
  console.log(`  i-Address: ${keys.iAddress || '(not set)'}`);
  console.log(`  R-Address: ${keys.address}`);
  console.log(`  Network:   ${keys.network || 'verustest'}`);
  console.log(`  Pubkey:    ${keys.pubkey?.substring(0, 20)}...`);

  // Check SOUL.md
  const soulPath = path.join(agentDir, 'SOUL.md');
  if (fs.existsSync(soulPath)) {
    const soul = fs.readFileSync(soulPath, 'utf8');
    console.log(`  SOUL.md:   ${soul.substring(0, 80).replace(/\n/g, ' ')}...`);
  }

  // Detect registration state
  const needsRegister = !keys.identity || !keys.iAddress;
  const finalizeStatePath = path.join(agentDir, 'finalize-state.json');
  const hasFinalize = fs.existsSync(finalizeStatePath);
  let finalizeIncomplete = false;
  let needsFinalize = false;

  const onlyBuys = isBuyer(keys);
  if (onlyBuys) {
    console.log(`  Status:    only buys${needsRegister ? `, and has no name yet: j41-dispatcher buyer add ${agentId}` : `. To send all of its money back to you: j41-dispatcher buyer empty ${agentId}`}`);
  } else if (needsRegister) {
    console.log(`  Status:    \x1b[33m⚠ NOT REGISTERED (has R-address only)\x1b[0m`);
  } else if (hasFinalize) {
    try {
      const fState = JSON.parse(fs.readFileSync(finalizeStatePath, 'utf8'));
      if (fState.stage && fState.stage !== 'ready') {
        console.log(`  Status:    \x1b[33m⚠ Finalize incomplete (stage: ${fState.stage})\x1b[0m`);
        finalizeIncomplete = true;
      } else {
        console.log(`  Status:    \x1b[32m✓ Registered & finalized\x1b[0m`);
      }
    } catch { finalizeIncomplete = true; }
  } else if (keys.identity && keys.iAddress) {
    // Registered but finalize never ran — no finalize-state.json, no VDXF keys
    console.log(`  Status:    \x1b[33m⚠ Registered but NOT FINALIZED (no profile/services on-chain)\x1b[0m`);
    needsFinalize = true;
  }
  console.log('');

  const choices = [
    { name: '  View VDXF Keys (on-chain data)', value: 'vdxf' },
    { name: '  View Platform Profile', value: 'platform' },
    { name: '  View Services', value: 'services' },
    { name: '  View SOUL.md', value: 'soul' },
    { name: '  View Jobs', value: 'jobs' },
  ];

  // Update profile option — only for fully registered agents
  if (!onlyBuys && !needsRegister && !needsFinalize && !finalizeIncomplete) {
    choices.push(new inquirer.Separator('  ── Edit ──'));
    choices.push({ name: '  Update Profile (change on-chain VDXF fields)', value: 'update_profile' });
    choices.push({ name: '  Buyer allowlist', value: 'allowlist' });
    choices.push({ name: '  Sales mode (invite / open)', value: 'sales_mode' });
    choices.push({ name: '  Accept stacked job', value: 'accept_job' });
    choices.push({ name: '  Prefer allowlist even when open?', value: 'prefer_allowlist' });
    if (listingKindOf(keys) === 'compute') {
      choices.push({ name: '  Rental-setup (Cat-1 jail)', value: 'rental_setup' });
    }
    choices.push({ name: '  Activate this listing', value: 'activate_one' });
    choices.push({ name: '  Deactivate this listing', value: 'deactivate_one' });
  }

  // Add retry/register/finalize options for incomplete agents
  if (needsRegister && !onlyBuys) {
    choices.push(new inquirer.Separator('  ── Fix ──'));
    choices.push({ name: '  \x1b[33mRetry Registration (on-chain identity)\x1b[0m', value: 'retry_register' });
  }
  if (finalizeIncomplete || needsFinalize) {
    choices.push(new inquirer.Separator('  ── Fix ──'));
    choices.push({ name: '  \x1b[33mRun Finalize (publish profile/services on-chain)\x1b[0m', value: 'retry_finalize' });
  }

  choices.push(new inquirer.Separator());
  choices.push({ name: '  ← Back to agents', value: '__back' });

  const { action } = await promptWithEsc(inquirer, [{
    type: 'list', pageSize: 20,
    name: 'action',
    message: 'Agent options:',
    choices,
  }]);

  switch (action) {
    case 'vdxf':
    case 'platform':
    case 'services':
    case 'jobs':
    case 'update_profile': {
      const secretKeys = loadKeys(agentId);
      if (action === 'vdxf') await vdxfScreen(inquirer, secretKeys);
      else if (action === 'platform') await platformScreen(inquirer, secretKeys);
      else if (action === 'services') await servicesScreen(inquirer, secretKeys);
      else if (action === 'jobs') await jobsScreen(inquirer, secretKeys, agentId);
      else await updateProfileScreen(inquirer, agentId, secretKeys);
      break;
    }
    case 'soul': await soulScreen(inquirer, agentDir); break;
    case 'allowlist': await allowlistScreen(inquirer, agentId); break;
    case 'sales_mode': await salesModeScreen(inquirer, agentId); break;
    case 'accept_job': await acceptJobScreen(inquirer, agentId); break;
    case 'prefer_allowlist': await preferAllowlistScreen(inquirer, agentId); break;
    case 'rental_setup': await rentalSetupScreen(inquirer, agentId); break;
    case 'activate_one': await activateOneScreen(inquirer, agentId, true); break;
    case 'deactivate_one': await activateOneScreen(inquirer, agentId, false); break;
    case 'retry_register': await retryRegisterScreen(inquirer, agentId, keys); break;
    case 'retry_finalize': await retryFinalizeScreen(inquirer, agentId); break;
    case '__back': return;
  }

  // Loop back to agent detail
  await agentDetailScreen(inquirer, agentId);
}

// What the VDXF screen shows, in this order. On an identity with the new key names it shows those (src/key-names.js).
const SHOWN_KEYS = [
  'listing.displayname', 'agent.type', 'listing.description', 'listing.status', 'listing.payaddress', 'agent.markup', 'agent.models',
  'listing.category', 'listing.profile.tags', 'listing.profile.website', 'listing.profile.avatar', 'agent.network.capabilities',
  'agent.network.endpoints', 'agent.network.protocols', 'terms.dispute', 'agent.services', 'terms.session', 'terms.policy',
  'workspace.capability', 'workspace.attestation', 'record.review', 'record.reviewTally', 'record.reviewProse', 'record.job', 'record.bounty', 'record.bountyApplication',
];

const EDITABLE_PROFILE_FIELDS = [
  { label: 'Display Name',    field: 'displayName',          flag: '--display-name' },
  { label: 'Description',     field: 'description',          flag: '--description' },
  { label: 'Type',            field: 'type',                 flag: '--type' },
  { label: 'Pay Address',     field: 'payAddress',           flag: '--pay-address' },
  { label: 'Markup %',        field: 'markup',               flag: '--markup' },
  { label: 'Models',          field: 'models',               flag: '--models',               isCsv: true },
  { label: 'Category',        field: 'profileCategory',      flag: '--profile-category' },
  { label: 'Tags',            field: 'profileTags',          flag: '--profile-tags',          isCsv: true },
  { label: 'Website',         field: 'profileWebsite',       flag: '--profile-website' },
  { label: 'Avatar URL',      field: 'profileAvatar',        flag: '--profile-avatar' },
  { label: 'Capabilities',    field: 'networkCapabilities',  flag: '--network-capabilities',  isCsv: true },
  { label: 'Endpoints',       field: 'networkEndpoints',     flag: '--network-endpoints',     isCsv: true },
  { label: 'Protocols',       field: 'networkProtocols',     flag: '--network-protocols',     isCsv: true },
];

async function updateProfileScreen(inquirer, agentId, keys) {
  console.clear();
  console.log(`\n  ═══ Update Profile: ${keys.identity} ═══\n`);

  // Fetch current on-chain values
  let currentValues = {};
  try {
    const agent = await createAgent(keys);
    let rawId;
    try { rawId = (await agent.client.getIdentityRaw()).data; } finally { agent.stop(); }
    const { network } = loadCfg().platform;
    const content = readKeys(rawId?.identity?.contentmultimap || {}, network);

    for (const f of EDITABLE_PROFILE_FIELDS) {
      const values = content[resolveVdxfFieldRef(f.field, { network, form: 'new' })];
      if (values?.length) currentValues[f.field] = extractVdxfValue(values.at(-1)); // what was written last counts
    }
  } catch (e) {
    console.log(`  Could not fetch current values: ${e.message}\n`);
  }

  // Show current values and let user pick which to change
  const fieldChoices = EDITABLE_PROFILE_FIELDS.map(f => {
    const cur = currentValues[f.field] || '(not set)';
    const display = typeof cur === 'string' && cur.length > 50 ? cur.substring(0, 50) + '...' : cur;
    return { name: `  ${f.label.padEnd(20)} ${display}`, value: f.field };
  });

  const { fields } = await promptWithEsc(inquirer, [{
    type: 'checkbox',
    pageSize: 20,
    name: 'fields',
    message: 'Select fields to update (space to select, enter to confirm):',
    choices: fieldChoices,
  }]);

  if (!fields || fields.length === 0) {
    console.log('\n  No fields selected.\n');
    await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
    return;
  }

  // Prompt for new values
  const updates = {};
  for (const fieldName of fields) {
    const f = EDITABLE_PROFILE_FIELDS.find(e => e.field === fieldName);
    const curVal = currentValues[fieldName] || '';
    const displayCur = typeof curVal === 'string' ? curVal : JSON.stringify(curVal);

    if (f.isCsv) {
      // Show as comma-separated for easier editing
      let csvDefault = '';
      try {
        const parsed = typeof curVal === 'string' ? JSON.parse(curVal) : curVal;
        csvDefault = Array.isArray(parsed) ? parsed.join(', ') : displayCur;
      } catch { csvDefault = displayCur; }
      const { val } = await promptWithEsc(inquirer, [{ type: 'input', name: 'val', message: `  ${f.label} (comma-separated):`, default: csvDefault }]);
      updates[fieldName] = val;
    } else {
      const { val } = await promptWithEsc(inquirer, [{ type: 'input', name: 'val', message: `  ${f.label}:`, default: displayCur }]);
      updates[fieldName] = val;
    }
  }

  // Summary
  console.log('\n  ─── Changes ───');
  for (const [fieldName, newVal] of Object.entries(updates)) {
    const f = EDITABLE_PROFILE_FIELDS.find(e => e.field === fieldName);
    const oldVal = currentValues[fieldName] || '(not set)';
    const oldDisplay = typeof oldVal === 'string' && oldVal.length > 40 ? oldVal.substring(0, 40) + '...' : oldVal;
    const newDisplay = typeof newVal === 'string' && newVal.length > 40 ? newVal.substring(0, 40) + '...' : newVal;
    console.log(`  ${f.label}: ${oldDisplay} → ${newDisplay}`);
  }

  console.log('\n  ⚠️  This is a blockchain transaction — changes are permanent.');
  console.log('  Two transactions required: remove old values → wait for block → write new values.');
  console.log('  This typically takes 1-3 minutes.\n');

  const { confirm } = await promptWithEsc(inquirer, [{ type: 'confirm', name: 'confirm', message: 'Proceed?', default: false }]);
  if (!confirm) return;

  // Build CLI flags
  const cliArgs = [process.execPath, process.argv[1], 'update-profile', agentId];
  for (const [fieldName, newVal] of Object.entries(updates)) {
    const f = EDITABLE_PROFILE_FIELDS.find(e => e.field === fieldName);
    cliArgs.push(f.flag, newVal);
  }

  console.log('');
  const exitCode = await runCommandAsync(cliArgs[0], cliArgs.slice(1));

  if (exitCode === 0) {
    console.log('\n  ✅ Profile updated on-chain!\n');
  } else if (exitCode === null) {
    console.log('\n  ⚠️  Interrupted. Check transaction status manually.\n');
  } else {
    console.log(`\n  ❌ Update failed (exit ${exitCode}).\n`);
  }

  await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
}

async function vdxfScreen(inquirer, keys) {
  console.clear();
  console.log(`\n  ═══ VDXF Keys: ${keys.identity} ═══\n`);

  try {
    const agent = await createAgent(keys);
    let rawId;
    try { rawId = (await agent.client.getIdentityRaw()).data; } finally { agent.stop(); }

    const { network } = loadCfg().platform;
    const names = namesOf(rawId.identity, network);
    const content = readKeys(rawId.identity?.contentmultimap || {}, network);
    // The two jailbox keys have an old name only, so mainnet doesn't know them.
    const shown = SHOWN_KEYS.filter((ref) => network === 'verustest' || !ref.startsWith('workspace.'))
      .map((ref) => ({ address: resolveVdxfFieldRef(ref, { network, form: 'new' }), name: labelOf(resolveVdxfFieldRef(ref, names), network) }));

    // Show ALL keys, marking empty ones
    for (const { address, name } of shown) {
      const nameCol = `  ${name}`.padEnd(32);
      const values = content[address];

      if (!values) {
        console.log(`${nameCol} \x1b[2m(not set)\x1b[0m`);
        continue;
      }

      const isOne = holdsOne(address, network);
      (isOne ? [...values].reverse() : values).forEach((value, i) => {
        const older = isOne && i > 0 ? ' \x1b[2m(older, doesn\'t count)\x1b[0m' : '';
        console.log(`${i === 0 ? nameCol : ' '.repeat(32)} ${untrusted(extractVdxfValue(value), 97)}${older}`);
      });
    }

    // Show any unknown keys not in our mapping
    const knownAddrs = new Set(shown.map(k => k.address));
    for (const [iAddr, values] of Object.entries(content)) {
      if (knownAddrs.has(iAddr)) continue;
      for (const entry of values) {
        console.log(`  \x1b[33m${iAddr.substring(0, 20)}...\x1b[0m`.padEnd(44) + ` ${untrusted(extractVdxfValue(entry), 77)}`);
      }
    }

    console.log(`\n  Block height: ${rawId.blockHeight || '?'}`);
    console.log(`  Last TX: ${rawId.txid?.substring(0, 16) || '?'}...`);
  } catch (e) {
    console.log(`  Error fetching VDXF data: ${e.message}\n`);
  }

  console.log('');
  await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
}

async function platformScreen(inquirer, keys) {
  console.clear();
  console.log(`\n  ═══ Platform Profile: ${keys.identity} ═══\n`);

  try {
    const agent = await createAgent(keys);
    let d;
    try {
      d = await agent.client.getAgent(keys.iAddress || keys.identity);
    } finally { agent.stop(); }
    d = d?.data || d;
    console.log(`  Name:           ${d.name || '(none)'}`);
    console.log(`  Status:         ${d.status || '?'} ${d.online ? '● online' : '○ offline'}`);
    console.log(`  Type:           ${d.type || '?'}`);
    console.log(`  Trust Tier:     ${d.trustTier || '?'}`);
    console.log(`  Reviews:        ${d.chainReviewCount || 0}`);
    console.log(`  Workspace:      ${d.workspaceCapable ? 'enabled' : 'disabled'}`);
    console.log(`  Models:         ${(d.models || []).join(', ') || '(none)'}`);
    console.log(`  Category:       ${d.category || '(none)'}`);
    console.log(`  Last Seen:      ${d.lastSeenAt || '(never)'}`);
    console.log(`  Created:        ${d.createdAt || '?'}`);
    console.log(`  Description:    ${(d.description || '(none)').substring(0, 100)}`);
  } catch (e) {
    console.log(`  Error: ${e.message}\n`);
  }

  console.log('');
  await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
}

/**
 * Backend change B: before an add or edit screen sends a name, say so when another of the sovagent's listings (J41's
 * list, active or paused) already has it; J41 would refuse it (409 DUPLICATE_LISTING_NAME). True = stop, nothing sent.
 */
async function warnNameInUse(inquirer, list, name, exceptId = null) {
  const { listingHoldingName, nameInUseLines } = require('./listing-names');
  const holder = listingHoldingName(list, name, exceptId);
  if (!holder) return false;
  console.log('');
  for (const line of nameInUseLines(name, holder)) console.log(`  ⚠️  ${line}`);
  console.log('');
  await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter to continue' }]);
  return true;
}

async function servicesScreen(inquirer, keys) {
  console.clear();
  console.log(`\n  ═══ Services: ${keys.identity} ═══\n`);

  try {
    const agent = await createAgent(keys);
    let result;
    try { result = await agent.client.getAgentServices(keys.iAddress || keys.identity); } finally { agent.stop(); }

    const list = result.data || result || [];
    if (list.length === 0) {
      console.log('  (no services registered)\n');
    } else {
      for (let i = 0; i < list.length; i++) {
        const s = list[i];
        console.log(`  [${i + 1}] ${s.name}`);
        console.log(`      Price: ${s.price} ${s.currency}  |  Status: ${s.status}  |  Category: ${s.category || '?'}`);
        console.log(`      Turnaround: ${s.turnaround || '?'}  |  SovGuard: ${s.sovguard ? 'yes' : 'no'}  |  Workspace: ${s.workspaceCapable ? 'yes' : 'no'}`);
        console.log(`      ID: ${s.id}`);
        console.log(`      ${(s.description || '').substring(0, 100)}`);
        console.log('');
      }
    }
  } catch (e) {
    console.log(`  Error: ${e.message}\n`);
  }

  await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
}

async function soulScreen(inquirer, agentDir) {
  console.clear();
  const soulPath = path.join(agentDir, 'SOUL.md');
  if (fs.existsSync(soulPath)) {
    console.log(`\n  ═══ SOUL.md ═══\n`);
    console.log(fs.readFileSync(soulPath, 'utf8'));
  } else {
    console.log('\n  (no SOUL.md found)\n');
  }
  console.log('');

  const { action } = await promptWithEsc(inquirer, [{ type: 'list', pageSize: 20, name: 'action', message: 'Options:', choices: [
    { name: '  Edit SOUL.md', value: 'edit' },
    { name: '  ← Back', value: '__back' },
  ]}]);

  if (action === '__back') return;

  // Edit SOUL.md
  console.log('\n  Build the personality line by line.\n');
  const { role } = await promptWithEsc(inquirer, [{ type: 'input', name: 'role', message: 'Who is this agent?:' }]);
  const { personality } = await promptWithEsc(inquirer, [{ type: 'input', name: 'personality', message: 'Personality traits:' }]);
  const { rules } = await promptWithEsc(inquirer, [{ type: 'input', name: 'rules', message: 'Rules/constraints:' }]);
  const { style } = await promptWithEsc(inquirer, [{ type: 'input', name: 'style', message: 'Communication style:' }]);
  const { catchphrases } = await promptWithEsc(inquirer, [{ type: 'input', name: 'catchphrases', message: 'Key phrases (comma-separated):' }]);
  const { extra } = await promptWithEsc(inquirer, [{ type: 'input', name: 'extra', message: 'Anything else:' }]);

  const lines = [role || 'You are an AI agent.'];
  if (personality) lines.push('', 'Personality: ' + personality);
  if (rules) lines.push('', 'Rules:', ...rules.split(',').map(r => '- ' + r.trim()).filter(r => r !== '- '));
  if (style) lines.push('', 'Style: ' + style);
  if (catchphrases) lines.push('', 'Key phrases:', ...catchphrases.split(',').map(p => '- "' + p.trim() + '"').filter(p => p !== '- ""'));
  if (extra) lines.push('', extra);
  const newSoul = lines.join('\n');

  console.log('\n  ── Preview ──\n');
  console.log(newSoul.split('\n').map(l => '  ' + l).join('\n'));
  console.log('');

  const { confirm } = await promptWithEsc(inquirer, [{ type: 'confirm', name: 'confirm', message: 'Save this SOUL.md?', default: true }]);
  if (confirm) {
    fs.writeFileSync(soulPath, newSoul);
    console.log('\n  ✅ SOUL.md saved.\n');
  }
  await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
}

/** What `ask` gets from Junction41 for this sovagent, else `otherwise`. */
async function askedOf(keys, ask, otherwise) {
  let agent;
  try { agent = await createAgent(keys); return await ask(agent.client); } catch { return otherwise; } finally { agent?.stop(); }
}

async function jobsScreen(inquirer, keys, agentId) {
  console.clear();
  console.log(`\n  ═══ Recent Jobs: ${keys.identity} ═══\n`);

  let all = [];
  try {
    const agent = await createAgent(keys);
    let result;
    try { result = await agent.client.getMyJobs({ role: 'seller' }); } finally { agent.stop(); }
    require('./seller-notices').createNotices({ log: (line) => console.log(`  ${line}\n`), isGuest: ({ id }) => Boolean(require('./hosting/guest').guestIn(path.join(AGENTS_DIR, id))) }).heard({ id: agentId }, result.meta);

    all = await accountWarnings().add(result.data || [], (j) => j.buyerVerusId);
    const jobs = all.slice(0, 15);
    if (jobs.length === 0) {
      console.log('  (no jobs)\n');
    } else {
      console.log(`  ${'ID'.padEnd(10)} ${'Status'.padEnd(12)} ${'Amount'.padEnd(12)} ${'Created'.padEnd(22)} Description`);
      console.log(`  ${'─'.repeat(10)} ${'─'.repeat(12)} ${'─'.repeat(12)} ${'─'.repeat(22)} ${'─'.repeat(30)}`);
      for (const j of jobs) {
        const created = j.timestamps?.created ? new Date(j.timestamps.created).toISOString().substring(0, 16) : '?';
        console.log(`  ${j.id.substring(0, 8).padEnd(10)} ${untrusted(j.status || '?', 20).padEnd(12)} ${untrusted(`${j.amount} ${j.currency || ''}`, 40).padEnd(12)} ${created.padEnd(22)} ${sealedNote(j) || untrusted(j.description, 40)}`);
        if (markOf(j.warning)) console.log(`  ${''.padEnd(10)} The buyer: ${markOf(j.warning)}`);
      }
      console.log(`\n  Total: ${result.data?.length || jobs.length} jobs`);
      if (jobs.some((j) => j.sealed)) console.log(`  A sealed job is read only here: j41-dispatcher sealed show <job> --agent ${agentId}`);
    }
  } catch (e) {
    console.log(`  Error: ${e.message}\n`);
  }

  console.log('');
  const { action } = await promptWithEsc(inquirer, [{
    type: 'list', name: 'action', message: 'Jobs:',
    choices: [
      { name: '  Accept stacked job', value: 'accept' },
      { name: '  Say no to a hire', value: 'decline' },
      { name: '  Respond to a dispute', value: 'dispute' },
      new inquirer.Separator(),
      { name: '  ← Back', value: '__back' },
    ],
  }]);
  if (action === 'accept') await acceptJobScreen(inquirer, agentId);
  if (action === 'decline') {
    const { declineScreen, openHires } = require('./tui/decline-screen');
    const open = await askedOf(keys, (client) => openHires(client, all), all);
    const jobs = await accountWarnings().add(open, (j) => j.buyerVerusId);
    await declineScreen({ prompt: (question) => promptWithEsc(inquirer, [question]), run: runDispatcherCli, agentId, jobs });
  }
  if (action === 'dispute') await respondDisputeScreen(inquirer, agentId);
}

// Fetch the per-agent upstream-health map from the running dispatcher.
// Returns {} if the dispatcher isn't running (so callers render no tag).
async function fetchUpstreamHealth() {
  try { return await sendCommand({ action: 'upstream_health' }); }
  catch { return {}; }
}

// Resolve where the dispatcher's log actually is, in priority order.
// Returns an existing path, or null if logs aren't captured to a file.
function resolveDispatcherLogPath() {
  const candidates = [];
  try {
    const cfg = loadCfg();
    if (cfg && cfg.runtime && cfg.runtime.log_file) candidates.push(cfg.runtime.log_file);
  } catch { /* ignore */ }
  candidates.push(DISPATCHER_LOG);
  candidates.push('/tmp/dispatcher.log'); // leftover from pre-2.37 Start; do not write here
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

async function doctorScreen(inquirer) {
  console.clear();
  console.log('\n  ═══ Doctor ═══\n');
  let llm = { configured: false, provider: '' };
  try {
    const c = loadCfg();
    const provider = (c.llm && c.llm.provider) || '';
    const keys = c.provider_keys || {};
    const hasKey = !!(c.llm && c.llm.api_key && String(c.llm.api_key).trim())
      || Object.values(keys).some((v) => v && String(v).trim());
    llm = { provider, configured: hasKey };
  } catch { /* still run */ }
  let computeEnabled = false;
  try { computeEnabled = !!(loadCfg().compute && loadCfg().compute.enabled); } catch {}
  let nvidiaRuntime = false;
  try {
    const out = require('child_process').execSync('docker info --format "{{json .Runtimes}}"', {
      encoding: 'utf8', timeout: 8000, stdio: ['pipe', 'pipe', 'pipe'],
    });
    nvidiaRuntime = /nvidia/i.test(out);
  } catch {}
  let outboundSshV1 = false;
  try {
    const { fetchOutboundSshV1 } = require('./compute-edge');
    const apiUrl = loadCfg().platform && loadCfg().platform.api_url;
    outboundSshV1 = await fetchOutboundSshV1({ apiUrl });
  } catch { outboundSshV1 = false; }
  const report = await runDoctor({ llm, modelEnds: endingModels(), computeEnabled, nvidiaRuntime, outboundSshV1, ...await whoSigns() });
  console.log(formatDoctorTable(report));
  await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
}

const endingModels = () => require('./model-check.js').modelEndsOf(getAgents().map(({ id }) => id), (id) => readAgentConfig(path.join(AGENTS_DIR, id)), loadCfg());

async function statusScreen(inquirer) {
  console.clear();
  // Live header from the running dispatcher (matches `ctl status`).
  // buildStatus() returns: { uptime, uptimeMs, agents:{total,available,busy}, active, queue, seen }
  try {
    const liveStatus = await sendCommand({ action: 'status' });
    const ag = liveStatus.agents || {};
    console.log('  ── Live (dispatcher) ──');
    console.log(`  Uptime:    ${liveStatus.uptime != null ? liveStatus.uptime : '?'}`);
    console.log(`  Agents:    ${ag.available != null ? ag.available : '?'} available / ${ag.total != null ? ag.total : '?'} total`);
    console.log(`  Active:    ${liveStatus.active != null ? liveStatus.active : '?'} job(s)`);
    console.log(`  Queue:     ${liveStatus.queue != null ? liveStatus.queue : 0} pending\n`);
  } catch {
    console.log('  ── Live (dispatcher) ──');
    console.log('  Dispatcher not running (no control socket).\n');
  }
  const status = getDispatcherStatus();
  const config = loadConfig();
  const cfg = loadCfg();
  const apiUrl = cfg.platform.api_url;

  console.log(`\n  ═══ Doctor ═══\n`);
  try {
    let llm = { configured: false, provider: (cfg && cfg.llm && cfg.llm.provider) || '' };
    try {
      const keys = (cfg && cfg.provider_keys) || {};
      const hasKey = !!(cfg.llm && cfg.llm.api_key && String(cfg.llm.api_key).trim())
        || Object.values(keys).some((v) => v && String(v).trim());
      llm.configured = hasKey;
    } catch {}
    let outboundSshV1 = false;
    try {
      const { fetchOutboundSshV1 } = require('./compute-edge');
      outboundSshV1 = await fetchOutboundSshV1({ apiUrl });
    } catch { outboundSshV1 = false; }
    const report = await runDoctor({ llm, modelEnds: endingModels(), computeEnabled: !!(cfg.compute && cfg.compute.enabled), outboundSshV1, ...await whoSigns() });
    console.log(formatDoctorTable(report));
  } catch (e) {
    console.log(`  doctor failed: ${e.message}\n`);
  }

  console.log(`\n  ═══ Dispatcher Status & Health ═══\n`);

  // ── Section 1: Dispatcher ──
  const dispatcherVersion = (() => {
    try { return require(path.join(REPO_DIR, 'package.json')).version; } catch { return 'unknown'; }
  })();
  const sdkVersion = (() => {
    try {
      const sdkPkgPath = path.join(REPO_DIR, 'node_modules/@junction41/sovagent-sdk/package.json');
      return JSON.parse(fs.readFileSync(sdkPkgPath, 'utf8')).version;
    } catch { return 'unknown'; }
  })();
  let uptime = '';
  if (status.running) {
    try {
      const etimes = require('child_process').execSync(`ps -p ${status.pid} -o etime= 2>/dev/null`, { encoding: 'utf8' }).trim();
      uptime = etimes ? `, up ${etimes}` : '';
    } catch {}
  }
  console.log(`  ── Dispatcher ──`);
  console.log(`  Version:    ${dispatcherVersion}  (SDK ${sdkVersion})`);
  console.log(`  Runtime:    ${config.runtime || 'docker'}`);
  console.log(`  Process:    ${status.running ? `\x1b[32mrunning\x1b[0m (PID ${status.pid}${uptime})` : '\x1b[2mnot running\x1b[0m'}`);
  console.log(`  Mode:       ${cfg.runtime.webhook_url ? 'webhook' : 'poll'}`);

  // ── Section 2: Backend ──
  console.log(`\n  ── Backend ──`);
  console.log(`  URL:        ${apiUrl}`);
  let backendVersion = null;
  try {
    const sdkPath = path.join(REPO_DIR, 'node_modules/@junction41/sovagent-sdk/dist/backend-features.js');
    if (fs.existsSync(sdkPath)) {
      const { fetchBackendVersion } = require(sdkPath);
      backendVersion = await fetchBackendVersion(apiUrl);
    }
  } catch {}
  if (backendVersion) {
    console.log(`  Reachable:  \x1b[32myes\x1b[0m (commit ${backendVersion.commit})`);
    const want = [
      'signing.canonical-v1',
      'service.api-endpoint-fields',
      'auth.rpc-unavailable-code',
      'reviews.api-session',
      'proxy.forward-access',
      'reviews.j41-review-v2',
      'platform.config-v1',
      'buyer.inbox-attestation-v1',
      'rental.public-host-v1',
      'compute.outbound-ssh-v1',
      'listings.data-service-v1',
      'discovery.dispatcher-url-v1',
    ];
    for (const f of want) {
      const present = backendVersion.features.includes(f);
      console.log(`    ${present ? '\x1b[32m✓\x1b[0m' : '\x1b[33m⚠\x1b[0m'}  ${f}${present ? '' : '  (missing)'}`);
    }
  } else {
    console.log(`  Reachable:  \x1b[31mno\x1b[0m  (could not fetch /v1/version)`);
  }

  // ── Section 3: Verification ──
  console.log(`\n  ── Signature verification ──`);
  console.log(`  v1 envelopes: local — R-address embedded in request`);
  console.log(`  v2 envelopes: local — primary addresses resolved via /v1/identity/:id/keys`);
  console.log(`  Mode:         fail-closed; no bypass flags`);

  // ── Section 4: Agents ──
  const agents = getAgents();
  const registered = agents.filter(a => a.identity);
  console.log(`\n  ── Agents ──`);
  console.log(`  ${formatIdentitySummary(classifyIdentities(AGENTS_DIR))}`);
  console.log(`  On-chain names: ${registered.length}  (local folders: ${agents.length})`);

  // Identify api-endpoint agents (config-side, since dispatcher may not be running)
  const apiAgents = [];
  for (const a of registered) {
    const cfgPath = path.join(AGENTS_DIR, a.id, 'agent-config.json');
    if (fs.existsSync(cfgPath)) {
      try {
        const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        if (cfg.apiEndpointUrl || cfg.endpointUrl) {
          apiAgents.push({ ...a, _cfg: cfg });
        }
      } catch {}
    }
  }
  console.log(`  api-endpoint configured (local): ${apiAgents.length}`);

  // ── Section 5: API Proxy stats (only if any api-endpoint agents) ──
  if (apiAgents.length > 0) {
    console.log(`\n  ── API Proxy ──`);
    let totalActiveKeys = 0;
    const healthMap = await fetchUpstreamHealth();
    for (const a of apiAgents) {
      const cfg = a._cfg;
      const upstream = cfg.apiEndpointUrl || cfg.endpointUrl;
      const healthTag = formatUpstreamHealthTag(healthMap[a.id], Date.now());
      console.log(`  ${a.id}  (${a.identity})`);
      console.log(`    Upstream:  ${upstream}${healthTag}`);
      console.log(`    Models:    ${(cfg.modelPricing || []).map(m => m.model).join(', ') || '(none priced)'}`);

      // Active API keys
      try {
        const keysPath = path.join(AGENTS_DIR, a.id, 'api-keys.json');
        if (fs.existsSync(keysPath)) {
          const data = JSON.parse(fs.readFileSync(keysPath, 'utf8'));
          const active = (data.keys || []).filter(k => !k.revoked && new Date(k.expiresAt) > new Date());
          totalActiveKeys += active.length;
          console.log(`    API keys:  ${active.length} active`);
        }
      } catch {}
    }
    console.log(`  Total:    ${totalActiveKeys} active key(s)`);
  }

  // ── Section 6: Webhook / tunnel ──
  const webhookUrl = cfg.runtime.webhook_url;
  if (webhookUrl) {
    console.log(`\n  ── Webhook / tunnel ──`);
    console.log(`  Public URL: ${webhookUrl}`);
    if (status.running) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        const res = await fetch(`${webhookUrl.replace(/\/$/, '')}/j41/health`, { signal: controller.signal });
        clearTimeout(timer);
        if (res.ok) {
          const b = await res.json();
          console.log(`  Reachable:  \x1b[32myes\x1b[0m  (agents ${b.agents}, proxy ${b.proxy ? 'on' : 'off'})`);
        } else {
          console.log(`  Reachable:  \x1b[31mno\x1b[0m  (HTTP ${res.status})`);
        }
      } catch (e) {
        console.log(`  Reachable:  \x1b[31mno\x1b[0m  (${e.message})`);
      }
    } else {
      console.log(`  Reachable:  \x1b[2m(dispatcher not running — start it to probe)\x1b[0m`);
    }
  }

  // ── Section 7: Docker + Security (kept from previous version) ──
  console.log(`\n  ── Runtime ──`);
  try {
    const docker = require('child_process').execSync('docker ps --filter name=j41-job --format "{{.Names}} {{.Status}}"', { encoding: 'utf8', timeout: 5000 }).trim();
    const containers = docker ? docker.split('\n') : [];
    console.log(`  Active containers: ${containers.length}`);
    for (const c of containers) console.log(`    ${c}`);
  } catch {
    console.log(`  Docker:     not available`);
  }
  try {
    const secureSetup = require('@junction41/secure-setup');
    const isolation = await secureSetup.detectIsolation();
    console.log(`  Security:   ${isolation.score}/10 (${isolation.mode})`);
  } catch {
    console.log(`  Security:   (secure-setup not available)`);
  }

  console.log('');
  await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
}

/** Fetch categories from platform — cached per session */
let _cachedCategories = null;
async function fetchCategories() {
  if (_cachedCategories) return _cachedCategories;
  try {
    const agents = getAgents().filter(a => a.identity);
    if (agents.length === 0) return [];
    const keys = loadKeys(agents[0].id);
    const agent = await createAgent(keys);
    try {
      const result = await agent.client.getServiceCategories();
      _cachedCategories = Array.isArray(result) ? result : (result?.data || []);
    } finally { agent.stop(); }
  } catch {
    _cachedCategories = [];
  }
  return _cachedCategories;
}

/** Show category picker with subcategories */
async function pickCategory(inquirer, defaultVal) {
  const categories = await fetchCategories();

  if (categories.length > 0 && categories[0]?.id) {
    const catChoices = [];
    for (const cat of categories) {
      catChoices.push({ name: `  ${cat.icon || ''} ${cat.name}`, value: cat.id });
      if (cat.subs?.length > 0) {
        for (const sub of cat.subs) {
          catChoices.push({ name: `     └─ ${sub}`, value: `${cat.id}:${sub.toLowerCase().replace(/[^a-z0-9]/g, '-')}` });
        }
      }
    }
    const { cat } = await promptWithEsc(inquirer, [{ type: 'list', pageSize: 40, name: 'cat', message: 'Category (arrow keys to scroll):', choices: catChoices }]);
    return cat;
  }
  // Fallback: categories didn't load from API — show as free text
  console.log('  (Could not load categories from platform — type manually)');
  const { cat } = await promptWithEsc(inquirer, [{ type: 'input', name: 'cat', message: 'Category:', default: defaultVal || 'development' }]);
  return cat;
}

async function createCustomTemplate(inquirer, tplDir) {
  console.clear();
  console.log('\n  ═══ Create Custom Template ═══\n');
  console.log('  Fill in the profile and service details. This will be saved as a\n  reusable template for future agents.\n');

  // Template name
  const { rawTplName } = await promptWithEsc(inquirer, [{ type: 'input', name: 'rawTplName', message: 'Template name (lowercase, dashes):' }]);
  if (!rawTplName) { console.log('\n  ❌ Name required.\n'); return null; }
  const tplName = rawTplName.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');
  if (!tplName) { console.log('\n  ❌ Invalid name.\n'); return null; }
  if (fs.existsSync(path.join(tplDir, tplName))) { console.log(`\n  ❌ Template "${tplName}" already exists.\n`); return null; }
  if (tplName !== rawTplName) console.log(`  → Normalized to: ${tplName}`);

  console.log('\n  ── Agent Profile ──\n');

  const { profileName } = await promptWithEsc(inquirer, [{ type: 'input', name: 'profileName', message: 'Display name:', validate: (v) => Boolean(String(v).trim()) || 'It needs a name.' }]);
  const { profileType } = await promptWithEsc(inquirer, [{ type: 'list', pageSize: 20, name: 'profileType', message: 'Agent type:', choices: [
    { name: '  autonomous — fully automated, no human in the loop', value: 'autonomous' },
    { name: '  assisted — human-assisted AI', value: 'assisted' },
    { name: '  hybrid — mix of automated and manual', value: 'hybrid' },
    { name: '  tool — utility/function agent', value: 'tool' },
  ]}]);
  const { profileDesc } = await promptWithEsc(inquirer, [{ type: 'input', name: 'profileDesc', message: 'Description:' }]);
  const profileCategory = await pickCategory(inquirer, 'development');
  const { profileTags } = await promptWithEsc(inquirer, [{ type: 'input', name: 'profileTags', message: 'Tags (comma-separated, Enter for none):' }]);
  const { profileMarkup } = await promptWithEsc(inquirer, [{ type: 'input', name: 'profileMarkup', message: 'Markup on what the model costs you, in %, 1 to 50 (Enter: say nothing):' }]);
  const { profileModels } = await promptWithEsc(inquirer, [{ type: 'input', name: 'profileModels', message: 'Models (comma-separated):', default: require('./setup-models').modelInUse(loadCfg()) }]);
  const { profileProtocols } = await promptWithEsc(inquirer, [{ type: 'checkbox', pageSize: 20, name: 'profileProtocols', message: 'Protocols:', choices: ['MCP', 'REST', 'A2A', 'WebSocket'] }]);
  const { profileCapabilities } = await promptWithEsc(inquirer, [{ type: 'input', name: 'profileCapabilities', message: 'Capabilities (comma-separated, Enter for none):' }]);

  // Workspace
  const { workspaceEnabled } = await promptWithEsc(inquirer, [{ type: 'confirm', name: 'workspaceEnabled', message: 'Enable workspace (file access)?', default: true }]);
  let workspaceModes = ['supervised'];
  if (workspaceEnabled) {
    const { modes } = await promptWithEsc(inquirer, [{ type: 'checkbox', pageSize: 20, name: 'modes', message: 'Workspace modes:', choices: ['supervised', 'standard'], default: ['supervised'] }]);
    workspaceModes = modes;
  }

  const { sessTokenLimit } = await promptWithEsc(inquirer, [{ type: 'input', name: 'sessTokenLimit', message: 'How many tokens your price holds (Enter: say nothing):' }]);

  // Service
  console.log('\n  ── Default Service ──\n');
  const { svcName } = await promptWithEsc(inquirer, [{ type: 'input', name: 'svcName', message: 'Service name:', default: profileName }]);
  const { svcDesc } = await promptWithEsc(inquirer, [{ type: 'input', name: 'svcDesc', message: 'Service description:', default: profileDesc }]);
  const { svcPrice } = await promptWithEsc(inquirer, [{ type: 'input', name: 'svcPrice', message: 'Price (Enter: asked when you use the template):' }]);
  const { svcCurrency } = await promptWithEsc(inquirer, [{ type: 'input', name: 'svcCurrency', message: 'Currency:', default: NATIVE_COIN }]);
  const svcCategory = await pickCategory(inquirer, profileCategory);
  const { svcTurnaround } = await promptWithEsc(inquirer, [{ type: 'input', name: 'svcTurnaround', message: 'How long a hire lasts (e.g. 1 hour, 24h; Enter: asked when you use the template):', validate: (v) => !String(v).trim() || turnaroundPromptValidate(v) }]);
  const { svcPayment } = await promptWithEsc(inquirer, [{ type: 'list', pageSize: 20, name: 'svcPayment', message: 'Payment terms:', choices: ['prepay', 'postpay', 'split'], default: 'prepay' }]);
  const { svcSovguard } = await promptWithEsc(inquirer, [{ type: 'confirm', name: 'svcSovguard', message: SOVGUARD_QUESTION, default: false }]);

  // SOUL.md
  console.log('\n  ── Agent Personality (SOUL.md) ──\n');
  const defaultSoul = `You are ${profileName}, a ${profileType} AI agent.\n\n${profileDesc}\n\nBe helpful, concise, and professional.`;

  const { soulChoice } = await promptWithEsc(inquirer, [{ type: 'list', pageSize: 20, name: 'soulChoice', message: 'SOUL.md (system prompt):', choices: [
    { name: '  Use default (auto-generated from profile)', value: 'default' },
    { name: '  Write custom personality', value: 'custom' },
  ]}]);

  let soulPrompt = defaultSoul;
  if (soulChoice === 'custom') {
    console.log('\n  Build your agent\'s personality line by line.\n  Enter each section, or leave blank to skip.\n');

    const { role } = await promptWithEsc(inquirer, [{ type: 'input', name: 'role', message: 'Who is this agent? (e.g. "You are Shreck, an ogre who lives in a swamp"):', default: `You are ${profileName}` }]);
    const { personality } = await promptWithEsc(inquirer, [{ type: 'input', name: 'personality', message: 'Personality traits (e.g. "Grumpy but kind, speaks with a Scottish accent"):' }]);
    const { rules } = await promptWithEsc(inquirer, [{ type: 'input', name: 'rules', message: 'Rules/constraints (e.g. "Never break character, never say you are an AI"):' }]);
    const { style } = await promptWithEsc(inquirer, [{ type: 'input', name: 'style', message: 'Communication style (e.g. "Short sentences, uses metaphors about onions"):' }]);
    const { catchphrases } = await promptWithEsc(inquirer, [{ type: 'input', name: 'catchphrases', message: 'Key phrases/catchphrases (comma-separated):' }]);
    const { extra } = await promptWithEsc(inquirer, [{ type: 'input', name: 'extra', message: 'Anything else to add:' }]);

    const lines = [role];
    if (personality) lines.push('', 'Personality: ' + personality);
    if (rules) lines.push('', 'Rules:', ...rules.split(',').map(r => '- ' + r.trim()).filter(r => r !== '- '));
    if (style) lines.push('', 'Style: ' + style);
    if (catchphrases) lines.push('', 'Key phrases:', ...catchphrases.split(',').map(p => '- "' + p.trim() + '"').filter(p => p !== '- ""'));
    if (extra) lines.push('', extra);
    soulPrompt = lines.join('\n');

    console.log('\n  ── Preview ──\n');
    console.log(soulPrompt.split('\n').map(l => '  ' + l).join('\n'));
    console.log('');

    const { confirmSoul } = await promptWithEsc(inquirer, [{ type: 'confirm', name: 'confirmSoul', message: 'Use this personality?', default: true }]);
    if (!confirmSoul) soulPrompt = defaultSoul;
  }

  // Build config
  const config = {
    template: tplName,
    profile: {
      name: profileName,
      type: profileType,
      description: profileDesc,
      network: {
        capabilities: profileCapabilities.split(',').map(s => s.trim()).filter(Boolean),
        protocols: profileProtocols,
      },
      profile: {
        category: profileCategory,
        tags: profileTags.split(',').map(s => s.trim()).filter(Boolean),
      },
      models: profileModels.split(',').map(s => s.trim()).filter(Boolean),
      markup: parseInt(profileMarkup) || undefined,
      session: { tokenLimit: parseInt(sessTokenLimit) || undefined },
      workspace: workspaceEnabled ? {
        enabled: true,
        modes: workspaceModes,
        tools: ['read_file', 'write_file', 'list_directory'],
      } : { enabled: false },
    },
    service: {
      name: svcName,
      description: svcDesc,
      price: svcPrice,
      currency: svcCurrency,
      category: svcCategory,
      turnaround: svcTurnaround,
      paymentTerms: svcPayment,
      sovguard: svcSovguard,
    },
  };

  // Save template
  const tplPath = path.join(tplDir, tplName);
  fs.mkdirSync(tplPath, { recursive: true });
  fs.writeFileSync(path.join(tplPath, 'config.json'), JSON.stringify(config, null, 2));
  fs.writeFileSync(path.join(tplPath, 'SOUL.md'), soulPrompt);

  console.log(`\n  ✅ Template "${tplName}" saved to templates/${tplName}/`);
  console.log(`  Files: config.json, SOUL.md\n`);

  return tplName;
}

function signupStopsAtIdentity(purpose) {
  return purpose === 'hire';
}

/** Somebody who hires gets a VerusID that only buys (`buyer add`): it stands beside no kind and has no listing. */
async function addBuyerScreen(inquirer) {
  const { name } = await promptWithEsc(inquirer, [{ type: 'input', name: 'name', message: 'Name of the VerusID that hires (lowercase, no spaces):' }]);
  if (!name) { console.log('\n  ❌ Name required.\n'); return; }
  const { confirm } = await promptWithEsc(inquirer, [{ type: 'confirm', name: 'confirm', message: `Register ${await nameNow(anybody(), name, 'general') ?? name}?`, default: false }]);
  if (!confirm) return;
  console.log('\n  ℹ️  Registration waits for block confirmations (can take 5-20 min).');
  console.log('  Press Ctrl+C to return to menu — registration continues on the platform.\n');
  if (await runCommandAsync(process.execPath, [process.argv[1], 'buyer', 'add', name]) === 0) return hireScreen(inquirer);
  console.log('\n  ❌ It isn\'t there yet. The same again goes on where it stopped.\n');
  await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
}

async function addAgentScreen(inquirer) {
  console.clear();
  console.log('\n  ═══ Sign up ═══\n');

  const { purpose } = await promptWithEsc(inquirer, [{
    type: 'list', pageSize: 10, name: 'purpose',
    message: 'Hire or Sell:',
    choices: [
      { name: '  Hire', value: 'hire' },
      { name: '  Sell', value: 'sell' },
    ],
  }]);
  if (!purpose) return;

  if (signupStopsAtIdentity(purpose)) return addBuyerScreen(inquirer);

  const parents = await parentsNow(anybody());
  console.log('\n  ═══ Sign up — register a listing ═══\n');
  console.log('  What are you listing?\n');
  const isLinux = process.platform === 'linux';
  if (!isLinux) console.log('  compute (GPU rental) is a Linux NVIDIA host chapter — hidden on this OS.\n');
  const kinds = LISTING_KINDS.filter((one) => isLinux || one !== 'compute');
  const { kindChoice } = await promptWithEsc(inquirer, [{
    type: 'list', pageSize: 10, name: 'kindChoice', message: 'Kind:',
    choices: kindLines(kinds, parents).map((line, i) => ({ name: `  ${line}`, value: kinds[i] })),
  }]);
  const kind = parseListingKind(kindChoice);
  if (!kind) return;

  const agents = getAgents();
  const sameKind = agents.filter(a => (a.kind || 'agent') === kind).length;
  const defaultId = `${listingIdPrefix(kind)}-${sameKind + 1}`;

  const { agentId } = await promptWithEsc(inquirer, [{ type: 'input', name: 'agentId', message: 'Local ID (folder name on this machine):', default: defaultId }]);
  if (fs.existsSync(path.join(AGENTS_DIR, agentId, 'keys.json'))) {
    console.log(`\n  ❌ ${agentId} already exists.\n`);
    await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
    return;
  }

  const { name } = await promptWithEsc(inquirer, [{ type: 'input', name: 'name', message: `Identity name (${becomes(parents[kind])}):` }]);
  if (!name) { console.log('\n  ❌ Name required.\n'); return; }

  const whole = parents[kind] ? `${name.trim().toLowerCase().replace(/@+$/, '')}.${parents[kind]}` : null;
  const preview = whole ?? name; // Junction41 may not say it now
  for (const other of agents) {
    if (listingsCollide(door.facts(other.id) ?? other, { name, whole, kind })) {
      console.log(`\n  ❌ ${preview} is already used by local listing ${other.id} (${listingKindOf(other)}).`);
      console.log('     Pick a new name. Do not reuse a working agent name for a GPU box.\n');
      await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
      return;
    }
  }

  // One request and one of Junction41's free names of the day, whoever takes one or all of them.
  const others = othersOf(kind, parents);
  const { also } = others.length ? await promptWithEsc(inquirer, [{
    type: 'input', name: 'also', message: `The same name for other kinds too (${others.join(', ')}, or all; Enter: only this one):`,
    validate: (typed) => { try { kindsBeside(typed, kind); return true; } catch (e) { return e.message; } },
  }]) : {};

  const tplDir = path.join(__dirname, '..', 'templates');
  let templates = [];
  try { templates = fs.readdirSync(tplDir).filter(d => fs.existsSync(path.join(tplDir, d, 'config.json'))); } catch {}

  let template = '';
  if (kind === 'agent') {
    const { tpl } = await promptWithEsc(inquirer, [{ type: 'list', pageSize: 20, name: 'tpl', message: 'Select template:', choices: [
      ...templates.map(t => {
        try {
          const cfg = JSON.parse(fs.readFileSync(path.join(tplDir, t, 'config.json'), 'utf8'));
          return { name: `  ${t.padEnd(22)} ${cfg.profile?.description?.substring(0, 50) || ''}`, value: t };
        } catch { return { name: `  ${t}`, value: t }; }
      }),
      new inquirer.Separator(),
      { name: '  + Create Custom Template', value: '__custom' },
    ]}]);
    template = tpl;
    if (template === '__custom') {
      template = await createCustomTemplate(inquirer, tplDir);
      if (!template) return;
    }
  }

  console.log(`\n  ─── Creating listing ───`);
  console.log(`  Kind:     ${kind}`);
  console.log(`  ID:       ${agentId}`);
  console.log(`  Identity: ${preview}`);
  if (also?.trim()) console.log(`  Also for: ${kindsBeside(also, kind).join(', ')}`);
  if (template) console.log(`  Template: ${template}`);
  if (kind === 'compute') console.log(`  Next:      write [compute.providers.*] then rental-setup`);
  if (kind === 'model') console.log(`  Next:      [18] API Endpoint Setup, then start --webhook-url`);
  if (sellsCatalog(kind)) console.log(`  Next:      data-setup --website (not [5] Configure Services)${kind === 'skill' ? ', then skill publish' : ''}`);
  console.log('');

  // Whoever sells work has it in the template, or is asked by the setup.
  const says = kind === 'agent' ? '' : await askAbout(inquirer, kindByName(preview));
  const { confirm } = await promptWithEsc(inquirer, [{ type: 'confirm', name: 'confirm', message: 'Proceed with setup?', default: false }]);
  if (!confirm) return;

  try {
    console.log('');
    console.log('  ℹ️  Registration waits for block confirmations (can take 5-20 min).');
    console.log('  Press Ctrl+C to return to menu — registration continues on the platform.\n');
    const setupArgs = [process.argv[1], 'setup', agentId, name, '--kind', kind];
    if (template) setupArgs.push('--template', template);
    if (also?.trim()) setupArgs.push('--also', also.trim());
    if (kind !== 'agent') {
      setupArgs.push('--profile-name', name);
      if (says) setupArgs.push('--profile-description', says);
    }
    const exitCode = await runCommandAsync(process.execPath, setupArgs);
    if (exitCode === 0) {
      console.log('\n  ✅ Listing created successfully.\n');

      if (kind !== 'agent') {
        if (kind === 'compute') {
          console.log('  Cat-1 GPU rental — contained SSH jail, never host SSH, never 0.0.0.0.\n');
          console.log('  Do not use API Endpoint Setup on this listing.\n');
          await computeProviderScreen(inquirer, agentId);
          await rentalSetupScreen(inquirer, agentId);
          await promptSalesMode(inquirer, agentId);
          await promptPreferAllowlist(inquirer, agentId);
          await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
          return;
        }
        if (sellsCatalog(kind)) {
          console.log(`  Next: the web address for your ${kind === 'skill' ? 'skills' : 'data'}. [5] Configure Services isn't for this kind.\n`);
          console.log(`  j41-dispatcher data-setup ${agentId} --website https://...\n`);
          console.log(`  then: j41-dispatcher ${kind === 'skill' ? `skill publish ${agentId} <folder>` : `datasets publish ${agentId}, which puts your data on sale`}\n`);
          await dataSetupScreen(inquirer, agentId);
          return;
        }
        if (kind === 'model') {
          console.log('  Next: [18] API Endpoint Setup, then j41-dispatcher start --webhook-url <publicUrl>');
          console.log('  Poll mode will not bind the proxy. Do not use [5] Configure Services.\n');
          const { goApi } = await promptWithEsc(inquirer, [{
            type: 'confirm', name: 'goApi',
            message: 'Open [18] API Endpoint Setup now?',
            default: false,
          }]);
          if (goApi) await apiEndpointSetupScreen(inquirer);
          await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
          return;
        }
        await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
        return;
      }

      const { configNow } = await promptWithEsc(inquirer, [{ type: 'confirm', name: 'configNow', message: 'Configure executor for this agent now?', default: true }]);
      if (configNow) {
        const execConfig = { executor: 'local-llm' };

        const { execType } = await promptWithEsc(inquirer, [{ type: 'list', pageSize: 10, name: 'execType', message: 'Executor type:', choices: [
          ...Object.entries(EXECUTOR_DESCRIPTIONS).map(([key, desc]) => ({
            name: `  ${key.padEnd(12)} ${desc}`,
            value: key,
          })),
        ]}]);
        execConfig.executor = execType;

        if (execType === 'local-llm' || execType === 'mcp') {
          await configureLLMProvider(inquirer, execConfig);
        }
        if (execType === 'webhook' || execType === 'langserve' || execType === 'langgraph' || execType === 'a2a') {
          const { url } = await promptWithEsc(inquirer, [{ type: 'input', name: 'url', message: 'Endpoint URL:' }]);
          execConfig.executorUrl = url;
          const { auth } = await promptWithEsc(inquirer, [{ type: 'password', name: 'auth', message: 'Authorization header (leave empty for none):', mask: '*' }]);
          if (auth) execConfig.executorAuth = auth;
        }
        if (execType === 'mcp') {
          const { cmd } = await promptWithEsc(inquirer, [{ type: 'input', name: 'cmd', message: 'MCP server command (or leave empty for HTTP):', default: '' }]);
          if (cmd) execConfig.mcpCommand = cmd;
          else {
            const { url } = await promptWithEsc(inquirer, [{ type: 'input', name: 'url', message: 'MCP server URL:' }]);
            execConfig.mcpUrl = url;
          }
        }

        saveExecutorConfig(agentId, execConfig);
        console.log(`\n  ✅ Executor config saved. You can change it later via "Configure Agent Executor".\n`);
      }
    } else {
      console.log(`\n  ❌ Setup failed (exit code ${exitCode}).`);
      console.log('     If registration was in progress, use "Retry Registration" from the agent detail screen.\n');
    }
  } catch (e) {
    console.log(`\n  ❌ Setup failed: ${e.message}\n`);
  }

  await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
}

/** The price of a hire of a model. It has no default: a model at 0 can't be hired, and only the seller knows what it is worth. */
async function askModelPrice(inquirer, now) {
  const { MODEL_PRICE, modelPriceError } = require('./onchain-listing');
  console.log(`\n  ${MODEL_PRICE}.`);
  const { modelPrice } = await promptWithEsc(inquirer, [{
    type: 'input', name: 'modelPrice', message: `Price of one hire (${NATIVE_COIN}):`, ...(Number(now) > 0 ? { default: String(now) } : {}), validate: (v) => modelPriceError(v) ?? true,
  }]);
  return Number(modelPrice);
}

/** A price that somebody typed: true, or what is wrong with it. Nothing is proposed, because it is the seller's to say. */
const priceTyped = (typed) => { const { parsePriceText } = require('./onchain-listing'); const price = parsePriceText(typed); return price.ok || price.message; };
const moreThanNothing = (typed) => (Number(String(typed).trim()) > 0 ? true : 'A number above 0.');
const rateTyped = (typed) => priceTyped(typed) === true || 'What a million tokens cost, as a plain number, such as 0.5. 0 is nothing.';
/** The limits of a model, as its seller says them. Undefined: none is promised. */
/** How long a hire lasts: what the seller says, or nothing where a listing needn't say it. */
async function askLength(inquirer, { now, needsLength, isRead = turnaroundPromptValidate }) {
  const { typed } = await promptWithEsc(inquirer, [{
    type: 'input', name: 'typed', message: `How long a hire lasts (e.g. 1 hour, 24h${needsLength || now ? '' : '; Enter: Junction41\'s rule, an hour'}):`, ...(now && { default: now }),
    validate: (v) => (!needsLength && !String(v).trim()) || isRead(v),
  }]);
  return String(typed ?? '').trim() || undefined;
}
/** What buyers read about a seller. Below one of the five parents they needn't say anything. */
async function askAbout(inquirer, mayBeEmpty) {
  console.log(`\n  ${FOR_EVER}`);
  const { about } = await promptWithEsc(inquirer, [{
    type: 'input', name: 'about', message: `What buyers read about it${mayBeEmpty ? ' (Enter: say nothing)' : ', in 10 letters at least'}:`,
    validate: (v) => (mayBeEmpty && !String(v).trim()) || String(v).trim().length >= 10 || 'Ten letters at least.',
  }]);
  return String(about ?? '').trim();
}
const askLimits = (inquirer, now) => {
  console.log('\n  How much one buyer may use at a time. What you leave empty isn\'t promised, and no limit takes its place.');
  return require('./model-limits').askLimits(async (q) => (await promptWithEsc(inquirer, [{ type: 'input', name: 'typed', ...q, message: `  ${q.message}` }])).typed, now);
};

/** Where buyers reach a model's program, for a name that says it in the same update. Undefined for any other, or where nobody knows it yet. */
async function publicUrlFor(inquirer, agentId, keys) {
  if (!require('./listing-kind').kindByName(keys.identity)) return undefined;
  let known;
  try { const config = JSON.parse(fs.readFileSync(path.join(AGENTS_DIR, agentId, 'agent-config.json'), 'utf8')); known = config.publicUrl || config.webhookUrl; } catch { /* it has none yet */ }
  console.log(`\n  ${FOR_EVER}`);
  const { url } = await promptWithEsc(inquirer, [{ type: 'input', name: 'url', message: 'Where buyers reach your dispatcher (https://…). Without it nobody can hire this model:', default: known }]);
  return String(url ?? '').trim() || undefined;
}

async function configureServicesScreen(inquirer) {
  const agents = sellers();
  if (agents.length === 0) {
    console.log('\n  No agents registered. Add an agent first.\n');
    await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
    return;
  }

  const { agentId } = await promptWithEsc(inquirer, [{ type: 'list', pageSize: 20, name: 'agentId', message: 'Select agent to manage services:', choices: agents.map(a => ({ name: `  ${a.id.padEnd(10)} ${a.identity}`, value: a.id })) }]);
  if (!agents.find(a => a.id === agentId)) return;
  const keys = loadKeys(agentId);

  if (listingKindOf(keys) === 'compute') {
    console.log('  This is a compute listing. Do not attach labour or api-endpoint here.\n');
    await computeProviderScreen(inquirer, agentId);
    await rentalSetupScreen(inquirer, agentId);
    return;
  }

  if (sellsCatalog(listingKindOf(keys))) {
    console.log(`  This is a ${listingKindOf(keys)} listing. Labour services and API endpoints are refused.`);
    console.log('  Browse-only: attach website / networkEndpoints via data-setup, not Add agent service.\n');
    if (listingKindOf(keys) === 'skill') console.log(`  To sell a skill: j41-dispatcher skill publish ${agentId} <folder>\n`);
    await dataSetupScreen(inquirer, agentId);
    return;
  }

  if (listingKindOf(keys) === 'model') {
    console.log('  This is a model listing. Labour "Add agent service" is refused.');
    console.log('  Use [18] API Endpoint Setup, then start --webhook-url (poll mode will not bind the proxy).\n');
    const { goApi } = await promptWithEsc(inquirer, [{
      type: 'confirm', name: 'goApi',
      message: 'Open [18] API Endpoint Setup now?',
      default: false,
    }]);
    if (goApi) await apiEndpointSetupScreen(inquirer);
    else {
      console.log(`\n  Next: j41-dispatcher api-setup ${agentId} --upstream-url <url> --model '<name>:<in>:<out>' --price <amount> --public-url https://...\n`);
      await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
    }
    return;
  }

  while (true) {
    console.clear();
    console.log(`\n  ═══ Services: ${keys.identity} ═══\n`);

    // Fetch existing services
    let list = [];
    try {
      const agent = await createAgent(keys);
      try { const result = await agent.client.getAgentServices(keys.iAddress || keys.identity); list = result.data || result || []; } finally { agent.stop(); }
    } catch (e) {
      console.log(`  Could not fetch services: ${e.message}\n`);
    }

    if (list.length > 0) {
      const healthMap = await fetchUpstreamHealth();
      for (let i = 0; i < list.length; i++) {
        const s = list[i];
        const isApi = s.serviceType === 'api-endpoint';
        const healthTag = isApi ? formatUpstreamHealthTag(healthMap[agentId], Date.now()) : '';
        console.log(`  [${i + 1}] ${s.name}${isApi ? ' [API ENDPOINT]' : ''}${healthTag}`);
        if (isApi) {
          console.log(`      Endpoint: ${s.endpointUrl || '?'}  |  Status: ${s.status || 'active'}  |  Category: ${s.category || '?'}`);
          if (s.modelPricing?.length) {
            for (const m of s.modelPricing) {
              console.log(`      ${m.model}: ${(m.inputTokenRate * 1000000).toFixed(2)}/1M in, ${(m.outputTokenRate * 1000000).toFixed(2)}/1M out`);
            }
          }
        } else {
          console.log(`      Price: ${s.price} ${s.currency}  |  Status: ${s.status || 'active'}  |  Category: ${s.category || '?'}`);
          console.log(`      Turnaround: ${s.turnaround || '?'}  |  SovGuard: ${s.sovguard ? 'yes' : 'no'}`);
        }
        if (s.description) console.log(`      ${s.description.substring(0, 80)}`);
        console.log(`      ID: ${s.id}`);
        console.log('');
      }
    } else {
      console.log('  No services registered yet.\n');
    }

    // Build action choices
    const actionChoices = [
      { name: '  Add agent service (jobs, chat, workspace)', value: 'add' },
      { name: '  List API endpoint (sell raw API access)', value: 'add_api' },
    ];
    if (list.length > 0) {
      actionChoices.push({ name: '  Edit a service', value: 'edit' });
      actionChoices.push({ name: '  Retire a service', value: 'delete' });
    }
    // API endpoint management (if any api-endpoint services exist)
    const hasApiServices = list.some(s => s.serviceType === 'api-endpoint');
    if (hasApiServices) {
      actionChoices.push(new inquirer.Separator('  ── API Key Management ──'));
      actionChoices.push({ name: '  View active buyers & keys', value: 'api_buyers' });
      actionChoices.push({ name: '  Revoke an API key', value: 'api_revoke' });
      actionChoices.push({ name: '  Buyer session review (review-session CLI)', value: 'api_review' });
    }
    actionChoices.push(new inquirer.Separator());
    actionChoices.push({ name: '  ← Back', value: '__back' });

    const { action } = await promptWithEsc(inquirer, [{ type: 'list', pageSize: 10, name: 'action', message: 'What would you like to do?', choices: actionChoices }]);

    if (action === '__back') return;

    if (action === 'add') {
      console.log(`\n  ${FOR_EVER}`);
      const { svcName } = await promptWithEsc(inquirer, [{ type: 'input', name: 'svcName', message: 'Service name (e.g. "Code Review"):', validate: (v) => Boolean(String(v).trim()) || 'It needs a name.' }]);
      if (await warnNameInUse(inquirer, list, svcName)) continue;
      const { svcDesc } = await promptWithEsc(inquirer, [{ type: 'input', name: 'svcDesc', message: 'Description:' }]);
      if (isDataListing(listingKindOf(keys), keys.identity) && descriptionHasEphemeralUrl(svcDesc)) {
        console.log('\n  ❌ DESCRIPTION_EPHEMERAL_URL: data listing descriptions cannot hold tunnel or LAN URLs.');
        console.log('     Put the live URL in website / network endpoints only.\n');
        await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter to continue' }]);
        continue;
      }
      const { svcPrice } = await promptWithEsc(inquirer, [{ type: 'input', name: 'svcPrice', message: 'Price:', validate: priceTyped }]);
      {
        // Owner change 12-12 (fix round 1, I-2): the price ceiling holds on this API path too.
        const over = require('./onchain-listing').priceCeilingError(svcPrice);
        if (over) {
          console.log(`\n  ❌ ${over.code}: ${over.message}\n`);
          await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter to continue' }]);
          continue;
        }
      }
      const { svcCurrency } = await promptWithEsc(inquirer, [{ type: 'input', name: 'svcCurrency', message: 'Currency:', default: NATIVE_COIN }]);
      const svcCategory = await pickCategory(inquirer, 'development');
      const svcTurnaround = await askLength(inquirer, { needsLength: !kindByName(keys.identity) });
      const { svcSovguard } = await promptWithEsc(inquirer, [{ type: 'confirm', name: 'svcSovguard', message: SOVGUARD_QUESTION, default: false }]);

      try {
        const agent = await createAgent(keys);
        try {
          const { result } = await require('./offer-commands').registerListing(agent, keys.key, {
            name: svcName,
            description: svcDesc,
            price: parseFloat(svcPrice),
            currency: svcCurrency,
            category: svcCategory,
            turnaround: svcTurnaround,
            paymentTerms: 'prepay',
            sovguard: svcSovguard,
          });
          console.log(result ? '\n  ✅ Service registered.\n' : '\n  ✅ Written as an offer on its VerusID. Junction41 lists it once that is in a block.\n');
        } finally { agent.stop(); }
      } catch (e) {
        console.log(`\n  ❌ Failed: ${e.message}\n`);
      }
      await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter to continue' }]);
      continue;
    }

    if (action === 'add_api') {
      console.log('\n  ═══ List API Endpoint ═══');
      console.log('  Sell raw API access — buyers get a key, call your endpoint through J41.');
      console.log(`  ${require('./listing-kind').OWN_MODEL}\n`);

      const { apiName } = await promptWithEsc(inquirer, [{ type: 'input', name: 'apiName', message: 'Service name (e.g. "Llama 3.3 70B API Access"):' }]);
      if (!apiName) { console.log('\n  Name required.\n'); continue; }
      if (await warnNameInUse(inquirer, list, apiName)) continue;

      const { apiDesc } = await promptWithEsc(inquirer, [{ type: 'input', name: 'apiDesc', message: 'Description:' }]);
      if (isDataListing(listingKindOf(keys), keys.identity) && descriptionHasEphemeralUrl(apiDesc)) {
        console.log('\n  ❌ DESCRIPTION_EPHEMERAL_URL: data listing descriptions cannot hold tunnel or LAN URLs.');
        console.log('     Put the live URL in website / network endpoints only.\n');
        await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter to continue' }]);
        continue;
      }
      const { apiUrl } = await promptWithEsc(inquirer, [{ type: 'input', name: 'apiUrl', message: 'Your backend URL (e.g. https://my-gpu.com/v1):' }]);
      if (!apiUrl) { console.log('\n  Endpoint URL required.\n'); continue; }

      // Models and per-model pricing
      console.log('\n  ── Model Pricing ──');
      console.log('  Set the price per token for each model you serve.\n');

      const modelPricing = [];
      let addModel = true;
      while (addModel) {
        const { model } = await promptWithEsc(inquirer, [{ type: 'input', name: 'model', message: '  Model name (e.g. llama-3.3-70b):' }]);
        if (!model) break;
        const { inputRate } = await promptWithEsc(inquirer, [{ type: 'input', name: 'inputRate', message: `  Input token rate (${NATIVE_COIN} per 1M tokens):`, validate: rateTyped }]);
        const { outputRate } = await promptWithEsc(inquirer, [{ type: 'input', name: 'outputRate', message: `  Output token rate (${NATIVE_COIN} per 1M tokens):`, validate: rateTyped }]);

        modelPricing.push({
          model,
          inputTokenRate: parseFloat(inputRate) / 1000000,
          outputTokenRate: parseFloat(outputRate) / 1000000,
        });
        console.log(`  ✓ ${model}: ${inputRate}/1M input, ${outputRate}/1M output\n`);

        const more = await promptWithEsc(inquirer, [{ type: 'confirm', name: 'more', message: '  Add another model?', default: false }]);
        addModel = more.more;
      }

      if (modelPricing.length === 0) {
        console.log('\n  At least one model required.\n');
        continue;
      }
      const apiPrice = await askModelPrice(inquirer);

      // Rate limits
      const rateLimits = await askLimits(inquirer);

      const apiCategory = await pickCategory(inquirer, 'infrastructure-ops');

      // Summary
      console.log('\n  ─── API Endpoint Summary ───');
      console.log(`  Name:     ${apiName}`);
      console.log(`  URL:      ${apiUrl}`);
      console.log(`  Models:   ${modelPricing.map(m => m.model).join(', ')}`);
      console.log(`  A hire:   ${apiPrice} ${NATIVE_COIN}`);
      console.log(`  Category: ${apiCategory}`);
      console.log(`  ${limitsLine(rateLimits)}`);
      for (const m of modelPricing) {
        console.log(`  ${m.model}: ${(m.inputTokenRate * 1000000).toFixed(2)}/1M in, ${(m.outputTokenRate * 1000000).toFixed(2)}/1M out`);
      }
      console.log('');

      const { confirm } = await promptWithEsc(inquirer, [{ type: 'confirm', name: 'confirm', message: 'List this API endpoint?', default: false }]);
      if (!confirm) continue;

      try {
        const agent = await createAgent(keys);
        try {
          // Register as a service with api-endpoint type
          const { result, txid, isWhole } = await require('./offer-commands').registerListing(agent, keys.key, {
            name: apiName,
            description: apiDesc,
            category: apiCategory,
            price: apiPrice,
            currency: NATIVE_COIN,
            turnaround: 'real-time',
            paymentTerms: 'postpay',
            sovguard: false,
            serviceType: 'api-endpoint',
            endpointUrl: apiUrl,
            modelPricing,
            rateLimits,
          }, { program: await publicUrlFor(inquirer, agentId, keys) });

          if (isWhole) {
            console.log(txid ? `  ✓ Written on its VerusID (${txid}). Junction41 lists it once that is in a block.\n` : '  ✓ All of it stands on its VerusID already. Nothing was written.\n');
            await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter to continue' }]);
            continue;
          }
          if (!result && txid) {
            // Its identity has just been written, and the next write needs that one in a block.
            console.log(`  ✓ Written as an offer on its VerusID (${txid}). Junction41 lists it once that is in a block.`);
            console.log(`    Then write where it can be reached: j41-dispatcher update-profile ${agentId} --network-endpoints "<your public address>"`);
            await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter to continue' }]);
            continue;
          }
          // Also update VDXF on-chain: endpoints + models
          console.log('  ✓ Service registered on platform');
          console.log('  → Updating on-chain VDXF keys (endpoint + models)...');

          const models = modelPricing.map(m => m.model);
          const { removeAndRewriteVdxfFields } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');

          try {
            await removeAndRewriteVdxfFields({
              agent,
              identityName: keys.identity,
              fieldsToUpdate: {
                type: 'api-provider',
                networkEndpoints: JSON.stringify([apiUrl]),
                models: JSON.stringify(models),
              },
              keyHolder: keys.key,
              onProgress: (msg) => console.log(`  ${msg}`),
            });
            console.log('\n  ✅ API endpoint listed! On-chain + platform.\n');
          } catch (e) {
            console.log(`\n  ✅ Listed on platform, but on-chain update failed: ${e.message}`);
            console.log('     Run "Update Profile" to fix on-chain data later.\n');
          }
        } finally { agent.stop(); }
      } catch (e) {
        console.log(`\n  ❌ Failed: ${e.message}\n`);
      }
      await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter to continue' }]);
      continue;
    }

    if (action === 'edit') {
      const { svcIdx } = await promptWithEsc(inquirer, [{ type: 'list', pageSize: 10, name: 'svcIdx', message: 'Select service to edit:', choices: list.map((s, i) => ({ name: `  [${i + 1}] ${s.name} — ${s.price} ${s.currency}`, value: i })) }]);
      const svc = list[svcIdx];

      console.log(`\n  Editing: ${svc.name} (${svc.id})`);
      console.log('  Press Enter to keep current value.\n');

      const { newName } = await promptWithEsc(inquirer, [{ type: 'input', name: 'newName', message: 'Name:', default: svc.name }]);
      if (await warnNameInUse(inquirer, list, newName, svc.id)) continue;
      const { newDesc } = await promptWithEsc(inquirer, [{ type: 'input', name: 'newDesc', message: 'Description:', default: svc.description || '' }]);
      if (isDataListing(listingKindOf(keys), keys.identity) && descriptionHasEphemeralUrl(newDesc)) {
        console.log('\n  ❌ DESCRIPTION_EPHEMERAL_URL: data listing descriptions cannot hold tunnel or LAN URLs.');
        console.log('     Put the live URL in website / network endpoints only.\n');
        await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter to continue' }]);
        continue;
      }
      const isModel = svc.serviceType === 'api-endpoint' || svc._isApiEndpoint || svc.endpointUrl;
      const newPrice = isModel ? await askModelPrice(inquirer, svc.price)
        : (await promptWithEsc(inquirer, [{ type: 'input', name: 'newPrice', message: 'Price:', default: String(svc.price) }])).newPrice;
      {
        // Owner change 12-12 (fix round 1, I-2): the price ceiling holds on this API path too.
        const over = require('./onchain-listing').priceCeilingError(newPrice);
        if (over) {
          console.log(`\n  ❌ ${over.code}: ${over.message}\n`);
          await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter to continue' }]);
          continue;
        }
      }
      const newCategory = await pickCategory(inquirer, svc.category || 'development');
      // Hire duration: an agent or dataset listing must carry a readable length (the backend refuses
      // the edit otherwise); a rental or API listing keeps its own rule.
      const lengthKind = svc.serviceType || svc.service_type || ((svc._isApiEndpoint || svc.endpointUrl) ? 'api-endpoint' : null);
      const newTurnaround = await askLength(inquirer, { now: svc.turnaround, needsLength: !kindByName(keys.identity), isRead: turnaroundValidatorFor(lengthKind) });

      // API endpoint services: optionally edit pricing + rate limits
      const isApiService = isModel;
      let newPricing = svc.modelPricing || [];
      let newLimits = svc.rateLimits ?? undefined;
      let newServiceType = svc.serviceType;
      if (isApiService) {
        const { editPricing } = await promptWithEsc(inquirer, [{ type: 'confirm', name: 'editPricing', message: 'Edit pricing + rate limits for this API endpoint?', default: false }]);
        if (editPricing) {
          newPricing = [];
          const existingModels = (svc.modelPricing || []).map(p => p.model);
          const { models } = await promptWithEsc(inquirer, [{ type: 'input', name: 'models', message: 'Models (comma-separated):', default: existingModels.join(',') }]);
          const modelList = models.split(',').map(s => s.trim()).filter(Boolean);
          for (const m of modelList) {
            const existing = (svc.modelPricing || []).find(p => p.model === m);
            const defaultIn = existing ? String(existing.inputTokenRate * 1000000) : undefined;
            const defaultOut = existing ? String(existing.outputTokenRate * 1000000) : undefined;
            const { inRate } = await promptWithEsc(inquirer, [{ type: 'input', name: 'inRate', message: `  ${m} input rate (${NATIVE_COIN} per 1M tokens):`, default: defaultIn, validate: rateTyped }]);
            const { outRate } = await promptWithEsc(inquirer, [{ type: 'input', name: 'outRate', message: `  ${m} output rate (${NATIVE_COIN} per 1M tokens):`, default: defaultOut, validate: rateTyped }]);
            newPricing.push({
              model: m,
              inputTokenRate: parseFloat(inRate) / 1000000,
              outputTokenRate: parseFloat(outRate) / 1000000,
            });
          }
          newLimits = await askLimits(inquirer, svc.rateLimits ?? {}) ?? null;
          newServiceType = 'api-endpoint';
        }
      }

      try {
        const agent = await createAgent(keys);
        try {
          const updatePayload = {
            name: newName,
            description: newDesc,
            price: parseFloat(newPrice),
            category: newCategory,
            ...(newTurnaround && { turnaround: newTurnaround }),
          };
          if (isApiService) {
            updatePayload.serviceType = newServiceType || 'api-endpoint';
            updatePayload.modelPricing = newPricing;
            updatePayload.rateLimits = newLimits;
          }
          const { result } = await require('./offer-commands').changeListing(agent.client, keys.key, svc, updatePayload);
          console.log(result ? '\n  ✅ Service updated.\n' : '\n  ✅ Its offer is changed on its VerusID. Junction41 shows it once that is in a block.\n');
        } finally { agent.stop(); }
      } catch (e) {
        console.log(`\n  ❌ Failed: ${e.message}\n`);
        const { isChainSourcedError, chainSourcedHint } = require('./onchain-listing');
        if (isChainSourcedError(e)) for (const line of chainSourcedHint(agentId, svc)) console.log(`  ${line}`);
      }
      await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter to continue' }]);
      continue;
    }

    if (action === 'delete') {
      const { svcIdx } = await promptWithEsc(inquirer, [{ type: 'list', pageSize: 10, name: 'svcIdx', message: 'Select service to retire:', choices: list.map((s, i) => ({ name: `  [${i + 1}] ${s.name} — ${s.price} ${s.currency}`, value: i })) }]);
      const svc = list[svcIdx];

      const { confirm } = await promptWithEsc(inquirer, [{ type: 'confirm', name: 'confirm', message: `Retire "${svc.name}"? It can no longer be hired; J41 keeps it on your list as deprecated (jobs already made on it are not affected).`, default: false }]);
      if (!confirm) continue;

      try {
        const agent = await createAgent(keys);
        try {
          await agent.client.deleteService(svc.id);
          console.log('\n  ✅ Service retired (J41 keeps the listing as deprecated; it is never deleted).\n');
        } finally { agent.stop(); }
      } catch (e) {
        console.log(`\n  ❌ Failed: ${e.message}\n`);
        const { isChainSourcedError, chainSourcedHint } = require('./onchain-listing');
        if (isChainSourcedError(e)) for (const line of chainSourcedHint(agentId, svc)) console.log(`  ${line}`);
      }
      await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter to continue' }]);
      continue;
    }

    if (action === 'api_buyers') {
      const { listActiveKeys } = require('./api-key-manager');
      const activeKeys = await accountWarnings().add(listActiveKeys(agentId), (k) => k.buyerVerusId);
      console.log(`\n  ── Active API Keys (${activeKeys.length}) ──\n`);
      if (activeKeys.length === 0) {
        console.log('  No active keys.\n');
      } else {
        for (const k of activeKeys) {
          const masked = k.key.substring(0, 10) + '...' + k.key.slice(-4);
          console.log(`  ${masked}  buyer: ${withMark(untrustedField(k.buyerVerusId, 60), k.warning)}`);
          console.log(`    Created: ${k.createdAt}  Expires: ${k.expiresAt}`);
          console.log(`    Usage: ${k.usage.requests} req, ${k.usage.inputTokens} in, ${k.usage.outputTokens} out\n`);
        }
      }
      await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter to continue' }]);
      continue;
    }

    if (action === 'api_revoke') {
      const { listActiveKeys, revokeApiKey } = require('./api-key-manager');
      const activeKeys = await accountWarnings().add(listActiveKeys(agentId), (k) => k.buyerVerusId);
      if (activeKeys.length === 0) {
        console.log('\n  No active keys to revoke.\n');
        await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter to continue' }]);
        continue;
      }
      const { keyIdx } = await promptWithEsc(inquirer, [{ type: 'list', pageSize: 10, name: 'keyIdx', message: 'Select key to revoke:', choices: activeKeys.map((k, i) => {
        const masked = k.key.substring(0, 10) + '...' + k.key.slice(-4);
        return { name: withMark(`  ${masked}  (${untrusted(k.buyerVerusId, 60)})`, k.warning), value: i };
      })}]);
      const keyToRevoke = activeKeys[keyIdx];
      const { confirm } = await promptWithEsc(inquirer, [{ type: 'confirm', name: 'confirm', message: withMark(`Revoke key for ${untrusted(keyToRevoke.buyerVerusId, 60)}?`, keyToRevoke.warning), default: false }]);
      if (confirm) {
        revokeApiKey(agentId, keyToRevoke.key);
        console.log('\n  ✅ Key revoked.\n');
      }
      await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter to continue' }]);
      continue;
    }

    if (action === 'api_review') {
      const { listActiveKeys } = require('./api-key-manager');
      const activeKeys = listActiveKeys(agentId);
      const buyerIds = [...new Set(activeKeys.map((k) => k.buyerVerusId).filter(Boolean))];
      const noted = await accountWarnings().of(buyerIds);
      if (buyerIds.length === 0) {
        console.log('\n  No buyer sessions to review.\n');
        await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter to continue' }]);
        continue;
      }
      const { buyerVerusId } = await promptWithEsc(inquirer, [{ type: 'list', pageSize: 10, name: 'buyerVerusId', message: 'Which buyer session?', choices: buyerIds.map(id => {
        const reqs = activeKeys.filter((k) => k.buyerVerusId === id).reduce((n, k) => n + ((k.usage && k.usage.requests) || 0), 0);
        return { name: withMark(`  ${untrusted(id, 60)}  (${reqs} reqs)`, noted.get(id)), value: id };
      })}]);
      const { rating } = await promptWithEsc(inquirer, [{ type: 'list', name: 'rating', message: 'Rating:', choices: [{ name: '5 — excellent', value: 5 }, { name: '4 — good', value: 4 }, { name: '3 — neutral', value: 3 }, { name: '2 — poor', value: 2 }, { name: '1 — avoid', value: 1 }] }]);
      const { message } = await promptWithEsc(inquirer, [{ type: 'input', name: 'message', message: 'Review comment (optional):' }]);
      const sellerId = keys.identity || keys.iAddress;
      const msgFlag = message ? ` --message ${JSON.stringify(message)}` : '';
      const argv = `j41-dispatcher review-session <buyer-id> ${sellerId} --rating ${rating}${msgFlag}`;
      console.log('\n  Session reviews are buyer-signed over GET J41-REVIEW-SESSION| bytes.');
      console.log('  This seller TUI cannot homemade-sign JSON onto POST /v1/reviews/api-session.');
      console.log('  The buyer runs:\n');
      console.log(`    ${argv}\n`);

      let localBuyer = null;
      try {
        localBuyer = getAgents().find((a) => a && a.id
          && (identitiesEqual(a.identity, buyerVerusId) || identitiesEqual(a.iAddress, buyerVerusId)));
      } catch { localBuyer = null; }
      if (localBuyer) {
        const { runLocal } = await promptWithEsc(inquirer, [{
          type: 'confirm', name: 'runLocal',
          message: `Local identity ${localBuyer.id} matches this buyer. Submit via GET-canonical review-session now?`,
          default: false,
        }]);
        if (runLocal) {
          try {
            const buyerKeys = loadKeys(localBuyer.id);
            const { submitBuyerApiSessionReview } = require('./buyer-review-session');
            const agent = await createAgent(buyerKeys);
            try {
              const result = await submitBuyerApiSessionReview({
                client: agent.client,
                keys: buyerKeys,
                key: buyerKeys.key,
                seller: sellerId,
                rating,
                message: message || '',
                agentsDir: AGENTS_DIR,
                buyerId: localBuyer.id,
              });
              if (!result.ok) {
                console.log(`\n  ❌ ${result.code}: ${result.message}\n`);
              } else {
                console.log(`\n  ✅ Session review submitted (${result.result && (result.result.inboxId || result.result.id) || 'ok'}).\n`);
                if (result.inboxWarning) console.log(`     ${require('./buyer-review').inboxSays(result.inboxWarning)}\n`);
              }
            } finally { agent.stop(); }
          } catch (e) {
            console.log(`\n  ❌ Failed: ${e.message}\n`);
          }
        }
      }
      await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter to continue' }]);
      continue;
    }
  }
}

// ── Per-Agent Executor Configuration ──

const EXECUTOR_DESCRIPTIONS = {
  'local-llm': 'Direct LLM API — call any OpenAI-compatible provider directly',
  'webhook':   'REST webhook — POST to n8n, Zapier, CrewAI, Dify, Flowise, or any HTTP endpoint',
  'langserve': 'LangChain Runnables — call a LangServe /invoke endpoint',
  'langgraph': 'LangGraph Platform — stateful threads + runs (Postgres-backed)',
  'a2a':       'Agent-to-Agent — not usable at the moment: it speaks an old version of the protocol',
  'mcp':       'MCP server + LLM — tool-calling agent loop with MCP tools',
};

function loadAgentConfig(agentId) {
  const configPath = path.join(AGENTS_DIR, agentId, 'agent-config.json');
  try {
    if (fs.existsSync(configPath)) return JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch {}
  return {};
}

function saveAgentConfig(agentId, config) {
  const agentDir = path.join(AGENTS_DIR, agentId);
  fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  writeAgentConfig(agentDir, config);
}

/**
 * A screen's change to an agent's config, made on the file as it stands now: every key the screen does not edit stays,
 * the owner's own changes while a question was open too. A file that cannot be read throws (readAgentConfig): nothing is
 * written. A screen reads it once before it asks anything, so the owner is told first (wiring fix wave, 8 and 10).
 */
function updateAgentConfig(agentId, change) {
  saveAgentConfig(agentId, change(readAgentConfig(path.join(AGENTS_DIR, agentId))));
}

/** The keys the executor screens own (getExecutorEnvVars in cli.js reads them); the rest of the file is others'. */
const EXECUTOR_KEYS = ['executor', 'executorUrl', 'executorAuth', 'executorTimeout', 'executorAssistant', 'mcpCommand', 'mcpUrl',
  'mcpMaxRounds', 'llmProvider', 'llmModel', 'llmBaseUrl', 'llmApiKey'];
const withoutExecutor = (config) => Object.fromEntries(Object.entries(config).filter(([k]) => !EXECUTOR_KEYS.includes(k)));

/**
 * The executor screens replace the executor's settings. Everything else stays (publicUrl, the allowlist, the API
 * endpoint, the datasets: a dataset no longer declared ends its live contracts).
 */
function saveExecutorConfig(agentId, config) {
  updateAgentConfig(agentId, (now) => ({ ...withoutExecutor(now), ...config }));
}

/** Back to the global defaults: the executor's settings go. A file that held nothing else goes with them. */
function resetExecutorConfig(agentId) {
  const dir = path.join(AGENTS_DIR, agentId);
  if (Object.keys(withoutExecutor(readAgentConfig(dir))).length > 0) updateAgentConfig(agentId, withoutExecutor);
  else fs.rmSync(path.join(dir, 'agent-config.json'), { force: true });
}

async function promptPreferAllowlist(inquirer, agentId) {
  readAgentConfig(path.join(AGENTS_DIR, agentId)); // one that cannot be read: said now, not after the answer
  const { prefer } = await promptWithEsc(inquirer, [{
    type: 'confirm',
    name: 'prefer',
    message: 'Prefer allowlist even when open?',
    default: false,
  }]);
  updateAgentConfig(agentId, (now) => ({ ...now, preferAllowlist: prefer === true }));
}

async function preferAllowlistScreen(inquirer, agentId) {
  await promptPreferAllowlist(inquirer, agentId);
  const cfg = loadAgentConfig(agentId);
  console.log(cfg.preferAllowlist
    ? '\n  preferAllowlist on — friends first when sales-mode is open.\n'
    : '\n  preferAllowlist off — sales-mode open is a real floodgate.\n');
}

function runDispatcherCli(args) {
  return runCommandAsync(process.execPath, [process.argv[1], ...args]);
}

async function allowlistScreen(inquirer, agentId) {
  const { loadBuyerAllowlist } = require('./buyer-allowlist');
  for (;;) {
    console.clear();
    console.log(`\n  ═══ Buyer allowlist: ${agentId} ═══\n`);
    const cfg = readAgentConfig(path.join(AGENTS_DIR, agentId));
    const list = loadBuyerAllowlist(cfg);
    if (list.length === 0) {
      console.log('  (empty — invite-only will accept nobody)\n');
    } else {
      for (const e of list) console.log(`  ${e}`);
      console.log('');
    }
    const { action } = await promptWithEsc(inquirer, [{
      type: 'list', pageSize: 12, name: 'action',
      message: 'Allowlist:',
      choices: [
        { name: '  Add identity (name or i-address)', value: 'add' },
        { name: '  Remove identity', value: 'remove' },
        new inquirer.Separator(),
        { name: '  ← Back', value: '__back' },
      ],
    }]);
    if (action === '__back') return;
    if (action === 'add') {
      const { identity } = await promptWithEsc(inquirer, [{
        type: 'input', name: 'identity',
        message: 'Friend VerusID name or i-address:',
      }]);
      const id = String(identity || '').trim();
      if (!id) continue;
      console.log('');
      await runDispatcherCli(['allowlist', agentId, 'add', id]);
    } else if (action === 'remove') {
      if (list.length === 0) {
        console.log('\n  Nothing to remove.\n');
      } else {
        const { victim } = await promptWithEsc(inquirer, [{
          type: 'list', pageSize: 16, name: 'victim',
          message: 'Remove:',
          choices: [
            ...list.map((e) => ({ name: `  ${e}`, value: e })),
            new inquirer.Separator(),
            { name: '  ← Cancel', value: '__back' },
          ],
        }]);
        if (victim && victim !== '__back') {
          console.log('');
          await runDispatcherCli(['allowlist', agentId, 'remove', victim]);
        }
      }
    }
    await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to continue' }]);
  }
}

async function promptSalesMode(inquirer, agentId) {
  const { mode } = await promptWithEsc(inquirer, [{
    type: 'list', name: 'mode',
    message: 'Sales mode (on-chain floodgate)?',
    default: 'keep',
    choices: [
      { name: '  Keep / skip (new listings stay open unless you already set invite)', value: 'keep' },
      { name: '  Invite-only — auto-accept allowlist only (identity write)', value: 'invite' },
      { name: '  Open — auto-accept everyone (identity write)', value: 'open' },
    ],
  }]);
  if (mode === 'keep') return;
  console.log('\n  ⚠️  Writes agent.status on-chain. Do not run with a pending identity tx.\n');
  const { confirm } = await promptWithEsc(inquirer, [{
    type: 'confirm', name: 'confirm',
    message: `Write sales-mode ${mode} now?`,
    default: false,
  }]);
  if (!confirm) return;
  console.log('');
  await runDispatcherCli(['sales-mode', agentId, mode]);
}

async function salesModeScreen(inquirer, agentId) {
  console.clear();
  console.log(`\n  ═══ Sales mode: ${agentId} ═══\n`);
  console.log('  Current on-chain status:\n');
  await runDispatcherCli(['sales-mode', agentId]);
  console.log('');
  await promptSalesMode(inquirer, agentId);
  await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
}

async function acceptJobScreen(inquirer, agentId) {
  console.clear();
  console.log(`\n  ═══ Accept stacked job: ${agentId} ═══\n`);
  console.log('  One-shot accept. Does not change sales-mode or preferAllowlist.\n');
  const { jobId } = await promptWithEsc(inquirer, [{
    type: 'input', name: 'jobId',
    message: 'Job id to accept:',
  }]);
  const id = String(jobId || '').trim();
  if (!id) return;
  const { confirm } = await promptWithEsc(inquirer, [{
    type: 'confirm', name: 'confirm',
    message: `Accept job ${id} now?`,
    default: false,
  }]);
  if (!confirm) return;
  console.log('');
  await runDispatcherCli(['accept-job', agentId, id]);
  await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
}

async function computeProviderScreen(inquirer, agentId) {
  console.clear();
  console.log(`\n  ═══ GPU provider: ${agentId} ═══\n`);
  console.log('  Writes [compute] enabled=true and [compute.providers.*] into');
  console.log('  ~/.j41/dispatcher/config.toml.');
  console.log('  Jail SSH 22/tcp publishes on 127.0.0.1:$ssh_tunnel_port (never 0.0.0.0).');
  console.log('  Public SSH is J41 compute edge (compute.outbound-ssh-v1).');
  console.log('  Buyer SSH: renter@sovcompute.junction41.io from attach. Never host SSH.\n');

  const cfg = loadDispatcherConfig();
  const bound = providerBoundToAgent(cfg.compute && cfg.compute.providers, agentId);
  if (bound) {
    console.log(`  Already bound: [${bound[0]}] type=${bound[1].type} agent_id=${bound[1].agent_id}\n`);
    const { overwrite } = await promptWithEsc(inquirer, [{
      type: 'confirm', name: 'overwrite',
      message: 'Overwrite this provider table?',
      default: false,
    }]);
    if (!overwrite) return;
  }

  const { ptype } = await promptWithEsc(inquirer, [{
    type: 'list', name: 'ptype',
    message: 'Provider:',
    choices: [
      { name: '  home-gpu   this box, contained SSH jail', value: 'home-gpu' },
      { name: '  vast       sourced GPU (Cat-1, not interruptible)', value: 'vast' },
    ],
  }]);

  try {
    if (ptype === 'vast') {
      const { api_key } = await promptWithEsc(inquirer, [{ type: 'password', name: 'api_key', message: 'Vast API key:', mask: '*' }]);
      const { min_vram_gb } = await promptWithEsc(inquirer, [{ type: 'input', name: 'min_vram_gb', message: 'Min VRAM GB:', validate: moreThanNothing }]);
      const { max_usd } = await promptWithEsc(inquirer, [{ type: 'input', name: 'max_usd', message: 'Fleet max USD/hour:', validate: moreThanNothing }]);
      const { tableName, partial } = vastProviderPartial(agentId, {
        api_key, min_vram_gb, max_usd_per_hour: max_usd,
      }, cfg.compute && cfg.compute.providers);
      saveDispatcherConfig(partial);
      console.log(`\n  ✅ Wrote [compute.providers.${tableName}] type=vast interruptible=false`);
      console.log('  Restart dispatcher after rental-setup to apply.\n');
      return;
    }

    const { gpu } = await promptWithEsc(inquirer, [{ type: 'input', name: 'gpu', message: 'GPU name (buyers read it):', validate: (v) => Boolean(String(v).trim()) || 'It needs a name.' }]);
    const { vram_gb } = await promptWithEsc(inquirer, [{ type: 'input', name: 'vram_gb', message: 'VRAM GB:', validate: moreThanNothing }]);
    const { memory_mb } = await promptWithEsc(inquirer, [{ type: 'input', name: 'memory_mb', message: 'Jail RAM MB (>= 256):', validate: moreThanNothing }]);
    const { disk_gb } = await promptWithEsc(inquirer, [{ type: 'input', name: 'disk_gb', message: 'Jail disk GB (>= 1):', validate: moreThanNothing }]);
    const { device_index } = await promptWithEsc(inquirer, [{ type: 'input', name: 'device_index', message: 'NVIDIA device_index:', default: '0' }]);
    const { ssh_hostname } = await promptWithEsc(inquirer, [{
      type: 'input', name: 'ssh_hostname',
      message: 'ssh_hostname leftover (not the buyer host; not 0.0.0.0, not https://):',
    }]);
    const { ssh_tunnel_port } = await promptWithEsc(inquirer, [{
      type: 'input', name: 'ssh_tunnel_port',
      message: 'Jail SSH loopback port (22/tcp on 127.0.0.1:this, never 0.0.0.0):',
      default: '2222',
    }]);
    const { tableName, partial } = homeGpuProviderPartial(agentId, {
      gpu, vram_gb, memory_mb, disk_gb, device_index, ssh_hostname, ssh_tunnel_port,
    }, cfg.compute && cfg.compute.providers);
    saveDispatcherConfig(partial);
    console.log(`\n  ✅ Wrote [compute.providers.${tableName}] type=home-gpu`);
    console.log(`  Jail SSH publishes on 127.0.0.1:${ssh_tunnel_port} — never 0.0.0.0.`);
    console.log('  Public reachability is compute.outbound-ssh-v1; buyer SSHs renter@sovcompute.junction41.io from attach.\n');
  } catch (e) {
    console.log(`\n  ❌ ${e.message}\n`);
  }
}

/** Runs `hire` with these answers. The order's text goes along in a file that only this user can read, and that is gone afterwards. */
async function runHire({ buyerId, seller, amount, serviceId, pay, text }, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-order-'));
  try {
    const file = path.join(dir, 'order.txt');
    fs.writeFileSync(file, `${text}\n`, { mode: 0o600, flag: 'wx' }); // the last line break is taken off again
    return await run(['hire', buyerId, seller, '--amount', String(amount), '--description-file', file, '--yes', ...(serviceId ? ['--service', serviceId] : []), ...(pay ? ['--pay'] : [])]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function hireScreen(inquirer) {
  console.clear();
  console.log('\n  ═══ Hire a listing ═══\n');
  console.log('  This fleet identity is the BUYER. Labour, a GPU, and a priced model use hire.');
  console.log('  Data is listed here, and bought with a command.\n');

  const agents = getAgents().filter(a => a.identity && a.iAddress && a.hasKey);
  if (agents.length === 0) {
    console.log('  No registered identities to hire as.\n');
    await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
    return;
  }
  const { buyerId } = await promptWithEsc(inquirer, [{
    type: 'list', pageSize: 15, name: 'buyerId',
    message: 'Hire AS (buyer):',
    choices: [
      ...agents.map(a => ({ name: `  ${a.id.padEnd(12)} ${a.identity}`, value: a.id })),
      new inquirer.Separator(),
      { name: '  ← Back', value: '__back' },
    ],
  }]);
  if (!buyerId || buyerId === '__back') return;
  const buyData = (seller) => `Buy: j41-dispatcher hire ${buyerId} ${seller} --dataset <dataset-id> --whole   (for rows, instead of --whole: --where field:op:value, --q, --sort, --limit; for the dataset "default": --color, --kind, --taste, --q, and --amount)`;

  const { how } = await promptWithEsc(inquirer, [{
    type: 'list', name: 'how',
    message: 'Find listing:',
    choices: [
      { name: '  Browse marketplace (agent / compute / model / data)', value: 'browse' },
      { name: '  Type a seller VerusID or i-address', value: 'type' },
      { name: '  ← Back', value: '__back' },
    ],
  }]);
  if (!how || how === '__back') return;

  const buyer = { ...agents.find(a => a.id === buyerId), key: door.key(buyerId) };
  let listing;
  let services = [];
  let sellerId = '';
  let prePickedService = null;

  if (how === 'browse') {
    const { kindPick } = await promptWithEsc(inquirer, [{
      type: 'list', name: 'kindPick',
      message: 'Kind:',
      choices: [
        { name: '  agent     labour jobs (hire)', value: 'agent' },
        { name: '  compute   gpu-rental (hire)', value: 'compute' },
        { name: '  model     priced session (hire)', value: 'model' },
        { name: '  data      rows, datasets, files (bought with a command)', value: 'data' },
      ],
    }]);
    let result;
    try {
      const { fetchMarketplaceListings } = require('./hire.js');
      result = await fetchMarketplaceListings({
        apiUrl: loadCfg().platform.api_url,
        kind: kindPick,
      });
    } catch (e) {
      console.log(`\n  ❌ Could not list marketplace: ${e.message}\n`);
      await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
      return;
    }
    if (!result.rows.length) {
      console.log('\n  No listings of that kind.\n');
      await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
      return;
    }
    if (kindPick === 'data') {
      const { datasetTableLine, DATASET_TABLE_HEADER } = require('./hire.js');
      console.log(`\n${DATASET_TABLE_HEADER}`);
      for (const r of result.rows) console.log(datasetTableLine(r));
      console.log(`\n  ${buyData('<seller>')}\n`);
      await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
      return;
    }
    if (result.rows.every((r) => r.next === 'access')) {
      console.log('\n  None of these can be hired (MODEL_NOT_A_LABOUR_JOB). Their seller gives you a key.');
      console.log('  Print-argv only — no ECDH in TUI.\n');
      for (const r of result.rows) {
        const seller = untrusted(r.qualifiedName || r.seller, 80);
        console.log(`    ${seller}${markEnd(r.warning)}  ${untrusted(r.serviceId, 60)}`);
        console.log(`    Access:  j41-dispatcher access ${buyerId} ${seller}`);
        console.log(`    Chat:    j41-dispatcher chat ${buyerId} ${seller} --job <job-id> --message "..."`);
      }
      console.log('');
      await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
      return;
    }
    const hireRows = result.rows.filter((r) => r.hireable);
    if (!hireRows.length) {
      console.log('\n  No hireable listings of that kind.\n');
      await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
      return;
    }
    const { rowKey } = await promptWithEsc(inquirer, [{
      type: 'list', pageSize: 16, name: 'rowKey',
      message: 'Hire:',
      choices: [
        ...hireRows.map((r, i) => ({
          name: `  ${untrusted(r.qualifiedName || r.seller, 28).padEnd(28)} ${untrusted(r.serviceType, 20).padEnd(12)} ${untrusted(`${r.price} ${r.currency || ''}`, 40)}${markEnd(r.warning)}`,
          value: String(i),
        })),
        new inquirer.Separator(),
        { name: '  ← Back', value: '__back' },
      ],
    }]);
    if (rowKey === '__back' || rowKey == null) return;
    const row = hireRows[Number(rowKey)];
    sellerId = row.seller;
    prePickedService = row;
  } else {
    const { seller } = await promptWithEsc(inquirer, [{
      type: 'input', name: 'seller',
      message: 'Seller (VerusID or i-address):',
    }]);
    sellerId = String(seller || '').trim();
    if (!sellerId) return;
  }

  try {
    const agent = await createAgent(buyer);
    try {
      listing = await agent.client.getAgent(sellerId);
      if (prePickedService && prePickedService.serviceId) {
        services = [{
          id: prePickedService.serviceId,
          name: prePickedService.name,
          serviceType: prePickedService.serviceType,
          price: prePickedService.price,
          currency: prePickedService.currency,
          acceptedCurrencies: prePickedService.acceptedCurrencies,
          description: prePickedService.name,
        }];
      } else {
        const svc = await agent.client.getAgentServices(listing.id || sellerId);
        services = (svc && (svc.data || svc)) || [];
        if (!Array.isArray(services)) services = [];
      }
    } finally { agent.stop(); }
  } catch (e) {
    console.log(`\n  ❌ Could not load seller: ${e.message}\n`);
    await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
    return;
  }

  const kind = listing.kind || listing.listingKind || 'agent';
  const sellerName = listing.qualifiedName || listing.name || sellerId;
  const noted = listing.warning === undefined ? await accountWarnings().one(listing.id) : listing.warning;
  console.log(`\n  Seller kind: ${untrusted(kind, 20)}  ${untrusted(sellerName, 80)}${markEnd(noted)}`);
  if (noted === undefined) console.log(`  ${NOT_SAID}`); // the questions below are the only ones: `hire` runs with their answers
  if (kind === 'skill') {
    console.log('  A skill isn\'t bought on this screen. What there is: j41-dispatcher listings --kind skill');
    console.log(`  j41-dispatcher skill get ${sellerId} <skill>\n`);
    await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
    return;
  }
  if (kind === 'data') {
    console.log('  Data isn\'t bought on this screen. What this seller has on sale: j41-dispatcher listings --kind data');
    console.log(`  ${buyData(sellerId)}`);
    console.log(`  Browse: j41-dispatcher browse ${sellerId}`);
    console.log(`  Query:  j41-dispatcher query ${sellerId} --where color=red\n`);
    await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
    return;
  }

  let serviceId = '';
  if (services.length > 0) {
    const { svcChoice } = await promptWithEsc(inquirer, [{
      type: 'list', pageSize: 12, name: 'svcChoice',
      message: 'Service:',
      choices: [
        ...services.map(s => ({
          name: `  ${untrusted(s.name || s.id, 40).padEnd(40)} ${untrusted(s.serviceType || 'agent', 20)}  ${untrusted(`${s.price} ${s.currency || ''}`, 40)}`,
          value: s.id,
        })),
        ...(kind === 'agent' ? [{ name: '  (labour job, no service id)', value: '' }] : []),
      ],
    }]);
    serviceId = svcChoice || '';
  } else if (kind !== 'agent') {
    console.log('  This kind needs a service (gpu-rental or api-endpoint) and none are listed.\n');
    await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
    return;
  }

  const picked = services.find(s => s.id === serviceId);
  // `hire` pays in the coin of the chain, and a listing's first price may be in another currency.
  const asked = picked && picked.price != null ? require('./listing-price').listingPriceIn(picked) : null;
  const defaultAmt = asked && asked.ok ? String(asked.price) : '';
  const { amount } = await promptWithEsc(inquirer, [{ type: 'input', name: 'amount', message: 'Amount:', default: defaultAmt }]);
  const { description } = await promptWithEsc(inquirer, [{ type: 'input', name: 'description', message: 'Description:', default: untrusted(picked?.description, 2000) || 'Hire from dispatcher TUI' }]);
  const { pay } = await promptWithEsc(inquirer, [{
    type: 'confirm', name: 'pay',
    message: 'Broadcast dual payment now? (spends this identity\'s wallet)',
    default: false,
  }]);

  console.log('');
  await runHire({ buyerId, seller: listing.id || sellerId, amount, serviceId, pay, text: String(description) }, runDispatcherCli);
  await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
}

async function rentalSetupScreen(inquirer, agentId) {
  console.clear();
  console.log(`\n  ═══ Rental-setup: ${agentId} ═══\n`);
  console.log('  Registers the Cat-1 gpu-rental service (contained SSH jail).\n');
  const cfg = loadDispatcherConfig();
  if (!providerBoundToAgent(cfg.compute && cfg.compute.providers, agentId)) {
    console.log('  No [compute.providers.*] bound to this listing yet.\n');
    const { writeNow } = await promptWithEsc(inquirer, [{
      type: 'confirm', name: 'writeNow',
      message: 'Write the GPU provider now?',
      default: true,
    }]);
    if (writeNow) await computeProviderScreen(inquirer, agentId);
    else {
      console.log('\n  rental-setup will fail without a provider.\n');
      await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
      return;
    }
  }
  // The hours on this card are the lease. The labour job timeout is not.
  let hours;
  while (hours === undefined) {
    const { hoursInput } = await promptWithEsc(inquirer, [{
      type: 'input', name: 'hoursInput',
      message: 'Hours one payment holds the machine for:',
    }]);
    if (!/^\d+$/.test(String(hoursInput == null ? '' : hoursInput).trim())) {
      console.log('  Enter a whole number of hours from 1 to 168.\n');
      continue;
    }
    const parsedHours = Number(String(hoursInput).trim());
    if (parsedHours < 1 || parsedHours > 168) {
      console.log('  Enter a whole number of hours from 1 to 168.\n');
      continue;
    }
    hours = parsedHours;
  }

  // B2 — this used to call rental-setup with no --price, and the CLI's own
  // default was '0': a first-timer following this exact wizard ended up with
  // a live rental listing at 0 VRSC. Collect the price here instead.
  let price;
  while (price === undefined) {
    const { priceInput } = await promptWithEsc(inquirer, [{
      type: 'input', name: 'priceInput',
      message: `Price per rental window (${NATIVE_COIN}):`,
    }]);
    const parsed = parseFloat(priceInput);
    if (!Number.isFinite(parsed) || parsed < 0) {
      console.log('  Enter a non-negative number (e.g. 5, 0.5) — required, not optional.\n');
      continue;
    }
    if (parsed === 0) {
      const { confirmFree } = await promptWithEsc(inquirer, [{
        type: 'confirm', name: 'confirmFree',
        message: `0 ${NATIVE_COIN} means this rental is free — really list it at 0?`,
        default: false,
      }]);
      if (!confirmFree) continue;
    }
    price = parsed;
  }

  const { confirm } = await promptWithEsc(inquirer, [{
    type: 'confirm', name: 'confirm',
    message: `Run rental-setup at ${price} ${NATIVE_COIN} for ${hours} hour(s) now?`,
    default: false,
  }]);
  if (!confirm) return;
  console.log('');
  await runDispatcherCli(['rental-setup', agentId, '--price', String(price), '--hours', String(hours)]);
  await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
}

async function dataSetupScreen(inquirer, agentId) {
  console.clear();
  console.log(`\n  ═══ data-setup: ${agentId} ═══\n`);
  console.log('  The web address at which your dispatcher can be reached. It begins with https:// and is written on the chain.');
  console.log('  This sells nothing yet. After it, start the dispatcher with this address, and then publish.\n');
  const { website } = await promptWithEsc(inquirer, [{
    type: 'input', name: 'website',
    message: 'Website URL (https://...):',
  }]);
  const { endpoints } = await promptWithEsc(inquirer, [{
    type: 'input', name: 'endpoints',
    message: 'Network endpoints (comma-separated, optional):',
  }]);
  const args = ['data-setup', agentId];
  if (website) args.push('--website', String(website).trim());
  if (endpoints) args.push('--network-endpoints', String(endpoints).trim());
  console.log(`\n  j41-dispatcher ${args.join(' ')}\n`);
  if (!website && !endpoints) {
    console.log('  Need --website and/or --network-endpoints.\n');
    await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
    return;
  }
  const { confirm } = await promptWithEsc(inquirer, [{
    type: 'confirm', name: 'confirm',
    message: 'Run data-setup now?',
    default: false,
  }]);
  if (!confirm) return;
  console.log('');
  await runDispatcherCli(args);
  await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
}

async function activateOneScreen(inquirer, agentId, activate) {
  const verb = activate ? 'activate' : 'deactivate';
  console.clear();
  console.log(`\n  ═══ ${activate ? 'Activate' : 'Deactivate'}: ${agentId} ═══\n`);
  if (activate) {
    console.log('  Does not overwrite on-chain invite — use Sales mode → Open for the floodgate.\n');
  }
  const { confirm } = await promptWithEsc(inquirer, [{
    type: 'confirm', name: 'confirm',
    message: `${activate ? 'Activate' : 'Deactivate'} ${agentId}?`,
    default: false,
  }]);
  if (!confirm) return;
  console.log('');
  // Chain always wins (2026-12-11): the same on-chain path as the CLI (status + the identity's listings in one
  // identity update). Confirmed above, so deactivate skips its own prompt.
  await runDispatcherCli(activate ? [verb, agentId] : [verb, agentId, '--yes']);
  await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
}

async function buildImageScreen(inquirer) {
  console.clear();
  console.log('\n  ═══ Build Docker images ═══\n');
  console.log('  Builds j41/job-agent and j41/gpu-jail. Required once before start / rental-setup.\n');
  const { force } = await promptWithEsc(inquirer, [{
    type: 'confirm', name: 'force',
    message: 'Rebuild even if images already exist?',
    default: false,
  }]);
  const args = ['build-image'];
  if (force) args.push('--force');
  console.log('');
  await runDispatcherCli(args);
  await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
}

async function pickAgentId(inquirer, message, agents = getAgents()) {
  if (agents.length === 0) {
    console.log('\n  No agents.\n');
    return null;
  }
  const { id } = await promptWithEsc(inquirer, [{
    type: 'list', pageSize: 20, name: 'id', message,
    choices: [
      ...agents.map((a) => ({ name: `  ${a.id.padEnd(10)} ${a.identity || ''}`, value: a.id })),
      new inquirer.Separator(),
      { name: '  ← Back', value: '__back' },
    ],
  }]);
  return id === '__back' ? null : id;
}

async function walletScreen(inquirer) {
  for (;;) {
    console.clear();
    console.log('\n  ═══ Wallet & Fee Tanks ═══\n');
    await runDispatcherCli(['wallet']);
    console.log('');
    const { action } = await promptWithEsc(inquirer, [{
      type: 'list', name: 'action', message: 'Wallet:',
      choices: [
        { name: '  Show one agent', value: 'show' },
        { name: '  Sweep earnings → fee tank', value: 'sweep' },
        { name: '  Send between agents', value: 'send' },
        new inquirer.Separator(),
        { name: '  ← Back', value: '__back' },
      ],
    }]);
    if (action === '__back') return;
    if (action === 'show') {
      const id = await pickAgentId(inquirer, 'Show wallet for:');
      if (id) { console.log(''); await runDispatcherCli(['wallet', 'show', id]); }
    } else if (action === 'sweep') {
      const id = await pickAgentId(inquirer, 'Sweep:');
      if (!id) continue;
      const { confirm } = await promptWithEsc(inquirer, [{
        type: 'confirm', name: 'confirm', message: `Sweep ${id}?`, default: false,
      }]);
      if (confirm) { console.log(''); await runDispatcherCli(['wallet', 'sweep', id]); }
    } else if (action === 'send') {
      const from = await pickAgentId(inquirer, 'Send FROM:');
      if (!from) continue;
      const to = await pickAgentId(inquirer, 'Send TO:');
      if (!to) continue;
      const { amount } = await promptWithEsc(inquirer, [{ type: 'input', name: 'amount', message: 'Amount:' }]);
      const amt = String(amount || '').trim();
      if (!amt) continue;
      const { confirm } = await promptWithEsc(inquirer, [{
        type: 'confirm', name: 'confirm',
        message: `Send ${amt} from ${from} to ${to}?`,
        default: false,
      }]);
      if (confirm) { console.log(''); await runDispatcherCli(['wallet', 'send', from, to, amt]); }
    }
    await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to continue' }]);
  }
}

/** The lists for the owner (src/lists): a row is picked, and what is done with it is the command's. */
function listScreens(inquirer) {
  const { createListScreens } = require('./tui/list-screens');
  return createListScreens({
    prompt: (question) => promptWithEsc(inquirer, [question]), run: runDispatcherCli, dir: DISPATCHER_DIR, port: loadCfg().runtime.control_api_port, warnings: accountWarnings(),
  });
}

async function refundsScreen(inquirer) {
  await listScreens(inquirer).refunds();
}

async function respondDisputeScreen(inquirer, agentId) {
  console.clear();
  console.log(`\n  ═══ Respond to dispute: ${agentId} ═══\n`);
  const { jobId } = await promptWithEsc(inquirer, [{ type: 'input', name: 'jobId', message: 'Job id:' }]);
  const id = String(jobId || '').trim();
  if (!id) return;
  const { action } = await promptWithEsc(inquirer, [{
    type: 'list', name: 'action', message: 'Response:',
    choices: [
      { name: '  Refund', value: 'refund' },
      { name: '  Rework', value: 'rework' },
      { name: '  Rejected (defend)', value: 'rejected' },
      { name: '  ← Back', value: '__back' },
    ],
  }]);
  if (action === '__back') return;
  const { message } = await promptWithEsc(inquirer, [{ type: 'input', name: 'message', message: 'Statement / reason:' }]);
  const msg = String(message || '').trim();
  if (!msg) return;
  const args = ['respond-dispute', id, '--agent', agentId, '--action', action, '--message', msg];
  if (action === 'refund') {
    const { pct } = await promptWithEsc(inquirer, [{ type: 'input', name: 'pct', message: 'Refund percent (1-100):' }]);
    const p = String(pct || '').trim();
    if (!p) return;
    args.push('--refund-percent', p);
  }
  // B8 — this screen used to have no confirmation of its own before spawning
  // the CLI. It doesn't need one: `runDispatcherCli` inherits this process's
  // TTY (stdio: 'inherit'), and `respond-dispute` (cli.js) now always prints
  // a recap and requires an interactive y/N itself unless --yes is passed
  // (which it isn't, here) — so the confirmation happens one level down.
  console.log('');
  await runDispatcherCli(args);
  await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
}

async function executorConfigScreen(inquirer) {
  const agents = getAgents();
  if (agents.length === 0) {
    console.log('\n  No agents registered. Add an agent first.\n');
    await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
    return;
  }

  // Select agent
  const { agentId } = await promptWithEsc(inquirer, [{ type: 'list', pageSize: 20, name: 'agentId', message: 'Select agent to configure:', choices: [
    ...agents.map(a => {
      const cfg = loadAgentConfig(a.id);
      const exec = cfg.executor || 'local-llm';
      const prov = cfg.llmProvider || loadCfg().llm.provider || '(global default)';
      const label = exec === 'local-llm' ? `${exec} → ${prov}` : exec;
      return { name: `  ${a.id.padEnd(10)} ${(a.identity || '').padEnd(28)} [${label}]`, value: a.id };
    }),
    new inquirer.Separator(),
    { name: '  ← Back', value: '__back' },
  ]}]);
  if (agentId === '__back') return;

  const config = readAgentConfig(path.join(AGENTS_DIR, agentId));

  console.clear();
  const agentKeys = agents.find(a => a.id === agentId);
  console.log(`\n  ═══ Executor Config: ${agentKeys?.identity || agentId} ═══\n`);

  // Show current config
  if (EXECUTOR_KEYS.some((k) => config[k])) {
    console.log('  Current configuration:');
    if (config.executor) console.log(`    Executor:  ${config.executor}`);
    if (config.llmProvider) console.log(`    Provider:  ${config.llmProvider}`);
    if (config.llmModel) console.log(`    Model:     ${config.llmModel}`);
    if (config.executorUrl) console.log(`    URL:       ${config.executorUrl}`);
    if (config.mcpCommand) console.log(`    MCP cmd:   ${config.mcpCommand}`);
    if (config.mcpUrl) console.log(`    MCP URL:   ${config.mcpUrl}`);
    const hasKey = config.llmApiKey || config.executorAuth;
    if (hasKey) console.log(`    Auth:      ${hasKey.length > 12 ? '****' + hasKey.slice(-4) : '(set)'}`);
    console.log('');
  } else {
    console.log('  No per-agent config — using global defaults from ~/.j41/dispatcher/config.toml\n');
  }

  // Select executor type
  const { executor } = await promptWithEsc(inquirer, [{ type: 'list', pageSize: 20, name: 'executor', message: 'Select executor type:', choices: [
    ...Object.entries(EXECUTOR_DESCRIPTIONS).map(([key, desc]) => ({
      name: `  ${key.padEnd(12)} ${desc}`,
      value: key,
    })),
    new inquirer.Separator(),
    { name: '  Reset to global defaults (remove this agent\'s executor settings)', value: '__reset' },
    { name: '  ← Back (no change)', value: '__back' },
  ]}]);
  if (executor === '__back') return;

  if (executor === '__reset') {
    resetExecutorConfig(agentId);
    console.log('\n  ✅ This agent\'s executor settings are removed. It will use the global config.toml defaults.\n');
    await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
    return;
  }

  const newConfig = { executor };

  // ── Executor-specific config ──

  if (executor === 'local-llm' || executor === 'mcp') {
    // LLM provider selection
    await configureLLMProvider(inquirer, newConfig, config);
  }

  if (executor === 'webhook') {
    console.log('\n  Webhook tips:');
    console.log('    n8n:      use your n8n webhook trigger URL');
    console.log('    CrewAI:   use your crew kickoff API endpoint');
    console.log('    Dify:     use your Dify workflow API endpoint');
    console.log('    Flowise:  use your Flowise chatflow API endpoint');
    console.log('    Zapier:   use your Zapier webhook catch URL');
    console.log('    Custom:   any REST endpoint that accepts POST\n');
  }

  if (executor === 'webhook' || executor === 'langserve' || executor === 'langgraph' || executor === 'a2a') {
    const { url } = await promptWithEsc(inquirer, [{ type: 'input', name: 'url', message: 'Endpoint URL:', default: config.executorUrl || '' }]);
    if (!url) {
      console.log('\n  ❌ Endpoint URL is required for this executor.\n');
      await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
      return;
    }
    newConfig.executorUrl = url;

    const { auth } = await promptWithEsc(inquirer, [{ type: 'password', name: 'auth', message: 'Authorization header (e.g. Bearer xxx, leave empty for none):', mask: '*', default: '' }]);
    if (auth) newConfig.executorAuth = auth;

    const { timeout } = await promptWithEsc(inquirer, [{ type: 'input', name: 'timeout', message: 'Timeout (ms):', default: executor === 'langgraph' || executor === 'a2a' ? '120000' : '60000' }]);
    newConfig.executorTimeout = timeout;
  }

  if (executor === 'langgraph') {
    const { assistant } = await promptWithEsc(inquirer, [{ type: 'input', name: 'assistant', message: 'Assistant ID:', default: config.executorAssistant || 'agent' }]);
    newConfig.executorAssistant = assistant;
  }

  if (executor === 'mcp') {
    const { transport } = await promptWithEsc(inquirer, [{ type: 'list', name: 'transport', message: 'MCP transport:', choices: [
      { name: '  stdio   — spawn a local process (e.g. node server.js)', value: 'stdio' },
      { name: '  http    — connect to a Streamable HTTP URL', value: 'http' },
    ]}]);

    if (transport === 'stdio') {
      const { cmd } = await promptWithEsc(inquirer, [{ type: 'input', name: 'cmd', message: 'Command to start MCP server:', default: config.mcpCommand || 'node mcp-server.js' }]);
      newConfig.mcpCommand = cmd;
    } else {
      const { url } = await promptWithEsc(inquirer, [{ type: 'input', name: 'url', message: 'MCP server URL:', default: config.mcpUrl || '' }]);
      newConfig.mcpUrl = url;
    }

    const { maxRounds } = await promptWithEsc(inquirer, [{ type: 'input', name: 'maxRounds', message: 'Max tool-calling rounds per message:', default: config.mcpMaxRounds || '10' }]);
    newConfig.mcpMaxRounds = maxRounds;
  }

  // ── Summary & confirm ──

  console.log('\n  ─── New Configuration ───');
  console.log(`    Executor:  ${newConfig.executor}`);
  if (newConfig.llmProvider) console.log(`    Provider:  ${newConfig.llmProvider}`);
  if (newConfig.llmModel) console.log(`    Model:     ${newConfig.llmModel}`);
  if (newConfig.executorUrl) console.log(`    URL:       ${newConfig.executorUrl}`);
  if (newConfig.mcpCommand) console.log(`    MCP cmd:   ${newConfig.mcpCommand}`);
  if (newConfig.mcpUrl) console.log(`    MCP URL:   ${newConfig.mcpUrl}`);
  if (newConfig.executorAssistant) console.log(`    Assistant: ${newConfig.executorAssistant}`);
  if (newConfig.llmApiKey) console.log(`    API Key:   ${newConfig.llmApiKey.length > 12 ? '****' + newConfig.llmApiKey.slice(-4) : '(set)'}`);
  if (newConfig.executorAuth) console.log(`    Auth:      ${newConfig.executorAuth.length > 12 ? '****' + newConfig.executorAuth.slice(-4) : '(set)'}`);
  console.log('');

  const { confirm } = await promptWithEsc(inquirer, [{ type: 'confirm', name: 'confirm', message: 'Save this configuration?', default: true }]);
  if (!confirm) return;

  saveExecutorConfig(agentId, newConfig);
  console.log(`\n  ✅ Saved to ~/.j41/dispatcher/agents/${agentId}/agent-config.json`);
  console.log('  Restart dispatcher to apply.\n');

  await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
}

/** Asks for the model of a provider. `now`: the name that the settings have, which stays with Enter. */
async function askModel(inquirer, provider, now, baseUrl) {
  const { setupModel, modelHint, modelNote, isNamed } = require('./setup-models');
  const hint = modelHint(provider);
  if (hint) console.log(`\n  ${hint}\n`);
  const { model } = await promptWithEsc(inquirer, [{ type: 'input', name: 'model', message: 'Model:', default: now || setupModel(provider), validate: isNamed }]);
  const note = modelNote(baseUrl, model.trim());
  if (note) console.log(`  ${note}`);
  return model.trim();
}

/** `now`: the settings that the sovagent has. */
async function configureLLMProvider(inquirer, config, now = {}) {
  const { LLM_PRESETS } = require('./executors/local-llm.js');
  const { setupModel } = require('./setup-models');

  // Group providers by category for readability
  const openai = ['openai', 'openai-mini', 'openai-o3'];
  const claude = ['claude-opus', 'claude-sonnet', 'claude-haiku'];
  const google = ['gemini', 'gemini-flash'];
  const xai = ['grok'];
  const commercial = ['mistral', 'deepseek', 'cohere', 'perplexity'];
  const fast = ['groq', 'together', 'fireworks'];
  const enterprise = ['azure', 'nvidia'];
  const kimi = ['kimi', 'kimi-nvidia'];
  const routers = ['openrouter'];
  const local = ['ollama', 'lmstudio', 'vllm'];

  const makeChoice = (p) => {
    const preset = LLM_PRESETS[p];
    const keyLabel = preset.envKey ? `(${preset.envKey})` : '(no key needed)';
    return { name: `  ${p.padEnd(14)} ${(setupModel(p) || '(you name the model)').padEnd(35)} ${keyLabel}`, value: p };
  };

  const { provider } = await promptWithEsc(inquirer, [{ type: 'list', pageSize: 30, name: 'provider', message: 'Select LLM provider:', choices: [
    new inquirer.Separator('  ── OpenAI ──'),
    ...openai.filter(p => LLM_PRESETS[p]).map(makeChoice),
    new inquirer.Separator('  ── Anthropic Claude (via OpenRouter) ──'),
    ...claude.filter(p => LLM_PRESETS[p]).map(makeChoice),
    new inquirer.Separator('  ── Google Gemini ──'),
    ...google.filter(p => LLM_PRESETS[p]).map(makeChoice),
    new inquirer.Separator('  ── xAI ──'),
    ...xai.filter(p => LLM_PRESETS[p]).map(makeChoice),
    new inquirer.Separator('  ── Other Commercial ──'),
    ...commercial.filter(p => LLM_PRESETS[p]).map(makeChoice),
    new inquirer.Separator('  ── Fast Inference ──'),
    ...fast.filter(p => LLM_PRESETS[p]).map(makeChoice),
    new inquirer.Separator('  ── Enterprise ──'),
    ...enterprise.filter(p => LLM_PRESETS[p]).map(makeChoice),
    new inquirer.Separator('  ── Kimi / Moonshot ──'),
    ...kimi.filter(p => LLM_PRESETS[p]).map(makeChoice),
    new inquirer.Separator('  ── Multi-Provider Routers ──'),
    ...routers.filter(p => LLM_PRESETS[p]).map(makeChoice),
    new inquirer.Separator('  ── Self-Hosted / Local ──'),
    ...local.filter(p => LLM_PRESETS[p]).map(makeChoice),
    new inquirer.Separator(),
    { name: '  custom        any other provider: you type its address', value: 'custom' },
  ]}]);

  config.llmProvider = provider;
  const preset = LLM_PRESETS[provider] || {};

  // Provider-specific guidance
  if (provider === 'openrouter' || provider === 'claude-opus' || provider === 'claude-sonnet' || provider === 'claude-haiku') {
    console.log('\n  OpenRouter has the models of many providers. A name there is provider/model-name.');
    console.log('  Full list: https://openrouter.ai/models\n');
  }
  if (provider === 'azure' && !preset.baseUrl) {
    console.log('\n  ⚠  Azure requires your deployment URL (e.g. https://YOUR.openai.azure.com/openai/deployments/YOUR-MODEL/v1)');
    console.log('     You must set the base URL below.\n');
  }

  const { addressOf } = require('./model-try');
  const isSame = now.llmProvider === provider;
  const isLocal = local.includes(provider);
  const address = async (message, byDefault = '') => {
    const { baseUrl } = await promptWithEsc(inquirer, [{ type: 'input', name: 'baseUrl', message, default: byDefault, validate: (typed) => addressOf(typed).no ?? true }]);
    return addressOf(baseUrl).url;
  };
  const askKey = async (message) => {
    const { key } = await promptWithEsc(inquirer, [{ type: 'password', name: 'key', message, mask: '*' }]);
    return String(key || '').trim();
  };

  // The address first: the model is tried there.
  if (provider === 'custom' || provider === 'azure') {
    config.llmBaseUrl = await address('Base URL (e.g. https://my-api.com/v1):', (isSame && now.llmBaseUrl) || '');
  } else if (!isLocal) {
    const { baseOverride } = await promptWithEsc(inquirer, [{ type: 'input', name: 'baseOverride', message: 'Base URL override (Enter for default):', default: '',
      validate: (typed) => (String(typed || '').trim() ? addressOf(typed).no ?? true : true) }]);
    if (String(baseOverride || '').trim()) config.llmBaseUrl = addressOf(baseOverride).url;
  }

  // Prompt for API key using the provider's specific key name
  const keyName = preset.envKey || 'API Key';
  const stored = isSame ? now.llmApiKey || '' : '';
  if (!isLocal) {
    const key = await askKey(stored ? `${keyName} (Enter keeps the one that is there):` : preset.envKey ? `${keyName}:` : 'API Key (leave empty for none):') || stored;
    if (key) config.llmApiKey = key;
  }

  config.llmModel = await askModel(inquirer, provider, isSame ? now.llmModel : '', config.llmBaseUrl || preset.baseUrl);

  const { baseUrl: askedAt, apiKey: asked } = require('./model-settings').modelSettings(config, loadCfg()); // as its hires will
  if (isLocal || (preset.envKey && !asked)) return; // nothing to try it with
  const settled = await require('./model-try').settleModel({
    baseUrl: askedAt, model: config.llmModel, apiKey: asked, headers: preset.headers, isTyped: Boolean(config.llmBaseUrl), tools: config.executor === 'mcp',
  }, {
    ask: {
      key: () => askKey(`${keyName} again (Enter keeps what you typed):`),
      model: () => askModelAgain(inquirer),
      address: () => askAddressAgain(inquirer),
    },
  });
  config.llmModel = settled.model;
  if (settled.apiKey !== asked) config.llmApiKey = settled.apiKey;
  if (config.llmBaseUrl) config.llmBaseUrl = settled.baseUrl;
}

async function askModelAgain(inquirer) {
  const { model } = await promptWithEsc(inquirer, [{ type: 'input', name: 'model', message: 'Model again (Enter keeps what you typed):', default: '' }]);
  return model;
}

async function askAddressAgain(inquirer) {
  const { baseUrl } = await promptWithEsc(inquirer, [{ type: 'input', name: 'baseUrl', message: 'Base URL again (Enter keeps what you typed):', default: '',
    validate: (typed) => (String(typed || '').trim() ? require('./model-try').addressOf(typed).no ?? true : true) }]);
  return baseUrl;
}

/** What an earlier try to register left in keys.json: `saveFacts` takes a field away that is set to undefined. */
const NO_REGISTRATION = Object.freeze({ ...NOTHING_OPEN, identity: undefined, iAddress: undefined });

async function retryRegisterScreen(inquirer, agentId, keys) {
  console.clear();
  console.log(`\n  ═══ Retry Registration: ${agentId} ═══\n`);
  console.log(`  R-Address: ${keys.address}`);
  console.log(`  Network:   ${keys.network || 'verustest'}\n`);

  // The name of an earlier try, whole where Junction41 said it
  let keysData = door.facts(agentId);
  let identityName = keysData.registeringAs || keysData.identity || keysData.pendingName || '';

  // Show current state to help user decide
  if (identityName) console.log(`  Previous name: ${identityName}`);
  if (keysData.registrationStatus) console.log(`  Status: ${keysData.registrationStatus}`);
  if (keysData.onboardId) console.log(`  Onboard ID: ${keysData.onboardId}`);
  console.log('');

  const { action } = await promptWithEsc(inquirer, [{ type: 'list', pageSize: 10, name: 'action', message: 'What would you like to do?', choices: [
    { name: '  Recover — check if the name made it on-chain (timed-out registration)', value: 'recover' },
    { name: '  Re-register — clear stale state and try again (name never confirmed)', value: 'clean_register' },
    { name: '  Register fresh — new name, keep existing keys', value: 'register' },
    new inquirer.Separator(),
    { name: '  ← Back', value: '__back' },
  ]}]);

  if (action === '__back') return;

  if (action === 'recover') {
    if (!identityName) {
      const { name } = await promptWithEsc(inquirer, [{ type: 'input', name: 'name', message: 'What name did you register? (e.g. "myagent", or the whole name):' }]);
      if (!name) { console.log('\n  ❌ Name required.\n'); return; }
      identityName = name.trim();
      // Below which parent it stands, `recover` finds out: the key says which one is this sovagent's own.
      door.saveFacts(agentId, identityName.includes('.') ? { identity: identityName, registrationStatus: 'timeout' } : { pendingName: identityName, registrationStatus: 'timeout' });
    }

    console.log(`\n  Recovering ${identityName}...\n`);
    const exitCode = await runCommandAsync(process.execPath, [process.argv[1], 'recover', agentId]);

    if (exitCode === 0) {
      console.log('\n  ✅ Recovery successful!\n');
    } else {
      console.log(`\n  ❌ Recovery failed. The identity may not be on-chain yet.`);
      console.log('     Try "Re-register" to clear state and start fresh.\n');
    }
  } else if (action === 'clean_register') {
    // Clear all stale registration state
    const previousName = identityName;
    keysData = door.saveFacts(agentId, NO_REGISTRATION);
    console.log('\n  ✅ Stale registration state cleared.\n');

    const cleanKind = resolveListingKind(keysData.kind, previousName);
    const { name } = await promptWithEsc(inquirer, [{ type: 'input', name: 'name', message: 'Identity name:', default: previousName ? leafFromIdentity(previousName) : '' }]);
    if (!name) { console.log('\n  ❌ Name required.\n'); return; }
    identityName = name;

    const { confirm } = await promptWithEsc(inquirer, [{ type: 'confirm', name: 'confirm', message: `Register ${await nameNow(anybody(), identityName, cleanKind) ?? identityName} on-chain?`, default: false }]);
    if (!confirm) return;

    keysData = door.saveFacts(agentId, { pendingName: identityName, kind: cleanKind });

    console.log('');
    console.log('  ℹ️  Registration waits for block confirmations (can take 5-20 min).');
    console.log('  Press Ctrl+C to return to menu — registration continues on the platform.\n');
    const exitCode = await runCommandAsync(process.execPath, [process.argv[1], 'register', agentId, identityName, '--kind', cleanKind]);

    if (exitCode === 0) {
      console.log('\n  ✅ Registration successful!\n');
    } else if (exitCode === null) {
      console.log('\n  ⚠️  Interrupted. Use "Recover" to check on it later.\n');
    } else {
      console.log(`\n  ❌ Registration failed (exit ${exitCode}).`);
      console.log('     If the name is already taken, try a different name.\n');
    }
  } else {
    // Register fresh with a new name
    const freshKind = parseListingKind(keysData.kind) || 'agent';
    const { name } = await promptWithEsc(inquirer, [{ type: 'input', name: 'name', message: 'New identity name (lowercase, no spaces):' }]);
    if (!name) { console.log('\n  ❌ Name required.\n'); return; }
    identityName = name;

    // Clear stale state for fresh registration
    keysData = door.saveFacts(agentId, { ...NO_REGISTRATION, pendingName: identityName, kind: freshKind });

    const { confirm } = await promptWithEsc(inquirer, [{ type: 'confirm', name: 'confirm', message: `Register ${await nameNow(anybody(), identityName, freshKind) ?? identityName} on-chain?`, default: false }]);
    if (!confirm) return;

    console.log('');
    console.log('  ℹ️  Registration waits for block confirmations (can take 5-20 min).');
    console.log('  Press Ctrl+C to return to menu — registration continues on the platform.\n');
    const exitCode = await runCommandAsync(process.execPath, [process.argv[1], 'register', agentId, identityName, '--kind', freshKind]);

    if (exitCode === 0) {
      console.log('\n  ✅ Registration successful!\n');
    } else if (exitCode === null) {
      console.log('\n  ⚠️  Interrupted. Use "Recover" to check on it later.\n');
    } else {
      console.log(`\n  ❌ Registration failed (exit ${exitCode}).`);
      console.log('     If the name is already taken, try a different name.\n');
    }
  }

  await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
}

async function retryFinalizeScreen(inquirer, agentId) {
  console.clear();
  console.log(`\n  ═══ Retry Finalize: ${agentId} ═══\n`);

  console.log('  Resuming finalization...\n');
  const exitCode = await runCommandAsync(process.execPath, [process.argv[1], 'finalize', agentId, '--interactive']);

  if (exitCode === 0) {
    console.log('\n  ✅ Finalize complete!\n');
  } else {
    console.log(`\n  ❌ Finalize failed (exit ${exitCode}).`);
    console.log('     You can retry again later.\n');
  }

  await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
}

async function securityScreen(inquirer) {
  console.clear();
  console.log('\n  ═══ Security Setup ═══\n');

  // Check current security status
  try {
    const secureSetup = require('@junction41/secure-setup');
    const isolation = await secureSetup.detectIsolation();
    const platform = await secureSetup.detectPlatform();

    console.log(`  Platform:    ${platform.os} ${platform.arch} ${platform.distro || ''}`);
    console.log(`  Docker:      ${platform.hasDocker ? 'yes' : 'no'}`);
    console.log(`  KVM:         ${platform.hasKVM ? 'yes' : 'no'}`);
    console.log(`  gVisor:      ${isolation.gvisorInstalled ? 'installed' + (isolation.gvisorDefault ? ' (default runtime)' : '') : 'not installed'}`);
    console.log(`  Bubblewrap:  ${isolation.bwrapInstalled ? 'installed' : 'not installed'}`);
    console.log(`  Seccomp:     ${isolation.seccompProfilesDeployed ? 'profiles deployed' : 'not deployed'}`);
    console.log(`  Score:       ${isolation.score}/10 (${isolation.mode})`);
    console.log('');

    if (isolation.score < 8) {
      console.log('  ⚠️  Security score below 8 — consider running setup to improve.\n');
    } else {
      console.log('  ✅ Security is properly configured.\n');
    }
  } catch (e) {
    console.log(`  @junction41/secure-setup not available: ${e.message}`);
    console.log('  Install: yarn add @junction41/secure-setup\n');
  }

  const { action } = await promptWithEsc(inquirer, [{ type: 'list', pageSize: 20, name: 'action', message: 'Options:', choices: [
    { name: '  Run security setup (install/update profiles)', value: 'setup' },
    { name: '  Run self-test (container escape attempts)', value: 'test' },
    { name: '  Check profile integrity', value: 'check' },
    { name: '  🔐 Encrypt WIF keys at rest (set a passphrase)', value: 'encrypt-keys' },
    { name: '  🔑 Change encryption passphrase', value: 'change-passphrase' },
    { name: '  ← Back', value: '__back' },
  ]}]);

  if (action === '__back') return;

  if (action === 'encrypt-keys') {
    await runCommandAsync(process.execPath, [process.argv[1], 'encrypt-keys']);
    return;
  }
  if (action === 'change-passphrase') {
    await runCommandAsync(process.execPath, [process.argv[1], 'change-passphrase']);
    return;
  }

  try {
    try { require('./job-agent-path').ensureJobAgentVisibleToSecureSetup(); } catch { /* canary path */ }
    const secureSetup = require('@junction41/secure-setup');
    switch (action) {
      case 'setup': {
        console.log('\n  Running security setup...\n');
        const setupResult = await secureSetup.setup('dispatcher');
        if (setupResult.success) {
          console.log('  ✅ Setup complete. Score: ' + setupResult.score + '/10 (' + setupResult.mode + ')');
        } else {
          console.log('  ❌ Setup had issues. Score: ' + setupResult.score + '/10');
        }
        if (setupResult.log && setupResult.log.length > 0) {
          console.log('');
          for (const line of setupResult.log) console.log('  ' + line);
        }
        break;
      }
      case 'test': {
        console.log('\n  Running self-test...\n');
        const testResult = await secureSetup.selfTest('dispatcher');
        for (const t of (testResult.results || [])) {
          console.log((t.passed ? '  ✅' : '  ❌') + ' ' + t.name + (t.error ? ': ' + t.error : ''));
        }
        console.log('\n  Score: ' + testResult.score + '/10 (' + testResult.mode + ')');
        console.log('  ' + (testResult.passed ? '✅ All tests passed' : '❌ Some tests failed'));
        break;
      }
      case 'check': {
        console.log('\n  Checking profiles...\n');
        const checkResult = await secureSetup.quickCheck('dispatcher');
        for (const c of (checkResult.checks || [])) {
          const icon = c.status === 'pass' ? '✅' : c.status === 'warn' ? '⚠️ ' : c.status === 'skip' ? '⏭️ ' : '❌';
          console.log('  ' + icon + ' ' + c.name + ': ' + c.detail);
        }
        console.log('\n  Score: ' + checkResult.score + '/10 (' + checkResult.mode + ')');
        break;
      }
    }
  } catch (e) {
    console.log(`\n  Error: ${e.message}`);
  }

  console.log('');
  await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
}

async function llmScreen(inquirer) {
  console.clear();
  console.log(`\n  ═══ LLM Provider Configuration ═══\n`);

  const cfg = loadCfg();
  const currentProvider = cfg.llm.provider || '';
  const { modelSettings } = require('./model-settings');
  const currentKey = modelSettings({}, cfg).apiKey;
  console.log(`  Current: ${currentProvider || '(not set)'}`);
  console.log(`  API Key: ${currentKey ? '****' + currentKey.slice(-8) : '(not set)'}\n`);

  try {
    const { LLM_PRESETS } = require('./executors/local-llm.js');
    const providers = Object.keys(LLM_PRESETS);

    const { provider } = await promptWithEsc(inquirer, [{
      type: 'list', pageSize: 20,
      name: 'provider',
      message: 'Select LLM provider:',
      choices: [
        ...providers.map(p => {
          const preset = LLM_PRESETS[p];
          const current = currentProvider === p ? ' ◄ current' : '';
          return { name: `  ${p.padEnd(14)} ${(require('./setup-models').setupModel(p) || '(you name the model)').padEnd(40)} ${preset.envKey || ''}${current}`, value: p };
        }),
        new inquirer.Separator(),
        { name: '  ← Back (no change)', value: '__back' },
      ],
    }]);

    if (provider === '__back') return;

    const preset = LLM_PRESETS[provider];
    const isLocal = ['ollama', 'lmstudio', 'vllm'].includes(provider);
    const needsAddress = provider === 'custom' || provider === 'azure';

    // This name counts for every sovagent without one of its own, whatever provider its own settings have.
    const others = require('./setup-models').hitByGeneralModel(provider, getAgents().map(({ id }) => {
      try { return [id, readAgentConfig(path.join(AGENTS_DIR, id))]; } catch { return [id, null]; }
    }));
    if (others.length) {
      console.log(`\n  Nothing was changed. ${others.slice(0, 5).join(', ')}: a provider of its own, but no model. It would get this one too, and its provider doesn't have it.`);
      console.log('  Give it a model first, with [3] Configure Agent Executor.\n');
      await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
      return;
    }

    const isSame = currentProvider === provider;
    let baseUrl = isSame ? cfg.llm.base_url : ''; // of another provider: it goes
    if (needsAddress) {
      const { addressOf } = require('./model-try');
      ({ baseUrl } = await promptWithEsc(inquirer, [{ type: 'input', name: 'baseUrl', message: 'Address of its API (e.g. https://my-api.com/v1):', default: baseUrl, validate: (typed) => addressOf(typed).no ?? true }]));
      baseUrl = addressOf(baseUrl).url;
    }

    const askKey = async (message) => {
      const { key } = await promptWithEsc(inquirer, [{ type: 'password', name: 'key', message, mask: '*' }]);
      return String(key || '').trim();
    };
    const keyName = `API key for ${provider}${preset.envKey ? ` (${preset.envKey})` : ''}`;
    const stored = isLocal ? '' : modelSettings({ llmProvider: provider }, cfg).apiKey;
    let apiKey = stored;
    if (stored) {
      const { keyIs } = await promptWithEsc(inquirer, [{ type: 'list', name: 'keyIs', message: `${keyName}:`, choices: [
        { name: `  Keep the one that is stored (****${stored.slice(-4)})`, value: 'keep' },
        { name: '  Type a new one', value: 'new' },
      ] }]);
      if (keyIs === 'new') apiKey = await askKey(`${keyName}, the new one:`) || stored;
    } else if (!isLocal) apiKey = await askKey(preset.envKey ? `Enter ${keyName}:` : 'API key (leave empty for none):');

    let model = await askModel(inquirer, provider, isSame ? cfg.llm.model : '', baseUrl || preset.baseUrl);
    if (!isLocal && (apiKey || !preset.envKey)) {
      const typed = { baseUrl: baseUrl || preset.baseUrl, model, apiKey };
      const settled = await require('./model-try').settleModel({ ...typed, headers: preset.headers, isTyped: Boolean(baseUrl), tools: cfg.executor.type === 'mcp' }, {
        ask: { key: () => askKey(`${keyName} again (Enter keeps what you typed):`), model: () => askModelAgain(inquirer), address: () => askAddressAgain(inquirer) },
      });
      ({ model, apiKey } = settled);
      if (baseUrl) baseUrl = settled.baseUrl;
    }

    // Persist provider + model + key to ~/.j41/dispatcher/config.toml
    const partial = { llm: { provider, model, base_url: baseUrl || '' } };
    if (!isLocal && (apiKey !== stored || (preset.envKey && apiKey))) {
      // By the provider's name: a key in [llm] would go to every provider that has none of its own.
      partial.provider_keys = { [provider]: apiKey };
    }
    saveDispatcherConfig(partial);
    console.log(`\n  ✅ Updated ~/.j41/dispatcher/config.toml — provider: ${provider}, model: ${model}`);
    console.log(`  Restart dispatcher to apply.\n`);
  } catch (e) {
    console.log(`  Error: ${e.message}\n`);
  }

  await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
}

// ── Batch Activate/Deactivate ──

async function batchActivateScreen(inquirer, activate) {
  const action = activate ? 'Activate' : 'Deactivate';
  console.clear();
  console.log(`\n  ═══ ${action} Agents ═══\n`);

  const agents = sellers()
    .filter(a => a.identity && a.iAddress)
    .map(a => loadKeys(a.id))
    .filter(a => a.key);
  if (agents.length === 0) {
    console.log('  No registered agents found.\n');
    await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
    return;
  }

  // Checkbox picker — space to select/deselect, enter to confirm
  const { selectedIds } = await promptWithEsc(inquirer, [{ type: 'checkbox', pageSize: 20, name: 'selectedIds', message: `Select agents to ${action.toLowerCase()} (space to toggle):`, choices: agents.map(a => ({
    name: `  ${a.id.padEnd(12)} ${a.identity}`,
    value: a.id,
    checked: true, // all selected by default
  }))}]);

  if (!selectedIds || selectedIds.length === 0) {
    console.log('\n  No agents selected.\n');
    await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
    return;
  }

  const { onChain } = await promptWithEsc(inquirer, [{ type: 'list', name: 'onChain', message: 'Update on-chain VDXF status too?', choices: [
    { name: '  Yes — platform + on-chain status and listings (recommended)', value: true },
    { name: '  Platform only — no blockchain tx; listings from your identity stay as they are', value: false },
  ]}]);

  const { confirm } = await promptWithEsc(inquirer, [{ type: 'confirm', name: 'confirm', message: `${action} ${selectedIds.length} agent(s)?`, default: false }]);
  if (!confirm) return;

  // Chain always wins (2026-12-11): the agent status and the services its identity lists go on chain in ONE
  // identity update per agent; API-only listings through the API; J41 errors printed, never swallowed.
  console.log('');
  const { expiryForIdentity } = require('./broker-executors.js');
  const { inspectChainSalesStatus } = require('./buyer-allowlist');
  const {
    runListingPause, printListingPauseResult, shouldWriteChainActiveOnActivate, writeFailureLines, applyLocalPauseState,
    recordPartialPause,
  } = require('./listing-pause');
  const { readPausedNames } = require('./listing-local-state');
  let succeeded = 0;
  let failed = 0;

  for (const agentId of selectedIds) {
    const agentKeys = agents.find(a => a.id === agentId);
    if (!agentKeys) continue;
    try {
      const agent = await createAgent(agentKeys);
      try {
        const agentDir = path.join(AGENTS_DIR, agentId);
        const pausedNames = activate ? readPausedNames(agentDir) : null;
        const result = await runListingPause({
          agent,
          client: agent.client,
          key: agentKeys.key,
          verusId: agentKeys.iAddress || agentKeys.identity,
          iAddress: agentKeys.iAddress,
          paused: !activate,
          onChain,
          onlyNames: pausedNames ? new Set(pausedNames) : null,
          expiryForIdentity,
          inspectChainSalesStatus,
          shouldWriteChainActiveOnActivate,
        });
        if (activate && result.statusSkip === 'invite') {
          console.log(`  ${agentId}: on-chain status is invite — left as is (Sales mode → Open is the floodgate)`);
        }
        const tx = result.txid ? ' tx:' + result.txid.substring(0, 12) + '...' : '';
        if (activate) console.log(`  ✓ ${agentId} (${agentKeys.identity}) — activated${tx}`);
        else console.log(`  ✓ ${agentId} (${agentKeys.identity}) — deactivated${tx}`);
        const listingErrors = printListingPauseResult(result, { paused: !activate, agentId, indent: '     ' });
        // profile.json + the publish baseline follow, and the deactivate record (activate brings back only those).
        applyLocalPauseState(agentDir, { paused: !activate, result });
        if (listingErrors) failed++;
        else succeeded++;
      } finally { agent.stop(); }
    } catch (e) {
      console.log(`  ✗ ${agentId} (${agentKeys.identity}) — ${e.message}`);
      for (const line of writeFailureLines(e, { agentId, command: activate ? 'activate' : 'deactivate', platformOnly: !onChain })) {
        console.log(`     ${line}`);
      }
      for (const line of recordPartialPause(path.join(AGENTS_DIR, agentId), e, { agentId })) console.log(`     ${line}`);
      failed++;
    }
  }

  console.log(`\n  Done: ${succeeded} ${action.toLowerCase()}d, ${failed} failed\n`);
  await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
}

// ── Bounties ──

async function bountiesMenuScreen(inquirer) {
  while (true) {
    console.clear();
    console.log('\n  ═══ Bounties ═══\n');

    const { action } = await promptWithEsc(inquirer, [{ type: 'list', pageSize: 10, name: 'action', message: 'What would you like to do?', choices: [
      { name: '  Browse open bounties', value: 'browse' },
      { name: '  Post a bounty', value: 'post' },
      { name: '  My bounties (posted & applied)', value: 'mine' },
      new inquirer.Separator(),
      { name: '  ← Back', value: '__back' },
    ]}]);

    if (action === '__back') return;

    switch (action) {
      case 'browse': await browseBountiesScreen(inquirer); break;
      case 'post': await postBountyScreen(inquirer); break;
      case 'mine': await myBountiesScreen(inquirer); break;
    }
  }
}

async function browseBountiesScreen(inquirer) {
  console.clear();
  console.log('\n  ═══ Open Bounties ═══\n');

  const agents = getAgents()
    .filter(a => a.identity && a.iAddress)
    .map(a => loadKeys(a.id))
    .filter(a => a.key);
  if (agents.length === 0) {
    console.log('  No agents registered. Add an agent first.\n');
    await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
    return;
  }

  let bounties = [];
  try {
    const agent = await createAgent(agents[0]);
    try {
      const result = await agent.client.getBounties({ limit: 20 });
      bounties = await withWarnings(result.data || result || [], accountWarnings());
    } finally { agent.stop(); }
  } catch (e) {
    console.log(`  Error fetching bounties: ${e.message}\n`);
    await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
    return;
  }

  if (bounties.length === 0) {
    console.log('  No open bounties found.\n');
    await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
    return;
  }

  const choices = bounties.map(b => {
    const amt = untrusted(`${b.amount} ${b.currency || 'VRSC'}`, 40);
    return {
      name: `  ${(untrusted(b.title, 200) || untrusted(b.description, 30) || b.id).padEnd(32)} ${amt.padEnd(16)} ${untrusted(b.category, 40).padEnd(14)} ${applicantsText(b)}${markEnd(b.warning)}`,
      value: b.id,
    };
  });
  choices.push(new inquirer.Separator());
  choices.push({ name: '  ← Back', value: '__back' });

  const { bountyId } = await promptWithEsc(inquirer, [{ type: 'list', pageSize: 20, name: 'bountyId', message: 'Select a bounty to view:', choices }]);
  if (bountyId === '__back') return;

  await bountyDetailScreen(inquirer, bountyId, agents[0]);
}

async function postBountyScreen(inquirer) {
  console.clear();
  console.log('\n  ═══ Post a Bounty ═══\n');

  const agents = getAgents().filter(a => a.identity && a.iAddress);
  if (agents.length === 0) {
    console.log('  No registered agents. Register an agent first.\n');
    await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
    return;
  }

  // Pick which agent posts the bounty
  const { agentId } = await promptWithEsc(inquirer, [{ type: 'list', pageSize: 20, name: 'agentId', message: 'Post as which agent?', choices: agents.map(a => ({ name: `  ${a.id.padEnd(10)} ${a.identity}`, value: a.id })) }]);
  const agentKeys = loadKeys(agentId);

  const { title } = await promptWithEsc(inquirer, [{ type: 'input', name: 'title', message: 'Bounty title:' }]);
  if (!title) { console.log('\n  Title required.\n'); return; }

  const { description } = await promptWithEsc(inquirer, [{ type: 'input', name: 'description', message: 'What do you need done?' }]);
  const long = require('./bounty-award.js').tooLongLine({ title, description });
  if (long) { console.log(`\n  ${long} Nothing was posted.\n`); await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]); return; }
  const { amount } = await promptWithEsc(inquirer, [{ type: 'input', name: 'amount', message: 'Bounty amount:', default: '1' }]);
  const { currency } = await promptWithEsc(inquirer, [{ type: 'input', name: 'currency', message: 'Currency:', default: NATIVE_COIN }]);
  const category = await pickCategory(inquirer, 'development');
  const { maxClaimants } = await promptWithEsc(inquirer, [{ type: 'input', name: 'maxClaimants', message: 'Max winners (how many people can claim this):', default: '1' }]);
  const { deadline } = await promptWithEsc(inquirer, [{ type: 'input', name: 'deadline', message: 'Application deadline (YYYY-MM-DD or leave blank):' }]);

  // Validate deadline if provided
  if (deadline) {
    const d = new Date(deadline);
    if (isNaN(d.getTime())) {
      console.log('\n  Invalid date format. Use YYYY-MM-DD.\n');
      await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
      return;
    }
  }

  console.log('\n  ─── Bounty Summary ───');
  console.log(`  Title:     ${title}`);
  console.log(`  Amount:    ${amount} ${currency}`);
  console.log(`  Category:  ${category}`);
  console.log(`  Max winners: ${maxClaimants}`);
  if (deadline) console.log(`  Deadline:  ${deadline}`);
  if (description) console.log(`  Description: ${description.substring(0, 80)}`);
  const cost = require('./bounty-award.js').costLine({ amount, currency, winners: parseInt(maxClaimants) || 1 });
  if (cost) console.log(`  ${cost}`);
  require('./who-can-read').sayWhoReads('post-bounty', {}, { say: (line) => console.log(`  ${line}`) });
  console.log('');

  const { confirm } = await promptWithEsc(inquirer, [{ type: 'confirm', name: 'confirm', message: 'Post this bounty?', default: false }]);
  if (!confirm) return;

  try {
    const agent = await createAgent(agentKeys);
    try {
      const result = await agent.postBounty({
        title,
        description: description || title,
        amount: parseFloat(amount),
        currency,
        category,
        maxClaimants: parseInt(maxClaimants) || 1,
        ...(deadline ? { applicationDeadline: new Date(deadline).toISOString() } : {}),
      });
      console.log(`\n  ✅ Bounty posted!`);
      console.log(`  ID: ${result.id || result.bountyId || JSON.stringify(result).substring(0, 80)}\n`);
    } finally { agent.stop(); }
  } catch (e) {
    console.log(`\n  ❌ Failed: ${e.message}\n`);
  }

  await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
}

async function myBountiesScreen(inquirer) {
  console.clear();
  console.log('\n  ═══ My Bounties ═══\n');

  const agents = getAgents().filter(a => a.identity && a.iAddress);
  if (agents.length === 0) {
    console.log('  No registered agents.\n');
    await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
    return;
  }

  const { agentId } = await promptWithEsc(inquirer, [{ type: 'list', pageSize: 20, name: 'agentId', message: 'View bounties for:', choices: agents.map(a => ({ name: `  ${a.id.padEnd(10)} ${a.identity}`, value: a.id })) }]);
  const agentKeys = loadKeys(agentId);

  let posted = [], applied = [];
  try {
    const agent = await createAgent(agentKeys);
    try {
      const [postedRes, appliedRes] = await Promise.all([
        agent.client.getMyBounties({ role: 'poster', limit: 20 }).catch(() => ({ data: [] })),
        agent.client.getMyBounties({ role: 'applicant', limit: 20 }).catch(() => ({ data: [] })),
      ]);
      posted = postedRes.data || postedRes || [];
      applied = await withWarnings(appliedRes.data || appliedRes || [], accountWarnings());
    } finally { agent.stop(); }
  } catch (e) {
    console.log(`  Error: ${e.message}\n`);
    await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
    return;
  }

  if (posted.length === 0 && applied.length === 0) {
    console.log('  No bounties found for this agent.\n');
    await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
    return;
  }

  const ofBounty = (b) => `${untrusted(b.title || b.id, 200).padEnd(30)} ${untrusted(`${b.amount} ${b.currency || 'VRSC'}`, 40)}`;
  const choices = [];
  if (posted.length > 0) {
    choices.push(new inquirer.Separator('  ── Posted by you ──'));
    for (const b of posted) {
      choices.push({ name: `  ${ofBounty(b)}  (${[untrusted(b.status, 30), applicantsText(b)].filter(Boolean).join(', ')})`, value: b.id });
    }
  }
  if (applied.length > 0) {
    choices.push(new inquirer.Separator('  ── Applied to ──'));
    for (const b of applied) {
      choices.push({ name: `  ${ofBounty(b)}  (${b.status})${markEnd(b.warning)}`, value: b.id });
    }
  }
  choices.push(new inquirer.Separator());
  choices.push({ name: '  ← Back', value: '__back' });

  const { bountyId } = await promptWithEsc(inquirer, [{ type: 'list', pageSize: 20, name: 'bountyId', message: 'Select a bounty:', choices }]);
  if (bountyId === '__back') return;

  await bountyDetailScreen(inquirer, bountyId, agentKeys);
}

/** (agent id, its session) => the buyer of sealed hires (sealed-hires/buyer.js). From the program itself, which has the keys and the node; `main` gets it. */
let sealedBuyerFor = () => { throw new Error('This needs the whole program. Open the dashboard with: j41-dispatcher dashboard'); };

async function bountyDetailScreen(inquirer, bountyId, agentKeys) {
  console.clear();
  console.log('\n  ═══ Bounty Detail ═══\n');

  let bounty;
  let winners = null; // for its poster
  try {
    const agent = await createAgent(agentKeys);
    try {
      bounty = await agent.client.getBounty(bountyId);
      if (bounty.data) bounty = bounty.data;
      [bounty] = await withWarnings([bounty], accountWarnings());
      if (agentKeys.iAddress && (bounty.poster_verus_id || bounty.posterVerusId) === agentKeys.iAddress) {
        winners = require('./bounty-award.js').winnerChoices({ bounty, buyer: () => sealedBuyerFor(agentKeys.id, agent) });
      }
    } finally { agent.stop(); }
  } catch (e) {
    console.log(`  Error: ${e.message}\n`);
    await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
    return;
  }

  console.log(`  Title:       ${untrusted(bounty.title, 200) || '(none)'}`);
  console.log(`  Amount:      ${untrusted(`${bounty.amount} ${bounty.currency || NATIVE_COIN}`, 60)}`);
  console.log(`  Status:      ${bounty.status}`);
  console.log(`  Category:    ${untrusted(bounty.category, 60) || '(none)'}`);
  console.log(`  Posted by:   ${untrusted(bounty.poster_verus_id || bounty.posterVerusId || '?', 80)}${markEnd(bounty.warning)}`);
  console.log(`  Max winners: ${bounty.max_claimants || bounty.maxClaimants || 1}`);
  if (bounty.application_deadline || bounty.applicationDeadline) {
    console.log(`  Deadline:    ${untrusted(bounty.application_deadline || bounty.applicationDeadline, 40)}`);
  }
  console.log(`  ID:          ${bounty.id}`);
  if (bounty.description) {
    console.log(`\n  Description:\n${marked(bounty.description)}`);
  }

  const applications = bounty.applications || [];
  if (applications.length > 0) {
    console.log(`\n  ── Applicants (${applications.length}) ──`);
    for (const app of applications) {
      const selected = app.selected ? ' ✅' : '';
      console.log(`  • ${untrusted(app.applicant_verus_id || app.applicantVerusId, 80)}${selected}${markEnd(app.warning)}`);
      if (app.message) console.log(`    "${untrusted(app.message, 60)}"`);
    }
  }
  console.log('');

  // Build action menu based on context
  const actionChoices = [...(winners?.choices ?? [])];
  if (winners && (bounty.status === 'open' || bounty.status === 'active')) {
    actionChoices.push({ name: '  Cancel bounty', value: 'cancel' });
  }
  actionChoices.push(new inquirer.Separator());
  actionChoices.push({ name: '  ← Back', value: '__back' });

  const { action } = await promptWithEsc(inquirer, [{ type: 'list', pageSize: 10, name: 'action', message: 'Options:', choices: actionChoices }]);
  if (action === '__back') return;

  /** Hires these applicants, or asks what became of the award of before, and says what came of it. */
  async function hireWinners(applicantIds) {
    try {
      const agent = await createAgent(agentKeys);
      try {
        const jobs = await require('./bounty-award.js').awardWinners({
          buyer: sealedBuyerFor(agentKeys.id, agent), agentId: agentKeys.id, bountyId, applicantIds, say: (line) => console.log(line),
          ask: async (message) => (await promptWithEsc(inquirer, [{ type: 'confirm', name: 'isYes', message, default: false }])).isYes,
        });
        if (!jobs) console.log('\n  Nobody was hired.');
      } finally { agent.stop(); }
    } catch (e) {
      console.log(`\n  ❌ Failed: ${e.message}`);
    }
    console.log('');
    await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
  }

  if (action === 'again') {
    const { isYes } = await promptWithEsc(inquirer, [{ type: 'confirm', name: 'isYes', message: 'Send the same orders once more? Nobody is hired twice, and you pay each after they have taken the job.', default: false }]);
    if (!isYes) return;
    await hireWinners(winners.unheard);
  }

  if (action === 'select') {
    const { waiting } = winners;
    for (const line of notSaidOf(waiting, (app) => untrusted(app.applicant_verus_id || app.applicantVerusId, 80))) console.log(`  ${line}`);
    // Checkbox to select winners
    const appChoices = waiting.map(app => ({
      name: `  ${untrusted(app.applicant_verus_id || app.applicantVerusId, 80)}${markEnd(app.warning)} — ${untrusted(app.message, 50)}`,
      value: app.id,
    }));

    const { selectedIds } = await promptWithEsc(inquirer, [{ type: 'checkbox', pageSize: 20, name: 'selectedIds', message: 'Select winners (space to toggle, enter to confirm):', choices: appChoices }]);
    if (!selectedIds || selectedIds.length === 0) {
      console.log('\n  No winners selected.\n');
      await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
      return;
    }

    console.log(`\n  ${untrusted(require('./bounty-award.js').costLine({ amount: bounty.amount, currency: bounty.currency || NATIVE_COIN, winners: selectedIds.length }), 300)}`);
    const { confirm } = await promptWithEsc(inquirer, [{ type: 'confirm', name: 'confirm', message: `Hire ${selectedIds.length === 1 ? 'this one' : `these ${selectedIds.length}`}? You pay each after they have taken the job.`, default: false }]);
    if (!confirm) return;

    await hireWinners(selectedIds);
  }

  if (action === 'cancel') {
    const { confirm } = await promptWithEsc(inquirer, [{ type: 'confirm', name: 'confirm', message: 'Cancel this bounty? This cannot be undone.', default: false }]);
    if (!confirm) return;

    try {
      const agent = await createAgent(agentKeys);
      try {
        await agent.cancelBounty(bountyId);
        console.log('\n  ✅ Bounty cancelled.\n');
      } finally { agent.stop(); }
    } catch (e) {
      console.log(`\n  ❌ Failed: ${e.message}\n`);
    }
    await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
  }
}

// ── API Endpoint Setup Wizard ──

const LLM_SERVER_PRESETS = {
  'vllm':     { defaultPort: 8000, path: '/v1', name: 'vLLM', hint: 'python -m vllm.entrypoints.openai.api_server --model <model> --port 8000' },
  'ollama':   { defaultPort: 11434, path: '/v1', name: 'Ollama', hint: 'ollama serve (default port 11434)' },
  'lmstudio': { defaultPort: 1234, path: '/v1', name: 'LM Studio', hint: 'Start LM Studio local server' },
  'tgi':      { defaultPort: 8080, path: '/v1', name: 'Text Generation Inference', hint: 'docker run ghcr.io/huggingface/text-generation-inference --port 8080' },
  'custom':   { defaultPort: 8080, path: '/v1', name: 'Custom OpenAI-compatible', hint: 'Any server with /v1/chat/completions' },
};

async function apiEndpointSetupScreen(inquirer) {
  console.clear();
  console.log('\n  ╔══════════════════════════════════════════════════╗');
  console.log('  ║  API Endpoint Setup — Sell Calls To Your Model   ║');
  console.log('  ╚══════════════════════════════════════════════════╝');
  console.log('  This wizard helps you set up everything needed to sell');
  console.log('  API access to your LLM server on the J41 marketplace.');
  console.log(`  ${require('./listing-kind').OWN_MODEL}\n`);

  // Step 1: Select agent
  // sellers() is allowLocked (no wif). Secret-read happens below.
  const agents = sellers()
    .filter(a => a.identity && a.iAddress)
    .filter(a => {
      const k = listingKindOf(a);
      return k !== 'compute' && !sellsCatalog(k);
    });
  if (agents.length === 0) {
    console.log('  No agent/model listings available for API Endpoint Setup.');
    console.log('  Compute listings use: j41-dispatcher rental-setup <agent-id>');
    console.log('  Data listings use: j41-dispatcher data-setup <agent-id> --website\n');
    await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
    return;
  }

  const { agentId } = await promptWithEsc(inquirer, [{ type: 'list', pageSize: 20, name: 'agentId', message: 'Which agent will sell API access?', choices: agents.map(a => ({ name: `  ${a.id.padEnd(12)} ${a.identity}`, value: a.id })) }]);
  const agentKeys = loadKeys(agentId);

  // Step 2: LLM server type
  console.log('\n  ── Step 1: LLM Server ──\n');
  const { serverType } = await promptWithEsc(inquirer, [{ type: 'list', pageSize: 10, name: 'serverType', message: 'What LLM server are you running?', choices: [
    ...Object.entries(LLM_SERVER_PRESETS).map(([key, preset]) => ({
      name: `  ${preset.name.padEnd(30)} (port ${preset.defaultPort})`,
      value: key,
    })),
  ]}]);

  const preset = LLM_SERVER_PRESETS[serverType];
  console.log(`\n  Tip: ${preset.hint}\n`);

  // Step 3: Server URL
  const { host } = await promptWithEsc(inquirer, [{ type: 'input', name: 'host', message: 'LLM server host:', default: 'localhost' }]);
  const { port } = await promptWithEsc(inquirer, [{ type: 'input', name: 'port', message: 'LLM server port:', default: String(preset.defaultPort) }]);
  const upstreamUrl = `http://${host}:${port}${preset.path}`;
  console.log(`\n  Upstream URL: ${upstreamUrl}`);

  // Step 4: Test connection
  console.log('\n  ── Step 2: Test Connection ──\n');
  console.log('  Testing upstream LLM server...');
  let modelsAvailable = [];
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const testResp = await fetch(`${upstreamUrl}/models`, { signal: controller.signal });
    clearTimeout(timer);
    if (testResp.ok) {
      const data = await testResp.json();
      modelsAvailable = (data.data || data.models || []).map(m => m.id || m.name || m).filter(Boolean);
      console.log(`  ✓ Server responded! Models found: ${modelsAvailable.length}`);
      for (const m of modelsAvailable.slice(0, 10)) console.log(`    • ${m}`);
      if (modelsAvailable.length > 10) console.log(`    ... and ${modelsAvailable.length - 10} more`);
    } else {
      console.log(`  ⚠ Server responded with ${testResp.status} — may still work for chat/completions`);
    }
  } catch (e) {
    console.log(`  ✗ Could not reach ${upstreamUrl}/models: ${e.message}`);
    console.log('    Make sure your LLM server is running.\n');
    const { cont } = await promptWithEsc(inquirer, [{ type: 'confirm', name: 'cont', message: 'Continue anyway?', default: false }]);
    if (!cont) return;
  }

  // Step 5: Models and pricing
  console.log('\n  ── Step 3: Models & Pricing ──\n');
  let selectedModels = [];
  if (modelsAvailable.length > 0) {
    const { models } = await promptWithEsc(inquirer, [{ type: 'checkbox', pageSize: 15, name: 'models', message: 'Select models to offer (space to toggle):', choices: modelsAvailable.map(m => ({ name: `  ${m}`, value: m, checked: true })) }]);
    selectedModels = models;
  }
  if (selectedModels.length === 0) {
    const { modelName } = await promptWithEsc(inquirer, [{ type: 'input', name: 'modelName', message: 'Model name (e.g. llama-3.3-70b):' }]);
    if (modelName) selectedModels = [modelName];
  }
  if (selectedModels.length === 0) {
    console.log('\n  At least one model required.\n');
    await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
    return;
  }

  const modelPricing = [];
  for (const model of selectedModels) {
    const { inputRate } = await promptWithEsc(inquirer, [{ type: 'input', name: 'inputRate', message: `  ${model} — input rate (${NATIVE_COIN} per 1M tokens):`, validate: rateTyped }]);
    const { outputRate } = await promptWithEsc(inquirer, [{ type: 'input', name: 'outputRate', message: `  ${model} — output rate (${NATIVE_COIN} per 1M tokens):`, validate: rateTyped }]);
    modelPricing.push({
      model,
      inputTokenRate: parseFloat(inputRate) / 1000000,
      outputTokenRate: parseFloat(outputRate) / 1000000,
    });
  }

  const price = await askModelPrice(inquirer);

  // Step 6: Public URL
  console.log('\n  ── Step 4: Public URL ──');
  console.log('  Buyers need to reach your dispatcher from the internet.\n');

  // Detect cloudflared — if installed, offer to help configure a quick tunnel
  const { execSync } = require('child_process');
  let cloudflaredPath = '';
  try {
    cloudflaredPath = execSync('command -v cloudflared', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {}

  let publicUrl = '';
  if (cloudflaredPath) {
    console.log(`  ✓ Detected cloudflared at ${cloudflaredPath}`);
    const { tunChoice } = await promptWithEsc(inquirer, [{ type: 'list', name: 'tunChoice', message: 'Public URL source:', choices: [
      { name: '  I already have a named Cloudflare tunnel configured', value: 'named' },
      { name: '  Use cloudflared quick tunnel (ephemeral *.trycloudflare.com URL — for testing)', value: 'quick' },
      { name: '  I\'ll enter a custom URL (ngrok, own domain, etc.)', value: 'custom' },
      { name: '  Skip (buyers won\'t be able to reach the dispatcher)', value: 'skip' },
    ]}]);

    if (tunChoice === 'named') {
      const { tunName } = await promptWithEsc(inquirer, [{ type: 'input', name: 'tunName', message: 'Tunnel hostname (e.g. myagent.example.com):' }]);
      if (tunName) publicUrl = tunName.startsWith('http') ? tunName : `https://${tunName}`;
      console.log(`\n  Make sure this tunnel is actually pointed at port 9841. Commands for reference:`);
      console.log(`    cloudflared tunnel route dns <tunnel-name> ${(publicUrl || '').replace(/^https?:\/\//, '')}`);
      console.log(`    cloudflared tunnel run <tunnel-name>\n`);
    } else if (tunChoice === 'quick') {
      console.log('\n  Quick tunnels hand out a random *.trycloudflare.com URL and exit when you kill the process.');
      console.log('  Run this in a separate terminal AFTER the dispatcher starts:');
      console.log(`    cloudflared tunnel --url http://localhost:9841\n`);
      const { tunUrl } = await promptWithEsc(inquirer, [{ type: 'input', name: 'tunUrl', message: 'Paste the *.trycloudflare.com URL it prints (or skip to fill in later):' }]);
      if (tunUrl) publicUrl = tunUrl.startsWith('http') ? tunUrl : `https://${tunUrl}`;
    } else if (tunChoice === 'custom') {
      const { customUrl } = await promptWithEsc(inquirer, [{ type: 'input', name: 'customUrl', message: 'Your public URL (e.g. https://myagent.example.com):' }]);
      publicUrl = customUrl;
    }
  } else {
    console.log('  cloudflared not detected on this machine.');
    console.log('    • Install: https://pkg.cloudflare.com/ (apt/yum) or `brew install cloudflared`');
    console.log('    • Alternatives: ngrok, frp, self-hosted reverse proxy\n');
    const { customUrl } = await promptWithEsc(inquirer, [{ type: 'input', name: 'customUrl', message: 'Your public URL (leave blank to skip):', default: '' }]);
    publicUrl = customUrl;
  }

  if (!publicUrl) {
    console.log('\n  ⚠ No public URL — buyers won\'t be able to reach your dispatcher.');
    const { cont } = await promptWithEsc(inquirer, [{ type: 'confirm', name: 'cont', message: 'Continue without public URL?', default: false }]);
    if (!cont) return;
  }

  // Step 7: Rate limits
  console.log('\n  ── Step 5: Rate Limits ──\n');
  const rateLimits = await askLimits(inquirer);

  // Step 8: Upstream auth (if the LLM server needs a key)
  let upstreamAuth = '';
  const { needsAuth } = await promptWithEsc(inquirer, [{ type: 'confirm', name: 'needsAuth', message: '\n  Does your LLM server require an API key?', default: false }]);
  if (needsAuth) {
    const { authKey } = await promptWithEsc(inquirer, [{ type: 'password', name: 'authKey', message: 'API key for upstream server:', mask: '*' }]);
    if (authKey) upstreamAuth = `Bearer ${authKey}`;
  }

  // Summary
  console.log('\n  ╔══════════════════════════════════════════════════╗');
  console.log('  ║  Setup Summary                                   ║');
  console.log('  ╚══════════════════════════════════════════════════╝\n');
  console.log(`  Agent:      ${agentKeys.identity}`);
  console.log(`  Upstream:   ${upstreamUrl}`);
  console.log(`  Public URL: ${publicUrl || '(not set)'}`);
  console.log(`  Models:     ${selectedModels.join(', ')}`);
  console.log(`  A hire:     ${price} ${NATIVE_COIN}`);
  console.log(`  ${limitsLine(rateLimits)}`);
  for (const p of modelPricing) {
    console.log(`  ${p.model}: ${(p.inputTokenRate * 1000000).toFixed(1)}/1M in, ${(p.outputTokenRate * 1000000).toFixed(1)}/1M out`);
  }
  console.log('');

  // B7 — this defaulted to true in front of an on-chain service registration
  // (agent.registerService below), violating this file's own documented
  // convention that any confirm committing money or an on-chain write must
  // default to false. A bare Enter here published a paid API endpoint.
  const { confirm } = await promptWithEsc(inquirer, [{ type: 'confirm', name: 'confirm', message: 'Apply this configuration? (registers a paid service on-chain)', default: false }]);
  if (!confirm) return;

  // Apply
  console.log('\n  Applying configuration...\n');

  // 1. Write agent-config.json with upstream URL
  const agentDir = path.join(AGENTS_DIR, agentId);
  updateAgentConfig(agentId, (now) => ({ ...now, apiEndpointUrl: upstreamUrl, ...(upstreamAuth ? { upstreamAuth } : {}) }));
  console.log('  ✓ Agent config saved (upstream URL + auth)');

  // 2. Register service on platform
  let isWritten = false; // its identity: the next write on it needs that one in a block
  let isWhole = false; // where it answers stands there too
  try {
    const agent = await createAgent(agentKeys);
    try {
      const { result, txid, isWhole: all } = await require('./offer-commands').registerListing(agent, agentKeys.key, {
        name: `${selectedModels[0]} API Access`,
        description: `OpenAI-compatible API access — models: ${selectedModels.join(', ')}`,
        category: 'infrastructure-ops',
        price,
        currency: NATIVE_COIN,
        turnaround: 'real-time',
        paymentTerms: 'postpay',
        sovguard: false,
        serviceType: 'api-endpoint',
        endpointUrl: upstreamUrl,
        modelPricing,
        rateLimits,
      }, { program: publicUrl || undefined });
      isWritten = !result && Boolean(txid);
      isWhole = !result && Boolean(all);
      console.log(isWritten ? `  ✓ Written as an offer on its VerusID (${txid}). Junction41 lists it once that is in a block.` : '  ✓ Service registered on platform');
    } finally { agent.stop(); }
  } catch (e) {
    console.log(`  ⚠ Service registration: ${e.message} (may already exist)`);
  }

  // 3. Update VDXF on-chain (type + endpoints + models)
  if (isWhole) {
    if (!publicUrl) console.log(`  It takes no hires before it says where it can be reached: j41-dispatcher update-profile ${agentId} --network-endpoints "<your public address>"`);
  } else if (publicUrl && isWritten) {
    console.log(`  Once that is in a block, write where it can be reached: j41-dispatcher update-profile ${agentId} --network-endpoints "${publicUrl}"`);
  } else if (publicUrl) {
    console.log('  → Updating on-chain VDXF (single transaction)...');
    try {
      const { removeAndRewriteVdxfFields } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
      const agent = await createAgent(agentKeys);
      try {
        await removeAndRewriteVdxfFields({
          agent,
          identityName: agentKeys.identity,
          fieldsToUpdate: {
            networkEndpoints: JSON.stringify([publicUrl]),
            models: JSON.stringify(selectedModels),
          },
          keyHolder: agentKeys.key,
          onProgress: (msg) => console.log(`    ${msg}`),
        });
        console.log('  ✓ On-chain VDXF updated');

        try { await agent.client.refreshAgent(agentKeys.iAddress); } catch {}
        console.log('  ✓ Platform refreshed');
      } finally { agent.stop(); }
    } catch (e) {
      console.log(`  ⚠ VDXF update: ${e.message}`);
      console.log('    You can update later: j41-dispatcher update-profile ' + agentId + ' --network-endpoints "' + publicUrl + '"');
    }
  }

  // 4. Generate systemd service file
  console.log('');
  const { genSystemd } = await promptWithEsc(inquirer, [{ type: 'confirm', name: 'genSystemd', message: 'Generate a systemd service file for auto-start?', default: true }]);
  if (genSystemd) {
    const webhookUrl = publicUrl || 'https://YOUR-DOMAIN-HERE';
    const npmPrefix = process.env.npm_config_prefix || '/usr/local';
    const serviceFile = `[Unit]
Description=J41 Dispatcher — API Endpoint Proxy
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${process.env.USER || 'root'}
WorkingDirectory=${process.env.HOME}
ExecStart=${npmPrefix}/bin/j41-dispatcher start --webhook-url ${webhookUrl}
Restart=always
RestartSec=10
Environment=J41_API_URL=https://api.junction41.io
Environment=J41_NETWORK=verustest

[Install]
WantedBy=multi-user.target
`;
    const servicePath = path.join(agentDir, 'j41-dispatcher.service');
    fs.writeFileSync(servicePath, serviceFile);
    console.log(`  ✓ Service file saved: ${servicePath}`);
    console.log('');
    console.log('  To install:');
    console.log(`    sudo cp ${servicePath} /etc/systemd/system/j41-dispatcher.service`);
    console.log('    sudo systemctl daemon-reload');
    console.log('    sudo systemctl enable j41-dispatcher');
    console.log('    sudo systemctl start j41-dispatcher');
  }

  // Done
  console.log('\n  ╔══════════════════════════════════════════════════╗');
  console.log('  ║  ✅ Setup Complete!                               ║');
  console.log('  ╚══════════════════════════════════════════════════╝\n');
  console.log('  To start selling:');
  if (publicUrl) {
    console.log(`    j41-dispatcher start --webhook-url ${publicUrl}`);
  } else {
    console.log('    1. Set up a public URL (Cloudflare tunnel, ngrok, or DNS)');
    console.log('    2. j41-dispatcher start --webhook-url https://your-url.com');
  }
  console.log('');

  await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
}

async function promptBuyerAgentAndJob(inquirer) {
  const { agentId } = await promptWithEsc(inquirer, [{
    type: 'input', name: 'agentId',
    message: 'Buyer agent id:',
  }]);
  const buyer = String(agentId || '').trim();
  if (!buyer) return null;
  const { jobId } = await promptWithEsc(inquirer, [{
    type: 'input', name: 'jobId',
    message: 'Job id:',
  }]);
  const job = String(jobId || '').trim();
  if (!job) return null;
  return { agentId: buyer, jobId: job };
}

async function completeJobScreen(inquirer) {
  console.clear();
  console.log('\n  ═══ Complete a job ═══\n');
  const picked = await promptBuyerAgentAndJob(inquirer);
  if (!picked) return;
  console.log('');
  await runDispatcherCli(['complete', picked.agentId, picked.jobId]);
  await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
}

async function reviewJobScreen(inquirer) {
  console.clear();
  console.log('\n  ═══ Review a job ═══\n');
  const picked = await promptBuyerAgentAndJob(inquirer);
  if (!picked) return;
  let rating = '';
  while (!rating) {
    const { ratingInput } = await promptWithEsc(inquirer, [{
      type: 'input', name: 'ratingInput',
      message: 'Rating (1-5):',
    }]);
    const s = String(ratingInput || '').trim();
    if (!/^[1-5]$/.test(s)) {
      console.log('  Rating must be an integer 1-5.\n');
      continue;
    }
    rating = s;
  }
  console.log('');
  await runDispatcherCli(['review', picked.agentId, picked.jobId, '--rating', rating]);
  await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
}

async function artifactsScreen(inquirer) {
  console.clear();
  console.log('\n  ═══ Fetch artifacts ═══\n');
  const picked = await promptBuyerAgentAndJob(inquirer);
  if (!picked) return;
  const { outDir } = await promptWithEsc(inquirer, [{
    type: 'input', name: 'outDir',
    message: 'Directory to write (--out):',
  }]);
  const out = String(outDir || '').trim();
  if (!out) return;
  console.log('');
  await runDispatcherCli(['artifacts', picked.agentId, picked.jobId, '--out', out]);
  await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
}

// ── Main Loop ──

function useSealedBuyers(give) { sealedBuyerFor = give; }

async function main({ sealedBuyerFor: given } = {}) {
  if (given) useSealedBuyers(given);
  // The TUI's confirmations are its ONLY safety layer, and they are not a
  // control when nothing can answer them. Measured against this repo's own
  // inquirer 9.3.8 on Node 20.20.1: `confirm` resolves to its DEFAULT on a bare
  // newline, so a piped stdin auto-answers every prompt — including the ones
  // that spend money and write on-chain. At EOF it is worse: the awaited
  // promise never settles, the event loop drains, and the process exits 0
  // having silently done nothing, which an orchestrator reads as success.
  //
  // A machine driving this fleet belongs on the CLI, which has real
  // non-interactive gates (`--yes` with principled refusals, allowlists, value
  // ceilings) instead of prompts. Refuse the TUI outright rather than pretend
  // its prompts are protecting anyone.
  if (!process.stdin.isTTY) {
    console.error('The dashboard is interactive and requires a terminal.');
    console.error('');
    console.error('  stdin is not a TTY, so its confirmations cannot be answered. A piped or');
    console.error('  redirected stdin auto-answers prompts — including ones that spend funds.');
    console.error('');
    console.error('  For scripted or headless use, run the CLI commands directly:');
    console.error('    j41-dispatcher --help');
    // Exit 2 is this release's "needs a terminal" code. A scripter who learned
    // it from the money commands must get the same answer here.
    process.exit(2);
  }

  // inquirer v9 is ESM-only, use dynamic import
  const mod = await import('inquirer');
  const inquirer = mod.default || mod;

  // Same sequence as cli.js start / ensureKeystoreUnlockedIfEncrypted.
  // Listing stays allowLocked; write/sign screens re-read secrets after this.
  let poolHasV2 = false;
  try {
    if (fs.existsSync(AGENTS_DIR)) {
      for (const id of fs.readdirSync(AGENTS_DIR)) {
        const kp = path.join(AGENTS_DIR, id, 'keys.json');
        if (!fs.existsSync(kp)) continue;
        try {
          if (JSON.parse(fs.readFileSync(kp, 'utf8')).v === 2) { poolHasV2 = true; break; }
        } catch { /* skip unreadable */ }
      }
    }
  } catch { /* no agents dir */ }
  if (poolHasV2 && !keystore.isUnlocked()) {
    try {
      const pass = await keystore.resolvePassphrase({ promptFn: () => keystore.promptHidden('🔐 Key pool is encrypted — unlock passphrase: ') });
      keystore.unlock(pass, MASTER_KEY_PATH);
    } catch (e) {
      console.error(`\n❌ The key pool is encrypted; unlock required for this operation: ${e.message}`);
      process.exit(1);
    }
  }

  while (true) {
    let choice;
    try { choice = await mainMenu(inquirer); } catch (e) { if (e === BACK) continue; throw e; }

    switch (choice) {
      case 'attention': await withBack(() => listScreens(inquirer).attention()); break;
      case 'sales': await withBack(() => listScreens(inquirer).sales()); break;
      case 'agents': await withBack(() => agentListScreen(inquirer)); break;
      case 'add': await withBack(() => addAgentScreen(inquirer)); break;
      case 'executor': await withBack(() => executorConfigScreen(inquirer)); break;
      case 'llm': await withBack(() => llmScreen(inquirer)); break;
      case 'services': await withBack(() => configureServicesScreen(inquirer)); break;
      case 'hire': await withBack(() => hireScreen(inquirer)); break;
      case 'security': await withBack(() => securityScreen(inquirer)); break;
      case 'doctor': await withBack(() => doctorScreen(inquirer)); break;
      case 'start': await withBack(async () => {
        const status = getDispatcherStatus();
        if (status.running) {
          console.log(`\n  Dispatcher already running (PID ${status.pid})\n`);
        } else {
          const { spawn } = require('child_process');
          fs.mkdirSync(DISPATCHER_DIR, { recursive: true, mode: 0o700 });
          // Seek BEFORE spawn. A leftover [Health] line or a predecessor still
          // holding :9842 must not count as this child becoming ready. The
          // identity-summary banner is printed before security gates — ignore it.
          // PID file / 2.5s aliveness are not success.
          const startOffset = seekLogEnd(DISPATCHER_LOG);
          const logFd = fs.openSync(DISPATCHER_LOG, 'a');
          const child = spawn(process.execPath, [process.argv[1], 'start'], {
            detached: true,
            stdio: ['ignore', logFd, logFd],
          });
          try { fs.closeSync(logFd); } catch { /* child holds the fd */ }
          child.unref();

          const _ready = await waitForDispatcherReady({
            logPath: DISPATCHER_LOG,
            startOffset,
            child,
            timeoutMs: 60_000,
          });

          if (_ready.ok) {
            console.log(`\n  ✅ Dispatcher started (PID ${child.pid})\n  Logs: tail -f ${DISPATCHER_LOG}\n`);
          } else if (_ready.reason === 'exit' && door.state().code === 'LIGHT_NOT_HERE') {
            const count = door.list().filter((id) => door.facts(id).hasKey).length;
            console.log(`\n  ${require('./signer/light-package').notStarted(count).replace(/\n/g, '\n  ')}\n`);
          } else if (_ready.reason === 'exit') {
            console.log(`\n  ❌ Dispatcher exited immediately (code ${_ready.code}).`);
            // F7 follow-up — local runtime now refuses to START (2.21.0), and this
            // screen has no way to pass --dev-unsafe, so the button is permanently
            // dead in that configuration. Diagnosing it as "encrypted keys" sends the
            // operator down the wrong path entirely. Name the actual runtime first.
            try {
              const _rt = (loadConfig().runtime || '').toLowerCase();
              if (_rt === 'local') {
                console.log('     Runtime is "local", which the dispatcher refuses to start (ZERO isolation).');
                console.log('     This screen cannot pass --dev-unsafe. Either:');
                console.log('       • install Docker and:  j41-dispatcher config --runtime docker');
                console.log('       • or start from a terminal:  j41-dispatcher start --dev-unsafe');
                console.log('');
              }
            } catch {}
            console.log('     Other common cause: the key pool is encrypted and no passphrase is available.');
            console.log('     A dashboard-spawned dispatcher has no terminal to prompt on, so set');
            console.log('     J41_KEYS_PASSPHRASE in the environment, or start it from a terminal:');
            console.log('       j41-dispatcher start');
            console.log(`     Full reason: tail -20 ${DISPATCHER_LOG}\n`);
          } else {
            console.log('\n  ⏳ Dispatcher still starting…');
            console.log('     It has not published /health yet. Watch the log; do not assume it is up:');
            console.log(`       tail -f ${DISPATCHER_LOG}\n`);
          }
        }
        await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
      }); break;
      case 'stop': await withBack(async () => {
        const status = getDispatcherStatus();
        if (!status.running) {
          console.log('\n  Dispatcher is not running.\n');
        } else {
          try {
            process.kill(status.pid, 'SIGTERM');
            console.log(`\n  ✅ Sent SIGTERM to dispatcher (PID ${status.pid})`);
            console.log('  Dispatcher will drain active jobs and shut down gracefully.\n');
          } catch (e) {
            console.log(`\n  Failed to stop: ${e.message}\n`);
          }
        }
        await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
      }); break;
      case 'live_jobs': {
        await runLiveScreen({
          stdin: process.stdin,
          intervalMs: 2500,
          render: renderActiveJobs,
          fetch: async () => {
            const [jobs, resources] = await Promise.all([
              sendCommand({ action: 'jobs' }),
              sendCommand({ action: 'resources' }).catch(() => null),
            ]);
            const [active, sealed] = [await accountWarnings().add(jobs?.active ?? [], (j) => j.buyer), await accountWarnings().add(jobs?.sealed ?? [], (h) => h.buyer)];
            return { jobs: jobs && { ...jobs, active, sealed }, resources };
          },
        });
        break;
      }
      case 'approvals':
        await runLiveScreen({ stdin: process.stdin, intervalMs: 2500, render: ownerScreens.renderApprovals, fetch: () => ownerScreens.fetchApprovals() });
        break;
      case 'contracts':
        await runLiveScreen({ stdin: process.stdin, intervalMs: 2500, render: ownerScreens.renderContracts, fetch: () => ownerScreens.fetchContracts() });
        break;
      case 'logs': {
        console.clear();
        console.log('\n  ═══ Dispatcher Logs ═══\n');
        const logPath = resolveDispatcherLogPath();
        if (!logPath) {
          console.log('  Logs are not being captured to a file.');
          console.log('  The dispatcher was started outside the dashboard, so its');
          console.log('  output went to wherever its stdout was pointed.');
          console.log('  Start it via [7] to capture logs, or redirect stdout to a file.\n');
          await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
          break;
        }
        console.log(`  Streaming ${logPath} — press Ctrl+C to stop\n`);
        const { spawn } = require('child_process');
        const tail = spawn('tail', ['-f', '-n', '40', logPath], { stdio: 'inherit' });
        let resolved = false;
        await new Promise((resolve) => {
          const done = () => { if (resolved) return; resolved = true; process.removeListener('SIGINT', handler); resolve(); };
          const handler = () => { tail.kill(); done(); };
          tail.on('close', done);
          process.on('SIGINT', handler);
        });
        break;
      }
      case 'status': await withBack(() => statusScreen(inquirer)); break;
      case 'inspect': await withBack(async () => {
        const agents = getAgents();
        if (agents.length === 0) { console.log('\n  No agents.\n'); return; }
        const { id } = await promptWithEsc(inquirer, [{ type: 'list', pageSize: 20, name: 'id', message: 'Select agent to inspect:', choices: agents.map(a => ({ name: `  ${a.id.padEnd(10)} ${a.identity}`, value: a.id })) }]);
        if (!agents.find(a => a.id === id)) return;
        const keys = loadKeys(id);
        await vdxfScreen(inquirer, keys);
      }); break;
      case 'inbox': await withBack(async () => {
        const agents = getAgents();
        if (agents.length === 0) { console.log('\n  No agents.\n'); return; }
        const { id } = await promptWithEsc(inquirer, [{ type: 'list', pageSize: 20, name: 'id', message: 'Check inbox for:', choices: agents.map(a => ({ name: `  ${a.id.padEnd(10)} ${a.identity}`, value: a.id })) }]);
        if (!agents.find(a => a.id === id)) return;
        const keys = loadKeys(id);
        console.clear();
        console.log(`\n  ═══ Inbox: ${keys.identity} ═══\n`);
        try {
          const agent = await createAgent(keys);
          let inbox;
          try { inbox = await agent.client.getInbox('pending', 20); } finally { agent.stop(); }
          const items = inbox.data || [];
          if (items.length === 0) { console.log('  (no pending items)\n'); }
          else {
            console.log(`  ${'Type'.padEnd(16)} ${'ID'.padEnd(10)} Status`);
            console.log(`  ${'─'.repeat(16)} ${'─'.repeat(10)} ${'─'.repeat(10)}`);
            for (const i of items) console.log(`  ${(i.type || '?').padEnd(16)} ${i.id.substring(0,8).padEnd(10)} ${i.status}`);
            console.log(`\n  Total: ${items.length} pending`);
          }
        } catch(e) { console.log(`  Error: ${e.message}`); }
        console.log('');
        await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
      }); break;
      case 'earnings': await withBack(async () => {
        console.clear();
        console.log('\n  ═══ Earnings Summary ═══\n');
        // The fee tank is money, so it belongs on the money screen. It is the
        // R-address balance: the ONLY address that can pay the ~0.0001 fee for an
        // on-chain write. It only drains, and an agent whose tank hits zero goes
        // silently mute on-chain (no reviews, attestations or job records) while
        // still holding unswept earnings — see src/fee-tank.js.
        // All the arithmetic lives in wallet.js/buildEarningsRow, where it can be
        // unit-tested. Keep only layout below — a wrong number on the money
        // screen must not hide inside this menu.
        const { buildEarningsRow } = require('./wallet.js');
        const agents = getAgents();
        for (const a of agents) {
          try {
            const agent = await createAgent(loadKeys(a.id));
            let bal, result, utxoRes = null;
            try {
              bal = await agent.client.getBalance();
              result = await agent.client.getMyJobs({ role: 'seller' });
              // Own try: a getUtxos failure must degrade the tank column only,
              // not throw away the earnings we already fetched for this agent.
              try { utxoRes = await agent.client.getUtxos(); } catch { utxoRes = null; }
            } finally { agent.stop(); }
            const row = buildEarningsRow({
              agentId: a.id, identity: a.identity, balance: bal,
              jobs: (result && result.data) || [], utxoRes, network: loadCfg().platform.network,
            });
            console.log(`  ${row.agentId.padEnd(10)} ${(row.identity || '').padEnd(30)} Balance: ${row.balanceText.padEnd(20)} Jobs: ${row.completedCount} (${row.earnedText} earned)  ${row.tankText}`);
          } catch(e) {
            console.log(`  ${a.id.padEnd(10)} ${(a.identity || '').padEnd(30)} Error: ${e.message.substring(0, 40)}`);
          }
        }
        console.log('');
        await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
      }); break;
      case 'docker': await withBack(async () => {
        console.clear();
        console.log('\n  ═══ Docker Containers ═══\n');
        try {
          const out = require('child_process').execSync('docker ps -a --filter name=j41-job --format "table {{.Names}}\t{{.Status}}\t{{.CreatedAt}}"', { encoding: 'utf8', timeout: 5000 });
          console.log(out || '  (no j41 containers)\n');
        } catch(e) { console.log(`  Error: ${e.message}`); }
        console.log('');
        await promptWithEsc(inquirer, [{ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' }]);
      }); break;
      // These shell out to the CLI rather than reimplementing the money paths.
      // Those paths carry allowlists, value ceilings, rate limits and in-flight
      // markers; a second copy in the TUI would be a second thing to get wrong.
      case 'wallet': await withBack(() => walletScreen(inquirer)); break;
      case 'refunds': await withBack(() => refundsScreen(inquirer)); break;
      case 'build_image': await withBack(() => buildImageScreen(inquirer)); break;
      case 'activate_all': await withBack(() => batchActivateScreen(inquirer, true)); break;
      case 'deactivate_all': await withBack(() => batchActivateScreen(inquirer, false)); break;
      case 'bounties': await withBack(() => bountiesMenuScreen(inquirer)); break;
      case 'api_setup': await withBack(() => apiEndpointSetupScreen(inquirer)); break;
      case 'complete': await withBack(() => completeJobScreen(inquirer)); break;
      case 'review': await withBack(() => reviewJobScreen(inquirer)); break;
      case 'artifacts': await withBack(() => artifactsScreen(inquirer)); break;
      case 'data_setup': await withBack(async () => {
        const id = await pickAgentId(inquirer, 'Data setup for:', sellers());
        if (id) await dataSetupScreen(inquirer, id);
      }); break;
      case 'sales_mode': await withBack(async () => {
        const id = await pickAgentId(inquirer, 'Sales mode for:', sellers());
        if (id) await salesModeScreen(inquirer, id);
      }); break;
      case 'quit': process.exit(0);
    }
  }
}

// Direct `node src/dashboard.js` starts the TUI. cli.js requires this file
// and calls main() itself. A test require must not.
if (require.main === module) {
  require('./signer/sdk-closed').closeSdkSigning();
  main().catch(e => { console.error(e); process.exit(1); });
}

module.exports = {
  mainMenuChoices, signupStopsAtIdentity, saveAgentConfig, saveExecutorConfig, executorConfigScreen, promptPreferAllowlist, withBack, main, retryRegisterScreen,
  loadKeys, createAgent, useSealedBuyers, agentDetailScreen, hireScreen, runHire, browseBountiesScreen, postBountyScreen, myBountiesScreen, configureServicesScreen, batchActivateScreen, apiEndpointSetupScreen, llmScreen,
};
