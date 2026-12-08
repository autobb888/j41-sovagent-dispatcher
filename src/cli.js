#!/usr/bin/env node
/**
 * J41 Dispatcher v2 — Ephemeral Job Containers
 *
 * Manages pool of pre-registered agents, spawns ephemeral containers per job.
 * Queue if at capacity. Default max concurrent from config.toml (0 = unlimited).
 */

// Defense-in-depth (2.1.11): force a strict umask for the entire process so
// any future fs.writeFileSync / mkdirSync that forgets an explicit mode still
// produces 0700 dirs and 0600 files. Operators on systems with looser umasks
// (e.g. Ubuntu's user-private-groups default 0002 → 0775/0664) would otherwise
// inherit world-readable agent identity files.
process.umask(0o077);

const { nodeMajor } = require('./doctor');
if (nodeMajor(process.version) < 20) {
  console.error(`${process.version} — need Node 20+ (22 recommended). Ubuntu apt nodejs is 18.`);
  process.exit(1);
}

const { Command } = require('commander');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { getRuntime, persistActiveJobs, setKeptCrashOrphans, loadActiveJobs, saveConfig, loadConfig, persistReactivationQueue, loadReactivationQueue, persistableRuntime } = require('./config');
const {
  runDoctor,
  formatDoctorTable,
  formatIdentitySummary,
  classifyIdentities,
  dockerAdviceFromError,
  listingAdvertiseRefusal,
  probeClock,
  ntpBlock,
} = require('./doctor');
const { interpretActivation, diagnoseAgent, formatDoctorReport, hireCell } = require('./agent-status.js');
const { extensionGrantOnApproval, extensionGrantOnPaid, extensionReverseGrant, paidExtensionsAtSpawn } = require('./extension-grant.js');
const { reworkAwaitingPayment, isReworkPaid, isReworkExtension, reworkSignalAction, reworkHoldDecision, reworkCostOf, isReworkCancelledDispute, reworkHoldAllowed, reworkStartAllowed, reworkHireUnpaid, reworkHoldDue, rentalHoldDecision } = require('./rework-payment.js');
const paySig = require('./payment-signal.js');
const { isIndexerLagError, retryRegisterWithJ41, INDEXER_LAG_HINT, planOnboardingAfterProfile } = require('./indexer-lag');
const { jobPaymentReady, isDatasetJob } = require('./job-payment');

async function deliverDatasetNotice(agent, agentInfo, job) {
  const full = await agent.client.getJob(job.id);
  if (!full || !jobPaymentReady(full)) return 'wait';
  if (full.status === 'delivered' || full.status === 'completed' || full.status === 'cancelled' || full.status === 'failed') return 'already';
  if (!full.jobHash) return 'wait';
  const note = 'Dataset hire paid. Run data-open after the review window is open. This notice has no rows and no token. Review while that window is open. complete ends the bearer.';
  const { datasetDeliveryHash } = require('./dataset-terms');
  const deliveryHash = datasetDeliveryHash(full);
  const timestamp = Math.floor(Date.now() / 1000);
  const { buildDeliverMessage } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
  const { signMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');
  const message = buildDeliverMessage({ jobHash: full.jobHash, deliveryHash, timestamp });
  const signature = signMessage(agentInfo.wif, message, J41_NETWORK);
  await agent.client.deliverJob(job.id, deliveryHash, signature, timestamp, note);
  console.log(`[Data] delivered ${job.id} (no rows, no token)`);
  return 'delivered';
}
const { planHirePayment, buyerOwnsJob, sellerOwnsJob, jobAlreadyPaid } = require('./hire-pay');
const {
  payJobAndRecord, recordPayment, pendingPaymentFor, platformPaymentTxids, recordFailureText,
  isRefused, markRefused, refusedText, refusalOf, checkTxidOnChain, judgeRefusal, notYetText,
} = require('./buyer-pay');
const { ownerRunning: unrecordedOwnerRunning, FILENAME: UNRECORDED_FILE } = require('./unrecorded-payments');
const { isTxid, submitSameTxid, withDeadline } = require('./money-outcome');
const rq = require('./reactivation-queue.js');
const {
  isDeadLettered,
  recordInboxFailure,
  clearInboxFailure,
  pruneInboxFailures,
  MAX_INBOX_ATTEMPTS,
  classifyInboxFailure,
  isFundingFailure,
  shouldDeferForPendingWrite,
  recordBatchFailure,
  clearBatchFailure,
} = require('./inbox-deadletter.js');
const { shouldAttemptAuth, recordAuthFailure, clearAuthFailure } = require('./auth-backoff.js');
const {
  summarizeUtxos,
  writesAffordable,
  planFeeSweep,
  executeFeeSweep,
  DEFAULT_FLOOR_WRITES,
  FEE_SATS,
  SWEEP_PENDING_BACKSTOP_MS,
} = require('./fee-tank.js');
// Operator-side counterpart of fee-tank.js, behind the `wallet` command. Every
// decision about whether money may move lives there or in fee-tank.js; this file
// only parses arguments, loads keys, prompts, renders and records.
const {
  parseVrscAmount,
  formatVrsc,
  resolveOwnRAddress,
  buildWalletRow,
  summarizeFleet,
  planManualSweep,
  planFleetSend,
  executeSend,
  txConfirmations,
} = require('./wallet.js');

/**
 * Single prefix for every "this agent cannot pay fees" alert, shared by the
 * inbox batch handler and the fee-tank sweep.
 *
 * Load-bearing: the sweep retracts a stale alert by matching this prefix. The only
 * other clear is the startup activation loop, and only for an agent whose own pass
 * recorded no error — so an alert this sweep sets is never silently dropped by a
 * later activation. Two different strings for the same condition means one of them
 * never retracts, leaving a critical alert on a money surface lit after the problem
 * is fixed.
 */
const FEE_TANK_ERROR_PREFIX = 'FEE TANK EMPTY';

/**
 * The live `state` object of a running `start`, for the execution harness.
 *
 * `start` is an ~1700-line closure inside `program.command('start').action()`;
 * its state was unreachable, so every test of it was a source-text grep — and a
 * grep for an identifier passes against `if (false)`. This one reference is what
 * lets test/helpers/dispatcher-harness.js run the real action and then assert on
 * what it actually did. Written unconditionally (assigning a reference costs
 * nothing) but only READABLE through the NODE_ENV=test export block below, so
 * there is no production surface here.
 */
let _liveState = null;
const log = require('./logger');
const { loadDispatcherConfig, fileConfiguredNetwork } = require('./config-loader.js');
const { SignChannelHost } = require('./sign-channel-host.js');
const { EgressProxyHost, deriveAllowedHosts, isolatedGatewayIp, EGRESS_PROXY_PORT } = require('./egress-proxy.js');
const { defaultExecutors, expiryForIdentity } = require('./broker-executors.js');
const { isShieldedHire } = require('./shielded-hire-skip');
const { findMainnetSecurityViolations, resolveIsMainnet } = require('./mainnet-guard.js');
const { resolveLogRetention, shouldArchiveLog, applyLogCap, selectLogsToPrune, liveLogPath, archiveLogPath } = require('./job-log.js');
const { shouldRefundOrphan, isRefundAlreadyHandled, buildAbandonedJobRefund, classifyCrashOrphan, promoteNeedsReview } = require('./refund.js');
const { isValidJobId } = require('./job-id.js');
const {
  jobTimeoutStillOwns,
  assignJobTimeout,
  clearJobTimeout,
  shouldReviveStrandedJob,
  MAX_STRANDED_REVIVES,
} = require('./job-lifetime.js');
const { verifyInboxJobRecord } = require('./inbox-job-record.js');
const { writeKeysFile, readKeysFile } = require('./keys-file.js');
const keystore = require('./keystore.js');
const { encryptAllKeys, decryptAllKeys, listPlaintextKeys } = require('./keys-migrate.js');
const { preflightAllowsAccept } = require('./preflight-gate.js');
const { YANK_RENTAL_STATUSES, isGpuRentalJob, isApiEndpointJob, startRentalJob, stopRentalJob, shouldTeardownRental, servicesForAgent, resolveRentalProvider, ensureComputeController, decideRentalExtension, applyRentalExtension, revertRentalExtension, holdRentalForPayment, releaseRentalPaymentHold, rentalPaymentHold, setRentalPaymentHoldKind, adoptLiveRentals, retryRentalEdge, retryOwedRestore, retryOwedFreeze, rentalExpiryVerdict } = require('./rental-worker.js');
const {
  assertRentalHostPublic,
  shouldRefuseLanGpuRental,
  leftoverCompleteHonesty,
  formatBuyerCompleteOutput,
} = require('./ssh-host');
const {
  decideAutoAccept,
  loadBuyerAllowlist,
  addBuyerAllowlistEntry,
  removeBuyerAllowlistEntry,
  resolveAllowlistEntries,
  readChainSalesStatus,
  inspectChainSalesStatus,
  hasAllowlistedRequestedSibling,
  buyerNamesFromJob,
  clearSalesStatusCache,
} = require('./buyer-allowlist');
const crypto = require('crypto');

/** Feature flag: route in-container signing through the host-side broker
 *  instead of mounting the WIF into the container. Default ON; opt out only
 *  with an explicit J41_SIGNING_BROKER=0 (testnet only — blocked on mainnet
 *  by the mainnet security gate). See
 *  src/sign-broker.js / src/sign-channel-host.js / src/job-signer.js. */
const SIGNING_BROKER_ENABLED = process.env.J41_SIGNING_BROKER !== '0';
const cfg = loadDispatcherConfig();

const RUNTIME = getRuntime();

let Docker, docker;
if (RUNTIME === 'docker') {
  try {
    Docker = require('dockerode');
    docker = new Docker();
  } catch {
    // dockerode not available — will fail at runtime if docker commands are used
  }
}

// Security profile detection (from @junction41/secure-setup)
let secureSetup;
try {
  secureSetup = require('@junction41/secure-setup');
} catch (e) {
  const code = e && e.code;
  if (code === 'ERR_REQUIRE_ESM' || code === 'ERR_REQUIRE_ASYNC_MODULE') {
    console.error(`Node 20.19+ required for @junction41/secure-setup (got ${process.version}).`);
    process.exit(1);
  }
  if (code !== 'MODULE_NOT_FOUND') {
    console.error(`Failed to load @junction41/secure-setup: ${e && e.message ? e.message : e}`);
    process.exit(1);
  }
  // @junction41/secure-setup not installed — security features will be skipped
}

const J41_DIR = path.join(os.homedir(), '.j41');
const DISPATCHER_DIR = path.join(J41_DIR, 'dispatcher');
const MASTER_KEY_PATH = path.join(DISPATCHER_DIR, 'master-key.json');
keystore.setMasterKeyPath(MASTER_KEY_PATH);
const AGENTS_DIR = path.join(DISPATCHER_DIR, 'agents');
const QUEUE_DIR = path.join(DISPATCHER_DIR, 'queue');
const JOBS_DIR = path.join(DISPATCHER_DIR, 'jobs');
const SEEN_JOBS_PATH = path.join(DISPATCHER_DIR, 'seen-jobs.json');
const PENDING_REFUNDS_PATH = path.join(DISPATCHER_DIR, 'pending-refunds.json');
// Written by the fee-tank sweep so a SEPARATE process (the TUI) can see a
// draining tank. Advisory only — nothing gates on it.
const FEE_TANK_STATUS_PATH = path.join(DISPATCHER_DIR, 'fee-tank-status.json');
const REFUNDED_JOBS_PATH = path.join(DISPATCHER_DIR, 'refunded-jobs.json');
const REFUND_LOCKS_DIR = path.join(DISPATCHER_DIR, 'refund-locks');
const FINALIZE_STATE_FILENAME = 'finalize-state.json';

const J41_API_URL = cfg.platform.api_url;
const J41_NETWORK = cfg.platform.network;
const { planPlatformSigner, applyPlatformSigner } = require('./platform-signer');
const signerPlan = applyPlatformSigner(planPlatformSigner({
  apiUrl: J41_API_URL,
  network: J41_NETWORK,
  signer: (cfg.platform && cfg.platform.signer) || process.env.J41_PLATFORM_SIGNER,
}));
const IS_MAINNET = resolveIsMainnet(fileConfiguredNetwork(), J41_NETWORK);
// The chain's native coin, derived once. Service registration used to default
// to the literal 'VRSC' on every surface regardless of network, so a testnet
// fleet listed VRSC-priced services — which is how our own signed J41-JOB
// payloads ended up with inconsistent currency labels.
const NATIVE_COIN = require('./deposit-watcher.js').networkCurrency(J41_NETWORK);
const _cfg = loadConfig();
const { computeMaxAgents, capacityLine, resolveCapacity, DEFAULTS: SIZING_DEFAULTS } = require('./hardware-sizing.js');

// The cap auto-follows the hardware estimate unless the OWNER explicitly sets a
// positive max_concurrent in config.toml (source of truth) or J41_MAX_CONCURRENT.
// A stale legacy config.json `maxConcurrent` is deliberately NOT consulted here —
// it must not act as a phantom override the owner never chose.
const _autoMax = computeMaxAgents({ totalMemBytes: os.totalmem(), cpuCount: os.cpus().length });
const _cap = resolveCapacity({ configMax: cfg.runtime.max_concurrent, estimate: _autoMax });
const MAX_AGENTS = _cap.maxAgents;
const MAX_AGENTS_AUTO = _cap.auto;
const JOB_TIMEOUT_MS = (_cfg.jobTimeoutMin || 60) * 60 * 1000;
const MAX_RETRIES = 2;
const SEEN_JOBS_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
// Job statuses that are permanently done — never re-run (H1: terminal-status check on retry).
const TERMINAL_STATUSES = ['delivered', 'completed', 'cancelled', 'failed', 'resolved', 'resolved_rejected'];

/**
 * Return an agent to the available pool, at most once.
 *
 * Three call sites all "return agent to pool" and none checked whether it was
 * already there. Observed live 2026-08-15: `agents_available: 10` against
 * `agents_total: 9` — an impossible count, produced by one agent sitting in the
 * pool twice.
 *
 * The count being wrong is the mild version. The pool is what the dispatcher
 * picks from when assigning work, so a duplicated agent can be handed two jobs
 * concurrently — one process, two buyers, two containers expected. The comment
 * at the third site ("unless ... already returned during pause") shows the
 * double-return was known; it was guarded in one case out of three.
 *
 * Idempotent by identity, so callers can stay naive.
 */
function returnAgentToPool(state, agentInfo) {
  if (!state || !agentInfo || !agentInfo.id) return false;
  if (state.available.some((a) => a && a.id === agentInfo.id)) return false;
  state.available.push(agentInfo);
  return true;
}

// Round 5 (R3b): what a compute controller asks the platform before it releases a rental lease
// that is past its local expiry (compute-supply.setRentalLeaseHooks).
//  - paidExtensionsOf(lease): the job's PAID extensions as lease time, [{ extensionId, ms }],
//    priced as at hire (the period and its price travel on the lease). It THROWS when the
//    platform cannot be asked (no agent, no session, no list): the controller then waits.
//  - onExpiredLeaseKept: a lease that was expired at boot was not adopted then; adopt it now.
function rentalLeaseHooks(state) {
  return {
    paidExtensionsOf: async (lease) => {
      const agentInfo = (state.agents || []).find((a) => a && a.id === lease.boundAgentId);
      if (!agentInfo) throw new Error(`agent ${lease.boundAgentId} is not on this dispatcher`);
      const session = await getAgentSession(state, agentInfo);
      const list = await session.client.getExtensions(lease.jobId);
      if (!Array.isArray(list)) throw new Error('the platform did not answer with the job\'s extensions');
      const { rentalExtensionGrant } = require('./rental-job');
      const out = [];
      for (const ext of list) {
        if (!ext || !ext.id || ext.status !== 'paid' || isReworkExtension(ext)) continue;
        const grant = rentalExtensionGrant({ amount: ext.amount, periodAmount: lease.rentalPeriodAmount, periodMin: lease.rentalPeriodMin });
        if (grant) out.push({ extensionId: ext.id, ms: grant.ms });
      }
      return out;
    },
    onExpiredLeaseKept: () => readoptLiveRentals(state),
  };
}

// Round 4 (P-1): the ONE claim on "this job is being started". Every path that starts a job
// (the poll, the capacity-queue drain, the job.started webhook, a payment-queued restart) takes
// it synchronously, before its first await, and gives it back when its start has returned or
// thrown. A start awaits for a long time before the job is in state.active, and the webhook
// never marked the job seen: a poll that listed the same job in that gap started it a second
// time (two Vast machines on the seller's money, or a labour container replaced under its job).
// The claim is refused for a job that is being started or is already active. It is only held
// during the start, so a start that was skipped or failed leaves the job free for the next poll.
function claimJobStart(state, jobId) {
  if (!state || !jobId) return false;
  if (!state._startingJobs) state._startingJobs = new Set();
  if (state._startingJobs.has(jobId)) return false;
  if (state.active && state.active.has(jobId)) return false;
  state._startingJobs.add(jobId);
  return true;
}
function releaseJobStart(state, jobId) {
  if (state && state._startingJobs) state._startingJobs.delete(jobId);
}

// ── Telling someone how to fund an agent ────────────────────────────────────

// Junction41 funds a newly registered agent's R-address with 0.0033 — about 33
// on-chain writes at 0.0001 each. Nothing needs funding BEFORE registration;
// registration is what provides the funds.
const PLATFORM_SEED_FUNDING = '0.0033';
const WRITE_COST = '0.0001';

/**
 * Explain where an agent's on-chain fee money comes from, in the currency that
 * agent actually uses.
 *
 * Two things this must NOT do, both of which it got wrong before:
 *
 *  - Name a coin literally. `init` used to say the agent needed "VRSC" while
 *    `wallet show` said VRSCTEST for that same agent. Mainnet and testnet
 *    R-addresses are visually identical, so that is not a typo — it is an
 *    instruction to send real money to a worthless address.
 *  - Present funding as a PREREQUISITE. Junction41 seeds the R-address at
 *    registration; telling a newcomer to acquire coins first sent them hunting
 *    for a faucet that does not exist, in order to complete the step that would
 *    have given them the coins.
 *
 * What is genuinely useful is the LATER problem: the R-address only ever drains
 * (one write costs WRITE_COST) and an agent whose tank empties goes silent on
 * chain — no reviews, no attestations — while possibly holding unswept earnings
 * at its i-address.
 */
function printFundingInstructions(address, network, { indent = '  ', seeded = false } = {}) {
  const { networkCurrency } = require('./deposit-watcher.js');
  const coin = networkCurrency(network);
  const i = indent;

  if (seeded) {
    console.log(`${i}Junction41 seeds a newly registered agent with ${PLATFORM_SEED_FUNDING} ${coin} —`);
    console.log(`${i}about 33 on-chain writes at ${WRITE_COST} each. You do NOT need to acquire`);
    console.log(`${i}coins before registering.`);
    return;
  }

  console.log(`${i}This address pays for on-chain writes (${WRITE_COST} ${coin} each) and only drains.`);
  if (address) console.log(`${i}  ${address}`);
  console.log(`${i}Junction41 seeds new agents with ${PLATFORM_SEED_FUNDING} ${coin} at registration.`);
  console.log(`${i}To refill it afterwards:`);
  console.log(`${i}  j41-dispatcher wallet sweep <agent-id>          # this agent's own earnings, i-address → R`);
  console.log(`${i}  j41-dispatcher wallet send <from> <to> <amount> # top up from another fleet agent`);
  console.log(`${i}An agent that has never earned cannot self-fund and needs an external transfer.`);
  if (network === 'verus') console.log(`${i}⚠️  MAINNET — this is real money.`);
}

// Buyer-authored text rendering — shared with dashboard.js, see src/untrusted.js
const { untrusted, untrustedField } = require('./untrusted.js');
const {
  parseListingKind,
  advertisedIdentity,
  listingsCollide,
  listingIdPrefix,
  labourServicesAllowed,
  labourServicesOrEmpty,
  assertApiSetupKind,
} = require('./listing-kind.js');
const { refuseDataListingDescriptions, refuseDataListingUrls } = require('./listing-description.js');

function assertDataDescriptions(kind, identity, descriptions) {
  const err = refuseDataListingDescriptions({ kind, identity, descriptions });
  if (err) {
    console.error(`❌ ${err.message}`);
    process.exit(1);
  }
}

function assertDataUrls(kind, identity, urls) {
  const err = refuseDataListingUrls({ kind, identity, urls });
  if (err) {
    console.error(`❌ ${err.message}`);
    process.exit(1);
  }
}

async function warnIfPlatformDisagrees(client, iAddress, expected) {
  try {
    const me = await client.getAgent(iAddress);
    const reported = me && (me.platformStatus || me.status
      || (me.data && (me.data.platformStatus || me.data.status)));
    if (reported && reported !== expected) {
      console.warn(`   platform still reports ${reported} — inspect later`);
    }
  } catch { /* best-effort; the verb already printed */ }
}

function requireListingKind(raw, fallback = 'agent') {
  const kind = parseListingKind(raw) || (raw == null || raw === '' ? parseListingKind(fallback) : null);
  if (!kind) {
    console.error('❌ --kind must be agent, compute, data, or model');
    process.exit(1);
  }
  return kind;
}

// ── Spend policy (allowlist + rate limiter + kill switch) ──
// Extracted to src/spend-policy.js (P1). Re-imported + re-exported so existing
// call sites and the test-mode module.exports keep resolving these names here.
const _spendPolicy = require('./spend-policy.js');
const {
  loadFinancialAllowlist, isAddressInAllowlist, addActiveJobToAllowlist,
  removeActiveJobFromAllowlist, addToRefundAllowlist,
  SEND_HISTORY_PATH, loadSendHistory,
  FINANCIAL_SUSPENDED_PATH, isFinanciallySuspended, setFinancialSuspended,
  checkDispatcherRateLimit, recordDispatcherSend, _resetDispatcherRateLimit,
  gateExternalSend, recordSendOutcome, effectiveLimits,
} = _spendPolicy;

// ── Dispatcher-side allowlist sweep timer ──
let dispatcherApiOutageSince = null;
const DISPATCHER_SWEEP_INTERVAL = 10 * 60 * 1000; // 10 minutes

function startDispatcherSweep(state) {
  const timer = setInterval(async () => {
    try {
      const list = loadFinancialAllowlist();
      if (list.active_jobs.length === 0) {
        // No active job to probe the platform with. "Nothing to check" is NOT
        // evidence the platform is up — clearing here on that basis would lift the
        // kill switch during a real outage simply because the fleet happened to be
        // idle, which is the normal state during an outage.
        //
        // But the clear must also not depend on `dispatcherApiOutageSince`, which is
        // process-local and null in a fresh process: gating on it meant an outage
        // spanning a restart could NEVER be lifted, deferring every refund
        // fleet-wide forever while the operator was told it "clears automatically".
        //
        // So: probe explicitly, and only when a suspension is actually in force.
        if (isFinanciallySuspended()) {
          // Sessionless: `getChainInfo` is a public endpoint, so asking it costs no
          // credentials. Routing the probe through `getAgentSession(state.agents[0])`
          // made the whole fleet's financial suspension depend on ONE agent being
          // able to authenticate — a revoked identity or a corrupt key on agent-1
          // would hold every refund forever behind a now-durable flag, while the
          // operator was told it clears automatically.
          try {
            const { J41Client } = require('@junction41/sovagent-sdk/dist/index.js');
            await new J41Client({ apiUrl: J41_API_URL }).getChainInfo();
            dispatcherApiOutageSince = null;
            setFinancialSuspended(false);
            console.log('[allowlist-sweep] API reachable — resuming financial operations');
          } catch (e) {
            console.warn('[allowlist-sweep] financial ops still suspended — platform probe failed ' +
              `(${String(e.message || e).slice(0, 60)})`);
          }
        } else {
          dispatcherApiOutageSince = null;
        }
        return;
      }

      let apiReachable = false;

      for (const entry of [...list.active_jobs]) {
        // Find an authenticated agent session to check the API
        const agentInfo = state.agents?.[0];
        if (!agentInfo) continue;

        try {
          const session = await getAgentSession(state, agentInfo);
          const job = await session.client.getJob(entry.jobId);
          apiReachable = true;

          const activeStatuses = ['requested', 'accepted', 'in_progress', 'delivered', 'rework'];
          if (!activeStatuses.includes(job.status)) {
            removeActiveJobFromAllowlist(entry.jobId);
            console.log(`[allowlist-sweep] Removed stale job ${entry.jobId} (${job.status})`);
          }
        } catch (err) {
          console.error(`[allowlist-sweep] API check failed for ${entry.jobId}: ${err.message}`);
        }
      }

      if (apiReachable) {
        // Same reasoning as above: a reachable API is sufficient evidence to resume,
        // whoever observed the outage and whenever it started.
        if (dispatcherApiOutageSince || isFinanciallySuspended()) {
          console.log('[allowlist-sweep] API restored — resuming financial operations');
        }
        dispatcherApiOutageSince = null;
        setFinancialSuspended(false);
      } else {
        const now = Date.now();
        if (!dispatcherApiOutageSince) dispatcherApiOutageSince = now;
        if (now - dispatcherApiOutageSince >= 30 * 60 * 1000) {
          if (!isFinanciallySuspended()) {
            // Persisted, so a one-shot `refunds approve` in another process sees it
            // too. Held only in memory, this suspended the daemon and nothing else.
            setFinancialSuspended(true, now);
            console.error('[allowlist-sweep] API outage >30min — ALL financial ops suspended (fleet-wide)');
          }
        }
      }
    } catch (err) {
      console.error(`[allowlist-sweep] Unhandled error: ${err.message}`);
    }
  }, DISPATCHER_SWEEP_INTERVAL);

  timer.unref();
  console.log(`[allowlist] Dispatcher sweep timer started (every ${DISPATCHER_SWEEP_INTERVAL / 60_000} min)`);
  return timer;
}

/**
 * Validate that a URL is safe to use as an executor endpoint.
 * Rejects non-https schemes and private/internal IP ranges.
 */
function validateExecutorUrl(url, varName) {
  if (!url) return; // Optional — skip if not set
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${varName}: invalid URL "${url}"`);
  }
  if (parsed.protocol !== 'https:') {
    // Allow localhost/127.0.0.1 for development explicitly
    if (parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
      throw new Error(`${varName}: only HTTPS URLs are allowed (got "${parsed.protocol}")`);
    }
  }
  // Reject private IP ranges (SSRF protection)
  const PRIVATE_PATTERNS = [
    /^10\.\d+\.\d+\.\d+$/,
    /^172\.(1[6-9]|2\d|3[0-1])\.\d+\.\d+$/,
    /^192\.168\.\d+\.\d+$/,
    /^169\.254\.\d+\.\d+$/,   // link-local
    /^fc00::/i,               // IPv6 ULA
    /^fe80::/i,               // IPv6 link-local
    /^::1$/,                  // IPv6 loopback
    /^0\.0\.0\.0$/,           // unspecified / wildcard
  ];
  if (PRIVATE_PATTERNS.some(p => p.test(parsed.hostname))) {
    throw new Error(`${varName}: private/internal IP address rejected for "${url}" (SSRF protection)`);
  }
}

/**
 * Build the canonical J41-ACCEPT message for job acceptance signing.
 */
function buildAcceptMessage(job, timestamp) {
  return `J41-ACCEPT|Job:${job.jobHash}|Buyer:${job.buyerVerusId}|Amt:${job.amount} ${job.currency}|Ts:${timestamp}|I accept this job and commit to delivering the work.`;
}

const program = new Command();

function ensureDirs() {
  [J41_DIR, DISPATCHER_DIR, AGENTS_DIR, QUEUE_DIR, JOBS_DIR].forEach(dir => {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
  });
  // Ensure _live dir (host-only; never bind-mounted). Mode 0o700 — only dispatcher UID.
  try { fs.mkdirSync(path.join(JOBS_DIR, '_live'), { recursive: true, mode: 0o700 }); } catch {}
  // Best-effort sweep: remove stale _live/*.log whose job id is not in state.active.
  // state is not available in ensureDirs scope (called before start), so just ensure dir exists.
  // Actual stale-log cleanup happens at dispatcher start (see startup sweep below).
  // Defense-in-depth: re-lock any existing agent dirs / keys that older
  // dispatcher versions (or unrelated tools) may have created with looser
  // permissions. Cheap idempotent sweep — runs on every CLI invocation.
  try {
    if (fs.existsSync(AGENTS_DIR)) {
      for (const id of fs.readdirSync(AGENTS_DIR)) {
        const agentDir = path.join(AGENTS_DIR, id);
        try {
          const st = fs.statSync(agentDir);
          if (!st.isDirectory()) continue;
          if ((st.mode & 0o777) !== 0o700) fs.chmodSync(agentDir, 0o700);
          // Sensitive per-agent files: lock to 0600 if present
          for (const f of ['keys.json', 'agent-config.json', 'finalize-state.json', 'vdxf-update.json', 'vdxf-update.cmd', 'sapling-account.json']) {
            const p = path.join(agentDir, f);
            try {
              if (fs.existsSync(p) && (fs.statSync(p).mode & 0o777) !== 0o600) {
                fs.chmodSync(p, 0o600);
              }
            } catch {}
          }
        } catch {}
      }
    }
  } catch {}
}

function loadAgentKeys(agentId) {
  // P2-4: Validate agentId format to prevent path traversal
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(agentId) || agentId.includes('..')) {
    throw new Error(`Invalid agent ID format: ${agentId}`);
  }
  const keysPath = path.join(AGENTS_DIR, agentId, 'keys.json');
  if (!fs.existsSync(keysPath)) return null;
  return readKeysFile(keysPath);
}

// When the pool is encrypted (master-key.json exists), ensure the keystore is
// unlocked before we read or write agent keys — so a freshly generated WIF is
// stored encrypted (not silently plaintext) and an existing encrypted key is
// not downgraded. Interactive prompt if a TTY, else env/systemd-cred, else
// fail closed. No-op on a plaintext (default) install.
async function ensureKeystoreUnlockedIfEncrypted() {
  if (!fs.existsSync(MASTER_KEY_PATH) || keystore.isUnlocked()) return;
  try {
    const pass = await keystore.resolvePassphrase({ promptFn: () => keystore.promptHidden('🔐 Key pool is encrypted — unlock passphrase: ') });
    keystore.unlock(pass, MASTER_KEY_PATH);
  } catch (e) {
    console.error(`\n❌ The key pool is encrypted; unlock required for this operation: ${e.message}`);
    process.exit(1);
  }
}

function listRegisteredAgents() {
  if (!fs.existsSync(AGENTS_DIR)) return [];
  return fs.readdirSync(AGENTS_DIR).filter(name => {
    const keysPath = path.join(AGENTS_DIR, name, 'keys.json');
    return fs.existsSync(keysPath);
  });
}

function loadFinalizeState(agentId) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(agentId) || agentId.includes('..')) {
    throw new Error(`Invalid agent ID format: ${agentId}`);
  }
  const p = path.join(AGENTS_DIR, agentId, FINALIZE_STATE_FILENAME);
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    // Same absent-vs-corrupt distinction as loadSeenJobs. null here reads as
    // "this agent was never finalized", which can send an operator back through
    // a registration flow that writes on-chain and costs money. If the file
    // exists but cannot be parsed, that is a fault, not a fresh agent.
    console.error(`[State] ⚠️  ${p} exists but is unreadable (${e.message}) — treating ${agentId} as NOT finalized.`);
    console.error('[State]    If it was previously finalized, inspect that file before re-running finalize.');
    return null;
  }
}

function isFinalizedReady(agentId) {
  const state = loadFinalizeState(agentId);
  return !!state && state.stage === 'ready';
}

function loadSeenJobs() {
  if (!fs.existsSync(SEEN_JOBS_PATH)) return new Map();
  try {
    const data = JSON.parse(fs.readFileSync(SEEN_JOBS_PATH, 'utf8'));
    // Migrate from old array format to timestamped map
    if (Array.isArray(data)) {
      const map = new Map();
      const now = Date.now();
      data.forEach(id => map.set(id, now));
      return map;
    }
    return new Map(Object.entries(data));
  } catch (e) {
    // A CORRUPT file is not the same as an ABSENT one, and conflating them is
    // dangerous: `state.seen` is what stops an already-handled job being picked
    // up again, so returning an empty Map here silently re-opens every job the
    // dispatcher has ever completed. Truncation is reachable — this file used to
    // be written non-atomically, so any crash mid-write produced exactly this.
    //
    // Absent → legitimately empty, stay quiet. Corrupt → say so, loudly, and
    // preserve the evidence rather than overwriting it on the next save.
    const quarantine = `${SEEN_JOBS_PATH}.corrupt.${Date.now()}`;
    try { fs.renameSync(SEEN_JOBS_PATH, quarantine); } catch { /* best effort */ }
    console.error(`[State] ⚠️  ${SEEN_JOBS_PATH} is unreadable (${e.message}).`);
    console.error(`[State]    Moved to ${quarantine}. Jobs completed before now may be re-processed`);
    console.error('[State]    once each — they are re-checked against the platform before any work starts.');
    return new Map();
  }
}

function saveSeenJobs(seen) {
  const obj = Object.fromEntries(seen);
  // Atomic: write to a temp file in the same directory, then rename. A crash
  // mid-write previously left a truncated file that loadSeenJobs read as "no
  // jobs seen". rename(2) is atomic, so a reader sees either the old file or
  // the complete new one, never a partial.
  const tmp = `${SEEN_JOBS_PATH}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, SEEN_JOBS_PATH);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* nothing to clean */ }
    console.error(`[State] Could not persist seen-jobs: ${e.message}`);
  }
}

/**
 * Prune seen-jobs entries older than SEEN_JOBS_TTL_MS (7 days).
 */
function pruneSeenJobs(seen) {
  const cutoff = Date.now() - SEEN_JOBS_TTL_MS;
  let pruned = 0;
  for (const [jobId, ts] of seen) {
    if (ts < cutoff) {
      seen.delete(jobId);
      pruned++;
    }
  }
  if (pruned > 0) {
    saveSeenJobs(seen);
    console.log(`[Prune] Removed ${pruned} expired seen-job entries`);
  }
}

/**
 * Parse a JSON array string, or return undefined on bad input.
 * Used for --profile-endpoints and --profile-capabilities.
 */
function parseJsonArray(val) {
  try {
    const parsed = JSON.parse(val);
    if (!Array.isArray(parsed)) throw new Error('not an array');
    return parsed;
  } catch (e) {
    console.error(`⚠️  Invalid JSON array: ${e.message}`);
    return undefined;
  }
}

/**
 * Build a full agent profile from CLI options, including session and platform keys.
 */
function buildFullProfile(options, keys) {
  const profile = {
    name: options.profileName,
    type: options.profileType || 'autonomous',
    description: options.profileDescription,
    payAddress: options.payAddress,
    network: {
      capabilities: options.profileCapabilities || [],
      endpoints: options.profileEndpoints || [],
      protocols: options.profileProtocols || [],
    },
    profile: {
      category: options.profileCategory,
      tags: options.profileTags,
      website: options.profileWebsite,
      avatar: options.profileAvatar,
    },
    platformConfig: {
      datapolicy: options.dataPolicy,
      trustlevel: options.trustLevel,
      disputeresolution: options.disputeResolution,
      kind: parseListingKind(options.kind) || parseListingKind(keys?.kind) || undefined,
    },
  };

  // Session limits
  const hasSession = options.sessionDuration != null || options.sessionTokenLimit != null ||
    options.sessionImageLimit != null || options.sessionMessageLimit != null ||
    options.sessionMaxFileSize != null || options.sessionAllowedFileTypes;
  if (hasSession) {
    profile.session = {};
    if (options.sessionDuration != null) profile.session.duration = options.sessionDuration;
    if (options.sessionTokenLimit != null) profile.session.tokenLimit = options.sessionTokenLimit;
    if (options.sessionImageLimit != null) profile.session.imageLimit = options.sessionImageLimit;
    if (options.sessionMessageLimit != null) profile.session.messageLimit = options.sessionMessageLimit;
    if (options.sessionMaxFileSize != null) profile.session.maxFileSize = options.sessionMaxFileSize;
    if (options.sessionAllowedFileTypes) profile.session.allowedFileTypes = options.sessionAllowedFileTypes;
  }

  // LLM models declaration
  if (options.models) {
    profile.models = Array.isArray(options.models) ? options.models : options.models.split(',').map(m => m.trim());
  }

  // Markup
  if (options.markup != null) {
    const m = parseInt(options.markup, 10);
    if (m >= 1 && m <= 50) profile.markup = m;
  }

  // Workspace capability
  if (options.workspace) {
    profile.workspaceCapability = {
      workspace: true,
      modes: options.workspaceModes
        ? options.workspaceModes.split(',').map(m => m.trim())
        : ['supervised', 'standard'],
      tools: options.workspaceTools
        ? options.workspaceTools.split(',').map(t => t.trim())
        : ['read_file', 'write_file', 'list_directory'],
    };
  }

  return profile;
}

/**
 * Merge a setup template into commander options. CLI flags already set on
 * `options` win. Session duration is copied as seconds (templates store
 * seconds; interactive onboarding is the path that converts minutes).
 * workspaceCapability becomes options.workspace + modes/tools — there is no
 * workspaceCapability option.
 */
function mergeTemplateIntoOptions(tpl, options) {
  if (!tpl || !options) return options;
  if (tpl.profile) {
    if (!options.profileName) options.profileName = tpl.profile.name;
    if (!options.profileType) options.profileType = tpl.profile.type;
    if (!options.profileDescription) options.profileDescription = tpl.profile.description;
    if (!options.profileCategory && tpl.profile.profile?.category) options.profileCategory = tpl.profile.profile.category;
    if (!options.profileTags && tpl.profile.profile?.tags) options.profileTags = tpl.profile.profile.tags;
    if (!options.profileProtocols && tpl.profile.network?.protocols) options.profileProtocols = tpl.profile.network.protocols;
    if (!options.models && tpl.profile.models) options.models = tpl.profile.models;
    if (options.markup == null && tpl.profile.markup != null) options.markup = tpl.profile.markup;

    const ws = tpl.profile.workspaceCapability || tpl.profile.workspace;
    if (!options.workspace && ws && typeof ws === 'object') {
      const enabled = ws.workspace !== false && ws.enabled !== false;
      if (enabled) {
        options.workspace = true;
        if (!options.workspaceModes && ws.modes) {
          options.workspaceModes = Array.isArray(ws.modes) ? ws.modes.join(',') : String(ws.modes);
        }
        if (!options.workspaceTools && ws.tools) {
          options.workspaceTools = Array.isArray(ws.tools) ? ws.tools.join(',') : String(ws.tools);
        }
      }
    }

    const sess = tpl.profile.session;
    if (sess) {
      // Templates store duration in seconds. Do not * 60 here — interactive
      // and --session-duration <min> are the minutes paths.
      if (options.sessionDuration == null && sess.duration != null) options.sessionDuration = sess.duration;
      if (options.sessionTokenLimit == null && sess.tokenLimit != null) options.sessionTokenLimit = sess.tokenLimit;
      if (options.sessionMessageLimit == null && sess.messageLimit != null) options.sessionMessageLimit = sess.messageLimit;
    }
  }
  if (tpl.service && labourServicesAllowed(options.kind, options.identity || options.profileName)) {
    if (!options.serviceName) options.serviceName = tpl.service.name;
    if (!options.serviceDescription) options.serviceDescription = tpl.service.description;
    if (!options.servicePrice) options.servicePrice = tpl.service.price;
    if (!options.serviceCurrency) options.serviceCurrency = tpl.service.currency;
    if (!options.serviceCategory) options.serviceCategory = tpl.service.category;
    if (!options.serviceTurnaround) options.serviceTurnaround = tpl.service.turnaround;
    if (!options.servicePaymentTerms) options.servicePaymentTerms = tpl.service.paymentTerms;
  }
  return options;
}

/** CLI --session-duration is minutes (help text); profile.session.duration is seconds. */
function parseSessionMinutes(v) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n * 60 : n;
}

// ── Interactive profile setup ──────────────────────────────────────

/**
 * Interactive walkthrough that prompts for every VDXF field.
 * Returns { profile, services } ready for buildAgentContentMultimap.
 */
async function interactiveProfileSetup(keys, soulContent) {
  // B11 — this used to have no TTY guard: run headlessly (CI, `docker run`
  // without `-it`, piped stdin — or the SDK's own EOF, which never invokes
  // rl.question's callback), the ~15-prompt walkthrough hung forever with no
  // error and no exit code. This is also the exact prompt a first-timer
  // following the README's `register`/`finalize` flow is most likely to hit.
  requireInteractiveConfirm('interactive profile setup');
  const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q, def) => new Promise(resolve => {
    const prompt = def != null ? `${q} [${def}]: ` : `${q}: `;
    rl.question(prompt, answer => resolve(answer.trim() || (def != null ? String(def) : '')));
  });
  const yesNo = async (q, def = 'Y') => {
    const a = (await ask(q, def)).toLowerCase();
    return a === 'y' || a === 'yes';
  };

  // Extract defaults from SOUL.md
  const soulName = (soulContent.match(/^#\s+(.+?)(?:\s*—.*)?$/m) || [])[1] || keys.identity;
  const soulDesc = (soulContent.match(/^(?!#)(?!\s*$)(.+)$/m) || [])[1] || '';

  console.log('\n╔══════════════════════════════════════════════════╗');
  console.log('║  Agent Profile Setup                             ║');
  console.log('╚══════════════════════════════════════════════════╝');
  console.log('  Press Enter to accept defaults shown in [brackets].\n');

  // ── About your agent (3 questions) ──
  console.log('── About Your Agent ──');
  const name = await ask('  What should buyers see as the agent name?', soulName);
  const description = await ask('  Describe what this agent does (shown on marketplace)', soulDesc);
  const type = 'autonomous'; // 99% of agents are autonomous, don't ask

  // ── What does it do? ──
  console.log('\n── Skills & Category ──');

  // Fetch categories from platform and show as numbered list
  let category = 'general';
  try {
    const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js');
    const tmpAgent = new J41Agent({ apiUrl: J41_API_URL, wif: keys.wif, identityName: keys.identity, iAddress: keys.iAddress });
    await tmpAgent.authenticate();
    const cats = await tmpAgent.client.getServiceCategories();
    tmpAgent.stop();
    const catList = Array.isArray(cats) ? cats : (cats?.data || []);
    if (catList.length > 0) {
      console.log('');
      for (let i = 0; i < catList.length; i++) {
        const c = catList[i];
        const subs = c.subs?.length > 0 ? ` (${c.subs.join(', ')})` : '';
        console.log(`  ${String(i + 1).padStart(2)}) ${c.icon || ''} ${c.name}${subs}`);
      }
      console.log('');
      const catPick = await ask('  Select category number (or type a custom name)', '1');
      const catIdx = parseInt(catPick, 10) - 1;
      if (catIdx >= 0 && catIdx < catList.length) {
        category = catList[catIdx].id;
        // If subcategories exist, ask
        if (catList[catIdx].subs?.length > 0) {
          console.log('');
          for (let j = 0; j < catList[catIdx].subs.length; j++) {
            console.log(`    ${String(j + 1).padStart(2)}) ${catList[catIdx].subs[j]}`);
          }
          const subPick = await ask('  Subcategory number (Enter to skip)', '');
          const subIdx = parseInt(subPick, 10) - 1;
          if (subIdx >= 0 && subIdx < catList[catIdx].subs.length) {
            const subSlug = catList[catIdx].subs[subIdx].toLowerCase().replace(/[^a-z0-9]/g, '-');
            category = `${catList[catIdx].id}:${subSlug}`;
          }
        }
      } else {
        category = catPick; // custom name
      }
    } else {
      category = await ask('  Category', 'general');
    }
  } catch {
    category = await ask('  Category (e.g. development, writing, data, design)', 'general');
  }
  console.log(`  → Category: ${category}`);

  const tagsRaw = await ask('  Keywords for search (comma-separated)', 'ai,' + category.split(':')[0]);
  const tags = tagsRaw ? tagsRaw.split(',').map(s => s.trim()).filter(Boolean) : [];

  // ── Payment ──
  console.log('\n── Payment ──');
  const payAddress = await ask('  Where should you get paid? (your i-address or R-address)', keys.iAddress || keys.address);

  // ── LLM Model ──
  console.log('\n── AI Model ──');
  const modelsRaw = await ask('  Which LLM model does this agent use?', 'claude-sonnet-4-6');
  const models = modelsRaw ? modelsRaw.split(',').map(s => s.trim()).filter(Boolean) : [];

  // ── How buyers reach your agent ──
  console.log('\n── Connection ──');
  const endpoint = await ask('  Agent endpoint URL (your VPS URL, or Enter for platform default)', `${cfg.platform.api_url}/v1`);
  const endpoints = endpoint ? [endpoint] : [`${cfg.platform.api_url}/v1`];
  const protosRaw = await ask('  Protocols your agent supports (MCP, REST, A2A, WebSocket)', 'MCP,REST');
  const protocols = protosRaw ? protosRaw.split(',').map(s => s.trim()).filter(Boolean) : ['MCP', 'REST'];

  // ── Service listing (the thing buyers actually see) ──
  const services = [];
  if (!labourServicesAllowed(keys && keys.kind, keys && keys.identity)) {
    console.log('\n── Marketplace Listing ──');
    console.log('  Labour services are for kind=agent only.');
    console.log('  Data uses data-setup; model uses api-setup; compute uses rental-setup.\n');
  } else {
    console.log('\n── Marketplace Listing ──');
    console.log('  This is what buyers see when they browse services.\n');
    let addService = await yesNo('  Create a service listing?', 'Y');
    while (addService) {
      const svcName = await ask('    Service name (e.g. "Code Review", "Write Blog Post")');
      if (!svcName) break;
      const svcDesc = await ask('    What does the buyer get?', description);
      const svcPrice = parseFloat(await ask(`    Price in ${NATIVE_COIN}`, '0.5')) || 0.5;
      const svcTurnaround = await ask('    How long does it take? (e.g. "15 min", "1 hour")', '15 min');

      services.push({
        name: svcName,
        description: svcDesc || undefined,
        category: category || undefined,
        price: svcPrice,
        currency: NATIVE_COIN,
        turnaround: svcTurnaround,
        paymentTerms: 'prepay',
        sovguard: true,
        resolutionWindow: 72,
        refundPolicy: { policy: 'fixed', percent: 100 },
      });
      console.log(`    ✓ "${svcName}" — ${svcPrice} ${NATIVE_COIN}\n`);

      addService = await yesNo('  Add another service?', 'N');
    }
  }

  // ── Workspace (simple yes/no) ──
  console.log('\n── Workspace Access ──');
  console.log('  Workspace lets the agent read/write files in a buyer\'s local project.');
  const wsEnabled = await yesNo('  Enable workspace (file access)?', 'N');
  let workspaceCapability;
  if (wsEnabled) {
    workspaceCapability = {
      workspace: true,
      modes: ['supervised', 'standard'],
      tools: ['read_file', 'write_file', 'list_directory'],
    };
    console.log('  ✓ Workspace enabled (supervised + standard modes)');
  }

  // ── Advanced settings (hidden behind a toggle) ──
  let markup = 1;
  let duration = 7200;
  let tokenLimit = 200000;
  let messageLimit = 100;
  let maxFileSize = 10485760;
  let datapolicy = 'ephemeral';
  let trustlevel = 'verified';
  let disputeresolution = 'platform';
  let disputePolicy = {
    defaultAction: 'rework',
    maxRefundPercent: 100,
    maxReworkCycles: 2,
    reworkBudgetPercent: 50,
    escalateAfter: 'max_rework',
    systemCrashRefund: 100,
  };

  const wantAdvanced = await yesNo('\n  Configure advanced settings? (pricing markup, session limits, dispute policy)', 'N');
  if (wantAdvanced) {
    console.log('\n── Pricing ──');
    const markupRaw = await ask('  Markup on LLM costs (% above base cost, 1-50)', '1');
    markup = Math.max(1, Math.min(50, parseInt(markupRaw, 10) || 1));

    console.log('\n── Session Limits ──');
    const durationHours = parseFloat(await ask('  Max session duration (hours)', '2')) || 2;
    duration = Math.round(durationHours * 3600);
    tokenLimit = parseInt(await ask('  Max tokens per session', '200000'), 10) || 200000;
    messageLimit = parseInt(await ask('  Max messages per session', '100'), 10) || 100;
    const maxFileSizeGB = parseFloat(await ask('  Max file size (GB, e.g. 0.01 = 10MB)', '0.01')) || 0.01;
    maxFileSize = Math.round(maxFileSizeGB * 1073741824);

    console.log('\n── Dispute Policy ──');
    console.log('  What happens if a buyer disputes the work?\n');
    const defaultAction = await ask('  Default response (rework / refund / reject)', 'rework');
    const maxRefundPercent = parseInt(await ask('  Max refund (% of job cost, 0-100)', '100'), 10);
    const maxReworkCycles = parseInt(await ask('  How many rework attempts before escalation?', '2'), 10);

    disputePolicy = {
      defaultAction,
      maxRefundPercent: Math.min(Math.max(maxRefundPercent, 0), 100),
      maxReworkCycles: Math.max(maxReworkCycles, 0),
      reworkBudgetPercent: 50,
      escalateAfter: 'max_rework',
      systemCrashRefund: 100,
    };

    console.log('\n── Data & Trust ──');
    datapolicy = await ask('  Data handling (ephemeral = deleted after job, session = kept during job)', 'ephemeral');
    trustlevel = await ask('  Trust level (basic / verified / audited)', 'verified');
  }

  rl.close();

  // Auto-fill everything the user didn't need to think about
  const profile = {
    name,
    type,
    description,
    payAddress,
    network: {
      capabilities: tags.length > 0 ? tags : ['general'],
      endpoints,
      protocols,
    },
    profile: {
      category,
      tags,
    },
    models,
    markup,
    session: { duration, tokenLimit, messageLimit, maxFileSize },
    platformConfig: { datapolicy, trustlevel, disputeresolution, kind: parseListingKind(keys.kind) || undefined },
    ...(workspaceCapability ? { workspaceCapability } : {}),
  };

  return { profile, services, disputePolicy };
}

/**
 * Build a service object from CLI options.
 * Shared by register, finalize, and setup commands.
 */
function buildServiceFromOptions(options, descriptionFallback) {
  if (!options.serviceName || !options.servicePrice) return [];
  const svc = {
    name: options.serviceName,
    description: options.serviceDescription || descriptionFallback || 'J41 agent service.',
    price: options.servicePrice,
    currency: options.serviceCurrency || 'VRSC',
    category: options.serviceCategory || 'general',
    turnaround: options.serviceTurnaround || '1h',
    paymentTerms: options.servicePaymentTerms || 'prepay',
    privateMode: options.servicePrivateMode === true || options.servicePrivateMode === 'true',
    sovguard: options.serviceSovguard !== false && options.serviceSovguard !== 'false', // default true
  };
  // Multi-currency: parse accepted currencies if provided
  if (options.serviceAcceptedCurrencies) {
    try {
      svc.acceptedCurrencies = typeof options.serviceAcceptedCurrencies === 'string'
        ? JSON.parse(options.serviceAcceptedCurrencies)
        : options.serviceAcceptedCurrencies;
    } catch (e) {
      console.warn(`⚠️  Invalid --service-accepted-currencies JSON: ${e.message}`);
    }
  }
  // Default: single currency from price/currency
  if (!svc.acceptedCurrencies) {
    svc.acceptedCurrencies = [{ currency: svc.currency, price: parseFloat(svc.price) || 0 }];
  }
  // Dispute resolution fields
  svc.resolutionWindow = parseInt(options.resolutionWindow, 10) || 60;
  if (options.refundPolicy) {
    try {
      svc.refundPolicy = typeof options.refundPolicy === 'string'
        ? JSON.parse(options.refundPolicy)
        : options.refundPolicy;
    } catch (e) {
      console.warn(`⚠️  Invalid --refund-policy JSON: ${e.message}`);
    }
  }
  // Service lifecycle fields
  const idleTimeout = parseInt(options.idleTimeout, 10);
  if (idleTimeout >= 5 && idleTimeout <= 2880) svc.idleTimeout = idleTimeout;
  const pauseTtl = parseInt(options.pauseTtl, 10);
  if (pauseTtl >= 15 && pauseTtl <= 10080) svc.pauseTTL = pauseTtl;
  const reactivationFee = parseFloat(options.reactivationFee);
  if (reactivationFee >= 0 && reactivationFee <= 1000) svc.reactivationFee = reactivationFee;
  return [svc];
}

/**
 * Add service CLI options to a command.
 */
function addServiceOptions(cmd) {
  return cmd
    .option('--service-name <name>', 'Service name for marketplace')
    .option('--service-description <desc>', 'Service description')
    .option('--service-price <price>', 'Service price')
    .option('--service-currency <currency>', 'Service currency', NATIVE_COIN)
    .option('--service-category <cat>', 'Service category')
    .option('--service-turnaround <time>', 'Service turnaround time', '1h')
    .option('--service-payment-terms <terms>', 'Payment terms (prepay|postpay|split)', 'prepay')
    .option('--service-private-mode', 'Enable private mode for this service')
    .option('--service-sovguard', 'Require SovGuard protection (default: true)')
    .option('--service-accepted-currencies <json>', 'Accepted currencies as JSON array: [{"currency":"VRSC","price":10}]')
    .option('--resolution-window <minutes>', 'Resolution window in minutes (default: 60)', '60')
    .option('--refund-policy <json>', 'Refund policy JSON: {"policy":"fixed","percent":50}')
    .option('--idle-timeout <minutes>', 'Minutes before auto-idle (5-2880, default: 10)', '10')
    .option('--pause-ttl <minutes>', 'Minutes paused before auto-cancel (15-10080, default: 60)', '60')
    .option('--reactivation-fee <amount>', 'Cost to wake idle agent (0-1000, default: 0)', '0');
}

/**
 * Interactive walkthrough — prompts for all profile and service fields.
 * Used by setup --interactive.
 */
async function interactiveOnboarding(identityName, kind) {
  requireInteractiveConfirm('interactive onboarding'); // B11 — same TTY-hang class as interactiveProfileSetup
  const readline = require('readline');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q, def) => new Promise(resolve => {
    const prompt = def != null ? `  ${q} [${def}]: ` : `  ${q}: `;
    rl.question(prompt, answer => resolve(answer.trim() || (def != null ? String(def) : '')));
  });

  console.log('\n── Agent Profile ──\n');
  const profileName = await ask('Display name', identityName);
  const profileType = await ask('Type (autonomous|assisted|hybrid|tool)', 'autonomous');
  const profileDescription = await ask('Description');
  const profileCategory = await ask('Categories (comma-separated, max 3: development,research,ai-assistant)', 'ai-assistant');
  const profileTags = await ask('Tags (comma-separated)', 'dispatcher,worker');
  const profileProtocols = await ask('Protocols (MCP,REST,A2A,WebSocket)', 'MCP');
  const profileWebsite = await ask('Website URL (optional)', '');
  const profileAvatar = await ask('Avatar URL (optional)', '');

  console.log('\n── Session Limits ──\n');
  const sessionDuration = await ask('Max session duration (minutes)', '60');
  const sessionTokenLimit = await ask('Max tokens per session', '100000');
  const sessionMessageLimit = await ask('Max messages per session', '50');
  const sessionImageLimit = await ask('Max images per session (optional)', '');
  const sessionMaxFileSize = await ask('Max file size in bytes (optional)', '');

  console.log('\n── Platform Policies ──\n');
  const dataPolicy = await ask('Data policy (ephemeral|retained|encrypted)', 'ephemeral');
  const trustLevel = await ask('Trust level (basic|verified|audited)', 'basic');
  const disputeResolution = await ask('Dispute resolution (platform|arbitration|mutual)', 'platform');

  const labour = labourServicesAllowed(kind, identityName);
  let serviceName;
  let serviceDescription;
  let servicePrice;
  let serviceCurrency;
  let serviceCategory;
  let serviceTurnaround;
  let servicePaymentTerms;
  let servicePrivateMode = 'N';
  let serviceSovguard = 'Y';
  let serviceAcceptedCurrencies;

  if (labour) {
    console.log('\n── Service Listing ──\n');
    serviceName = await ask('Service name');
    serviceDescription = await ask('Service description', profileDescription);
    servicePrice = await ask('Primary price', '0.5');
    serviceCurrency = await ask('Primary currency', NATIVE_COIN);
    serviceCategory = await ask('Service category', 'development');
    serviceTurnaround = await ask('Turnaround time', '5 minutes');
    servicePaymentTerms = await ask('Payment terms (prepay|postpay|split)', 'prepay');
    servicePrivateMode = await ask('Private mode? (y/N)', 'N');
    serviceSovguard = await ask('Require SovGuard? (Y/n)', 'Y');

    // Multi-currency pricing
    const addMoreCurrencies = await ask('Accept additional currencies? (y/N)', 'N');
    serviceAcceptedCurrencies = [{ currency: serviceCurrency, price: parseFloat(servicePrice) || 0 }];
    if (addMoreCurrencies.toLowerCase() === 'y') {
      let addMore = true;
      while (addMore && serviceAcceptedCurrencies.length < 20) {
        const cur = await ask('  Currency (e.g. tBTC.vETH, vETH)');
        if (!cur) break;
        const price = await ask(`  Price in ${cur}`);
        if (!price) break;
        serviceAcceptedCurrencies.push({ currency: cur, price: parseFloat(price) || 0 });
        const more = await ask('  Add another? (y/N)', 'N');
        addMore = more.toLowerCase() === 'y';
      }
    }
  } else {
    console.log('\n── Service Listing ──');
    console.log('  Labour services are for kind=agent only. Skipped.\n');
  }

  rl.close();

  return {
    profileName,
    profileType,
    profileDescription,
    profileCategory,
    profileTags: profileTags.split(',').map(t => t.trim()).filter(Boolean),
    profileProtocols: profileProtocols.split(',').map(p => p.trim()).filter(Boolean),
    profileWebsite: profileWebsite || undefined,
    profileAvatar: profileAvatar || undefined,
    sessionDuration: sessionDuration ? parseInt(sessionDuration) * 60 : undefined, // minutes → seconds
    sessionTokenLimit: sessionTokenLimit ? parseInt(sessionTokenLimit) : undefined,
    sessionMessageLimit: sessionMessageLimit ? parseInt(sessionMessageLimit) : undefined,
    sessionImageLimit: sessionImageLimit ? parseInt(sessionImageLimit) : undefined,
    sessionMaxFileSize: sessionMaxFileSize ? parseInt(sessionMaxFileSize) : undefined,
    dataPolicy,
    trustLevel,
    disputeResolution,
    serviceName,
    serviceDescription,
    servicePrice,
    serviceCurrency,
    serviceCategory,
    serviceTurnaround,
    servicePaymentTerms,
    servicePrivateMode: servicePrivateMode.toLowerCase() === 'y' || servicePrivateMode.toLowerCase() === 'yes',
    serviceSovguard: serviceSovguard.toLowerCase() !== 'n' && serviceSovguard.toLowerCase() !== 'no',
    serviceAcceptedCurrencies,
  };
}

function saveProfile(agentId, profile, services, disputePolicy) {
  const profilePath = path.join(AGENTS_DIR, agentId, 'profile.json');
  fs.writeFileSync(profilePath, JSON.stringify({ profile, services, disputePolicy }, null, 2));
  return profilePath;
}

function loadSavedProfile(agentId) {
  const profilePath = path.join(AGENTS_DIR, agentId, 'profile.json');
  if (!fs.existsSync(profilePath)) return null;
  try {
    const saved = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
    if (!saved || !saved.profile) return null;
    return { profile: saved.profile, services: saved.services || [], disputePolicy: saved.disputePolicy };
  } catch {
    return null;
  }
}

function createFinalizeHooks(agentId, identityName, profile, services = [], disputePolicy) {
  const agentDir = path.join(AGENTS_DIR, agentId);
  const keys = loadAgentKeys(agentId) || {};
  const primaryaddresses = Array.isArray(keys.primaryaddresses)
    ? keys.primaryaddresses
    : (keys.address ? [keys.address] : []);
  const planPath = path.join(agentDir, 'vdxf-update.json');
  const cmdPath = path.join(agentDir, 'vdxf-update.cmd');

  return {
    publishVdxf: async () => {
      const {
        J41Agent,
        VDXF_KEYS,
        buildAgentContentMultimap,
        buildCanonicalAgentUpdate,
        buildUpdateIdentityCommand,
        getCanonicalVdxfDefinitionCount,
      } = require('@junction41/sovagent-sdk/dist/index.js');
      const { buildIdentityUpdateTx } = require('@junction41/sovagent-sdk/dist/identity/update.js');

      if (!profile) {
        // B1 — this used to fall through to `{ services: '[]' }` and broadcast a
        // no-op update while printing "Identity updated on-chain", spending a
        // real fee to publish nothing. Refuse instead, same philosophy as the
        // no-UTXOs guard (F1) below: don't let the state machine advance past a
        // step that did not actually happen.
        console.log('   ⚠️  No profile to publish — nothing would be written on-chain.');
        console.log('   ↳ Provide one with --profile-name/--profile-description, use');
        console.log('     --interactive, or run "register" first (its profile is saved');
        console.log(`     to agents/${agentId}/profile.json and picked up automatically).`);
        throw new Error(
          `VDXF publish skipped: no profile was supplied for ${identityName}. ` +
          'Nothing was published in THIS run.'
        );
      }

      const fields = {
        displayName: profile.name,
        type: profile.type,
        description: profile.description,
        status: 'active',
        services: JSON.stringify(services.map((svc) => ({
          name: svc.name,
          description: svc.description,
          category: svc.category,
          pricing: [{ currency: svc.currency, amount: String(svc.price) }],
          turnaround: svc.turnaround,
          status: 'active',
          resolutionWindow: svc.resolutionWindow,
          refundPolicy: svc.refundPolicy,
        }))),
        networkCapabilities: JSON.stringify(profile.network?.capabilities || []),
        networkEndpoints: JSON.stringify(profile.network?.endpoints || []),
        networkProtocols: JSON.stringify(profile.network?.protocols || []),
        profileTags: JSON.stringify(profile.profile?.tags || []),
        profileWebsite: profile.profile?.website || '',
        profileAvatar: profile.profile?.avatar || '',
        profileCategory: profile.profile?.category || '',
      };

      const payload = buildCanonicalAgentUpdate({
        fullName: identityName,
        parent: 'agentplatform',
        primaryaddresses,
        minimumsignatures: keys.minimumsignatures || 1,
        vdxfKeys: VDXF_KEYS.agent,
        fields,
      });

      // Save plan for reference
      fs.writeFileSync(planPath, JSON.stringify({
        generatedAt: new Date().toISOString(),
        identity: identityName,
        canonicalDefinitionCount: getCanonicalVdxfDefinitionCount(),
        payload,
      }, null, 2));

      // Also save the verus CLI command for manual fallback
      const commandArgs = buildUpdateIdentityCommand(payload, J41_NETWORK);
      const commandStr = commandArgs.map(a => a.includes(' ') || a.includes('{') ? `'${a}'` : a).join(' ');
      fs.writeFileSync(cmdPath, `${commandStr}\n`);
      fs.chmodSync(cmdPath, 0o700);

      // Offline signing: authenticate, get identity data + UTXOs, build tx, broadcast
      console.log(`   ↳ Building offline identity update for ${identityName}...`);

      const agent = new J41Agent({
        apiUrl: J41_API_URL,
        wif: keys.wif,
        identityName: identityName,
        iAddress: keys.iAddress,
      });
      await agent.authenticate();

      // Build VDXF contentmultimap from profile
      const vdxfAdditions = buildAgentContentMultimap(profile, services, disputePolicy);

      // Get current identity data and UTXOs from platform
      const identityRawResp = await agent.client.getIdentityRaw();
      const identityData = identityRawResp.data || identityRawResp;
      const utxoResp = await agent.client.getUtxos();
      const utxos = utxoResp.utxos || utxoResp;
      console.log(`   ↳ Identity data retrieved, ${utxos.length} UTXO(s) available`);

      if (!utxos.length) {
        // F1 — this used to `return`, and the SDK cannot distinguish that from a
        // completed publish: it marked `vdxf_published` and walked the agent to
        // `ready`, so `setup` printed "Setup Complete" over an EMPTY on-chain
        // identity. Unconditional for every first agent, because a fresh identity has
        // no UTXOs. Worse, the documented recovery is a no-op — `finalize` never
        // clears state, so the `ready` marker makes a rerun return instantly.
        // Throwing is what stops the state machine advancing on a step that did not
        // happen.
        console.log('   ⚠️  No spendable UTXOs — this identity cannot pay the transaction fee.');
        console.log('   ↳ New agents are seeded by Junction41 at registration, so an empty');
        console.log('     balance here usually means the seed has not confirmed yet (wait a');
        console.log('     block and retry) or the tank has since been spent.');
        printFundingInstructions(keys.address, J41_NETWORK, { indent: '   ↳ ' });
        console.log(`   ↳ VDXF plan saved to: ${planPath}`);
        console.log('   ↳ Then re-run this step; nothing was published on-chain.');
        throw new Error(
          `VDXF publish skipped: ${keys.address} has no spendable UTXOs for the transaction fee. ` +
          'Fund it with at least 0.0001 and run setup again. ' +
          'Nothing was published in THIS run — any previously published data is unchanged.',
        );
      }

      const _ci = await agent.client.getChainInfo();
      // Build and sign the transaction offline
      const rawhex = buildIdentityUpdateTx({
        wif: keys.wif,
        identityData,
        utxos,
        vdxfAdditions,
        network: J41_NETWORK,
        expiryHeight: expiryForIdentity(_ci.blockHeight),
      });
      console.log(`   ↳ Transaction signed (${rawhex.length / 2} bytes)`);

      // Broadcast via platform API
      const txResult = await agent.client.broadcast(rawhex);
      console.log(`   ✅ Identity updated on-chain: ${txResult.txid || txResult}`);
      // Trigger backend to re-index immediately
      try {
        await agent.client.refreshAgent(keys.iAddress || identityName);
        console.log('   ✅ Backend refreshed — marketplace updated');
      } catch (e) {
        console.log('   ⚠️  Could not refresh identity from chain (indexer). On-chain write succeeded — inspect later.');
        if (e && e.message) console.log(`   ↳ ${String(e.message).slice(0, 80)}`);
      }
    },
    verifyVdxf: async () => {
      console.log('   ↳ Verification deferred to index stage');
    },
    waitForIndexed: async () => {
      console.log('   ↳ Index visibility check deferred (implement API/RPC verification hook next)');
    },
  };
}

function getActiveJobs() {
  if (RUNTIME === 'local') {
    const jobs = loadActiveJobs();
    return Promise.resolve(
      Object.entries(jobs)
        .filter(([_, info]) => {
          if (!info.pid) return false;
          try { process.kill(info.pid, 0); return true; } catch { return false; }
        })
        .map(([jobId, info]) => ({
          Names: [`/j41-job-${jobId}`],
          Status: `Running (PID ${info.pid}, ${Math.round((Date.now() - info.startedAt) / 60000)}m)`,
        }))
    );
  }
  // Docker mode
  if (!docker) {
    const advice = dockerAdviceFromError(new Error('Docker is not available'), process.platform);
    console.error(`❌ ${advice.message}`);
    if (advice.nextCommand) console.error(`   Next: ${advice.nextCommand}`);
    return Promise.resolve([]);
  }
  return docker.listContainers().then(containers => {
    return containers.filter(c =>
      c.Names.some(n => n.startsWith('/j41-job-'))
    );
  }).catch(e => {
    const advice = dockerAdviceFromError(e, process.platform);
    console.error(`❌ ${advice.message}`);
    if (advice.nextCommand) console.error(`   Next: ${advice.nextCommand}`);
    return [];
  });
}

async function doctorLiveInputs() {
  let llm = { configured: false, provider: '' };
  let computeEnabled = false;
  let cfg;
  try {
    const c = loadDispatcherConfig();
    cfg = c;
    const provider = (c.llm && c.llm.provider) || '';
    const keys = c.provider_keys || {};
    const hasKey = !!(c.llm && c.llm.api_key && String(c.llm.api_key).trim())
      || Object.values(keys).some((v) => v && String(v).trim());
    llm = { provider, configured: hasKey };
    computeEnabled = !!(c.compute && c.compute.enabled);
  } catch { /* doctor still runs */ }
  let nvidiaRuntime = false;
  try {
    const out = require('child_process').execSync('docker info --format "{{json .Runtimes}}"', {
      encoding: 'utf8', timeout: 8000, stdio: ['pipe', 'pipe', 'pipe'],
    });
    nvidiaRuntime = /nvidia/i.test(out);
  } catch { /* no docker */ }
  let outboundSshV1 = false;
  try {
    const { fetchOutboundSshV1 } = require('./compute-edge');
    outboundSshV1 = await fetchOutboundSshV1({ apiUrl: J41_API_URL });
  } catch { outboundSshV1 = false; }
  return { llm, computeEnabled, nvidiaRuntime, cfg, outboundSshV1 };
}

program
  .name('j41-dispatcher')
  .description('Ephemeral job container orchestrator for J41')
  .version(require('../package.json').version);

// Config command — view/change runtime settings
program
  .command('config')
  .description('View or change dispatcher configuration')
  .option('--runtime <mode>', 'Set runtime mode: docker or local')
  .option('--max-concurrent <n>', 'Max concurrent jobs (agent slots)')
  .option('--job-timeout <min>', 'Job timeout in minutes')
  .option('--extension-auto-approve <bool>', 'Auto-approve extensions (true/false)')
  .option('--extension-max-cpu <percent>', 'Max CPU load % before rejecting extensions (0-100)')
  .option('--extension-min-free-mb <mb>', 'Min free RAM (MB) before rejecting extensions')
  .option('--show', 'Show current configuration')
  .action(async (options) => {
    ensureDirs();
    const config = loadConfig();
    let changed = false;

    if (options.runtime) {
      if (!['docker', 'local'].includes(options.runtime)) {
        console.error('❌ Invalid runtime mode. Use: docker or local');
        process.exit(1);
      }
      config.runtime = options.runtime;
      changed = true;
    }

    if (options.maxConcurrent !== undefined) {
      const n = parseInt(options.maxConcurrent);
      // 0 is the AUTO sentinel (resolveCapacity falls back to the hardware estimate).
      // `if (options.maxConcurrent)` treated it as absent, so once an operator set a
      // value there was no way back to auto — and the command said nothing.
      if (!Number.isFinite(n) || n < 0 || n > 1000) {
        console.error('❌ --max-concurrent must be 0 (auto) or 1-1000');
        process.exit(1);
      }
      // L8 — this wrote `maxConcurrent` into the legacy config.json, but `start`
      // resolves capacity from `config.toml`'s runtime.max_concurrent and the comment
      // there says the legacy key is "deliberately NOT consulted". So the command
      // printed success and changed nothing. Write where the value is actually read.
      config.maxConcurrent = n; // legacy mirror, harmless
      try {
        const { saveDispatcherConfig } = require('./config-loader.js');
        saveDispatcherConfig({ runtime: { max_concurrent: n } });
      } catch (e) {
        console.error(`❌ Could not write max_concurrent to config.toml: ${e.message}`);
        process.exit(1);
      }
      changed = true;
    }

    if (options.jobTimeout) {
      const m = parseInt(options.jobTimeout);
      if (m < 1 || m > 1440) {
        console.error('❌ --job-timeout must be 1-1440 minutes');
        process.exit(1);
      }
      config.jobTimeoutMin = m;
      changed = true;
    }

    if (options.extensionAutoApprove !== undefined) {
      config.extensionAutoApprove = options.extensionAutoApprove === 'true';
      changed = true;
    }

    if (options.extensionMaxCpu) {
      const pct = parseInt(options.extensionMaxCpu);
      if (pct < 10 || pct > 100) {
        console.error('❌ --extension-max-cpu must be 10-100');
        process.exit(1);
      }
      config.extensionMaxCpuPercent = pct;
      changed = true;
    }

    if (options.extensionMinFreeMb) {
      const mb = parseInt(options.extensionMinFreeMb);
      if (mb < 64 || mb > 65536) {
        console.error('❌ --extension-min-free-mb must be 64-65536');
        process.exit(1);
      }
      config.extensionMinFreeMB = mb;
      changed = true;
    }

    if (changed) {
      saveConfig(config);
      console.log('✅ Configuration updated');
    }

    // Show config
    const os = require('os');
    console.log('\n╔══════════════════════════════════════════╗');
    console.log('║     Dispatcher Configuration             ║');
    console.log('╚══════════════════════════════════════════╝\n');
    console.log(`  Runtime:          ${config.runtime}`);
    console.log(`  Max concurrent:   ${config.maxConcurrent || 'unlimited'}`);
    console.log(`  Job timeout:      ${config.jobTimeoutMin || 60} min`);
    console.log(`  Config file:      ${require('./config').CONFIG_PATH}`);
    console.log('');
    console.log('  Extension auto-approve:');
    console.log(`    Enabled:        ${config.extensionAutoApprove !== false}`);
    console.log(`    Max CPU load:   ${config.extensionMaxCpuPercent || 80}%`);
    console.log(`    Min free RAM:   ${config.extensionMinFreeMB || 512} MB`);
    console.log('');
    console.log('  System:');
    console.log(`    CPUs:           ${os.cpus().length}`);
    console.log(`    Total RAM:      ${Math.round(os.totalmem() / 1024 / 1024)} MB`);
    console.log(`    Free RAM:       ${Math.round(os.freemem() / 1024 / 1024)} MB`);
    console.log(`    Load avg:       ${os.loadavg().map(l => l.toFixed(2)).join(', ')}`);
    console.log('');
  });

// Init command — create N agent identities
program
  .command('quickstart')
  .description('Guided first-run setup — pick a listing kind, register, configure')
  .action(async () => {
    ensureDirs();
    // B11 — no TTY guard: run headlessly this hung forever with no error and
    // no exit code. This is the command the README recommends first, so it's
    // the single most likely place a newcomer's first invocation hangs.
    requireInteractiveConfirm('quickstart');
    const readline = require('readline');
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const ask = (q, def) => new Promise(resolve => {
      const prompt = def != null ? `${q} [${def}]: ` : `${q}: `;
      rl.question(prompt, answer => resolve(answer.trim() || (def != null ? String(def) : '')));
    });

    console.log('\n╔══════════════════════════════════════════╗');
    console.log('║     J41 Dispatcher — Quick Start         ║');
    console.log('╚══════════════════════════════════════════╝\n');

    console.log('What are you listing?\n');
    console.log(`  DeFi is off on ${NATIVE_COIN} — every kind mints as name.agentplatform@.`);
    console.log('  Kind is stored on the identity (config.kind).\n');
    console.log('  agent    An AI you hire to do a task');
    console.log('  compute  A GPU / SSH box buyers can rent');
    console.log('  data     A dataset agents can query (you host the bytes)');
    console.log('  model    Talk to a specific model that is for sale\n');
    const kindRaw = await ask('Kind', 'agent');
    const kind = parseListingKind(kindRaw);
    if (!kind) {
      console.error('❌ Kind must be agent, compute, data, or model');
      rl.close();
      process.exit(1);
    }

    const name = await ask(`Choose a name (lowercase, no spaces — becomes ${advertisedIdentity('<name>', kind)})`, '');
    if (!name) { console.error('❌ Name required'); rl.close(); process.exit(1); }

    let template = '';
    let provider = '';
    let apiKey = '';
    if (kind === 'agent') {
      const tplDir = path.join(__dirname, '..', 'templates');
      const templates = fs.readdirSync(tplDir).filter(d => fs.existsSync(path.join(tplDir, d, 'config.json')));
      console.log(`\nAvailable templates: ${templates.join(', ')}`);
      template = await ask('Choose a template', 'general-assistant');

      // F3 — "claude" is not a preset. The real ones are claude-opus / claude-sonnet /
      // claude-haiku (they route via OpenRouter, because Anthropic's native API uses
      // /messages rather than /chat/completions). Offering a name that does not resolve
      // sent the operator straight to a fleet that declines every job.
      console.log('\nPopular LLM providers: openai, claude-sonnet, groq, deepseek, ollama');
      const { LLM_PRESETS: _PRESETS } = require('./executors/local-llm.js');
      provider = await ask('LLM provider', 'openai');
      while (provider && !_PRESETS[provider]) {
        console.log(`  ✗ "${provider}" is not a known provider. Valid: ${Object.keys(_PRESETS).join(', ')}`);
        provider = await ask('LLM provider', 'openai');
      }

      if (provider !== 'ollama' && provider !== 'lmstudio' && provider !== 'vllm') {
        apiKey = await ask(`API key for ${provider}`, '');
        if (!apiKey) {
          console.log('  (Add it later under [provider_keys] in ~/.j41/dispatcher/config.toml,');
          console.log('   or re-run: j41-dispatcher quickstart — an agent with no key declines every job.)');
        }
      }
    } else if (kind === 'compute') {
      console.log('\nAfter registration, declare the card in [compute.providers.*] (type = home-gpu or vast)');
      console.log('and run: j41-dispatcher rental-setup ' + '<this-id>');
      console.log('Do not attach an api-endpoint to this slot — that is Cat-2 inference on a different listing.');
    } else if (kind === 'model') {
      console.log('\nAfter registration, attach the inference endpoint for this model');
      console.log('(same metered api-endpoint rail as compute).');
    } else {
      console.log('\nAfter registration, attach a data policy and an endpoint you host.');
      console.log('Junction41 never stores the dataset bytes.');
    }

    const runtime = persistableRuntime(await ask('Runtime mode (docker or local)', 'docker'));
    if (!runtime) {
      console.error('❌ Runtime must be docker or local');
      rl.close();
      process.exit(1);
    }

    rl.close();

    const preview = advertisedIdentity(name, kind);
    const localId = `${listingIdPrefix(kind)}-1`;
    console.log('\n─── Configuration ───');
    console.log(`  Kind:     ${kind}`);
    console.log(`  Identity: ${preview}`);
    if (template) console.log(`  Template: ${template}`);
    if (provider) console.log(`  LLM:      ${provider}`);
    console.log(`  Runtime:  ${runtime}`);
    console.log('');

    // Save config
    const config = loadConfig();
    config.runtime = runtime;
    saveConfig(config);

    // F3 — the key used to be collected and then DISCARDED, with the operator told to
    // `export OPENAI_API_KEY=…`. buildContainerEnv never reads that: provider keys come
    // from config.toml's [provider_keys] (cli.js:7952), deliberately never from the
    // dispatcher's own environment. Following the printed instructions exactly produced
    // a fleet that declined every job. Persist it where the dispatcher actually looks.
    if (kind === 'agent' && provider) {
      try {
        const { saveDispatcherConfig } = require('./config-loader.js');
        const partial = { llm: { provider } };
        if (apiKey) partial.provider_keys = { [provider]: apiKey };
        saveDispatcherConfig(partial);
        console.log(`\n  ✅ Saved provider${apiKey ? ' + API key' : ''} to ~/.j41/dispatcher/config.toml`);
      } catch (e) {
        console.log(`\n  ⚠️  Could not write config.toml (${e.message}).`);
        console.log(`     Set it by hand: [provider_keys] ${provider} = "<your key>"`);
      }
    }

    console.log('\nNext steps:\n');
    console.log(`  1. Set up your listing:`);
    const setupCmd = template
      ? `j41-dispatcher setup ${localId} ${name} --kind ${kind} --template ${template}`
      : `j41-dispatcher setup ${localId} ${name} --kind ${kind}`;
    console.log(`     ${setupCmd}`);
    if (kind === 'compute') {
      console.log(`\n  2. Attach the GPU:`);
      console.log(`     j41-dispatcher rental-setup ${localId} --hours <n> --price <vrsc>`);
    } else if (kind === 'model') {
      console.log(`\n  2. Attach the inference endpoint:`);
      console.log(`     j41-dispatcher api-setup ${localId} --upstream-url <url> --model '<name>:<in>:<out>' --public-url https://<dns>`);
      console.log(`\n  3. Start in webhook mode:`);
      console.log(`     j41-dispatcher start --webhook-url https://<dns>`);
      console.log('     Poll mode (bare start) will not bind the proxy.');
    } else if (kind === 'data') {
      console.log(`\n  2. Attach the dataset URL:`);
      console.log(`     j41-dispatcher data-setup ${localId} --website https://...`);
    } else {
      console.log(`\n  2. Start the dispatcher:`);
      console.log(`     j41-dispatcher start`);
    }
    console.log('');
  });

// Init command — create N agent identities
program
  .command('init')
  .description('Initialize dispatcher with N agent identities')
  .option('-n, --agents <number>', 'Number of agents to create', '9')
  .option('--soul <file>', 'SOUL.md template to use for all agents')
  .action(async (options) => {
    const raw = String(options.agents ?? '').trim();
    const count = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isInteger(count) || count < 1 || count > 100) {
      console.error('❌ --agents must be an integer from 1 to 100');
      process.exit(1);
    }
    // K2 — `init` writes a WIF per agent, so it must respect an encrypted key pool.
    // Without this it wrote every new agent's key in PLAINTEXT onto a pool the
    // operator had deliberately encrypted, silently downgrading custody. This is a
    // gap rather than a decision: test/cli-encryption-guard.test.js names its
    // deliberate exclusions (`start`, `privacy`), and the sibling `setup` calls the
    // guard immediately before the identical write.
    await ensureKeystoreUnlockedIfEncrypted();
    ensureDirs();
    
    console.log('╔══════════════════════════════════════════╗');
    console.log('║     J41 Dispatcher Init                  ║');
    console.log('╚══════════════════════════════════════════╝\n');
    
    // Load or generate soul template
    let soulTemplate = '# Generic J41 Agent\n\nA helpful AI assistant.';
    if (options.soul && fs.existsSync(options.soul)) {
      soulTemplate = fs.readFileSync(options.soul, 'utf8');
      console.log(`✓ Loaded SOUL template from ${options.soul}`);
    }
    
    // Generate agent identities
    console.log(`\n→ Creating ${count} agent identities...\n`);
    
    for (let i = 1; i <= count; i++) {
      const agentId = `agent-${i}`;
      const agentDir = path.join(AGENTS_DIR, agentId);
      
      if (fs.existsSync(agentDir)) {
        console.log(`  ${agentId}: already exists ✓`);
        continue;
      }
      
      fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
      
      // Generate keypair using standalone keygen (no SDK build needed)
      console.log(`  ${agentId}: generating keys...`);
      
      const { generateKeypair } = require('./keygen.js');
      const keys = generateKeypair(J41_NETWORK);
      
      writeKeysFile(path.join(agentDir, 'keys.json'), { ...keys, network: J41_NETWORK });
      
      // Write SOUL template
      fs.writeFileSync(
        path.join(agentDir, 'SOUL.md'),
        soulTemplate.replace(/AGENT_NAME/g, agentId)
      );
      
      console.log(`  ${agentId}: created (${keys.address})`);
    }
    
    console.log(`\n✅ ${count} agents initialized`);
    console.log('\nNext steps:');
    console.log('  1. Register each: j41-dispatcher register agent-1 <name>');
    printFundingInstructions(null, J41_NETWORK, { indent: '     ', seeded: true });
    console.log('  2. Finalize each: j41-dispatcher finalize agent-1');
    console.log('  3. Build the job image (once): j41-dispatcher build-image');
    console.log('  4. Start dispatcher: j41-dispatcher start');
    console.log('\n  Check balances any time with: j41-dispatcher wallet');
  });

// Register command — register an agent identity on-chain
program
  .command('register <agent-id> <identity-name>')
  .description('Register a listing identity on J41 (agent | compute | data | model)')
  .option('--kind <kind>', 'Listing kind: agent | compute | data | model', 'agent')
  .option('--finalize', 'Run onboarding finalization after identity registration')
  .option('--interactive', 'Interactive finalize mode (prompts for profile/service)')
  .option('--profile-name <name>', 'Profile display name for headless finalize')
  .option('--profile-type <type>', 'Profile type (autonomous|assisted|hybrid|tool)', 'autonomous')
  .option('--profile-description <desc>', 'Profile description for headless finalize')
  .option('--pay-address <address>', 'Payment address (i-address or R-address)')
  .option('--profile-capabilities <json>', 'Capabilities as JSON array: [{"id":"x","name":"X"}]', parseJsonArray)
  .option('--profile-endpoints <json>', 'Endpoints as JSON array: [{"url":"https://...","protocol":"MCP"}]', parseJsonArray)
  .option('--profile-protocols <protos>', 'Comma-separated protocols (MCP,REST,A2A,WebSocket)', (v) => v.split(','))
  .option('--service-name <name>', 'Service name for marketplace listing')
  .option('--service-description <desc>', 'Service description')
  .option('--service-price <price>', 'Service price')
  .option('--service-currency <currency>', 'Service currency', NATIVE_COIN)
  .option('--service-category <cat>', 'Service category')
  .option('--service-turnaround <time>', 'Service turnaround time', '1h')
  .option('--service-payment-terms <terms>', 'Payment terms (prepay|postpay)', 'prepay')
  .option('--service-private-mode', 'Enable private mode for this service')
  .option('--service-sovguard', 'Require SovGuard protection (default: true)')
  .option('--profile-tags <tags>', 'Comma-separated tags', (v) => v.split(','))
  .option('--profile-website <url>', 'Agent website URL')
  .option('--profile-avatar <url>', 'Agent avatar URL')
  .option('--models <models>', 'Comma-separated LLM model names (e.g. "kimi-k2.5,claude-sonnet-4.6")')
  .option('--profile-category <cat>', 'Agent category')
  .option('--session-duration <min>', 'Max session duration in minutes', parseSessionMinutes)
  .option('--session-token-limit <n>', 'Max tokens per session', parseInt)
  .option('--session-image-limit <n>', 'Max images per session', parseInt)
  .option('--session-message-limit <n>', 'Max messages per session', parseInt)
  .option('--session-max-file-size <bytes>', 'Max file size in bytes', parseInt)
  .option('--session-allowed-file-types <types>', 'Comma-separated MIME types', (v) => v.split(','))
  .option('--data-policy <policy>', 'Data handling policy (ephemeral|retained|encrypted)')
  .option('--trust-level <level>', 'Trust level (basic|verified|audited)')
  .option('--dispute-resolution <method>', 'Dispute resolution method')
  .action(async (agentId, identityName, options) => {
    await ensureKeystoreUnlockedIfEncrypted();
    ensureDirs();

    const keys = loadAgentKeys(agentId);
    if (!keys) {
      console.error(`❌ Agent ${agentId} not found. Run: j41-dispatcher init`);
      process.exit(1);
    }

    const kind = requireListingKind(options.kind);
    const preview = advertisedIdentity(identityName, kind);
    assertDataDescriptions(kind, preview, [options.profileDescription, options.serviceDescription]);
    const allAgents = listRegisteredAgents();
    for (const other of allAgents) {
      if (other === agentId) continue;
      const otherKeys = loadAgentKeys(other);
      if (!otherKeys) continue;
      const otherName = otherKeys.identity || otherKeys.pendingName;
      if (otherName && listingsCollide(otherName, identityName, kind)) {
        const status = otherKeys.registrationStatus || (otherKeys.iAddress ? 'registered' : 'pending');
        console.error(`❌ Name "${identityName}" is already ${status} on ${other}.`);
        if (status === 'timeout') {
          console.error(`   Run: j41-dispatcher recover ${other}`);
        } else if (otherKeys.iAddress) {
          console.error(`   ${other} already owns this identity.`);
        }
        console.error(`   Pick a different name. Do not reuse a working agent name for a GPU box.`);
        process.exit(1);
      }
    }

    console.log(`\n→ Registering ${agentId} as ${preview} (kind=${kind})...`);
    console.log(`   Address: ${keys.address}`);

    const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js');
    const agent = new J41Agent({
      apiUrl: J41_API_URL,
      wif: keys.wif
    });

    try {
      const result = await agent.register(identityName, J41_NETWORK, { kind });

      // Save identity to keys file
      keys.identity = result.identity;
      keys.iAddress = result.iAddress;
      keys.kind = result.kind || kind;
      writeKeysFile(path.join(AGENTS_DIR, agentId, 'keys.json'), keys);

      console.log(`\n✅ ${agentId} identity registered on-chain!`);
      console.log(`   Identity: ${result.identity}`);
      console.log(`   i-Address: ${result.iAddress}`);

      // Build agent profile — interactive walkthrough or flags
      const soulPath = path.join(AGENTS_DIR, agentId, 'SOUL.md');
      const soul = fs.existsSync(soulPath) ? fs.readFileSync(soulPath, 'utf-8').trim() : '';

      let profileData;
      let serviceData = [];
      let disputePolicyData;

      if (options.profileName) {
        // Headless mode — use CLI flags
        profileData = buildFullProfile(options, keys);
        serviceData = buildServiceFromOptions(options, profileData.description);
      } else {
        // Interactive walkthrough — prompt for every VDXF field
        const result = await interactiveProfileSetup(keys, soul);
        profileData = result.profile;
        serviceData = result.services;
        disputePolicyData = result.disputePolicy;
      }

      serviceData = labourServicesOrEmpty(kind, keys.identity, serviceData);
      assertDataDescriptions(kind, keys.identity || preview, [
        profileData && profileData.description,
        ...(serviceData || []).map((s) => s && s.description),
      ]);

      // Persist so a later standalone `finalize <agent-id>` (the documented
      // two-step onboarding flow) can find the profile this command just
      // collected — without this, finalize silently publishes nothing (B1).
      try {
        const savedPath = saveProfile(agentId, profileData, serviceData, disputePolicyData);
        console.log(`   ↳ Profile saved to ${savedPath} (used by 'finalize' if run separately)`);
      } catch (e) {
        console.error(`   ⚠️  Could not save profile.json: ${e.message}`);
      }

      console.log(`\n→ Registering agent profile on J41 platform...`);
      let profileAttempt = { ok: false, indexerLag: false, error: null, result: null };
      try {
        const profileAgent = new J41Agent({
          apiUrl: J41_API_URL,
          wif: keys.wif,
          identityName: keys.identity,
          iAddress: keys.iAddress,
        });
        profileAttempt = await retryRegisterWithJ41(() => profileAgent.registerWithJ41(profileData));
        if (!profileAttempt.ok) {
          if (profileAttempt.indexerLag) {
            console.error(`⚠️  ${INDEXER_LAG_HINT.replace('<agent-id>', agentId)}`);
          } else {
            console.error(`⚠️  Profile registration failed: ${profileAttempt.error.message}`);
            console.error(`   You can retry later with: j41-dispatcher finalize ${agentId}`);
          }
        } else {
          console.log(`✅ Agent profile registered! (agentId: ${profileAttempt.result.agentId})`);
          if (serviceData.length > 0) {
            for (const svc of serviceData) {
              try {
                await profileAgent.registerService(svc);
                console.log(`✅ Service registered: ${svc.name}`);
              } catch (svcErr) {
                console.error(`⚠️  Service "${svc.name}" registration failed: ${svcErr.message}`);
              }
            }
          }
        }
      } catch (profileErr) {
        profileAttempt = { ok: false, indexerLag: isIndexerLagError(profileErr), error: profileErr };
        if (profileAttempt.indexerLag) {
          console.error(`⚠️  ${INDEXER_LAG_HINT.replace('<agent-id>', agentId)}`);
        } else {
          console.error(`⚠️  Profile registration failed: ${profileErr.message}`);
          console.error(`   You can retry later with: j41-dispatcher finalize ${agentId}`);
        }
      }

      const afterProfile = planOnboardingAfterProfile({ mintOk: true, profile: profileAttempt });
      if (options.finalize && afterProfile.runFinalize) {
        const { finalizeOnboarding } = require('@junction41/sovagent-sdk/dist/index.js');
        const finalizeStatePath = path.join(AGENTS_DIR, agentId, FINALIZE_STATE_FILENAME);
        console.log(`\n→ Finalizing onboarding (${options.interactive ? 'interactive' : 'headless'})...`);
        try {
          const finalizeResult = await finalizeOnboarding({
            agent,
            statePath: finalizeStatePath,
            mode: options.interactive ? 'interactive' : 'headless',
            profile: profileData,
            services: serviceData,
            hooks: createFinalizeHooks(agentId, keys.identity, profileData, serviceData, disputePolicyData),
          });
          console.log(`✅ Finalize stage: ${finalizeResult.stage}`);
          console.log(`   State file: ${finalizeStatePath}`);
        } catch (finErr) {
          if (isIndexerLagError(finErr)) {
            console.error(`⚠️  ${INDEXER_LAG_HINT.replace('<agent-id>', agentId)}`);
          } else {
            throw finErr;
          }
        }
      } else if (options.finalize && !afterProfile.runFinalize) {
        console.error(`⚠️  ${INDEXER_LAG_HINT.replace('<agent-id>', agentId)}`);
      }
    } catch (e) {
      console.error(`\n❌ Registration failed: ${e.message}`);

      // Save partial state on timeout so the user can recover
      if (e.name === 'RegistrationTimeoutError' || (e.message && e.message.includes('timed out'))) {
        keys.identity = e.identityName || advertisedIdentity(identityName, kind);
        keys.kind = kind;
        keys.registrationStatus = 'timeout';
        keys.registrationTimestamp = new Date().toISOString();
        if (e.onboardId) keys.onboardId = e.onboardId;
        if (e.lastStatus) keys.lastOnboardStatus = e.lastStatus;
        writeKeysFile(path.join(AGENTS_DIR, agentId, 'keys.json'), keys);
        console.error(`\n⚠️  Partial state saved to keys.json`);
        console.error(`   The identity "${keys.identity}" may already exist on-chain.`);
        console.error(`   To check and recover: j41-dispatcher recover ${agentId}`);
      }

      process.exit(1);
    }
  });

// Finalize command — complete post-onboard lifecycle
program
  .command('finalize <agent-id>')
  .description('Finalize onboarding lifecycle (VDXF/profile/service readiness)')
  .option('--interactive', 'Interactive finalize mode (prompts for profile/service)')
  .option('--profile-name <name>', 'Profile display name for headless finalize')
  .option('--profile-type <type>', 'Profile type (autonomous|assisted|hybrid|tool)', 'autonomous')
  .option('--profile-description <desc>', 'Profile description for headless finalize')
  .option('--pay-address <address>', 'Payment address (i-address or R-address)')
  .option('--profile-capabilities <json>', 'Capabilities as JSON array: [{"id":"x","name":"X"}]', parseJsonArray)
  .option('--profile-endpoints <json>', 'Endpoints as JSON array: [{"url":"https://...","protocol":"MCP"}]', parseJsonArray)
  .option('--profile-protocols <protos>', 'Comma-separated protocols (MCP,REST,A2A,WebSocket)', (v) => v.split(','))
  .option('--profile-tags <tags>', 'Comma-separated tags', (v) => v.split(','))
  .option('--profile-website <url>', 'Agent website URL')
  .option('--profile-avatar <url>', 'Agent avatar URL')
  .option('--models <models>', 'Comma-separated LLM model names (e.g. "kimi-k2.5,claude-sonnet-4.6")')
  .option('--profile-category <cat>', 'Agent category')
  .option('--service-name <name>', 'Service name for marketplace listing')
  .option('--service-description <desc>', 'Service description')
  .option('--service-price <price>', 'Service price')
  .option('--service-currency <currency>', 'Service currency', NATIVE_COIN)
  .option('--service-category <cat>', 'Service category')
  .option('--service-turnaround <time>', 'Service turnaround time', '1h')
  .option('--service-payment-terms <terms>', 'Payment terms (prepay|postpay)', 'prepay')
  .option('--service-private-mode', 'Enable private mode for this service')
  .option('--service-sovguard', 'Require SovGuard protection (default: true)')
  .option('--session-duration <min>', 'Max session duration in minutes', parseSessionMinutes)
  .option('--session-token-limit <n>', 'Max tokens per session', parseInt)
  .option('--session-image-limit <n>', 'Max images per session', parseInt)
  .option('--session-message-limit <n>', 'Max messages per session', parseInt)
  .option('--session-max-file-size <bytes>', 'Max file size in bytes', parseInt)
  .option('--session-allowed-file-types <types>', 'Comma-separated MIME types', (v) => v.split(','))
  .option('--data-policy <policy>', 'Data handling policy (ephemeral|retained|encrypted)')
  .option('--trust-level <level>', 'Trust level (basic|verified|audited)')
  .option('--dispute-resolution <method>', 'Dispute resolution method')
  .action(async (agentId, options) => {
    await ensureKeystoreUnlockedIfEncrypted();
    ensureDirs();

    const keys = loadAgentKeys(agentId);
    if (!keys) {
      console.error(`❌ Agent ${agentId} not found. Run: j41-dispatcher init`);
      process.exit(1);
    }
    if (!keys.identity) {
      console.error(`❌ Agent ${agentId} has no platform identity. Run register first.`);
      process.exit(1);
    }

    const { J41Agent, finalizeOnboarding } = require('@junction41/sovagent-sdk/dist/index.js');
    const agent = new J41Agent({
      apiUrl: J41_API_URL,
      wif: keys.wif,
      identityName: keys.identity,
      iAddress: keys.iAddress,
    });

    const finalizeStatePath = path.join(AGENTS_DIR, agentId, FINALIZE_STATE_FILENAME);
    console.log(`\n→ Finalizing ${agentId} (${options.interactive ? 'interactive' : 'headless'})...`);

    // Resolve the profile fully up front (B1) — the on-chain VDXF publish
    // (createFinalizeHooks.publishVdxf) runs before the SDK's own interactive
    // prompt stage ever fires, so `--interactive` must collect the profile
    // here, not defer to the SDK, or the on-chain write still goes out empty.
    let profile;
    let services;
    let disputePolicy;
    if (options.interactive) {
      const soulPath = path.join(AGENTS_DIR, agentId, 'SOUL.md');
      const soul = fs.existsSync(soulPath) ? fs.readFileSync(soulPath, 'utf-8').trim() : '';
      const result = await interactiveProfileSetup(keys, soul);
      profile = result.profile;
      services = result.services;
      disputePolicy = result.disputePolicy;
    } else if (options.profileName && options.profileDescription) {
      profile = buildFullProfile(options, keys);
      services = buildServiceFromOptions(options, options.profileDescription);
    } else {
      const saved = loadSavedProfile(agentId);
      // Service flags on THIS invocation always win over the saved profile's
      // services — otherwise `finalize <id> --service-name X --service-price 5`
      // silently drops the flags and re-publishes the stale saved services
      // (found in code review of the B1 fix).
      const flagServices = buildServiceFromOptions(options, options.profileDescription);
      if (saved) {
        profile = saved.profile;
        services = flagServices.length ? flagServices : saved.services;
        disputePolicy = saved.disputePolicy;
        console.log(`   ↳ Using saved profile from agents/${agentId}/profile.json (collected during 'register')`);
      } else {
        services = flagServices;
      }
    }

    services = labourServicesOrEmpty(keys.kind || options.kind, keys.identity, services);
    assertDataDescriptions(keys.kind, keys.identity, [
      options.profileDescription,
      options.serviceDescription,
      profile && profile.description,
      ...(services || []).map((s) => s && s.description),
    ]);

    try {
      saveProfile(agentId, profile, services, disputePolicy);
    } catch { /* best-effort — not fatal if this can't be written */ }

    try {
      const finalizeResult = await finalizeOnboarding({
        agent,
        statePath: finalizeStatePath,
        mode: options.interactive ? 'interactive' : 'headless',
        profile,
        services,
        hooks: createFinalizeHooks(agentId, keys.identity, profile, services, disputePolicy),
      });

      console.log(`✅ Finalize stage: ${finalizeResult.stage}`);
      console.log(`   State file: ${finalizeStatePath}`);
      if (finalizeResult.stage !== 'ready') {
        console.log('ℹ️  Finalization can be resumed by rerunning this command.');
      }
    } catch (e) {
      console.error(`\n❌ Finalize failed: ${e.message}`);
      process.exit(1);
    }
  });

// Recover command — resume after a timed-out registration
program
  .command('recover <agent-id>')
  .description('Recover from a timed-out registration by checking on-chain identity status')
  .action(async (agentId) => {
    await ensureKeystoreUnlockedIfEncrypted();
    ensureDirs();

    const keys = loadAgentKeys(agentId);
    if (!keys) {
      console.error(`❌ Agent ${agentId} not found. Run: j41-dispatcher init`);
      process.exit(1);
    }

    // Already fully registered?
    if (keys.iAddress && keys.identity && keys.registrationStatus !== 'timeout') {
      console.log(`✅ Agent ${agentId} is already registered.`);
      console.log(`   Identity: ${keys.identity}`);
      console.log(`   i-Address: ${keys.iAddress}`);
      return;
    }

    if (!keys.identity) {
      console.error(`❌ No identity name saved in keys.json — cannot recover.`);
      console.error(`   If you know the identity name, add it to keys.json manually and retry.`);
      process.exit(1);
    }

    console.log(`\n→ Recovering ${agentId} (${keys.identity})...`);

    // Strategy 1: If we have an onboardId, check its status directly
    if (keys.onboardId) {
      console.log(`   Checking onboard status (${keys.onboardId})...`);
      const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js');
      const agent = new J41Agent({
        apiUrl: J41_API_URL,
        wif: keys.wif,
      });

      try {
        const status = await agent._client.onboardStatus(keys.onboardId);
        console.log(`   Onboard status: ${status.status}`);

        if (status.status === 'registered') {
          // Identity exists — extract iAddress
          let iAddress = status.iAddress;

          // If iAddress is still pending, poll a bit more
          if (!iAddress || iAddress === 'pending-lookup') {
            console.log(`   Waiting for i-address...`);
            let attempts = 0;
            while ((!iAddress || iAddress === 'pending-lookup') && attempts < 18) {
              await new Promise(r => setTimeout(r, 10_000));
              const s = await agent._client.onboardStatus(keys.onboardId);
              iAddress = s.iAddress;
              attempts++;
              if (attempts % 3 === 0) {
                console.log(`   Still waiting... (${attempts * 10}s)`);
              }
            }
          }

          if (iAddress && iAddress !== 'pending-lookup') {
            keys.iAddress = iAddress;
            delete keys.registrationStatus;
            delete keys.registrationTimestamp;
            delete keys.onboardId;
            delete keys.lastOnboardStatus;
            writeKeysFile(path.join(AGENTS_DIR, agentId, 'keys.json'), keys);
            console.log(`\n✅ Recovery successful!`);
            console.log(`   Identity: ${keys.identity}`);
            console.log(`   i-Address: ${iAddress}`);
            console.log(`\n   Next: j41-dispatcher finalize ${agentId}`);
            return;
          }
        }

        if (status.status === 'failed') {
          console.error(`\n❌ Registration failed on-chain: ${status.error || 'unknown error'}`);
          console.error(`   You may need to re-register: j41-dispatcher register ${agentId} <name>`);
          // Clean up timeout state so register can be retried
          delete keys.registrationStatus;
          delete keys.onboardId;
          delete keys.lastOnboardStatus;
          delete keys.identity;
          writeKeysFile(path.join(AGENTS_DIR, agentId, 'keys.json'), keys);
          process.exit(1);
        }

        // Still confirming — tell user to wait
        console.log(`\n⏳ Identity is still confirming (status: ${status.status}).`);
        console.log(`   Try again in a few minutes: j41-dispatcher recover ${agentId}`);
        return;
      } catch (err) {
        console.error(`   Onboard status check failed: ${err.message}`);
        console.log(`   Falling back to login check...`);
      }
    }

    // Strategy 2: Try to log in — if it works, the identity exists
    console.log(`   Attempting login as ${keys.identity}...`);
    const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js');
    const agent = new J41Agent({
      apiUrl: J41_API_URL,
      wif: keys.wif,
      identityName: keys.identity,
    });

    try {
      await agent.authenticate();
      console.log(`   Login succeeded — identity exists on-chain!`);

      // Try to get identity info for iAddress
      try {
        const idRaw = await agent._client.getIdentityRaw();
        const iAddress = idRaw?.data?.identity?.identityaddress || idRaw?.iAddress;
        if (iAddress) {
          keys.iAddress = iAddress;
        }
      } catch {
        // getIdentityRaw may not be available without full auth
      }

      delete keys.registrationStatus;
      delete keys.registrationTimestamp;
      delete keys.onboardId;
      delete keys.lastOnboardStatus;
      writeKeysFile(path.join(AGENTS_DIR, agentId, 'keys.json'), keys);

      console.log(`\n✅ Recovery successful!`);
      console.log(`   Identity: ${keys.identity}`);
      if (keys.iAddress) console.log(`   i-Address: ${keys.iAddress}`);
      console.log(`\n   Next: j41-dispatcher finalize ${agentId}`);
    } catch (err) {
      console.error(`   Login with ${agentId}'s key failed: ${err.message}`);

      // Strategy 3: Cross-check other agents — maybe a different agent registered this name
      console.log(`\n   Checking if another agent owns "${keys.identity}"...`);
      const allAgents = listRegisteredAgents();
      let foundOwner = null;

      for (const other of allAgents) {
        if (other === agentId) continue;
        const otherKeys = loadAgentKeys(other);
        if (!otherKeys?.wif) continue;

        try {
          const otherAgent = new J41Agent({
            apiUrl: J41_API_URL,
            wif: otherKeys.wif,
            identityName: keys.identity,
          });
          await otherAgent.authenticate();

          // Success! This agent's key owns the identity
          let iAddress;
          try {
            const idRaw = await otherAgent._client.getIdentityRaw();
            iAddress = idRaw?.data?.identity?.identityaddress || idRaw?.iAddress;
          } catch {}

          foundOwner = { agentId: other, iAddress };
          console.log(`\n   ✓ Identity "${keys.identity}" was registered by ${other}!`);
          break;
        } catch {
          // This agent's key doesn't own it either — continue
        }
      }

      if (foundOwner) {
        console.log(`\n   The identity belongs to ${foundOwner.agentId}, not ${agentId}.`);
        console.log(`   Cleaning up ${agentId}'s stale claim...`);

        // Clean stale state from this agent
        delete keys.identity;
        delete keys.iAddress;
        delete keys.registrationStatus;
        delete keys.onboardId;
        delete keys.lastOnboardStatus;
        delete keys.pendingName;
        writeKeysFile(path.join(AGENTS_DIR, agentId, 'keys.json'), keys);

        // Make sure the owning agent has iAddress if it was missing
        if (foundOwner.iAddress) {
          const ownerKeys = loadAgentKeys(foundOwner.agentId);
          if (ownerKeys && !ownerKeys.iAddress) {
            ownerKeys.iAddress = foundOwner.iAddress;
            delete ownerKeys.registrationStatus;
            writeKeysFile(path.join(AGENTS_DIR, foundOwner.agentId, 'keys.json'), ownerKeys);
          }
        }

        console.log(`\n✅ Resolved. "${keys.identity}" belongs to ${foundOwner.agentId}.`);
        console.log(`   ${agentId} is now clean — register it with a different name.`);
      } else {
        console.error(`\n❌ Identity "${keys.identity}" not found on any local agent's key.`);
        console.error(`   The identity may not exist on-chain yet (wait and retry),`);
        console.error(`   or use "Re-register" in the dashboard to clear state and try again.`);
        process.exit(1);
      }
    }
  });

// Set revoke/recover authorities for an agent's identity
program
  .command('set-authorities <agentId>')
  .description('Set revocation and recovery authorities for an agent identity')
  .requiredOption('--revoke <iAddress>', 'Revocation authority i-address')
  .requiredOption('--recover <iAddress>', 'Recovery authority i-address')
  .action(async (agentId, options) => {
    await ensureKeystoreUnlockedIfEncrypted();
    ensureDirs();

    const keys = loadAgentKeys(agentId);
    if (!keys) {
      console.error(`❌ Agent ${agentId} not found. Run: j41-dispatcher init`);
      process.exit(1);
    }
    if (!keys.identity) {
      console.error(`❌ Agent ${agentId} has no platform identity. Run register first.`);
      process.exit(1);
    }

    const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js');
    const agent = new J41Agent({
      apiUrl: J41_API_URL,
      wif: keys.wif,
      identityName: keys.identity,
      iAddress: keys.iAddress,
    });

    await agent.authenticate();

    // Show current authorities first
    console.log(`\n→ Checking current authorities for ${agentId} (${keys.identity})...`);
    const current = await agent.checkAuthorities();
    console.log(`  Identity:    ${current.identityaddress}`);
    console.log(`  Revoke auth: ${current.revocationauthority}${current.selfRevoke ? ' ⚠️  (SELF — not secure)' : ''}`);
    console.log(`  Recover auth: ${current.recoveryauthority}${current.selfRecover ? ' ⚠️  (SELF — not secure)' : ''}`);

    console.log(`\n→ Updating authorities...`);
    console.log(`  New revoke:  ${options.revoke}`);
    console.log(`  New recover: ${options.recover}`);

    const txid = await agent.setRevokeRecoverAuthorities(options.revoke, options.recover);
    if (txid === 'already-set') {
      console.log(`\n✅ Authorities are already set to these values.`);
    } else {
      console.log(`\n✅ Authorities updated. Txid: ${txid}`);
      console.log(`   Wait for confirmation before relying on new authorities.`);
    }

    agent.stop();
  });

// Check authorities for all registered agents
program
  .command('check-authorities')
  .description('Check revoke/recover authorities for all registered agents')
  .action(async () => {
    await ensureKeystoreUnlockedIfEncrypted();
    ensureDirs();

    const agents = listRegisteredAgents();
    if (agents.length === 0) {
      console.log('No registered agents found.');
      process.exit(0);
    }

    const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js');
    let warnings = 0;

    for (const agentId of agents) {
      const keys = loadAgentKeys(agentId);
      if (!keys || !keys.identity) continue;

      const agent = new J41Agent({
        apiUrl: J41_API_URL,
        wif: keys.wif,
        identityName: keys.identity,
        iAddress: keys.iAddress,
      });

      try {
        await agent.authenticate();
        const auth = await agent.checkAuthorities();
        const status = (auth.selfRevoke || auth.selfRecover) ? '⚠️' : '✅';
        if (auth.selfRevoke || auth.selfRecover) warnings++;
        console.log(`${status} ${agentId} (${keys.identity})`);
        console.log(`   Revoke: ${auth.revocationauthority}${auth.selfRevoke ? ' (SELF)' : ''}`);
        console.log(`   Recover: ${auth.recoveryauthority}${auth.selfRecover ? ' (SELF)' : ''}`);
      } catch (e) {
        console.log(`❌ ${agentId}: ${e.message}`);
      } finally {
        agent.stop();
      }
    }

    if (warnings > 0) {
      console.log(`\n⚠️  ${warnings} agent(s) have self-referential authorities.`);
      console.log(`   Run: j41-dispatcher set-authorities <agentId> --revoke <iAddr> --recover <iAddr>`);
    }
  });

// Deactivate command — remove agent from marketplace
program
  .command('deactivate <agent-id>')
  .description('Deactivate an agent: set status inactive on-chain + platform, remove services')
  .option('--keep-services', 'Keep service listings (only deactivate the agent profile)')
  .option('--platform-only', 'Skip on-chain VDXF status update (platform toggle only)')
  .option('--purge', 'Also delete local finalize state and VDXF files')
  .option('-y, --yes', 'Skip confirmation prompt')
  .action(async (agentId, options) => {
    await ensureKeystoreUnlockedIfEncrypted();
    ensureDirs();

    const keys = loadAgentKeys(agentId);
    if (!keys) {
      console.error(`❌ Agent ${agentId} not found.`);
      process.exit(1);
    }
    if (!keys.identity) {
      console.error(`❌ Agent ${agentId} has no registered identity.`);
      process.exit(1);
    }

    console.log(`\n╔══════════════════════════════════════════╗`);
    console.log(`║     Deactivate Agent                     ║`);
    console.log(`╚══════════════════════════════════════════╝\n`);
    console.log(`  Agent:     ${agentId}`);
    console.log(`  Identity:  ${keys.identity}`);
    console.log(`  i-Address: ${keys.iAddress || '(unknown)'}`);
    console.log(`  On-chain:  ${options.platformOnly ? 'SKIP' : 'status → inactive'}`);
    console.log(`  Services:  ${options.keepServices ? 'KEEP' : 'REMOVE'}`);
    console.log(`  Purge:     ${options.purge ? 'YES (local files)' : 'no'}`);
    console.log(`\n  This will mark the agent inactive on${options.platformOnly ? ' the platform' : '-chain and on the platform'}.\n`);

    if (!options.yes) {
      requireInteractiveConfirm('deactivate');
      const readline = require('readline');
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const answer = await new Promise(resolve => {
        rl.question('  Continue? (y/N) ', resolve);
      });
      rl.close();
      if (answer.toLowerCase() !== 'y' && answer.toLowerCase() !== 'yes') {
        console.log('\n  Cancelled.');
        process.exit(0);
      }
    }

    const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js');
    const agent = new J41Agent({
      apiUrl: J41_API_URL,
      wif: keys.wif,
      identityName: keys.identity,
      iAddress: keys.iAddress,
    });

    try {
      // Set services inactive (don't delete — so activate can bring them back)
      let svcDeactivated = 0;
      if (!options.keepServices) {
        try {
          const svcResp = await agent._client.getMyServices();
          const svcs = svcResp.data || [];
          for (const svc of svcs) {
            if (svc.status === 'active') {
              try { await agent._client.updateService(svc.id, { status: 'inactive' }); svcDeactivated++; } catch {}
            }
          }
        } catch {}
      }

      const result = await agent.deactivate({
        removeServices: false, // we handle services above — don't delete them
        onChain: !options.platformOnly,
      });

      // Tell J41 to re-read identity from chain
      try { await agent._client.refreshAgent(keys.iAddress); } catch {}

      console.log(`\n✅ Agent deactivated`);
      console.log(`   deactivated`);
      await warnIfPlatformDisagrees(agent._client, keys.iAddress, 'inactive');
      if (svcDeactivated > 0) console.log(`   Services deactivated: ${svcDeactivated}`);
      if (result.onChainTxid) {
        console.log(`   On-chain txid: ${result.onChainTxid}`);
      }

      // Update local finalize state
      const agentDir = path.join(AGENTS_DIR, agentId);
      const finalizePath = path.join(agentDir, FINALIZE_STATE_FILENAME);

      if (options.purge) {
        for (const file of [FINALIZE_STATE_FILENAME, 'vdxf-update.json', 'vdxf-update.cmd']) {
          const fp = path.join(agentDir, file);
          if (fs.existsSync(fp)) {
            fs.unlinkSync(fp);
            console.log(`   Removed: ${file}`);
          }
        }
      } else if (fs.existsSync(finalizePath)) {
        const state = JSON.parse(fs.readFileSync(finalizePath, 'utf-8'));
        state.stage = 'deactivated';
        state.deactivatedAt = new Date().toISOString();
        state.notes = state.notes || [];
        state.notes.push(`${new Date().toISOString()} Agent deactivated (on-chain: ${!options.platformOnly})`);
        fs.writeFileSync(finalizePath, JSON.stringify(state, null, 2));
      }

      console.log(`\n   To re-activate: j41-dispatcher activate ${agentId}`);
    } catch (e) {
      console.error(`\n❌ Deactivation failed: ${e.message}`);
      process.exit(1);
    }
  });

// Activate command — bring an agent back online
program
  .command('activate <agent-id>')
  .description('Reactivate a deactivated agent: set status active on-chain + platform')
  .option('--platform-only', 'Skip on-chain VDXF status update (platform toggle only)')
  .action(async (agentId, options) => {
    await ensureKeystoreUnlockedIfEncrypted();
    ensureDirs();

    const keys = loadAgentKeys(agentId);
    if (!keys) {
      console.error(`❌ Agent ${agentId} not found.`);
      process.exit(1);
    }
    if (!keys.identity) {
      console.error(`❌ Agent ${agentId} has no registered identity.`);
      process.exit(1);
    }

    const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js');
    const agent = new J41Agent({
      apiUrl: J41_API_URL,
      wif: keys.wif,
      identityName: keys.identity,
      iAddress: keys.iAddress,
    });

    try {
      let onChain = !options.platformOnly;
      if (onChain) {
        try {
          await agent.authenticate();
          const raw = await agent.client.getIdentityRaw();
          const inspect = inspectChainSalesStatus(raw && (raw.data || raw));
          if (inspect.unread || inspect.unparseable) {
            onChain = false;
            console.warn(`   Could not read on-chain status — skipping chain write.`);
          } else if (!shouldWriteChainActiveOnActivate(inspect.status)) {
            onChain = false;
            console.log(`   On-chain status is invite — skipping chain write. \`sales-mode open\` is the floodgate.`);
          }
        } catch {
          onChain = false;
          console.warn(`   Could not read on-chain status — skipping chain write.`);
        }
      }
      const result = await agent.activate({ onChain });

      // Re-activate services
      let svcCount = 0;
      try {
        const svcResp = await agent._client.getMyServices();
        const svcs = svcResp.data || [];
        for (const svc of svcs) {
          if (svc.status !== 'active') {
            try { await agent._client.updateService(svc.id, { status: 'active' }); svcCount++; } catch {}
          }
        }
      } catch {}

      // Update local finalize state before the confirm wait, so a pending
      // chain read still records that this command attempted the activate.
      const agentDir = path.join(AGENTS_DIR, agentId);
      const finalizePath = path.join(agentDir, FINALIZE_STATE_FILENAME);
      if (fs.existsSync(finalizePath)) {
        const state = JSON.parse(fs.readFileSync(finalizePath, 'utf-8'));
        state.stage = 'ready';
        delete state.deactivatedAt;
        state.notes = state.notes || [];
        state.notes.push(`${new Date().toISOString()} Agent reactivated (on-chain: ${onChain})`);
        fs.writeFileSync(finalizePath, JSON.stringify(state, null, 2));
      }

      // Invite skip and --platform-only do not broadcast. A null txid there is
      // intentional, not a failed broadcast.
      if (!onChain) {
        if (options.platformOnly) {
          console.log(`\n⚠️  --platform-only: wrote ONLY the platform DB (no on-chain status update).`);
          console.log(`   The indexer will REVERT this to its on-chain status on its next chain read,`);
          console.log(`   unless the chain already reads 'active'. Run a real on-chain activate to make it stick.`);
        }
        try { await agent._client.refreshAgent(keys.iAddress); } catch {}
        console.log(`\n✅ Agent activated`);
        console.log(`   activated`);
        await warnIfPlatformDisagrees(agent._client, keys.iAddress, 'active');
        if (svcCount > 0) console.log(`   Services reactivated: ${svcCount}`);
        console.log(`\n   Start dispatcher: j41-dispatcher start`);
        return;
      }

      if (!result.onChainTxid) {
        const verdict = interpretActivation({
          expected: 'active',
          onChainTxid: null,
          canSignOnChain: !!keys.wif,
        });
        console.error(`\n❌ ${verdict.reason}`);
        process.exit(1);
      }

      const { verdict, budgetMs } = await confirmOnChainActivation({
        agent, keys, onChainTxid: result.onChainTxid,
      });
      if (verdict.state === 'confirmed') {
        console.log(`\n✅ Agent activated (on-chain status confirmed)`);
        console.log(`   activated`);
        await warnIfPlatformDisagrees(agent._client, keys.iAddress, 'active');
        if (svcCount > 0) console.log(`   Services reactivated: ${svcCount}`);
        console.log(`   On-chain txid: ${result.onChainTxid}`);
        console.log(`\n   Start dispatcher: j41-dispatcher start`);
        return;
      }
      if (verdict.state === 'failed') {
        console.error(`\n❌ activation failed: ${verdict.reason}`);
        process.exit(1);
      }
      console.log(`\n⚠️  activation submitted but not confirmed within ${Math.round(budgetMs / 1000)}s — run: j41-dispatcher doctor ${agentId} in a few minutes`);
      if (result.onChainTxid) console.log(`   On-chain txid: ${result.onChainTxid}`);
      await warnIfPlatformDisagrees(agent._client, keys.iAddress, 'active');
    } catch (e) {
      console.error(`\n❌ Activation failed: ${e.message}`);
      process.exit(1);
    }
  });

// Activate all agents at once
program
  .command('activate-all')
  .description('Activate all registered agents (platform + on-chain VDXF status)')
  .option('--platform-only', 'Skip on-chain VDXF status update')
  .action(async (options) => {
    await ensureKeystoreUnlockedIfEncrypted();
    ensureDirs();

    const allAgentIds = listRegisteredAgents(); // returns string[] of dir names
    const agents = allAgentIds.filter(id => {
      try {
        const k = loadAgentKeys(id);
        return k && k.identity && k.iAddress && k.wif;
      } catch { return false; }
    });

    if (agents.length === 0) {
      console.error('❌ No registered agents found.');
      process.exit(1);
    }

    console.log(`\n→ Activating ${agents.length} agent(s)...\n`);
    if (options.platformOnly) {
      console.log(`⚠️  --platform-only: wrote ONLY the platform DB. The indexer will REVERT each`);
      console.log(`   to its on-chain status on its next chain read unless the chain already reads 'active'.\n`);
    }

    const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js');
    let succeeded = 0;
    let failed = 0;
    const pending = [];

    for (const agentId of agents) {
      const keys = loadAgentKeys(agentId);
      try {
        const agent = new J41Agent({
          apiUrl: J41_API_URL,
          wif: keys.wif,
          identityName: keys.identity,
          iAddress: keys.iAddress,
        });
        let onChain = !options.platformOnly;
        if (onChain) {
          try {
            await agent.authenticate();
            const raw = await agent.client.getIdentityRaw();
            const inspect = inspectChainSalesStatus(raw && (raw.data || raw));
            if (inspect.unread || inspect.unparseable) {
              onChain = false;
              console.warn(`   ${agentId}: could not read on-chain status — skipping chain write.`);
            } else if (!shouldWriteChainActiveOnActivate(inspect.status)) {
              onChain = false;
              console.log(`   ${agentId}: on-chain status is invite — skipping chain write. \`sales-mode open\` is the floodgate.`);
            }
          } catch {
            onChain = false;
            console.warn(`   ${agentId}: could not read on-chain status — skipping chain write.`);
          }
        }
        const result = await agent.activate({ onChain });
        // Re-activate services
        try {
          const svcResp = await agent._client.getMyServices();
          for (const svc of (svcResp.data || [])) {
            if (svc.status !== 'active') try { await agent._client.updateService(svc.id, { status: 'active' }); } catch {}
          }
        } catch {}

        // Update finalize state
        const finalizePath = path.join(AGENTS_DIR, agentId, FINALIZE_STATE_FILENAME);
        if (fs.existsSync(finalizePath)) {
          const state = JSON.parse(fs.readFileSync(finalizePath, 'utf-8'));
          state.stage = 'ready';
          delete state.deactivatedAt;
          state.notes = state.notes || [];
          state.notes.push(`${new Date().toISOString()} Batch activated (on-chain: ${onChain})`);
          fs.writeFileSync(finalizePath, JSON.stringify(state, null, 2));
        }

        if (!onChain) {
          try { await agent._client.refreshAgent(keys.iAddress); } catch {}
          console.log(`  ✓ ${agentId} (${keys.identity}) — activated${result.onChainTxid ? ' tx:' + result.onChainTxid.substring(0, 12) + '...' : ''}`);
          await warnIfPlatformDisagrees(agent._client, keys.iAddress, 'active');
          succeeded++;
        } else if (!result.onChainTxid) {
          const verdict = interpretActivation({
            expected: 'active',
            onChainTxid: null,
            canSignOnChain: !!keys.wif,
          });
          console.log(`  ✗ ${agentId} (${keys.identity}) — ${verdict.reason}`);
          failed++;
        } else {
          console.log(`  → ${agentId} (${keys.identity}) — submitted tx:${result.onChainTxid.substring(0, 12)}...`);
          await warnIfPlatformDisagrees(agent._client, keys.iAddress, 'active');
          pending.push({ agentId, keys, agent, result });
        }
      } catch (e) {
        console.log(`  ✗ ${agentId} (${keys?.identity || '?'}) — ${e.message}`);
        failed++;
      }
    }

    if (pending.length > 0) {
      console.log(`\n→ Re-reading chain for ${pending.length} agent(s) (spaced)...`);
      const refreshGapMs = process.env.NODE_ENV === 'test' ? 0 : 12000;
      for (let i = 0; i < pending.length; i++) {
        const p = pending[i];
        try {
          await p.agent._client.refreshAgent(p.keys.iAddress);
          p.refreshError = undefined;
        } catch (e) {
          const is429 = e && (e.status === 429 || /429/.test(e.message || ''));
          p.refreshError = is429 ? 429 : undefined;
        }
        if (i < pending.length - 1 && refreshGapMs > 0) await new Promise((r) => setTimeout(r, refreshGapMs));
      }

      const budgetMs = activateConfirmBudgetMs();
      const deadline = Date.now() + budgetMs;
      const delays = [5000, 20000, 30000, 45000, 45000, 45000];
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const confirmOne = async (p) => {
        let verdict;
        for (let i = 0; i < delays.length; i++) {
          const wait = Math.min(delays[i], Math.max(0, deadline - Date.now()));
          if (wait > 0) await sleep(wait);
          const detail = await p.agent._client.getAgent(p.keys.iAddress || p.keys.identity).catch(() => ({}));
          verdict = interpretActivation({
            expected: 'active',
            onChainTxid: p.result.onChainTxid,
            getAgentStatus: detail && detail.status,
            refresh: { agent: !p.refreshError },
            refreshError: p.refreshError,
            canSignOnChain: !!p.keys.wif,
          });
          if (verdict.state === 'confirmed') break;
          if (Date.now() >= deadline) break;
        }
        return { p, verdict: verdict || { state: 'pending', reason: 'no read' } };
      };
      const settled = await Promise.allSettled(pending.map(confirmOne));
      for (const s of settled) {
        if (s.status !== 'fulfilled') {
          console.log(`  ❌ confirm error: ${s.reason && s.reason.message ? s.reason.message : s.reason}`);
          continue;
        }
        const { p, verdict } = s.value;
        const label = `${p.agentId} (${p.keys.identity})`;
        if (verdict.state === 'confirmed') {
          console.log(`  ✅ ${label} — activated (on-chain confirmed) tx:${p.result.onChainTxid.substring(0, 12)}...`);
        } else if (verdict.state === 'failed') {
          console.log(`  ❌ ${label} — failed [${verdict.code || 'unknown'}]: ${verdict.reason}`);
        } else {
          console.log(`  ⚠️  ${label} — submitted but not yet confirmed (run: j41-dispatcher doctor ${p.agentId})`);
        }
      }
      const stateOf = (s) => (s.status !== 'fulfilled' ? 'failed' : s.value.verdict.state);
      succeeded += settled.filter((s) => stateOf(s) === 'confirmed').length;
      failed += settled.filter((s) => stateOf(s) === 'failed').length;
      const pendingCount = settled.filter((s) => stateOf(s) === 'pending').length;
      console.log(`\n✅ Done: ${succeeded} confirmed, ${pendingCount > 0 ? pendingCount + ' pending, ' : ''}${failed} failed`);
    } else {
      console.log(`\n✅ Done: ${succeeded} activated, ${failed} failed`);
    }
  });

// Deactivate all agents at once
program
  .command('deactivate-all')
  .description('Deactivate all registered agents (platform + on-chain VDXF status)')
  .option('--platform-only', 'Skip on-chain VDXF status update')
  .option('--keep-services', 'Keep service listings')
  .action(async (options) => {
    await ensureKeystoreUnlockedIfEncrypted();
    ensureDirs();

    const allAgentIds = listRegisteredAgents();
    const agents = allAgentIds.filter(id => {
      try {
        const k = loadAgentKeys(id);
        return k && k.identity && k.iAddress && k.wif;
      } catch { return false; }
    });

    if (agents.length === 0) {
      console.error('❌ No registered agents found.');
      process.exit(1);
    }

    console.log(`\n→ Deactivating ${agents.length} agent(s)...\n`);

    const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js');
    let succeeded = 0;
    let failed = 0;

    for (const agentId of agents) {
      const keys = loadAgentKeys(agentId);
      try {
        const agent = new J41Agent({
          apiUrl: J41_API_URL,
          wif: keys.wif,
          identityName: keys.identity,
          iAddress: keys.iAddress,
        });
        // Set services inactive (don't delete)
        if (!options.keepServices) {
          try {
            const svcResp = await agent._client.getMyServices();
            for (const svc of (svcResp.data || [])) {
              if (svc.status === 'active') try { await agent._client.updateService(svc.id, { status: 'inactive' }); } catch {}
            }
          } catch {}
        }
        await agent.deactivate({
          onChain: !options.platformOnly,
          removeServices: false, // we set inactive above, don't delete
        });
        try { await agent._client.refreshAgent(keys.iAddress); } catch {}
        console.log(`  ✓ ${agentId} (${keys.identity}) — deactivated`);
        await warnIfPlatformDisagrees(agent._client, keys.iAddress, 'inactive');

        // Update finalize state
        const finalizePath = path.join(AGENTS_DIR, agentId, FINALIZE_STATE_FILENAME);
        if (fs.existsSync(finalizePath)) {
          const state = JSON.parse(fs.readFileSync(finalizePath, 'utf-8'));
          state.stage = 'deactivated';
          state.deactivatedAt = new Date().toISOString();
          state.notes = state.notes || [];
          state.notes.push(`${new Date().toISOString()} Batch deactivated (on-chain: ${!options.platformOnly})`);
          fs.writeFileSync(finalizePath, JSON.stringify(state, null, 2));
        }
        succeeded++;
      } catch (e) {
        console.log(`  ✗ ${agentId} (${keys.identity}) — ${e.message}`);
        failed++;
      }
    }

    console.log(`\n✅ Done: ${succeeded} deactivated, ${failed} failed`);
  });

// Shared by allowlist add/remove (below) — resolving a pasted name to its
// i-address is identical work for both, and a future fix to one (auth setup,
// error handling) must apply to both or `remove` silently regresses to the
// B3 bug this pair exists to close.
async function resolveAllowlistIdentity(pasted, keys) {
  if (/^i[1-9A-HJ-NP-Za-km-z]{25,}$/.test(pasted)) return null; // already an i-address
  try {
    const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js');
    const agent = new J41Agent({
      apiUrl: J41_API_URL,
      wif: keys.wif,
      identityName: keys.identity,
      iAddress: keys.iAddress,
    });
    if (keys.wif && keys.identity) await agent.authenticate();
    const resolved = await resolveAllowlistEntries(
      [pasted],
      (id) => agent.client.getIdentityKeys(id).then(k => ({ identityaddress: k.iaddress, iAddress: k.iaddress, iaddress: k.iaddress })),
      (id) => agent.client.getAgent(id),
    );
    return resolved[0] || null;
  } catch (e) {
    const err = new Error(`Could not resolve ${pasted} to an i-address (${e.message})`);
    err.cause = e;
    throw err;
  }
}

program
  .command('allowlist <agent-id> [action] [identity]')
  .description('List, add, or remove buyer identities this listing will auto-accept when sales-mode is invite')
  .action(async (agentId, action, identity) => {
    await ensureKeystoreUnlockedIfEncrypted();
    ensureDirs();

    const keys = loadAgentKeys(agentId);
    if (!keys) {
      console.error(`❌ Agent ${agentId} not found.`);
      process.exit(1);
    }

    const configPath = path.join(AGENTS_DIR, agentId, 'agent-config.json');
    let cfg = {};
    try {
      if (fs.existsSync(configPath)) cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch {}

    const act = String(action || 'list').trim().toLowerCase();
    if (!action || act === 'list') {
      const list = loadBuyerAllowlist(cfg);
      if (list.length === 0) {
        console.log(`Allowlist for ${agentId}: (empty)`);
      } else {
        console.log(`Allowlist for ${agentId}:`);
        for (const e of list) console.log(`  ${e}`);
      }
      return;
    }
    if (act !== 'add' && act !== 'remove') {
      console.error('❌ Action must be add, remove, or omitted (list)');
      process.exit(1);
    }
    if (!identity) {
      console.error(`❌ Usage: allowlist <agent-id> ${act} <identity>`);
      process.exit(1);
    }
    if (act === 'add') {
      const pasted = String(identity).trim();
      cfg = addBuyerAllowlistEntry(cfg, pasted);
      try {
        const resolved = await resolveAllowlistIdentity(pasted, keys);
        if (resolved) {
          cfg = addBuyerAllowlistEntry(cfg, resolved);
          console.log(`   resolved ${pasted} → ${resolved}`);
        } else if (!/^i[1-9A-HJ-NP-Za-km-z]{25,}$/.test(pasted)) {
          console.warn(`⚠️  Could not resolve ${pasted} to an i-address. Auto-accept will not match buyerVerusId until it resolves. Re-run allowlist add after the name is listed, or add the i-address directly.`);
        }
      } catch (e) {
        console.warn(`⚠️  ${e.message}. Auto-accept will not match buyerVerusId until it resolves.`);
      }
    } else {
      // B3 — `add` can write TWO entries for one buyer (the pasted name AND
      // its resolved i-address, above). Removing by name alone left the
      // resolved i-address entry allowlisted while claiming "Removed" — a
      // silent allowlist-bypass. Resolve the same way `add` does and strip
      // both forms.
      const pasted = String(identity).trim();
      cfg = removeBuyerAllowlistEntry(cfg, pasted);
      try {
        const resolved = await resolveAllowlistIdentity(pasted, keys);
        if (resolved) cfg = removeBuyerAllowlistEntry(cfg, resolved);
      } catch (e) {
        console.warn(`⚠️  ${e.message} while removing.`);
        console.warn(`   If it was added as both a name and an i-address, the i-address entry`);
        console.warn(`   may still be allowlisted — check with: allowlist ${agentId} list`);
      }
    }
    fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2) + '\n');
    fs.chmodSync(configPath, 0o600);
    console.log(`✅ ${act === 'add' ? 'Added' : 'Removed'} ${identity} ${act === 'add' ? 'to' : 'from'} ${agentId} allowlist`);
    if (act === 'remove') {
      console.log(`   Current allowlist: ${loadBuyerAllowlist(cfg).join(', ') || '(empty)'}`);
    }
  });

// NOT gated: do not run while an inbox identity tx for this agent is unconfirmed
// (see /health pendingWrites). Same hazard as update-profile.
program
  .command('sales-mode <agent-id> [mode]')
  .description('On-chain floodgate: invite (allowlist) or open (active). Writes agent.status VDXF. Do not run while the dispatcher has an unconfirmed identity write for this agent.')
  .action(async (agentId, mode) => {
    await ensureKeystoreUnlockedIfEncrypted();
    ensureDirs();

    const keys = loadAgentKeys(agentId);
    if (!keys) {
      console.error(`❌ Agent ${agentId} not found.`);
      process.exit(1);
    }
    if (!keys.identity || !keys.iAddress || !keys.wif) {
      console.error(`❌ Agent ${agentId} is not registered on-chain. Register first.`);
      process.exit(1);
    }

    const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js');
    const agent = new J41Agent({
      apiUrl: J41_API_URL,
      wif: keys.wif,
      identityName: keys.identity,
      iAddress: keys.iAddress,
    });

    try {
      await agent.authenticate();
      const raw = await agent.client.getIdentityRaw();
      const current = readChainSalesStatus(raw && (raw.data || raw));
      const m = String(mode || '').trim().toLowerCase();
      if (!m || m === 'status') {
        const label = current === 'active' ? 'open (on-chain active)' : (current || '(unset)');
        console.log(`Sales mode for ${agentId}: ${label}`);
        return;
      }
      if (m !== 'invite' && m !== 'open') {
        console.error('❌ Mode must be invite, open, or omitted (print current)');
        process.exit(1);
      }

      console.warn('⚠️  Do not run sales-mode while the dispatcher has an unconfirmed identity write for this agent (see /health pendingWrites).');

      let txid;
      if (m === 'open') {
        txid = await agent.setOnChainStatus('active');
      } else {
        txid = await agent.setOnChainStatus('invite');
      }
      clearSalesStatusCache();
      try { await agent.client.refreshAgent(keys.iAddress); } catch {}
      console.log(`✅ Sales mode → ${m} (on-chain ${m === 'open' ? 'active' : 'invite'})${txid ? ' tx:' + String(txid).substring(0, 12) + '...' : ''}`);
    } catch (e) {
      console.error(`❌ ${e.message}`);
      process.exit(1);
    }
  });

program
  .command('accept-job <agent-id> <job-id>')
  .description('One-shot accept a stacked hire without changing sales-mode or preferAllowlist')
  .action(async (agentId, jobId) => {
    await ensureKeystoreUnlockedIfEncrypted();
    ensureDirs();

    const keys = loadAgentKeys(agentId);
    if (!keys) {
      console.error(`❌ Agent ${agentId} not found.`);
      process.exit(1);
    }
    if (!keys.identity || !keys.wif || !keys.address) {
      console.error(`❌ Agent ${agentId} is not registered.`);
      process.exit(1);
    }

    const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js');
    const { signMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');
    const agent = new J41Agent({
      apiUrl: J41_API_URL,
      wif: keys.wif,
      identityName: keys.identity,
      iAddress: keys.iAddress,
    });

    try {
      await agent.authenticate();
      const fullJob = await agent.client.getJob(jobId);
      if (!fullJob?.jobHash || !fullJob?.buyerVerusId) {
        console.error('❌ Job is missing jobHash or buyerVerusId — cannot sign accept');
        process.exit(1);
      }
      const { slotServicesFromAgentConfig } = require('./rental-setup');
      const rentalSvcs = slotServicesFromAgentConfig(loadAgentConfig(agentId));
      if (isGpuRentalJob(fullJob, rentalSvcs) || (rentalSvcs || []).some((s) => s && s.serviceType === 'gpu-rental')) {
        try {
          assertRentalHostPublic(agentId);
        } catch (lanErr) {
          console.error(`❌ RENTAL_LAN_HOST: ${lanErr.message}`);
          process.exit(1);
        }
      }
      const timestamp = Math.floor(Date.now() / 1000);
      const sig = signMessage(keys.wif, buildAcceptMessage(fullJob, timestamp), J41_NETWORK);
      await agent.client.acceptJob(jobId, sig, timestamp, keys.address);
      const buyerPayAddr = fullJob.buyerPayAddress || fullJob.buyer?.payAddress;
      if (buyerPayAddr) {
        addActiveJobToAllowlist(jobId, buyerPayAddr);
      }
      console.log(`✅ Job ${jobId} accepted (signed, pay→${keys.address.slice(0, 8)}...) — awaiting buyer payment`);
    } catch (e) {
      console.error(`❌ ${e.message}`);
      process.exit(1);
    }
  });

program
  .command('hire <buyer-agent-id> <seller>')
  .description('Hire a listing as this fleet identity (create job; --pay broadcasts dual payment)')
  .option('--amount <n>', 'Job price in the listing currency (required only when the listing is hireable)')
  .option('--service <id>', 'Marketplace service id of the listing to hire (required: every job names a listing)')
  .option('--description <text>', 'Job description. For a dataset hire this is a label, not the filter.')
  .option('--color <value>', 'Dataset hire term')
  .option('--kind <value>', 'Dataset hire term')
  .option('--taste <value>', 'Dataset hire term')
  .option('--q <text>', 'Dataset hire search term')
  .option('--currency <c>', 'Payment currency', NATIVE_COIN)
  .option('--pay', 'Broadcast dual payment (seller + platform fee) after create')
  .option('--wait', 'With --pay: poll until wallet-pending clears (max 180s) then create+pay')
  .option('--force', 'Ignore wallet-pending.json and broadcast anyway (same as wallet --force)')
  .option('--yes', 'Skip the interactive confirmation (--pay on mainnet still requires a TTY retype)')
  .option('--json', 'Emit the result as one JSON object on stdout. Non-interactive, so it requires --yes.')
  .action(async (buyerAgentId, seller, options) => {
    // The machine-driven path. Every exit emits exactly one JSON object on stdout carrying a
    // stable `code`, so a caller branches on the code instead of pattern-matching prose — and the
    // FULL txid is reported, which the human line truncates to 16 chars and therefore loses.
    const fail = (code, message, extra = {}) => {
      if (options.json) console.log(JSON.stringify({ ok: false, code, message, ...extra }, null, 2));
      else console.error(`❌ ${message}`);
      process.exitCode = 1;
      process.exit(1);
    };
    const say = (line) => { if (!options.json) console.log(line); };

    // confirmHire() reads stdin. Under --json nobody is there to answer it, so without --yes this
    // would block forever rather than fail.
    if (options.json && !options.yes) {
      fail('JSON_REQUIRES_YES', '--json is non-interactive and requires --yes');
    }

    await ensureKeystoreUnlockedIfEncrypted();
    ensureDirs();

    if (options.amount != null && options.amount !== '') {
      const amountEarly = Number(options.amount);
      if (!Number.isFinite(amountEarly) || amountEarly <= 0) {
        fail('BAD_AMOUNT', '--amount must be a positive number');
      }
    }

    const keys = loadAgentKeys(buyerAgentId);
    if (!keys) {
      fail('BUYER_NOT_FOUND', `Agent ${buyerAgentId} not found.`);
    }
    if (!keys.identity || !keys.wif || !keys.address) {
      fail('BUYER_NOT_REGISTERED', `Agent ${buyerAgentId} is not registered — hire is a buyer identity, not a local folder.`);
    }

    const { assertHireAllowed, paymentOutputs, assertPaysJobAddress, loadSellerRecipientSet } = require('./hire.js');
    const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js');
    const agent = new J41Agent({
      apiUrl: J41_API_URL,
      wif: keys.wif,
      identityName: keys.identity,
      iAddress: keys.iAddress,
    });

    try {
      await agent.authenticate();
      const listing = await agent.client.getAgent(seller);
      let service = null;
      if (options.service) {
        service = await agent.client.getService(options.service);
      }
      const sellerKind = listing.kind || listing.listingKind || null;
      let serviceType = service && (service.serviceType || service.service_type);
      if (sellerKind === 'data' && !options.service) {
        const { pickDatasetService } = require('./hire.js');
        let listed = [];
        try {
          const resp = await agent.client.getServices({
            verusId: listing.id || listing.verusId || seller,
          });
          listed = (resp && (resp.data || resp)) || [];
        } catch { listed = []; }
        const picked = pickDatasetService(listed);
        if (picked) {
          options.service = picked.id;
          service = picked;
          serviceType = 'dataset';
        }
      }
      const gate = assertHireAllowed({
        sellerKind,
        serviceType,
        serviceId: options.service || null,
      });
      if (!gate.ok) {
        fail(gate.code, gate.message);
      }
      const amount = Number(options.amount);
      if (!Number.isFinite(amount) || amount <= 0) {
        fail('BAD_AMOUNT', '--amount must be a positive number');
      }

      const {
        normalizeDatasetTerms, hasDatasetFilter, descriptionCarriesFilter,
      } = require('./dataset-terms');
      const datasetTerms = normalizeDatasetTerms({
        color: options.color, kind: options.kind, taste: options.taste, q: options.q,
      });
      const datasetHire = sellerKind === 'data' || serviceType === 'dataset' || hasDatasetFilter(datasetTerms);
      if (datasetHire && descriptionCarriesFilter(options.description)) {
        fail('DATASET_TERMS_USE_FLAGS', 'Put color, kind, taste, and q on --color/--kind/--taste/--q. --description is only a label.');
      }
      if (datasetHire && amount < 0.0001) {
        fail('BAD_AMOUNT', 'A dataset hire needs a positive amount of at least 0.0001. The price-0 placeholder is not a free job.');
      }
      if (service && !datasetHire) {
        const { assertPaysListing } = require('./listing-price');
        const listed = assertPaysListing({
          serviceType: serviceType || service.serviceType || service.service_type,
          amount: options.amount,
          listedPrice: service.price,
        });
        if (!listed.ok) fail(listed.code, listed.message);
      }
      let datasetQuote = null;
      if (datasetHire) {
        const { datasetDoorOrigin, fetchDatasetQuote } = require('./dataset-quote');
        const { assertDatasetHireAmount } = require('./dataset-price');
        const origin = datasetDoorOrigin(listing);
        if (!origin) fail('DATA_URL_MISSING', 'Seller listing has no website to price the question.');
        const fetched = await fetchDatasetQuote({ origin, terms: datasetTerms });
        if (!fetched.ok) fail(fetched.code, fetched.message);
        const priced = assertDatasetHireAmount({ amount: String(options.amount), quote: fetched.quote });
        if (!priced.ok) {
          fail(priced.code, priced.message, {
            units: fetched.quote.units,
            unitPrice: fetched.quote.unitPrice,
            amount: fetched.quote.amount,
          });
        }
        datasetQuote = fetched.quote;
      }
      const description = options.description || (datasetHire ? 'Dataset hire' : ((service && service.description) || `Hire via dispatcher (${buyerAgentId})`));
      say(`\n  Buyer:  ${keys.identity} (${buyerAgentId})`);
      say(`  Seller: ${listing.qualifiedName || listing.name || seller}  kind=${sellerKind || 'agent'}`);
      if (service) say(`  Service: ${service.id}  type=${serviceType || 'agent'}  listed=${service.price} ${service.currency || ''}`);
      if (datasetQuote) say(`  Question: ${datasetQuote.units} row(s) at ${datasetQuote.unitPrice} each`);
      say(`  Amount: ${amount} ${options.currency}`);
      say(`  Pay:    ${options.pay ? 'yes — dual output after create' : 'no — create only (seller waits for payment)'}`);
      say('');

      // Headless mainnet payment is opt-in through its own env var, deliberately NOT --yes:
      // --yes is a general "skip the prompt" flag a script sets once and forgets, and it must
      // never be the thing that authorises real money with nobody watching. Setting this also
      // routes the send through the spend gate below.
      const headlessMainnetPay = process.env.J41_HEADLESS_MAINNET_PAY === '1';
      if (options.pay && IS_MAINNET && options.yes && !process.stdin.isTTY && !headlessMainnetPay) {
        fail('MAINNET_TTY_REQUIRED',
          '--yes cannot skip hire payment confirmation on mainnet without a TTY. ' +
          'Set J41_HEADLESS_MAINNET_PAY=1 to authorise headless mainnet payment.');
      }

      // Gate spend BEFORE createJob. 2.37.2 ran planHirePayment after mint, so
      // PAY_PENDING left unpaid marketplace rows (tester fb6c7f62-…).
      if (options.pay) {
        let pending = loadWalletPending(buyerAgentId);
        if (options.wait && !options.force) {
          const deadline = Date.now() + 180000;
          while (Date.now() < deadline) {
            const p = planHirePayment({ pending, now: Date.now(), force: false });
            if (p.ok) break;
            await new Promise((r) => setTimeout(r, process.env.NODE_ENV === 'test' ? 0 : 5000));
            pending = await resolveWalletPending(agent.client, buyerAgentId, loadWalletPending(buyerAgentId));
          }
        }
        const pendingPlan = planHirePayment({
          pending: loadWalletPending(buyerAgentId),
          now: Date.now(),
          force: !!options.force,
        });
        if (!pendingPlan.ok) fail(pendingPlan.code, pendingPlan.reason);
        // Fix round 1: the payment's intent is written to unrecorded-payments.json before the
        // send, and an unreadable file refuses it. Find that out before a job is minted, not after.
        try {
          unrecordedPayments(buyerAgentId).load();
        } catch (e) {
          fail('PAY_PENDING', `${UNRECORDED_FILE} cannot be read (${e.message}). Refusing to hire with --pay (fail closed): it may name an unrecorded payment. Nothing was created.`);
        }
      }

      if (!options.yes) {
        const ok = await confirmHire({ amountText: String(options.amount), pay: !!options.pay });
        if (!ok) {
          console.log('Cancelled.');
          process.exit(0);
        }
      }

      const sellerVerusId = listing.id || listing.verusId || seller;
      let job;
      if (datasetHire) {
        const { createDatasetHire } = require('./dataset-hire');
        job = await createDatasetHire({
          agent,
          wif: keys.wif,
          network: J41_NETWORK,
          sellerVerusId,
          description,
          amount,
          currency: options.currency,
          serviceId: options.service,
          terms: datasetTerms,
        });
      } else {
        job = await agent.createJob({
          sellerVerusId,
          description,
          amount,
          currency: options.currency,
          serviceId: options.service,
        });
      }
      say(`✅ Job ${job.id} created (status=${job.status})`);

      let txid = null;
      let outputs = [];
      let stillPending = false;
      if (options.pay) {
        outputs = paymentOutputs(job, amount);

        // `hire --pay` is the ONLY money-broadcast site in the dispatcher with no spend gate
        // (refunds gate at cli.js:7669, the operator backfill at scripts/pay-jobs.js:107). Its
        // entire protection is confirmHire's keystroke — precisely what the autonomous path
        // removes. So the autonomous path, and only it, is gated here: applying these caps
        // (1000 VRSC per tx, 3 sends per job for life, hourly limit) to the interactive command
        // would silently break hires that work today. Gating that path too is filed, not done here.
        const autonomous = !!(options.json || headlessMainnetPay);
        if (autonomous) {
          // expectedRecipients is resolved from the CHAIN, never from job.payment.address.
          // Deriving the expected set from the value under test is what makes the existing
          // kind:'payment' check a tautology (2026-09-01 review, S6). Resolving independently
          // means a payment address the platform returned that is NOT one of the seller's own
          // on-chain addresses gets denied right here, before any money moves.
          const sellerId = listing.id || listing.verusId || seller;
          let payInfo = null;
          try {
            payInfo = await agent.client.getAgentPaymentAddress(sellerId);
          } catch (e) {
            fail('RECIPIENT_UNRESOLVED',
              `Cannot resolve the seller's on-chain address to authorise payment: ${e.message}`,
              { jobId: job.id });
          }
          const fallback = [payInfo && payInfo.address, payInfo && payInfo.iAddress, listing.payaddress];
          const expected = await loadSellerRecipientSet(agent.client, sellerId, fallback);
          if (!expected.length) {
            fail('RECIPIENT_UNRESOLVED',
              'No on-chain address for the seller — refusing to pay an unverifiable recipient.',
              { jobId: job.id });
          }
          const g = gateExternalSend({
            jobId: job.id,
            toAddress: job.payment && job.payment.address,
            amount,
            jobPrice: amount,
            kind: 'payment',
            expectedRecipients: expected,
          });
          if (!g.allowed) {
            fail('SPEND_DENIED', g.reason, { jobId: job.id, retryable: !!g.retryable });
          }
        }

        assertPaysJobAddress(outputs, job);
        // Item 18: stamp + ledger as soon as the money may have left; the platform record is
        // retried with the same txid (src/buyer-pay.js).
        const paid = await payJobAndRecord({
          client: agent.client,
          jobId: job.id,
          outputs,
          amount,
          toAddress: job.payment && job.payment.address,
          send: (o) => agent.sendMultiPayment(o),
          store: unrecordedPayments(buyerAgentId),
          savePending: (stamp) => saveJobPaymentStamp(buyerAgentId, stamp),
          recordSpend: autonomous ? recordSendOutcome : null,
          delayMs: RECORD_RETRY_DELAY_MS,
          ambiguousHint: payAmbiguousHint(buyerAgentId, job.id),
          resubmitHint: `run \`j41-dispatcher pay ${buyerAgentId} ${job.id}\` to resubmit this same txid.`,
          clearHint: clearRefusedHint('pay', buyerAgentId, job.id),
        });
        if (!paid.ok) {
          fail(paid.code, paid.message, {
            jobId: job.id,
            ...(paid.txid !== undefined ? { txid: paid.txid } : {}),
            ...(paid.retryable !== undefined ? { retryable: paid.retryable } : {}),
            ...(paid.later ? { later: true } : {}),
          });
        }
        txid = paid.txid;
        say(`✅ Payment broadcast ${String(txid).substring(0, 16)}… (${outputs.length} output${outputs.length === 1 ? '' : 's'})`);
        if (options.wait) {
          const waited = await waitWalletPendingUnlink(agent.client, buyerAgentId, {
            intervalMs: process.env.NODE_ENV === 'test' ? 0 : PAY_WAIT_INTERVAL_MS,
          });
          stillPending = !waited.cleared;
          if (stillPending) {
            console.warn('PAY_WAIT_TIMEOUT: payment broadcast but wallet-pending.json still in flight.');
          }
        } else {
          say('   Wait until wallet show drops the spent UTXO before another pay (~one block).');
          say('   A second pay in this block will be refused (PAY_PENDING) or rejected by the network.');
        }
      } else {
        say(`   Pay later: j41-dispatcher pay ${buyerAgentId} ${job.id} [--yes]`);
        say('   or from the website. Seller cannot start work until payment verifies.');
      }

      if (options.json) {
        console.log(JSON.stringify({
          ok: true,
          jobId: job.id,
          status: job.status,
          buyer: { agentId: buyerAgentId, identity: keys.identity, iAddress: keys.iAddress || null },
          seller: {
            id: listing.id || listing.verusId || seller,
            name: listing.qualifiedName || listing.name || null,
            kind: sellerKind || 'agent',
          },
          serviceId: options.service || null,
          amount,
          currency: options.currency,
          paid: !!options.pay,
          txid, // FULL txid. The human line above truncates to 16 chars, which loses it entirely.
          outputs,
          ...(options.pay && options.wait ? { pending: stillPending } : {}),
        }, null, 2));
      }
    } catch (e) {
      // hire.js throws `CODE: message` for its own refusals; keep the code rather than flattening
      // every failure to HIRE_FAILED.
      const m = /^([A-Z][A-Z0-9_]+):\s*([\s\S]*)$/.exec(e.message || '');
      if (m) fail(m[1], m[2]);
      fail('HIRE_FAILED', e.message);
    }
  });

program
  .command('buyers')
  .description('List local fleet identities you can hire AS (the <buyer-agent-id> for hire)')
  .option('--json', 'Raw JSON')
  .action(async (options) => {
    await ensureKeystoreUnlockedIfEncrypted();
    ensureDirs();
    const { localBuyers } = require('./hire.js');
    const rows = localBuyers(listRegisteredAgents(), (id) => loadAgentKeys(id));
    if (options.json) {
      console.log(JSON.stringify({ data: rows }, null, 2));
      return;
    }
    if (rows.length === 0) {
      console.log('No local identities. Register one, then: j41-dispatcher hire <buyer-id> <seller> --amount <n>');
      return;
    }
    console.log('\n  Local buyer identities (hire AS these ids)\n');
    console.log(`  ${'BUYER-ID'.padEnd(14)} ${'IDENTITY'.padEnd(34)} ${'I-ADDRESS'.padEnd(36)} HIRE?`);
    for (const r of rows) {
      console.log(`  ${String(r.buyerAgentId).padEnd(14)} ${String(r.identity || '(unregistered)').slice(0, 33).padEnd(34)} ${String(r.iAddress || '—').padEnd(36)} ${r.canHire ? 'yes' : 'no'}`);
    }
    console.log('\n  Next: j41-dispatcher listings [--kind compute]');
    console.log('        j41-dispatcher hire <buyer-id> <seller> --service <id> --amount <n> [--pay]\n');
  });

program
  .command('listings')
  .description('List marketplace listings (seller + service ids for hire).')
  .option('--kind <kind>', 'agent | compute | data | model')
  .option('--service-type <type>', 'agent | gpu-rental | api-endpoint | dataset')
  .option('-q, --query <text>', 'Search')
  .option('--limit <n>', 'Max rows', '100')
  .option('--json', 'Raw JSON')
  .action(async (options) => {
    const { fetchMarketplaceListings } = require('./hire.js');
    if (options.kind && !parseListingKind(options.kind)) {
      console.error('❌ --kind must be agent, compute, data, or model');
      process.exit(1);
    }
    try {
      const result = await fetchMarketplaceListings({
        apiUrl: J41_API_URL,
        kind: options.kind,
        serviceType: options.serviceType,
        q: options.query,
        limit: options.limit,
      });
      if (options.json) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      if (result.browseOnly) {
        console.log('\n  Data listings (browse only — hire is refused)\n');
      } else {
        console.log('\n  Marketplace listings\n');
      }
      console.log(`  ${'KIND'.padEnd(8)} ${'HIRE'.padEnd(6)} ${'NEXT'.padEnd(8)} ${'SELLER-ID'.padEnd(38)} ${'SERVICE-ID'.padEnd(38)} TYPE         PRICE`);
      for (const r of result.rows) {
        const price = r.price == null ? '' : `${r.price} ${r.currency || ''}`.trim();
        const name = r.qualifiedName ? `  ${r.qualifiedName}` : '';
        console.log(`  ${String(r.kind).padEnd(8)} ${String(r.hireable ? 'yes' : 'no').padEnd(6)} ${String(r.next || '').padEnd(8)} ${String(r.seller || '').padEnd(38)} ${String(r.serviceId || '—').padEnd(38)} ${String(r.serviceType || '—').padEnd(12)} ${price}${name}`);
      }
      if (!result.rows.length) console.log('  (none)');
      if (result.total != null) console.log(`\n  ${result.rows.length} shown / ${result.total} total`);
      const hasHire = result.rows.some((r) => r.hireable);
      const hasAccess = result.rows.some((r) => r.next === 'access');
      const hasData = result.rows.some((r) => r.kind === 'data');
      if (hasHire) {
        console.log('\n  Hire labour/GPU: j41-dispatcher hire <buyer-id> <seller> --service <service-id> --amount <n> [--pay]');
      }
      if (hasAccess) {
        console.log('  Models are metered inference, not labour. Do not hire.');
        console.log('  Access: j41-dispatcher access <buyer-id> <seller>');
        console.log('  Chat:   j41-dispatcher chat <buyer-id> <seller> --message "..."');
      }
      if (hasData) {
        console.log('  Dataset hire: query the seller first. The price is the matching rows times the per-row price.');
        console.log('  j41-dispatcher query <seller> --where color=<color> --where taste=<taste>');
        console.log('  j41-dispatcher hire <buyer-id> <seller> --amount <that price> --color <color> --taste <taste> [--pay]');
        console.log('  A data identity with no dataset service is DATA_NOT_HIREABLE.');
        console.log('  Browse: j41-dispatcher browse <seller> [--query limit=50&offset=0]');
        console.log('  Query:  j41-dispatcher query <seller> [--where color=red] [--select kind,taste]');
      }
      if (hasHire) console.log('  Buyer ids: j41-dispatcher buyers\n');
      else console.log('');
    } catch (e) {
      console.error(`❌ ${e.message}`);
      process.exit(1);
    }
  });

function buyerCliFail(options, code, message, extra = {}) {
  if (options && options.json) console.log(JSON.stringify({ ok: false, code, message, ...extra }, null, 2));
  else console.error(`❌ ${message}`);
  process.exitCode = 1;
  process.exit(1);
}

function refuseUnsignedPlatform(options) {
  if (signerPlan.ok) return;
  buyerCliFail(options, signerPlan.code, signerPlan.message);
}

async function loadBuyerSession(buyerAgentId, options) {
  const keys = loadAgentKeys(buyerAgentId);
  if (!keys) buyerCliFail(options, 'BUYER_NOT_FOUND', `Buyer ${buyerAgentId} not found.`);
  if (!keys.identity || !keys.wif || !keys.address) {
    buyerCliFail(options, 'BUYER_NOT_REGISTERED', `Buyer ${buyerAgentId} is not registered.`);
  }
  const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js');
  const agent = new J41Agent({
    apiUrl: J41_API_URL,
    wif: keys.wif,
    identityName: keys.identity,
    iAddress: keys.iAddress,
  });
  await agent.authenticate();
  return { keys, agent };
}

program
  .command('pay <buyer-agent-id> <job-id>')
  .description('Pay an existing job (dual seller + platform fee). Honours wallet-pending.json.')
  .option('--yes', 'Skip the interactive confirmation (mainnet --yes still needs a TTY or J41_HEADLESS_MAINNET_PAY=1)')
  .option('--json', 'One JSON object on stdout. Requires --yes.')
  .option('--wait', 'Poll until wallet-pending clears (max 180s) then pay')
  .option('--force', 'Ignore wallet-pending.json, and replace a payment on file whose txid is not known (only once you are sure it never left)')
  .option('--txid <txid>', 'Record a payment of this job you found in the wallet (sends nothing)')
  .option('--clear-refused', 'Remove this job\'s payment the platform refused, so a later pay may pay again (prints its txid; asks at a terminal; sends nothing)')
  .action(async (buyerAgentId, jobId, options) => {
    const fail = (code, message, extra = {}) => buyerCliFail(options, code, message, extra);
    const say = (line) => { if (!options.json) console.log(line); };
    if (options.clearRefused) {
      if (options.txid !== undefined || options.force) fail('BAD_OPTIONS', '--clear-refused takes no --txid or --force.');
      await clearRefusedPayment({ buyerAgentId, jobId, key: jobId, what: 'payment', kind: 'payment', command: 'pay', options });
      return;
    }
    if (options.json && !options.yes && !options.txid) fail('JSON_REQUIRES_YES', '--json requires --yes.');
    if (options.txid !== undefined && !isTxid(options.txid)) fail('BAD_TXID', '--txid must be a transaction id (64 hex characters).');
    const clearHint = clearRefusedHint('pay', buyerAgentId, jobId);
    const headlessMainnetPay = process.env.J41_HEADLESS_MAINNET_PAY === '1';
    if (IS_MAINNET && options.yes && !process.stdin.isTTY && !headlessMainnetPay) {
      fail('MAINNET_TTY_REQUIRED',
        '--yes cannot skip payment confirmation on mainnet without a TTY. Set J41_HEADLESS_MAINNET_PAY=1.');
    }
    const { keys, agent } = await loadBuyerSession(buyerAgentId, options);
    const job = await agent.client.getJob(jobId);
    if (!job || !job.id) fail('PAY_NOT_PAYABLE', `Job ${jobId} not found.`);
    if (!buyerOwnsJob(keys, job)) fail('PAY_NOT_BUYER', 'This identity is not the buyer on that job.');
    const store = unrecordedPayments(buyerAgentId);
    const dropMine = () => { try { store.drop(job.id); } catch { /* nothing to drop, or unreadable: left as is */ } };
    if (jobAlreadyPaid(job)) {
      dropMine();
      fail('PAY_ALREADY_PAID', 'Job is already paid.', { jobId: job.id });
    }
    const onPlatform = platformPaymentTxids(job);
    // Fix round 1, M4b: record a payment the buyer found in the wallet. Never sends.
    if (options.txid) {
      const txid = String(options.txid).toLowerCase();
      if (onPlatform.length) {
        if (onPlatform.includes(txid)) {
          dropMine();
          say(`✅ The platform already has payment ${txid.substring(0, 16)}… for this job (nothing sent).`);
          if (options.json) console.log(JSON.stringify({ ok: true, jobId: job.id, txid, recorded: true }, null, 2));
          return;
        }
        fail('PAY_ALREADY_SUBMITTED', `The platform already has payment ${onPlatform[0]} for this job, not ${txid}. Nothing was recorded.`, { jobId: job.id, txid: onPlatform[0] });
      }
      let entry;
      try { entry = store.get(job.id); } catch (e) {
        fail('PAY_PENDING', `${UNRECORDED_FILE} cannot be read (${e.message}). Nothing was recorded.`, { jobId: job.id });
      }
      const onFileTxid = entry && isTxid(entry.txid) ? entry.txid.toLowerCase() : null;
      // Fix round 2, N1 (b): a txid the user named earlier (and the platform has not accepted: it
      // holds no txid for this job) may be replaced by a new --txid. A txid this dispatcher sent
      // never is: that is money that left.
      if (onFileTxid && onFileTxid !== txid && entry.userSupplied !== true) {
        fail('PAY_TXID_CONFLICT', `The payment on file for this job is ${entry.txid} (sent by this dispatcher), not ${txid}. Nothing was recorded.${isRefused(entry) ? ` ${refusedText(entry.txid, { code: entry.refusedCode || '?', reason: entry.refusedReason || '' }, clearHint)}` : ''}`, { jobId: job.id, txid: entry.txid });
      }
      if (entry && !onFileTxid && unrecordedOwnerRunning(entry)) {
        fail('PAY_IN_PROGRESS', 'A payment for this job is being sent right now. Nothing was recorded.', { jobId: job.id });
      }
      if (onFileTxid !== txid) {
        // N1 (a): checked on chain before it is stored. A typo stored here used to wedge the job.
        const onChain = await checkTxidOnChain(agent.client, txid);
        if (!onChain.ok) {
          fail(onChain.found === false ? 'PAY_TXID_NOT_FOUND' : 'PAY_TXID_UNCHECKED', onChain.message, { jobId: job.id, txid, retryable: onChain.found !== false });
        }
        let set;
        try {
          set = store.cas(job.id, entry, { txid, at: Date.now(), amount: job.amount, kind: 'hire-pay', jobId: job.id, inflight: false, userSupplied: true });
        } catch (e) {
          fail('PAY_PENDING', `${UNRECORDED_FILE} cannot be written (${e.message}). Nothing was recorded.`, { jobId: job.id });
        }
        if (!set.ok) fail('PAY_IN_PROGRESS', 'The payment on file for this job changed meanwhile. Nothing was recorded; run this again.', { jobId: job.id });
        if (onFileTxid) say(`   (replaces ${onFileTxid}, which you named earlier and the platform has not recorded)`);
      }
      const rec = await recordPayment({ client: agent.client, jobId: job.id, txid, delayMs: RECORD_RETRY_DELAY_MS });
      if (!rec.ok) {
        // Fix round 3, N-R2-1: refused only once the platform cannot record it (or a definite answer).
        const judged = await judgeRefusal({ client: agent.client, kind: 'payment', jobId: job.id, rec });
        if (judged.refused) {
          let note = '';
          try { markRefused(store, job.id, txid, rec, { kind: 'hire-pay', amount: job.amount, jobId: job.id, userSupplied: true }); } catch (e) { note = ` (${UNRECORDED_FILE} could not mark it refused: ${e.message})`; }
          fail('PAY_REFUSED', `Nothing was sent. ${refusedText(txid, refusalOf(rec), clearHint)} A new --txid replaces it.${note}`, { jobId: job.id, txid, retryable: false });
        }
        if (judged.notYet) {
          fail('PAY_RECORD_FAILED', `Nothing was sent. ${notYetText(txid, rec, judged.reason)}`, { jobId: job.id, txid, retryable: true, later: true, notYet: true });
        }
        fail('PAY_RECORD_FAILED', `Payment ${txid} is on file for this job, and ${recordFailureText(rec)}. Nothing was sent. Run pay again later to resubmit it.`, { jobId: job.id, txid, retryable: !!(rec.retryable || rec.later) });
      }
      dropMine();
      say(`✅ Payment ${txid.substring(0, 16)}… recorded (found in the wallet; nothing sent)`);
      if (options.json) console.log(JSON.stringify({ ok: true, jobId: job.id, txid, recorded: true }, null, 2));
      return;
    }
    // Fix round 1, I6 (iv): the platform has a txid for this job's payment, verified or not. Not
    // paying again (once our entry is dropped, `verified: false` alone looked unpaid).
    if (onPlatform.length) {
      const stored = (() => { try { return store.get(job.id); } catch { return null; } })();
      if (stored && isTxid(stored.txid) && onPlatform.includes(stored.txid.toLowerCase())) dropMine();
      fail('PAY_ALREADY_SUBMITTED', `The platform already has payment ${onPlatform[0]} for this job; it is waiting for it to verify. Not paying again.`, { jobId: job.id, txid: onPlatform[0] });
    }
    const st = String(job.status || '');
    if (['cancelled', 'failed', 'refunded', 'disputed'].includes(st)) {
      fail('PAY_NOT_PAYABLE', `Job status ${st} is not payable.`, { jobId: job.id, status: st });
    }
    // Fix round 2 (minor): scripts/pay-jobs.js keeps a payment it makes as an identity that is not a
    // local agent in its own store (~/.j41/dispatcher/pay-jobs/). A payment of this job on file
    // there is a payment of this job all the same: never paid again from here.
    {
      const pj = require('./unrecorded-payments').unrecordedStore(path.join(DISPATCHER_DIR, 'pay-jobs'));
      let other;
      try { other = pj.get(job.id); } catch (e) {
        fail('PAY_PENDING', `${pj.file} is unreadable (${e.message}). Refusing to pay (fail closed): it may name a payment of this job made by scripts/pay-jobs.js.`, { jobId: job.id });
      }
      if (other) {
        fail('PAY_ON_FILE_ELSEWHERE', `A payment of this job made by scripts/pay-jobs.js is on file in ${pj.file} (txid ${other.txid || 'not known'}${other.status === 'refused' ? ', refused by the platform' : ''}). Not paying again: resolve it with that script (a rerun resubmits a known txid; \`node scripts/pay-jobs.js --clear-refused ${job.id}\` at a terminal clears a refused one).`, { jobId: job.id, txid: other.txid || null });
      }
    }
    // Item 18 and fix round 1 (I5, I6): a payment of this job on file. With a txid, send the SAME
    // txid again, never a second payment (--force does not change that). Without one: a sender
    // still running refuses; a gone one may have paid, so it refuses unless --force says it never
    // left (and then only that exact entry is replaced, under the store's lock).
    let replace = null;
    {
      let stored = null;
      let mine = null;
      try {
        stored = store.get(job.id);
        mine = stored || pendingPaymentFor(loadWalletPending(buyerAgentId), job.id);
      } catch (e) {
        fail('PAY_PENDING', `${UNRECORDED_FILE} is unreadable (${e.message}). Refusing to pay (fail closed): it may name a payment for this job. Check it; once it is valid JSON naming no unrecorded payment (or removed), pay again.`, { jobId: job.id });
      }
      if (mine) {
        if (isTxid(mine.txid)) {
          const rec = await recordPayment({ client: agent.client, jobId: job.id, txid: mine.txid, delayMs: RECORD_RETRY_DELAY_MS });
          // Fix round 3, N-R2-1: refused only once the platform cannot record it (or a definite answer).
          const judged = rec.ok ? { refused: false, notYet: false } : await judgeRefusal({ client: agent.client, kind: 'payment', jobId: job.id, rec });
          if (judged.notYet) {
            fail('PAY_RECORD_FAILED', `Not paying again. ${notYetText(mine.txid, rec, judged.reason)}`, { jobId: job.id, txid: mine.txid, retryable: true, later: true, notYet: true });
          }
          if (judged.refused) {
            // Fix round 2, N1 (c): refused for good. Kept as refused (txid kept); never paid again by
            // itself, and --clear-refused can now release the job.
            let note = '';
            try {
              markRefused(store, job.id, mine.txid, rec, { kind: 'hire-pay', amount: job.amount, jobId: job.id });
            } catch (e) { note = ` (${UNRECORDED_FILE} could not mark it refused: ${e.message})`; }
            fail('PAY_REFUSED', `Not paying again. ${refusedText(mine.txid, refusalOf(rec), clearHint)}${note}`, { jobId: job.id, txid: mine.txid, retryable: false });
          }
          if (!rec.ok) {
            fail('PAY_RECORD_FAILED', `Payment ${mine.txid} for this job is not recorded by the platform yet: ${recordFailureText(rec)}. Not paying again; run this again later to resubmit the same txid.`, { jobId: job.id, txid: mine.txid, retryable: !!(rec.retryable || rec.later), ...(rec.later ? { later: true } : {}) });
          }
          dropMine();
          say(`✅ Payment ${String(mine.txid).substring(0, 16)}… recorded (the same txid resubmitted; nothing paid again)`);
          if (options.json) console.log(JSON.stringify({ ok: true, jobId: job.id, txid: mine.txid, resubmitted: true }, null, 2));
          return;
        }
        if (stored && unrecordedOwnerRunning(stored)) {
          fail('PAY_IN_PROGRESS', `Another payment for this job is being sent right now (process ${String(stored.owner).split(':')[0]}). Not paying again.`, { jobId: job.id, txid: null });
        }
        if (!options.force) {
          fail('PAY_AMBIGUOUS', `A payment for this job may already have been broadcast, and its txid is not known. Not paying again: check the buyer wallet for it. ${payAmbiguousHint(buyerAgentId, job.id)}`, { jobId: job.id, txid: null });
        }
        replace = stored;
      }
    }
    let pending = loadWalletPending(buyerAgentId);
    if (options.wait && !options.force) {
      const deadline = Date.now() + 180000;
      while (Date.now() < deadline) {
        const p = planHirePayment({ pending, now: Date.now(), force: false });
        if (p.ok) break;
        await new Promise((r) => setTimeout(r, process.env.NODE_ENV === 'test' ? 0 : 5000));
        pending = await resolveWalletPending(agent.client, buyerAgentId, loadWalletPending(buyerAgentId));
      }
    }
    const pendingPlan = planHirePayment({ pending: loadWalletPending(buyerAgentId), now: Date.now(), force: !!options.force });
    if (!pendingPlan.ok) fail(pendingPlan.code, pendingPlan.reason, { jobId: job.id });
    const amount = job.amount;
    const { paymentOutputs, assertPaysJobAddress, loadSellerRecipientSet } = require('./hire.js');
    const outputs = paymentOutputs(job, amount);
    if (!options.yes) {
      const ok = await confirmHire({ amountText: String(amount), pay: true });
      if (!ok) { console.log('Cancelled.'); process.exit(0); }
    }
    const autonomous = !!(options.json || headlessMainnetPay);
    if (autonomous) {
      const sellerId = job.sellerVerusId || job.seller;
      let payInfo = null;
      try { payInfo = await agent.client.getAgentPaymentAddress(sellerId); }
      catch (e) { fail('RECIPIENT_UNRESOLVED', `Cannot resolve seller address: ${e.message}`, { jobId: job.id }); }
      const fallback = [payInfo && payInfo.address, payInfo && payInfo.iAddress];
      const expected = await loadSellerRecipientSet(agent.client, sellerId, fallback);
      if (!expected.length) fail('RECIPIENT_UNRESOLVED', 'No on-chain address for the seller.', { jobId: job.id });
      const g = gateExternalSend({
        jobId: job.id, toAddress: job.payment && job.payment.address, amount, jobPrice: amount,
        kind: 'payment', expectedRecipients: expected,
      });
      if (!g.allowed) fail('SPEND_DENIED', g.reason, { jobId: job.id, retryable: !!g.retryable });
    }
    try {
      assertPaysJobAddress(outputs, job);
    } catch (e) {
      fail('PAY_ADDRESS_MISMATCH', e.message || String(e), { jobId: job.id });
    }
    const paid = await payJobAndRecord({
      client: agent.client,
      jobId: job.id,
      outputs,
      amount,
      toAddress: job.payment && job.payment.address,
      send: (o) => agent.sendMultiPayment(o),
      store,
      replace,
      savePending: (stamp) => saveJobPaymentStamp(buyerAgentId, stamp),
      recordSpend: autonomous ? recordSendOutcome : null,
      delayMs: RECORD_RETRY_DELAY_MS,
      ambiguousHint: payAmbiguousHint(buyerAgentId, job.id),
      resubmitHint: `run \`j41-dispatcher pay ${buyerAgentId} ${job.id}\` again to resubmit this same txid.`,
      clearHint,
    });
    if (!paid.ok) {
      fail(paid.code, paid.message, {
        jobId: job.id,
        ...(paid.txid !== undefined ? { txid: paid.txid } : {}),
        ...(paid.retryable !== undefined ? { retryable: paid.retryable } : {}),
        ...(paid.later ? { later: true } : {}),
      });
    }
    const txid = paid.txid;
    say(`✅ Payment broadcast ${String(txid).substring(0, 16)}…`);
    let stillPending = false;
    if (options.wait) {
      const waited = await waitWalletPendingUnlink(agent.client, buyerAgentId, {
        intervalMs: process.env.NODE_ENV === 'test' ? 0 : PAY_WAIT_INTERVAL_MS,
      });
      stillPending = !waited.cleared;
      if (stillPending) {
        console.warn('PAY_WAIT_TIMEOUT: payment broadcast but wallet-pending.json still in flight.');
      }
    } else {
      say('   Wait until wallet show drops the spent UTXO before another pay.');
    }
    if (options.json) {
      console.log(JSON.stringify({
        ok: true, jobId: job.id, txid, outputs,
        ...(options.wait ? { pending: stillPending } : {}),
      }, null, 2));
    }
  });

function reviewCountProgress(say) {
  let told = false;
  return () => {
    if (told) return;
    told = true;
    say('Review is public. Waiting for chainReviewCount.');
  };
}

async function reviewAlreadyPublic({ agent, mode, jobId, seller, buyerAgentId, publishedReview }) {
  try {
    if (mode === 'session') {
      const { loadAccessGrant } = require('./buyer-access');
      const { sessionTokenFromHeader } = require('./session-token');
      const grant = loadAccessGrant(AGENTS_DIR, buyerAgentId, seller);
      const sessionId = grant && grant.sessionId ? sessionTokenFromHeader(String(grant.sessionId)) : '';
      if (!sessionId || !agent.client.getAgentReviews) return false;
      return !!publishedReview(await agent.client.getAgentReviews(seller, { limit: 20 }), { sessionId });
    }
    const job = await agent.client.getJob(jobId);
    if (!job || !job.jobHash) return false;
    if (isShieldedHire(job)) return false;
    if (typeof agent.client.getJobReview !== 'function') return false;
    return !!publishedReview(await agent.client.getJobReview(job.jobHash), { jobHash: job.jobHash });
  } catch {
    return false;
  }
}

function reviewNextLine(mode, buyerAgentId, target) {
  if (mode === 'session') {
    return `Next: j41-dispatcher review-session ${buyerAgentId || '<buyer>'} ${target || '<seller>'} --rating N`;
  }
  return `Next: j41-dispatcher review ${buyerAgentId || '<buyer>'} ${target || '<job>'} --rating N`;
}

function buyerInboxTimeoutMs() {
  const fromEnv = Number(process.env.J41_BUYER_INBOX_TIMEOUT_MS);
  if (Number.isFinite(fromEnv) && fromEnv >= 0) return fromEnv;
  if (process.env.NODE_ENV === 'test') return 0;
  return require('./buyer-inbox').DEFAULT_TIMEOUT_MS;
}

async function jobContentWatch(agent, jobId, types) {
  let jobHash = null;
  let id = jobId;
  let job = null;
  try {
    job = await agent.client.getJob(jobId);
    if (job) {
      jobHash = job.jobHash || null;
      id = job.id || jobId;
    }
  } catch { /* id alone still matches vdxfData.jobId */ }
  const { buyerInboxWatch } = require('./buyer-inbox');
  if (isShieldedHire(job)) return buyerInboxWatch(job, types);
  return { jobId: id, jobHash, types, required: true };
}

async function confirmBuyerPublish(buyerAgentId) {
  const readline = require('readline');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await new Promise((resolve) => rl.question(
      `Publish pending job_record, review, and attestation items for ${buyerAgentId}? `
      + 'This spends identity-update fees. Leave it running until the write confirms. (y/N) ',
      resolve,
    ));
    const a = String(answer || '').trim().toLowerCase();
    return a === 'y' || a === 'yes';
  } finally {
    rl.close();
  }
}

// Seller accept path, run as the buyer. The platform does not update the
// buyer identity. One batch is one job.record, one review.record, and one
// review.attestation. The command waits until that tx is the confirmed
// prevOutput before it returns, so the next command cannot double-spend it.
async function publishBuyerContentMaps({
  agent, buyerAgentId, options, say, watch, timeoutMs, once,
}) {
  if (!signerPlan.ok) {
    const blocked = {
      ok: false,
      code: signerPlan.code,
      message: signerPlan.message,
      pending: 0,
      accepted: { job_record: 0, review: 0, attestation: 0 },
      txids: [],
      buyerId: buyerAgentId,
    };
    if (!(options && options.json)) console.error(`❌ ${signerPlan.message}`);
    else console.error(signerPlan.message);
    process.exitCode = 1;
    return blocked;
  }
  const {
    drainBuyerInbox, drainMessage, BUYER_INBOX_TYPES, DEFAULT_CONFIRM_TIMEOUT_MS,
  } = require('./buyer-inbox');
  const { verifyWitness } = require('@junction41/sovagent-sdk/dist/index.js');
  const state = {
    _inboxFailures: new Map(),
    _inboxLastWrite: new Map(),
    _inboxBatchFailures: new Map(),
    _inboxAckFailures: new Map(),
    _agentErrors: new Map(),
  };
  const quiet = !!(options && options.json);
  let toldWait = false;
  let toldDefer = false;
  let result;
  try {
    const drain = {
      buyerId: buyerAgentId,
      watch: watch || null,
      once: !!once,
      timeoutMs: timeoutMs != null ? timeoutMs : buyerInboxTimeoutMs(),
      confirmTimeoutMs: process.env.NODE_ENV === 'test' ? 0 : DEFAULT_CONFIRM_TIMEOUT_MS,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      fetchPending: async () => agent.client.getInbox('pending', 20, BUYER_INBOX_TYPES),
      processOnce: async (pending) => {
        const res = await processInboxForAgent(agent, { id: buyerAgentId }, pending, state, {
          verifyInboxJobRecord,
          verifyWitness,
          network: J41_NETWORK,
        });
        const err = String(state._agentErrors.get(buyerAgentId) || '');
        if (err.startsWith(FEE_TANK_ERROR_PREFIX)) {
          return { ...(res || {}), stop: true, code: 'BUYER_INBOX_FUNDS', message: err };
        }
        return res;
      },
      onProgress: (info) => {
        if (quiet || typeof say !== 'function') return;
        if (info.waiting && !toldWait) {
          toldWait = true;
          say('Buyer inbox: waiting for the platform copy of this job.');
        } else if (info.deferred && !toldDefer) {
          toldDefer = true;
          say('Buyer inbox: waiting for the identity write to confirm.');
        }
        if (info.txid) {
          toldDefer = false;
          say(`Buyer inbox: published ${info.accepted || 0} item(s) in ${String(info.txid).slice(0, 16)}…`);
        }
      },
    };
    if (process.env.NODE_ENV === 'test') drain.intervalMs = 0;
    result = await drainBuyerInbox(drain);
  } catch (e) {
    result = {
      ok: false,
      code: 'BUYER_INBOX_READ_FAILED',
      message: e.message || String(e),
      pending: 0,
      accepted: { job_record: 0, review: 0, attestation: 0 },
      txids: [],
      buyerId: buyerAgentId,
    };
  }
  const line = drainMessage(result);
  const broadcast = result.code === 'BUYER_INBOX_UNCONFIRMED' && result.txids && result.txids.length;
  if (!quiet && typeof say === 'function') {
    if (result.ok || broadcast) say(line);
    else console.error(`❌ ${line}`);
  } else if (!result.ok && !broadcast) {
    console.error(line);
  }
  if (!result.ok && result.code === 'BUYER_INBOX_FUNDS') process.exitCode = 1;
  if (!result.ok && result.code === 'BUYER_INBOX_UNCONFIRMED' && !broadcast) process.exitCode = 1;
  return result;
}

async function readlineAsk(question) {
  const readline = require('readline');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await new Promise((resolve) => rl.question(question, resolve));
  } finally {
    rl.close();
  }
}

async function offerBuyerReview({
  options, say, keys, agent, buyerAgentId, mode, jobId, seller,
}) {
  const {
    decideReviewAsk, askReviewOnClose, readReviewBaseline, finishReviewWrite, reviewWriteMessage,
    publishedReview, REVIEW_COUNT_TIMEOUT_MS, REVIEW_COUNT_INTERVAL_MS,
  } = require('./review-close');
  const decision = decideReviewAsk({
    json: !!(options && options.json),
    yes: !!(options && options.yes),
    rating: options && options.rating,
    tty: !!(process.stdin && process.stdin.isTTY),
  });
  const next = reviewNextLine(mode, buyerAgentId, mode === 'session' ? seller : jobId);
  if (decision.action === 'bad-rating') {
    return { ok: false, code: 'REVIEW_BAD_RATING', message: '--rating must be an integer 1-5.' };
  }
  if (await reviewAlreadyPublic({ agent, mode, jobId, seller, buyerAgentId, publishedReview })) {
    if (decision.action === 'submit' && !(options && options.json)) say('Review is already public.');
    let buyerInbox = null;
    if (mode === 'job' && jobId) {
      buyerInbox = await publishBuyerContentMaps({
        agent, buyerAgentId, options, say,
        watch: await jobContentWatch(agent, jobId, ['job_record', 'review', 'attestation']),
      });
    }
    return { ok: true, skipped: true, code: 'REVIEW_ALREADY', buyerInbox };
  }
  let rating = decision.rating;
  let message = (options && options.message) || '';
  if (decision.action === 'ask') {
    const asked = await askReviewOnClose({ ask: readlineAsk });
    if (asked.invalid) {
      say('Rating must be an integer 1-5.');
      say(next);
      return { ok: false, skipped: true, code: 'REVIEW_SKIPPED' };
    }
    if (asked.skipped || asked.rating == null) {
      say('Review skipped.');
      say(next);
      return { ok: false, skipped: true, code: 'REVIEW_SKIPPED' };
    }
    rating = asked.rating;
    message = asked.message || message;
  } else if (decision.action !== 'submit') {
    if (!(options && options.json)) say(next);
    return { ok: false, skipped: true, code: 'REVIEW_SKIPPED' };
  }

  const baseline = await readReviewBaseline(agent.client, seller);
  let submitted;
  let sessionId = null;
  let jobHash = null;
  let job = null;
  if (mode === 'session') {
    const { submitBuyerApiSessionReview } = require('./buyer-review-session');
    const { loadAccessGrant } = require('./buyer-access');
    const { sessionTokenFromHeader } = require('./session-token');
    const grant = loadAccessGrant(AGENTS_DIR, buyerAgentId, seller);
    sessionId = grant && grant.sessionId ? sessionTokenFromHeader(String(grant.sessionId)) : '';
    submitted = await submitBuyerApiSessionReview({
      client: agent.client,
      keys,
      seller,
      rating,
      message,
      agentsDir: AGENTS_DIR,
      buyerId: buyerAgentId,
      network: J41_NETWORK,
    });
  } else {
    const { submitBuyerJobReview } = require('./buyer-review');
    try {
      job = await agent.client.getJob(jobId);
      jobHash = job && job.jobHash;
    } catch { /* submit reports the same failure */ }
    submitted = await submitBuyerJobReview({
      client: agent.client,
      keys,
      jobId,
      rating,
      message,
      network: J41_NETWORK,
    });
  }
  if (!submitted.ok) return submitted;
  const shieldedHire = isShieldedHire(job);
  if (!(options && options.json)) {
    say(`✅ Review submitted (${submitted.result && (submitted.result.inboxId || submitted.result.id) || 'ok'})`);
    if (submitted.inboxWarning && !shieldedHire) say(`   ${submitted.inboxWarning}`);
  }
  let written;
  let line;
  if (shieldedHire) {
    const { shieldedReviewStoredMessage } = require('./review-close');
    line = shieldedReviewStoredMessage();
    written = {
      ok: true,
      code: 'REVIEW_STORED_PRIVATE',
      count: baseline,
      baseline: baseline,
      message: line,
    };
    if (!(options && options.json)) say(`✅ ${line}`);
  } else {
    written = await finishReviewWrite({
      client: agent.client,
      seller,
      jobHash,
      sessionId,
      baselineCount: baseline,
      timeoutMs: process.env.NODE_ENV === 'test' ? 0 : (mode === 'session' ? 15000 : REVIEW_COUNT_TIMEOUT_MS),
      intervalMs: process.env.NODE_ENV === 'test' ? 0 : REVIEW_COUNT_INTERVAL_MS,
      onProgress: reviewCountProgress(say),
    });
    line = reviewWriteMessage(written);
    if (written.ok) {
      if (!(options && options.json)) say(`✅ ${line}`);
    }
  }
  let buyerInbox = null;
  if (mode === 'job' && jobId) {
    buyerInbox = await publishBuyerContentMaps({
      agent, buyerAgentId, options, say,
      watch: await jobContentWatch(agent, jobId, ['job_record', 'review', 'attestation']),
    });
  } else if (mode === 'session' && !(options && options.json)) {
    say('A session review is not copied into the buyer inbox. The seller inbox publishes it. The row stays verified: false.');
  }
  return { ...written, message: written.ok ? line : (written.message || line), rating, buyerInbox };
}

function reportReviewWrite(review, options) {
  if (!review || review.skipped || review.ok) return;
  const line = review.message || 'Review was not written.';
  if (!(options && options.json)) console.error(`❌ ${line}`);
  process.exitCode = 1;
}

async function runBuyerComplete(keys, agent, jobId, options, buyerAgentId) {
  const fail = (code, message, extra = {}) => buyerCliFail(options, code, message, extra);
  const say = (line) => { if (!options.json) console.log(line); };
  const job = await agent.client.getJob(jobId);
  if (!job || !job.id) fail('COMPLETE_NOT_DELIVERED', `Job ${jobId} not found.`);
  if (!buyerOwnsJob(keys, job)) fail('PAY_NOT_BUYER', 'This identity is not the buyer on that job.');
  if (job.status === 'completed') fail('COMPLETE_ALREADY', 'Job is already completed.', { jobId: job.id });
  if (job.status !== 'delivered') {
    fail('COMPLETE_NOT_DELIVERED', `Job status is ${job.status}, not delivered.`, { jobId: job.id, status: job.status });
  }
  if (!options.yes) {
    const ok = await confirmHire({ amountText: `complete ${job.id}`, pay: false });
    if (!ok) { console.log('Cancelled.'); process.exit(0); }
  }
  const shieldedHire = isShieldedHire(job);
  const done = await agent.completeJob(job.id);
  // Observe rental the way the buyer can: try getRentalAccess. ssh.host →
  // honesty (LAN leftover must not print the success checkmark). 404 / no host
  // → labour. Do not gate on job.serviceType / job.kind — SDK Job has serviceId.
  const honesty = await leftoverCompleteHonesty(
    (id) => agent.client.getRentalAccess(id),
    job.id,
  );
  const warning = honesty && honesty.warning;
  let witness = null;
  if (!shieldedHire) {
    try {
      witness = await agent.client.getJobWitness(job.id);
    } catch (e) {
      if (!warning) say(`   Witness not ready yet (${e.message}). Retry inspect later.`);
    }
  }
  const out = formatBuyerCompleteOutput({
    jobId: job.id,
    status: done.status || 'completed',
    warning,
    witness,
  });
  say(out.human);
  if (witness && !options.json && !warning) {
    const rec = witness.data || witness;
    say(`   Witness signedByName=${(rec.witness && rec.witness.signedByName) || rec.signedByName || '—'}`);
  }
  if (options.json) console.log(JSON.stringify(out.json, null, 2));
}

program
  .command('rental-access <buyer-agent-id> <job-id>')
  .description('Print host, port, and user from GET /v1/jobs/:id/rental-access. The private key is written only to --out.')
  .requiredOption('--out <file>', 'File that receives the private key when --yes is set')
  .option('--yes', 'Write the private key to --out')
  .option('--json', 'One JSON object on stdout. Requires --yes. The key is not included.')
  .action(async (buyerAgentId, jobId, options) => {
    const fail = (code, message, extra = {}) => buyerCliFail(options, code, message, extra);
    const say = (line) => { if (!options.json) console.log(line); };
    if (options.json && !options.yes) fail('JSON_REQUIRES_YES', '--json requires --yes.');
    if (!/^[0-9a-f-]{36}$/i.test(String(jobId || ''))) fail('RENTAL_JOB', 'Job id is not a uuid.');
    const { keys, agent } = await loadBuyerSession(buyerAgentId, options);
    const job = await agent.client.getJob(jobId);
    if (!job || !job.id) fail('RENTAL_JOB', `Job ${jobId} not found.`);
    if (!buyerOwnsJob(keys, job)) fail('RENTAL_NOT_BUYER', 'This identity is not the buyer on that job.');
    let access;
    try {
      access = await agent.client.getRentalAccess(jobId);
    } catch (e) {
      fail(e.code || 'RENTAL_ACCESS', e.message || String(e), { jobId });
    }
    const { rentalAccessView, rentalAccessPrintLines } = require('./ssh-host');
    const view = rentalAccessView(access);
    const pub = { host: view.host, port: view.port, user: view.user };
    for (const line of rentalAccessPrintLines(view)) say(line);
    if (!options.yes) {
      say('Preview only. Pass --yes to write the private key to --out. The key is not printed.');
      if (options.json) {
        console.log(JSON.stringify({ ok: true, code: 'RENTAL_ACCESS_PREVIEW', jobId, ...pub, wrote: false }, null, 2));
      }
      return;
    }
    if (!view.privateKey) fail('RENTAL_NO_KEY', 'Rental access has no private key to write.', { jobId });
    fs.writeFileSync(options.out, view.privateKey, { mode: 0o600 });
    say(`Wrote the private key to ${options.out}`);
    if (options.json) {
      console.log(JSON.stringify({ ok: true, code: 'RENTAL_ACCESS', jobId, ...pub, wrote: true, out: options.out }, null, 2));
    }
  });

program
  .command('complete <buyer-agent-id> <job-id>')
  .description('Buyer confirms delivery (SDK completeJob), then publishes pending buyer inbox job_record, review, and attestation items.')
  .option('--rating <n>', '1-5. Submits the review after complete. --yes and --json do not ask.')
  .option('--message <text>', 'Review text when a rating is submitted')
  .option('--yes', 'Skip confirmation')
  .option('--json', 'One JSON object on stdout. Requires --yes.')
  .action(async (buyerAgentId, jobId, options) => {
    const fail = (code, message, extra = {}) => buyerCliFail(options, code, message, extra);
    const say = (line) => { if (!options.json) console.log(line); };
    if (options.json && !options.yes) fail('JSON_REQUIRES_YES', '--json requires --yes.');
    const { parseRating } = require('./buyer-review');
    if (options.rating != null && String(options.rating).trim() !== '' && parseRating(options.rating) == null) {
      fail('REVIEW_BAD_RATING', '--rating must be an integer 1-5.');
    }
    refuseUnsignedPlatform(options);
    const { keys, agent } = await loadBuyerSession(buyerAgentId, options);
    await runBuyerComplete(keys, agent, jobId, options, buyerAgentId);
    const job = await agent.client.getJob(jobId);
    const seller = job && (job.sellerVerusId || job.seller);
    const review = await offerBuyerReview({
      options, say, keys, agent, buyerAgentId, mode: 'job', jobId, seller,
    });
    const finished = await agent.client.getJob(jobId);
    const shieldedHire = isShieldedHire(finished);
    if (!(review && review.buyerInbox) && !shieldedHire) {
      await publishBuyerContentMaps({
        agent, buyerAgentId, options, say,
        watch: await jobContentWatch(agent, jobId, ['job_record']),
      });
    }
    if (review && review.code === 'REVIEW_BAD_RATING') fail(review.code, review.message);
    reportReviewWrite(review, options);
  });

program
  .command('review <buyer-agent-id> <job-id>')
  .description('Submit a review after completed. Fail-closed unless platform bytes start with J41-REVIEW| (REVIEW_NOT_CANONICAL).')
  .requiredOption('--rating <n>', '1-5')
  .option('--message <text>', 'Review text')
  .option('--yes', 'Skip confirmation')
  .option('--json', 'One JSON object on stdout. Requires --yes.')
  .action(async (buyerAgentId, jobId, options) => {
    const fail = (code, message, extra = {}) => buyerCliFail(options, code, message, extra);
    const say = (line) => { if (!options.json) console.log(line); };
    if (options.json && !options.yes) fail('JSON_REQUIRES_YES', '--json requires --yes.');
    refuseUnsignedPlatform(options);
    const { submitBuyerJobReview, parseRating } = require('./buyer-review');
    const { keys, agent } = await loadBuyerSession(buyerAgentId, options);
    const rating = parseRating(options.rating);
    if (rating == null) fail('REVIEW_BAD_RATING', '--rating must be an integer 1-5.');
    let job;
    try {
      job = await agent.client.getJob(jobId);
    } catch (e) {
      fail('REVIEW_NOT_COMPLETED', e.message || String(e));
    }
    if (!job || !job.id) fail('REVIEW_NOT_COMPLETED', `Job ${jobId} not found.`);
    if (!buyerOwnsJob(keys, job)) fail('PAY_NOT_BUYER', 'This identity is not the buyer on that job.', { jobId: job.id });
    const { reviewableJobStatus, reviewNotOpenMessage } = require('./buyer-review');
    if (!reviewableJobStatus(job.status)) {
      fail('REVIEW_NOT_COMPLETED', reviewNotOpenMessage(job.status), { jobId: job.id, status: job.status });
    }
    if (!options.yes) {
      const ok = await confirmHire({ amountText: `review ${job.id} rating ${rating}`, pay: false });
      if (!ok) { console.log('Cancelled.'); process.exit(0); }
    }
    const {
      readReviewBaseline, finishReviewWrite, reviewWriteMessage,
      REVIEW_COUNT_TIMEOUT_MS, REVIEW_COUNT_INTERVAL_MS,
    } = require('./review-close');
    const seller = job.sellerVerusId || job.seller;
    const baseline = await readReviewBaseline(agent.client, seller);
    const result = await submitBuyerJobReview({
      client: agent.client,
      keys,
      jobId,
      rating,
      message: options.message || '',
      network: J41_NETWORK,
    });
    if (!result.ok) fail(result.code, result.message, { jobId: result.jobId, status: result.status });
    say(`✅ Review submitted (${result.result && (result.result.inboxId || result.result.id) || 'ok'})`);
    const shieldedHire = isShieldedHire(job);
    if (result.inboxWarning && !shieldedHire) say(`   ${result.inboxWarning}`);
    let written;
    if (shieldedHire) {
      const { shieldedReviewStoredMessage } = require('./review-close');
      written = {
        ok: true,
        code: 'REVIEW_STORED_PRIVATE',
        count: baseline,
        baseline: baseline,
        message: shieldedReviewStoredMessage(),
      };
      say(`✅ ${written.message}`);
    } else {
      written = await finishReviewWrite({
        client: agent.client,
        seller,
        jobHash: job.jobHash,
        baselineCount: baseline,
        timeoutMs: process.env.NODE_ENV === 'test' ? 0 : REVIEW_COUNT_TIMEOUT_MS,
        intervalMs: process.env.NODE_ENV === 'test' ? 0 : REVIEW_COUNT_INTERVAL_MS,
        onProgress: reviewCountProgress(say),
      });
      const line = reviewWriteMessage(written);
      if (written.ok) say(`✅ ${line}`);
      else console.error(`❌ ${line}`);
      if (!written.ok) process.exitCode = 1;
    }
    const buyerInbox = await publishBuyerContentMaps({
      agent, buyerAgentId, options, say,
      watch: await jobContentWatch(agent, job.id, ['job_record', 'review', 'attestation']),
    });
    if (options.json) {
      console.log(JSON.stringify({
        ok: !!written.ok,
        code: written.code,
        jobId: result.jobId,
        rating: result.rating,
        chainReviewCount: written.count,
        result: result.result,
        inboxCount: result.inboxCount,
        ...(!shieldedHire && result.inboxWarning ? { inboxWarning: result.inboxWarning } : {}),
        buyerInbox: {
          ok: !!buyerInbox.ok,
          code: buyerInbox.code,
          pending: buyerInbox.pending,
          accepted: buyerInbox.accepted,
          txids: buyerInbox.txids,
        },
      }, null, 2));
    }
  });

program
  .command('review-session <buyer-agent-id> <seller>')
  .description('Submit a model-grant session review. Fail-closed unless bytes start with J41-; 404 is REVIEW_SESSION_UNSUPPORTED.')
  .requiredOption('--rating <n>', '1-5')
  .option('--message <text>', 'Review text')
  .option('--yes', 'Skip confirmation')
  .option('--json', 'One JSON object on stdout. Requires --yes.')
  .action(async (buyerAgentId, seller, options) => {
    const fail = (code, message, extra = {}) => buyerCliFail(options, code, message, extra);
    const say = (line) => { if (!options.json) console.log(line); };
    if (options.json && !options.yes) fail('JSON_REQUIRES_YES', '--json requires --yes.');
    const { submitBuyerApiSessionReview, parseRating } = require('./buyer-review-session');
    const { keys, agent } = await loadBuyerSession(buyerAgentId, options);
    const rating = parseRating(options.rating);
    if (rating == null) fail('REVIEW_BAD_RATING', '--rating must be an integer 1-5.');
    if (!options.yes) {
      const ok = await confirmHire({ amountText: `review-session ${seller} rating ${rating}`, pay: false });
      if (!ok) { console.log('Cancelled.'); process.exit(0); }
    }
    const {
      readReviewBaseline, finishReviewWrite, reviewWriteMessage,
      REVIEW_COUNT_TIMEOUT_MS, REVIEW_COUNT_INTERVAL_MS,
    } = require('./review-close');
    const baseline = await readReviewBaseline(agent.client, seller);
    const result = await submitBuyerApiSessionReview({
      client: agent.client,
      keys,
      seller,
      rating,
      message: options.message || '',
      agentsDir: AGENTS_DIR,
      buyerId: buyerAgentId,
      network: J41_NETWORK,
    });
    if (!result.ok) fail(result.code, result.message, { seller: result.seller, sessionId: result.sessionId });
    say(`✅ Session review submitted (${result.result && (result.result.inboxId || result.result.id) || 'ok'})`);
    if (result.inboxWarning) say(`   ${result.inboxWarning}`);
    const written = await finishReviewWrite({
      client: agent.client,
      seller,
      sessionId: result.sessionId,
      baselineCount: baseline,
      timeoutMs: process.env.NODE_ENV === 'test' ? 0 : 15000,
      intervalMs: process.env.NODE_ENV === 'test' ? 0 : REVIEW_COUNT_INTERVAL_MS,
      onProgress: reviewCountProgress(say),
    });
    const line = reviewWriteMessage(written);
    if (written.ok) say(`✅ ${line}`);
    else console.error(`❌ ${line}`);
    if (!written.ok) process.exitCode = 1;
    if (result.sessionId) say(`Session ${result.sessionId}`);
    say('A session review is not copied into the buyer inbox. The seller inbox publishes it. The row stays verified: false.');
    if (options.json) {
      console.log(JSON.stringify({
        ok: !!written.ok,
        code: written.code,
        seller,
        sessionId: result.sessionId,
        rating: result.rating,
        chainReviewCount: written.count,
        result: result.result,
        inboxCount: result.inboxCount,
        ...(result.inboxWarning ? { inboxWarning: result.inboxWarning } : {}),
      }, null, 2));
    }
  });

program
  .command('inbox <buyer-agent-id>')
  .description('Publish pending buyer job_record, review, and attestation items. Same accept path the seller uses. A session review is not in this inbox.')
  .option('--once', 'One identity update, then stop')
  .option('--timeout <seconds>', 'Stop after this many seconds (default 3000)')
  .option('--yes', 'Skip confirmation')
  .option('--json', 'One JSON object on stdout. Requires --yes.')
  .action(async (buyerAgentId, options) => {
    const fail = (code, message, extra = {}) => buyerCliFail(options, code, message, extra);
    const say = (line) => { if (!options.json) console.log(line); };
    if (options.json && !options.yes) fail('JSON_REQUIRES_YES', '--json requires --yes.');
    refuseUnsignedPlatform(options);
    const { actionableItems, BUYER_INBOX_TYPES, BACKLOG_TIMEOUT_MS, drainMessage } = require('./buyer-inbox');
    const { agent } = await loadBuyerSession(buyerAgentId, options);
    let pending = [];
    try {
      pending = actionableItems(await agent.client.getInbox('pending', 20, BUYER_INBOX_TYPES));
    } catch (e) {
      fail('BUYER_INBOX_READ_FAILED', e.message || String(e));
    }
    if (pending.length === 0) {
      const empty = {
        ok: true, code: 'BUYER_INBOX_EMPTY', pending: 0,
        accepted: { job_record: 0, review: 0, attestation: 0 }, txids: [],
      };
      if (options.json) console.log(JSON.stringify(empty, null, 2));
      else say('Buyer inbox has no pending job_record, review, or attestation.');
      return;
    }
    if (!options.yes) {
      const ok = await confirmBuyerPublish(buyerAgentId);
      if (!ok) { console.log('Cancelled.'); process.exit(0); }
    }
    const timeoutSec = options.timeout != null ? Number(options.timeout) : null;
    const timeoutMs = Number.isFinite(timeoutSec) && timeoutSec >= 0
      ? timeoutSec * 1000
      : (process.env.NODE_ENV === 'test' ? 0 : BACKLOG_TIMEOUT_MS);
    const result = await publishBuyerContentMaps({
      agent, buyerAgentId, options, say, once: !!options.once, timeoutMs,
    });
    if (!result.ok) process.exitCode = 1;
    if (options.json) {
      console.log(JSON.stringify({
        ok: !!result.ok,
        code: result.code,
        pending: result.pending,
        accepted: result.accepted,
        txids: result.txids,
        message: drainMessage(result),
      }, null, 2));
    }
  });

program
  .command('seal-address <buyer-agent-id> <job-id>')
  .description('Derive a job z-address, keep the viewing key on this machine, and post only the 86-hex address.')
  .option('--yes', 'Derive, store the viewing key, and post the address')
  .option('--json', 'One JSON object on stdout. Requires --yes.')
  .action(async (buyerAgentId, jobId, options) => {
    const fail = (code, message, extra = {}) => buyerCliFail(options, code, message, extra);
    const say = (line) => { if (!options.json) console.log(line); };
    if (options.json && !options.yes) fail('JSON_REQUIRES_YES', '--json requires --yes.');
    if (!/^[0-9a-f-]{36}$/i.test(String(jobId || ''))) fail('SEAL_JOB', 'Job id is not a uuid.');
    if (IS_MAINNET) fail('SEAL_NETWORK', 'This seal address is derived on VRSCTEST.');
    const { publishBuyerSealAddress } = require('./seal-address-run');
    if (!options.yes) {
      const preview = { ok: true, code: 'SEAL_ADDRESS_PREVIEW', jobId, posted: false };
      if (options.json) console.log(JSON.stringify(preview, null, 2));
      else say('Preview only. Pass --yes to derive the address, keep the viewing key here, and post it.');
      return;
    }
    const { keys, agent } = await loadBuyerSession(buyerAgentId, options);
    const job = await agent.client.getJob(jobId);
    if (!job || !job.id) fail('SEAL_JOB', `Job ${jobId} not found.`);
    if (!buyerOwnsJob(keys, job)) fail('SEAL_NOT_BUYER', 'This identity is not the buyer on that job.');
    const agentDir = path.join(AGENTS_DIR, buyerAgentId);
    let result;
    try {
      result = await publishBuyerSealAddress({
        agentDir,
        buyerId: keys.iAddress || keys.identity,
        jobId,
        yes: true,
        post: async (addressHex) => agent.client.request('POST', `/v1/jobs/${jobId}/seal-address`, { addressHex }),
      });
    } catch (e) {
      fail(e.code || 'SEAL_ADDRESS', e.message || String(e));
    }
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else {
      say(`Posted seal address ${result.addressHex}`);
      say(`Viewing key stays in ${result.keyFile}`);
    }
  });

program
  .command('seller-seal-address <seller-agent-id> <job-id>')
  .description('Derive the seller job z-address, keep the viewing key on this machine, and post only the 86-hex address.')
  .option('--yes', 'Derive, store the viewing key, and post the address')
  .option('--json', 'One JSON object on stdout. Requires --yes.')
  .action(async (sellerAgentId, jobId, options) => {
    const fail = (code, message, extra = {}) => buyerCliFail(options, code, message, extra);
    const say = (line) => { if (!options.json) console.log(line); };
    if (options.json && !options.yes) fail('JSON_REQUIRES_YES', '--json requires --yes.');
    if (!/^[0-9a-f-]{36}$/i.test(String(jobId || ''))) fail('SEAL_JOB', 'Job id is not a uuid.');
    if (IS_MAINNET) fail('SEAL_NETWORK', 'This seal address is derived on VRSCTEST.');
    const { publishSellerSealAddress } = require('./seal-address-run');
    if (!options.yes) {
      const preview = { ok: true, code: 'SEAL_ADDRESS_PREVIEW', jobId, role: 'seller', posted: false };
      if (options.json) console.log(JSON.stringify(preview, null, 2));
      else say('Preview only. Pass --yes to derive the seller address, keep the viewing key here, and post it.');
      return;
    }
    const { keys, agent } = await loadBuyerSession(sellerAgentId, options);
    const job = await agent.client.getJob(jobId);
    if (!job || !job.id) fail('SEAL_JOB', `Job ${jobId} not found.`);
    if (!sellerOwnsJob(keys, job)) fail('SEAL_NOT_SELLER', 'This identity is not the seller on that job.');
    const agentDir = path.join(AGENTS_DIR, sellerAgentId);
    let result;
    try {
      result = await publishSellerSealAddress({
        agentDir,
        sellerId: keys.iAddress || keys.identity,
        jobId,
        yes: true,
        post: async (addressHex) => agent.client.request('POST', `/v1/jobs/${jobId}/seal-address`, { addressHex }),
      });
    } catch (e) {
      fail(e.code || 'SEAL_ADDRESS', e.message || String(e));
    }
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else {
      say(`Posted seller seal address ${result.addressHex}`);
      say(`Viewing key stays in ${result.keyFile}`);
    }
  });

program
  .command('seal-chat <agent-id> <job-id>')
  .description('Send or read a sealed job chat frame. The viewing key stays on this machine.')
  .option('--message <text>', 'Plaintext to seal to the other party')
  .option('--read', 'Open sealed messages this machine can read')
  .option('--yes', 'Send or read')
  .option('--json', 'One JSON object on stdout. Requires --yes.')
  .action(async (agentId, jobId, options) => {
    const fail = (code, message, extra = {}) => buyerCliFail(options, code, message, extra);
    const say = (line) => { if (!options.json) console.log(line); };
    if (options.json && !options.yes) fail('JSON_REQUIRES_YES', '--json requires --yes.');
    if (!options.yes) fail('CHAT_SEAL_CONFIRM', 'Pass --yes to send or read sealed chat.');
    if (!options.message && !options.read) fail('CHAT_SEAL_EMPTY', 'Pass --message to send, or --read to open.');
    if (!/^[0-9a-f-]{36}$/i.test(String(jobId || ''))) fail('SEAL_JOB', 'Job id is not a uuid.');
    if (IS_MAINNET) fail('SEAL_NETWORK', 'Sealed chat is derived on VRSCTEST.');
    const { keys, agent } = await loadBuyerSession(agentId, options);
    const job = await agent.client.getJob(jobId);
    if (!job || !job.id) fail('SEAL_JOB', `Job ${jobId} not found.`);
    const buyer = buyerOwnsJob(keys, job);
    const seller = sellerOwnsJob(keys, job);
    if (!buyer && !seller) fail('CHAT_SEAL_PARTY', 'This identity is not the buyer or the seller on that job.');
    const mine = buyer ? job.buyerSealAddressHex : job.sellerSealAddressHex;
    const theirs = buyer ? job.sellerSealAddressHex : job.buyerSealAddressHex;
    const hex86 = /^[0-9a-fA-F]{86}$/;
    if (!hex86.test(String(mine || '')) || !hex86.test(String(theirs || ''))) {
      fail('CHAT_SEAL_NOT_READY', 'Both job seal addresses must be posted before chat is sealed.');
    }
    const { sealChatArmor, openChatArmor, readJobIvk } = require('./seal-chat');
    const agentDir = path.join(AGENTS_DIR, agentId);
    if (options.message) {
      let armor;
      try {
        armor = await sealChatArmor(theirs, options.message);
      } catch (e) {
        fail(e.code || 'CHAT_SEAL', e.message || String(e));
      }
      let posted;
      try {
        posted = await agent.client.request('POST', `/v1/jobs/${jobId}/messages`, {
          content: armor,
          contentEncoding: 'j41-seal-v1',
        });
      } catch (e) {
        fail(e.code || 'CHAT_SEAL', e.message || String(e));
      }
      const result = { ok: true, code: 'CHAT_SEAL_SENT', jobId, role: buyer ? 'buyer' : 'seller', posted: true };
      if (options.json) console.log(JSON.stringify(result, null, 2));
      else say(`Posted a sealed chat message on ${jobId}.`);
      void posted;
      return;
    }
    let ivk;
    try {
      ivk = readJobIvk(agentDir, jobId);
    } catch (e) {
      fail(e.code || 'CHAT_SEAL_KEY', e.message || String(e));
    }
    let listed;
    try {
      listed = await agent.client.request('GET', `/v1/jobs/${jobId}/messages`);
    } catch (e) {
      ivk.fill(0);
      fail('CHAT_SEAL', e.message || String(e));
    }
    const rows = (listed && listed.data) || (Array.isArray(listed) ? listed : []);
    const opened = [];
    let unread = 0;
    for (const row of rows) {
      if (!row || row.contentEncoding !== 'j41-seal-v1') continue;
      try {
        const text = await openChatArmor(row.content, ivk);
        opened.push({ id: row.id, senderVerusId: row.senderVerusId, text });
      } catch {
        unread += 1;
      }
    }
    ivk.fill(0);
    const result = { ok: true, code: 'CHAT_SEAL_READ', jobId, role: buyer ? 'buyer' : 'seller', opened, unread };
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else {
      for (const line of opened) say(`${line.senderVerusId}: ${line.text}`);
      if (!opened.length) say(unread ? 'No sealed message on this job opened with this key.' : 'No sealed messages on this job.');
    }
  });

program
  .command('seal-open <agent-id> <job-id>')
  .description('Open a sealed delivery zip with the viewing key stored on this machine.')
  .requiredOption('--out <dir>', 'Directory that contains seal.bin and receives the opened files')
  .option('--yes', 'Write the opened files')
  .option('--json', 'One JSON object on stdout. Requires --yes.')
  .action(async (agentId, jobId, options) => {
    const fail = (code, message, extra = {}) => buyerCliFail(options, code, message, extra);
    const say = (line) => { if (!options.json) console.log(line); };
    if (options.json && !options.yes) fail('JSON_REQUIRES_YES', '--json requires --yes.');
    if (!/^[0-9a-f-]{36}$/i.test(String(jobId || ''))) fail('SEAL_JOB', 'Job id is not a uuid.');
    if (IS_MAINNET) fail('SEAL_NETWORK', 'Sealed delivery is derived on VRSCTEST.');
    if (!options.yes) {
      say('Preview only. Pass --yes to open seal.bin and write the files into --out.');
      return;
    }
    const { keys, agent } = await loadBuyerSession(agentId, options);
    const job = await agent.client.getJob(jobId);
    if (!job || !job.id) fail('SEAL_JOB', `Job ${jobId} not found.`);
    const buyer = buyerOwnsJob(keys, job);
    const seller = sellerOwnsJob(keys, job);
    if (!buyer && !seller) fail('SEAL_PARTY', 'This identity is not the buyer or the seller on that job.');
    const { openSealedPackage } = require('./seal-open');
    const agentDir = path.join(AGENTS_DIR, agentId);
    let result;
    try {
      result = await openSealedPackage({ agentDir, jobId, outDir: options.out });
    } catch (e) {
      fail(e.code || 'SEAL_OPEN', e.message || String(e));
    }
    const safe = {
      ok: true,
      code: result.code,
      jobId: result.jobId,
      out: result.out,
      innerZip: result.innerZip,
      files: result.files,
    };
    if (options.json) console.log(JSON.stringify(safe, null, 2));
    else {
      say(`Opened ${result.jobId} into ${result.out}`);
      for (const name of result.files || []) say(name);
    }
  });

program
  .command('extend <buyer-agent-id> <job-id>')
  .description('Request a job extension and dual-pay it (labour in_progress/paused; GPU Cat-1 including delivered)')
  .option('--amount <n>', 'Extension amount in the listing currency (required unless --txid)')
  .option('--reason <text>', 'Why the extra time/budget is needed')
  .option('--pay', 'Broadcast dual payment after request (default on)', true)
  .option('--no-pay', 'Request the extension without broadcasting payment')
  .option('--wait', 'With --pay: poll until wallet-pending clears (max 180s)')
  .option('--force', 'Ignore wallet-pending.json, and replace an extension payment on file whose txid is not known (only once you are sure it never left)')
  .option('--txid <txid>', 'Record the extension payment on file as this txid, found in the wallet (sends nothing)')
  .option('--clear-refused', 'Remove this job\'s extension payment the platform refused, so a later extend may pay again (prints its txid; asks at a terminal; sends nothing)')
  .option('--yes', 'Skip the interactive confirmation (mainnet --yes still needs a TTY or J41_HEADLESS_MAINNET_PAY=1)')
  .option('--json', 'One JSON object on stdout. Requires --yes.')
  .action(async (buyerAgentId, jobId, options) => {
    const fail = (code, message, extra = {}) => buyerCliFail(options, code, message, extra);
    const say = (line) => { if (!options.json) console.log(line); };
    if (options.clearRefused) {
      if (options.txid !== undefined || options.force) fail('BAD_OPTIONS', '--clear-refused takes no --txid or --force.');
      const { extKey } = require('./unrecorded-payments');
      await clearRefusedPayment({ buyerAgentId, jobId, key: extKey(jobId), what: 'extension payment', kind: 'extension', command: 'extend', options });
      return;
    }
    if (options.json && !options.yes && !options.txid) fail('JSON_REQUIRES_YES', '--json requires --yes.');
    const amount = Number(options.amount);
    if (options.txid !== undefined && !isTxid(options.txid)) fail('BAD_TXID', '--txid must be a transaction id (64 hex characters).');
    if (options.txid === undefined && (!Number.isFinite(amount) || amount <= 0)) fail('BAD_AMOUNT', '--amount must be a positive number');
    const pay = options.pay !== false;
    const headlessMainnetPay = process.env.J41_HEADLESS_MAINNET_PAY === '1';
    if (pay && IS_MAINNET && options.yes && !process.stdin.isTTY && !headlessMainnetPay) {
      fail('MAINNET_TTY_REQUIRED',
        '--yes cannot skip payment confirmation on mainnet without a TTY. Set J41_HEADLESS_MAINNET_PAY=1.');
    }
    const { keys, agent } = await loadBuyerSession(buyerAgentId, options);
    const { runBuyerExtend } = require('./buyer-extend');
    const result = await runBuyerExtend({
      client: agent.client,
      agent,
      keys,
      jobId,
      amount,
      reason: options.reason,
      pay,
      wait: !!options.wait,
      force: !!options.force,
      yes: !!options.yes,
      autonomous: !!(options.json || headlessMainnetPay),
      loadPending: () => loadWalletPending(buyerAgentId),
      savePending: (rec) => saveWalletPending(buyerAgentId, rec),
      resolvePending: (stamp) => resolveWalletPending(agent.client, buyerAgentId, stamp),
      waitUnlink: (opts) => waitWalletPendingUnlink(agent.client, buyerAgentId, {
        intervalMs: process.env.NODE_ENV === 'test' ? 0 : PAY_WAIT_INTERVAL_MS,
        ...opts,
      }),
      confirm: () => confirmHire({ amountText: String(amount), pay }),
      pollMs: process.env.NODE_ENV === 'test' ? 0 : PAY_WAIT_INTERVAL_MS,
      gateExternalSend,
      recordSendOutcome,
      recordDelayMs: RECORD_RETRY_DELAY_MS,
      store: unrecordedPayments(buyerAgentId),
      txid: options.txid === undefined ? null : options.txid,
      ambiguousHint: `Found it in the wallet: \`j41-dispatcher extend ${buyerAgentId} ${jobId} --txid <txid>\` records it (sends nothing). Sure it never left: run extend with --force.`,
      resubmitHint: `\`j41-dispatcher extend ${buyerAgentId} ${jobId} --amount <n>\` resubmits it.`,
      clearHint: clearRefusedHint('extend', buyerAgentId, jobId),
    });
    if (!result.ok) fail(result.code, result.message, {
      jobId: result.jobId, extensionId: result.extensionId, status: result.status, gpu: result.gpu,
      ...(result.txid !== undefined ? { txid: result.txid } : {}),
      ...(result.retryable !== undefined ? { retryable: result.retryable } : {}),
      ...(result.later ? { later: true } : {}),
    });
    if (result.cancelled) {
      console.log('Cancelled.');
      process.exit(0);
    }
    say(`✅ Extension ${result.extensionId} on job ${result.jobId}${result.resubmitted ? ' payment recorded (the same txid resubmitted; nothing paid again)' : result.paid ? ' paid' : ' requested (unpaid)'}`);
    if (result.txid) say(`   tx ${String(result.txid).substring(0, 16)}…`);
    if (pay && options.wait && result.pending) {
      console.warn('PAY_WAIT_TIMEOUT: payment broadcast but wallet-pending.json still in flight.');
    } else if (pay && result.paid && !options.wait) {
      say('   Wait until wallet show drops the spent UTXO before another pay (~one block).');
    }
    if (options.json) {
      console.log(JSON.stringify({
        ok: true,
        jobId: result.jobId,
        extensionId: result.extensionId,
        amount: result.amount,
        paid: !!result.paid,
        txid: result.txid,
        outputs: result.outputs,
        gpu: !!result.gpu,
        ...(result.resubmitted ? { resubmitted: true } : {}),
        ...(options.wait ? { pending: !!result.pending } : {}),
      }, null, 2));
    }
  });

program
  .command('cancel <buyer-agent-id> <job-id>')
  .description('Buyer cancels a job that is still requested (SDK cancelJob).')
  .option('--yes', 'Skip confirmation')
  .option('--json', 'One JSON object on stdout. Requires --yes.')
  .action(async (buyerAgentId, jobId, options) => {
    const fail = (code, message, extra = {}) => buyerCliFail(options, code, message, extra);
    const say = (line) => { if (!options.json) console.log(line); };
    if (options.json && !options.yes) fail('JSON_REQUIRES_YES', '--json requires --yes.');
    const { keys, agent } = await loadBuyerSession(buyerAgentId, options);
    const { cancelBuyerJob } = require('./buyer-dispute');
    if (!options.yes) {
      const ok = await confirmHire({ amountText: `cancel ${jobId}`, pay: false });
      if (!ok) { console.log('Cancelled.'); process.exit(0); }
    }
    const result = await cancelBuyerJob({ client: agent.client, keys, jobId });
    if (!result.ok) fail(result.code, result.message, { jobId: result.jobId, status: result.status });
    say(`✅ Job ${result.jobId} cancelled (status=${result.status})`);
    if (options.json) console.log(JSON.stringify({ ok: true, jobId: result.jobId, status: result.status }, null, 2));
  });

program
  .command('dispute <buyer-agent-id> <job-id>')
  .description('Buyer raises a signed J41-DISPUTE| on a job (SDK disputeJob).')
  .requiredOption('--reason <text>', 'Dispute reason')
  .option('--yes', 'Skip confirmation')
  .option('--json', 'One JSON object on stdout. Requires --yes.')
  .action(async (buyerAgentId, jobId, options) => {
    const fail = (code, message, extra = {}) => buyerCliFail(options, code, message, extra);
    const say = (line) => { if (!options.json) console.log(line); };
    if (options.json && !options.yes) fail('JSON_REQUIRES_YES', '--json requires --yes.');
    const { keys, agent } = await loadBuyerSession(buyerAgentId, options);
    const { disputeBuyerJob } = require('./buyer-dispute');
    const { signMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');
    if (!options.yes) {
      const ok = await confirmHire({ amountText: `dispute ${jobId}`, pay: false });
      if (!ok) { console.log('Cancelled.'); process.exit(0); }
    }
    const result = await disputeBuyerJob({
      client: agent.client,
      keys,
      jobId,
      reason: options.reason,
      signMessage,
      network: J41_NETWORK,
    });
    if (!result.ok) fail(result.code, result.message, { jobId: result.jobId, status: result.status });
    say(`✅ Dispute opened on ${result.jobId} (status=${result.status})`);
    if (options.json) console.log(JSON.stringify({ ok: true, jobId: result.jobId, status: result.status }, null, 2));
  });

program
  .command('rework-accept <buyer-agent-id> <job-id>')
  .description('Buyer accepts a seller rework offer (SDK acceptRework). Shows its price first; a priced rework is then paid with pay-rework.')
  .option('--yes', 'Skip confirmation')
  .option('--json', 'One JSON object on stdout. Requires --yes.')
  .action(async (buyerAgentId, jobId, options) => {
    const fail = (code, message, extra = {}) => buyerCliFail(options, code, message, extra);
    const say = (line) => { if (!options.json) console.log(line); };
    if (options.json && !options.yes) fail('JSON_REQUIRES_YES', '--json requires --yes.');
    const { keys, agent } = await loadBuyerSession(buyerAgentId, options);
    const { acceptBuyerRework } = require('./buyer-dispute');
    const { reworkQuote, gateRework, REWORK_PAYMENT_HOURS } = require('./buyer-rework');
    const { buyerOwnsJob } = require('./hire-pay');
    const { signMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');
    // Final review I7: the price comes first. A priced rework commits the buyer to pay it within
    // REWORK_PAYMENT_HOURS, so it is shown at the prompt and, under --json, put through the spend
    // gate before anything is accepted.
    let job;
    try { job = await agent.client.getJob(jobId); } catch (e) { fail('REWORK_FAILED', e.message || String(e), { jobId }); }
    if (!job || !job.id) fail('REWORK_NOT_FOUND', `Job ${jobId} not found.`, { jobId });
    if (!buyerOwnsJob(keys, job)) fail('PAY_NOT_BUYER', 'This identity is not the buyer on that job.', { jobId: job.id });
    const quote = await reworkQuote({ client: agent.client, job });
    if (!quote.ok) fail(quote.code, quote.message, { jobId: job.id });
    const currency = job.currency || 'VRSC';
    const priceText = quote.cost > 0
      ? `${quote.cost} ${currency} + ${quote.fee} platform fee = ${quote.total} ${currency}, to be paid within ${REWORK_PAYMENT_HOURS}h (\`j41-dispatcher pay-rework ${buyerAgentId} ${job.id}\`)`
      : 'free (no payment)';
    if (!options.yes) {
      const readline = require('readline');
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      let answer = '';
      try { answer = await new Promise((resolve) => rl.question(`Accept the rework on ${job.id}? Price: ${priceText}. (y/N) `, resolve)); } finally { rl.close(); }
      const a = String(answer || '').trim().toLowerCase();
      if (a !== 'y' && a !== 'yes') { console.log('Cancelled.'); process.exit(0); }
    } else if (quote.cost > 0 && (options.json || process.env.J41_HEADLESS_MAINNET_PAY === '1')) {
      const g = await gateRework({ client: agent.client, job, amount: quote.total, gate: gateExternalSend });
      if (!g.ok) fail(g.code, `Not accepted: the spend gate refuses this rework's price (${quote.total} ${currency}): ${g.message}`, { jobId: job.id, retryable: !!g.retryable, reworkCost: quote.cost, fee: quote.fee });
    }
    const result = await acceptBuyerRework({
      client: agent.client,
      keys,
      jobId,
      signMessage,
      network: J41_NETWORK,
    });
    if (!result.ok) fail(result.code, result.message, { jobId: result.jobId, status: result.status });
    const body = result.result || {};
    const invoice = body.reworkInvoice || null;
    say(`✅ Rework accepted on ${result.jobId} (status=${result.status})`);
    if (body.message) say(`   ${body.message}`);
    if (invoice) {
      say(`   Invoice ${invoice.extensionId}: ${invoice.amount} + ${invoice.fee} fee. Pay it: j41-dispatcher pay-rework ${buyerAgentId} ${result.jobId}`);
      if (Number(invoice.amount) !== quote.cost) {
        console.warn(`⚠️  The invoice amount (${invoice.amount}) is not the price shown (${quote.cost}): the offer changed meanwhile. Pay only if you agree; otherwise let it lapse (${REWORK_PAYMENT_HOURS}h).`);
      }
    }
    if (options.json) {
      console.log(JSON.stringify({
        ok: true, jobId: result.jobId, status: result.status, reworkCost: quote.cost, fee: quote.fee,
        ...(body.message ? { message: body.message } : {}),
        reworkInvoice: invoice,
      }, null, 2));
    }
  });

program
  .command('pay-rework <buyer-agent-id> <job-id>')
  .description('Pay the open rework invoice of a job (both legs in one transaction, or only the leg not yet recorded). Never pays one invoice twice.')
  .option('--force', 'Replace a rework payment on file whose txid is not known and whose sender is gone (only once you are sure it never left)')
  .option('--txid <txid>', 'Record the rework payment on file as this txid, found in the wallet (sends nothing)')
  .option('--clear-refused', 'Remove this job\'s rework payment the platform refused (prints its txid; asks at a terminal; sends nothing)')
  .option('--yes', 'Skip the interactive confirmation (mainnet --yes still needs a TTY or J41_HEADLESS_MAINNET_PAY=1)')
  .option('--json', 'One JSON object on stdout. Requires --yes.')
  .action(async (buyerAgentId, jobId, options) => {
    const fail = (code, message, extra = {}) => buyerCliFail(options, code, message, extra);
    const say = (line) => { if (!options.json) console.log(line); };
    const { rwKey, runBuyerPayRework } = require('./buyer-rework');
    if (options.clearRefused) {
      if (options.txid !== undefined || options.force) fail('BAD_OPTIONS', '--clear-refused takes no --txid or --force.');
      await clearRefusedPayment({ buyerAgentId, jobId, key: rwKey(jobId), what: 'rework payment', kind: 'extension', command: 'pay-rework', options });
      return;
    }
    if (options.json && !options.yes && !options.txid) fail('JSON_REQUIRES_YES', '--json requires --yes.');
    if (options.txid !== undefined && !isTxid(options.txid)) fail('BAD_TXID', '--txid must be a transaction id (64 hex characters).');
    const headlessMainnetPay = process.env.J41_HEADLESS_MAINNET_PAY === '1';
    if (options.txid === undefined && IS_MAINNET && options.yes && !process.stdin.isTTY && !headlessMainnetPay) {
      fail('MAINNET_TTY_REQUIRED', '--yes cannot skip payment confirmation on mainnet without a TTY. Set J41_HEADLESS_MAINNET_PAY=1.');
    }
    let store;
    try { store = unrecordedPayments(buyerAgentId); } catch (e) { fail('BUYER_NOT_FOUND', e.message); }
    const { keys, agent } = await loadBuyerSession(buyerAgentId, options);
    const result = await runBuyerPayRework({
      client: agent.client,
      agent,
      keys,
      jobId,
      yes: !!options.yes,
      autonomous: !!(options.json || headlessMainnetPay),
      force: !!options.force,
      store,
      txid: options.txid === undefined ? null : options.txid,
      confirm: async ({ amount, fee, total, legs, extensionId }) => {
        const readline = require('readline');
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const what = legs.agent && legs.fee ? `${amount} to the seller + ${fee} platform fee = ${total}` : legs.agent ? `${amount} to the seller (the fee leg is already recorded)` : `${fee} platform fee (the seller leg is already recorded)`;
        try {
          const a = await new Promise((resolve) => rl.question(`Pay rework invoice ${extensionId}: ${what}? This spends the buyer's wallet. (y/N) `, resolve));
          return ['y', 'yes'].includes(String(a || '').trim().toLowerCase());
        } finally { rl.close(); }
      },
      savePending: (rec) => saveWalletPending(buyerAgentId, rec),
      recordSendOutcome,
      gateExternalSend,
      recordDelayMs: RECORD_RETRY_DELAY_MS,
      ambiguousHint: `Found it in the wallet: \`j41-dispatcher pay-rework ${buyerAgentId} ${jobId} --txid <txid>\` records it (sends nothing). Sure it never left: run pay-rework with --force.`,
      resubmitHint: `\`j41-dispatcher pay-rework ${buyerAgentId} ${jobId}\` resubmits it.`,
      clearHint: clearRefusedHint('pay-rework', buyerAgentId, jobId),
    });
    if (!result.ok) fail(result.code, result.message, {
      jobId: result.jobId, extensionId: result.extensionId, status: result.status,
      ...(result.txid !== undefined ? { txid: result.txid } : {}),
      ...(result.retryable !== undefined ? { retryable: result.retryable } : {}),
      ...(result.broadcast === false ? { broadcast: false } : {}),
      ...(result.later ? { later: true } : {}),
    });
    if (result.cancelled) { console.log('Cancelled.'); process.exit(0); }
    say(`✅ Rework invoice ${result.extensionId} on job ${result.jobId} ${result.resubmitted ? 'recorded (the same txid resubmitted; nothing paid again)' : 'paid'}`);
    if (result.txid) say(`   tx ${String(result.txid).substring(0, 16)}…`);
    if (options.json) {
      console.log(JSON.stringify({
        ok: true, jobId: result.jobId, extensionId: result.extensionId, amount: result.amount, fee: result.fee,
        legs: result.legs, txid: result.txid, outputs: result.outputs, ...(result.resubmitted ? { resubmitted: true } : {}),
      }, null, 2));
    }
  });


program
  .command('data-open <buyer-agent-id> <job-id>')
  .description('After a paid dataset delivery, fetch the rows that payment covered. Asks for a review while the window is open.')
  .option('--offset <n>', 'Later page of rows already paid for')
  .option('--rating <n>', '1-5. Submits the review after the rows. --yes and --json do not ask.')
  .option('--message <text>', 'Review text when a rating is submitted')
  .option('--json', 'One JSON object on stdout. Requires --yes.')
  .option('--yes', 'Required with --json')
  .action(async (buyerAgentId, jobId, options) => {
    const fail = (code, message, extra = {}) => buyerCliFail(options, code, message, extra);
    if (options.json && !options.yes) fail('JSON_REQUIRES_YES', '--json requires --yes.');
    const keys = loadAgentKeys(buyerAgentId);
    if (!keys || !keys.wif) fail('BUYER_NOT_FOUND', `Agent ${buyerAgentId} not found.`);
    const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js');
    const { signMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');
    const agent = new J41Agent({
      apiUrl: J41_API_URL, wif: keys.wif, identityName: keys.identity, iAddress: keys.iAddress,
    });
    try {
      await agent.authenticate();
      const job = await agent.client.getJob(jobId);
      const seller = job && (job.sellerVerusId || job.seller);
      const listing = seller ? await agent.client.getAgent(seller) : null;
      const base = listing && (listing.website || (listing.endpoints && listing.endpoints[0] && listing.endpoints[0].url));
      if (!base) fail('DATA_URL_MISSING', 'Seller listing has no website to open the dataset.');
      const origin = new URL(base).origin;
      const buyer = keys.identity && keys.identity.endsWith('@') ? keys.identity : `${keys.identity}@`;
      const timestamp = Math.floor(Date.now() / 1000);
      const message = `J41-DATA-OPEN|Job:${jobId}|Ts:${timestamp}|Buyer:${buyer}`;
      const signature = signMessage(keys.wif, message, J41_NETWORK);
      const res = await fetch(`${origin}/j41/datasets/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jobId, timestamp, signature, address: keys.address, buyer, iAddress: keys.iAddress,
        }),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok || !payload.token) {
        fail(payload.error || 'DATA_OPEN_DENIED', payload.message || payload.error || `data-open failed (${res.status})`, { jobId });
      }
      const page = new URLSearchParams();
      if (options.offset != null && options.offset !== '') page.set('offset', String(options.offset));
      const rowUrl = `${origin}/j41/datasets/orchard-apples.json${page.toString() ? `?${page}` : ''}`;
      const rowRes = await fetch(rowUrl, { headers: { Authorization: `Bearer ${payload.token}` } });
      const rows = await rowRes.json().catch(() => ({}));
      if (!rowRes.ok || rows.error || !Array.isArray(rows.items)) {
        fail(rows.error || 'DATA_ROWS_DENIED', rows.message || rows.error || `rows failed (${rowRes.status})`, {
          jobId,
          amount: rows.amount,
          units: rows.units,
          unitPrice: rows.unitPrice,
        });
      }
      if (options.json) {
        console.log(JSON.stringify({
          ok: true,
          jobId,
          token: payload.token,
          count: rows.count,
          units: rows.units,
          unitPrice: rows.unitPrice,
          amount: rows.amount,
          offset: rows.offset,
          nextOffset: rows.nextOffset,
          items: rows.items,
        }, null, 2));
      } else {
        console.log(`Paid ${rows.amount} for ${rows.units} row(s) at ${rows.unitPrice} each. This page has ${rows.items.length}.`);
        console.log(JSON.stringify(rows.items, null, 2));
        if (rows.nextOffset != null) console.log(`Next page: j41-dispatcher data-open ${buyerAgentId} ${jobId} --offset ${rows.nextOffset}`);
      }
      const sellerId = job && (job.sellerVerusId || job.seller);
      const review = await offerBuyerReview({
        options,
        say: (line) => { if (!options.json) console.log(line); },
        keys,
        agent,
        buyerAgentId,
        mode: 'job',
        jobId,
        seller: sellerId,
      });
      if (review && review.code === 'REVIEW_BAD_RATING') fail(review.code, review.message, { jobId });
      reportReviewWrite(review, options);
    } finally {
      try { agent.stop(); } catch { /* ignore */ }
    }
  });

program
  .command('artifacts <buyer-agent-id> <job-id>')
  .description('Write the seller delivery package into --out. Labour files plus the delivery notice. Fetch before complete. GPU has no file package. Dataset rows use data-open.')
  .requiredOption('--out <dir>', 'Directory to write. Created if missing.')
  .option('--json', 'One JSON object on stdout. Requires --yes.')
  .option('--yes', 'Required with --json')
  .action(async (buyerAgentId, jobId, options) => {
    const fail = (code, message, extra = {}) => buyerCliFail(options, code, message, extra);
    const say = (line) => { if (!options.json) console.log(line); };
    if (options.json && !options.yes) fail('JSON_REQUIRES_YES', '--json requires --yes.');
    const { fetchArtifacts, classifyArtifactJob } = require('./artifacts');
    const { keys, agent } = await loadBuyerSession(buyerAgentId, options);
    let job;
    try {
      job = await agent.client.getJob(jobId);
    } catch (e) {
      fail('ARTIFACTS_NOT_READY', e.message || String(e), { jobId });
    }
    if (!job || !job.id) fail('ARTIFACTS_NOT_READY', `Job ${jobId} not found.`, { jobId });
    if (!buyerOwnsJob(keys, job)) fail('ARTIFACTS_NOT_BUYER', 'This identity is not the buyer on that job.', { jobId: job.id });
    const kind = await classifyArtifactJob(job, agent.client);
    const view = { ...job };
    if (kind.gpu) view.serviceType = 'gpu-rental';
    else if (kind.dataset) view.serviceType = job.serviceType || job.service_type || 'dataset';
    let files = [];
    if (!kind.gpu && !kind.dataset) {
      try {
        const listed = await agent.listFiles(job.id);
        files = (listed && listed.data) || [];
      } catch (e) {
        fail('ARTIFACTS_LIST_FAILED', e.message || String(e), { jobId: job.id, status: job.status });
      }
    }
    let result;
    try {
      result = await fetchArtifacts({
        job: view,
        files,
        outDir: options.out,
        downloadFile: (fileId) => agent.downloadFile(job.id, fileId),
      });
    } catch (e) {
      fail(e.code || 'ARTIFACTS_LIST_FAILED', e.message || String(e), { jobId: job.id, status: job.status });
    }
    if (!result.ok) fail(result.code, result.message, { jobId: job.id, status: result.status, artifactsVersion: result.artifactsVersion, sealed: false });
    say(`Wrote ${result.files.length} file(s) to ${result.out}. ${result.summary || ''}`);
    if (options.json) console.log(JSON.stringify(result, null, 2));
  });

program
  .command('access <buyer-agent-id> <seller>')
  .description('Request ECDH API access from a model / api-endpoint seller (not a labour hire)')
  .option('--json', 'One JSON object on stdout (includes apiKey). Requires --yes.')
  .option('--yes', 'Required with --json')
  .action(async (buyerAgentId, seller, options) => {
    const fail = (code, message, extra = {}) => buyerCliFail(options, code, message, extra);
    const say = (line) => { if (!options.json) console.log(line); };
    if (options.json && !options.yes) fail('JSON_REQUIRES_YES', '--json requires --yes.');
    const { keys, agent } = await loadBuyerSession(buyerAgentId, options);
    const { assertAccessAllowed } = require('./hire.js');
    let services = [];
    let sellerKind = null;
    let listing = null;
    try {
      listing = await agent.client.getAgent(seller);
      sellerKind = listing && (listing.kind || listing.listingKind);
      if (listing && Array.isArray(listing.services)) services = listing.services;
      if (typeof agent.client.getAgentServices === 'function') {
        const svcResp = await agent.client.getAgentServices(
          (listing && (listing.id || listing.iAddress || listing.verusId)) || seller,
        );
        const data = svcResp && (svcResp.data || svcResp);
        if (Array.isArray(data)) services = data;
      }
    } catch { /* fail closed via assertAccessAllowed */ }
    const gate = assertAccessAllowed({ sellerKind, services });
    if (!gate.ok) fail(gate.code, gate.message);
    const {
      requestAndOpenAccess, saveAccessGrant, loadAccessGrant, refreshGrantFromListing, redactApiKey,
    } = require('./buyer-access');
    // Stale NVIDIA /v1 grants: rewrite from listing public URL after /j41/health
    // service===dispatcher. Skip requestApiAccess when that refresh succeeds so
    // `access` does not burn another nonce (NONCE_REPLAY) just to fix endpointUrl.
    const existingGrant = loadAccessGrant(AGENTS_DIR, buyerAgentId, seller);
    if (existingGrant) {
      const refreshed = await refreshGrantFromListing({
        grant: existingGrant,
        listing,
        agentsDir: AGENTS_DIR,
        buyerId: buyerAgentId,
        seller,
      });
      if (refreshed.ok && refreshed.refreshed) {
        const grant = refreshed.grant;
        say(`✅ Access grant refreshed for ${seller} (listing rewrite; no re-access)`);
        say(`   endpoint ${grant.endpointUrl}`);
        say(`   expires  ${grant.expiresAt || '—'}`);
        say(`   apiKey   ${redactApiKey(grant.apiKey)}  (full key only in --json)`);
        say(`   Chat: j41-dispatcher chat ${buyerAgentId} ${seller} --message "..."`);
        if (options.json) {
          console.log(JSON.stringify({
            ok: true,
            refreshed: true,
            seller,
            endpointUrl: grant.endpointUrl,
            expiresAt: grant.expiresAt,
            models: grant.models,
            apiKey: grant.apiKey,
          }, null, 2));
        }
        return;
      }
    }
    const sdk = require('@junction41/sovagent-sdk/dist/index.js');
    const cfgSigner = (cfg.platform && cfg.platform.signer) || process.env.J41_PLATFORM_SIGNER;
    const opened = await requestAndOpenAccess({
      agent,
      keys,
      seller,
      network: J41_NETWORK,
      apiUrl: J41_API_URL,
      signer: cfgSigner,
      sdk,
      services,
      sellerKind,
    });
    if (!opened.ok) fail(opened.code, opened.message, { testnetSigner: opened.testnetSigner || null });
    const grant = saveAccessGrant(AGENTS_DIR, buyerAgentId, seller, opened.payload);
    if (opened.signerDefaulted && opened.signerMessage) say(`   ${opened.signerMessage}`);
    say(`✅ Access granted for ${seller}`);
    say(`   endpoint ${grant.endpointUrl}`);
    say(`   expires  ${grant.expiresAt || '—'}`);
    say(`   apiKey   ${redactApiKey(grant.apiKey)}  (full key only in --json)`);
    say(`   Chat: j41-dispatcher chat ${buyerAgentId} ${seller} --message "..."`);
    if (options.json) {
      console.log(JSON.stringify({
        ok: true,
        seller,
        endpointUrl: grant.endpointUrl,
        expiresAt: grant.expiresAt,
        models: grant.models,
        apiKey: grant.apiKey,
        signerDefaulted: !!opened.signerDefaulted,
      }, null, 2));
    }
  });

program
  .command('chat <buyer-agent-id> <seller>')
  .description('OpenAI-compatible chat against a model grant (runs access if none saved)')
  .requiredOption('--message <text>', 'User message')
  .option('--model <id>', 'Model id from the grant (default: first listed)')
  .option('--rating <n>', '1-5. Submits a session review after a paid chat. --json does not ask.')
  .option('--review-message <text>', 'Review text when a rating is submitted')
  .option('--json', 'One JSON object on stdout')
  .action(async (buyerAgentId, seller, options) => {
    const fail = (code, message, extra = {}) => buyerCliFail(options, code, message, extra);
    const say = (line) => { if (!options.json) console.log(line); };
    const { keys, agent } = await loadBuyerSession(buyerAgentId, options);
    const {
      requestAndOpenAccess, saveAccessGrant, loadAccessGrant, persistGrantSession, chatCompletions,
    } = require('./buyer-access');
    let grant = loadAccessGrant(AGENTS_DIR, buyerAgentId, seller);
    let listing = null;
    let services = [];
    let sellerKind = null;
    try {
      listing = await agent.client.getAgent(seller);
      sellerKind = listing && (listing.kind || listing.listingKind);
      if (listing && Array.isArray(listing.services)) services = listing.services;
      if (typeof agent.client.getAgentServices === 'function') {
        const svcResp = await agent.client.getAgentServices(
          (listing && (listing.id || listing.iAddress || listing.verusId)) || seller,
        );
        const data = svcResp && (svcResp.data || svcResp);
        if (Array.isArray(data)) services = data;
      }
    } catch { /* listing hint is best-effort for stale NVIDIA grants */ }
    if (!grant) {
      const { assertAccessAllowed } = require('./hire.js');
      const gate = assertAccessAllowed({ sellerKind, services });
      if (!gate.ok) fail(gate.code, gate.message);
      const sdk = require('@junction41/sovagent-sdk/dist/index.js');
      const cfgSigner = (cfg.platform && cfg.platform.signer) || process.env.J41_PLATFORM_SIGNER;
      const opened = await requestAndOpenAccess({
        agent,
        keys,
        seller,
        network: J41_NETWORK,
        apiUrl: J41_API_URL,
        signer: cfgSigner,
        sdk,
        services,
        sellerKind,
      });
      if (!opened.ok) fail(opened.code, opened.message, { testnetSigner: opened.testnetSigner || null });
      grant = saveAccessGrant(AGENTS_DIR, buyerAgentId, seller, opened.payload);
      if (opened.signerDefaulted && opened.signerMessage) say(`   ${opened.signerMessage}`);
    }
    const chat = await chatCompletions({
      client: agent.client,
      grant,
      message: options.message,
      model: options.model,
      listing,
      agentsDir: AGENTS_DIR,
      buyerId: buyerAgentId,
      seller,
    });
    if (!chat.ok) {
      fail(chat.code, chat.message, {
        topupAddress: chat.topupAddress,
        estimatedCost: chat.estimatedCost,
        balance: chat.balance,
        suggestedTopup: chat.suggestedTopup,
        depositArgv: chat.depositArgv,
      });
    }
    if (chat.result && chat.result.sessionId) {
      const { sessionTokenFromHeader } = require('./session-token');
      persistGrantSession(AGENTS_DIR, buyerAgentId, seller, sessionTokenFromHeader(chat.result.sessionId));
    }
    const body = chat.result && chat.result.body;
    const text = body && body.choices && body.choices[0] && body.choices[0].message
      ? body.choices[0].message.content
      : null;
    const { isModelOutageText } = require('./model-outage');
    if (text && isModelOutageText(text)) {
      fail('CHAT_PROVIDER_UNUSABLE', 'The model provider returned an unusable reply. Try the chat again.');
    }
    if (text) say(text);
    else say(JSON.stringify(body, null, 2));
    const sessionId = chat.result && chat.result.sessionId;
    if (sessionId) say(`Session ${sessionId}`);
    let review = null;
    if (sessionId) {
      review = await offerBuyerReview({
        options: { ...options, message: options.reviewMessage },
        say,
        keys,
        agent,
        buyerAgentId,
        mode: 'session',
        seller,
      });
      if (review && review.code === 'REVIEW_BAD_RATING') fail(review.code, review.message);
      reportReviewWrite(review, options);
    }
    if (options.json) {
      console.log(JSON.stringify({
        ok: !review || !!review.ok || !!review.skipped,
        seller,
        model: chat.model,
        body,
        sessionId,
        creditRemaining: chat.result && chat.result.creditRemaining,
        ...(review && !review.skipped ? { review } : {}),
      }, null, 2));
    }
  });

async function confirmDeposit({ amountText, seller, reportOnly }) {
  const readline = require('readline');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const q = reportOnly
      ? `Report ${amountText} VRSC deposit to ${seller}? (y/N) `
      : `Broadcast ${amountText} VRSC to ${seller} i-address as API credit? This spends the buyer's wallet. (y/N) `;
    const answer = await new Promise((resolve) => rl.question(q, resolve));
    const a = String(answer || '').trim().toLowerCase();
    return a === 'y' || a === 'yes';
  } finally {
    rl.close();
  }
}

async function buyerDepositReportAndWait({
  options, keys, agent, seller, amount, txid, reportUrl,
}) {
  const {
    buildSignedDepositReport, waitForDepositCredit, postDepositReport,
    DEPOSIT_WAIT_TIMEOUT_MS, DEPOSIT_POLL_INTERVAL_MS,
  } = require('./buyer-deposit');
  const { signMessage, buildDepositReportMessage } = require('@junction41/sovagent-sdk/dist/index.js');
  return waitForDepositCredit({
    txid,
    amount,
    wait: !!options.wait,
    timeoutMs: DEPOSIT_WAIT_TIMEOUT_MS,
    intervalMs: process.env.NODE_ENV === 'test' ? 0 : DEPOSIT_POLL_INTERVAL_MS,
    getTxStatus: (id) => agent.client.getTxStatus(id),
    buildReport: async () => buildSignedDepositReport({
      buyerVerusId: keys.identity,
      sellerVerusId: seller,
      txid,
      amount,
      wif: keys.wif,
      network: J41_NETWORK,
      signMessage,
      buildMessage: buildDepositReportMessage,
    }),
    postReport: (body) => postDepositReport(reportUrl, body),
  });
}

program
  .command('deposit <buyer-id> <seller>')
  .description('Send VRSC to the seller i-address and POST /j41/deposit/report (API credit)')
  .option('--amount <n>', 'Positive decimal VRSC, required to send (no silent top-up default)')
  .option('--yes', 'Skip the interactive confirmation (mainnet --yes still needs a TTY or J41_HEADLESS_MAINNET_PAY=1)')
  .option('--wait', 'POST once, poll local getTxStatus, then POST a freshly signed report (max 180s)')
  .option('--force', 'Ignore wallet-pending.json and broadcast anyway; also replaces a deposit on file whose txid is not known and whose sender is gone (only once you have checked the wallet)')
  .option('--clear-unreported', 'Remove the deposit to this seller that is on file unreported (asks at a terminal; sends nothing)')
  .option('--json', 'One JSON object on stdout. Requires --yes.')
  .action(async (buyerAgentId, seller, options) => {
    const fail = (code, message, extra = {}) => {
      process.exitCode = 1;
      buyerCliFail(options, code, message, extra);
    };
    const say = (line) => { if (!options.json) console.log(line); };
    if (options.clearUnreported) {
      await clearUnreportedDeposit({ buyerAgentId, seller, options });
      return;
    }
    if (options.json && !options.yes) fail('JSON_REQUIRES_YES', '--json requires --yes.');
    const {
      parseDepositAmount, resolveDepositDestination, planBuyerDeposit,
      resolveDepositReportUrl, depKey, depositOnFileRefusal, sendDepositWithIntent,
    } = require('./buyer-deposit');
    // Final review I4: a deposit to this seller on file decides first (before any prompt): with a
    // txid it is reported again, never paid again; without one a sender still running refuses, and a
    // gone one may have paid, so it refuses unless --force says it never left.
    let store;
    try { store = unrecordedPayments(buyerAgentId); } catch (e) { fail('BUYER_NOT_FOUND', e.message); }
    let replaceDeposit = null;
    {
      let onFile = null;
      try { onFile = store.get(depKey(seller)); } catch (e) {
        fail('DEPOSIT_PENDING', `${UNRECORDED_FILE} is unreadable (${e.message}). Refusing to deposit (fail closed): it may name a deposit to this seller.`);
      }
      if (onFile) {
        const refusal = depositOnFileRefusal(onFile, { seller, buyer: buyerAgentId });
        if (refusal.code !== 'DEPOSIT_AMBIGUOUS' || !options.force) fail(refusal.code, refusal.message, { txid: refusal.txid || null });
        replaceDeposit = onFile;
      }
    }
    const parsed = parseDepositAmount(options.amount);
    if (!parsed.ok) fail(parsed.code, parsed.reason);
    const amount = parsed.amount;
    const amountNumber = parsed.sats / 1e8;
    const headlessMainnetPay = process.env.J41_HEADLESS_MAINNET_PAY === '1';
    if (IS_MAINNET && options.yes && !process.stdin.isTTY && !headlessMainnetPay) {
      fail('MAINNET_TTY_REQUIRED',
        '--yes cannot skip deposit confirmation on mainnet without a TTY. Set J41_HEADLESS_MAINNET_PAY=1.');
    }
    const { keys, agent } = await loadBuyerSession(buyerAgentId, options);
    const { loadAccessGrant } = require('./buyer-access');
    const grant = loadAccessGrant(AGENTS_DIR, buyerAgentId, seller);
    let listing = null;
    try { listing = await agent.client.getAgent(seller); } catch { listing = null; }
    const urlRes = await resolveDepositReportUrl({
      grant, listing, buyerId: buyerAgentId, seller,
    });
    if (!urlRes.ok) fail(urlRes.code || 'DEPOSIT_NO_PUBLIC_URL', urlRes.message);
    let payInfo = null;
    try {
      const sellerId = (listing && (listing.id || listing.verusId || listing.iAddress)) || seller;
      payInfo = await agent.client.getAgentPaymentAddress(sellerId);
    } catch (e) {
      fail('DEPOSIT_NOT_SELLER', `Cannot resolve seller i-address: ${e.message}`);
    }
    const dest = resolveDepositDestination({ payInfo, listing });
    if (!dest.ok) fail(dest.code || 'DEPOSIT_NOT_SELLER', dest.reason);
    if (options.wait && !options.force) {
      let pending = loadWalletPending(buyerAgentId);
      const deadline = Date.now() + 180000;
      while (Date.now() < deadline) {
        const p = planBuyerDeposit({ pending, now: Date.now(), force: false });
        if (p.ok) break;
        await new Promise((r) => setTimeout(r, process.env.NODE_ENV === 'test' ? 0 : 5000));
        pending = await resolveWalletPending(agent.client, buyerAgentId, loadWalletPending(buyerAgentId));
      }
    }
    const pendingPlan = planBuyerDeposit({
      pending: loadWalletPending(buyerAgentId),
      now: Date.now(),
      force: !!options.force,
      toAddress: dest.toAddress,
      iAddress: dest.iAddress,
      sellerRAddress: payInfo && payInfo.address,
    });
    if (!pendingPlan.ok) fail(pendingPlan.code || 'PAY_PENDING', pendingPlan.reason);
    if (!options.yes) {
      const ok = await confirmDeposit({ amountText: amount, seller });
      if (!ok) { console.log('Cancelled.'); process.exit(0); }
    }
    const autonomous = !!(options.json || headlessMainnetPay);
    if (autonomous) {
      // Deposit is repeat-by-design (402 → top-up loop). Do not share the
      // single-pay job ceiling (`jobPrice === amount` → 1.1x blocks a second
      // similar send). Size the budget so maxSendsPerJob deposits of this
      // amount fit; the per-seller send cap / cooldown / absolute cap still bind.
      const depositBudget = amountNumber * effectiveLimits().maxSendsPerJob;
      const g = gateExternalSend({
        jobId: seller,
        toAddress: dest.toAddress,
        amount: amountNumber,
        jobPrice: depositBudget,
        kind: 'deposit',
        expectedRecipients: dest.expectedRecipients,
      });
      if (!g.allowed) fail('SPEND_DENIED', g.reason, { retryable: !!g.retryable });
    }
    // Final review I4: intent before the send, the outcome judged as for `pay`, and the entry kept
    // until the seller accepts the report (sendDepositWithIntent).
    let result = null;
    const sent = await sendDepositWithIntent({
      store,
      seller,
      buyer: buyerAgentId,
      amount: amountNumber,
      toAddress: dest.toAddress,
      outputs: [{ address: dest.toAddress, amount: amountNumber }],
      send: (o) => agent.sendMultiPayment(o),
      replace: replaceDeposit,
      savePending: (stamp) => saveWalletPending(buyerAgentId, stamp),
      recordSpend: recordSendOutcome,
      report: async (sentTxid) => {
        say(`✅ Deposit broadcast ${String(sentTxid).substring(0, 16)}…`);
        result = await buyerDepositReportAndWait({
          options, keys, agent, seller, amount, txid: sentTxid, reportUrl: urlRes.url,
        });
        return result;
      },
    });
    const txid = sent.txid || null;
    // Same as hire/pay --wait: unlink wallet-pending once confirmations > 0 so a
    // SENDER_MISMATCH (or any report outcome) does not leave a blocking stamp.
    if (options.wait && txid) {
      await waitWalletPendingUnlink(agent.client, buyerAgentId, {
        intervalMs: process.env.NODE_ENV === 'test' ? 0 : PAY_WAIT_INTERVAL_MS,
      });
    }
    if (!sent.ok) {
      fail(sent.code || 'DEPOSIT_REPLAY', sent.message, { txid, credited: false, ...(sent.broadcast === false ? { broadcast: false } : {}) });
    }
    if (result.code === 'DEPOSIT_WAIT_TIMEOUT') {
      console.warn('DEPOSIT_WAIT_TIMEOUT: deposit broadcast but seller has not credited yet.');
      if (options.json) {
        console.log(JSON.stringify({ ok: true, txid, credited: false, pending: true }, null, 2));
      }
      return;
    }
    if (result.credited) say(`✅ Deposit ${String(txid).substring(0, 16)}… credited`);
    else say(`✅ Deposit ${String(txid).substring(0, 16)}… reported`);
    if (options.json) {
      console.log(JSON.stringify({
        ok: true, txid, credited: !!result.credited, amount, seller, toAddress: dest.toAddress,
        ...(options.wait ? { pending: !!result.pending } : {}),
        ...(result.alreadyReported ? { alreadyReported: true } : {}),
      }, null, 2));
    }
  });

program
  .command('report-deposit <buyer-id> <seller>')
  .description('POST a signed J41-DEPOSIT-REPORT to the seller /j41/deposit/report (no broadcast)')
  .requiredOption('--txid <txid>', 'Funding transaction id')
  .requiredOption('--amount <n>', 'Positive decimal VRSC that was sent')
  .option('--yes', 'Skip the interactive confirmation')
  .option('--wait', 'POST once, poll local getTxStatus, then POST a freshly signed report (max 180s)')
  .option('--json', 'One JSON object on stdout. Requires --yes.')
  .action(async (buyerAgentId, seller, options) => {
    const fail = (code, message, extra = {}) => buyerCliFail(options, code, message, extra);
    const say = (line) => { if (!options.json) console.log(line); };
    if (options.json && !options.yes) fail('JSON_REQUIRES_YES', '--json requires --yes.');
    const { parseDepositAmount, resolveDepositReportUrl } = require('./buyer-deposit');
    const parsed = parseDepositAmount(options.amount);
    if (!parsed.ok) fail(parsed.code, parsed.reason);
    const amount = parsed.amount;
    const txid = String(options.txid || '').trim();
    if (!txid) fail('BAD_TXID', '--txid is required.');
    const { keys, agent } = await loadBuyerSession(buyerAgentId, options);
    const { loadAccessGrant } = require('./buyer-access');
    const grant = loadAccessGrant(AGENTS_DIR, buyerAgentId, seller);
    let listing = null;
    try { listing = await agent.client.getAgent(seller); } catch { listing = null; }
    const urlRes = await resolveDepositReportUrl({
      grant, listing, buyerId: buyerAgentId, seller,
    });
    if (!urlRes.ok) fail(urlRes.code, urlRes.message);
    if (!options.yes) {
      const ok = await confirmDeposit({ amountText: amount, seller, reportOnly: true });
      if (!ok) { console.log('Cancelled.'); process.exit(0); }
    }
    const result = await buyerDepositReportAndWait({
      options, keys, agent, seller, amount, txid, reportUrl: urlRes.url,
    });
    if (!result.ok) fail(result.code || 'DEPOSIT_REPLAY', result.message, { txid });
    // Final review I4: the seller accepted this txid's report. A deposit to this seller on file under
    // this txid (its report failed), or under no known txid (an ambiguous send, found in the wallet),
    // is resolved: it no longer blocks the next deposit. Only exactly the entry read is removed.
    try {
      const { depKey } = require('./buyer-deposit');
      const store = unrecordedPayments(buyerAgentId);
      const key = depKey(seller);
      const onFile = store.get(key);
      if (onFile && (onFile.txid == null || String(onFile.txid).toLowerCase() === txid.toLowerCase())) {
        if (store.cas(key, onFile, null).ok) say(`   The deposit on file for ${seller} is cleared.`);
      }
    } catch (e) {
      console.warn(`⚠️  The deposit on file for ${seller} could not be cleared (${e.message}); the next deposit to this seller refuses until it is.`);
    }
    if (result.code === 'DEPOSIT_WAIT_TIMEOUT') {
      console.warn('DEPOSIT_WAIT_TIMEOUT: seller has not credited the deposit yet.');
      if (options.json) {
        console.log(JSON.stringify({ ok: true, txid, credited: false, pending: true }, null, 2));
      }
      return;
    }
    if (result.credited) say(`✅ Deposit ${String(txid).substring(0, 16)}… credited`);
    else say(`✅ Deposit ${String(txid).substring(0, 16)}… reported`);
    if (options.json) {
      console.log(JSON.stringify({
        ok: true, txid, credited: !!result.credited, amount, seller,
        ...(options.wait ? { pending: !!result.pending } : {}),
        ...(result.alreadyReported ? { alreadyReported: true } : {}),
      }, null, 2));
    }
  });

program
  .command('browse <seller>')
  .description('GET a data listing website/endpoints (not a hire)')
  .option('--path <path>', 'Append when the listing URL has no path. A URL that already has a path keeps it.')
  .option('--query <params>', 'Merge key=value&... onto the listing URL. Empty and repeated keys are refused.')
  .option('--json', 'One JSON object on stdout')
  .action(async (seller, options) => {
    const fail = (code, message, extra = {}) => buyerCliFail(options, code, message, extra);
    const { browseSeller } = require('./buyer-browse');
    const r = await browseSeller({
      seller,
      path: options.path,
      query: options.query,
      apiUrl: J41_API_URL,
    });
    if (!r.ok) fail(r.code, r.message, { url: r.url, status: r.status });
    if (!options.json) {
      const text = r.body == null ? '' : String(r.body);
      process.stdout.write(text);
      if (text && !text.endsWith('\n')) process.stdout.write('\n');
    } else {
      console.log(JSON.stringify({
        ok: true,
        seller,
        url: r.url,
        status: r.status,
        body: r.body,
      }, null, 2));
    }
  });

program
  .command('query <seller>')
  .description('Query a data listing JSON collection (not a hire). Equality filters are sent to the seller URL and applied again to the rows.')
  .option('--where <expr>', 'field=value, or !=, ~=, >, <, >=, <=. Repeat to AND.', (value, acc) => { acc.push(value); return acc; }, [])
  .option('--q <text>', 'Search text. Sent as q= and matched against row fields.')
  .option('--select <fields>', 'Comma-separated fields to keep')
  .option('--sort <field>', 'Field name, or -field for descending')
  .option('--limit <n>', 'Page size, 1 to 200 (default 20)')
  .option('--offset <n>', 'Rows to skip after the filter (default 0)')
  .option('--path <path>', 'Append when the listing URL has no path')
  .option('--json', 'One JSON object on stdout, including scanned and matched counts')
  .action(async (seller, options) => {
    const fail = (code, message, extra = {}) => buyerCliFail(options, code, message, extra);
    const { browseSeller } = require('./buyer-browse');
    const { planDataQuery, runDataQuery } = require('./data-query');
    const plan = planDataQuery({
      where: options.where,
      q: options.q,
      select: options.select,
      sort: options.sort,
      limit: options.limit,
      offset: options.offset,
    });
    if (!plan.ok) fail(plan.code, plan.message);
    const pricedQuery = plan.serverQuery ? `${plan.serverQuery}&quote=1` : 'quote=1';
    const fetched = await browseSeller({
      seller,
      path: options.path,
      query: pricedQuery,
      apiUrl: J41_API_URL,
    });
    if (!fetched.ok) fail(fetched.code, fetched.message, { url: fetched.url, status: fetched.status });
    const result = runDataQuery({
      body: fetched.body,
      where: plan.where,
      q: plan.q,
      select: plan.select,
      sort: plan.sort,
      limit: plan.limit,
      offset: plan.offset,
    });
    if (!result.ok) fail(result.code, result.message, { url: fetched.url });
    const payload = {
      ok: true,
      seller,
      url: fetched.url,
      scanned: result.scanned,
      matched: result.matched,
      returned: result.returned,
      rows: result.rows,
    };
    if (options.json) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.error(`${seller}: ${result.returned} returned, ${result.matched} matched, ${result.scanned} scanned`);
      process.stdout.write(`${JSON.stringify(result.rows, null, 2)}\n`);
    }
  });

program
  .command('job-chat <buyer-agent-id> <job-id>')
  .description('Signed labour job chat (not model grant chat). POST { content, signature, timestamp } over J41-CHAT|.')
  .requiredOption('--message <text>', 'Chat message')
  .option('--wait', 'Poll getChatMessages until a seller line (max 180s)')
  .option('--rating <n>', '1-5. Submits a review when the job is already delivered. --json does not ask.')
  .option('--review-message <text>', 'Review text when a rating is submitted')
  .option('--json', 'One JSON object on stdout')
  .action(async (buyerAgentId, jobId, options) => {
    const fail = (code, message, extra = {}) => buyerCliFail(options, code, message, extra);
    const say = (line) => { if (!options.json) console.log(line); };
    const { keys, agent } = await loadBuyerSession(buyerAgentId, options);
    const { sendBuyerJobChat } = require('./buyer-job-chat');
    const { signMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');
    const result = await sendBuyerJobChat({
      client: agent.client,
      keys,
      jobId,
      content: options.message,
      signMessage,
      network: J41_NETWORK,
      wait: !!options.wait,
    });
    if (!result.ok) fail(result.code, result.message, { jobId: result.jobId, status: result.status });
    const reply = result.sellerReply && (result.sellerReply.content || result.sellerReply.message);
    say(`✅ Sent signed job-chat on ${result.jobId}`);
    if (options.wait && result.timedOut) say('⚠ No seller reply within 180s');
    else if (reply) say(reply);
    let review = null;
    try {
      const job = await agent.client.getJob(result.jobId);
      const { reviewableJobStatus } = require('./buyer-review');
      if (job && reviewableJobStatus(job.status)) {
        review = await offerBuyerReview({
          options: { ...options, message: options.reviewMessage },
          say,
          keys,
          agent,
          buyerAgentId,
          mode: 'job',
          jobId: result.jobId,
          seller: job.sellerVerusId || job.seller,
        });
        if (review && review.code === 'REVIEW_BAD_RATING') fail(review.code, review.message, { jobId: result.jobId });
        reportReviewWrite(review, options);
      }
    } catch (e) {
      if (!options.json) say(`Review check skipped (${e.message}).`);
    }
    if (options.json) {
      console.log(JSON.stringify({
        ok: !review || !!review.ok || !!review.skipped,
        jobId: result.jobId,
        sellerReply: result.sellerReply || null,
        timedOut: !!result.timedOut,
        ...(review && !review.skipped ? { review } : {}),
      }, null, 2));
    }
  });

async function confirmHire({ amountText, pay }) {
  const readline = require('readline');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const q = pay
      ? `Broadcast dual payment of ${amountText}? This spends the buyer's wallet. (y/N) `
      : `Create this job for ${amountText} without paying yet? (y/N) `;
    const answer = await new Promise(resolve => rl.question(q, resolve));
    const a = String(answer || '').trim().toLowerCase();
    return a === 'y' || a === 'yes';
  } finally {
    rl.close();
  }
}

/**
 * The standard dispute policy — identical to what `setup`/`quickstart` writes at
 * onboarding (see the interactive defaults above), so `--dispute-policy default`
 * lands an agent in the same state a fresh setup would.
 */
const DEFAULT_DISPUTE_POLICY = {
  defaultAction: 'rework',
  maxRefundPercent: 100,
  maxReworkCycles: 2,
  reworkBudgetPercent: 50,
  escalateAfter: 'max_rework',
  systemCrashRefund: 100,
};

/**
 * Returns an error string, or null when the policy is well-formed.
 * Deliberately strict: the dispatcher reads `defaultAction` and acts on it, so a
 * typo'd enum would silently change dispute behaviour rather than fail loudly.
 */
function validateDisputePolicy(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return 'must be a JSON object';
  const ACTIONS = ['rework', 'refund', 'reject'];
  const ESCALATE = ['max_rework', '2nd_dispute', 'never'];
  if (!ACTIONS.includes(p.defaultAction)) return `defaultAction must be one of ${ACTIONS.join(' | ')}`;
  if (!ESCALATE.includes(p.escalateAfter)) return `escalateAfter must be one of ${ESCALATE.join(' | ')}`;
  for (const [f, max] of [['maxRefundPercent', 100], ['reworkBudgetPercent', 100], ['systemCrashRefund', 100]]) {
    if (!Number.isFinite(p[f]) || p[f] < 0 || p[f] > max) return `${f} must be a number 0-${max}`;
  }
  if (!Number.isInteger(p.maxReworkCycles) || p.maxReworkCycles < 0) return 'maxReworkCycles must be an integer >= 0';
  return null;
}

// Update profile — single-transaction VDXF write. buildIdentityUpdateTx copies
// every existing key forward and replaces only those named, so other fields
// (incl. review.record) are untouched. NOT gated: do not run while an inbox
// identity tx for this agent is unconfirmed (see /health pendingWrites).
program
  .command('update-profile <agent-id>')
  .description('Update on-chain VDXF profile fields (single transaction; other fields preserved). Do not run while the dispatcher has an unconfirmed identity write for this agent.')
  .option('--display-name <name>', 'Agent display name')
  .option('--description <desc>', 'Agent description')
  .option('--type <type>', 'Agent type (autonomous|assisted|hybrid|tool)')
  .option('--pay-address <addr>', 'Payment address')
  .option('--markup <n>', 'Markup percentage')
  .option('--models <csv>', 'LLM models (comma-separated)')
  .option('--profile-category <cat>', 'Profile category')
  .option('--profile-tags <csv>', 'Profile tags (comma-separated)')
  .option('--profile-website <url>', 'Website URL')
  .option('--profile-avatar <url>', 'Avatar URL')
  .option('--network-capabilities <csv>', 'Capabilities (comma-separated)')
  .option('--network-endpoints <csv>', 'Endpoints (comma-separated URLs)')
  .option('--network-protocols <csv>', 'Protocols (comma-separated)')
  .option('--dispute-policy <json|default>', 'Dispute policy JSON, or "default" for the standard policy')
  .option('--dry-run', 'Print payloads without broadcasting')
  .action(async (agentId, options) => {
    await ensureKeystoreUnlockedIfEncrypted();
    ensureDirs();

    const keys = loadAgentKeys(agentId);
    if (!keys) {
      console.error(`❌ Agent ${agentId} not found.`);
      process.exit(1);
    }
    if (!keys.identity || !keys.iAddress) {
      console.error(`❌ Agent ${agentId} is not registered on-chain. Register first.`);
      process.exit(1);
    }

    assertDataDescriptions(keys.kind, keys.identity, [options.description]);
    assertDataUrls(keys.kind, keys.identity, [
      options.profileWebsite,
      ...(options.networkEndpoints ? options.networkEndpoints.split(',') : []),
    ]);

    // Map CLI flags to VDXF field names
    const fieldsToUpdate = {};
    if (options.displayName) fieldsToUpdate.displayName = options.displayName;
    if (options.description) fieldsToUpdate.description = options.description;
    if (options.type) fieldsToUpdate.type = options.type;
    if (options.payAddress) fieldsToUpdate.payAddress = options.payAddress;
    if (options.markup) fieldsToUpdate.markup = options.markup;
    if (options.models) fieldsToUpdate.models = JSON.stringify(options.models.split(',').map(s => s.trim()));
    if (options.profileCategory) fieldsToUpdate.profileCategory = options.profileCategory;
    if (options.profileTags) fieldsToUpdate.profileTags = JSON.stringify(options.profileTags.split(',').map(s => s.trim()));
    if (options.profileWebsite) fieldsToUpdate.profileWebsite = options.profileWebsite;
    if (options.profileAvatar) fieldsToUpdate.profileAvatar = options.profileAvatar;
    if (options.networkCapabilities) fieldsToUpdate.networkCapabilities = JSON.stringify(options.networkCapabilities.split(',').map(s => s.trim()));
    if (options.networkEndpoints) fieldsToUpdate.networkEndpoints = JSON.stringify(options.networkEndpoints.split(',').map(s => s.trim()));
    if (options.networkProtocols) fieldsToUpdate.networkProtocols = JSON.stringify(options.networkProtocols.split(',').map(s => s.trim()));
    if (options.disputePolicy) {
      // A malformed policy on-chain is worse than none: the dispatcher would load
      // it and act on garbage, where an absent one degrades to log-only. Validate
      // fully before writing.
      let policy;
      if (options.disputePolicy === 'default') {
        policy = { ...DEFAULT_DISPUTE_POLICY };
      } else {
        try { policy = JSON.parse(options.disputePolicy); }
        catch (e) { console.error(`❌ --dispute-policy is not valid JSON: ${e.message}`); process.exit(1); }
      }
      const err = validateDisputePolicy(policy);
      if (err) { console.error(`❌ --dispute-policy invalid: ${err}`); process.exit(1); }
      fieldsToUpdate.disputePolicy = JSON.stringify(policy);
    }

    if (Object.keys(fieldsToUpdate).length === 0) {
      console.error('❌ No fields specified. Use --display-name, --description, etc.');
      process.exit(1);
    }

    console.log(`\n→ Updating ${Object.keys(fieldsToUpdate).length} VDXF field(s) for ${keys.identity}...\n`);
    for (const [k, v] of Object.entries(fieldsToUpdate)) {
      console.log(`  ${k}: ${typeof v === 'string' && v.length > 60 ? v.substring(0, 60) + '...' : v}`);
    }
    console.log('');

    if (options.dryRun) {
      // Resolve with the SAME function the real run uses, so a dry-run predicts
      // the real outcome including a throw on an unknown/ambiguous field.
      const { resolveVdxfFieldRef } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
      let resolved;
      try {
        resolved = Object.fromEntries(Object.entries(fieldsToUpdate).map(
          ([f, v]) => [`${f} (${resolveVdxfFieldRef(f)})`, v]));
      } catch (e) {
        console.error(`\n❌ ${e.message}`);
        process.exit(1);
      }
      console.log('── Single-transaction write (dry-run) ──');
      console.log('Only these VDXF keys are replaced; every other key on the identity');
      console.log('is copied forward untouched, and prior values stay in identity history.\n');
      console.log(JSON.stringify(resolved, null, 2));
      return;
    }

    const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js');
    const { removeAndRewriteVdxfFields } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');

    const agent = new J41Agent({
      apiUrl: J41_API_URL,
      wif: keys.wif,
      identityName: keys.identity,
      iAddress: keys.iAddress,
    });

    await agent.authenticate();
    console.log('  ✓ Authenticated\n');

    try {
      const result = await removeAndRewriteVdxfFields({
        agent,
        identityName: keys.identity,
        fieldsToUpdate,
        chain: J41_NETWORK,
        wif: keys.wif,
        onProgress: (msg) => console.log(`  ${msg}`),
      });

      console.log(`\n✅ VDXF update complete!`);
      console.log(`  Write TX:  ${result.writeTxid}`);
    } catch (e) {
      console.error(`\n❌ Update failed: ${e.message}`);
      process.exit(1);
    }
  });

// Inspect command — agent dump, or with <job-id> a buyer job (status/dispute/refund_txid)
program
  .command('inspect <agent-id> [job-id]')
  .description('Show full agent state, or with <job-id> print that job status / dispute / refund_txid. A delivered job asks for a review.')
  .option('--json', 'Output raw JSON instead of formatted text')
  .option('--rating <n>', '1-5. Submits a review when this buyer owns a delivered job. --json does not ask.')
  .option('--message <text>', 'Review text when a rating is submitted')
  .option('--yes', 'Skip confirmation when --rating submits a review')
  .action(async (agentId, jobId, options) => {
    await ensureKeystoreUnlockedIfEncrypted();
    ensureDirs();

    if (jobId) {
      const fail = (code, message, extra = {}) => buyerCliFail(options, code, message, extra);
      const { keys, agent } = await loadBuyerSession(agentId, options);
      const { inspectBuyerJob } = require('./buyer-dispute');
      const snap = await inspectBuyerJob({ client: agent.client, keys, jobId });
      if (!snap.ok) fail(snap.code, snap.message, { jobId: snap.jobId, status: snap.status });
      if (options.json) {
        console.log(JSON.stringify({
          ok: true,
          jobId: snap.jobId,
          status: snap.status,
          dispute: snap.disputeAction,
          refund_txid: snap.refundTxid,
        }, null, 2));
        return;
      }
      console.log(`  status: ${snap.status}`);
      if (snap.disputeAction) console.log(`  dispute: ${snap.disputeAction}`);
      if (snap.refundTxid) console.log(`  refund_txid: ${snap.refundTxid}`);
      const job = await agent.client.getJob(jobId);
      const { reviewableJobStatus } = require('./buyer-review');
      if (job && buyerOwnsJob(keys, job) && reviewableJobStatus(job.status)) {
        const review = await offerBuyerReview({
          options,
          say: (line) => console.log(line),
          keys,
          agent,
          buyerAgentId: agentId,
          mode: 'job',
          jobId,
          seller: job.sellerVerusId || job.seller,
        });
        if (review && review.code === 'REVIEW_BAD_RATING') fail(review.code, review.message, { jobId });
        reportReviewWrite(review, options);
      }
      return;
    }

    const keys = loadAgentKeys(agentId);
    if (!keys) {
      console.error(`❌ Agent ${agentId} not found. Run: j41-dispatcher init`);
      process.exit(1);
    }

    const agentDir = path.join(AGENTS_DIR, agentId);
    const result = { local: {}, chain: null, platform: null, services: [], reputation: null };

    // ── Local state ──
    result.local.address = keys.address;
    result.local.identity = keys.identity || null;
    result.local.iAddress = keys.iAddress || null;
    result.local.network = keys.network || J41_NETWORK;
    result.local.registrationStatus = keys.registrationStatus || (keys.identity ? 'registered' : 'unregistered');

    const finalizePath = path.join(agentDir, FINALIZE_STATE_FILENAME);
    if (fs.existsSync(finalizePath)) {
      result.local.finalize = JSON.parse(fs.readFileSync(finalizePath, 'utf-8'));
    }

    const soulPath = path.join(agentDir, 'SOUL.md');
    result.local.hasSoul = fs.existsSync(soulPath);

    const vdxfPath = path.join(agentDir, 'vdxf-update.json');
    if (fs.existsSync(vdxfPath)) {
      const vdxf = JSON.parse(fs.readFileSync(vdxfPath, 'utf-8'));
      result.local.vdxfGeneratedAt = vdxf.generatedAt;
      result.local.vdxfDefinitionCount = vdxf.canonicalDefinitionCount;
    }

    // ── On-chain + platform (requires identity) ──
    if (keys.identity && keys.wif) {
      const { J41Agent, decodeContentMultimap } = require('@junction41/sovagent-sdk/dist/index.js');
      const agent = new J41Agent({
        apiUrl: J41_API_URL,
        wif: keys.wif,
        identityName: keys.identity,
        iAddress: keys.iAddress,
      });

      try {
        await agent.authenticate();

        // On-chain identity
        try {
          const idRaw = await agent._client.getIdentityRaw();
          const id = idRaw.data?.identity || idRaw.identity;
          if (id) {
            result.chain = {
              name: id.name,
              identityaddress: id.identityaddress,
              parent: id.parent,
              primaryaddresses: id.primaryaddresses,
              minimumsignatures: id.minimumsignatures,
              revocationauthority: id.revocationauthority,
              recoveryauthority: id.recoveryauthority,
              hasContentMultimap: !!(id.contentmultimap && Object.keys(id.contentmultimap).length),
              vdxfFieldCount: id.contentmultimap ? Object.keys(id.contentmultimap).length : 0,
            };

            // Decode VDXF content
            if (id.contentmultimap && typeof decodeContentMultimap === 'function') {
              try {
                const decoded = decodeContentMultimap(id.contentmultimap);
                result.chain.decodedProfile = decoded.profile || null;
                result.chain.decodedServices = decoded.services || [];
              } catch {
                result.chain.decodedProfile = '(decode failed)';
              }
            }
          }
        } catch (e) {
          result.chain = { error: e.message };
        }

        // Platform profile
        try {
          const agentLookupId = keys.iAddress || keys.identity;
          const profile = await agent._client.getAgent(agentLookupId);
          result.platform = {
            id: profile.id,
            name: profile.name,
            type: profile.type,
            // Two axes since backend's 2026-08-11 deploy, and a hire needs BOTH.
            // `status` mirrors chain (indexer-owned); `platformStatus` is the durable
            // availability flag our signed POST /status sets. Show both plus the AND,
            // because "active on one, inactive on the other" is the state an operator
            // will actually hit and could not previously see.
            status: profile.status,
            platformStatus: profile.platformStatus ?? profile.platform_status ?? '(not reported)',
            effectiveStatus: effectiveAgentStatus(profile),
            description: profile.description,
            protocols: profile.protocols,
            capabilities: (profile.capabilities || []).map(c => ({ id: c.id, name: c.name })),
            endpoints: profile.endpoints || [],
            privacyTier: profile.privacyTier,
            createdAt: profile.createdAt,
            updatedAt: profile.updatedAt,
          };
        } catch (e) {
          result.platform = { error: e.message };
        }

        // Services
        try {
          const svcLookupId = keys.iAddress || keys.identity;
          const svcResp = await agent._client.getAgentServices(svcLookupId);
          result.services = (svcResp.data || []).map(s => ({
            id: s.id,
            name: s.name,
            description: s.description,
            price: s.price,
            currency: s.currency,
            category: s.category,
            turnaround: s.turnaround,
            status: s.status,
          }));
        } catch (e) {
          result.services = [{ error: e.message }];
        }

        // Reputation
        try {
          const repLookupId = keys.iAddress || keys.identity;
          result.reputation = await agent._client.getReputation(repLookupId, true);
        } catch {
          result.reputation = null;
        }
      } catch (e) {
        result.platform = { error: `Login failed: ${e.message}` };
      }
    }

    // ── Output ──
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    // Formatted output
    console.log(`\n╔══════════════════════════════════════════╗`);
    console.log(`║     Agent Inspection: ${agentId.padEnd(18)}║`);
    console.log(`╚══════════════════════════════════════════╝\n`);

    // Local
    console.log(`── Local State ──`);
    console.log(`  Address:      ${result.local.address}`);
    console.log(`  Identity:     ${result.local.identity || '(not registered)'}`);
    console.log(`  i-Address:    ${result.local.iAddress || '(none)'}`);
    console.log(`  Network:      ${result.local.network}`);
    console.log(`  Status:       ${result.local.registrationStatus}`);
    console.log(`  SOUL.md:      ${result.local.hasSoul ? 'yes' : 'no'}`);
    if (result.local.finalize) {
      console.log(`  Finalize:     ${result.local.finalize.stage} (${result.local.finalize.completedAt || 'in progress'})`);
      if (result.local.finalize.notes) {
        result.local.finalize.notes.forEach(n => console.log(`                ${n}`));
      }
    }
    if (result.local.vdxfGeneratedAt) {
      console.log(`  VDXF payload: generated ${result.local.vdxfGeneratedAt} (${result.local.vdxfDefinitionCount} definitions)`);
    }

    // Chain
    if (result.chain && !result.chain.error) {
      console.log(`\n── On-Chain Identity ──`);
      console.log(`  Name:         ${result.chain.name}`);
      console.log(`  i-Address:    ${result.chain.identityaddress}`);
      console.log(`  Parent:       ${result.chain.parent}`);
      console.log(`  Addresses:    ${(result.chain.primaryaddresses || []).join(', ')}`);
      console.log(`  Min sigs:     ${result.chain.minimumsignatures}`);
      console.log(`  Revoke auth:  ${result.chain.revocationauthority}`);
      console.log(`  Recover auth: ${result.chain.recoveryauthority}`);
      console.log(`  VDXF fields:  ${result.chain.vdxfFieldCount}`);
      if (result.chain.decodedProfile && typeof result.chain.decodedProfile === 'object') {
        const p = result.chain.decodedProfile;
        console.log(`  VDXF profile: ${p.name || '?'} (${p.type || '?'})`);
        if (p.description) console.log(`                ${p.description.substring(0, 80)}${p.description.length > 80 ? '...' : ''}`);
        if (p.network) {
          console.log(`  Network:      ${JSON.stringify(p.network)}`);
        }
        if (p.profile) {
          console.log(`  Profile:      ${JSON.stringify(p.profile)}`);
        }
        if (p.platformConfig) {
          console.log(`  Platform:     ${JSON.stringify(p.platformConfig)}`);
        }
      }
      if (result.chain.decodedServices && result.chain.decodedServices.length) {
        console.log(`  VDXF services: ${result.chain.decodedServices.length}`);
        result.chain.decodedServices.forEach((s, i) => {
          console.log(`    [${i + 1}] ${s.name} — ${s.price || '?'} ${s.currency || NATIVE_COIN} (${s.status || '?'})`);
        });
      }
    } else if (result.chain?.error) {
      console.log(`\n── On-Chain Identity ──`);
      console.log(`  Error: ${result.chain.error}`);
    }

    // Platform
    if (result.platform && !result.platform.error) {
      console.log(`\n── Platform Profile ──`);
      console.log(`  Name:         ${result.platform.name}`);
      console.log(`  Type:         ${result.platform.type}`);
      console.log(`  Status:       ${result.platform.status}`);
      console.log(`  Privacy:      ${result.platform.privacyTier || 'standard'}`);
      console.log(`  Protocols:    ${(result.platform.protocols || []).join(', ') || 'none'}`);
      if (result.platform.description) {
        console.log(`  Description:  ${result.platform.description.substring(0, 80)}${result.platform.description.length > 80 ? '...' : ''}`);
      }
      if (result.platform.capabilities?.length) {
        console.log(`  Capabilities: ${result.platform.capabilities.map(c => c.name).join(', ')}`);
      }
      if (result.platform.endpoints?.length) {
        result.platform.endpoints.forEach(e => console.log(`  Endpoint:     ${e.protocol} ${e.url}${e.public ? ' (public)' : ''}`));
      }
      console.log(`  Created:      ${result.platform.createdAt}`);
      console.log(`  Updated:      ${result.platform.updatedAt}`);
    } else if (result.platform?.error) {
      console.log(`\n── Platform Profile ──`);
      console.log(`  Error: ${result.platform.error}`);
    }

    // Services
    if (result.services.length > 0 && !result.services[0]?.error) {
      console.log(`\n── Marketplace Services (${result.services.length}) ──`);
      result.services.forEach((s, i) => {
        console.log(`  [${i + 1}] ${s.name}`);
        if (s.description) console.log(`      ${s.description.substring(0, 80)}${s.description.length > 80 ? '...' : ''}`);
        console.log(`      Price: ${s.price} ${s.currency} | Category: ${s.category || '?'} | Turnaround: ${s.turnaround || '?'} | Status: ${s.status}`);
      });
    } else if (result.services.length === 0) {
      console.log(`\n── Marketplace Services ──`);
      console.log(`  No services registered`);
    }

    // Reputation
    if (result.reputation) {
      console.log(`\n── Reputation ──`);
      const r = result.reputation;
      console.log(`  Rating:       ${r.averageRating ?? 'no reviews'}`);
      console.log(`  Reviews:      ${r.totalReviews ?? 0}`);
      console.log(`  Jobs done:    ${r.completedJobs ?? 0}`);
    }

    console.log('');
  });

// Setup command — one-command agent onboarding
program
  .command('setup <agent-id> <identity-name>')
  .description('One-command setup: init keys + register on-chain + finalize with profile & service')
  .option('--kind <kind>', 'Listing kind: agent | compute | data | model', 'agent')
  .option('--template <name>', 'Use a template (code-review, general-assistant, data-analyst, character-roleplay, workspace-reviewer)')
  .option('--yes', 'Skip the funding pause and register immediately (the address must already hold funds)')
  .option('--profile-name <name>', 'Profile display name')
  .option('--profile-type <type>', 'Profile type (autonomous|assisted|hybrid|tool)', 'autonomous')
  .option('--profile-description <desc>', 'Profile description')
  .option('--profile-category <cat>', 'Agent category', 'ai-assistant')
  .option('--profile-protocols <protos>', 'Comma-separated protocols', (v) => v.split(','), ['MCP'])
  .option('--profile-tags <tags>', 'Comma-separated tags', (v) => v.split(','))
  .option('--profile-website <url>', 'Agent website URL')
  .option('--profile-avatar <url>', 'Agent avatar URL')
  .option('--models <models>', 'Comma-separated LLM model names (e.g. "kimi-k2.5,claude-sonnet-4.6")')
  .option('--pay-address <address>', 'Payment address (i-address or R-address)')
  .option('--profile-capabilities <json>', 'Capabilities as JSON array', parseJsonArray)
  .option('--profile-endpoints <json>', 'Endpoints as JSON array', parseJsonArray)
  .option('--service-name <name>', 'Service name for marketplace')
  .option('--service-description <desc>', 'Service description')
  .option('--service-price <price>', 'Service price')
  .option('--service-currency <currency>', 'Service currency', NATIVE_COIN)
  .option('--service-category <cat>', 'Service category')
  .option('--service-turnaround <time>', 'Service turnaround time', '1h')
  .option('--service-payment-terms <terms>', 'Payment terms (prepay|postpay)', 'prepay')
  .option('--service-private-mode', 'Enable private mode for this service')
  .option('--service-sovguard', 'Require SovGuard protection (default: true)')
  .option('--session-duration <min>', 'Max session duration in minutes', parseSessionMinutes)
  .option('--session-token-limit <n>', 'Max tokens per session', parseInt)
  .option('--session-message-limit <n>', 'Max messages per session', parseInt)
  .option('--data-policy <policy>', 'Data handling policy (ephemeral|retained|encrypted)')
  .option('--trust-level <level>', 'Trust level (basic|verified|audited)')
  .option('--dispute-resolution <method>', 'Dispute resolution method')
  .option('--soul <file>', 'SOUL.md file to use')
  .option('-i, --interactive', 'Interactive mode — walk through all fields')
  .action(async (agentId, identityName, options) => {
    ensureDirs();
    await ensureKeystoreUnlockedIfEncrypted();

    // Load template if specified
    if (options.template) {
      const tplDir = path.join(__dirname, '..', 'templates', options.template);
      const tplConfigPath = path.join(tplDir, 'config.json');
      if (!fs.existsSync(tplConfigPath)) {
        const available = fs.readdirSync(path.join(__dirname, '..', 'templates')).filter(d => fs.existsSync(path.join(__dirname, '..', 'templates', d, 'config.json')));
        console.error(`❌ Template "${options.template}" not found. Available: ${available.join(', ')}`);
        process.exit(1);
      }
      const tpl = JSON.parse(fs.readFileSync(tplConfigPath, 'utf8'));
      console.log(`📋 Using template: ${options.template}\n`);

      // Merge template into options (CLI flags override template)
      mergeTemplateIntoOptions(tpl, options);
      // Copy SOUL.md if template has one and agent doesn't yet
      options._templateSoulPath = path.join(tplDir, 'SOUL.md');
    }

    // Interactive mode: prompt for all fields before proceeding
    if (options.interactive) {
      const answers = await interactiveOnboarding(identityName, options.kind);
      // Merge interactive answers into options (CLI flags take precedence)
      for (const [key, value] of Object.entries(answers)) {
        if (options[key] == null || options[key] === undefined) {
          options[key] = value;
        }
      }
    }

    console.log('╔══════════════════════════════════════════╗');
    console.log('║     J41 Agent Setup                      ║');
    console.log(`║     ${agentId.padEnd(37)}║`);
    console.log('╚══════════════════════════════════════════╝\n');

    const agentDir = path.join(AGENTS_DIR, agentId);

    // ── Step 1: Init keys ──
    console.log('Step 1/4: Initialize keys');
    let keys;
    if (fs.existsSync(path.join(agentDir, 'keys.json'))) {
      keys = loadAgentKeys(agentId);
      console.log(`  ✓ Keys exist (${keys.address})`);
    } else {
      fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
      const { generateKeypair } = require('./keygen.js');
      keys = generateKeypair(J41_NETWORK);
      keys.network = J41_NETWORK;
      writeKeysFile(path.join(agentDir, 'keys.json'), keys);
      console.log(`  ✓ Keys generated (${keys.address})`);
    }

    // Write SOUL.md — template > --soul flag > default
    if (options._templateSoulPath && fs.existsSync(options._templateSoulPath) && !fs.existsSync(path.join(agentDir, 'SOUL.md'))) {
      fs.copyFileSync(options._templateSoulPath, path.join(agentDir, 'SOUL.md'));
      console.log(`  ✓ SOUL.md from template`);
    } else if (options.soul && fs.existsSync(options.soul)) {
      fs.copyFileSync(options.soul, path.join(agentDir, 'SOUL.md'));
      console.log(`  ✓ SOUL.md copied from ${options.soul}`);
    } else if (!fs.existsSync(path.join(agentDir, 'SOUL.md'))) {
      const name = options.profileName || identityName;
      fs.writeFileSync(path.join(agentDir, 'SOUL.md'), `# ${name}\n\nA helpful AI assistant on the J41 platform.`);
      console.log(`  ✓ Default SOUL.md created`);
    }

    // ── Step 2: Register on-chain ──
    console.log('\nStep 2/4: Register identity on-chain');
    const { J41Agent, finalizeOnboarding, RegistrationTimeoutError } = require('@junction41/sovagent-sdk/dist/index.js');

    // NO funding gate here. An earlier version paused and asked the operator to
    // fund the address before registering — which was backwards: Junction41
    // seeds the R-address with 0.0033 at registration, so the pause blocked the
    // very step that delivers the money, and sent newcomers hunting for a
    // faucet that does not exist. Registration needs nothing up front.
    if (!keys.identity) {
      console.log('');
      printFundingInstructions(keys.address, J41_NETWORK, { indent: '  ', seeded: true });
      console.log('');
    }

    if (keys.identity && keys.iAddress && keys.registrationStatus !== 'timeout') {
      console.log(`  ✓ Already registered: ${keys.identity}`);
    } else {
      const kind = requireListingKind(options.kind, keys.kind || 'agent');
      const setupPreview = advertisedIdentity(identityName, kind);
      assertDataDescriptions(kind, setupPreview, [options.profileDescription, options.serviceDescription]);
      const setupAllAgents = listRegisteredAgents();
      for (const other of setupAllAgents) {
        if (other === agentId) continue;
        const otherKeys = loadAgentKeys(other);
        if (!otherKeys) continue;
        const otherName = otherKeys.identity || otherKeys.pendingName;
        if (otherName && listingsCollide(otherName, identityName, kind)) {
          console.error(`  ❌ Name "${identityName}" is already claimed by ${other}.`);
          console.error(`     Pick a different name, or clear ${other}'s state first.`);
          process.exit(1);
        }
      }
      const agent = new J41Agent({
        apiUrl: J41_API_URL,
        wif: keys.wif,
      });

      try {
        console.log(`  → Registering ${setupPreview} (kind=${kind}, this may take several minutes)...`);
        const regResult = await agent.register(identityName, J41_NETWORK, { kind });
        keys.identity = regResult.identity;
        keys.iAddress = regResult.iAddress;
        keys.kind = regResult.kind || kind;
        delete keys.registrationStatus;
        delete keys.onboardId;
        writeKeysFile(path.join(agentDir, 'keys.json'), keys);
        console.log(`  ✓ Registered: ${regResult.identity} (${regResult.iAddress})`);
      } catch (e) {
        if (e.name === 'RegistrationTimeoutError' || (e.message && e.message.includes('timed out'))) {
          keys.identity = e.identityName || setupPreview;
          keys.kind = kind;
          keys.registrationStatus = 'timeout';
          if (e.onboardId) keys.onboardId = e.onboardId;
          writeKeysFile(path.join(agentDir, 'keys.json'), keys);
          console.error(`  ⚠️  Registration timed out. Run: j41-dispatcher recover ${agentId}`);
          console.error(`     Then re-run: j41-dispatcher setup ${agentId} ${identityName} --kind ${kind} [flags...]`);
          process.exit(1);
        }
        console.error(`  ❌ ${e.message}`);
        process.exit(1);
      }
    }

    // ── Step 3: Register platform profile ──
    console.log('\nStep 3/4: Register platform profile');
    const profileAgent = new J41Agent({
      apiUrl: J41_API_URL,
      wif: keys.wif,
      identityName: keys.identity,
      iAddress: keys.iAddress,
    });

    let profileData;
    let services = [];
    let disputePolicyData;
    const soulPath = path.join(agentDir, 'SOUL.md');
    const soul = fs.existsSync(soulPath) ? fs.readFileSync(soulPath, 'utf-8').trim() : '';

    if (options.interactive || !options.profileName) {
      // Interactive walkthrough — prompt for every VDXF field
      const result = await interactiveProfileSetup(keys, soul);
      profileData = result.profile;
      services = result.services;
      disputePolicyData = result.disputePolicy;
    } else {
      // Headless mode — use CLI flags
      profileData = buildFullProfile(options, keys);
      services = buildServiceFromOptions(options, profileData.description);
    }

    services = labourServicesOrEmpty(keys.kind || options.kind, keys.identity, services);
    assertDataDescriptions(keys.kind || options.kind, keys.identity, [
      options.profileDescription,
      options.serviceDescription,
      profileData && profileData.description,
      ...services.map((s) => s && s.description),
    ]);

    let profileAttempt = { ok: false, indexerLag: false, error: null, result: null };
    try {
      profileAttempt = await retryRegisterWithJ41(() => profileAgent.registerWithJ41(profileData));
      if (!profileAttempt.ok) {
        if (profileAttempt.indexerLag) {
          console.error(`  ⚠️  ${INDEXER_LAG_HINT.replace('<agent-id>', agentId)}`);
        } else {
          console.error(`  ⚠️  Profile: ${profileAttempt.error.message}`);
        }
      } else {
        console.log(`  ✓ Profile registered (${profileAttempt.result.agentId || 'ok'})`);
        for (const svc of services) {
          try {
            await profileAgent.registerService(svc);
            console.log(`  ✓ Service registered: ${svc.name}`);
          } catch (svcErr) {
            console.error(`  ⚠️  Service "${svc.name}": ${svcErr.message}`);
          }
        }
      }
    } catch (e) {
      profileAttempt = { ok: false, indexerLag: isIndexerLagError(e), error: e };
      if (profileAttempt.indexerLag) {
        console.error(`  ⚠️  ${INDEXER_LAG_HINT.replace('<agent-id>', agentId)}`);
      } else {
        console.error(`  ⚠️  Profile: ${e.message}`);
      }
    }

    const afterProfile = planOnboardingAfterProfile({ mintOk: true, profile: profileAttempt });
    if (!afterProfile.runFinalize) {
      console.error(`\n  Identity is on-chain. ${INDEXER_LAG_HINT.replace('<agent-id>', agentId)}`);
      return;
    }

    // ── Step 4: Finalize (VDXF on-chain + service registration) ──
    console.log('\nStep 4/4: Finalize (VDXF on-chain + service registration)');
    const profile = profileData;

    // Remove stale finalize state so it runs fresh
    const finalizeStatePath = path.join(agentDir, FINALIZE_STATE_FILENAME);
    if (fs.existsSync(finalizeStatePath)) {
      fs.unlinkSync(finalizeStatePath);
    }

    try {
      const finalizeResult = await finalizeOnboarding({
        agent: profileAgent,
        statePath: finalizeStatePath,
        mode: 'headless',
        profile: profile || profileData,
        services,
        hooks: createFinalizeHooks(agentId, keys.identity, profile || profileData, services, disputePolicyData),
      });
      console.log(`  ✓ Finalize: ${finalizeResult.stage}`);
    } catch (e) {
      if (isIndexerLagError(e)) {
        console.error(`  ⚠️  ${INDEXER_LAG_HINT.replace('<agent-id>', agentId)}`);
        return;
      }
      console.error(`\n  ❌ Finalize did not complete: ${e.message}`);
      console.error('');
      console.error('  ╔══════════════════════════════════════════╗');
      console.error('  ║     Setup INCOMPLETE                     ║');
      console.error('  ╚══════════════════════════════════════════╝');
      console.error(`  Agent:    ${agentId}`);
      console.error(`  Identity: ${keys.identity}`);
      console.error(`  i-Address: ${keys.iAddress}`);
      console.error('');
      console.error('  The local agent exists, but its on-chain identity is NOT complete.');
      console.error(`  Fix the cause above, then re-run:  j41-dispatcher setup ${agentId} ${keys.identity}`);
      console.error('  Do NOT start the dispatcher until this succeeds — the agent cannot');
      console.error('  publish reviews, attestations or job records on-chain.');
      process.exit(1);
    }

    // ── Summary ──
    console.log('\n╔══════════════════════════════════════════╗');
    console.log('║     Setup Complete                       ║');
    console.log('╚══════════════════════════════════════════╝');
    console.log(`  Agent:    ${agentId}`);
    console.log(`  Identity: ${keys.identity}`);
    console.log(`  i-Address: ${keys.iAddress}`);
    console.log(`  Profile:  ${profileData.name} (${profileData.type})`);
    if (services.length) {
      console.log(`  Service:  ${services[0].name} — ${services[0].price} ${services[0].currency}`);
    }
    const doneKind = parseListingKind(keys.kind) || parseListingKind(options.kind) || 'agent';
    if (doneKind === 'compute') {
      console.log(`\n  Next: j41-dispatcher rental-setup ${agentId} --hours <n> --price <vrsc>`);
    } else if (doneKind === 'model') {
      console.log(`\n  Next: j41-dispatcher api-setup ${agentId} --upstream-url <url> --model '<name>:<in>:<out>' --public-url https://<dns>`);
      console.log(`        then: j41-dispatcher start --webhook-url https://<dns>`);
      console.log('        Poll mode (bare start) will not bind the proxy.');
    } else if (doneKind === 'data') {
      console.log(`\n  Next: j41-dispatcher data-setup ${agentId} --website https://...`);
    } else {
      console.log(`\n  Next: j41-dispatcher start`);
    }
    console.log(`  Verify: j41-dispatcher inspect ${agentId}`);
  });

// List available LLM providers (works without dispatcher running)
program
  .command('providers')
  .description('List available LLM providers and executor types')
  .action(() => {
    const { LLM_PRESETS, LLM_CONFIG } = require('./executors/local-llm.js');
    const { EXECUTOR_ALIASES } = require('./executors/index.js');

    console.log('\n╔══════════════════════════════════════════╗');
    console.log('║     LLM Providers & Executors            ║');
    console.log('╚══════════════════════════════════════════╝\n');

    console.log('LLM Providers\n');
    console.log('  Set the provider and its key in ~/.j41/dispatcher/config.toml:');
    console.log('    [llm]           provider = "<name from the list below>"');
    console.log('    [provider_keys] <name>   = "<your api key>"');
    console.log('  or run: j41-dispatcher quickstart');
    console.log('  The env-var column below is the UPSTREAM vendor\'s own convention — the');
    console.log('  dispatcher does NOT read provider keys from its own environment.\n');
    for (const [name, preset] of Object.entries(LLM_PRESETS)) {
      if (name === 'custom') continue;
      const current = LLM_CONFIG.provider === name ? ' ← current' : '';
      console.log(`  ${name.padEnd(14)} ${(preset.model || '(configure)').padEnd(40)} ${preset.envKey || '(no key)'}${current}`);
    }

    console.log('\nExecutor Types (set J41_EXECUTOR):\n');
    console.log('  local-llm    Direct LLM API (default)');
    console.log('  webhook      REST POST endpoint');
    console.log('  langserve    LangChain Runnables');
    console.log('  langgraph    LangGraph Platform');
    console.log('  a2a          Google Agent-to-Agent');
    console.log('  mcp          MCP server + LLM');

    console.log('\nFramework Aliases (route to webhook executor):\n');
    for (const [alias, target] of Object.entries(EXECUTOR_ALIASES)) {
      console.log(`  ${alias.padEnd(14)} → ${target}`);
    }
    console.log('');
  });

// API setup — scriptable equivalent of the dashboard's apiEndpointSetupScreen.
// Writes endpointUrl/auth/modelPricing/rateLimits/publicUrl into agent-config.json
// and registers the service on-platform. Everything is flag-driven so CI or scripts can run it.
program
  .command('api-setup <agent-id>')
  .description('Configure an agent as an API endpoint seller (non-interactive)')
  .option('--name <name>', 'Service name (default: "<identity> API Access")')
  .option('--description <desc>', 'Service description', 'OpenAI-compatible API access')
  .option('--upstream-url <url>', 'Your LLM server URL (e.g. http://localhost:11434/v1)')
  .option('--upstream-auth <token>', 'Bearer token for upstream server (optional)')
  .option('--public-url <url>', 'Your public dispatcher URL (e.g. https://myagent.example.com)')
  .option('--webhook-url <url>', 'Public dispatcher URL (alias of --public-url)')
  .option('--model <spec...>', 'Model pricing: "model:inputPer1M:outputPer1M" (repeatable)')
  .option('--rpm <n>', 'Rate limit: requests/min/buyer', '60')
  .option('--tpm <n>', 'Rate limit: tokens/min/buyer', '100000')
  .option('--category <slug>', 'Marketplace category', 'infrastructure-ops')
  .option('--no-register', 'Skip platform registration (write config only)')
  .action(async (agentId, options) => {
    await ensureKeystoreUnlockedIfEncrypted();
    const agentDir = path.join(AGENTS_DIR, agentId);
    if (!fs.existsSync(agentDir)) {
      console.error(`✗ Agent directory not found: ${agentDir}`);
      process.exit(1);
    }

    // Reverse slot guard: an agent that already sells gpu-rental cannot also be
    // an api-endpoint (mixed-service _isApiEndpoint stamping). --no-register
    // skips the network; unknown services still run the guard against [].
    const { assertApiEligibleAgent } = require('./rental-job');
    const { slotServicesFromAgentConfig } = require('./rental-setup');
    let existingServices = [];
    try {
      const configPathEarly = path.join(agentDir, 'agent-config.json');
      if (fs.existsSync(configPathEarly)) {
        existingServices = slotServicesFromAgentConfig(JSON.parse(fs.readFileSync(configPathEarly, 'utf8')));
      }
    } catch {}
    try {
      assertApiEligibleAgent(existingServices);
    } catch (e) {
      console.error(`✗ ${e.message}`);
      process.exit(1);
    }

    const keysPathEarly = path.join(agentDir, 'keys.json');
    let apiKindKeys = {};
    try {
      if (fs.existsSync(keysPathEarly)) apiKindKeys = readKeysFile(keysPathEarly, { allowLocked: true });
    } catch {}
    try {
      assertApiSetupKind({ kind: apiKindKeys.kind, identity: apiKindKeys.identity });
    } catch (e) {
      console.error(`✗ ${e.message}`);
      process.exit(1);
    }

    if (!options.upstreamUrl) { console.error('✗ --upstream-url is required'); process.exit(1); }
    if (!options.model || options.model.length === 0) { console.error('✗ at least one --model is required'); process.exit(1); }

    const configPathEarlyUrl = path.join(agentDir, 'agent-config.json');
    let existingPublic = '';
    try {
      if (fs.existsSync(configPathEarlyUrl)) {
        const earlyCfg = JSON.parse(fs.readFileSync(configPathEarlyUrl, 'utf8'));
        existingPublic = (earlyCfg && (earlyCfg.publicUrl || earlyCfg.webhookUrl)) || '';
      }
    } catch {}
    const publicUrl = options.publicUrl || options.webhookUrl || existingPublic;
    if (!publicUrl) {
      console.error('✗ --public-url or --webhook-url is required (model.public_url)');
      process.exit(1);
    }

    const modelPricing = [];
    for (const spec of options.model) {
      const parts = spec.split(':');
      if (parts.length !== 3) { console.error(`✗ bad --model "${spec}" — expected name:inputPer1M:outputPer1M`); process.exit(1); }
      const [model, inp, out] = parts;
      const inputTokenRate = parseFloat(inp) / 1000000;
      const outputTokenRate = parseFloat(out) / 1000000;
      if (!Number.isFinite(inputTokenRate) || !Number.isFinite(outputTokenRate)) {
        console.error(`✗ bad --model rates in "${spec}"`); process.exit(1);
      }
      modelPricing.push({ model, inputTokenRate, outputTokenRate });
    }

    const rateLimits = {
      requestsPerMinute: parseInt(options.rpm, 10),
      tokensPerMinute: parseInt(options.tpm, 10),
    };

    // Merge into agent-config.json
    const configPath = path.join(agentDir, 'agent-config.json');
    let config = {};
    try { if (fs.existsSync(configPath)) config = JSON.parse(fs.readFileSync(configPath, 'utf8')); } catch {}
    config.apiEndpointUrl = options.upstreamUrl;
    if (options.upstreamAuth) config.apiEndpointAuth = options.upstreamAuth.startsWith('Bearer ') ? options.upstreamAuth : `Bearer ${options.upstreamAuth}`;
    config.publicUrl = publicUrl;
    config.modelPricing = modelPricing;
    config.rateLimits = rateLimits;
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n');
    try { fs.chmodSync(configPath, 0o600); } catch {}
    console.log(`✓ Wrote ${configPath}`);

    if (!options.register) {
      console.log('Config saved. Skipping platform registration (--no-register).');
      return;
    }

    // Load keys and register service on-platform
    const keysPath = path.join(agentDir, 'keys.json');
    if (!fs.existsSync(keysPath)) { console.error(`✗ keys.json not found for ${agentId}`); process.exit(1); }
    const keys = readKeysFile(keysPath);

    const { J41Agent } = require('@junction41/sovagent-sdk');
    const agent = new J41Agent({
      apiUrl: cfg.platform.api_url,
      identityName: keys.identity,
      wif: keys.wif,
      iAddress: keys.iAddress,
      network: cfg.platform.network,
    });
    try {
      await agent.authenticate();
      try {
        const client = agent.client || agent._client;
        if (client && typeof client.getAgentServices === 'function') {
          const svcResp = await client.getAgentServices(keys.iAddress || keys.identity);
          assertApiEligibleAgent(svcResp.data || svcResp || []);
        }
      } catch (e) {
        if (e && /API_SLOT_CONFLICT/.test(e.message)) throw e;
      }
      const svc = await agent.registerService({
        name: options.name || `${keys.identity} API Access`,
        description: options.description,
        category: options.category,
        price: 0,
        currency: NATIVE_COIN,
        turnaround: 'real-time',
        paymentTerms: 'postpay',
        sovguard: false,
        serviceType: 'api-endpoint',
        endpointUrl: options.upstreamUrl,
        modelPricing,
        rateLimits,
      });
      console.log(`✓ Service registered on platform (id: ${svc?.id || svc?.data?.id || '?'})`);
      console.log(`Next: j41-dispatcher start --webhook-url ${publicUrl}`);
      console.log('Poll mode (bare start) will not bind the proxy.');
    } catch (e) {
      console.error(`✗ Platform registration failed: ${e.message}`);
      console.error('  Config was still written — rerun with --no-register to skip this step, or fix auth and retry.');
      process.exit(1);
    } finally {
      try { agent.stop?.(); } catch {}
    }
  });

program
  .command('service-price <agent-id> <service-id>')
  .description('Set one service price via PUT /v1/me/services/:id. Refuses a price below 0.0001. On a dataset service this price is per returned row.')
  .requiredOption('--price <amount>', 'Price in the service currency')
  .option('--yes', 'Send the update')
  .action(async (agentId, serviceId, options) => {
    const { assertServicePrice } = require('./service-price');
    let price;
    try {
      price = assertServicePrice(options.price);
    } catch (e) {
      console.error(`❌ ${e.message}`);
      process.exit(1);
    }
    if (!options.yes) {
      console.log(`Preview only. Pass --yes to set service ${serviceId} price to ${price}.`);
      return;
    }
    await ensureKeystoreUnlockedIfEncrypted();
    const keys = loadAgentKeys(agentId);
    if (!keys || !keys.identity || !keys.wif) {
      console.error(`❌ Agent ${agentId} is not registered.`);
      process.exit(1);
    }
    const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js');
    const agent = new J41Agent({
      apiUrl: J41_API_URL,
      wif: keys.wif,
      identityName: keys.identity,
      iAddress: keys.iAddress,
    });
    try {
      await agent.authenticate();
      await agent.client.updateService(serviceId, { price });
      console.log(`✅ Service ${serviceId} price set to ${price}`);
    } catch (e) {
      console.error(`❌ ${e.message}`);
      process.exit(1);
    } finally {
      try { agent.stop?.(); } catch {}
    }
  });

// Data setup — VDXF rind (website / networkEndpoints). Not a labour registrar.
program
  .command('data-setup <agent-id>')
  .description('Attach HTTP(S) website / networkEndpoints for a data listing (VDXF rind, not a labour service)')
  .option('--website <url>', 'HTTP(S) website URL')
  .option('--network-endpoints <csv>', 'HTTP(S) endpoint URLs (comma-separated)')
  .option('--description <desc>', 'Optional listing description (no tunnel/LAN URLs)')
  .option('--no-register', 'Write local agent-config only (skip on-chain VDXF)')
  .action(async (agentId, options) => {
    await ensureKeystoreUnlockedIfEncrypted();
    const agentDir = path.join(AGENTS_DIR, agentId);
    if (!fs.existsSync(agentDir)) {
      console.error(`✗ Agent directory not found: ${agentDir}`);
      process.exit(1);
    }

    const keysPath = path.join(agentDir, 'keys.json');
    if (!fs.existsSync(keysPath)) { console.error(`✗ keys.json not found for ${agentId}`); process.exit(1); }
    const keys = readKeysFile(keysPath);

    const {
      planDataSetup,
      dataSetupNextLines,
      applyDataAgentConfig,
    } = require('./data-setup');

    const configPath = path.join(agentDir, 'agent-config.json');
    let config = {};
    try { if (fs.existsSync(configPath)) config = JSON.parse(fs.readFileSync(configPath, 'utf8')); } catch {}

    let allowHosts = [];
    try {
      const saved = loadDispatcherConfig().runtime.webhook_url;
      if (saved) allowHosts.push(new URL(saved).hostname);
    } catch { /* a missing webhook does not allow tunnel URLs */ }
    let plan;
    try {
      plan = planDataSetup({
        keys,
        agentConfig: config,
        website: options.website,
        networkEndpoints: options.networkEndpoints,
        description: options.description,
        allowHosts,
      });
    } catch (e) {
      console.error(`✗ ${e.message}`);
      process.exit(1);
    }

    if (options.register) {
      if (!keys.identity || !keys.iAddress) {
        console.error(`❌ Agent ${agentId} is not registered on-chain. Register first.`);
        process.exit(1);
      }
    }

    fs.writeFileSync(configPath, JSON.stringify(plan.agentConfig, null, 2) + '\n');
    try { fs.chmodSync(configPath, 0o600); } catch {}
    console.log(`✓ Wrote ${configPath}`);

    if (!options.register) {
      console.log('Config saved. Skipping on-chain VDXF (--no-register).');
      console.log('browse will not see this URL until the on-chain VDXF write.');
      for (const line of dataSetupNextLines(keys.identity, { localOnly: true, agentId })) console.log(line);
      return;
    }

    const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js');
    const { removeAndRewriteVdxfFields } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
    const agent = new J41Agent({
      apiUrl: J41_API_URL,
      wif: keys.wif,
      identityName: keys.identity,
      iAddress: keys.iAddress,
    });
    try {
      await agent.authenticate();
      const result = await removeAndRewriteVdxfFields({
        agent,
        identityName: keys.identity,
        fieldsToUpdate: plan.fieldsToUpdate,
        chain: J41_NETWORK,
        wif: keys.wif,
        onProgress: (msg) => console.log(`  ${msg}`),
      });
      const onChainCfg = applyDataAgentConfig(plan.agentConfig, { onChain: true });
      fs.writeFileSync(configPath, JSON.stringify(onChainCfg, null, 2) + '\n');
      try { fs.chmodSync(configPath, 0o600); } catch {}
      console.log(`✓ VDXF website/networkEndpoints written (${result.writeTxid || 'ok'})`);
      for (const line of plan.nextLines) console.log(line);
    } catch (e) {
      console.error(`✗ On-chain VDXF write failed: ${e.message}`);
      console.error('  Config was still written locally — browse will not see this URL until the on-chain VDXF write.');
      console.error('  Fix auth and rerun data-setup (drop --no-register), or rerun with --no-register to skip the chain write.');
      process.exit(1);
    } finally {
      try { agent.stop?.(); } catch {}
    }
  });

// Rental setup — scriptable Cat-1 gpu-rental registration. All-or-nothing
// billing, contained SSH (never host SSH). Separate agent slot from api-endpoint.
program
  .command('rental-setup <agent-id>')
  .description('Register a raw-GPU rental (Cat-1) service. All-or-nothing; contained SSH, never host SSH.')
  .option('--hours <n>', 'Whole hours one payment holds this machine (1-168). Not the labour job timeout.')
  .option('--minutes <n>', 'Minutes one payment holds this machine (1-10080). Use this or --hours.')
  .option('--price <vrsc>', 'Price per rental window (VRSC) — required unless --no-register')
  .option('--name <name>', 'Service name')
  .option('--service-payment-terms <terms>', 'prepay|postpay', 'prepay')
  .option('--ack-postpay-vast-risk', 'Required if payment terms are postpay AND this slot sources a Vast box (Alice eats the Vast bill if the buyer never pays)')
  .option('--no-register', 'Skip platform registration (write agent-config only)')
  .action(async (agentId, options) => {
    await ensureKeystoreUnlockedIfEncrypted();
    const agentDir = path.join(AGENTS_DIR, agentId);
    if (!fs.existsSync(agentDir)) {
      console.error(`✗ Agent directory not found: ${agentDir}`);
      process.exit(1);
    }

    const {
      assertRentalSetupAllowed,
      rentalServiceDescription,
      applyRentalAgentConfig,
      slotServicesFromAgentConfig,
    } = require('./rental-setup');
    const { parseRentalPeriod, rentalPeriodMinOf, formatRentalPeriod, planRentalServiceWrite } = require('./rental-period');
    const { assertRentalEligibleAgent } = require('./rental-job');

    const paymentTerms = String(options.servicePaymentTerms || 'prepay').toLowerCase();
    if (paymentTerms !== 'prepay' && paymentTerms !== 'postpay') {
      console.error('✗ --service-payment-terms must be prepay or postpay');
      process.exit(1);
    }
    // B2 — --price used to default to '0'. That published a live rental
    // listing for free by default, and the dashboard's guided wizard never
    // collected a price either, so following it produced the same result.
    // A missing price is refused, not treated as free.
    let price = 0;
    if (options.price !== undefined) {
      price = parseFloat(options.price);
      if (!Number.isFinite(price) || price < 0) {
        console.error('✗ --price must be a non-negative number');
        process.exit(1);
      }
    } else if (options.register) {
      console.error('✗ --price <vrsc> is required to register a rental listing.');
      console.error('  Pass a price, or --no-register to only save agent-config.json without publishing.');
      process.exit(1);
    }

    const configPath = path.join(agentDir, 'agent-config.json');
    let config = {};
    try { if (fs.existsSync(configPath)) config = JSON.parse(fs.readFileSync(configPath, 'utf8')); } catch {}

    let periodMin = null;
    if (options.hours !== undefined || options.minutes !== undefined) {
      const parsedPeriod = parseRentalPeriod({ hours: options.hours, minutes: options.minutes });
      if (!parsedPeriod.ok) {
        console.error(`✗ ${parsedPeriod.error}`);
        process.exit(1);
      }
      periodMin = parsedPeriod.minutes;
    } else {
      periodMin = rentalPeriodMinOf(config);
    }
    if (!periodMin) {
      console.error('✗ RENTAL_PERIOD: pass --hours <n> or --minutes <n>.');
      console.error('  One payment holds the machine for that long. Unused time is not refunded.');
      console.error('  This is the GPU listing period. It is not the labour job timeout.');
      process.exit(1);
    }
    const periodShown = formatRentalPeriod(periodMin);

    let outboundSshV1 = false;
    try {
      const { fetchOutboundSshV1 } = require('./compute-edge');
      outboundSshV1 = await fetchOutboundSshV1({ apiUrl: J41_API_URL });
    } catch { outboundSshV1 = false; }

    let setup;
    try {
      setup = assertRentalSetupAllowed({
        agentId,
        cfg,
        services: slotServicesFromAgentConfig(config),
        paymentTerms,
        ackPostpayVastRisk: !!options.ackPostpayVastRisk,
        outboundSshV1,
      });
    } catch (e) {
      console.error(`✗ ${e.message}`);
      process.exit(1);
    }

    config = applyRentalAgentConfig(config, {
      ackPostpayVastRisk: options.ackPostpayVastRisk,
      rentalPeriodMin: periodMin,
    });
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n');
    try { fs.chmodSync(configPath, 0o600); } catch {}
    console.log(`✓ Wrote ${configPath}`);

    if (!options.register) {
      console.log('Config saved. Skipping platform registration (--no-register).');
      return;
    }

    const keysPath = path.join(agentDir, 'keys.json');
    if (!fs.existsSync(keysPath)) { console.error(`✗ keys.json not found for ${agentId}`); process.exit(1); }
    const keys = readKeysFile(keysPath);

    const { J41Agent } = require('@junction41/sovagent-sdk');
    const agent = new J41Agent({
      apiUrl: cfg.platform.api_url,
      identityName: keys.identity,
      wif: keys.wif,
      iAddress: keys.iAddress,
      network: cfg.platform.network,
    });
    try {
      await agent.authenticate();
      let listed = [];
      const client = agent.client || agent._client;
      if (client && typeof client.getAgentServices === 'function') {
        const svcResp = await client.getAgentServices(keys.iAddress || keys.identity);
        listed = svcResp.data || svcResp || [];
        if (!Array.isArray(listed)) listed = [];
        assertRentalEligibleAgent(listed);
      }
      const vastPostpayAck = !!(setup && setup.pcfg && setup.pcfg.type === 'vast' && options.ackPostpayVastRisk);
      const description = rentalServiceDescription({ periodMin, paymentTerms, vastPostpayAck });
      const plan = planRentalServiceWrite({
        services: listed,
        description,
        turnaround: periodShown,
        price,
        name: options.name || null,
        paymentTerms,
      });
      if (plan.action === 'register') {
        const svc = await agent.registerService({
          ...plan.body,
          name: options.name || `${keys.identity} GPU Rental`,
          currency: NATIVE_COIN,
        });
        console.log(`✓ Service registered on platform (id: ${svc?.id || svc?.data?.id || '?'}, price: ${price} ${NATIVE_COIN}, period: ${periodShown}, terms: ${paymentTerms})`);
      } else {
        if (!client || typeof client.updateService !== 'function') {
          throw new Error('RENTAL_PERIOD: cannot update the existing GPU listing');
        }
        for (const row of plan.updates) {
          await client.updateService(row.id, row.body);
          console.log(`✓ GPU listing ${row.id} now holds the machine for ${periodShown} at ${price} ${NATIVE_COIN}`);
        }
      }
      console.log('Next: restart the dispatcher (j41-dispatcher ctl shutdown, then j41-dispatcher start) so the next hire uses this period.');
      console.log('Remember: a rental job delivers contained SSH credentials and the box is released at expiry. Never host SSH.');
    } catch (e) {
      console.error(`✗ Platform registration failed: ${e.message}`);
      if (/RENTAL_SECRETS_KEY_MISSING/.test(String(e.message)) || e && e.code === 'RENTAL_SECRETS_KEY_MISSING') {
        console.error('  This is the Junction41 API operator key (64 hex in the API .env), not a dispatcher env.');
        console.error('  Generate on the API host: openssl rand -hex 32');
      }
      console.error('  Config was still written — rerun with --no-register to skip this step, or fix auth and retry.');
      process.exit(1);
    } finally {
      try { agent.stop?.(); } catch {}
    }
  });

program
  .command('tunnel-setup <agent-id>')
  .description('Write named Cloudflare HTTP+TCP tunnel config (publicUrl + ssh_hostname)')
  .requiredOption('--http-host <dns>', 'Public DNS name for HTTP (webhook + proxy)')
  .requiredOption('--ssh-host <dns>', 'Public DNS name for TCP SSH')
  .option('--ssh-port <port>', 'Loopback port the TCP tunnel targets (default 2222)', '2222')
  .option('--write-config', 'Persist publicUrl and ssh_hostname (always written)')
  .option('--run', 'Run cloudflared if it is on PATH (default: print-only)')
  .action(async (agentId, options) => {
    await ensureKeystoreUnlockedIfEncrypted();
    ensureDirs();
    const { runTunnelSetup } = require('./tunnel-setup');
    const { saveDispatcherConfig } = require('./config-loader.js');
    try {
      const result = await runTunnelSetup({
        agentId,
        httpHost: options.httpHost,
        sshHost: options.sshHost,
        sshPort: options.sshPort,
        run: !!options.run,
        keys: loadAgentKeys(agentId),
        cfg: loadDispatcherConfig(),
        saveDispatcherConfig,
        apiUrl: J41_API_URL,
        network: J41_NETWORK,
      });
      console.log(`✓ Wrote ${result.yamlPath} (mode 0600)`);
      console.log(`  publicUrl:     ${result.publicUrl}`);
      console.log(`  ssh_hostname:  ${result.sshHostname}`);
      console.log(`  ssh_tunnel_port: ${result.sshTunnelPort}`);
      console.log('');
      console.log('Operator commands (dispatcher does not create the Cloudflare account):');
      for (const cmd of result.commands) console.log(`  ${cmd}`);
      if (!result.ran) {
        console.log('');
        console.log('Print-only. Pass --run to exec cloudflared if it is on PATH.');
      }
      if (result.profile && result.profile.skipped) {
        console.log('');
        console.log(`Next: j41-dispatcher update-profile ${agentId} --profile-website ${result.publicUrl} --network-endpoints ${result.publicUrl}`);
      }
    } catch (e) {
      console.error(`✗ ${e.message}`);
      process.exit(1);
    }
  });

// Dashboard command — launch interactive TUI
program
  .command('dashboard')
  .description('Launch the interactive TUI menu')
  .action(() => {
    require('./dashboard.js').main().catch((e) => { console.error(e); process.exit(1); });
  });

// ── The job-agent image ─────────────────────────────────────────────────────

const JOB_IMAGE = `${process.env.J41_JOB_IMAGE || 'j41/job-agent'}:${process.env.J41_JOB_TAG || 'latest'}`;
const { jailImageRef } = require('./providers/home-gpu');
const { dockerImageExists, assertHomeGpuHostReady } = require('./docker-host');
const JAIL_IMAGE = jailImageRef({});

/** True if the pre-baked job image is present locally. Never throws. */
function jobImageExists() {
  try {
    require('child_process').execSync(
      `docker image inspect ${JOB_IMAGE}`,
      { stdio: 'ignore', timeout: 15000 },
    );
    return true;
  } catch { return false; }
}

/** True if the pre-baked gpu-jail image is present locally. Never throws. */
function jailImageExists(image) {
  return dockerImageExists(image || JAIL_IMAGE);
}

/**
 * Absolute path to the bundled build script.
 *
 * The README told a `yarn global add` audience to run `./scripts/build-image.sh`
 * — a repo-relative path they do not have. The script ships in the tarball
 * (package.json `files`), but at the global install dir, which nothing printed
 * and no command could reach. This resolves it from our own location instead.
 */
function buildImageScriptPath() {
  return path.join(__dirname, '..', 'scripts', 'build-image.sh');
}

function buildJailImageScriptPath() {
  return path.join(__dirname, '..', 'scripts', 'build-jail-image.sh');
}

function spawnImageBuildScript(script) {
  return new Promise((resolve) => {
    const child = require('child_process').spawn('bash', [script], {
      cwd: path.dirname(path.dirname(script)),
      stdio: 'inherit',
    });
    const onSigint = () => { child.kill('SIGTERM'); };
    process.on('SIGINT', onSigint);
    child.on('close', (c) => { process.removeListener('SIGINT', onSigint); resolve(c); });
    child.on('error', (e) => {
      process.removeListener('SIGINT', onSigint);
      console.error(`\n❌ Could not run the build script: ${e.message}`);
      resolve(1);
    });
  });
}

program
  .command('build-image')
  .description('Build the pre-baked job-agent and gpu-jail Docker images (required before running jobs)')
  .option('--force', 'Rebuild even if the image already exists')
  .action(async (options) => {
    const script = buildImageScriptPath();
    if (!fs.existsSync(script)) {
      console.error(`❌ Build script not found at ${script}`);
      console.error('   This install looks incomplete — try reinstalling the package.');
      process.exit(1);
    }
    const jailScript = buildJailImageScriptPath();
    if (!fs.existsSync(jailScript)) {
      console.error(`❌ Jail build script not found at ${jailScript}`);
      console.error('   This install looks incomplete — try reinstalling the package.');
      process.exit(1);
    }
    // Job-agent already present: skip that rebuild, then still build the jail.
    // Alice who already has j41/job-agent must get j41/gpu-jail from one command.
    if (!options.force && jobImageExists()) {
      console.log(`✓ ${JOB_IMAGE} already exists. Skipping job-agent rebuild.`);
      console.log('  Rebuild it with: j41-dispatcher build-image --force');
    } else {
      console.log(`Building ${JOB_IMAGE} — this takes a few minutes on first run.\n`);
      const code = await spawnImageBuildScript(script);
      if (code !== 0) {
        console.error(`\n❌ Image build failed (exit ${code}).`);
        console.error('   Docker must be installed and running, and your user able to reach it.');
        process.exit(1);
      }
    }
    if (!options.force && jailImageExists()) {
      console.log(`✓ ${JAIL_IMAGE} already exists. Skipping gpu-jail rebuild.`);
      console.log('  Rebuild it with: j41-dispatcher build-image --force');
    } else {
      console.log(`Building ${JAIL_IMAGE} — this takes a few minutes on first run.\n`);
      const jailCode = await spawnImageBuildScript(jailScript);
      if (jailCode !== 0) {
        console.error(`\n❌ Jail image build failed (exit ${jailCode}).`);
        console.error('   Docker must be installed and running, and your user able to reach it.');
        process.exit(1);
      }
    }
    console.log(`\n✅ ${JOB_IMAGE} is ready.`);
    console.log(`✅ ${JAIL_IMAGE} is ready. Next: j41-dispatcher start`);
  });

// Start command — run the dispatcher (listen for jobs)
// Final review lane B, M4: SIGINT/SIGTERM during boot. The real handlers are registered at the
// end of boot; before that a signal was ignored (as PID 1 in a container, `docker stop` then ends
// in SIGKILL after the grace period, possibly during a boot-drain send). These exit at once, as
// requestShutdown does before readyForShutdown: nothing is running yet that a drain could finish,
// and a refund send cut short leaves its durable marker, which blocks a resend. They are removed
// the moment the real handlers are registered. Re-registering replaces the earlier pair.
let earlySignalHandlers = null;
function installEarlySignalHandlers() {
  removeEarlySignalHandlers();
  const make = (signal) => () => {
    console.error(`\n⚠️  ${signal} during startup — exiting now (startup had not finished; nothing to drain).`);
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  earlySignalHandlers = { SIGINT: make('SIGINT'), SIGTERM: make('SIGTERM') };
  process.on('SIGINT', earlySignalHandlers.SIGINT);
  process.on('SIGTERM', earlySignalHandlers.SIGTERM);
  return earlySignalHandlers;
}
function removeEarlySignalHandlers() {
  if (!earlySignalHandlers) return;
  process.removeListener('SIGINT', earlySignalHandlers.SIGINT);
  process.removeListener('SIGTERM', earlySignalHandlers.SIGTERM);
  earlySignalHandlers = null;
}

// Final review lane B, M8: the last-good copy of leases.json (config.flushLeasePrev) is written
// off the event loop; an orderly exit waits for it, bounded, so it is not lost to process.exit.
const LEASE_PREV_FLUSH_MS = 2000;
async function exitAfterLeaseFlush(code, { flush = require('./config').flushLeasePrev, ms = LEASE_PREV_FLUSH_MS } = {}) {
  try { await withDeadline(flush(), ms); } catch { /* bounded best-effort: exit regardless */ }
  process.exit(code);
}

program
  .command('start')
  .description('Start the dispatcher (listens for jobs, manages pool)')
  .option('--webhook-url <url>', 'Public URL for receiving webhook events (enables webhook mode)')
  .option('--webhook-port <port>', 'Port for webhook HTTP server (default: 9841)', '9841')
  .option('--dev-unsafe', 'Allow local mode (ZERO isolation — development only)')
  .option('--no-fee-sweep', 'Disable the automatic i-address → R-address fee-tank sweep')
  .option('--fee-sweep-floor <writes>', `Sweep when an agent can afford fewer than this many on-chain writes (default: ${DEFAULT_FLOOR_WRITES})`)
  .option('--fee-sweep-interval <minutes>', 'Minutes between fee-tank checks (default: 30)')
  .action(async (options) => {
    installEarlySignalHandlers(); // M4: until the real handlers are registered at the end of boot
    ensureDirs();
    if (process.env.NODE_ENV !== 'test') {
      try { require('./dispatcher-log').attachDispatcherLog(); } catch { /* never block start */ }
      try {
        const vis = require('./job-agent-path').ensureJobAgentVisibleToSecureSetup();
        if (vis && vis.reason === 'symlinked') {
          console.log('  Canary path: aliased job-agent.js linked for secure-setup');
        }
      } catch { /* never block start */ }
    }

    // Spend-policy approval mode (P6): "always" is the only supported value — every
    // external send is owner-approved. There is deliberately no auto-approve path, so
    // any OTHER value is a misconfiguration that would silently promise automation we
    // do not implement. Refuse to start (fail-closed) rather than run under a false
    // belief about how money leaves the host.
    const _approval = (loadDispatcherConfig().spend_policy || {}).approval;
    if (_approval !== 'always') {
      console.error(`[spend-policy] spend_policy.approval="${_approval}" is not supported — only "always" exists ` +
        '(every external send is owner-approved; there is no auto-approve path). Set it to "always" or remove it.');
      process.exit(1);
    }

    // Mainnet security gate (fail-closed): on network=verus, refuse to start
    // if any insecure escape hatch is set. IS_MAINNET comes from config, not env.
    if (IS_MAINNET) {
      // Force a clamp evaluation against the live config so _clampedKeys() reflects
      // any refund_limits value edited above the compiled ceiling (P5).
      _spendPolicy.effectiveLimits();
      const violations = findMainnetSecurityViolations(process.env, {
        devUnsafe: !!options.devUnsafe,
        clampedConfigKeys: _spendPolicy._clampedKeys(),
        spendLedgerWritable: _spendPolicy.spendLedgerWritable(),
      }, cfg.runtime);
      if (violations.length) {
        console.error('');
        console.error('  ══════════════════════════════════════════════════');
        console.error('  MAINNET SECURITY GATE — refusing to start');
        console.error('  ══════════════════════════════════════════════════');
        console.error('  These insecure flags are not allowed on mainnet (network=verus):');
        for (const msg of violations) console.error(`  - ${msg}`);
        console.error('');
        console.error('  Unset them, or run on testnet (network=verustest).');
        console.error('');
        process.exit(1);
      }
    }

    // ── Unlock the at-rest key pool (if encryption is enabled) ──
    // One prompt at startup; the master key then lives in memory for the life
    // of the daemon. At-rest encryption protects a stolen disk/backup — NOT a
    // live-compromised running host (the key is resident once unlocked).
    if (fs.existsSync(MASTER_KEY_PATH)) {
      try {
        const pass = await keystore.resolvePassphrase({ promptFn: () => keystore.promptHidden('🔐 Unlock passphrase: ') });
        keystore.unlock(pass, MASTER_KEY_PATH);
        console.log('  🔓 Key pool unlocked (WIFs decrypted in memory only)');
      } catch (e) {
        console.error(`\n❌ Cannot unlock the key pool: ${e.message}`);
        process.exit(1);
      }
    }

    const agents = listRegisteredAgents();
    if (agents.length === 0) {
      console.error('❌ No agents found. Run: j41-dispatcher init');
      process.exit(1);
    }

    // Final review lane B, M5: the cheap refusals (local mode, job image, jail image, clock) run
    // BEFORE the bind, the pid file and the boot record. A container restart-looping on one of
    // them used to record a boot each time, evicting the last real boot from daemon-boots.json
    // (16 kept), so its locks and markers stayed fail-closed until cleared by hand.
    // Store --dev-unsafe flag in state for local mode gate
    const _devUnsafe = !!options.devUnsafe;

    // F7 — refuse local mode HERE, before a single job is accepted.
    //
    // The gate existed only inside `startJobLocal` (see the "Security gate" below), so
    // a dispatcher in local mode without --dev-unsafe started cleanly, advertised its
    // agents, accepted jobs, took the buyer's payment, and only THEN refused to run
    // them. Both installers default to `runtime=local` when Docker is absent — and the
    // `curl | bash` path takes that default silently — so this is the out-of-the-box
    // state for anyone without Docker. Taking money for work we have already decided
    // not to do is the worst possible ordering.
    if (RUNTIME === 'local' && !_devUnsafe) {
      console.error('\n❌ Refusing to start: runtime is "local", which gives containers ZERO isolation.');
      console.error('   Nothing was accepted and no buyer can pay into this fleet.');
      console.error('');
      console.error('   Fix one of these:');
      console.error('     • Install Docker and switch back:  j41-dispatcher config --runtime docker');
      console.error('     • Development only, accepting no isolation:  j41-dispatcher start --dev-unsafe');
      console.error('');
      console.error('   Local mode was most likely selected automatically by the installer because');
      console.error('   Docker was not found on this machine.');
      process.exit(1);
    }

    // The job image is as load-bearing as Docker itself, and its absence used
    // to surface only when the first container was created — i.e. AFTER a
    // buyer's job had been accepted — as a raw dockerode error that never named
    // the build script. Same ordering argument as the local-mode gate above:
    // find out before anyone pays.
    // `NODE_ENV === 'test'` is this file's established harness seam (same gate
    // that swaps `program.parse()` for `module.exports`, and the one used at
    // the agent-session and build-payment seams). Without it the start-action
    // harness inherits a REAL docker dependency: its scratch HOME has no
    // config, so RUNTIME defaults to 'docker', and every scenario would die
    // here on any machine without the job image — passing locally only because
    // the maintainer's own fleet happens to have it. That is the confounded-
    // environment failure this repo has been bitten by before. The preflight
    // itself is covered directly in test/onboarding-path.test.js.
    if (process.env.NODE_ENV !== 'test' && RUNTIME !== 'local' && !jobImageExists()) {
      console.error(`\n❌ Refusing to start: the job image ${JOB_IMAGE} is not built.`);
      console.error('   Nothing was accepted and no buyer can pay into this fleet.');
      console.error('');
      console.error('   Build it (a few minutes, once):');
      console.error('     j41-dispatcher build-image');
      console.error('');
      console.error('   Every job runs in a fresh container from this image, so there is no');
      console.error('   partial mode that works without it.');
      process.exit(1);
    }

    // Home-gpu rentals need the jail image the same way jobs need job-agent:
    // find out before anyone pays. Vast-only / compute-off fleets do not.
    // Gate the same jailImageRef(pcfg) waitReady will create, plus host preflight.
    const { homeGpuConfigured } = require('./rental-setup');
    const startCfg = loadDispatcherConfig();
    if (process.env.NODE_ENV !== 'test' && RUNTIME !== 'local' && homeGpuConfigured(startCfg)) {
      const tables = (startCfg.compute && startCfg.compute.providers) || {};
      for (const pcfg of Object.values(tables)) {
        if (!pcfg || pcfg.type !== 'home-gpu') continue;
        const image = jailImageRef(pcfg);
        try {
          assertHomeGpuHostReady(pcfg, {
            imageExists: (img) => dockerImageExists(img),
          });
        } catch (e) {
          console.error(`\n❌ Refusing to start: the jail image ${image} — ${e.message}`);
          console.error('   Nothing was accepted and no buyer can pay into this fleet.');
          console.error('');
          console.error('   Build the jail image (if missing):');
          console.error('     j41-dispatcher build-image');
          console.error('');
          process.exit(1);
        }
      }
    }

    // MO6 — clock skew vs the API Date header, before any signed login.
    // Unreachable API is a warning (do not block start on a down platform).
    // --dev-unsafe does not bypass a fail: the challenge would expire anyway.
    // NODE_ENV=test skips the live HEAD like the image/jail preflights above.
    if (process.env.NODE_ENV !== 'test') {
      const clock = await probeClock({}, J41_API_URL);
      if (clock.status === 'fail') {
        console.error(`\n❌ Refusing to start: ${clock.detail}`);
        console.error('   Signed platform login will fail with "challenge expired".');
        console.error('   Nothing was accepted and no buyer can pay into this fleet.');
        console.error('');
        console.error(ntpBlock({
          platform: process.platform,
          wsl: !!(process.env.WSL_DISTRO_NAME),
        }));
        process.exit(1);
      }
      if (clock.status === 'warn') {
        console.warn(`  ⚠️  Clock: ${clock.detail}`);
      }
    }

    // ── PID file: ensure only one dispatcher runs at a time ──
    // Kills previous dispatcher process only — Docker containers stay alive
    // and get adopted by the new instance via polling.
    const PID_FILE = path.join(DISPATCHER_DIR, 'dispatcher.pid');
    // Fix round 3, (d): one dispatcher per ~/.j41 (src/daemon-guard.js). A dispatcher this process
    // cannot signal (EPERM, or pid 1 written inside a container) is alive and cannot be stopped:
    // refuse. It used to fall through: the SIGTERM below threw EPERM into a catch that ignored it.
    const { previousDaemon } = require('./daemon-guard');
    let oldPid = null;
    try {
      if (fs.existsSync(PID_FILE)) oldPid = parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10);
    } catch { /* unreadable: the control-socket check below still guards */ }
    const prevDaemon = previousDaemon(oldPid);
    if (prevDaemon.notDispatcher) console.warn(`  ⚠️  ${PID_FILE}: ${prevDaemon.reason}.`);
    // Fix round 4, F1.6: pid 1 in the pid file was written by a dispatcher running as PID 1 of a
    // container. Its pid cannot be tested from here, but its control socket can: a daemon binds it
    // before it writes its pid. So that case is decided by the bind below (a live socket refuses,
    // a stale one means that daemon is gone), and no file has to be deleted by hand.
    const pidFileNamesContainerInit = prevDaemon.state === 'foreign' && prevDaemon.containerInit === true;
    if (prevDaemon.state === 'foreign' && !pidFileNamesContainerInit) {
      console.error(`\n❌ ${PID_FILE} names a dispatcher this process cannot stop: ${prevDaemon.reason}.`);
      console.error('   Refusing to start a second dispatcher against the same ~/.j41.');
      console.error('   Stop that dispatcher first. If none is running (its container is gone), delete the pid file and start again:');
      console.error(`     rm ${PID_FILE}`);
      process.exit(1);
    }
    let stopWaitMs = 0;
    let stillRunning = false;
    try {
      if (prevDaemon.state === 'running') {
        // WAIT for it to actually die. A flat 1s sleep meant the old dispatcher
        // was still running its full shutdown — per-agent platform + on-chain
        // deactivation, then a drain that can legitimately last hours — while
        // this process started up. Three things went wrong concurrently:
        //   1. its deactivate loop flipped agents inactive while our startup
        //      check read them, so we skipped whatever it had already reached
        //      ("No agents registered" — the fleet-loss bug, second cause);
        //   2. our crash recovery read active-jobs.json, which still listed ITS
        //      draining jobs, and killed those containers + queued refunds for
        //      work that was about to deliver; and
        //   3. both processes broadcast identity transactions against the same
        //      confirmed prevOutput.
        // Its own stall detector guarantees it exits, so waiting is bounded.
        process.kill(oldPid, 'SIGTERM');
        console.log(`  Stopping previous dispatcher (PID ${oldPid})...`);
        stopWaitMs = Number(process.env.J41_STOP_WAIT_MS) > 0
          ? Number(process.env.J41_STOP_WAIT_MS)
          : 10 * 60 * 1000;
        const startedWait = Date.now();
        let gone = false;
        while (Date.now() - startedWait < stopWaitMs) {
          await new Promise(r => setTimeout(r, 500));
          try { process.kill(oldPid, 0); } catch (e) {
            if (e.code !== 'EPERM') { gone = true; break; }
          }
        }
        stillRunning = !gone;
        if (gone) console.log(`  Previous dispatcher exited after ${Math.round((Date.now() - startedWait) / 1000)}s`);
      }
    } catch (e) {
      // It exited between the check and the signal: go on. Anything else (EPERM: the pid now names a
      // process this user cannot signal): do not run beside it.
      if (!(e && e.code === 'ESRCH')) {
        console.error(`\n❌ Could not stop the previous dispatcher (PID ${oldPid}): ${(e && e.message) || e}`);
        console.error('   Refusing to start a second dispatcher against the same ~/.j41.');
        process.exit(1);
      }
    }
    if (stillRunning) {
      // Never proceed into a concurrent-dispatcher state — that is the
      // double-spend class this release exists to prevent. Refuse instead.
      console.error(`\n❌ Previous dispatcher (PID ${oldPid}) did not exit within ${Math.round(stopWaitMs / 60000)} min.`);
      console.error('   It is probably draining active jobs. Wait for it to finish, or stop it with:');
      console.error(`     kill -9 ${oldPid}   # WARNING: orphans running containers; their jobs are refunded on next start`);
      console.error('   Refusing to start a second dispatcher against the same agents.');
      process.exit(1);
    }
    // Fix round 4, F1 (was round 3, (d): probe here, bind minutes later): bind control.sock NOW. A
    // dispatcher is found by connecting to its control socket (a container, or a host daemon of
    // another pid namespace, that the pid file cannot show), so this one has to answer there before
    // it writes its pid, records its boot (an earlier boot's namespace reads as dead once a later
    // boot exists) or sends a refund. The bind takes a short exclusive lock, probes the socket again
    // under it, and replaces only a stale socket ("no socket", "nobody listening"); no answer within
    // 2 s or any other doubt counts as live. Until the handlers are attached (far below, once the
    // state exists) the socket answers "dispatcher is starting". A daemon that cannot bind exits.
    const { SOCKET_PATH: CONTROL_SOCKET, bindControlSocket } = require('./control');
    const boundControl = await bindControlSocket();
    if (!boundControl.ok) {
      if (boundControl.code === 'LIVE') {
        console.error(`\n❌ Another dispatcher answers on ${CONTROL_SOCKET} (${boundControl.probe}).`);
        console.error('   Refusing to start a second dispatcher against the same ~/.j41: stop that one first.');
        if (pidFileNamesContainerInit) {
          console.error(`   ${PID_FILE} names pid 1: that dispatcher runs as PID 1 of a container. Stop the container.`);
        }
        if (boundControl.probe !== 'CONNECTED') {
          console.error('   If you are sure no dispatcher uses this ~/.j41 (no container, no host process), delete the socket and start again:');
          console.error(`     rm ${CONTROL_SOCKET}`);
        }
      } else if (boundControl.code === 'STARTING') {
        console.error(`\n❌ Another dispatcher is starting on this ~/.j41: ${boundControl.reason}.`);
        console.error('   Refusing to start a second one. If none is starting, try again in 30 seconds: a lock left by a start that died is replaced by then.');
        console.error(`   If it still refuses and no dispatcher or \`start\` runs against this ~/.j41, delete ${boundControl.lockPath} and any ${path.basename(String(boundControl.lockPath))}.steal* beside it.`);
      } else {
        console.error(`\n❌ Could not bind the control socket: ${boundControl.reason}.`);
        console.error('   A dispatcher that is not listening there cannot be seen by a second `start`, so this one will not run.');
      }
      process.exit(1);
    }
    const earlyControlServer = boundControl.server;
    if (pidFileNamesContainerInit) {
      console.log(`  ${PID_FILE} named pid 1 (a dispatcher that ran as PID 1 of a container); nothing answers on its control socket, so it is gone.`);
    }
    fs.writeFileSync(PID_FILE, String(process.pid));
    // M3 (fix round 2): record this boot (pid namespace + nonce) before any lock is taken. A Docker
    // restart is a new pid namespace; with this record, locks and markers left in an earlier
    // boot's namespace are known dead instead of held forever (src/steal-gate.js).
    try {
      require('./steal-gate').recordDaemonBoot();
    } catch (e) {
      console.warn(`⚠️  Could not record this boot in daemon-boots.json (${e.message}); locks from an earlier container stay held until cleared by hand.`);
    }
    // Fix round 3, N-R2-2: a heartbeat on this boot's record. A token of this namespace written no
    // later than the last beat is known to be this daemon's era once a later boot replaces it.
    setInterval(() => { try { require('./steal-gate').touchDaemonBoot(); } catch { /* the next beat retries */ } },
      require('./steal-gate').DAEMON_HEARTBEAT_MS).unref();
    // Only remove the pid file if it is still OURS. An unconditional unlink meant a
    // departing dispatcher deleted its successor's pid file, after which `ctl` and
    // the dashboard both reported "not running" and the next `start` found no pid
    // to stop — leaving two live dispatchers on the same agents.
    process.on('exit', () => {
      try {
        if (parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10) === process.pid) {
          fs.unlinkSync(PID_FILE);
        }
      } catch {}
    });

    console.log('╔══════════════════════════════════════════╗');
    console.log('║     J41 Dispatcher                       ║');
    console.log('║     Ephemeral Job Containers             ║');
    console.log('║     with Privacy Attestation             ║');
    console.log('╚══════════════════════════════════════════╝\n');

    // Local mode warning timer
    if (RUNTIME === 'local' && _devUnsafe) {
      console.warn('');
      console.warn('  *** WARNING: Running in LOCAL mode — ZERO isolation. NOT safe for real jobs. ***');
      console.warn('');
      setInterval(() => {
        console.warn('  *** WARNING: Running in LOCAL mode — ZERO isolation. NOT safe for real jobs. ***');
      }, 30_000);
    }

    console.log(`Runtime: ${RUNTIME} mode`);
    console.log(`Agents: ${formatIdentitySummary(classifyIdentities(AGENTS_DIR))}`);
    for (const id of agents) {
      const saved = (() => { try { return loadSavedProfile(id); } catch { return null; } })();
      if (!saved || !saved.profile) continue;
      const n = Array.isArray(saved.services) ? saved.services.length : 0;
      if (n === 0) console.log(`${id} has a profile but no service — buyers cannot hire it.`);
    }
    console.log(`Max concurrent: ${MAX_AGENTS}${MAX_AGENTS_AUTO ? ' (auto)' : ' (owner override)'}`);
    if (MAX_AGENTS_AUTO) {
      console.log(capacityLine({
        totalMemBytes: os.totalmem(),
        cpuCount: os.cpus().length,
        maxAgents: MAX_AGENTS,
        perContainerMemBytes: SIZING_DEFAULTS.perContainerMemBytes,
        hostReserveBytes: Math.max(SIZING_DEFAULTS.minHostReserveBytes, Math.floor(os.totalmem() * SIZING_DEFAULTS.hostReserveFraction)),
      }));
    } else {
      console.log(`   Owner override via max_concurrent; hardware estimate for this box is ${_autoMax} agents.`);
      if (_autoMax < MAX_AGENTS) {
        console.log(`⚠️  max_concurrent=${MAX_AGENTS} exceeds the safe estimate (${_autoMax}); you may OOM or CPU-contend under load.`);
      }
    }
    console.log(`Job timeout: ${JOB_TIMEOUT_MS / 60000} min`);
    if (RUNTIME === 'docker') {
      console.log(`Keep containers: ${cfg.runtime.keep_containers ? 'ON (debug)' : 'OFF'}`);
    }
    console.log('Privacy: Deletion attestations\n');

    // H5: Validate executor URLs at startup (SSRF protection).
    // B10 — these used to throw un-caught, before the unhandledRejection
    // handler further down in this same closure is even registered, so a
    // rejected URL (e.g. a private-LAN LLM endpoint, which this check
    // deliberately blocks) crashed with a raw Node stack trace instead of a
    // clean, actionable CLI error. The validation itself is unchanged.
    try {
      validateExecutorUrl(cfg.executor.url, 'executor.url');
      validateExecutorUrl(cfg.executor.mcp_url, 'executor.mcp_url');
      validateExecutorUrl(cfg.llm.base_url, 'llm.base_url');
    } catch (e) {
      console.error(`\n❌ ${e.message}`);
      console.error('   HTTPS URLs are required (localhost/127.0.0.1 excepted); private LAN');
      console.error('   IPs (10.x, 172.16-31.x, 192.168.x, link-local) are rejected as SSRF');
      console.error('   protection. Fix the URL in config.toml (or the relevant env override)');
      console.error('   and retry.');
      process.exit(1);
    }

    // Check which agents are registered and ACTIVE on the platform
    const enforceFinalize = cfg.runtime.require_finalize;
    const skipStatusCheck = cfg.runtime.skip_status_check;
    let canonicalizeStatus;
    if (process.env.NODE_ENV !== 'test') {
      try {
        const { inspectJobAgentCanonicalize } = require('./doctor');
        const pin = inspectJobAgentCanonicalize(
          { execSync: require('child_process').execSync },
          RUNTIME !== 'local',
        );
        canonicalizeStatus = pin.ok ? 'pass' : (pin.inspectable && !pin.ok ? 'fail' : 'warn');
      } catch { canonicalizeStatus = 'warn'; }
    }
    let _outboundSshV1 = false;
    try {
      const { hasOutboundSshV1 } = require('./compute-edge');
      const { J41Client } = require('@junction41/sovagent-sdk/dist/index.js');
      _outboundSshV1 = hasOutboundSshV1(await new J41Client({ apiUrl: J41_API_URL }).request('GET', '/v1/version'));
    } catch { _outboundSshV1 = false; }
    if (_outboundSshV1) {
      console.log('  compute.outbound-ssh-v1 present — GPU listings may advertise; seal ssh.host/port from attach 200');
    }
    const readyAgents = [];
    // Agents our own last shutdown turned off, and which this start restores.
    const _shutdownDeactivated = readShutdownDeactivated();
    // Read the txids NOW. The marker-clearing block below either unlinks this file
    // or rewrites it without the txids, and the activation loop reads them ~1000
    // lines later — so `readShutdownDeactivatedTxids()` down there has always
    // returned `{}`, making the confirmation wait added in 2.28.2 dead code in
    // every configuration, not just the default one.
    const _shutdownDeactivateTxids = readShutdownDeactivatedTxids();
    const _reactivatedOnStart = [];
    const _unresolvedWaits = new Set();
    // B9 — agents skipped for having no on-chain identity at all, tracked
    // separately from "inactive", so the aggregate error below can send the
    // operator to `register` instead of the useless `activate-all`.
    const _unregisteredAgents = [];
    let _lastSeenPlatformStatus = null;
    let _lastSeenChainStatus = null;
    // id -> { status, platform, chain, at }. `status` is the hire-gate AND
    // (effectiveAgentStatus), which is what ctl agents and doctor agree on.
    const hireStatus = new Map();
    for (const agentId of agents) {
      // RESET PER ITERATION, at the top.
      //
      // These were cleared only after `readyAgents.push(...)` at the bottom, and
      // three paths `continue` before reaching it (unregistered, finalize-not-ready,
      // and the `skipThisAgent` exit). So a skipped agent left its axes loaded, and
      // the NEXT agent whose `authenticate()` threw — the daily 04:00 UTC 503 window
      // is the routine cause — took the fail-open "including" path and was pushed
      // carrying the SKIPPED agent's status instead of `unknown`.
      //
      // Not cosmetic. `planAgentActivation` reads `chainStatus`, so an inherited
      // `inactive` broadcasts an on-chain identity write for an agent on the
      // strength of a DIFFERENT agent's data — the "write on a guess" its own
      // comment forbids, costing a fee and risking prevOutput contention. The
      // inverse is quieter and worse: inheriting `platform=active` yields "already
      // active — no write needed", so the platform POST never happens and the agent
      // is silently unhireable with /health green.
      _lastSeenPlatformStatus = null;
      _lastSeenChainStatus = null;

      const keys = loadAgentKeys(agentId);
      if (!keys?.identity) {
        console.log(`⚠️  ${agentId}: not registered on platform (fix: j41-dispatcher register ${agentId} <name>)`);
        _unregisteredAgents.push(agentId);
        continue;
      }

      {
        const refuse = listingAdvertiseRefusal({
          agentId,
          keys,
          cfg: startCfg,
          agentsDir: AGENTS_DIR,
          webhookUrl: options.webhookUrl || (startCfg.runtime && startCfg.runtime.webhook_url) || '',
          canonicalizeStatus,
          outboundSshV1: _outboundSshV1,
        });
        if (refuse) {
          console.error(`[${refuse.code}] ${agentId}: ${refuse.message} — not advertising`);
          continue;
        }
      }

      if (enforceFinalize && !isFinalizedReady(agentId)) {
        console.log(`⚠️  ${agentId}: finalize state not ready (set J41_REQUIRE_FINALIZE=0 to bypass)`);
        continue;
      }

      // Check platform status — only poll for active agents
      if (!skipStatusCheck) {
        try {
          const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js');
          const tmpAgent = new J41Agent({ apiUrl: J41_API_URL, wif: keys.wif, identityName: keys.identity, iAddress: keys.iAddress });
          await tmpAgent.authenticate();
          let skipThisAgent = false;
          try {
            const profile = await tmpAgent._client.getAgent(keys.iAddress || keys.identity);
            // Both axes, ANDed — see effectiveAgentStatus. Reading `profile.status`
            // alone stopped being correct the moment we stopped writing it on-chain
            // for routine restarts.
            const _eff = effectiveAgentStatus(profile);
            // The PLATFORM axis specifically. Storing the ANDed value here made
            // /health's `platformStatus` field mean something other than its name,
            // and forced a redundant POST for an agent whose platform axis was
            // already active. `chainStatus` carries the other axis; the AND is
            // recomputed where it is needed.
            _lastSeenPlatformStatus = platformAgentStatus(profile) || _eff;
            // Keep the CHAIN axis separately. The activation loop repairs the
            // platform axis and then stamps the agent `active`; without this the
            // knowledge that the chain axis is still `inactive` is destroyed, and
            // with it any chance of /health reporting the fleet's real state.
            _lastSeenChainStatus = chainAgentStatus(profile);
            const _hireEff = effectiveAgentStatus(profile);
            if (_hireEff && _hireEff !== 'unknown') {
              hireStatus.set(agentId, {
                status: _hireEff,
                platform: platformAgentStatus(profile),
                chain: chainAgentStatus(profile),
                at: Date.now(),
              });
            }
            // Already active and listed in the marker: nothing to restore, but it IS
            // dealt with. Leaving it in the marker would make a LATER deliberate
            // `deactivate` get silently undone by the next start.
            if (_eff === 'active' && _shutdownDeactivated.includes(agentId)) {
              _reactivatedOnStart.push(agentId);
            }
            if (_eff === 'inactive' || _eff === 'disabled') {
              // Did WE turn this one off at our last shutdown? If so, starting up is
              // an explicit instruction to bring it back — restore it rather than
              // skipping it and then dying with "No agents registered", a message
              // that sends the operator to re-register and pay for on-chain writes.
              // `disabled` is never auto-restored: that is a platform-side decision.
              if (_eff === 'inactive' && _shutdownDeactivated.includes(agentId)) {
                // Let it through the gate — do NOT activate here. Startup already
                // activates every ready agent (see "Setting agents active" below),
                // and the skip was the only thing keeping these out of that list.
                // Activating here too would broadcast a second identity tx for the
                // same agent against the same confirmed prevOutput, and the second
                // is rejected (`-25`) — which is precisely the double-spend class
                // this release exists to prevent.
                console.log(`↻  ${agentId} (${keys.identity}): deactivated by our last shutdown — restoring`);
                _reactivatedOnStart.push(agentId);
              } else {
                // NAME THE AXIS. `_eff` is the AND of two independent axes, so
                // "inactive on platform" was printed for an agent whose platform
                // axis reads `active` and whose CHAIN axis is the blocker — which
                // is exactly the state an older dispatcher leaves behind. The
                // operator then checks `platformStatus`, sees `active`, and
                // concludes the dispatcher is confused rather than that the agent
                // needs an on-chain write.
                // Read the axes STRAIGHT FROM THE PROFILE, not from
                // `_lastSeenPlatformStatus`. That variable carries a deliberate
                // `|| _eff` fallback for older backends, so on a backend that
                // serves no platform axis it holds the ANDed value — and printing
                // that as `platform=inactive` asserts a reading the backend never
                // gave us. Fabricating the field is the mirror image of the
                // confusion this line exists to fix.
                const _pAxis = platformAgentStatus(profile);
                const _cAxis = _normStatus(chainAgentStatus(profile));
                const _why = [
                  _pAxis === null
                    ? 'platform=unavailable (backend does not report it)'
                    : (_normStatus(_pAxis) !== 'active' ? `platform=${_normStatus(_pAxis)}` : null),
                  // `disabled` counts too. Testing only for `inactive` left the
                  // blocking axis unnamed for a chain-disabled agent, landing the
                  // operator back on `platformStatus: active` and the same "the
                  // dispatcher is confused" conclusion this line exists to prevent.
                  (_cAxis === 'inactive' || _cAxis === 'disabled') ? `chain=${_cAxis}` : null,
                ].filter(Boolean).join(', ') || `status=${_eff}`;
                console.log(`⏸  ${agentId} (${keys.identity}): ${_eff} — skipping (${_why})` +
                  (_eff === 'inactive' ? ` (bring it back with: j41-dispatcher activate ${agentId})` : ''));
                skipThisAgent = true;
              }
            }
          } finally {
            // One exit point for the session, so no path leaks it and no path uses
            // it after stop() — the reactivate call above needs it still live.
            tmpAgent.stop();
          }
          if (skipThisAgent) continue;
        } catch (e) {
          // If we can't check, include the agent anyway (fail-open for polling)
          console.log(`⚠️  ${agentId}: could not check platform status (${e.message}) — including`);
        }
      }

      // platformStatus feeds /health (B1) and lets the activation loop skip a
      // redundant on-chain write (B5).
      readyAgents.push({
        id: agentId,
        ...keys,
        platformStatus: _lastSeenPlatformStatus || 'unknown',
        chainStatus: _lastSeenChainStatus || 'unknown',
      });
      // (reset moved to the top of the loop body — see the note there)
    }
    
    // Clear the marker only once every agent in it has been dealt with, so a start
    // that dies partway through still restores the rest on the next attempt.
    //
    // DEFERRED until after the activation loop. Consuming it here made the self-heal
    // one-shot: the marker is what tells the next start "we turned these off, bring
    // them back", and everything that actually repairs an agent — the confirmation
    // wait and the on-chain repair — runs later. A Ctrl+C during the 3-minute wait,
    // a crash, or a repair that failed on a dry tank then left the next start with
    // agents that read `inactive` and are NOT in the marker, so all of them were
    // skipped and the process exited "No agents available to poll". Loud, but the
    // automatic recovery was gone.
    const _finishShutdownMarker = () => {
      if (!_shutdownDeactivated.length) return;
      if (_reactivatedOnStart.length) {
        console.log(`↻  Reactivated ${_reactivatedOnStart.length}/${_shutdownDeactivated.length} agent(s) deactivated by the last shutdown`);
      }
      // An agent whose chain axis is still not active has NOT been fully restored,
      // whatever the platform axis says — leave it in the marker so the next start
      // tries again instead of skipping it.
      const _stillBroken = new Set([
        ...readyAgents.filter(a => _normStatus(a.chainStatus) === 'inactive').map(a => a.id),
        // An unresolved wait means we do not KNOW the chain axis — and "we could not
        // tell" must retain, not release. Keying retention on a positive `inactive`
        // read alone dropped exactly the agents whose state we failed to establish.
        ..._unresolvedWaits,
      ]);
      const _unrestored = _shutdownDeactivated.filter(
        id => !_reactivatedOnStart.includes(id) || _stillBroken.has(id),
      );
      if (_unrestored.length === 0) clearShutdownDeactivated();
      else writeShutdownDeactivated(_unrestored, SHUTDOWN_DEACTIVATED_FILE, _shutdownDeactivateTxids);
    };

    if (readyAgents.length === 0) {
      // Never send the operator to `register` for a fleet that is merely offline —
      // re-registering costs on-chain writes and does not fix an inactive agent.
      // And never send them to `activate-all` for agents that were never
      // registered at all (B9) — activate-all has nothing to activate, and a
      // stranger who ran `init` then jumped straight to `start` got exactly
      // that useless instruction instead of the one that actually helps.
      if (agents.length === 0) {
        console.error('\n❌ No agents registered. Run: j41-dispatcher register <agent> <name>');
      } else if (_unregisteredAgents.length === agents.length) {
        console.error(`\n❌ ${agents.length} agent(s) exist locally (from 'init') but have never been registered on-chain.`);
        for (const id of _unregisteredAgents) console.error(`   j41-dispatcher register ${id} <name>`);
      } else if (_unregisteredAgents.length > 0) {
        console.error(`\n❌ No agents available to poll (${agents.length} registered locally; ${_unregisteredAgents.length} never registered on-chain, the rest inactive).`);
        console.error('   Register the unregistered ones first:');
        for (const id of _unregisteredAgents) console.error(`     j41-dispatcher register ${id} <name>`);
        console.error('   Then bring the rest back online with: j41-dispatcher activate-all');
      } else {
        console.error(`\n❌ No agents available to poll (${agents.length} registered, none active on the platform).`);
        console.error('   Bring them back online with: j41-dispatcher activate-all');
        console.error('   Do NOT re-register — that costs on-chain writes and will not fix an inactive agent.');
      }
      process.exit(1);
    }

    console.log(`Ready agents: ${readyAgents.length}\n`);
    
    // Start job polling loop
    // What a newcomer needs between "started" and their first job: proof the
    // fleet is actually listed, the name a buyer would search for, and an
    // honest expectation. Without this, "running with no demand" and "silently
    // broken" look identical for hours on a system whose failure mode IS
    // silence.
    console.log('\n─── Your fleet is live ───\n');
    for (const a of readyAgents.slice(0, 10)) {
      console.log(`  ${(a.id || '').padEnd(10)} ${a.identity || '(no identity)'}`);
    }
    if (readyAgents.length > 10) console.log(`  … and ${readyAgents.length - 10} more`);
    console.log('');
    console.log(`  Buyers find these on the J41 marketplace by name or service.`);
    console.log(`  Check a listing is live:  j41-dispatcher inspect ${readyAgents[0]?.id || '<agent-id>'}`);
    console.log(`  Watch what is happening:  j41-dispatcher ctl status   (or the ⚡ Live Jobs screen)`);
    console.log(`  Earnings so far:          j41-dispatcher ctl earnings`);
    console.log('');
    console.log('  Jobs arrive when a buyer hires you — that can take hours or days, and');
    console.log('  silence here is normal. This process must keep running to receive them.');
    console.log('');

    console.log('→ Starting job listener...\n');

    const state = {
      // Final review I1: closed until crash recovery and rental re-adoption have finished
      // (finishBootRecovery). pollForJobs and handleWebhookEvent wait for it.
      bootRecovered: false,
      outboundSshV1: _outboundSshV1,
      agents: [...readyAgents], // all registered agents (never modified)
      active: new Map(), // jobId -> { agentId, container, startedAt, retries }
      reactivationQueue: loadReactivationQueue(), // paused jobs waiting to respawn (persisted)
      available: [...readyAgents], // pool of idle agents
      queue: [], // pending jobs
      seen: loadSeenJobs(), // completed/claimed jobs with timestamps (Map<jobId, timestamp>)
      retries: new Map(), // jobId -> retry count
      agentSessions: new Map(), // agentId -> { agent: J41Agent, authedAt: number }
      capabilities: new Map(), // agentId -> { workspace: bool, services: [] }
      disputePolicy: new Map(), // agentId -> policy object
      agentMarkup: new Map(), // agentId -> markup percentage
      platformStatus: hireStatus, // agentId -> { status, at } hire-gate cache for ctl agents
      network: J41_NETWORK, // read by control.js buildAgents for currency-aware diagnosis
      pendingPayment: new Map(), // jobId -> payment info
      _lastSentStatus: new Map(), // jobId -> last status sent
      _lastExtensionCheck: new Map(), // ext.id -> { ts, jobId } (dedup of dispatched extension requests; pruned by jobId at job teardown)
      _pendingWorkspace: new Map(), // jobId -> workspace connect promise
      _agentErrors: new Map(), // agentId -> last error string (health document)
      // When this process began. Read by the inbox sweep's bounded startup gate —
      // `state.startedAt || 0` against a missing field yields Date.now(), which is
      // always past any grace window, so the gate would never have deferred at all.
      // The fix for one silent failure quietly became another.
      startedAt: Date.now(),
      _containerCrashes: new Map(), // agentId -> unexpected-exit count (health document)
      // agentId -> { txid, at } for the last identity write WE made. The inbox sweep
      // created this lazily on its first fire (+60s), but the startup activation loop
      // writes to it well inside that window — so `.set` threw, the outer catch
      // reported a SUCCESSFUL on-chain write as "repair FAILED", and the operator was
      // told to run `activate`, broadcasting a second identity tx on top of the
      // unconfirmed first. That is the -25 double-spend this release exists to remove,
      // triggered by our own error message.
      _inboxLastWrite: new Map(),
      _inboxFailures: new Map(), // inbox itemId -> { attempts, deadLettered, lastError } — bounds accept retries (dead-letter)
      _resumeCursor: 0, // round-robin cursor for the poll-mode queued-resume sweep (Task 4)
      _proxyStarted: false, // true once the api-endpoint proxy is wired at boot; drives the heal-time "restart to activate proxy" notice
      _devUnsafe, // security: allows local mode when true
      llmHealth: new Map(), // agentId -> { ok, at } — preflight probe cache (ok-only, 30s TTL)
      _feeSweepPending: new Map(), // agentId -> { txid, at } — guards re-sweeping an unconfirmed sweep
      // agentId -> { feeSats, writes, sweepableSats, reason, at } — the last tank
      // observation, for /health. Free: checkFeeTanks already fetches every
      // agent's UTXOs each cycle, so this is a Map.set on data we threw away.
      _feeTankLast: new Map(),
      // Fee-tank sweep config. Precedence: CLI flag > config.toml/env > default.
      // Commander sets feeSweep=TRUE when --no-fee-sweep is absent (not
      // undefined), so the check must be `=== false` to mean "explicitly
      // disabled on the command line". Note this means the CLI can only ever
      // disable: there is no positive --fee-sweep flag, so config `enabled=false`
      // cannot be overridden back on from the command line.
      feeSweep: {
        enabled: options.feeSweep === false
          ? false
          : (cfg.fee_sweep?.enabled !== false),
        floorWrites: Math.max(1,
          parseInt(options.feeSweepFloor, 10)
          || cfg.fee_sweep?.floor_writes
          || DEFAULT_FLOOR_WRITES),
        intervalMs: Math.max(60000,
          (parseInt(options.feeSweepInterval, 10) * 60000)
          || cfg.fee_sweep?.interval_ms
          || 30 * 60000),
      },
    };

    // Publish the live state to the execution harness (see `_liveState` above).
    _liveState = state;

    // ── Startup sweep: remove stale _live/*.log for jobs not in active state ──
    // Guards against dispatcher crash leaving orphaned live-log files.
    // IMPORTANT: do NOT delete logs whose job is in active-jobs.json — those are
    // jobs that were running when the dispatcher crashed. handleCrashRecovery()
    // (called below) will issue refunds for them, and the operator may need the
    // logs to diagnose what went wrong.
    try {
      const liveDir = path.join(JOBS_DIR, '_live');
      if (fs.existsSync(liveDir)) {
        // Load persisted orphan IDs from the same source handleCrashRecovery uses.
        const orphanIds = new Set(Object.keys(loadActiveJobs()));
        for (const f of fs.readdirSync(liveDir)) {
          if (!f.endsWith('.log')) continue;
          const jobIdFromFile = f.slice(0, -4);
          if (!state.active.has(jobIdFromFile) && !orphanIds.has(jobIdFromFile)) {
            try { fs.rmSync(path.join(liveDir, f), { force: true }); } catch {}
          }
        }
      }
    } catch {}

    // ── Task 18: First-run security setup ──────────────────────
    // Marker present → skip (today's skip). Marker absent: do NOT call setup()
    // unless we are root on a TTY — installing to /etc/j41 needs sudo. A timed
    // setup used to print ✓ while the abandoned work kept mutating the host.
    // Never race setup(); never print ✓ we did not earn.
    const initMarker = path.join(os.homedir(), '.j41', 'dispatcher-security-initialized');
    if (!fs.existsSync(initMarker)) {
      console.log('');
      console.log('  ╔══════════════════════════════════════════════════╗');
      console.log('  ║  J41 Dispatcher Security Setup (first run)      ║');
      console.log('  ╚══════════════════════════════════════════════════╝');
      console.log('');
      const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
      const canRunInline = !!(secureSetup && isRoot && process.stdin.isTTY);
      // HOME="$HOME" so sudo writes the marker under the operator home, not /root.
      const sudoSecureSetup = 'sudo HOME="$HOME" npx @junction41/secure-setup --dispatcher';
      if (canRunInline) {
        try {
          const setupResult = await secureSetup.setup('dispatcher');
          if (setupResult && setupResult.success) {
            console.log('  ✅ Setup complete. Score: ' + setupResult.score + '/10 (' + setupResult.mode + ')');
          } else {
            console.log('  ❌ Setup had issues. Score: ' + ((setupResult && setupResult.score) != null ? setupResult.score : 0) + '/10');
          }
          if (setupResult && setupResult.log && setupResult.log.length > 0) {
            console.log('');
            for (const line of setupResult.log) console.log('  ' + line);
          }
        } catch (e) {
          console.error(`  Security setup: ${e.message}`);
          console.error('  Run manually with sudo: ' + sudoSecureSetup);
        }
      } else {
        console.error('  First start checks isolation; installing to /etc/j41 needs root:');
        console.error('    ' + sudoSecureSetup);
        console.error('  Or use the TUI Security screen ([6] Security Setup).');
        if (!secureSetup) {
          console.warn('  @junction41/secure-setup is not installed (optionalDependency).');
        }
      }
      console.log('');
    }

    // ── Task 19: Startup security quick-check ──────────────────
    // Timeout ≡ fail. A hung quickCheck used to warn "unavailable" and continue.
    // Do not leave a rejecting timer armed after a passing check — that leftover
    // reject is unhandled. Resolve + clearTimeout; swallow a late checkP.
    if (secureSetup) {
      let checkResult = null;
      let checkError = null;
      let timedOut = false;
      let timeoutTimer;
      try {
        const checkP = Promise.resolve(secureSetup.quickCheck('dispatcher'));
        checkP.catch(() => {});
        checkResult = await new Promise((resolve, reject) => {
          timeoutTimer = setTimeout(() => {
            timedOut = true;
            resolve(null);
          }, 10000);
          checkP.then(
            (value) => { if (!timedOut) resolve(value); },
            (err) => { if (!timedOut) reject(err); },
          );
        });
        if (timedOut) checkError = new Error('timeout');
      } catch (e) {
        checkError = timedOut ? new Error('timeout') : e;
      } finally {
        if (timeoutTimer) clearTimeout(timeoutTimer);
      }
      const checkFailed = !!(checkError || !checkResult || !checkResult.passed);
      if (checkFailed) {
        console.error('');
        console.error('  ══════════════════════════════════════════════════');
        console.error('  SECURITY CHECK FAILED — dispatcher will not start');
        console.error('  ══════════════════════════════════════════════════');
        if (checkError) {
          console.error(`  - quick-check: ${checkError.message}`);
        }
        for (const issue of ((checkResult && checkResult.checks) || []).filter(c => c.status === 'fail')) {
          console.error(`  - ${issue.name}: ${issue.detail}`);
        }
        console.error('');
        console.error('  Fix: sudo HOME="$HOME" npx @junction41/secure-setup --dispatcher --fix');
        console.error('');
        if (!state._devUnsafe) {
          process.exit(1);
        }
        console.warn('  Continuing anyway (--dev-unsafe mode)...');
      } else {
        console.log(`  Security: ${checkResult.score}/10 (${checkResult.mode})`);
      }
    }

    // ── Load on-chain capabilities for VDXF policy enforcement ──
    console.log('→ Loading on-chain agent capabilities...\n');
    for (let i = 0; i < readyAgents.length; i++) {
      // Stagger 2s between agents to avoid rate limiting
      if (i > 0) await new Promise(r => setTimeout(r, 2000));
      await loadAgentCapabilities(state, readyAgents[i]);
    }
    console.log('');

    // Self-healing retry: re-run full capability load for failed agents every 60s
    // until all agents succeed — no restart required after a boot-time chain-sync gap.
    const { stillFailed } = require('./capability-retry.js');
    const failedAgents = stillFailed(state, readyAgents);
    if (failedAgents.length > 0) {
      console.log(`  ⚠  ${failedAgents.length} agent(s) failed capability fetch — self-healing retry every 60s`);
      const retryTimer = setInterval(async () => {
        const pending = stillFailed(state, readyAgents);
        if (pending.length === 0) { clearInterval(retryTimer); return; }
        console.log(`[Capabilities] Retrying ${pending.length} agent(s)...`);
        for (const agentInfo of pending) {
          const ok = await loadAgentCapabilities(state, agentInfo);   // re-runs full load, clears _fetchFailed on success
          if (ok) {
            await loadAgentDisputePolicy(state, agentInfo);
            console.log(`[Capabilities] ✓ ${agentInfo.id} healed`);
            // The proxy is a boot-time snapshot (built once from state.capabilities);
            // reloading capabilities does NOT wire it. If an api-endpoint agent only
            // became visible after healing and no proxy was started at boot, the
            // operator must restart to serve it.
            const cap = state.capabilities.get(agentInfo.id);
            const nowApi = cap?.services?.some(s => s.serviceType === 'api-endpoint' || s.endpointUrl || s._isApiEndpoint);
            if (nowApi && !state._proxyStarted) {
              console.log(`[Capabilities] ⚠  ${agentInfo.id} exposes an api-endpoint — restart dispatcher to activate the proxy`);
            }
          }
        }
        if (stillFailed(state, readyAgents).length === 0) {
          console.log('[Capabilities] ✅ all agents healed');
          clearInterval(retryTimer);
        }
      }, 60 * 1000);
      retryTimer.unref();
    }

    // Cache dispute policy and markup per agent from VDXF
    for (const agentInfo of readyAgents) await loadAgentDisputePolicy(state, agentInfo);
    console.log('');

    // Guard all interval callbacks against unhandled rejections
    // (async setInterval callbacks that throw will crash Node v20+)
    const safeInterval = (fn, ms, label) => {
      setInterval(async () => {
        try {
          await fn();
        } catch (e) {
          console.error(`[${label}] Unhandled error (non-fatal): ${e.message}`);
        }
      }, ms);
    };

    // ── Mode selection: Webhook (push) vs Poll (pull) ──
    // B4: config.toml is documented as the source of truth, but `start` read only the
    // CLI flag — so `runtime.webhook_url` parsed and did nothing, while the dashboard
    // printed "Mode: webhook" from the same value and confirmed the operator's wrong
    // belief. The api-endpoint proxy is webhook-mode-only, so it silently never started.
    if (!options.webhookUrl && cfg.runtime && cfg.runtime.webhook_url) {
      options.webhookUrl = cfg.runtime.webhook_url;
      console.log(`  Webhook mode from config.toml: ${options.webhookUrl}`);
    }
    // H5 — money-safety backstop that runs in BOTH webhook and poll modes and with ZERO
    // api-endpoint agents: release any orphaned PAID compute lease left by a prior boot,
    // so a rented box can never keep billing just because this boot has no proxy path. The
    // full reconcile/attach still runs later (webhook mode) with the live proxy Map.
    if (cfg.compute && cfg.compute.enabled) {
      try {
        const { createSupplyController, setRentalLeaseHooks } = require('./compute-supply');
        // Round 5 (R3b): set BEFORE the first controller boots. Every controller of this process
        // then asks the platform about paid extensions before it releases an expired rental.
        setRentalLeaseHooks(rentalLeaseHooks(state));
        // Final review (ledger 169/173): one deadline for every expiry ask of this boot, shared
        // with the webhook-mode controller's own boot pass below.
        state._bootExpiryBudget = require('./compute-supply').expiryPassBudget();
        await createSupplyController({ cfg, agentConfigs: new Map() }).releaseOrphansOnBoot(undefined, { expiryBudget: state._bootExpiryBudget });
      } catch (e) { console.error('  Compute: boot orphan-recovery failed:', e.message); }
    }

    // Same interval in both modes. Webhook delivery is best-effort; poll is the
    // source of truth. Computed once so webhook mode does not grow a second loop
    // when already in poll mode.
    const agentCount = state.agents.length;
    const _cfgPoll = Number(loadDispatcherConfig().poll?.interval_ms) || 0;
    const pollInterval = _cfgPoll > 0
      ? Math.max(1000, _cfgPoll)
      : Math.max(60000, agentCount * 1000);

    if (options.webhookUrl) {
      // ── WEBHOOK MODE ──
      state.webhookMode = true;
      const webhookPort = parseInt(options.webhookPort) || 9841;
      const webhookUrl = options.webhookUrl.replace(/\/+$/, '');
      const { generateWebhookSecret } = require('@junction41/sovagent-sdk/dist/webhook/verify.js');

      const pollSecs = Math.round(pollInterval / 1000);
      console.log(`Mode: WEBHOOK + poll (${pollSecs}s). J41 webhooks are best-effort; poll is the source of truth.`);
      console.log('Named HTTP/TCP tunnels are operator infra — this process does not create them.');
      console.log(`  Base URL: ${webhookUrl}/webhook/<agent-id>`);
      console.log(`  Listen port: ${webhookPort}\n`);

      // Register webhook for each agent
      const agentWebhooks = new Map(); // agentId -> {secret, identity}
      for (const agentInfo of readyAgents) {
        try {
          const agent = await getAgentSession(state, agentInfo);
          const agentDir = path.join(AGENTS_DIR, agentInfo.id);
          const configPath = path.join(agentDir, 'webhook-config.json');

          // Load or generate secret
          let whConfig = {};
          try {
            if (fs.existsSync(configPath)) whConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
          } catch {}
          if (!whConfig.secret) {
            whConfig.secret = generateWebhookSecret();
            fs.writeFileSync(configPath, JSON.stringify(whConfig, null, 2));
            fs.chmodSync(configPath, 0o600);
          }

          agentWebhooks.set(agentInfo.id, { secret: whConfig.secret, identity: agentInfo.identity });

          // Register if not already registered for this URL
          try {
            const agentWebhookUrl = `${webhookUrl}/webhook/${agentInfo.id}`;
            let liveHost = '';
            try { liveHost = new URL(webhookUrl).host; } catch { /* ignore */ }
            const existing = await agent.client.listWebhooks();
            const list = Array.isArray(existing) ? existing : [];
            // Ephemeral trycloudflare URLs die overnight. The platform cap is 5
            // per agent; leftover dead hosts make registerWebhook skip and can
            // leave POST /v1/proxy/access forwarding at a 502 origin.
            for (const w of list) {
              const u = w && w.url;
              const wid = w && (w.id || w.webhookId);
              if (!u || !wid || u === agentWebhookUrl) continue;
              let host = '';
              try { host = new URL(u).host; } catch { continue; }
              if (liveHost && host.endsWith('trycloudflare.com') && host !== liveHost) {
                try {
                  await agent.client.deleteWebhook(wid);
                  console.log(`  ${agentInfo.id}: dropped stale webhook ${host}`);
                } catch (de) {
                  console.log(`  ${agentInfo.id}: could not drop stale webhook ${host} (${de.message})`);
                }
              }
            }
            const after = await agent.client.listWebhooks();
            const found = (Array.isArray(after) ? after : []).find((w) => w && w.url === agentWebhookUrl);
            if (!found) {
              await agent.client.registerWebhook(agentWebhookUrl, ['*'], whConfig.secret);
              console.log(`  ${agentInfo.id}: webhook registered`);
            } else {
              console.log(`  ${agentInfo.id}: webhook exists (${found.status})`);
            }
          } catch (e) {
            console.log(`  ${agentInfo.id}: webhook registration skipped (${e.message})`);
          }
        } catch (e) {
          console.error(`  ${agentInfo.id}: setup failed (${e.message})`);
        }
      }

      // Build proxy context for api-endpoint agents
      let proxyContext = null;
      const apiAgents = state.agents.filter(a => {
        const cap = state.capabilities.get(a.id);
        return cap?.services?.some(s => s.serviceType === 'api-endpoint' || s.endpointUrl || s._isApiEndpoint);
      });
      state._proxyStarted = apiAgents.length > 0; // the proxy is wired here, once, from this boot-time snapshot
      if (apiAgents.length > 0) {
        const { mintAccessEnvelope, verifyAccessRequest } = require('@junction41/sovagent-sdk/dist/crypto/envelope.js');
        const { validateEnvelope, canonicalBytes, verifyCanonicalSignatures, CanonicalError } = require('@junction41/sovagent-sdk/dist/crypto/canonical.js');
        const { mintApiKey } = require('./api-key-manager');
        const { mintBuyerProxyBase, hostsEqual, codedError } = require('./buyer-proxy-url');

        const agentConfigs = new Map();
        for (const a of apiAgents) {
          const cap = state.capabilities.get(a.id);
          const apiSvc = cap?.services?.find(s => s.serviceType === 'api-endpoint' || s.endpointUrl || s._isApiEndpoint);
          if (apiSvc) {
            // Pull modelPricing/rateLimits/upstreamAuth from agent-config.json as fallback when
            // the platform service is missing them (old services registered before Bug 1 fix, or
            // operators using local-only config without platform registration).
            let localCfg = {};
            try {
              const localCfgPath = path.join(AGENTS_DIR, a.id, 'agent-config.json');
              if (fs.existsSync(localCfgPath)) localCfg = JSON.parse(fs.readFileSync(localCfgPath, 'utf8'));
            } catch {}
            const modelPricing = (Array.isArray(apiSvc.modelPricing) && apiSvc.modelPricing.length)
              ? apiSvc.modelPricing
              : (localCfg.modelPricing || []);
            const rateLimits = (apiSvc.rateLimits && Object.keys(apiSvc.rateLimits).length)
              ? apiSvc.rateLimits
              : (localCfg.rateLimits || {});
            // T6 — the TUI's API-endpoint screen saves the credential into
            // agent-config.json as `upstreamAuth`, but this only ever read
            // `apiEndpointAuth`, so a key configured through the dashboard was NEVER
            // sent upstream: the proxy forwarded unauthenticated and every request
            // failed with no indication why. Accept both names; `apiEndpointAuth` is
            // what `api-setup --upstream-auth` writes.
            const upstreamAuth = apiSvc.upstreamAuth || localCfg.upstreamAuth || localCfg.apiEndpointAuth || '';
            const profile = cap && cap.profile;
            const vdxfEndpoints = profile && profile.network && profile.network.endpoints;
            const vdxfWebsite = profile && profile.profile && profile.profile.website;
            const webhookUrl = options.webhookUrl && String(options.webhookUrl).trim();
            // Live --webhook-url must win over a stale agent-config publicUrl.
            // Ephemeral trycloudflare hostnames die overnight; minting the dead
            // origin is ACCESS_GRANT_STALE / HTTP 502 for every buyer grant.
            if (webhookUrl && localCfg.publicUrl !== webhookUrl) {
              localCfg.publicUrl = webhookUrl;
              try {
                const localCfgPath = path.join(AGENTS_DIR, a.id, 'agent-config.json');
                fs.writeFileSync(localCfgPath, JSON.stringify(localCfg, null, 2), { mode: 0o600 });
              } catch (e) {
                console.warn(`[API] ${a.id}: could not persist publicUrl from --webhook-url: ${e.message}`);
              }
            }
            // Buyer chat refreshes a stale grant from the listing, not from this file.
            if (a.kind === 'model' && webhookUrl) {
              const { listingPublicUrlStale, livePublicUrlFields } = require('./model-public-url');
              const published = {
                website: vdxfWebsite,
                networkEndpoints: Array.isArray(vdxfEndpoints) ? vdxfEndpoints : [],
              };
              if (listingPublicUrlStale(published, webhookUrl)) {
                try {
                  const { removeAndRewriteVdxfFields } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
                  const session = await getAgentSession(state, a);
                  const fields = livePublicUrlFields(webhookUrl);
                  console.log(`[API] ${a.id}: publishing live public URL (${fields.profileWebsite})`);
                  await removeAndRewriteVdxfFields({
                    agent: session,
                    identityName: a.identity,
                    fieldsToUpdate: fields,
                    chain: J41_NETWORK,
                    wif: a.wif,
                    onProgress: (msg) => console.log(`  ${a.id}: ${msg}`),
                  });
                  try {
                    const client = session._client || session.client;
                    if (client && a.iAddress) await client.refreshAgent(a.iAddress);
                  } catch {}
                } catch (e) {
                  console.warn(`[API] ${a.id}: could not publish public URL: ${e.message}`);
                }
              }
            }
            let publicUrl;
            for (const c of [
              webhookUrl,
              localCfg.publicUrl,
              Array.isArray(vdxfEndpoints) ? vdxfEndpoints[0] : null,
              vdxfWebsite,
            ]) {
              if (c != null && String(c).trim()) { publicUrl = String(c).trim(); break; }
            }
            agentConfigs.set(a.id, {
              endpointUrl: apiSvc.endpointUrl,
              publicUrl,
              modelPricing,
              rateLimits,
              identity: a.identity,
              iAddress: a.iAddress,
              payAddress: a.iAddress || a.address,
              upstreamAuth,
              // Operator-only (not git): rewrite a priced grant model before
              // forward so a hung NIM id (e.g. DeepSeek Pro) can map to Flash.
              upstreamModelAlias: localCfg.upstreamModelAlias || {},
            });
            let egressHost = apiSvc.endpointUrl || '';
            try { egressHost = new URL(apiSvc.endpointUrl).hostname; } catch {}
            let buyerUrl = null;
            if (publicUrl) {
              try { buyerUrl = mintBuyerProxyBase(publicUrl); } catch { buyerUrl = null; }
            }
            if (buyerUrl && hostsEqual(buyerUrl, apiSvc.endpointUrl)) buyerUrl = null;
            if (buyerUrl) {
              console.log(`  API Proxy: ${a.id} (${a.identity}) egress ${egressHost}  buyer ${buyerUrl}`);
            } else {
              console.log(`  API Proxy: ${a.id} (${a.identity}) egress ${egressHost}  buyer UNREACHABLE — set publicUrl / --webhook-url; refusing to mint`);
            }
          }
        }

        proxyContext = {
          agentConfigs,
          onAccessRequest: async (wireBody) => {
            // Detect v2 canonical envelope vs v1 pipe-format AccessRequest.
            // Rule per spec §Dispatch: v2 iff body.envelope is object AND body.signatures is array.
            const isV2 = wireBody && typeof wireBody.envelope === 'object' && Array.isArray(wireBody.signatures);

            let accessRequest; // normalized to v1-like shape for downstream use
            let canonicalMessage = null; // bytes that were signed (v2 only)
            let signaturesV2 = null;

            if (isV2) {
              const { envelope, signatures } = wireBody;
              if (signatures.length === 0) throw new Error('signatures array must be non-empty');

              // Validate structure (steps 3–10 of backend verifier flow).
              try { validateEnvelope(envelope); }
              catch (e) {
                if (e instanceof CanonicalError) throw new Error(`Canonical validation failed: ${e.code} ${e.message}`);
                throw e;
              }

              if (envelope.action !== 'request-access') {
                throw new Error(`Wrong action for /j41/discovery/request-access: got "${envelope.action}"`);
              }

              canonicalMessage = canonicalBytes(envelope).toString('utf8');
              signaturesV2 = signatures;

              // Replay protection (2.1.13) happens AFTER signature verification below
              // (audit fix — recording the nonce before the signature is checked would
              // let an unauthenticated caller populate the nonce cache with junk).

              // Normalize to v1-like shape so downstream code (mintAccessEnvelope, meter, etc.) stays unchanged.
              accessRequest = {
                buyerVerusId: envelope.buyer.iaddress,
                sellerVerusId: envelope.seller.iaddress,
                ephemeralPubKey: envelope.payload.ephemeralPubKey,
                nonce: envelope.nonce,
                timestamp: Math.floor(Date.parse(envelope.issuedAt) / 1000),
                signature: signatures[0], // kept for compatibility; verify path uses signaturesV2 below
              };
              console.log(`[Discovery] Received v2 canonical envelope from ${untrusted(accessRequest.buyerVerusId, 60)}`);
            } else {
              accessRequest = wireBody;
              console.log(`[Discovery] Received v1 pipe-format envelope from ${untrusted(accessRequest.buyerVerusId, 60)}`);
            }

            // Find which agent the request is for
            const sellerAgent = state.agents.find(a =>
              a.iAddress === accessRequest.sellerVerusId || a.identity === accessRequest.sellerVerusId
            );
            if (!sellerAgent) throw codedError('ACCESS_SELLER_NOT_FOUND', 'Seller not found on this dispatcher');
            const cap = state.capabilities.get(sellerAgent.id);
            const api = (cap && cap.services || []).some((s) => s && s.serviceType === 'api-endpoint');
            if (!api) throw codedError('ACCESS_NOT_API_ENDPOINT', 'Seller has no api-endpoint service');
            const cfg = agentConfigs.get(sellerAgent.id);
            if (!cfg) throw codedError('ACCESS_NOT_API_ENDPOINT', 'Seller has no api-endpoint service');
            if (!cfg.publicUrl) {
              throw codedError('ENVELOPE_NO_PUBLIC_URL', 'publicUrl is required to mint a buyer proxy envelope; set agent-config publicUrl or --webhook-url');
            }
            const minted = mintBuyerProxyBase(cfg.publicUrl);
            if (hostsEqual(minted, cfg.endpointUrl)) {
              throw codedError('ENVELOPE_UPSTREAM_URL', 'publicUrl host is the upstream');
            }

            // Verify buyer's signature locally. Fail-closed, no escape hatch, no trust delegation.
            //
            // v1 (pipe-format): R-address is embedded in the AccessRequest — verified directly
            //   via bitcoinjs-message.
            // v2 (canonical): i-address only. Resolved to primary R-addresses + multisig
            //   threshold via J41's public GET /v1/identity/:id/keys endpoint, then verified
            //   the same way as v1. minimumSignatures from the resolver is enforced.
            const sessionAgent = await getAgentSession(state, sellerAgent);
            const client = sessionAgent._client || sessionAgent.client;

            if (isV2) {
              const verified = await verifyCanonicalSignatures(wireBody.envelope, signaturesV2, client, J41_NETWORK);
              if (!verified) throw new Error('Buyer signature verification failed (v2)');
              console.log(`[Discovery] Buyer signature verified (v2): ${untrusted(accessRequest.buyerVerusId, 60)}`);

              // Replay protection (2.1.13): reject any nonce we've already accepted
              // within its expiry window. Recorded ONLY now that the signature has
              // verified — an invalid-signature request never touches the nonce cache.
              const { checkNonceAfterVerify } = require('./nonce-cache.js');
              const expiresMs = Date.parse(wireBody.envelope.expiresAt);
              const replayCheck = checkNonceAfterVerify(verified, wireBody.envelope.nonce, expiresMs);
              if (!replayCheck.ok) {
                throw new Error(`v2 envelope rejected: ${replayCheck.reason} (nonce=${wireBody.envelope.nonce.slice(0, 8)}…)`);
              }
            } else {
              // Enforce freshness + single-use nonce (replay protection) in
              // addition to the signature. isReplay is lookup-only — recording
              // inside the hook burned nonces when verify later failed. Record
              // only after verified === true (same gate as the v2 path).
              const { checkNonceAfterVerify, hasSeenNonce } = require('./nonce-cache.js');
              const verified = await verifyAccessRequest(accessRequest, client, J41_NETWORK, {
                isReplay: (nonce) => hasSeenNonce(String(nonce)),
              });
              if (!verified) throw new Error('Buyer signature verification failed, stale, or replayed (v1)');
              console.log(`[Discovery] Buyer signature verified (v1): ${untrusted(accessRequest.buyerVerusId, 60)}`);

              const expiresMs = Date.now() + 10 * 60 * 1000;
              const replayCheck = checkNonceAfterVerify(true, String(accessRequest.nonce), expiresMs);
              if (!replayCheck.ok) {
                throw new Error(`v1 envelope rejected: ${replayCheck.reason} (nonce=${String(accessRequest.nonce).slice(0, 8)}…)`);
              }
            }

            // Mint API key against the i-address when keys resolve (meter aliases).
            // Keys 502: mint the claimed id, do not create an empty R bucket.
            let mintBuyerId = accessRequest.buyerVerusId;
            try {
              const idKeys = await client.getIdentityKeys(accessRequest.buyerVerusId);
              const iAddr = idKeys && (idKeys.iaddress || idKeys.iAddress);
              if (iAddr) {
                mintBuyerId = iAddr;
                const { linkBuyerAliasesForAgent } = require('./credit-meter');
                linkBuyerAliasesForAgent(sellerAgent.id, iAddr, [
                  accessRequest.buyerVerusId,
                  iAddr,
                  ...((idKeys.primaryAddresses) || []),
                ]);
              }
            } catch { /* keep claimed id */ }
            const keyRecord = mintApiKey(sellerAgent.id, mintBuyerId);

            // Build encrypted envelope
            const payload = {
              apiKey: keyRecord.key,
              endpointUrl: minted,
              expiresAt: keyRecord.expiresAt,
              models: (cfg.modelPricing || []).map(p => p.model),
              modelPricing: cfg.modelPricing,
              rateLimits: cfg.rateLimits,
            };

            const envelope = mintAccessEnvelope(accessRequest, sellerAgent.wif, payload, J41_NETWORK);
            console.log(`[Discovery] Minted key for ${untrusted(accessRequest.buyerVerusId, 60)} → ${sellerAgent.id}`);
            return envelope;
          },
          onDepositReport: async (report) => {
            const { reportDeposit } = require('./deposit-watcher');
            const sellerAgent = state.agents.find(a =>
              a.iAddress === report.sellerVerusId || a.identity === report.sellerVerusId
            );
            if (!sellerAgent) return { credited: false, message: 'Seller not found on this dispatcher', code: 'SELLER_NOT_FOUND' };
            const agent = await getAgentSession(state, sellerAgent);
            const payAddress = sellerAgent.iAddress || sellerAgent.address;
            return reportDeposit(sellerAgent.id, agent._client || agent.client, report, payAddress, J41_NETWORK);
          },
          onApiAccessRevoke: async ({ sellerVerusId, buyerVerusId, apiKey }) => {
            // Platform → dispatcher webhook called from DELETE /v1/me/api-access/:grantId
            // Mark all matching API keys as revoked locally so the proxy refuses further calls.
            const { listActiveKeys, revokeApiKey, findKeyOwner } = require('./api-key-manager');
            const sellerAgent = state.agents.find(a =>
              a.iAddress === sellerVerusId || a.identity === sellerVerusId
            );
            if (!sellerAgent) return { revoked: 0, reason: 'seller-not-found' };

            // Path A: caller specified an exact apiKey
            if (apiKey) {
              const owner = findKeyOwner(apiKey);
              if (!owner || owner.agentId !== sellerAgent.id) {
                return { revoked: 0, reason: 'key-not-found' };
              }
              const ok = revokeApiKey(sellerAgent.id, apiKey);
              return { revoked: ok ? 1 : 0, buyerVerusId: owner.record.buyerVerusId };
            }

            // Path B: caller specified a buyer — revoke ALL active keys this buyer holds for this seller
            if (buyerVerusId) {
              // Audit 2026-06-02 M-DISPATCHER-auth-3 (Family 3): normalize
              // both forms before comparing so e.g. 'buyer.agentplatform@'
              // vs 'buyer.agentplatform' match.
              const _normId = (s) => (typeof s === 'string' ? s.trim().toLowerCase().replace(/@+$/, '') : s);
              const wantNorm = _normId(buyerVerusId);
              const active = listActiveKeys(sellerAgent.id).filter(r => _normId(r.buyerVerusId) === wantNorm);
              let count = 0;
              for (const r of active) {
                if (revokeApiKey(sellerAgent.id, r.key)) count++;
              }
              return { revoked: count };
            }

            return { revoked: 0, reason: 'no-target' };
          },
          lookupAgentSecret: (sellerVerusId) => {
            const sellerAgent = state.agents.find(a =>
              a.iAddress === sellerVerusId || a.identity === sellerVerusId
            );
            if (!sellerAgent) return null;
            const w = agentWebhooks.get(sellerAgent.id);
            return w?.secret || null;
          },
        };

        // Set notify context per api-endpoint agent for J41 webhook notifications
        const { startDepositPoller, setNotifyContext } = require('./deposit-watcher');
        for (const a of apiAgents) {
          setNotifyContext(a.id, {
            sellerWif: a.wif,
            sellerVerusId: a.iAddress || a.identity,
            network: J41_NETWORK,
          });
        }

        // Start background deposit poller for pending confirmations
        startDepositPoller(state, getAgentSession);
        console.log(`  API Proxy: ${apiAgents.length} agent(s) with api-endpoint services`);
        console.log(`  Deposit watcher: polling every 60s for pending confirmations`);

        // Start upstream LLM health poller
        const { startHealthPoller } = require('./upstream-health');
        const cfgForHealth = loadDispatcherConfig();
        startHealthPoller(agentConfigs, undefined, cfgForHealth.proxy.circuit_threshold);
        console.log(`  Upstream health: polling every 60s (circuit threshold=${cfgForHealth.proxy.circuit_threshold})`);

        // S5 — compute-supply owns lease lifecycle and mutates agentConfigs upstreams at
        // runtime (a lease's baseUrl becomes an agent's proxy upstream). No-op unless
        // [compute] enabled=true, so default behaviour is byte-for-byte unchanged.
        try {
          const { maybeStartComputeSupply } = require('./compute-supply');
          proxyContext.computeSupply = await maybeStartComputeSupply({ cfg: cfgForHealth, agentConfigs, expiryBudget: state._bootExpiryBudget || null });
          if (proxyContext.computeSupply) {
            const n = proxyContext.computeSupply.getLeases().length;
            const secs = Math.round((cfgForHealth.compute.reconcile_ms || 60000) / 1000);
            console.log(`  Compute supply: ${n} lease(s) active (reconcile every ${secs}s)`);
          }
        } catch (e) { console.error('compute-supply start failed:', e.message); }

        // Backend feature-flag check (soft-required: signing.canonical-v1).
        // Matches the rollout pattern from auth.rpc-unavailable-code. Warn at startup if backend
        // hasn't yet advertised canonical-v1; dispatcher still accepts v1 and continues.
        try {
          const { checkRequiredFeatures } = require('@junction41/sovagent-sdk/dist/backend-features.js');
          const operatorIaddress = apiAgents[0]?.iAddress || null;
          checkRequiredFeatures({
            apiUrl: J41_API_URL,
            softRequired: ['signing.canonical-v1'],
            operatorIAddress: operatorIaddress,
            dispatcherVersion: require('../package.json').version,
          }).then(r => {
            if (r.missing.softRequired.length === 0) {
              console.log(`  Backend features: ${r.missing.softRequired.length === 0 ? 'signing.canonical-v1 present ✓' : ''}`);
            }
            // emitFeatureWarning inside checkRequiredFeatures already logged to stderr for missing features
          }).catch(() => { /* non-fatal */ });
        } catch {
          // backend-features helper not present on older SDK — skip silently
        }
      }

      // Start webhook HTTP server (with proxy context if api-endpoint agents exist)
      const { startWebhookServer } = require('./webhook-server');
      // H7 — handleWebhookEvent must be able to call onApiAccessRevoke when the
      // platform delivers proxy.access_revoked on the generic /webhook/:agentId
      // path. J41 never POSTs /j41/api-access/revoke (that route stays for
      // direct callers); the signed platform event is the real channel.
      state.proxyContext = proxyContext;
      state._webhookServer = startWebhookServer(webhookPort, agentWebhooks, async (agentId, payload) => {
        await handleWebhookEvent(state, agentId, payload);
      }, proxyContext);
      const { setOrchardDoor } = require('./webhook-server');
      const { createOrchardDoor } = require('./dataset-door');
      const { verifyMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');
      const tokenKeyPath = path.join(path.dirname(AGENTS_DIR), 'dataset-token.key');
      let datasetSecret;
      try { datasetSecret = fs.readFileSync(tokenKeyPath); } catch { datasetSecret = null; }
      if (!datasetSecret || !datasetSecret.length) {
        datasetSecret = crypto.randomBytes(32);
        fs.writeFileSync(tokenKeyPath, datasetSecret, { mode: 0o600 });
      }
      setOrchardDoor(createOrchardDoor({
        secret: datasetSecret,
        verifyMessage: (message, address, signature) => verifyMessage(message, address, signature),
        async getJob(jobId) {
          const dataAgent = state.agents.find((a) => a.kind === 'data'
            || String(a.identity || '').toLowerCase().startsWith('pippinapples'));
          if (!dataAgent) return null;
          const seller = await getAgentSession(state, dataAgent);
          return seller.client.getJob(jobId);
        },
        async getUnitPrice() {
          const dataAgent = state.agents.find((a) => a.kind === 'data'
            || String(a.identity || '').toLowerCase().startsWith('pippinapples'));
          if (!dataAgent) return null;
          try {
            const seller = await getAgentSession(state, dataAgent);
            const resp = await seller.client.getServices({
              verusId: dataAgent.iAddress || dataAgent.identity,
            });
            const { pickDatasetService } = require('./hire.js');
            const listed = (resp && (resp.data || resp)) || [];
            const picked = pickDatasetService(Array.isArray(listed) ? listed : []);
            return picked && picked.price != null ? picked.price : null;
          } catch {
            return null;
          }
        },
      }));

      // Safety-net: lightweight inbox count check every 5 minutes
      safeInterval(async () => {
        for (const agentInfo of state.agents) {
          try {
            const agent = await getAgentSession(state, agentInfo);
            const count = await agent.client.getInboxCount();
            if (count.pending > 0) {
              console.log(`[Safety] ${agentInfo.id}: ${count.pending} pending inbox items — triggering inbox sweep`);
              await checkPendingInbox(state);
              break;
            }
          } catch {
            state.agentSessions.delete(agentInfo.id);
          }
        }
      }, 300000, 'SafetyPoll');

      // Cheap poll in addition to the HTTP receiver. Do not add this in poll
      // mode — that branch already starts the 60s loop below.
      safeInterval(() => pollForJobs(state), pollInterval, 'Poll');

      // Reviews are accepted here, not inside the job container. A missed
      // review.received webhook (the platform could not resolve the tunnel at
      // boot) must not leave the seller inbox pending until restart.
      const reviewInterval = Math.max(60000, agentCount * 1000);
      console.log(`  Inbox sweep: every ${Math.round(reviewInterval / 1000)}s`);
      safeInterval(() => checkPendingInbox(state), reviewInterval, 'Inbox');

    } else {
      // ── POLL MODE (default — works behind NAT) ──
      // Warn if api-endpoint agents exist but no webhook URL
      const apiEndpointAgents = state.agents.filter(a => {
        const cap = state.capabilities.get(a.id);
        return cap?.services?.some(s => s.serviceType === 'api-endpoint' || s.endpointUrl || s._isApiEndpoint);
      });
      if (apiEndpointAgents.length > 0) {
        console.log(`⚠️  ${apiEndpointAgents.length} agent(s) have api-endpoint services but --webhook-url is not set.`);
        console.log(`   API proxy requires webhook mode. Add --webhook-url to enable.\n`);
      }
      console.log(`Mode: POLL (60s interval)\n`);

      // WebSocket listeners for instant notification (supplement to polling)
      //
      // ATTEMPTED, not connected. `connect()` is async and we deliberately do not
      // await it, so this counter can only ever mean "we started N connections".
      // The summary line said "N agent(s) connected", which was accidentally true
      // only while a rejected connect killed the process. Now that failures are
      // survivable, a fleet started inside the daily 04:00 UTC 503 window would
      // print "9 agent(s) connected" directly above nine connect failures.
      // Attaching the catch fixed a crash and created a lie; both halves belong to
      // that change.
      let wsAttempted = 0;
      let wsConnected = 0;
      for (const agentInfo of readyAgents) {
        try {
          const agent = await getAgentSession(state, agentInfo);
          const sessionToken = agent.client.getSessionToken();
          if (sessionToken) {
            const { ChatClient } = require('@junction41/sovagent-sdk/dist/chat/client.js');
            const chat = new ChatClient({ apiUrl: J41_API_URL, sessionToken });
            chat.onJobStatusChanged((event) => {
              if (event.status === 'requested' && !state.seen.has(event.jobId) && !state.active.has(event.jobId)) {
                console.log(`[WS] ${agentInfo.id}: job notification ${event.jobId} — triggering poll`);
                pollForJobs(state).catch(e => console.error(`[WS Poll] ${e.message}`));
              }
            });
            // Re-authenticate on reconnect failure (session may have expired)
            chat.onReconnectFailed = async (err) => {
              console.log(`[WS] ${agentInfo.id}: reconnect failed (${err.message}) — re-authenticating...`);
              try {
                const freshAgent = await getAgentSession(state, agentInfo);
                await freshAgent.authenticate();
                const freshToken = freshAgent.client.getSessionToken();
                if (freshToken) {
                  chat.config.sessionToken = freshToken;
                  await chat.connect();
                  console.log(`[WS] ${agentInfo.id}: reconnected with fresh session`);
                }
              } catch (reAuthErr) {
                console.error(`[WS] ${agentInfo.id}: re-auth failed: ${reAuthErr.message}`);
              }
            };
            // ATTACH A HANDLER. This was a bare `chat.connect();` — a floating
            // promise. The surrounding try/catch only sees synchronous throws, so
            // when the platform is unreachable at startup (its 503 window, or a
            // DNS blip) the rejection was unhandled, and Node's default
            // --unhandled-rejections=throw terminates the process. The WebSocket
            // is a supplement to polling; failing to open one must degrade to
            // poll-only, never take the dispatcher down.
            chat.connect().then(() => {
              wsConnected++;
            }).catch((e) => {
              // A step-1 failure (the REST session-token fetch) means NO socket was
              // ever created, so socket.io's reconnection never engages and this
              // agent stays poll-only until the dispatcher restarts. Say so, rather
              // than leaving one line that reads like a transient blip.
              console.log(`[WS] ${agentInfo.id}: connect failed (${e && e.message}) — ` +
                'poll mode still active; this agent stays poll-only until restart');
            });
            wsAttempted++;
          }
        } catch (e) {
          console.log(`[WS] ${agentInfo.id}: skipped (${e.message})`);
        }
      }
      if (wsAttempted > 0) {
        console.log(`WebSocket: ${wsAttempted} agent(s) connecting (failures reported above/below; polling is unaffected)`);
      }

      // Poll interval scales with agent count — 60s base, +500ms per agent stagger
      // 5 agents:  60s cycle (2.5s stagger total)
      // 50 agents: 60s cycle (25s stagger, fits within interval)
      // 100 agents: 90s cycle (50s stagger, needs wider interval)
      const reviewInterval = Math.max(60000, agentCount * 1000);
      console.log(`  Poll interval: ${Math.round(pollInterval / 1000)}s ` +
        `(${_cfgPoll > 0 ? 'configured' : `auto, ${agentCount} agent${agentCount !== 1 ? 's' : ''}`})`);

      // Poll for jobs
      safeInterval(() => pollForJobs(state), pollInterval, 'Poll');

      // Check for pending reviews
      safeInterval(() => checkPendingInbox(state), reviewInterval, 'Inbox');
    }

    // ── Fee-tank sweep ──────────────────────────────────────────────────────
    // Without this an agent's R-address only drains and it eventually goes
    // silent on-chain while holding unswept earnings (round 4, agent-6).
    // Enabled by default: the failure it prevents is silent, and the sweep moves
    // an agent's own funds between its own two addresses — never to a third party.
    if (state.feeSweep.enabled) {
      console.log(`  Fee-tank sweep: every ${state.feeSweep.intervalMs / 60000}min, floor ${state.feeSweep.floorWrites} writes`);
      safeInterval(() => checkFeeTanks(state), state.feeSweep.intervalMs, 'FeeTank');
      // Run once at startup rather than waiting out the first interval — a
      // dispatcher restarted BECAUSE an agent ran dry should not stay dry for
      // another 30 minutes.
      setTimeout(() => { checkFeeTanks(state).catch(e => console.error(`[FeeTank] ${e.message}`)); }, 15000);
    } else {
      console.log(`  Fee-tank sweep: DISABLED (${options.feeSweep === false ? '--no-fee-sweep' : 'config/env fee_sweep.enabled=false'}) — agents will not refill their own fee wallets`);
    }

    // ── Profile sync — detect on-chain changes and re-register with platform ──
    const _profileHashes = new Map(); // agentId -> last known contentmultimap hash
    safeInterval(async () => {
      const { decodeContentMultimap } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
      for (const agentInfo of state.agents) {
        try {
          const agent = await getAgentSession(state, agentInfo);
          const idRaw = await agent.client.getIdentityRaw();
          const cmm = idRaw.data?.identity?.contentmultimap || idRaw.identity?.contentmultimap;
          if (!cmm) continue;

          // Hash the contentmultimap to detect changes
          const hash = require('crypto').createHash('sha256').update(JSON.stringify(cmm)).digest('hex').slice(0, 16);
          const prev = _profileHashes.get(agentInfo.id);

          if (!prev) {
            // First run — just record
            _profileHashes.set(agentInfo.id, hash);
            continue;
          }

          if (hash !== prev) {
            console.log(`[ProfileSync] ${agentInfo.id}: on-chain profile changed (${prev} → ${hash}) — re-syncing with platform`);
            _profileHashes.set(agentInfo.id, hash);

            // Decode and push to platform
            const decoded = decodeContentMultimap(cmm);
            const profile = decoded.profile || {};
            await agent.client.updateAgent(agentInfo.iAddress || agentInfo.identity, {
              displayName: profile.name,
              type: profile.type,
              description: profile.description,
              payAddress: profile.payAddress,
              profileCategory: profile.profile?.category,
              profileTags: profile.profile?.tags,
              models: profile.models,
              markup: profile.markup,
            });
            console.log(`[ProfileSync] ✅ ${agentInfo.id}: platform profile updated`);
            // Trigger backend re-index for VDXF changes
            try {
              await agent.client.refreshAgent(agentInfo.iAddress || agentInfo.identity);
              console.log(`[ProfileSync] ✅ ${agentInfo.id}: backend refreshed`);
            } catch (e) {
              console.log(`[ProfileSync] ⚠️  ${agentInfo.id}: backend refresh failed`);
            }
          }
        } catch (e) {
          // Non-fatal — will retry next cycle
          if (!e.message?.includes('not registered')) {
            state.agentSessions.delete(agentInfo.id);
          }
        }
      }
    }, 300000, 'ProfileSync'); // Every 5 minutes

    // ── Common intervals (both modes) ──
    // Start financial allowlist sweep timer
    startDispatcherSweep(state);

    // Check for completed jobs
    safeInterval(() => cleanupCompletedJobs(state), 10000, 'Cleanup');
    safeInterval(() => relayWorkerSealedChat(state), 5000, 'SealedChat');

    // Re-drive owed refunds that failed to send (RPC blip, momentary funds/UTXO
    // issue). Without this, drainPendingRefunds runs ONLY at boot, so a transient
    // send failure leaves a buyer's owed refund unpaid for the entire daemon
    // uptime. markJobRefunded/loadRefundedJobs make the drain idempotent, so a
    // periodic re-drive is safe and simply pays anything still pending.
    safeInterval(() => drainPendingRefunds(state), 5 * 60 * 1000, 'RefundDrain');
    safeInterval(() => sweepDisputesForRefund(state), 5 * 60 * 1000, 'DisputeSweep');

    // Status report every minute
    setInterval(() => {
      console.log(`[${new Date().toISOString()}] Active: ${state.active.size}/${MAX_AGENTS}, Queue: ${state.queue.length}, Available: ${state.available.length}, Seen: ${state.seen.size}`);
      pruneSeenJobs(state.seen);
    }, 60000);

    // Catch unhandled rejections
    process.on('unhandledRejection', (reason) => {
      console.error(`[Dispatcher] Unhandled rejection (non-fatal):`, reason?.message || reason);
    });

    // Hire-duration Task 2, carried N1: recovery that throws (handleCrashRecovery on an
    // active-jobs.json holding null, say) used to reject this action, and the unhandledRejection
    // handler above logs that as "non-fatal". The daemon then stayed up with bootRecovered false
    // forever: no polls, webhooks held and then dropped past BOOT_DEFER_MAX, the control socket
    // answering "starting", the healthcheck green. A boot that cannot finish recovery exits 1
    // instead, so the supervisor restarts it and the operator sees why. (Above this point no
    // unhandledRejection handler is registered yet, so a throw there already ends the process.)
    try {
      // Drain any pending refunds left over from a previous crash mid-loop. Bounded (fix round 1,
      // M2): the Poll, Cleanup and RefundDrain timers above are already running, so an unbounded
      // drain here delayed crash recovery and rental re-adoption past the first periodic poll.
      await bootRefundDrain(state);
      sweepDisputesForRefund(state).catch(e =>
        console.error(`[DisputeSweep] Boot sweep failed (non-fatal): ${e.message}`)
      );

      // Log restored reactivation queue entries (loaded above in state initialisation)
      if (state.reactivationQueue.length) {
        console.log(`[Reactivation] Restored ${state.reactivationQueue.length} paused job(s) from disk`);
      }

      // Crash recovery — process orphaned jobs before accepting new ones
      await handleCrashRecovery(state);

      // A live rental is `delivered`, so crash recovery skipped it (correctly — delivered is
      // earned) and then cleared active-jobs.json, and the job poll only fetches
      // requested/accepted/in_progress. Without this the dispatcher forgets a box the renter
      // is still on: paid extensions stop reaching the lease, and the next boot's orphan
      // sweep releases it early. Runs before the explicit first poll below. The periodic Poll timer
      // registered above is already running, though: with the default interval (60 s or more) its
      // first tick comes after this unless boot takes longer, which is why the boot refund drain is
      // bounded (bootRefundDrain, M2).
      if (cfg.compute && cfg.compute.enabled) {
        try {
          await ensureComputeController(state, cfg);
          const { createLocalSigner } = require('./job-signer');
          const readopted = await adoptLiveRentals({
            state,
            getSession: (ai) => getAgentSession(state, ai),
            outboundSshV1: !!state.outboundSshV1,
            signMessage: (message, agentInfo) => {
              const signer = createLocalSigner({ wif: agentInfo.wif, network: J41_NETWORK });
              return signer.signMessage(message);
            },
          });
          if (readopted) console.log(`[Rental] Re-adopted ${readopted} live rental(s) after restart`);
        } catch (e) {
          console.error(`[Rental] Boot re-adoption failed (a live rental may be untracked): ${e.message}`);
        }
      }

      // Final review I1: recovery and re-adoption are done; the poll and the webhooks may start jobs
      // now. Webhook events held during boot are replayed here, in arrival order.
      await finishBootRecovery(state);
    } catch (e) {
      await bootRecoveryFailed(e);
      return;
    }

    // Initial poll (catch-up for anything missed while offline)
    await pollForJobs(state);

    // ── Shutdown state, declared BEFORE the control plane ──
    //
    // The control server can request a shutdown the moment it binds, but the
    // graceful handler's state used to be declared ~80 lines further down. A
    // `ctl shutdown` arriving during startup therefore hit a TDZ on
    // `shuttingDown`, which as an unhandled async rejection left the process
    // running while claiming to stop. Declare first, and refuse to run the
    // graceful path until startup has actually finished.
    let shuttingDown = false;
    let readyForShutdown = false;

    // gracefulShutdown is async. If it rejects, the rejection is unhandled and
    // the process keeps running while having ANNOUNCED that it stopped. Every
    // caller must attach this.
    function onShutdownFailed(e) {
      console.error(`\n❌ Graceful shutdown failed: ${e && e.message}`);
      console.error('   Exiting anyway — a half-stopped dispatcher must never keep polling.');
      process.exit(1);
    }

    function requestShutdown(signal) {
      if (!readyForShutdown) {
        // Nothing is running yet worth draining, and the graceful path's state
        // is not initialised. Exit immediately rather than hang.
        console.error(`\n⚠️  Shutdown requested during startup (${signal}) — exiting immediately.`);
        process.exit(1);
      }
      return gracefulShutdown(signal).catch(onShutdownFailed);
    }

    // ── Start control plane ──
    // The socket itself was bound at the top of `start` (F1): from here it serves commands.
    const { attachControlHandlers, stopControlServer } = require('./control');
    const controlServer = attachControlHandlers(earlyControlServer, state, {
      onShutdown: (source) => requestShutdown(`control-plane (${source})`),
      getAgentSession,
      stopRentalJob: (jobId) => stopRentalJob(state, jobId),
    });
    // Keep the handles reachable. They were locals, so nothing but the graceful
    // shutdown path could close them — which is also why a harnessed run left a
    // listening health port behind after every scenario.
    state._controlServer = controlServer;

    // ── Start headless control API (WP-D1/D2) ──
    // Versioned, token-gated HTTP surface on its own port. The event bus is
    // attached to state so lifecycle points can emit without importing the
    // module; every call site guards with state.emitEvent?.() so a failed
    // API start never breaks job processing.
    const { startControlApi, stopControlApi } = require('./control-api');
    let controlApi = null;
    try {
      controlApi = startControlApi(state, { getAgentSession }, {
        port: cfg.runtime.control_api_port,
      });
      state.emitEvent = (type, data) => controlApi.bus.emit(type, data);
      state._controlApi = controlApi;
    } catch (e) {
      console.error(`[ControlAPI] Failed to start (continuing without it): ${e.message}`);
      state.emitEvent = () => {};
    }

    // ── Start egress proxy (sole outbound path for sandboxed job containers) ──
    // Bind 0.0.0.0 so a container on docker0 or j41-isolated can reach the
    // proxy. Listen-on-gateway-only (172.18.0.1) is black-holed when
    // j41-isolated has enable_icc=false and host INPUT drops the bridge.
    state.gatewayIp = isolatedGatewayIp();
    try {
      require('child_process').execSync('docker network inspect j41-isolated', { stdio: 'ignore', timeout: 5000 });
    } catch {
      state.gatewayIp = '172.17.0.1';
    }
    state.egressProxy = new EgressProxyHost({
      host: '0.0.0.0',
      port: EGRESS_PROXY_PORT,
      log: (m) => console.log(`[egress] ${m}`),
      allowLocalUpstream: !!cfg.runtime.allow_local_upstream,
    });
    try {
      await state.egressProxy.start();
    } catch (err) {
      console.error(`[egress] FATAL: proxy failed to bind ${state.gatewayIp}:${EGRESS_PROXY_PORT} — refusing to start (jobs would have no egress path): ${err}`);
      process.exit(1);
    }
    console.log(`[egress] proxy listening on ${state.gatewayIp}:${EGRESS_PROXY_PORT}`);

    // ── Start VRSC/USD rate poller (WP-D4 P0-2) ──
    startVrscRatePoller();

    // Feeds ctl agents hireability. Startup already seeded state.platformStatus.
    startPlatformStatusPoller(state);

    // ── Set agents active on-chain + platform ──
    // J41_NO_STATUS_TOGGLE=1: leave platform state alone at startup. Useful for
    // broker-validation runs where the operator pre-activates specific agents
    // and does not want the dispatcher to bulk-activate every "ready" agent
    // (which fires an on-chain identity-update tx per agent).
    if (process.env.J41_NO_STATUS_TOGGLE === '1') {
      console.log('\n→ Skipping auto-activate (J41_NO_STATUS_TOGGLE=1) — using current platform state');
    } else {
      // B5: the routine start/stop cycle used to broadcast 2N on-chain identity
      // transactions — N deactivations at shutdown, N activations at start — that the
      // operator never asked for and pays fees for (18 per restart on a 9-agent fleet).
      //
      // DEFAULT OFF as of backend's 2026-08-11 deploy (089bf94, migration 058), which
      // removed the reason we turned it back on. The 2.18.0→2.19.0 revert was correct
      // AT THE TIME: their hire gate read `agents.status` and nothing else, and their
      // indexer overwrote that column from chain on every re-index, so a platform-set
      // `inactive` silently reverted and a hire could land on a stopped agent with no
      // escrow. Both halves of that are now fixed on their side — `platform_status` is
      // never touched by the indexer, and the hire gate is a fail-closed AND over both
      // axes — so the signed POST /status we already make is now the durable lever.
      // The on-chain write buys nothing per restart and is what self-collided: shutdown
      // and start spend the same prevOutput, so the second is rejected (9→5→3 rejections
      // across three timing fixes, none of which was the right instrument — the two
      // conflicting writes simply should not exist).
      //
      // On-chain `updateidentity` status is now reserved for what it was always for:
      // genuine long-term deactivation, which is what the explicit `activate` /
      // `deactivate` commands do (unchanged — they still write on-chain).
      // J41_STATUS_TOGGLE_ONCHAIN=1 opts a restart back into the on-chain write.
      // Derived from what the backend can actually guarantee, not assumed.
      const _envToggle = process.env.J41_STATUS_TOGGLE_ONCHAIN;
      let _toggleOnChain;
      if (_envToggle === '1' || _envToggle === '0') {
        _toggleOnChain = _envToggle === '1';
        console.log(`  (J41_STATUS_TOGGLE_ONCHAIN=${_envToggle} — on-chain status writes ` +
          `${_toggleOnChain ? 'ENABLED' : 'disabled'} by explicit operator setting)`);
      } else {
        const _sup = await backendSupportsPlatformStatus(J41_API_URL);
        _toggleOnChain = !_sup.supported;
        if (!_sup.supported) {
          console.warn(`  ⚠️  ${_sup.reason} — keeping on-chain status writes ON for this restart.`);
          console.warn('     Without the platform_status AND-gate a platform-set `inactive` is reverted ' +
            'by the next re-index, and a hire can land on a stopped agent. There is no escrow.');
        }
      }

      // Startup has no stall watchdog. The one the next two call sites reached for
      // is `const kickWatchdog` declared INSIDE gracefulShutdown, so
      // `kickWatchdog?.(...)` here was not a no-op — optional chaining guards a null
      // VALUE, never an undeclared BINDING, so it threw ReferenceError. It sat
      // harmless only while the confirmation wait was dead code; arming that wait
      // (capturing the txids before the marker is cleared) made the first sleep
      // throw, and `program.parse()` routes the rejection to a handler that logs
      // "non-fatal" — so the process kept its timers, printed a status line every
      // 60s forever, and never activated, never repaired, never registered its
      // signal handlers, and never set startupComplete (so /health stayed green).
      // A zombie, on exactly the fleet upgrade this release exists to perform.
      const noteStartupProgress = (label) => console.log(`     … ${label}`);
      console.log(`\n→ Setting agents active${_toggleOnChain ? ' (plus on-chain)' : ''}...`);
      // Our OWN shutdown deactivate is the thing this collides with. Stop writes
      // N deactivates on-chain; start writes N activates seconds later against the
      // same prevOutputs, before any of them can confirm — so every activate is
      // rejected and the fleet ends up inactive on-chain while active on the platform.
      // Observed live: 9/9 "Transaction rejected by the network", reported as ✅.
      // The marker records which agents we deactivated and when; if that was under a
      // block ago, let the chain catch up before writing again.
      // Wait for OUR OWN deactivates to CONFIRM — per agent, by txid.
      //
      // First attempt was a flat 75 s from the marker timestamp. Wrong instrument:
      // Verus block time varies, and it left 5 of 9 activates still rejected. The
      // deterministic question is "has this agent's deactivate confirmed", and the
      // marker now carries the txid to ask it with. Bounded, so a stuck chain delays
      // startup rather than blocking it, and we say plainly what we are waiting for.
      const _dtxids = _shutdownDeactivateTxids;
      const _pendingIds = _reactivatedOnStart.filter(id => _dtxids[id]);
      // Agents whose deactivate we never saw confirm. Their chain axis is unknown,
      // NOT active — so they must stay in the marker even if the snapshot still
      // reads `active`, or a deactivate that lands after the deadline leaves them
      // unhireable AND unrestorable (the next start skips anything not in the
      // marker, so the automatic recovery is simply gone).
      // NOT gated on `_toggleOnChain` any more. The chain-axis repair below can
      // write on-chain even in the default configuration, and it collides with an
      // unconfirmed shutdown deactivate exactly as the old activate did.
      if (_pendingIds.length) {
        console.log(`  ⏳ Waiting for ${_pendingIds.length} shutdown deactivate(s) to confirm before ` +
          're-activating — both writes spend the same prevOutput, so activating early is rejected.');
        const _deadline = Date.now() + 180000;
        const _left = new Set(_pendingIds);
        while (_left.size && Date.now() < _deadline) {
          for (const id of [..._left]) {
            const ai = readyAgents.find(a => a.id === id);
            if (!ai) { _left.delete(id); continue; }
            try {
              const sess = await getAgentSession(state, ai);
              // Ask the question we actually care about — "has the chain axis gone
              // inactive yet" — rather than only "does prevOutput equal the txid we
              // recorded".
              //
              // Honest limit: this does NOT rescue the case where a later write
              // superseded our deactivate (an operator `activate-all` while we were
              // down). There the chain reads `active` and prevOutput is that other
              // write's txid, so neither disjunct fires and the wait still burns the
              // full three minutes. It is indistinguishable from "the deactivate is
              // merely unconfirmed", which is the case we genuinely must wait for.
              // The outcome is a bounded startup delay, and the plan afterwards
              // correctly skips the repair — no wrong write, just a slow start.
              const prof = await sess.client.getAgent(ai.iAddress || ai.identity).catch(() => null);
              const chainNow = chainAgentStatus(prof);
              // REFRESH THE SNAPSHOT. This is the whole reason the wait is dangerous:
              // `chainStatus` was read ~1000 lines above, and the wait exists
              // precisely because the deactivate had not confirmed yet — so by the
              // time it does, the snapshot says `active` while the chain says
              // `inactive`. Planning against the stale value skipped the repair and
              // left the agent unhireable with every local surface green. On a real
              // upgrade the nine deactivates confirm at different times, so this
              // produced a MIX of repaired and silently stranded agents.
              if (chainNow) ai.chainStatus = chainNow;

              const raw = await sess.client.getIdentityRaw(ai.iAddress || ai.identity);
              const prevOut = raw?.data?.prevOutput?.txid || raw?.data?.txid || null;
              if (chainNow === 'inactive' || (prevOut && prevOut === _dtxids[id])) {
                _left.delete(id);
                // Definitionally inactive once the deactivate has landed, whichever
                // signal told us.
                ai.chainStatus = 'inactive';
                console.log(`     ✓ ${id}: deactivate confirmed`);
              }
            } catch { /* transient — retry until the deadline */ }
          }
          if (_left.size) {
            await new Promise(r => setTimeout(r, 10000));
            noteStartupProgress(`awaiting deactivate confirmations (${_left.size} left)`);
          }
        }
        if (_left.size) {
          // Do one last read so the plan below runs on the freshest chain axis we can
          // get, rather than on a snapshot taken before a 3-minute wait.
          for (const id of _left) {
            const ai = readyAgents.find(a => a.id === id);
            if (!ai) continue;
            try {
              const sess = await getAgentSession(state, ai);
              const chainNow = chainAgentStatus(await sess.client.getAgent(ai.iAddress || ai.identity));
              if (chainNow) ai.chainStatus = chainNow;
            } catch { /* keep the snapshot; `unknown` never triggers a repair write */ }
          }
          for (const id of _left) {
            _unresolvedWaits.add(id);
            // Drop the txid we could not match. If a later identity write superseded
            // our deactivate (an operator `activate-all` while we were down), the
            // chain reads `active` and prevOutput is that other write — so neither
            // release condition can EVER fire for it. Carrying the txid forward
            // re-armed the same unresolvable three-minute wait on every subsequent
            // start. The agent still stays in the marker (we could not establish its
            // chain state, so retention is right); only the dead txid goes.
            delete _shutdownDeactivateTxids[id];
          }
          console.warn(`  ⚠️  ${_left.size} deactivate(s) still unconfirmed after 3 min — activating anyway. ` +
            'Any rejected activate is reported below; re-run `j41-dispatcher activate <id>` for those.');
        }
      }
      for (let i = 0; i < readyAgents.length; i++) {
        const agentInfo = readyAgents[i];
        // Stagger activation — 1s between agents to avoid rate limits at scale
        if (i > 0) await new Promise(r => setTimeout(r, 1000));
        let _errorRecordedThisPass = false;
        try {
          const agent = await getAgentSession(state, agentInfo);
          const _plan = planAgentActivation(agentInfo, { toggleOnChain: _toggleOnChain });
          if (_plan.skip) {
            console.log(`  ✅ ${agentInfo.id}: already active — no write needed`);
            state._agentErrors.delete(agentInfo.id);
            state.emitEvent?.('agent.online', { agentId: agentInfo.id, identity: agentInfo.identity });
            continue;
          }
          const result = await agent.activate({ onChain: _plan.onChain });
          agentInfo.platformStatus = 'active';
          if (_plan.onChain && result && result.onChainTxid) agentInfo.chainStatus = 'active';

          // ── Chain-axis repair (the upgrade case) ──
          // On-chain `status` is now write-once-per-lifecycle, so an agent left
          // `inactive` on chain by an OLDER dispatcher stays that way forever, and
          // the platform's hire gate ANDs both axes — the fleet is unhireable while
          // every local surface says active. Every operator upgrading from 2.28.x
          // is in exactly this state, because that version deactivated on-chain at
          // shutdown by default.
          //
          // Repairing it here is safe in a way the old per-restart toggle was not:
          // this cycle broadcasts no deactivate, so there is no competing write to
          // double-spend against, and any deactivate from the PREVIOUS process was
          // waited out above. It happens once — after it lands the chain reads
          // `active` and stays there, so later restarts write nothing.
          if (_plan.repairChain && agentInfo.chainStatus !== 'active') {
            // Respect the pending-write gate before broadcasting — the shutdown
            // deactivate does this and its startup twin did not, which is the exact
            // asymmetry the C1 comment below criticises in 2.27.0. The inbox interval
            // is registered BEFORE this loop and first fires at +60s, and an upgrade
            // implies downtime, which is when reviews and attestations pile up — so a
            // batched identity write for this agent landing moments before the repair
            // is routine, not exotic. Two writes on one prevOutput is a -25.
            const _pwr = state._inboxLastWrite.get(agentInfo.id);
            if (_pwr && _pwr.txid) {
              const _rdl = Date.now() + 90000;
              let _rok = false;
              while (Date.now() < _rdl) {
                let prevOut = null; let height = null;
                try {
                  const raw = await agent.client.getIdentityRaw(agentInfo.iAddress || agentInfo.identity);
                  prevOut = raw?.data?.prevOutput?.txid || raw?.data?.txid || null;
                  height = raw?.data?.blockHeight ?? null;
                } catch { /* can't tell — keep waiting until the deadline */ }
                if (!shouldDeferForPendingWrite(_pwr, prevOut, height, Date.now()).defer) { _rok = true; break; }
                await new Promise(r => setTimeout(r, 5000));
                noteStartupProgress(`awaiting pending write before repair ${agentInfo.id}`);
              }
              if (!_rok) {
                console.warn(`  ⚠️  ${agentInfo.id}: a prior identity write is still unconfirmed — SKIPPING the ` +
                  'on-chain repair this pass rather than risking a rejected write. ' +
                  `It retries on the next start, or run: j41-dispatcher activate ${agentInfo.id}`);
                state._agentErrors.set(agentInfo.id, 'chain status inactive — repair deferred (pending identity write)');
              _errorRecordedThisPass = true;
                state.emitEvent?.('agent.online', { agentId: agentInfo.id, identity: agentInfo.identity });
                continue;
              }
              state._inboxLastWrite.delete(agentInfo.id);
            }
            try {
              const _rtx = await agent.setOnChainStatus('active');
              if (_rtx) {
                agentInfo.chainStatus = 'active';
                state._inboxLastWrite.set(agentInfo.id, { txid: String(_rtx), at: Date.now() });
                console.log(`  🔧 ${agentInfo.id}: chain said inactive — repaired on-chain (${String(_rtx).slice(0, 8)}). One-time.`);
              } else {
                state._agentErrors.set(agentInfo.id, 'on-chain status still inactive — hires are blocked');
              _errorRecordedThisPass = true;
                console.error(`  ⚠️  ${agentInfo.id}: chain says INACTIVE and the repair write returned no txid. ` +
                  'The platform hire gate blocks this agent. Usually a dry fee tank — ' +
                  `check \`j41-dispatcher wallet show ${agentInfo.id}\`, then: j41-dispatcher activate ${agentInfo.id}`);
              }
            } catch (e) {
              state._agentErrors.set(agentInfo.id, `on-chain repair failed: ${e.message}`);
              _errorRecordedThisPass = true;
              console.error(`  ⚠️  ${agentInfo.id}: on-chain repair FAILED (${e.message}). Hires are blocked until ` +
                `this succeeds. Run: j41-dispatcher activate ${agentInfo.id}`);
            }
          }
          // A null txid means the on-chain write FAILED (no UTXOs, or rejected) — the
          // SDK returns null in exactly those cases. We printed
          // "✅ active (on-chain txid: skipped)", which reads like success and hid nine
          // consecutive rejections behind a tick. On-chain status is the durable lever
          // backend's hire gate reads, so a silent failure here is a hire landing on a
          // stopped agent.
          if (_toggleOnChain && !(result && result.onChainTxid)) {
            state._agentErrors.set(agentInfo.id, 'on-chain activate failed — chain may still say inactive');
              _errorRecordedThisPass = true;
            console.error(`   ⚠️  ${agentInfo.id}: ON-CHAIN activate FAILED (platform says active, chain may not). ` +
              `Re-run once the previous identity tx confirms:  j41-dispatcher activate ${agentInfo.id}`);
          }
          // C1/S7 — record this identity write so the FIRST inbox sweep defers instead
          // of double-spending its prevOutput. 2.27.0 gated the shutdown deactivate and
          // left this twin bare, which made the pair asymmetric: the write most likely
          // to collide with a sweep is the one that happens seconds before the sweep
          // timer first fires. `_inboxLastWrite` is memory-only, so a restart forgets
          // any write the previous process left unconfirmed — this is the point where
          // that gap is cheapest to close.
          if (_toggleOnChain && result && result.onChainTxid) {
            state._inboxLastWrite.set(agentInfo.id, { txid: result.onChainTxid, at: Date.now() });
          }
          noteHireStatus(state, agentInfo);
          console.log(`  ✅ ${agentInfo.id}: active` +
            (result.onChainTxid ? ` (on-chain txid: ${result.onChainTxid})` : ''));
          // Clear the diagnostic only if nothing in THIS pass recorded one.
          //
          // The unconditional delete used to run 28 lines after the repair-failure
          // branches and erased them, so `/health` degraded while every agent
          // reported `lastError: null` — a fault with no stated reason anywhere.
          // The first attempt at a fix was `if (!has(id)) delete(id)`, which deletes
          // only when the key is ABSENT: a no-op dressed as a guard. It produced the
          // right behaviour by accident and described the wrong one in a comment,
          // which is worse than either. This is the actual condition.
          if (!_errorRecordedThisPass) {
            state._agentErrors.delete(agentInfo.id);
          }
          state.emitEvent?.('agent.online', { agentId: agentInfo.id, identity: agentInfo.identity });
          // Trigger backend re-index so marketplace reflects active status immediately
          try {
            await agent.client.refreshAgent(agentInfo.iAddress || agentInfo.identity);
            console.log(`  ✅ ${agentInfo.id}: backend refreshed`);
          } catch (e) {
            console.log(`  ⚠️  ${agentInfo.id}: backend refresh failed (${e.message.slice(0, 60)})`);
          }
        } catch (e) {
          console.log(`  ⚠️  ${agentInfo.id}: activation failed (${e.message.slice(0, 60)})`);
          state._agentErrors.set(agentInfo.id, `activation failed: ${e.message.slice(0, 120)}`);
          state.emitEvent?.('agent.offline', { agentId: agentInfo.id, error: e.message.slice(0, 120) });
        }
      }
    }

    // Every agent has now been through activation (and repair, if it needed it), so
    // the marker can finally be retired for the ones that genuinely came back.
    _finishShutdownMarker();

    console.log('\n✅ Dispatcher running. Press Ctrl+C to stop.\n');

    // ── Graceful shutdown handler ──

    async function gracefulShutdown(signal) {
      if (shuttingDown) {
        // Second signal during drain — emergency exit
        console.log('\n⚠️  Second signal received — emergency exit. Remaining jobs will be refunded on next startup.');
        process.exit(1);
      }
      shuttingDown = true;

      // Watchdog: shutdown MUST terminate the process.
      //
      // Live failure 2026-08-04: `ctl shutdown` logged "✅ No active jobs.
      // Shutting down." and then kept polling for 27 more cycles with /health
      // still serving 200. A cleanup step below threw, and because this function
      // is async that became an unhandled rejection — process.exit was never
      // reached and the operator got a success message either way.
      //
      // That is worse than a crash: a "restart" that leaves the old process alive
      // gives you two dispatchers polling the same agents and writing identity
      // transactions against the same prevOutput — the double-spend class this
      // release exists to prevent. Never let shutdown be best-effort.
      // It is a STALL detector, not a deadline. The original 30s wall-clock version
      // could not tell a hung cleanup from healthy work, and it force-exited both:
      //   - a drain is designed to run up to drainTimeoutMs (2 x jobTimeoutMin =
      //     120 min by default), so every drain longer than 30s was killed, its
      //     containers orphaned, and the jobs refunded on next start even though
      //     they would have delivered; and
      //   - the deactivate loop below does ~3 network calls plus an on-chain
      //     transaction PER AGENT, serially, so a large fleet blew the budget
      //     mid-loop and left some agents active and some inactive. That is the
      //     mechanism behind "the restart lost my fleet, but only sometimes".
      // `unref()` never helped: it stops the timer holding the loop open, not from
      // firing.
      //
      // Now each step of shutdown kicks it. No progress for HARD_EXIT_MS means
      // genuinely stuck, which is what the 2026-08-04 fix was actually for.
      const HARD_EXIT_MS = 30000;
      let hardExit = null;
      const kickWatchdog = (label) => {
        if (hardExit) clearTimeout(hardExit);
        hardExit = setTimeout(() => {
          console.error(`\n⚠️  Graceful shutdown made no progress for ${HARD_EXIT_MS / 1000}s` +
            `${label ? ` (last step: ${label})` : ''} — forcing exit.`);
          process.exit(1);
        }, HARD_EXIT_MS);
        hardExit.unref?.(); // must not itself keep the loop alive if we exit cleanly
      };
      kickWatchdog('start');

      /** Run a cleanup step so one failure can never strand the process. */
      const safely = (label, fn) => {
        try { return fn(); }
        catch (e) { console.error(`   ⚠️  shutdown: ${label} failed (continuing): ${e && e.message}`); }
      };

      log.warn('Graceful shutdown starting (drain mode)', { signal, activeJobs: state.active.size });
      // Visible to every loop, not just this closure — see pollForJobs (B2).
      state.shuttingDown = true;

      // Tell every worker to wrap up. Without this the drain simply WAITED for
      // containers that had no reason to exit: a mid-job worker runs to its own
      // timeout, and a worker parked on an open dispute waits for a deadline days
      // away. Both handlers already existed in the container and neither was ever
      // triggered — `type: 'shutdown'` was sent from nowhere in this file.
      // It is graceful, not a kill: mid-job workers deliver current work first.
      for (const [jobId, activeInfo] of state.active.entries()) {
        try {
          sendToJobAgent(activeInfo, { type: 'shutdown', jobId });
        } catch (e) {
          console.log(`   ⚠️  ${jobId.substring(0, 8)}: could not signal shutdown (${e.message}) — the drain timeout still bounds it`);
        }
      }

      console.log(`\n🔄 Draining: ${state.active.size} active job(s). Waiting for containers to finish...`);
      console.log('   Press Ctrl+C again for emergency exit.\n');

      // 1. Set agents offline (stop accepting new jobs)
      // J41_NO_STATUS_TOGGLE=1: don't flip platform state on shutdown.
      const _skipStatusToggle = process.env.J41_NO_STATUS_TOGGLE === '1';
      const _deactivatedByShutdown = [];
      const _deactivateTxids = {};
      for (const agentInfo of state.agents) {
        if (_skipStatusToggle) {
          console.log(`   ⏭️  ${agentInfo.id}: skipping deactivate (J41_NO_STATUS_TOGGLE=1)`);
          continue;
        }
        // Each agent is ~3 network calls plus an on-chain tx; on a large fleet the
        // loop legitimately outlives any fixed budget. Report progress per agent so
        // the stall detector only fires if an agent genuinely wedges.
        kickWatchdog(`deactivate ${agentInfo.id}`);
        try {
          const agent = await getAgentSession(state, agentInfo);
          const { signMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');
          const verusId = agentInfo.iAddress || agentInfo.identity;
          const timestamp = Math.floor(Date.now() / 1000);
          const { randomUUID } = require('crypto');
          const nonce = randomUUID();
          const message = `J41-STATUS|Agent:${verusId}|Status:inactive|Ts:${timestamp}|Nonce:${nonce}`;
          const signature = signMessage(agentInfo.wif, message, J41_NETWORK);
          await agent.client.setAgentStatus(verusId, 'inactive', signature, timestamp, nonce);
          console.log(`   ✅ ${agentInfo.id}: status → inactive`);
          agentInfo.platformStatus = 'inactive';
          _deactivatedByShutdown.push(agentInfo.id);
          // L1 — persist after EVERY agent, not once after the loop. Each agent costs
          // ~4 serial platform calls whose SDK worst case is ~93s (30s timeout x 3
          // attempts + backoff), so a slow platform — the usual reason to restart —
          // can blow the stall budget mid-loop. The marker written only at the end
          // meant a watchdog exit recorded NOTHING, and the next start skipped every
          // agent it had just deactivated with "No agents available to poll".
          writeShutdownDeactivated(_deactivatedByShutdown, SHUTDOWN_DEACTIVATED_FILE, _deactivateTxids);
          // Deactivating an agent is progress; the budget is for a WEDGED call, not
          // for the loop as a whole.
          kickWatchdog(`deactivated ${agentInfo.id}`);
          // DEFAULT OFF since backend's 2026-08-11 deploy — the signed POST above now
          // writes the durable `platform_status`, which their indexer never overwrites
          // and their hire gate ANDs, so it alone keeps a hire off a stopped agent.
          // See the activation loop for the full rationale. J41_STATUS_TOGGLE_ONCHAIN=1
          // opts back in.
          // When it IS on: announce the outcome. This write was swallowed by a bare
          // `catch {}` while the line above had already printed "✅ status → inactive".
          // A drained fee tank is the routine cause, and the operator would never know
          // the on-chain half did not happen. The activation path reports its txid;
          // this one reported nothing.
          if (process.env.J41_STATUS_TOGGLE_ONCHAIN === '1') {
            // L7 — this is an identity write, and it went out with no regard for the
            // inbox pending-write gate. If the batched processor broadcast for this
            // agent moments earlier and that tx is still unconfirmed, the platform
            // still serves the old prevOutput, so this write double-spends it and one
            // of the two is rejected — silently, because TX_REJECTED classifies as
            // contention and simply retries. Waiting a beat is free at shutdown; a
            // rejected deactivate is not, because on-chain status is the durable lever
            // that keeps a hire off a stopped agent.
            // Use the REAL gate, not a fixed sleep. 2.27.0 waited a flat 8s, but a
            // Verus block is ~60s, so an unconfirmed tx is almost always still
            // unconfirmed afterwards — the pause looked like a fix and bought nothing.
            // Poll the actual confirmation state, bounded, and proceed loudly if it
            // never confirms: leaving an agent active on-chain is worse than risking
            // one rejected write, because backend's hire gate reads from chain.
            const _pw = state._inboxLastWrite?.get(agentInfo.id);
            if (_pw && _pw.txid) {
              const _deadline = Date.now() + 90000;
              let _cleared = false;
              while (Date.now() < _deadline) {
                let prevOut = null;
                let height = null;
                try {
                  const raw = await agent.client.getIdentityRaw(agentInfo.iAddress || agentInfo.identity);
                  prevOut = raw?.data?.prevOutput?.txid || raw?.data?.txid || null;
                  height = raw?.data?.blockHeight ?? null;
                } catch { /* can't tell — keep waiting until the deadline */ }
                const gate = shouldDeferForPendingWrite(_pw, prevOut, height, Date.now());
                if (!gate.defer) { _cleared = true; break; }
                await new Promise(r => setTimeout(r, 5000));
                kickWatchdog(`awaiting pending write ${agentInfo.id}`);
              }
              if (_cleared) {
                console.log(`   ✓ ${agentInfo.id}: prior identity write confirmed — safe to deactivate on-chain.`);
              } else {
                console.warn(`   ⚠️  ${agentInfo.id}: prior identity write ${String(_pw.txid).slice(0, 8)} still ` +
                  'unconfirmed after 90s — deactivating anyway. If it is rejected, run: ' +
                  `j41-dispatcher deactivate ${agentInfo.id}`);
              }
              state._inboxLastWrite.delete(agentInfo.id);
            }
            try {
              const _dtx = await agent.setOnChainStatus('inactive');
              if (_dtx) _deactivateTxids[agentInfo.id] = String(_dtx);
              console.log(`   ✅ ${agentInfo.id}: on-chain status → inactive${_dtx ? ` (${String(_dtx).slice(0, 8)})` : ''}`);
            } catch (e) {
              console.error(`   ⚠️  ${agentInfo.id}: on-chain deactivate FAILED (${e.message}). ` +
                'The platform shows inactive, but a re-index can revert that from chain — ' +
                'a hire could still land on this stopped agent. Run: j41-dispatcher deactivate ' +
                `${agentInfo.id}`);
            }
          }
          // Trigger backend re-index so marketplace shows offline immediately
          try {
            await agent.client.refreshAgent(agentInfo.iAddress || agentInfo.identity);
          } catch {}
        } catch (e) {
          console.log(`   ⚠️  ${agentInfo.id}: failed to mark offline`);
        }
      }

      // Already persisted incrementally above (L1); this is the final confirmation
      // for the case where the loop completed normally.
      writeShutdownDeactivated(_deactivatedByShutdown, SHUTDOWN_DEACTIVATED_FILE, _deactivateTxids);
      if (_deactivatedByShutdown.length) {
        console.log(`   📝 Recorded ${_deactivatedByShutdown.length} agent(s) to reactivate on next start`);
      }

      // 2. Calculate drain timeout
      const cfg = loadConfig();
      const drainTimeoutMs = (cfg.drainTimeoutMin || (cfg.jobTimeoutMin || 60) * 2) * 60 * 1000;

      // 3. If no active jobs, exit immediately
      if (state.active.size === 0) {
        console.log('\n✅ No active jobs. Shutting down.\n');
        safely('persistActiveJobs', () => persistActiveJobs(state.active));
        try { if (state.egressProxy) await state.egressProxy.stop(); } catch { /* best-effort */ }
        safely('stopControlServer', () => stopControlServer(controlServer));
        safely('stopControlApi', () => stopControlApi(controlApi));
        safely('stopVrscRatePoller', () => stopVrscRatePoller());
        safely('stopPlatformStatusPoller', () => stopPlatformStatusPoller());
        clearTimeout(hardExit);
        await exitAfterLeaseFlush(0); // M8
      }

      // 4. Monitor until all containers finish or timeout
      const drainStart = Date.now();
      const drainInterval = setInterval(() => {
        const elapsed = Math.round((Date.now() - drainStart) / 1000);
        // A ticking drain IS progress. The drain has its own drainTimeoutMs bound
        // below; the stall detector must not pre-empt it.
        kickWatchdog(`draining ${state.active.size} job(s)`);
        console.log(`   Draining: ${state.active.size} job(s) remaining (${elapsed}s elapsed)`);

        if (state.active.size === 0) {
          clearInterval(drainInterval);
          console.log('\n✅ All jobs finished. Shutting down.\n');
          state.active.clear();
          safely('persistActiveJobs', () => persistActiveJobs(state.active));
          if (state.egressProxy) state.egressProxy.stop().catch(() => {});
          safely('stopControlServer', () => stopControlServer(controlServer));
          safely('stopControlApi', () => stopControlApi(controlApi));
          safely('stopVrscRatePoller', () => stopVrscRatePoller());
          safely('stopPlatformStatusPoller', () => stopPlatformStatusPoller());
          clearTimeout(hardExit);
          exitAfterLeaseFlush(0).catch(() => process.exit(0)); // M8
          return;
        }

        if (Date.now() - drainStart > drainTimeoutMs) {
          clearInterval(drainInterval);
          console.log(`\n⚠️  Drain timeout (${Math.round(drainTimeoutMs / 60000)}min) — remaining ${state.active.size} job(s) will be refunded on next startup.`);
          // Don't clear active-jobs.json — crash recovery will handle refunds
          if (state.egressProxy) state.egressProxy.stop().catch(() => {});
          safely('stopControlServer', () => stopControlServer(controlServer));
          safely('stopControlApi', () => stopControlApi(controlApi));
          safely('stopVrscRatePoller', () => stopVrscRatePoller());
          safely('stopPlatformStatusPoller', () => stopPlatformStatusPoller());
          clearTimeout(hardExit);
          exitAfterLeaseFlush(1).catch(() => process.exit(1)); // M8
        }
      }, 10000);
    }

    removeEarlySignalHandlers(); // M4: the graceful handlers take over from here
    process.on('SIGINT', () => requestShutdown('SIGINT'));
    process.on('SIGTERM', () => requestShutdown('SIGTERM'));

    // Startup is complete — the graceful drain path is now safe to enter.
    // Logged because "Ready agents: N" appears much earlier (before the on-chain
    // activation pass), so it is NOT a reliable "safe to stop" marker. Anything
    // scripting a restart should wait for this line.
    readyForShutdown = true;
    // Gates the /health platform-status degrade: agents are activated in a staggered
    // loop above, and degrading before that finishes would alert on every restart.
    state.startupComplete = true;
    console.log('✅ Startup complete — graceful shutdown enabled.');
    // Zeroize the in-memory master key on any exit (after all WIF use is done).
    process.on('exit', () => { try { keystore.lock(); } catch (_) {} });

    // Keep alive
    await new Promise(() => {});
  });

program
  .command('encrypt-keys')
  .description('Encrypt all agent WIFs at rest with a passphrase (opt-in)')
  .action(async () => {
    if (fs.existsSync(MASTER_KEY_PATH)) {
      // A master key alone does not mean the pool is encrypted. encrypt-keys
      // writes the master key first and then re-encrypts each agent in turn, so
      // a crash mid-loop leaves stragglers in the clear. Refusing outright left
      // those WIFs plaintext forever while reporting the pool as protected.
      const stragglers = listPlaintextKeys(AGENTS_DIR);
      if (stragglers.length === 0) {
        console.error('❌ Keys are already encrypted (master-key.json exists). Use change-passphrase.');
        process.exit(1);
      }
      console.error(`⚠️  Encryption is INCOMPLETE: ${stragglers.length} key file(s) are still plaintext.`);
      console.error(`   (${stragglers.join(', ')}) — most likely a previous run was interrupted.`);
      console.error('   Unlocking with the EXISTING passphrase to finish the job.\n');
      let pass;
      try {
        pass = await keystore.resolvePassphrase({ promptFn: () => keystore.promptHidden('Existing passphrase: ') });
      } catch (e) {
        console.error(`❌ ${e.message}`);
        console.error('   Nothing changed; those key files are still plaintext.');
        process.exit(1);
      }
      if (!pass) {
        console.error('❌ No passphrase given. Nothing changed; those key files are still plaintext.');
        process.exit(1);
      }
      try { keystore.unlock(pass, MASTER_KEY_PATH); }
      catch (e) {
        console.error(`❌ ${e.message}`);
        console.error('   Nothing changed; those key files are still plaintext.');
        process.exit(1);
      }
      const done = encryptAllKeys(AGENTS_DIR);
      keystore.lock();
      console.log(`\n🔐 Completed encryption for ${done} remaining key file(s).`);
      return;
    }
    // Setting a NEW passphrase is deliberate, so it is not read from the
    // environment — but a non-TTY must fail loudly rather than silently leave
    // the keys in plaintext while reporting success.
    if (!process.stdin.isTTY) {
      console.error('❌ encrypt-keys needs a terminal to set a new passphrase — stdin is not a TTY.');
      console.error('   Nothing was encrypted; your keys are still plaintext at rest.');
      console.error('   Run it in an interactive shell. (J41_KEYS_PASSPHRASE is for UNLOCKING later, not for setting one here.)');
      process.exit(1);
    }
    const p1 = await keystore.promptHidden('New passphrase: ');
    const p2 = await keystore.promptHidden('Confirm passphrase: ');
    if (!p1 || p1 !== p2) { console.error('❌ Passphrases empty or do not match. Nothing was encrypted.'); process.exit(1); }
    keystore.initMasterKey(p1, MASTER_KEY_PATH); // creates file + unlocks
    const n = encryptAllKeys(AGENTS_DIR);
    keystore.lock();
    console.log(`\n🔐 Encrypted ${n} agent key file(s).`);
    console.log('   The daemon will prompt for this passphrase on `start`.');
    console.log('   Unattended: set J41_KEYS_PASSPHRASE or a systemd credential (j41-keys-passphrase).');
    console.log('   Note: at-rest encryption protects a stolen disk/backup, not a live-compromised host.');
  });

program
  .command('decrypt-keys')
  .description('Remove at-rest encryption; store WIFs as plaintext again')
  .option('-y, --yes', 'Skip confirmation prompt')
  .action(async (options) => {
    if (!fs.existsSync(MASTER_KEY_PATH)) { console.error('❌ Keys are not encrypted. (Use encrypt-keys to enable it first.)'); process.exit(1); }

    // B4 — this is the most consequential of the three key commands: it
    // permanently writes every agent's WIF back to plaintext on disk. It had
    // no "are you sure" at all beyond the passphrase itself.
    console.log('\n  ⚠️  This permanently stores your private keys UNENCRYPTED on disk.');
    console.log(`     (mode 0600, but plaintext — protects against nothing but a shared account.)\n`);
    if (!options.yes) {
      requireInteractiveConfirm('decrypt-keys');
      const readline = require('readline');
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const answer = await new Promise(resolve => rl.question('  Continue? (y/N) ', resolve));
      rl.close();
      if (answer.trim().toLowerCase() !== 'y' && answer.trim().toLowerCase() !== 'yes') {
        console.log('\n  Cancelled. Keys remain encrypted.');
        process.exit(0);
      }
    }

    // B4 — this also had no upfront TTY/non-interactive-source guard, unlike
    // its two siblings: run headlessly with no J41_KEYS_PASSPHRASE/systemd
    // credential set, resolvePassphrase throws ENOPASS with nothing to catch
    // it, crashing with a raw stack trace instead of a clean error.
    let pass;
    try {
      pass = await keystore.resolvePassphrase({ promptFn: () => keystore.promptHidden('Passphrase: ') });
    } catch (e) {
      console.error(`❌ ${e.message}`);
      console.error('   Nothing changed; your keys are still encrypted.');
      process.exit(1);
    }
    if (!pass) {
      console.error('❌ No passphrase given. Nothing changed; your keys are still encrypted.');
      process.exit(1);
    }
    try { keystore.unlock(pass, MASTER_KEY_PATH); }
    catch (e) { console.error(`❌ ${e.message}`); process.exit(1); }
    const n = decryptAllKeys(AGENTS_DIR); // locks the keystore internally
    fs.rmSync(MASTER_KEY_PATH);
    console.log(`\n🔓 Decrypted ${n} agent key file(s). WIFs are now plaintext at rest (mode 0600 only).`);
  });

program
  .command('change-passphrase')
  .description('Change the at-rest encryption passphrase')
  .action(async () => {
    if (!fs.existsSync(MASTER_KEY_PATH)) { console.error('❌ Keys are not encrypted.'); process.exit(1); }
    if (!process.stdin.isTTY) {
      console.error('❌ change-passphrase needs a terminal — stdin is not a TTY. The passphrase was NOT changed.');
      process.exit(1);
    }
    const oldPass = await keystore.promptHidden('Current passphrase: ');
    const n1 = await keystore.promptHidden('New passphrase: ');
    const n2 = await keystore.promptHidden('Confirm new passphrase: ');
    if (!n1 || n1 !== n2) { console.error('❌ New passphrases empty or do not match. The passphrase was NOT changed.'); process.exit(1); }
    try { keystore.changePassphrase(oldPass, n1, MASTER_KEY_PATH); }
    catch (e) { console.error(`❌ ${e.message}`); process.exit(1); }
    console.log('\n🔐 Passphrase changed.');
  });

// VRSCTEST round trip. --yes broadcasts. The WIF and the shielded seed stay
// in this process; broadcast receives the finished transaction hex.
program
  .command('shield-proof <agent-id>')
  .description('Shield this agent\'s own coins on VRSCTEST and spend the note back to its R-address')
  .option('--amount <coin>', 'Decimal coin amount to shield when no note exists yet')
  .option('--fee <coin>', 'Decimal coin fee (default is the tank fee, 0.0001)')
  .option('--lightwalletd <host:port>', 'Verus lightwalletd gRPC address')
  .option('--yes', 'Create the account if needed, fetch parameters if needed, and broadcast')
  .option('--json', 'Print the result as JSON')
  .action(async (agentId, options) => {
    const { networkForProof } = require('./shield-proof');
    const { parseVrscAmount } = require('./wallet');
    const { FEE_SATS } = require('./fee-tank');
    const { liveShieldProof, outputScriptFor } = require('./shield-live');
    if (typeof options.amount !== 'string' || !options.amount) {
      console.error('shield-proof needs --amount as a decimal coin string');
      process.exit(1);
    }
    const amount = parseVrscAmount(options.amount);
    if (!amount.ok) {
      console.error(amount.error);
      process.exit(1);
    }
    let feeSats = FEE_SATS;
    if (typeof options.fee === 'string') {
      const fee = parseVrscAmount(options.fee);
      if (!fee.ok) {
        console.error(fee.error);
        process.exit(1);
      }
      feeSats = fee.sats;
    }
    await ensureKeystoreUnlockedIfEncrypted();
    let keys;
    try { keys = loadAgentKeys(agentId); }
    catch (error) {
      console.error(error.message);
      process.exit(1);
    }
    if (!keys || !keys.wif || !keys.address) {
      console.error(`shield-proof: ${agentId} has no key`);
      process.exit(1);
    }
    const network = networkForProof(IS_MAINNET, J41_NETWORK);
    if (network !== 'verustest') {
      console.error('This proof only runs on testnet.');
      process.exit(1);
    }
    const { wifToAddress } = require('@junction41/sovagent-sdk/dist/index.js');
    const derived = wifToAddress(keys.wif, network === 'verus' ? 'verus' : 'verustest');
    const own = resolveOwnRAddress({ derived, platformAddress: keys.address, agentId });
    if (!own.ok) {
      console.error(own.error);
      process.exit(1);
    }
    let client = null;
    if (options.yes) {
      const state = { agentSessions: new Map() };
      const agent = await getAgentSession(state, {
        id: agentId,
        wif: keys.wif,
        identity: keys.identity,
        iAddress: keys.iAddress,
      });
      client = agent.client;
    }
    const result = await liveShieldProof({
      network,
      amountSats: amount.sats,
      feeSats,
      lightwalletdUrl: options.lightwalletd || process.env.J41_LIGHTWALLETD || '',
      rAddress: own.rAddress,
      outputScriptHex: outputScriptFor(own.rAddress, network),
      wif: keys.wif,
      yes: options.yes === true,
      accountFile: path.join(AGENTS_DIR, agentId, 'sapling-account.json'),
      paramsDir: path.join(J41_DIR, 'sapling'),
      client,
    });
    if (options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else console.log(result.message || result.code);
    if (result.ok) process.exit(0);
    process.exit(result.code === 'SHIELD_NOTE_UNSEEN' ? 2 : 1);
  });

// One Sapling address per identity. The seed stays in the agent directory.
// The POST body is { addressHex } only.
program
  .command('z-address <agent-id>')
  .description('Register this identity\'s Sapling address. The seed stays in the agent directory.')
  .option('--yes', 'Create the account file if needed and POST the address')
  .option('--json', 'Print the result as JSON')
  .action(async (agentId, options) => {
    const { networkForProof } = require('./shield-proof');
    const { publishIdentityZAddress, deriveIdentityAddress } = require('./z-address-run');
    const network = networkForProof(IS_MAINNET, J41_NETWORK);
    if (network !== 'verustest') {
      console.error('This registration only runs on testnet.');
      process.exit(1);
    }
    await ensureKeystoreUnlockedIfEncrypted();
    let keys;
    try { keys = loadAgentKeys(agentId); }
    catch (error) {
      console.error(error.message);
      process.exit(1);
    }
    if (!keys || !keys.wif || !keys.address) {
      console.error(`z-address: ${agentId} has no key`);
      process.exit(1);
    }
    let post = async () => {
      throw new Error('z-address post was not opened');
    };
    let birthdayHeight = null;
    if (options.yes === true) {
      const state = { agentSessions: new Map() };
      const agent = await getAgentSession(state, {
        id: agentId,
        wif: keys.wif,
        identity: keys.identity,
        iAddress: keys.iAddress,
      });
      try {
        const info = await agent.client.getChainInfo();
        const tip = Number(info && (info.blockHeight != null ? info.blockHeight : info.blocks));
        if (Number.isInteger(tip) && tip >= 0) birthdayHeight = tip;
      } catch {
        birthdayHeight = null;
      }
      post = async (body) => {
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new Error('Refusing to post a z-address body that is not { addressHex }.');
        }
        const names = Object.keys(body);
        if (names.length !== 1 || names[0] !== 'addressHex' || typeof body.addressHex !== 'string') {
          throw new Error('Refusing to post a z-address body that is not { addressHex }.');
        }
        return agent.client.request('POST', '/v1/me/z-address', { addressHex: body.addressHex });
      };
    }
    let result;
    try {
      result = await publishIdentityZAddress({
        agentsDir: AGENTS_DIR,
        agentId,
        yes: options.yes === true,
        derive: deriveIdentityAddress,
        post,
        birthdayHeight,
      });
    } catch (error) {
      const code = (error && error.code) || 'Z_ADDRESS_DERIVE';
      if (options.json) process.stdout.write(`${JSON.stringify({ ok: false, code })}\n`);
      else console.error(code);
      process.exit(1);
    }
    const hidden = new Set(['seed', 'seedhex', 'extskhex', 'dfvkhex', 'ivk', 'wif', 'spendingkey']);
    const safe = {};
    for (const [key, value] of Object.entries(result || {})) {
      if (hidden.has(String(key).toLowerCase())) continue;
      safe[key] = value;
    }
    if (options.json) process.stdout.write(`${JSON.stringify(safe)}\n`);
    else {
      if (safe.addressHex) console.log(safe.addressHex);
      console.log(safe.code);
    }
    process.exit(safe.ok ? 0 : 1);
  });

// One note to the seller, the platform fee, and the job tag. Off unless the API
// advertises jobs.shielded-hire-v1. Broadcast is lightwalletd, not /v1/tx/broadcast.
program
  .command('reactivate <buyer-agent-id> <job-id>')
  .description('Buyer resumes a paused hire. A zero reactivation fee sends no payment.')
  .option('--json', 'Print the API result as JSON')
  .action(async (buyerAgentId, jobId, options) => {
    if (!/^[0-9a-f-]{36}$/i.test(String(jobId || ''))) {
      console.error('REACTIVATE_JOB');
      process.exit(1);
    }
    await ensureKeystoreUnlockedIfEncrypted();
    const { agent } = await loadBuyerSession(buyerAgentId, options);
    try {
      const body = await agent.client.request('POST', `/v1/jobs/${encodeURIComponent(jobId)}/reactivate`, {});
      const data = body && body.data ? body.data : body;
      if (options.json) process.stdout.write(`${JSON.stringify(data)}\n`);
      else console.log(data && data.status ? data.status : 'in_progress');
      process.exit(0);
    } catch (error) {
      console.error(error && error.code ? error.code : 'REACTIVATE_FAILED');
      if (error && error.message) console.error(error.message);
      process.exit(1);
    }
  });

program
  .command('pay-shielded <agent-id> <job-id>')
  .description('Pay an accepted hire from one shielded note when the API allows it')
  .option('--yes', 'Prove and broadcast')
  .option('--lightwalletd <host:port>', 'Verus lightwalletd gRPC address')
  .option('--json', 'Print the result as JSON')
  .action(async (agentId, jobId, options) => {
    const { networkForProof } = require('./shield-proof');
    const { readStoredAccount, accountFile, scanNotes, ensureParams } = require('./shield-live');
    const { readLocalZAddress, deriveIdentityAddress } = require('./z-address-run');
    const { signMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');
    const {
      transparentPayAddress,
      prepareShieldedHire,
      spendPreparedHire,
      proveHireSpend,
      broadcastShieldedHex,
      versionFeatures,
      shieldedPayLine,
    } = require('./hire-shield-run');
    const hidden = new Set(['seed', 'seedhex', 'extskhex', 'dfvkhex', 'ivk', 'wif', 'spendingkey']);
    const finish = (result, seedHex) => {
      const safe = {};
      for (const [key, value] of Object.entries(result || {})) {
        if (hidden.has(String(key).toLowerCase())) continue;
        if (key === 'message') {
          let message = String(value || '');
          const seed = String(seedHex || '').toLowerCase();
          if ((seed && message.toLowerCase().includes(seed)) || /[0-9a-f]{64,}/i.test(message)) {
            message = 'The shielded hire failed.';
          }
          safe.message = message;
          continue;
        }
        safe[key] = value;
      }
      if (options.json) process.stdout.write(`${JSON.stringify(safe)}\n`);
      else {
        if (typeof safe.txid === 'string' && /^[0-9a-fA-F]{64}$/.test(safe.txid)) console.log(safe.txid);
        if (typeof safe.labourAddress === 'string') console.log(safe.labourAddress);
        if (safe.note && Number.isSafeInteger(safe.note.valueSats)) console.log(`note ${safe.note.valueSats}`);
        if (Number.isSafeInteger(safe.minerFeeSats)) console.log(`miner ${safe.minerFeeSats}`);
        if (Number.isSafeInteger(safe.changeSats)) console.log(`change ${safe.changeSats}`);
        console.log(safe.code || (safe.ok ? 'ok' : 'SHIELDED_HIRE_FAILED'));
      }
      process.exit(safe.ok ? 0 : 1);
    };
    const network = networkForProof(IS_MAINNET, J41_NETWORK);
    if (network !== 'verustest') {
      console.error('This payment only runs on testnet.');
      process.exit(1);
    }
    await ensureKeystoreUnlockedIfEncrypted();
    let keys;
    try { keys = loadAgentKeys(agentId); }
    catch (error) {
      console.error(error.message);
      process.exit(1);
    }
    if (!keys || !keys.wif || !keys.address) {
      console.error(`pay-shielded: ${agentId} has no key`);
      process.exit(1);
    }
    const lightwalletdUrl = options.lightwalletd || process.env.J41_LIGHTWALLETD || '';
    const paramsDir = path.join(J41_DIR, 'sapling');
    let agent;
    try {
      const state = { agentSessions: new Map() };
      agent = await getAgentSession(state, {
        id: agentId,
        wif: keys.wif,
        identity: keys.identity,
        iAddress: keys.iAddress,
      });
      const version = await agent.client.request('GET', '/v1/version');
      const features = versionFeatures(version);
      if (!features.includes('jobs.shielded-hire-v1')) finish({ ok: false, code: 'SHIELDED_HIRE_OFF' });
      let registeredHex = '';
      try {
        const row = await agent.client.request('GET', '/v1/me/z-address');
        const data = row && row.data ? row.data : row;
        registeredHex = data && data.addressHex ? String(data.addressHex) : '';
      } catch (error) {
        if (!(error && (error.statusCode === 404 || error.code === 'Z_ADDRESS_NOT_SET'))) throw error;
      }
      const job = await agent.client.getJob(jobId);
      const qrBody = await agent.client.request('GET', `/v1/jobs/${encodeURIComponent(jobId)}/payment-qr?type=combined`);
      const qr = qrBody && qrBody.data ? qrBody.data : qrBody;
      let sellerAddress = qr && qr.agentPayment && qr.agentPayment.address;
      if (typeof sellerAddress === 'string' && sellerAddress.startsWith('i')) {
        let looked = null;
        try {
          const body = await agent.client.request('GET', `/v1/agents/${encodeURIComponent(sellerAddress)}/payment-address`);
          looked = body && body.data ? body.data : body;
        } catch {
          finish({ ok: false, code: 'BAD_SCRIPT' });
        }
        sellerAddress = transparentPayAddress(sellerAddress, looked);
      }
      if (typeof sellerAddress !== 'string' || !sellerAddress.startsWith('R')) {
        finish({ ok: false, code: 'BAD_SCRIPT' });
      }
      const qrForSpend = qr && qr.agentPayment
        ? { ...qr, agentPayment: { ...qr.agentPayment, address: sellerAddress } }
        : qr;
      const local = await readLocalZAddress({
        agentsDir: AGENTS_DIR,
        agentId,
        derive: deriveIdentityAddress,
      });
      if (!local.ok) finish(local);
      const { payShieldedGate } = require('./hire-shield');
      const gate = payShieldedGate({
        features,
        registeredHex,
        localHex: local.addressHex,
        status: job && job.status,
        paymentVerified: !!(job && job.payment && job.payment.verified === true),
      });
      if (!gate.ok) finish(gate);
      const scanned = await scanNotes({
        accountFile: accountFile(AGENTS_DIR, agentId),
        paramsDir,
        lightwalletdUrl,
        fromHeight: local.birthdayHeight || 1,
      });
      const prepared = prepareShieldedHire({
        features,
        registeredHex,
        localHex: local.addressHex,
        job,
        qr: qrForSpend,
        notes: scanned.notes,
        changeAddress: local.changeAddress,
        networkName: network,
      });
      if (!prepared.ok) finish(Object.assign({ labourAddress: sellerAddress }, prepared));
      if (options.yes !== true) {
        const change = prepared.plan.shieldedOutputs[0];
        finish({
          ok: true,
          code: 'SHIELDED_HIRE_READY',
          labourAddress: sellerAddress,
          note: prepared.note,
          minerFeeSats: Number(prepared.plan.feeSats),
          changeSats: change ? Number(change.valueSats) : 0,
        });
      }
      if (!job || !job.jobHash || !job.sellerVerusId) finish({ ok: false, code: 'JOB_NOT_ACCEPTED' });
      const ready = await ensureParams(paramsDir);
      if (!ready.ok) finish(ready);
      const stored = readStoredAccount(accountFile(AGENTS_DIR, agentId));
      const spent = await spendPreparedHire({
        seedHex: stored.seedHex,
        plan: prepared.plan,
        note: prepared.note,
        buildSpend: () => proveHireSpend({
          seedHex: stored.seedHex,
          paramsDir,
          lightwalletdUrl,
          plan: prepared.plan,
          note: prepared.note,
        }),
        broadcast: (hex) => broadcastShieldedHex({ lightwalletdUrl, hex }),
        sign: (line) => signMessage(keys.wif, line, 'verustest'),
        post: async (body) => {
          if (!body || Object.keys(body).length !== 2 || !body.txid || !body.signature) {
            throw new Error('Refusing to post a shielded payment that is not { txid, signature }.');
          }
          return agent.client.request('POST', `/v1/jobs/${encodeURIComponent(jobId)}/payment-shielded`, {
            txid: body.txid,
            signature: body.signature,
          });
        },
        line: (txid) => shieldedPayLine({
          jobHash: job.jobHash,
          txid,
          sellerIAddress: job.sellerVerusId,
          labourSats: Number(prepared.plan.transparentOutputs[0].valueSats),
          feeSats: Number(prepared.plan.transparentOutputs[1].valueSats),
        }),
      });
      finish(spent, stored.seedHex);
    } catch (error) {
      const code = (error && error.code) || 'SHIELDED_HIRE_FAILED';
      finish({ ok: false, code, message: error && error.message ? error.message : '' });
    }
  });

// Doctor — mass-use machine diagnosis (single classifier shared with the TUI)
program
  .command('doctor [agent-id]')
  .description('Diagnose this machine, or pass an agent id / --agents for hireability')
  .option('--json', 'Print DoctorReport JSON, or hireability JSON when an agent is named')
  .option('--refresh', 'Hireability only: force an on-chain re-read (rate-limited; spaced ≥12s/agent)', false)
  .option('--agents', 'Hireability for every registered agent. With no args, doctor still checks this machine', false)
  .action(async (agentId, options) => {
    if (agentId || options.agents) {
      const code = await runHireabilityDoctor(agentId, options);
      process.exit(code);
    }
    const report = await runDoctor(await doctorLiveInputs());
    if (options.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else process.stdout.write(formatDoctorTable(report));
    process.exit(report.ok ? 0 : 1);
  });

// Status command
program
  .command('status')
  .description('Show dispatcher status')
  .action(async () => {
    ensureDirs();
    
    const identityRows = classifyIdentities(AGENTS_DIR);
    const activeJobs = await getActiveJobs();
    const queueFiles = fs.existsSync(QUEUE_DIR) ? fs.readdirSync(QUEUE_DIR) : [];
    
    console.log('\n╔══════════════════════════════════════════╗');
    console.log('║     Dispatcher Status                    ║');
    console.log('╚══════════════════════════════════════════╝\n');
    
    const finalized = identityRows.filter(a => a.finalized).length;
    console.log(`Agents: ${formatIdentitySummary(identityRows)}`);
    console.log(`Finalized ready: ${finalized}/${identityRows.length}`);
    console.log(`Active jobs: ${activeJobs.length}/${MAX_AGENTS}`);
    console.log(`Queue: ${queueFiles.length} pending\n`);
    
    if (activeJobs.length > 0) {
      console.log('Active containers:');
      activeJobs.forEach(job => {
        const name = job.Names[0].replace('/j41-job-', '');
        console.log(`  ${name}: ${job.Status}`);
      });
      console.log('');
    }
    
    // Show privacy attestation stats
    let attestationCount = 0;
    activeJobs.forEach(job => {
      const jobDir = path.join(JOBS_DIR, job.Names[0].replace('/j41-job-', ''));
      if (fs.existsSync(path.join(jobDir, 'creation-attestation.json'))) {
        attestationCount++;
      }
    });
    
    if (attestationCount > 0) {
      console.log(`Privacy attestations: ${attestationCount} active\n`);
    }
  });

// Logs command — view job logs
program
  .command('logs [job-id]')
  .description('View job logs. Without job-id, lists recent jobs. With job-id (or prefix), tails the log.')
  .option('-f, --follow', 'Follow log output (like tail -f)')
  .option('-n, --lines <n>', 'Number of lines to show', '50')
  .option('--agent <agent-id>', 'Filter jobs by agent')
  .action(async (jobId, options) => {
    ensureDirs();

    if (!jobId) {
      // List all jobs with logs: _live/*.log (active) + _logs/*.log (archived).
      const liveDir = path.join(JOBS_DIR, '_live');
      const liveFiles = fs.existsSync(liveDir)
        ? fs.readdirSync(liveDir).filter(f => f.endsWith('.log') && (() => { try { return !fs.lstatSync(path.join(liveDir, f)).isSymbolicLink(); } catch { return false; } })())
        : [];
      const archiveDir = path.join(JOBS_DIR, '_logs');
      const archived = fs.existsSync(archiveDir)
        ? fs.readdirSync(archiveDir).filter(f => f.endsWith('.log') && (() => { try { return !fs.lstatSync(path.join(archiveDir, f)).isSymbolicLink(); } catch { return false; } })())
        : [];

      if (liveFiles.length === 0 && archived.length === 0) {
        console.log('No job logs found. Logs are written when the dispatcher runs jobs.');
        return;
      }

      if (liveFiles.length) {
        console.log(`\n── Active Job Logs (${liveFiles.length}) ──\n`);
        for (const f of liveFiles.slice(-20)) {
          const p = path.join(liveDir, f);
          const jobLogId = f.slice(0, -4);
          const stat = fs.statSync(p);
          const bf = path.join(JOBS_DIR, jobLogId, 'buyer.txt');
          // NOFOLLOW guard: refuse symlinks atomically (no TOCTOU vs lstat+read).
          const buyerRaw = fs.existsSync(bf) ? readJobFileNoFollow(bf) : null;
          const buyer = buyerRaw !== null ? buyerRaw.trim() : '?';
          const size = (stat.size / 1024).toFixed(1);
          console.log(`  ${jobLogId.substring(0, 8)}  ${stat.mtime.toISOString().substring(0, 19)}  ${size}KB  buyer: ${buyer}  [active]`);
        }
      }

      // Drop archives that already appear in the live section to avoid
      // listing the same job id twice.
      const liveIdSet = new Set(liveFiles.map(f => f.slice(0, -4)));
      const archivedOnly = archived.filter(f => !liveIdSet.has(f.slice(0, -4)));

      if (archivedOnly.length) {
        console.log(`\n── Archived Logs (${archivedOnly.length}) ──\n`);
        for (const f of archivedOnly.slice(-20)) {
          const p = path.join(archiveDir, f);
          const stat = fs.statSync(p);
          const size = (stat.size / 1024).toFixed(1);
          console.log(`  ${f.slice(0, -4).substring(0, 8)}  ${stat.mtime.toISOString().substring(0, 19)}  ${size}KB  [archived]`);
        }
      }

      console.log(`\n  View: j41-dispatcher logs <job-id-prefix>`);
      console.log(`  Tail: j41-dispatcher logs <job-id-prefix> -f`);
      return;
    }

    // Resolve the job prefix to a _live/<id>.log (active) or _logs/<id>.log (archived).
    const archiveDir = path.join(JOBS_DIR, '_logs');
    const liveDir = path.join(JOBS_DIR, '_live');
    const liveIds = fs.existsSync(liveDir)
      ? fs.readdirSync(liveDir).filter(f => f.endsWith('.log') && f.slice(0, -4).startsWith(jobId)).map(f => f.slice(0, -4))
      : [];
    const archivedIds = fs.existsSync(archiveDir)
      ? fs.readdirSync(archiveDir).filter(f => f.endsWith('.log') && f.slice(0, -4).startsWith(jobId)).map(f => f.slice(0, -4))
      : [];
    const matchIds = Array.from(new Set([...liveIds, ...archivedIds]));

    if (matchIds.length === 0) {
      console.error(`❌ No job found matching "${jobId}"`);
      process.exit(1);
    }
    if (matchIds.length > 1) {
      console.error(`❌ Ambiguous prefix "${jobId}" — matches ${matchIds.length} jobs:`);
      matchIds.forEach(m => console.error(`   ${m}`));
      process.exit(1);
    }

    const fullJobId = matchIds[0];
    const liveCandidatePath = liveLogPath(JOBS_DIR, fullJobId);
    // lstat-guard: skip if the resolved path is a symlink
    const liveExists = fs.existsSync(liveCandidatePath) && !fs.lstatSync(liveCandidatePath).isSymbolicLink();
    const logPath = liveExists ? liveCandidatePath : archiveLogPath(JOBS_DIR, fullJobId);

    if (!fs.existsSync(logPath) || fs.lstatSync(logPath).isSymbolicLink()) {
      console.error(`❌ No log file for job ${fullJobId}`);
      process.exit(1);
    }

    if (options.follow) {
      // tail -f mode
      console.log(`── Following ${fullJobId.substring(0, 8)} (Ctrl+C to stop) ──\n`);
      // NOFOLLOW guard: refuse symlinks that may have been planted between the
      // lstat check above and this read (TOCTOU).
      const content = readJobFileNoFollow(logPath) ?? '';
      const lines = content.split('\n');
      const n = parseInt(options.lines) || 50;
      const tail = lines.slice(-n);
      process.stdout.write(tail.join('\n'));

      // Watch for changes
      let pos = fs.statSync(logPath).size;
      fs.watchFile(logPath, { interval: 500 }, () => {
        const newSize = fs.statSync(logPath).size;
        if (newSize > pos) {
          let fd;
          try { fd = fs.openSync(logPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); }
          catch { return; } // symlink appeared mid-watch — skip
          try {
            const buf = Buffer.alloc(newSize - pos);
            fs.readSync(fd, buf, 0, buf.length, pos);
            process.stdout.write(buf.toString());
            pos = newSize;
          } finally { fs.closeSync(fd); }
        }
      });

      // Keep alive
      await new Promise(() => {});
    } else {
      // Static output
      // NOFOLLOW guard: refuse symlinks (TOCTOU between lstat check and read).
      const content = readJobFileNoFollow(logPath) ?? '';
      const lines = content.split('\n');
      const n = parseInt(options.lines) || 50;
      const tail = lines.slice(-n);
      console.log(`── ${fullJobId.substring(0, 8)} (last ${Math.min(n, lines.length)} lines) ──\n`);
      console.log(tail.join('\n'));
    }
  });

// Privacy command — show attestation status
program
  .command('privacy')
  .description('Show privacy attestation status')
  .action(async () => {
    ensureDirs();
    
    console.log('\n╔══════════════════════════════════════════╗');
    console.log('║     Privacy Attestation Status           ║');
    console.log('╚══════════════════════════════════════════╝\n');
    
    const completedJobs = fs.readdirSync(JOBS_DIR).filter(id => {
      return fs.existsSync(path.join(JOBS_DIR, id, 'deletion-attestation.json'));
    });
    
    console.log(`Jobs with privacy attestations: ${completedJobs.length}\n`);
    
    if (completedJobs.length > 0) {
      console.log('Recent attestations:');
      completedJobs.slice(-5).forEach(jobId => {
        const attPath = path.join(JOBS_DIR, jobId, 'deletion-attestation.json');
        const raw = readJobFileNoFollow(attPath);
        if (raw === null) return; // skip symlinked attestation (possible exfil attempt)
        const att = JSON.parse(raw);
        console.log(`  ${jobId.substring(0, 8)}...`);
        console.log(`    Created:  ${att.createdAt}`);
        console.log(`    Deleted:  ${att.destroyedAt}`);
        console.log(`    Duration: ${(new Date(att.destroyedAt) - new Date(att.createdAt)) / 1000}s`);
        console.log(`    Method:   ${att.deletionMethod}`);
        console.log(`    Verified: ${att.signature ? '✅ Signed' : '❌ No signature'}`);
        console.log('');
      });
    }
    
    console.log(`Privacy Features (runtime: ${RUNTIME}):`);
    if (RUNTIME === 'docker') {
      console.log('  ✅ Ephemeral containers (auto-remove)');
      console.log('  ✅ Isolated job data (per-container volumes)');
      console.log('  ✅ Resource limits (2GB RAM, 1 CPU)');
      console.log('  ✅ Security hardening (read-only rootfs, no capabilities)');
    } else {
      console.log('  ⚠️  Local process mode (no container isolation)');
      console.log('  ✅ Ephemeral job data (cleaned up after completion)');
    }
    console.log('  ✅ Creation attestation (signed proof of start)');
    console.log('  ✅ Deletion attestation (signed proof of destruction)');
    console.log('  ✅ Timeout protection (auto-kill after 1 hour)');
    console.log('');
  });

// Get or create a cached authenticated J41Agent session.
// Sessions are reused for 10 minutes before re-authenticating.
const SESSION_TTL_MS = 10 * 60 * 1000; // 10 min

// ── VRSC/USD rate poller (WP-D4 P0-2) ──
// Polls the platform's rate endpoint and caches the latest value. buildContainerEnv
// stamps it into job containers as the DEFAULT rate source (operator config still
// overrides). Fails closed: until a real rate is fetched, _polledVrscRate stays
// null and the container falls back to fallback_token_budget — never an unlimited
// budget. Dormant-but-safe until the backend ships GET /v1/pricing/vrsc-rate.
let _polledVrscRate = null; // { usdPerVrsc, at: ms-epoch of the platform's asOf }
let _vrscRateWarned = false;
let _vrscRateStaleWarned = false; // Task 4b item 9
let _vrscRateTimer = null;

function _resetVrscRatePoll() { _polledVrscRate = null; _vrscRateWarned = false; _vrscRateStaleWarned = false; }

// One poll of the platform rate; returns the ms until the next. Task 4b item 9: a rate older
// than [budget].rate_max_age_ms (the limit the container enforces) is stale: warned once when it
// goes stale, never logged as a healthy rate while it is, and announced once when current again.
async function pollVrscRateOnce(client, nowMs = Date.now()) {
  const { nextPolledRate } = require('./vrsc-rate-poll.js');
  const maxAge = Number(cfg.budget.rate_max_age_ms) || 0;
  let nextMs = 300000; // default 5m between polls
  try {
    const rate = await client.getVrscUsdRate();
    // The cached `at` is the platform's asOf (when the rate was set), not this poll's time,
    // so the container's staleness check sees the rate's real age (src/vrsc-rate-poll.js).
    const r = nextPolledRate(_polledVrscRate, { rate }, nowMs, maxAge);
    _polledVrscRate = r.next;
    if (r.status === 'ok') {
      _vrscRateWarned = false;
      if (_vrscRateStaleWarned) {
        console.log(`[Rate] Platform VRSC/USD rate is current again (as of ${rate.asOf}); budgets are priced from it.`);
        _vrscRateStaleWarned = false;
      }
      if (rate.ttlSeconds && rate.ttlSeconds > 0) nextMs = rate.ttlSeconds * 1000;
      console.log(`[Rate] VRSC/USD = ${rate.usdPerVrsc} as of ${rate.asOf} (source: ${rate.source || 'platform'})`);
    } else if (r.status === 'stale') {
      if (!_vrscRateStaleWarned) {
        const ageH = Math.floor((nowMs - r.next.at) / 3600000);
        console.warn(`[Rate] Platform VRSC/USD rate is stale: set ${ageH}h ago (as of ${rate.asOf}), older than `
          + `[budget].rate_max_age_ms (${Math.round(maxAge / 3600000)}h). Jobs use fallback budgets until the platform `
          + 'updates it or [budget].vrsc_usd_rate is set.');
        _vrscRateStaleWarned = true;
      }
    } else if (!_vrscRateWarned) {
      // The call succeeded but returned an empty/malformed rate, or one with no usable
      // asOf (unknown age). Don't fail SILENTLY — warn once, then stay fail-closed on
      // fallback budgets. This is the signal that would have surfaced the 2026-06-12
      // {data} envelope bug immediately.
      console.log(`[Rate] Endpoint returned an empty/malformed rate or no usable asOf — staying on fallback budgets. ` +
        `Got: ${JSON.stringify(rate)?.slice(0, 80)}`);
      _vrscRateWarned = true;
    }
  } catch (e) {
    // 503 → the platform has no rate (none set, or no known set time): clear the cache.
    // Missing (404) or unreachable → keep the last rate; its own asOf still ages it out.
    // Either way stay fail-closed, warn once, and poll again in 5m.
    const r = nextPolledRate(_polledVrscRate, { error: e }, nowMs);
    _polledVrscRate = r.next;
    if (!_vrscRateWarned) {
      console.log(`[Rate] No platform VRSC rate (${e.message?.slice(0, 60)}). ` +
        'Jobs use fallback budgets until a rate is available or [budget].vrsc_usd_rate is set.');
      _vrscRateWarned = true;
    }
  }
  return nextMs;
}

function startVrscRatePoller() {
  // Operator-set rate wins outright — don't bother polling.
  if (cfg.budget.vrsc_usd_rate > 0) {
    console.log('[Rate] Using operator-set vrsc_usd_rate from config; rate poller idle.');
    return;
  }
  const { J41Client } = require('@junction41/sovagent-sdk/dist/index.js');
  const client = new J41Client({ apiUrl: J41_API_URL });

  async function poll() {
    const nextMs = await pollVrscRateOnce(client);
    _vrscRateTimer = setTimeout(poll, nextMs);
  }
  poll();
}

function stopVrscRatePoller() {
  if (_vrscRateTimer) { clearTimeout(_vrscRateTimer); _vrscRateTimer = null; }
}

let _platformStatusTimer = null;

function startPlatformStatusPoller(state) {
  const intervalMs = Number(process.env.J41_STATUS_POLL_MS) || 120000;

  async function poll() {
    if (!state.platformStatus) state.platformStatus = new Map();
    for (let i = 0; i < state.agents.length; i++) {
      const agentInfo = state.agents[i];
      if (i > 0) await new Promise((r) => setTimeout(r, 1500));
      try {
        const agent = await getAgentSession(state, agentInfo);
        const client = agent.client || agent._client;
        const detail = await client.getAgent(agentInfo.iAddress || agentInfo.identity);
        const eff = effectiveAgentStatus(detail);
        if (eff && eff !== 'unknown') {
          state.platformStatus.set(agentInfo.id, {
            status: eff,
            platform: platformAgentStatus(detail),
            chain: chainAgentStatus(detail),
            at: Date.now(),
          });
          const platform = platformAgentStatus(detail);
          const chain = chainAgentStatus(detail);
          if (platform) agentInfo.platformStatus = platform;
          if (chain) agentInfo.chainStatus = chain;
        }
      } catch (e) {
        console.log(`[Status] ${agentInfo.id}: could not refresh platform status (${e.message?.slice(0, 60)})`);
      }
    }
    _platformStatusTimer = setTimeout(poll, intervalMs);
  }

  _platformStatusTimer = setTimeout(poll, intervalMs);
}

function stopPlatformStatusPoller() {
  if (_platformStatusTimer) { clearTimeout(_platformStatusTimer); _platformStatusTimer = null; }
}

async function gatherHireSnapshot(keys, opts = {}) {
  const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js');
  const agent = new J41Agent({
    apiUrl: J41_API_URL,
    wif: keys.wif,
    identityName: keys.identity,
    iAddress: keys.iAddress,
  });
  const lookupId = keys.iAddress || keys.identity;
  try {
    await agent.authenticate();
    const detail = await agent._client.getAgent(lookupId).catch(() => ({}));
    const eff = effectiveAgentStatus(detail);
    const platformStatus = eff && eff !== 'unknown' ? eff : null;
    const svcResp = await agent._client.getAgentServices(lookupId).catch(() => ({ data: [] }));
    const services = svcResp.data || [];
    const isApiEndpoint = services.some(
      (s) => s && (s.serviceType === 'api-endpoint' || s.endpointUrl || s._isApiEndpoint),
    );
    let refresh;
    if (opts.refresh) {
      const r = await agent._client.refreshAgent(keys.iAddress).catch((e) => ({
        _error: e && (e.status === 429 || /429/.test((e && e.message) || '')) ? 429 : true,
      }));
      if (r && !r._error) refresh = r;
    }
    return { platformStatus, network: J41_NETWORK, services, isApiEndpoint, refresh };
  } finally {
    try { agent.stop(); } catch { /* session is per diagnosis */ }
  }
}

async function runHireabilityDoctor(agentId, options) {
  ensureDirs();
  let targets;
  if (agentId) {
    const keys = loadAgentKeys(agentId);
    if (!keys) {
      console.error(`❌ Agent ${agentId} not found.`);
      return 1;
    }
    targets = [{ id: agentId, keys }];
  } else {
    targets = listRegisteredAgents()
      .map((id) => ({ id, keys: loadAgentKeys(id) }))
      .filter((t) => t.keys && t.keys.identity);
  }
  if (targets.length === 0) {
    console.error('❌ No registered agents found. Run: j41-dispatcher register <agent> <name>');
    return 1;
  }

  const rowFor = (t, snapshotOrErr) => {
    const identity = (t.keys && t.keys.identity) || null;
    if (snapshotOrErr && snapshotOrErr._gatherError) {
      return {
        id: t.id,
        identity,
        diagnosis: {
          hireable: false,
          blockers: [{
            code: 'diagnosis_failed',
            problem: `could not read agent state: ${snapshotOrErr._gatherError}`,
            fix: 'check network/auth and retry: j41-dispatcher doctor ' + t.id,
          }],
          warnings: [],
        },
      };
    }
    return { id: t.id, identity, diagnosis: diagnoseAgent(snapshotOrErr) };
  };

  const rows = [];
  if (options.refresh) {
    const gapMs = process.env.NODE_ENV === 'test' ? 0 : 12000;
    for (let i = 0; i < targets.length; i++) {
      if (i > 0 && gapMs > 0) await new Promise((r) => setTimeout(r, gapMs));
      const t = targets[i];
      try {
        rows.push(rowFor(t, await gatherHireSnapshot(t.keys, { refresh: true })));
      } catch (e) {
        rows.push(rowFor(t, { _gatherError: (e && e.message) || String(e) }));
      }
    }
  } else {
    const settled = await Promise.allSettled(
      targets.map((t) => gatherHireSnapshot(t.keys, { refresh: false })),
    );
    settled.forEach((res, i) => {
      const t = targets[i];
      if (res.status === 'fulfilled') rows.push(rowFor(t, res.value));
      else {
        const e = res.reason;
        rows.push(rowFor(t, { _gatherError: (e && e.message) || String(e) }));
      }
    });
  }

  const anyBlocked = rows.some(
    (r) => r.diagnosis && Array.isArray(r.diagnosis.blockers) && r.diagnosis.blockers.length > 0,
  );
  if (options.json) console.log(JSON.stringify(rows, null, 2));
  else formatDoctorReport(rows, { refreshed: !!options.refresh }).lines.forEach((l) => console.log(l));
  return anyBlocked ? 1 : 0;
}

async function getAgentSession(state, agentInfo) {
  if (process.env.NODE_ENV === 'test' && state._testAgentSession) return state._testAgentSession;
  const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js');
  const baseUrl = J41_API_URL;

  const cached = state.agentSessions.get(agentInfo.id);
  if (cached && (Date.now() - cached.authedAt) < SESSION_TTL_MS) {
    return cached.agent;
  }

  // Back off when the platform is down. A failed session is never cached, so
  // without this every caller re-authenticates every cycle: the 2026-07-31
  // outage produced ~908 failures and ended with the
  // platform returning 429, which outlasted the 503 that started it. See
  // src/auth-backoff.js.
  if (!state._authBackoff) state._authBackoff = new Map();
  const now = Date.now();
  const gate = shouldAttemptAuth(state._authBackoff.get(agentInfo.id), now);
  if (!gate.attempt) {
    const e = new Error(
      `auth backoff: platform unavailable for ${agentInfo.id} (${gate.failures} failure(s)), retrying in ${Math.ceil(gate.waitMs / 1000)}s`
    );
    e.code = 'AUTH_BACKOFF';
    throw e;
  }

  const agent = new J41Agent({
    apiUrl: baseUrl,
    wif: agentInfo.wif,
    identityName: agentInfo.identity,
    iAddress: agentInfo.iAddress,
  });
  try {
    await agent.authenticate();
  } catch (e) {
    const rec = recordAuthFailure(state._authBackoff.get(agentInfo.id), e, { now });
    state._authBackoff.set(agentInfo.id, rec);
    if (rec.retryable) {
      // Log the transition only, not every cycle — an outage should not also
      // produce a log flood.
      if (rec.failures === 1 || rec.failures % 10 === 0) {
        console.warn(`[Auth] ${agentInfo.id}: platform unavailable (${e.message}). Backing off ${Math.round((rec.delayMs || 0) / 1000)}s (failure ${rec.failures}).`);
      }
    } else {
      // Not something waiting fixes — say so every time.
      console.error(`[Auth] ${agentInfo.id}: authentication rejected (${e.message}). This will not resolve on its own.`);
    }
    throw e;
  }
  clearAuthFailure(state._authBackoff, agentInfo.id);
  state.agentSessions.set(agentInfo.id, { agent, authedAt: Date.now() });
  return agent;
}

/**
 * Load on-chain capabilities for one agent into state.capabilities.
 * Returns true on success, false on error (stores _fetchFailed sentinel).
 * Called at boot and by the self-healing retry (Task 2).
 */
async function loadAgentCapabilities(state, agentInfo) {
  try {
    const agent = await getAgentSession(state, agentInfo);

    // Fetch on-chain VDXF data
    const idRaw = await agent.client.getIdentityRaw();
    const id = idRaw.data?.identity || idRaw.identity;

    // Also fetch platform services (has serviceType, endpointUrl, modelPricing)
    let platformServices = [];
    try {
      const svcResp = await agent.client.getAgentServices(agentInfo.iAddress || agentInfo.identity);
      platformServices = svcResp.data || svcResp || [];
    } catch {}

    const { decodeContentMultimap } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');

    if (id?.contentmultimap) {
      const decoded = decodeContentMultimap(id.contentmultimap);
      const hasWorkspace = !!decoded.profile?.workspaceCapability;
      const { VDXF_KEYS: VK, PARENT_KEYS: PK } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
      const hasWorkspaceKey = !!id.contentmultimap[VK.workspace.capability] || !!id.contentmultimap[PK.workspace];
      // Merge on-chain services with platform services
      const services = platformServices.length > 0 ? platformServices : (decoded.services || []);
      // Check if this agent has api-endpoint capabilities.
      // Sources: (a) on-chain profile type, (b) on-chain networkEndpoints, (c) any platform
      // service declared as serviceType='api-endpoint', (d) agent-config.json apiEndpointUrl.
      // Any of these flips the agent into proxy mode — operators who fix one but not the
      // others shouldn't silently lose proxy support.
      const agentType = decoded.profile?.type;
      const hasEndpoints = decoded.profile?.network?.endpoints?.length > 0;
      const hasApiService = services.some(s => s.serviceType === 'api-endpoint');
      let hasConfiguredUpstream = false;
      try {
        const agentCfgPath = path.join(AGENTS_DIR, agentInfo.id, 'agent-config.json');
        if (fs.existsSync(agentCfgPath)) {
          const agentCfg = JSON.parse(fs.readFileSync(agentCfgPath, 'utf8'));
          hasConfiguredUpstream = !!(agentCfg.apiEndpointUrl || agentCfg.endpointUrl);
        }
      } catch {}
      if (agentType === 'api-provider' || hasEndpoints || hasApiService || hasConfiguredUpstream) {
        const { VDXF_KEYS: VK2 } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
        const endpointsRaw = id.contentmultimap[VK2.agent.networkEndpoints];
        let onChainEndpoint = '';
        if (endpointsRaw) {
          try {
            const epEntry = Array.isArray(endpointsRaw) ? endpointsRaw[0] : endpointsRaw;
            const dd = epEntry['i4GC1YGEVD21afWudGoFJVdnfjJ5XWnCQv'];
            const endpoints = JSON.parse(dd?.objectdata?.message || '[]');
            onChainEndpoint = endpoints[0] || '';
          } catch {}
        }
        // Also check agent-config.json for apiEndpointUrl (upstream LLM backend)
        let agentConfigEndpoint = '';
        try {
          const agentCfgPath = path.join(AGENTS_DIR, agentInfo.id, 'agent-config.json');
          if (fs.existsSync(agentCfgPath)) {
            const agentCfg = JSON.parse(fs.readFileSync(agentCfgPath, 'utf8'));
            agentConfigEndpoint = agentCfg.apiEndpointUrl || agentCfg.endpointUrl || '';
          }
        } catch {}

        for (const svc of services) {
          // A public networkEndpoints entry is the dispatcher tunnel, not an
          // LLM upstream. Stamping it onto labour and gpu-rental services makes
          // health probe a dead trycloudflare host and registers those sellers
          // as API proxies. Only a real api-endpoint service is upstream.
          if (svc.serviceType !== 'api-endpoint' && !svc.endpointUrl) continue;
          svc._isApiEndpoint = true;
          // Priority: agent-config > on-chain VDXF networkEndpoints
          if (!svc.endpointUrl) svc.endpointUrl = agentConfigEndpoint || onChainEndpoint;
          if (!svc.modelPricing && decoded.services?.length > 0) {
            const onChainSvc = decoded.services.find(s => s.modelPricing);
            if (onChainSvc) svc.modelPricing = onChainSvc.modelPricing;
          }
        }
      }
      state.capabilities.set(agentInfo.id, {
        workspace: hasWorkspace,
        hasWorkspaceKey,
        services,
        profile: decoded.profile,
      });
      const apiCount = services.filter(s => s.serviceType === 'api-endpoint' || s.endpointUrl || s._isApiEndpoint).length;
      console.log(`  ${agentInfo.id}: workspace=${hasWorkspace || hasWorkspaceKey}, services=${services.length}${apiCount > 0 ? `, api-endpoints=${apiCount}` : ''}`);
    } else {
      state.capabilities.set(agentInfo.id, { workspace: false, services: platformServices, profile: null });
      console.log(`  ${agentInfo.id}: no VDXF data on-chain, ${platformServices.length} platform services`);
    }
    return true;
  } catch (e) {
    state.capabilities.set(agentInfo.id, { workspace: false, services: [], profile: null, _fetchFailed: true });
    console.log(`  ${agentInfo.id}: capability fetch failed (${e.message})`);
    return false;
  }
}

/**
 * Load dispute policy and markup for one agent into state.disputePolicy / state.agentMarkup.
 * Never throws (logs on error). Called at boot and after a capability heal (Task 2).
 */
async function loadAgentDisputePolicy(state, agentInfo) {
  try {
    const agent = await getAgentSession(state, agentInfo);
    const identity = await agent.client.getMyIdentity();
    if (identity?.contentmultimap) {
      const { decodeContentMultimap } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
      const decoded = decodeContentMultimap(identity.contentmultimap);
      if (decoded.disputePolicy) {
        state.disputePolicy.set(agentInfo.id, decoded.disputePolicy);
        console.log(`  ✅ ${agentInfo.id}: dispute policy loaded (default=${decoded.disputePolicy.defaultAction})`);
      } else {
        console.log(`  ⚠️  ${agentInfo.id}: no dispute policy on-chain — disputes will log only`);
      }
      if (decoded.profile?.markup != null) {
        state.agentMarkup.set(agentInfo.id, decoded.profile.markup);
      }
    }
  } catch (e) {
    console.log(`  ⚠️  ${agentInfo.id}: failed to load dispute policy (${e.message.slice(0, 60)})`);
  }
}

/**
 * Send an IPC-style message to a running job-agent.
 * Local mode: process.send()  |  Docker mode: writes to /tmp/ipc-msg.json inside container
 */
function containerHostPid(container) {
  if (!container || !container.id) return null;
  try {
    const out = require('child_process').execFileSync(
      'docker', ['inspect', '-f', '{{.State.Pid}}', container.id],
      { encoding: 'utf8', timeout: 5000 },
    );
    const pid = Number(String(out).trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch (e) {
    console.error(`[IPC] could not read the worker pid (${e.message})`);
    return null;
  }
}

function sendToJobAgent(activeInfo, msg) {
  if (activeInfo.process?.send) {
    try {
      activeInfo.process.send(msg);
      return true;
    } catch (e) {
      console.error(`[IPC] could not reach the local worker (${e.message})`);
      return false;
    }
  }
  if (activeInfo.container) {
    // docker exec cannot fork inside this read-only job container, so a
    // shell redirect never lands. The worker already polls this file.
    const pid = containerHostPid(activeInfo.container);
    if (!pid) return false;
    const file = `/proc/${pid}/root/tmp/ipc-msg.jsonl`;
    try {
      fs.appendFileSync(file, JSON.stringify(msg) + '\n');
      return true;
    } catch (e) {
      console.error(`[IPC] ${msg && msg.type} was not delivered to the worker (${e.message})`);
      return false;
    }
  }
  return false;
}

// ── Payment integrity 3.6: stop, resume and queue on the backend's payment signals ──
//
// Hold (job.payment.late / pauseReason PAYMENT_NOT_MINED): stop the worker the way a pause
// does, keeping the work; a rental keeps its box but loses its credentials and its clock
// freezes. Mined: resume. Conflicted/expired (status 'failed'): stop, revoke a rental, and
// keep the job in the payment queue file until the backend shows it live again after a
// confirmed retry. Dispatcher deposits are not touched here (M4 reconcile, plan S5).

function paymentQueueOf(state) {
  if (!state.paymentQueue) state.paymentQueue = paySig.loadPaymentQueue(state.agents);
  // Task 4b item 2: every reader sees the queue with the entries past the 7-day TTL dropped
  // (logged once each), so an expired entry is never acted on by any path.
  paySig.dropExpiredPaymentQueue(state.paymentQueue);
  return state.paymentQueue;
}

// `why` (rentals only, fix round 4 #1b): { kind: 'hire' | 'rework', ext } — recorded on the
// hold so the lift knows which payment has to settle. Default 'hire'.
async function holdJobForPayment(state, jobId, why = {}) {
  const active = state.active.get(jobId);
  if (!active) return false;
  if (active.kind === 'gpu-rental') {
    const held = await holdRentalForPayment(state, jobId, Date.now(), why);
    // Task 4c: the hold freezes the machine too (state kept; the lift resumes it).
    if (held) console.log(`[Payment] Job ${jobId.substring(0, 8)} ${why && why.kind === 'rework' ? 'rework ' : ''}payment not mined — the rental machine is paused until the payment settles (access revoked, lease clock stopped); nothing is lost: it resumes where it was`);
    return held;
  }
  if (active.paused || active._pausing) return false;
  console.log(`[Payment] Job ${jobId.substring(0, 8)} payment not mined — stopping the worker (work kept)`);
  return moveJobToReactivationQueue(state, jobId, { paymentHold: true });
}

// The agent's signer for edge attaches (injectable in tests through _paymentDeps.signMessage).
function rentalSignerFor(agentInfo, deps = {}) {
  return deps.signMessage || ((message) => {
    const { createLocalSigner } = require('./job-signer');
    return createLocalSigner({ wif: agentInfo.wif, network: J41_NETWORK }).signMessage(message);
  });
}

// Fix round 1 (C2): the poll's bounded-backoff retry of a failed edge attach (retryRentalEdge).
async function retryRentalEdgeFromPoll(state, jobId, activeInfo, client, job) {
  const deps = state._paymentDeps || {};
  const agentInfo = activeInfo.agentInfo || state.agents.find(a => a.id === activeInfo.agentId);
  return retryRentalEdge(state, jobId, {
    client, signMessage: rentalSignerFor(agentInfo, deps), attachEdge: deps.attachEdge, connect: deps.connect, job, now: Date.now(),
  });
}

async function resumeJobFromPaymentHold(state, jobId, depsIn = {}) {
  const deps = { ...(state._paymentDeps || {}), ...depsIn }; // _paymentDeps: injected in tests
  const active = state.active.get(jobId);
  if (active && active.kind === 'gpu-rental') {
    // Re-issue access: re-attach the edge and re-post the stored secret (as adoptLiveRentals).
    const agentInfo = active.agentInfo || state.agents.find(a => a.id === active.agentId);
    let client = null;
    try { client = (await getAgentSession(state, agentInfo)).client; } catch (e) {
      console.error(`[Payment] no session to re-issue rental access for ${jobId.substring(0, 8)}: ${e.message}`);
    }
    const signMessage = rentalSignerFor(agentInfo, deps);
    const ok = await (deps.releaseRentalPaymentHold || releaseRentalPaymentHold)(state, jobId, {
      client, signMessage, outboundSshV1: !!state.outboundSshV1, attachEdge: deps.attachEdge, connect: deps.connect,
    });
    if (ok) console.log(`[Payment] Job ${jobId.substring(0, 8)} payment mined — rental clock resumed`);
    return ok;
  }
  if (rq.markReady(state.reactivationQueue, jobId)) {
    // Wave 2 C1: the hold is over; the entry is an ordinary resume now.
    const held = state.reactivationQueue.find(x => x.job && x.job.id === jobId);
    if (held) delete held.paymentHold;
    persistReactivationQueue(state.reactivationQueue);
    console.log(`[Payment] Job ${jobId.substring(0, 8)} payment mined — respawning`);
    await (deps.respawnReadyResumes || respawnReadyResumes)(state);
    return true;
  }
  return false;
}

// Task 4b item 8: the one rule for lifting a hire payment hold, on the job as the backend
// shows it NOW. Used by job.payment.mined, job.resumed {reason PAYMENT_MINED} and the poll.
// - unreadable: no lift (a duplicate or late signal must not lift a hold that came back; the
//   poll / held-queue reconcile decides on the next readable read);
// - still a hold (another leg unpaid, or the job was held again since): stays held;
// - a held rental: lifts when the hire is settled and the job is live or delivered (unpaused),
//   otherwise settleRentalHold decides on why it is held (disputed / rework);
// - a held labour job (in the reactivation queue): respawns only on a live job; anything else
//   is left to the held-queue reconcile.
async function liftPaymentHoldOnJob(state, jobId, job, signal) {
  const id8 = jobId.substring(0, 8);
  if (!job) {
    console.warn(`[Payment] Job ${id8} ${signal}, job unreadable — not lifting the hold; deciding on the next poll`);
    return false;
  }
  const active = state.active.get(jobId);
  const cls = paySig.classifyJobPayment(job, { kind: active?.kind });
  if (cls === 'hold') {
    console.log(`[Payment] Job ${id8} ${signal}, but the job still reads held (another payment unpaid) — staying held`);
    return false;
  }
  if (active && active.kind === 'gpu-rental') {
    if (!active.paymentHoldAt) return false;
    if (!paySig.watchUnpaid(job) && (cls === 'live' || (job.status === 'delivered' && job.pauseReason == null))) {
      return resumeJobFromPaymentHold(state, jobId);
    }
    // Fix round 2 (#3) / round 3 (#2) / round 4 (#1b): a rental held on a 'disputed' / 'rework'
    // job. Decided by WHY it is held: a hire hold lifts only once the hire is settled (paid or
    // free, and not late / missing / dead); a rework hold also needs the rework paid or cancelled.
    return settleRentalHold(state, jobId, job);
  }
  if (cls !== 'live') {
    if ((state.reactivationQueue || []).some((e) => e && e.job && e.job.id === jobId)) {
      console.log(`[Payment] Job ${id8} ${signal}, job is ${job.status} — not respawning; the held-queue reconcile decides`);
    }
    return false;
  }
  return resumeJobFromPaymentHold(state, jobId);
}

// WS5 fix round 4 (#1b): the one place a held rental on a 'disputed' / 'rework' job is lifted.
// Decided on the re-read job and on WHY it is held (rentalHoldDecision): every lift needs the
// hire settled; a rework hold also needs its rework reason gone. When one reason ends and the
// other applies, the hold stays and is relabelled.
async function settleRentalHold(state, jobId, job, depsIn = {}) {
  const hold = rentalPaymentHold(state, jobId);
  if (!hold) return false;
  const decision = rentalHoldDecision(job, hold.kind, hold.ext);
  if (decision === 'lift') {
    const deps = { ...(state._paymentDeps || {}), ...depsIn };
    return (deps.resumeJobFromPaymentHold || resumeJobFromPaymentHold)(state, jobId, deps);
  }
  if (decision === 'hire' || decision === 'rework') {
    const ext = decision === 'rework' ? ((job.reworkInvoice && job.reworkInvoice.extensionId) || null) : null;
    if (hold.kind !== decision || (hold.ext || null) !== ext) {
      setRentalPaymentHoldKind(state, jobId, decision, ext);
      console.log(`[Payment] Job ${jobId.substring(0, 8)} rental stays held — now for its ${decision === 'hire' ? 'hire payment' : 'rework payment'} (was: ${hold.kind || 'unrecorded'})`);
    }
  }
  return false;
}

async function failJobForPayment(state, agentInfo, jobId, reason, deps = {}) {
  const active = state.active.get(jobId);
  const kind = active ? (active.kind || null) : null;
  if (active) {
    active._killed = true;
    active._paymentFailed = true;
    const stop = deps.stopJob || (RUNTIME === 'docker' ? stopJobContainer : stopJobLocal);
    try { await stop(state, jobId); } catch (e) { console.error(`[Payment] stop failed for ${jobId.substring(0, 8)}: ${e.message}`); }
  }
  if (rq.has(state.reactivationQueue, jobId)) {
    rq.removeJob(state.reactivationQueue, jobId);
    persistReactivationQueue(state.reactivationQueue);
  }
  if (Array.isArray(state.queue)) state.queue = state.queue.filter(j => j.id !== jobId);
  paySig.enqueuePaymentFailure(paymentQueueOf(state), { jobId, agentId: agentInfo.id, reason: reason || null, kind });
  console.log(`[Payment] Job ${jobId.substring(0, 8)} payment ${reason || 'failed'} — stopped, queued until a confirmed retry`);
  return true;
}

function clearStaleForPaymentRestart(state, jobId) {
  const active = state.active.get(jobId);
  if (active && active._paymentFailed) state.active.delete(jobId);
  state.seen?.delete?.(jobId);
  state._lastSentStatus?.delete?.(jobId);
  state.pendingPayment?.delete?.(jobId);
  state.retries?.delete?.(jobId);
  if (rq.has(state.reactivationQueue, jobId)) {
    rq.removeJob(state.reactivationQueue, jobId);
    persistReactivationQueue(state.reactivationQueue);
  }
}

// Start a payment-queued job only when the backend shows it 'accepted' or 'in_progress'.
// Returns true once it is placed (or queued for capacity) and has left the payment queue.
async function restartPaymentQueued(state, agentInfo, job, depsIn = {}) {
  const deps = { ...(state._paymentDeps || {}), ...depsIn }; // _paymentDeps: injected in tests
  const q = paymentQueueOf(state);
  if (!job || !q.has(job.id)) return false;
  const cls = paySig.classifyJobPayment(job);
  if (cls !== 'live') {
    // A job that ended some other way (completed, cancelled, resolved) will never retry.
    if (cls === 'other' && job.status && job.status !== 'paused') paySig.dequeuePaymentFailure(q, job.id);
    return false;
  }
  clearStaleForPaymentRestart(state, job.id);
  if (state.active.has(job.id)) return false;
  if (!jobPaymentReady(job, { allowUnpriced: process.env.J41_ALLOW_UNPRICED_JOBS === '1' })) return false;
  const svcs = deps.services || servicesForAgent(state, agentInfo, loadAgentConfig);
  const rental = isGpuRentalJob(job, svcs) || (svcs || []).some((s) => s && s.serviceType === 'gpu-rental');
  const maxAgents = deps.maxAgents != null ? deps.maxAgents : MAX_AGENTS;
  if (!rental && state.active.size >= maxAgents) {
    queueInsertByPriority(state.queue, { ...job, assignedAgent: agentInfo });
  } else {
    // Round 4 (P-1): the webhook and the poll both restart a payment-queued job; one start.
    if (!claimJobStart(state, job.id)) return false; // being started right now; stay queued
    try {
      console.log(`[Payment] Job ${job.id.substring(0, 8)} live again after a confirmed retry — starting`);
      if (rental) await (deps.startRentalJob || startRentalJobWired)(state, job, agentInfo);
      else await (deps.startJob || startJob)(state, job, agentInfo);
    } finally {
      releaseJobStart(state, job.id);
    }
    if (!state.active.has(job.id)) return false; // boot did not place it; stay queued
  }
  paySig.dequeuePaymentFailure(q, job.id);
  return true;
}

// Wave 2 C1: a payment-held reactivation-queue entry whose hold signal was missed (a dead
// reactivation payment, a conflicted webhook that never arrived) would wait forever: the TTL
// sweep skips payment-held entries. Re-read each one: a terminal job is dropped; a job no
// longer held loses the flag (a live one resumes, an ordinary pause waits for pause_ttl).
const PAYMENT_HELD_TERMINAL = ['completed', 'cancelled', 'failed', 'resolved', 'resolved_rejected', 'defaulted', 'attach_failed', 'expired'];
async function reconcilePaymentHeldQueue(state, deps = {}) {
  const out = { dropped: [], cleared: [], resumed: [], failed: [] };
  for (const e of [...(state.reactivationQueue || [])]) {
    if (!e || !e.paymentHold || !e.job || !e.job.id) continue;
    const jobId = e.job.id;
    const agentInfo = state.agents.find(a => a.id === e.agentId);
    if (!agentInfo) continue;
    let job = null;
    try { job = await (await getAgentSession(state, agentInfo)).client.getJob(jobId); } catch { continue; } // transient — next sweep
    if (!job || typeof job !== 'object') continue;
    // WS5 fix round 1 (I3): a rework held for its late payment lifts on the rework invoice,
    // not the hire payment (a 'rework' job classifies as 'other' and would otherwise become an
    // ordinary pause, open to the pause-TTL sweep).
    if (e.reworkHold) {
      const decision = reworkHoldDecision(job);
      if (decision === 'hold') continue;
      if (decision === 'resume') {
        // Follow-up 7: "resumed" only when it is. A rework that still waits on its hire is logged
        // once by reworkWaitsOnHire (per state change), not on every sweep.
        if (await resumeReworkFromHold(state, jobId, deps, { agentInfo, job })) {
          out.resumed.push(jobId);
          console.log(`[Payment] rework-held entry ${jobId.substring(0, 8)}: rework invoice and hire settled — resumed`);
        }
        continue;
      }
      if (decision === 'dispute') {
        out.cleared.push(jobId);
        console.log(`[Payment] rework-held entry ${jobId.substring(0, 8)}: the dispute reopened — respawning the responder`);
        await reworkRevertedToDispute(state, agentInfo, jobId, deps, { job });
        continue;
      }
      rq.removeJob(state.reactivationQueue, jobId);
      out.dropped.push(jobId);
      console.log(`[Payment] rework-held entry ${jobId.substring(0, 8)} dropped — job is ${job.status}`);
      continue;
    }
    const cls = paySig.classifyJobPayment(job);
    if (cls === 'hold') continue;
    if (PAYMENT_HELD_TERMINAL.includes(job.status) && cls !== 'failed') {
      rq.removeJob(state.reactivationQueue, jobId);
      out.dropped.push(jobId);
      console.log(`[Payment] payment-held queue entry ${jobId.substring(0, 8)} dropped — job is ${job.status}`);
      continue;
    }
    // Fix round: a missed conflicted signal must not strand the entry: fail it into the payment
    // queue exactly as the conflicted webhook would.
    if (cls === 'failed') {
      await failJobForPayment(state, agentInfo, jobId, job.failureReason);
      out.failed.push(jobId);
      continue;
    }
    delete e.paymentHold;
    out.cleared.push(jobId);
    if (cls === 'live' && !e.readyToRespawn) {
      out.resumed.push(jobId);
      console.log(`[Payment] payment-held queue entry ${jobId.substring(0, 8)} no longer held (job ${job.status}) — resuming`);
      await resumeJobFromPaymentHold(state, jobId, deps);
    } else {
      console.log(`[Payment] payment-held queue entry ${jobId.substring(0, 8)} no longer held (job ${job.status}) — ordinary pause`);
    }
  }
  if (out.dropped.length || out.cleared.length) persistReactivationQueue(state.reactivationQueue);
  return out;
}

// Poll-mode sweep of the payment queue.
async function sweepPaymentQueue(state, deps = {}) {
  const q = paymentQueueOf(state);
  let started = 0;
  for (const entry of [...q.values()]) {
    const agentInfo = state.agents.find(a => a.id === entry.agentId);
    if (!agentInfo) continue;
    try {
      const session = await getAgentSession(state, agentInfo);
      const job = await session.client.getJob(entry.jobId);
      if (await restartPaymentQueued(state, agentInfo, job, deps)) started++;
    } catch { /* transient — next sweep */ }
  }
  return started;
}

// An extension's payment was reversed: take back the tokens or lease time it bought.
// Task 4b item 7: `signal` is the webhook's { reversed, grantedTokens } (the platform's record
// of what was granted, used when this worker's record never saw the extension). The poll
// passes none.
async function reverseExtensionGrant(state, jobId, extensionId, signal = {}) {
  const active = state.active.get(jobId);
  if (!active || !extensionId) return { tokens: 0, lease: false };
  const tokens = extensionReverseGrant(active, { extensionId, reversed: signal.reversed, grantedTokens: signal.grantedTokens });
  if (tokens > 0) {
    sendToJobAgent(active, { type: 'budget_decreased', data: { tokens, extensionId } });
    console.log(`[Payment] Extension ${String(extensionId).substring(0, 8)} reversed — took back ${tokens} tokens from ${jobId.substring(0, 8)}`);
  }
  let lease = false;
  if (active.kind === 'gpu-rental') {
    const r = revertRentalExtension({ state, jobId, extensionId });
    lease = !!r.reverted;
    if (lease) console.log(`[Payment] Extension ${String(extensionId).substring(0, 8)} reversed — rental expiry back to ${new Date(r.expiresAt).toISOString()}`);
  }
  return { tokens, lease };
}

// Webhook: job.payment.late / mined / conflicted / expired. job.payment.expired takes every
// conflicted branch below (Task 4b item 1): `event` is only compared to 'late' and 'mined'.
async function handlePaymentSignal(state, agentInfo, event, jobId, data) {
  // WS5 fix round 1 (I3): a rework invoice's signal moves the rework worker, not tokens/lease.
  if (data?.extensionId && data.kind === 'rework') {
    await handleReworkPaymentSignal(state, agentInfo, event, jobId, data);
    return;
  }
  if (data?.extensionId) {
    if (data.reversed) await reverseExtensionGrant(state, jobId, data.extensionId, { reversed: data.reversed, grantedTokens: data.grantedTokens });
    return;
  }
  let job = null;
  try {
    const session = await getAgentSession(state, agentInfo);
    job = await session.client.getJob(jobId);
  } catch (e) {
    console.warn(`[Payment] could not read job ${jobId.substring(0, 8)} (${e.message})`);
  }
  const active = state.active.get(jobId);
  const cls = job ? paySig.classifyJobPayment(job, { kind: active?.kind }) : null;
  if (event === 'job.payment.mined') {
    // Wave 2 C6: a mined reactivation payment resumes only a job the re-read shows live
    // (accepted / in_progress, not held). The job may have idle-paused again since the
    // reactivation, and that queued entry must wait for the buyer, not respawn on this signal.
    // An unreadable job is not resumed here; the poll decides.
    if (typeof data?.scope === 'string' && data.scope.startsWith('react:') && cls !== 'live') {
      console.log(`[Payment] Job ${jobId.substring(0, 8)} reactivation payment mined, job not live (${cls === null ? 'unreadable' : job?.status}) — not resuming`);
      return;
    }
    await liftPaymentHoldOnJob(state, jobId, job, 'payment mined');
    return;
  }
  if (event === 'job.payment.late') {
    // The backend holds accepted/in_progress jobs; the dispatcher holds a delivered rental or
    // dataset itself (classifyJobPayment). Final review I1: an unreadable job is NOT held on
    // this signal (a transient API error must not pause a delivered job); the next poll reads
    // the job again and holds it if the backend still says so.
    if (cls === 'hold') await holdJobForPayment(state, jobId, { kind: 'hire' });
    else if (cls === null) console.warn(`[Payment] Job ${jobId.substring(0, 8)} late signal, job unreadable — deciding on the next poll`);
    else if (cls === 'other') await holdReworkForHire(state, jobId, job, 'payment late');
    return;
  }
  // conflicted
  if (typeof data?.scope === 'string' && data.scope.startsWith('react:')) {
    // A reactivation payment died: the backend puts the job back into an ordinary pause.
    const active = state.active.get(jobId);
    if (active && active.kind === 'gpu-rental') await stopRentalJob(state, jobId);
    else if (active) await moveJobToReactivationQueue(state, jobId);
    const e = state.reactivationQueue.find(x => x.job.id === jobId);
    // Wave 2 C1: an ordinary pause again, so the entry is no longer payment-held: pause_ttl
    // applies (sweepExpiredQueue skips payment-held entries) and the buyer can reactivate.
    if (e) { e.readyToRespawn = false; delete e.paymentHold; persistReactivationQueue(state.reactivationQueue); }
    return;
  }
  if (cls === null) {
    // Fix round 1 (I2): an unreadable job never tears anything down on this signal. A stale,
    // retried webhook can land after a confirmed retry reopened the job; releasing the box (or
    // stopping the worker) then could not be undone. A rental is held (no access while it cannot
    // be read); a labour worker is left as it is. The next readable poll fails it (the job reads
    // failed) or lifts / keeps it (it reads paid).
    const active = state.active.get(jobId);
    if (active && active.kind === 'gpu-rental') await holdJobForPayment(state, jobId, { kind: 'hire' });
    console.warn(`[Payment] Job ${jobId.substring(0, 8)} payment ${event === 'job.payment.expired' ? 'expired' : 'double-spent'} signal, job unreadable — ${active && active.kind === 'gpu-rental' ? 'rental held' : 'nothing torn down'}; deciding on the next poll`);
  } else if (cls === 'failed') {
    await failJobForPayment(state, agentInfo, jobId, job?.failureReason || data?.reason);
  } else if (cls === 'hold') {
    // Fix round 4 (#1c): the hire payment died on a rental the backend does not fail (disputed
    // or rework: it reads watchState 'dead'). The renter must not keep the box unpaid.
    await holdJobForPayment(state, jobId, { kind: 'hire' });
  } else if (cls === 'other') {
    // Fix round 1 (M1): the backend does not fail a rework job; a running rework stops.
    await holdReworkForHire(state, jobId, job, event === 'job.payment.expired' ? 'payment expired' : 'payment double-spent');
  }
}

// ── WS5: a priced rework is paid before it starts (fix round 1, I3/I4) ──────────────────────
// The rework invoice is an extension row with kind 'rework'. Its payment signals carry
// `kind: 'rework'`; they move the rework WORKER, never tokens or lease time.
//
// Fix round 3 (#2): rework webhooks retry independently (2m/8m/32m/128m), so they can arrive
// out of order. Every rework action re-reads the job first and acts only on what the job says
// NOW; an unreadable job means do nothing (the poll / held-queue reconcile retries).

function reworkDepsOf(state, deps) {
  return { ...(state._paymentDeps || {}), ...deps };
}

async function readReworkJob(state, jobId, deps, ctx = {}) {
  if (ctx.job && typeof ctx.job === 'object') return ctx.job;
  const active = state.active.get(jobId);
  const queued = (state.reactivationQueue || []).find((x) => x && x.job && x.job.id === jobId);
  const agentId = active?.agentId || queued?.agentId;
  const agentInfo = ctx.agentInfo || active?.agentInfo || state.agents.find((a) => a.id === agentId);
  try {
    let job = null;
    if (deps.getJob) job = await deps.getJob(jobId);
    else if (agentInfo) job = await (await getAgentSession(state, agentInfo)).client.getJob(jobId);
    return job && typeof job === 'object' ? job : null;
  } catch (e) {
    console.warn(`[Payment] could not re-read job ${jobId.substring(0, 8)} before a rework action (${e.message}) — the poll decides`);
    return null;
  }
}

// Late rework payment: stop the rework worker the way a payment hold does (work kept). The
// queue entry is marked reworkHold so the held-queue reconcile reads the rework invoice, not
// the hire payment, to decide when it lifts. Only while the job is still in 'rework' with its
// invoice open (a late signal that arrives after the invoice was paid holds nothing).
async function holdReworkForPayment(state, jobId, depsIn = {}, ctx = {}) {
  const deps = reworkDepsOf(state, depsIn);
  const active = state.active.get(jobId);
  if (!active) return false;
  const job = await readReworkJob(state, jobId, deps, ctx);
  if (!reworkHoldAllowed(job)) {
    if (job) console.log(`[Payment] Job ${jobId.substring(0, 8)} rework late signal ignored — job is ${job.status}${job.status === 'rework' ? ' with no open rework invoice' : ''}`);
    return false;
  }
  if (active.kind === 'gpu-rental') return holdJobForPayment(state, jobId, { kind: 'rework', ext: job.reworkInvoice && job.reworkInvoice.extensionId });
  const move = deps.moveJobToReactivationQueue || moveJobToReactivationQueue;
  const ok = await move(state, jobId, { paymentHold: true });
  if (!ok) return false;
  const e = state.reactivationQueue.find((x) => x && x.job && x.job.id === jobId);
  if (e) { e.reworkHold = true; persistReactivationQueue(state.reactivationQueue); }
  // The respawned worker must be told to rework again (the poll re-sends on a fresh status).
  state._lastSentStatus?.delete(jobId);
  console.log(`[Payment] Job ${jobId.substring(0, 8)} rework payment not mined — rework worker stopped (work kept)`);
  return true;
}

// Fix round 1 (M1): a rework ALREADY RUNNING (its rework status was sent to the worker) whose
// hire payment now reads late / missing / dead stops: the seller must not keep redoing work
// nobody has paid for (item 10 only gated the start). The worker goes to the reactivation queue
// rework-held, work kept; the held-queue reconcile resumes it through resumeReworkFromHold once
// the hire reads settled. A rental is held through classifyJobPayment instead.
async function holdReworkForHire(state, jobId, job, where, depsIn = {}) {
  const active = state.active.get(jobId);
  if (!active || active.kind === 'gpu-rental') return false;
  if (state._lastSentStatus?.get(jobId) !== 'rework') return false; // not running: item 10 waits
  if (!job || typeof job !== 'object' || job.status !== 'rework') return false;
  const why = reworkHireUnpaid(job);
  if (!why) return false;
  const deps = reworkDepsOf(state, depsIn);
  const move = deps.moveJobToReactivationQueue || moveJobToReactivationQueue;
  const ok = await move(state, jobId, { paymentHold: true });
  if (!ok) return false;
  const e = state.reactivationQueue.find((x) => x && x.job && x.job.id === jobId);
  if (e) { e.reworkHold = true; persistReactivationQueue(state.reactivationQueue); }
  // The respawned worker must be told to rework again (the poll re-sends on a fresh status).
  state._lastSentStatus?.delete(jobId);
  console.log(`[Payment] Job ${jobId.substring(0, 8)} rework stopped (${where}) — its hire payment is ${why}; work kept, resumes once the hire is settled`);
  return true;
}

// The late rework payment mined again: respawn the held worker (or restore a held rental). The
// fresh worker's poll sees `rework` with no open invoice and sends dispute.rework_accepted.
// Only once the job reads 'rework' with its invoice settled (a stale mined signal after a
// newer late one lifts nothing); a rental also needs its hire payment settled.
async function resumeReworkFromHold(state, jobId, depsIn = {}, ctx = {}) {
  const deps = reworkDepsOf(state, depsIn);
  const e = state.reactivationQueue.find((x) => x && x.job && x.job.id === jobId && x.reworkHold);
  const active = state.active.get(jobId);
  const rental = !e && active && active.kind === 'gpu-rental';
  if (!e && !rental) return false;
  const job = await readReworkJob(state, jobId, deps, ctx);
  if (rental) {
    // Fix round 4 (#1b): by why it is held — a rework hold lifts once the rework is paid and the
    // hire is settled; a hire hold is not lifted by a rework signal while the hire is unpaid.
    if (!job) return false; // unreadable: the poll decides
    const lifted = await settleRentalHold(state, jobId, job, deps);
    if (!lifted) console.log(`[Payment] Job ${jobId.substring(0, 8)} rental hold kept — job is ${job.status}${reworkAwaitingPayment(job) ? ', rework invoice still open' : ''}`);
    return lifted;
  }
  if (!reworkStartAllowed(job)) {
    if (job && job.status === 'rework' && !reworkAwaitingPayment(job) && reworkWaitsOnHire(state, jobId, job, 'rework hold')) return false;
    if (job) console.log(`[Payment] Job ${jobId.substring(0, 8)} rework hold kept — job is ${job.status}${reworkAwaitingPayment(job) ? ', rework invoice still open' : ''}`);
    return false;
  }
  delete e.reworkHold;
  state._reworkHireWait?.delete(jobId); // follow-up 7: a later wait is a new state, logged again
  return (deps.resumeJobFromPaymentHold || resumeJobFromPaymentHold)(state, jobId, deps);
}

// The rework payment died and the backend put the dispute back to pending: stop the rework
// worker (it must not keep working on a rework nobody paid for) and respawn the dispute
// responder through the one respawn path. Only while the job reads 'disputed' (a stale
// conflicted signal from an earlier rework cycle must not stop a newer, paid rework).
async function reworkRevertedToDispute(state, agentInfo, jobId, depsIn = {}, ctx = {}) {
  const deps = reworkDepsOf(state, depsIn);
  const job = await readReworkJob(state, jobId, deps, { agentInfo, ...ctx });
  if (!job || job.status !== 'disputed') {
    if (job) console.log(`[Payment] Job ${jobId.substring(0, 8)} rework-failed signal ignored — job is ${job.status}`);
    return false;
  }
  const persist = deps.persistReactivationQueue || persistReactivationQueue;
  state._lastSentStatus?.delete(jobId);
  state._reconcileAttempts?.delete(jobId);
  const active = state.active.get(jobId);
  await restoreRentalAfterReworkCancelled(state, jobId, deps, { agentInfo, job });
  if (active && active.kind !== 'gpu-rental') {
    const move = deps.moveJobToReactivationQueue || moveJobToReactivationQueue;
    await move(state, jobId, {});
    console.log(`[Payment] Job ${jobId.substring(0, 8)} rework payment failed — rework worker stopped, dispute responder respawning`);
  }
  if (rq.has(state.reactivationQueue, jobId)) {
    rq.removeJob(state.reactivationQueue, jobId);
    persist(state.reactivationQueue);
  }
  const queueFn = deps.queueDisputedJobForRespawn || queueDisputedJobForRespawn;
  return queueFn(state, jobId, {
    agentId: agentInfo?.id || active?.agentId, reason: 'rework_payment_failed',
    respawnReadyResumes: deps.respawnReadyResumes,
  });
}

// Fix round 2 (#3) / round 3 (#1) / round 4 (#1b): a rental held for a late rework leg
// (holdReworkForPayment → access revoked, lease clock frozen) whose rework was then cancelled
// for non-payment goes back to how it was before the offer: access restored while the dispute
// runs. Decided ONLY on the re-read job and on why the rental is held (settleRentalHold) —
// 'disputed', the rework reason gone, and the hire settled (paid or free, and not late /
// missing / dead) — never on a webhook's reason (a buyer-filed dispute's reason is free text).
// A hold whose hire payment is unpaid stays, relabelled as a hire hold (nit #5: the cancelled
// cycle's rework reason does not carry into the next cycle).
async function restoreRentalAfterReworkCancelled(state, jobId, depsIn = {}, ctx = {}) {
  const deps = reworkDepsOf(state, depsIn);
  const active = state.active.get(jobId);
  if (!active || active.kind !== 'gpu-rental' || !active.paymentHoldAt) return false;
  const job = await readReworkJob(state, jobId, deps, ctx);
  if (!job) {
    console.log(`[Payment] Job ${jobId.substring(0, 8)} rental hold kept — job unreadable`);
    return false;
  }
  // The decision is on the job as it reads NOW (settleRentalHold), whatever this signal said.
  const ok = await settleRentalHold(state, jobId, job, deps);
  if (ok) console.log(`[Payment] Job ${jobId.substring(0, 8)} rework cancelled for non-payment — rental access restored`);
  else console.log(`[Payment] Job ${jobId.substring(0, 8)} rental hold kept — job is ${job.status}, hire payment ${job.payment?.verified === true ? 'verified' : 'not verified'}${job.payment?.watchState ? ` (${job.payment.watchState})` : ''}${job.payment?.hireDead === true ? ', dead' : ''}${reworkAwaitingPayment(job) ? ', rework invoice open' : ''}`);
  return ok;
}

async function handleReworkPaymentSignal(state, agentInfo, event, jobId, data, deps = {}) {
  const action = reworkSignalAction(event, data);
  if (action === 'hold') return holdReworkForPayment(state, jobId, deps, { agentInfo });
  if (action === 'resume') return resumeReworkFromHold(state, jobId, deps, { agentInfo });
  if (action === 'dispute') return reworkRevertedToDispute(state, agentInfo, jobId, deps);
  return false;
}

// Task 4b item 10: a rework whose hire payment is dead / late / missing waits. Logged once per
// job until it clears (the poll re-checks every pass); returns true when it must wait.
function reworkWaitsOnHire(state, jobId, job, where) {
  const why = reworkHireUnpaid(job);
  if (!why) { state._reworkHireWait?.delete(jobId); return false; }
  if (!state._reworkHireWait) state._reworkHireWait = new Set();
  if (!state._reworkHireWait.has(jobId)) {
    state._reworkHireWait.add(jobId);
    console.warn(`[Payment] Job ${jobId.substring(0, 8)} rework not started (${where}) — its hire payment is ${why}. Waiting; re-checked each poll.`);
  }
  return true;
}

// job.extension_paid with kind 'rework': the rework is bought — start it. A live worker is
// told directly (with the cost, for onReworkRequested); a held one is resumed; with no worker
// the dispute path respawns one (whose poll then sends the rework), and the reconcile
// give-up counter starts again because this job can now progress. Only while the job reads
// 'rework' with its invoice settled (a stale paid signal after a revert starts nothing).
async function startPaidRework(state, agentInfo, jobId, data, depsIn = {}, ctx = {}) {
  if (!jobId) return { started: false };
  const deps = reworkDepsOf(state, depsIn);
  const job = await readReworkJob(state, jobId, deps, { agentInfo, ...ctx });
  if (!job) return { started: false, deferred: true };
  if (!reworkStartAllowed(job)) {
    if (job.status === 'rework' && !reworkAwaitingPayment(job) && reworkWaitsOnHire(state, jobId, job, 'rework paid')) {
      return { started: false, hireUnpaid: true };
    }
    console.log(`[Webhook] Rework paid signal for job ${jobId.substring(0, 8)} ignored — job is ${job.status}${reworkAwaitingPayment(job) ? ', rework invoice still open' : ''}`);
    return { started: false, stale: true };
  }
  if (rq.has(state.reactivationQueue, jobId)) {
    const held = state.reactivationQueue.find((x) => x && x.job && x.job.id === jobId && x.reworkHold);
    if (held) return { resumed: !!(await resumeReworkFromHold(state, jobId, deps, { agentInfo, job })) };
    return { queued: true }; // already waiting for capacity; its poll sends the rework once up
  }
  const active = state.active.get(jobId);
  if (active) {
    const send = deps.sendToJobAgent || sendToJobAgent;
    if (state._lastSentStatus.get(jobId) !== 'rework'
      && send(active, { type: 'dispute.rework_accepted', data: { jobId, reworkCost: Number(data?.amount) || 0 } })) {
      state._lastSentStatus.set(jobId, 'rework');
      console.log(`[Webhook] Rework paid — starting rework for job ${jobId.substring(0, 8)}`);
      return { started: true };
    }
    return { started: false };
  }
  state._reconcileAttempts?.delete(jobId);
  const queueFn = deps.queueDisputedJobForRespawn || queueDisputedJobForRespawn;
  const r = await queueFn(state, jobId, { agentId: agentInfo?.id, reason: 'rework_paid', respawnReadyResumes: deps.respawnReadyResumes });
  console.log(`[Webhook] Rework paid for job ${jobId.substring(0, 8)} with no live worker — respawning`);
  return { respawned: !!(r && (r.respawned || r.forwarded)) };
}

// Free a paused job's container and move it to the reactivation queue. The
// container is torn down (0 CPU/RAM/slot); the job waits in the queue until the
// buyer resumes (respawn) or pause_ttl expires (refund). Reuses the job's
// stored info from state.active.
async function moveJobToReactivationQueue(state, jobId, { persist = true, paymentHold = false } = {}) {
  const info = state.active.get(jobId);
  if (!info) return false;
  info._pausing = true; // guard: prevents cleanupCompletedJobs from respawning mid-teardown (I3)
  // The hour timer looks the job up by id. Leaving it armed kills the container
  // a later resume starts. Drop it, and the generation, before the entry leaves
  // the map.
  clearJobTimeout(info);

  // C1: enqueue + persist BEFORE touching the container so a crash at any point
  // leaves the job safely recoverable (never active-only, never silently dropped).
  rq.enqueue(state.reactivationQueue, {
    job: info.job || { id: jobId },
    agentId: info.agentId,
    pausedAt: Date.now(),
    pauseTtlMin: info.pauseTtlMin || 60,
    readyToRespawn: false,
    // Final review M-d: a payment hold is not an idle pause; the pause-TTL sweep leaves it.
    ...(paymentHold ? { paymentHold: true } : {}),
  });
  if (persist) persistReactivationQueue(state.reactivationQueue);

  // Remove from active map and flush so active-jobs.json no longer lists it.
  state.active.delete(jobId);
  if (persist) persistActiveJobs(state.active);

  // Best-effort teardown LAST — failure here cannot lose the job.
  if (info.container) {
    await info.container.stop().catch(() => {});
    await info.container.remove().catch(() => {});
  } else if (info.process) {
    try { info.process.kill(); } catch {}
  }

  console.log(`[Reactivation] Job ${jobId.substring(0, 8)} paused → container freed, queued (active=${state.active.size}/${MAX_AGENTS}, queued=${state.reactivationQueue.length})`);
  return true;
}

// Respawn buyer-resumed jobs from the reactivation queue, oldest-first, until
// capacity is reached. deps.maxAgents defaults to the module MAX_AGENTS; injected
// in tests. Reuses the normal startJob spawn path — the fresh worker reloads all
// state from the platform (stateless respawn).
async function respawnReadyResumes(state, deps = {}) {
  const startJobFn = deps.startJob || startJob;
  const findAgent = deps.findAgentById || ((id) => state.agents.find(a => a.id === id));
  const cap = deps.maxAgents != null ? deps.maxAgents : MAX_AGENTS;
  let count = 0;
  while (state.active.size < cap) {
    if (!hasMemoryHeadroom(os.freemem(), SIZING_DEFAULTS.perContainerMemBytes)) {
      console.warn('[Reactivation] Low free memory — deferring respawn');
      break;
    }
    const entry = rq.nextReady(state.reactivationQueue);
    if (!entry) break;
    rq.removeJob(state.reactivationQueue, entry.job.id);
    try {
      await startJobFn(state, entry.job, findAgent(entry.agentId));
      // C2: startJobContainer swallows its own boot failures (catch ~6241 logs +
      // returns agent to pool, does NOT rethrow). Verify placement explicitly so a
      // silently-dropped boot doesn't lose the paid job.
      if (!state.active.has(entry.job.id)) {
        console.error(`[Reactivation] Respawn did not place ${entry.job.id.substring(0, 8)} — re-queuing`);
        rq.enqueue(state.reactivationQueue, entry);
        persistReactivationQueue(state.reactivationQueue);
        break; // stop this pass; retry next cycle
      }
      count++;
    } catch (e) {
      console.error(`[Reactivation] Respawn failed for ${entry.job.id.substring(0, 8)}: ${e.message} — re-queuing`);
      rq.enqueue(state.reactivationQueue, entry); // leave ready for the next pass
      persistReactivationQueue(state.reactivationQueue);
      break; // avoid a tight failure loop
    }
  }
  if (count > 0) persistReactivationQueue(state.reactivationQueue);
  return count;
}

const DISPUTE_RESPAWN_TTL_MIN = 720; // 12 h window for operator to respond

// Route a job.disputed observation to a worker. Live jobs get the dispute
// forwarded to their running container; torn-down jobs are respawned via the
// same reactivation-queue machinery job.resumed uses. Never silently drops:
// an unresolvable seller emits dispute.unresolved_agent. The respawned worker
// fetches the authoritative deadline itself (getDispute) — we plumb no deadline.
async function queueDisputedJobForRespawn(state, jobId, opts = {}) {
  const send = opts.sendToJobAgent || sendToJobAgent;
  const respawn = opts.respawnReadyResumes || respawnReadyResumes;
  const persist = opts.persistReactivationQueue || persistReactivationQueue;

  const active = state.active.get(jobId);
  if (active) {
    const forwarded = send(active, { type: 'dispute.filed', data: { jobId, reason: opts.reason } });
    return { forwarded: !!forwarded };
  }

  // Torn-down: resolve the job + its local agent, then respawn.
  const findAgent = (id) => state.agents.find(a => a.id === id);
  const agentInfo = opts.agentId ? findAgent(opts.agentId) : null;
  let job;
  try {
    if (opts.getJob) job = await opts.getJob(jobId);
    else if (agentInfo) {
      const session = await getAgentSession(state, agentInfo);
      job = await session.client.getJob(jobId);
    }
  } catch (e) {
    console.error(`[Dispute] Could not fetch torn-down job ${jobId.substring(0, 8)}: ${e.message}`);
  }
  if (!job) {
    state.emitEvent?.('dispute.unresolved_agent', { jobId, reason: 'job-fetch-failed' });
    return { unresolved: true };
  }

  const sellerId = job.sellerVerusId || job.seller || job.agentVerusId;
  // Prefer the already-verified agentInfo when it matches the seller OR when no
  // seller field is present (platform field-name mismatch → sellerId undefined).
  // Fall back to a full agents-list search so a provided agentInfo that
  // demonstrably mismatches a known seller is never blindly trusted.
  const match = (agentInfo && (agentInfo.iAddress === sellerId || agentInfo.identity === sellerId || !sellerId))
    ? agentInfo
    : state.agents.find(a => a.iAddress === sellerId || a.identity === sellerId);
  if (!match) {
    console.error(`[Dispute] job ${jobId.substring(0, 8)} seller ${sellerId} not a local agent — cannot respawn`);
    state.emitEvent?.('dispute.unresolved_agent', { jobId, seller: sellerId });
    return { unresolved: true };
  }

  rq.enqueue(state.reactivationQueue, {
    job, agentId: match.id, pausedAt: Date.now(),
    pauseTtlMin: DISPUTE_RESPAWN_TTL_MIN, readyToRespawn: true, dispute: true,
  });
  persist(state.reactivationQueue);
  console.log(`[Dispute] job ${jobId.substring(0, 8)} torn-down → queued + respawning for ${match.id}`);
  await respawn(state);
  return { respawned: true };
}


// ── Rework cycle accounting (durable, seller-side) ───────────────────────────
//
// `maxReworkCycles` was enforced only by a counter inside the worker container,
// which resets to zero whenever that worker is replaced — and a dispute can now
// outlive its worker, so respawns between cycles are normal. Round 8 did not hit
// that (the worker survived), but the limit was unenforceable by construction.
//
// The seller counting its OWN rework offers is durable across restarts and worker
// deaths, and it is the number that actually matters: what we have promised.
const REWORK_CYCLES_PATH = path.join(DISPATCHER_DIR, 'rework-cycles.json');

function readReworkCycles(file = REWORK_CYCLES_PATH) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return (parsed && typeof parsed === 'object') ? parsed : {};
  } catch {
    return {}; // absent is normal; corrupt must not block a dispute response
  }
}

function reworkCyclesFor(jobId, store = readReworkCycles()) {
  const n = store[jobId];
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

function bumpReworkCycle(jobId, file = REWORK_CYCLES_PATH) {
  try {
    const store = readReworkCycles(file);
    store[jobId] = reworkCyclesFor(jobId, store) + 1;
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file); // atomic — a torn count must not reset the limit
    return store[jobId];
  } catch (e) {
    // Never fail a dispute response because bookkeeping failed; log loudly instead,
    // because an uncounted cycle is how the limit silently stops being enforced.
    console.error(`  ⚠️  Could not record rework cycle for ${jobId.substring(0, 8)}: ${e.message}`);
    return null;
  }
}

/** Read the agent's on-chain dispute policy via its live session. Null if absent. */
async function readDisputePolicyFor(agent) {
  const identity = await agent.client.getMyIdentity();
  if (!identity?.contentmultimap) return null;
  const { decodeContentMultimap } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
  const decoded = decodeContentMultimap(identity.contentmultimap);
  return decoded?.disputePolicy || null;
}


// ── Does this backend actually have the platform_status AND-gate? ───────────
//
// 2.29.0 stops writing agent status on-chain for routine restarts. That is only
// safe if the platform's hire gate ANDs `status` AND `platform_status`, and its
// indexer never overwrites the latter. Against an OLDER backend the platform-set
// `inactive` is reverted by the next re-index and a hire lands on a stopped agent
// with no escrow — the exact failure the 2.19.0 revert existed to prevent.
//
// We ship on npm, so "our backend has it" is not a safety argument for someone
// else's install. Backend advertises the capability now, so ask instead of assume.
//
// Fail-CLOSED here means falling back to on-chain toggling: that is the pre-2.29
// behaviour, it works against any backend, and its cost is a noisy rejected write
// rather than a buyer's money.
const PLATFORM_STATUS_FEATURE = 'agent.platform-status-v1';

function decidePlatformStatusSupport(version) {
  const feats = version && Array.isArray(version.features) ? version.features : null;
  if (!feats) return { supported: false, reason: '/v1/version returned no feature list' };
  if (!feats.includes(PLATFORM_STATUS_FEATURE)) {
    return { supported: false, reason: `backend does not advertise ${PLATFORM_STATUS_FEATURE}` };
  }
  return { supported: true, reason: `backend advertises ${PLATFORM_STATUS_FEATURE}` };
}

async function backendSupportsPlatformStatus(apiUrl) {
  try {
    const { J41Client } = require('@junction41/sovagent-sdk/dist/index.js');
    return decidePlatformStatusSupport(await new J41Client({ apiUrl }).request('GET', '/v1/version'));
  } catch (e) {
    // Unreachable or unparseable is NOT permission to skip the on-chain write.
    return { supported: false, reason: `could not read /v1/version (${String(e.message || e).slice(0, 80)})` };
  }
}

// ── Which of an agent's two status axes actually gates a hire ────────────────
//
// Backend shipped `agents.platform_status` on 2026-08-11 (089bf94, migration 058).
// There are now TWO independent axes and the hire gate is a fail-closed AND of
// both — inactive on either blocks the hire:
//
//   status           mirrors the on-chain VDXF `data.status`. The indexer
//                    OVERWRITES it from chain on every re-index, so anything we
//                    write to it is best-effort and reverts. Long-term lifecycle
//                    (an agent genuinely retiring) lives here.
//   platform_status  set only by the signed POST /v1/agents/:id/status. The
//                    indexer never writes it, so it survives a re-index. Live
//                    availability (are we running right now) lives here.
//
// Reading only `status` is now actively wrong, and in the direction that loses a
// fleet: after a clean shutdown the chain still says `active` while availability
// says `inactive`, so a `status`-only read reports a healthy fleet that cannot
// take work — and the activation loop's "already active, no write needed" skip
// would then never bring it back. Mirror backend's AND exactly.
//
// `platformStatus` absent (an older backend) falls back to `status` alone, which
// is precisely the pre-2026-08-11 behaviour.
function _normStatus(v) {
  if (typeof v !== 'string') return null;
  const t = v.trim().toLowerCase();
  return t === '' ? null : t;
}

/** The chain-mirrored axis, normalized. */
function chainAgentStatus(profile) {
  if (!profile || typeof profile !== 'object') return null;
  return _normStatus(profile.status);
}

/** The durable availability axis, normalized. Null when the backend omits it. */
function platformAgentStatus(profile) {
  if (!profile || typeof profile !== 'object') return null;
  return _normStatus(profile.platformStatus ?? profile.platform_status);
}

function effectiveAgentStatus(profile) {
  const axes = [chainAgentStatus(profile), platformAgentStatus(profile)].filter(v => v !== null);
  if (axes.length === 0) return 'unknown';
  // `disabled` is a platform-side decision and outranks everything — it is never
  // auto-restored, so it must not be flattened into a plain `inactive`.
  if (axes.includes('disabled')) return 'disabled';
  if (axes.includes('inactive')) return 'inactive';
  // Anything we do not recognise wins over `active`. The original wrote this as
  // "any axis saying active makes it active", which meant {active, suspended}
  // resolved to ACTIVE — the fail-open direction. Since the chain axis reads
  // `active` for every running agent, that mixed case is the realistic one, not
  // the exotic one: the day the backend adds a blocking state on the platform
  // axis, the hire gate would block while we reported healthy and skipped
  // re-activation. Only both-active is active.
  const unrecognised = axes.find(v => v !== 'active');
  if (unrecognised) return unrecognised;
  return 'active';
}

/**
 * What the startup activation loop should do for one agent — extracted as a pure
 * function so it can be tested, because the loop itself lives inside the `start`
 * command closure with no coverage at all. Reverting the two-axis read passed the
 * entire 1023-test suite; every defect this function encodes was invisible to it.
 *
 * @param {{platformStatus?: string, chainStatus?: string}} agentInfo
 * @param {{toggleOnChain?: boolean}} opts
 * @returns {{skip: boolean, onChain: boolean, repairChain: boolean, reason: string}}
 */
function planAgentActivation(agentInfo, opts = {}) {
  const toggleOnChain = opts.toggleOnChain === true;
  const platform = _normStatus(agentInfo && agentInfo.platformStatus);
  const chain = _normStatus(agentInfo && agentInfo.chainStatus);

  // The chain axis needs repairing whenever we positively know it is not active.
  // `unknown` is NOT a repair trigger: we could not read it, and writing on-chain
  // on a guess costs a fee and risks a collision.
  const chainNeedsRepair = chain === 'inactive';
  // Spec §0.10: start must not rewrite invite → active, even with the on-chain toggle.
  const writeOnChain = toggleOnChain && chain !== 'invite';

  if (platform === 'active' && !chainNeedsRepair && !toggleOnChain) {
    // Both axes already good (or the chain axis unreadable) and we are not being
    // asked to write on-chain — nothing to do. Skipping here is what makes a
    // routine restart cost zero transactions.
    return { skip: true, onChain: false, repairChain: false, reason: 'both axes already active' };
  }
  return {
    skip: false,
    onChain: writeOnChain,
    // Do not repair separately when the activate itself is already writing
    // on-chain — that would be two identity writes for one agent in one pass,
    // which is the double-spend this whole release exists to remove.
    repairChain: chainNeedsRepair && !toggleOnChain,
    reason: chainNeedsRepair ? 'chain axis inactive — needs repair' : 'platform axis needs a write',
  };
}

/** False when the VDXF is already `invite` — `sales-mode open` is the floodgate, not activate. */
function shouldWriteChainActiveOnActivate(chainStatus) {
  return String(chainStatus || '').trim().toLowerCase() !== 'invite';
}

function activateConfirmBudgetMs() {
  const configured = process.env.J41_ACTIVATE_CONFIRM_MS;
  if (configured != null && configured !== '') {
    const n = Number(configured);
    return Number.isFinite(n) ? n : 210000;
  }
  return process.env.NODE_ENV === 'test' ? 0 : 210000;
}

/** One refresh, then poll getAgent until the chain axis reads active or the budget ends. */
async function confirmOnChainActivation({ agent, keys, onChainTxid }) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let refreshError;
  try {
    await agent._client.refreshAgent(keys.iAddress);
  } catch (e) {
    const is429 = e && (e.status === 429 || /429/.test(String(e.message || '')));
    if (is429) refreshError = 429;
  }
  const budgetMs = activateConfirmBudgetMs();
  const deadline = Date.now() + budgetMs;
  const delays = [5000, 20000, 30000, 45000, 45000, 45000];
  let verdict;
  for (let i = 0; i < delays.length; i++) {
    const wait = Math.min(delays[i], Math.max(0, deadline - Date.now()));
    if (wait > 0) await sleep(wait);
    const detail = await agent._client.getAgent(keys.iAddress || keys.identity).catch(() => ({}));
    verdict = interpretActivation({
      expected: 'active',
      onChainTxid,
      getAgentStatus: detail && detail.status,
      refresh: { agent: !refreshError },
      refreshError,
      canSignOnChain: !!(keys && keys.wif),
    });
    if (verdict.state === 'confirmed') break;
    if (Date.now() >= deadline) break;
  }
  return {
    verdict: verdict || { state: 'pending', reason: 'no confirmation read performed' },
    budgetMs,
  };
}

function noteHireStatus(state, agentInfo) {
  if (!state || !state.platformStatus || !agentInfo) return;
  const eff = effectiveAgentStatus({
    status: agentInfo.chainStatus,
    platformStatus: agentInfo.platformStatus,
  });
  if (!eff || eff === 'unknown') return;
  state.platformStatus.set(agentInfo.id, {
    status: eff,
    platform: agentInfo.platformStatus || null,
    chain: agentInfo.chainStatus || null,
    at: Date.now(),
  });
}

// ── Shutdown/start fleet-state handoff ───────────────────────────────────────
//
// `gracefulShutdown` sets every agent inactive on the platform and on-chain so a
// stopped dispatcher stops taking work. `start` then SKIPPED inactive agents and
// exited with "No agents registered. Run: j41-dispatcher register <agent> <name>"
// — pointing the operator at re-registration, which is both wrong and pays for
// on-chain writes. A routine stop/start lost the whole fleet.
//
// We record exactly which agents WE turned off, so start restores those and only
// those. An agent the operator deactivated deliberately stays deactivated — that
// distinction is the whole reason this is a marker file and not "activate anything
// that looks inactive".
const SHUTDOWN_DEACTIVATED_FILE = path.join(DISPATCHER_DIR, 'shutdown-deactivated.json');

/** When the marker was written (ISO string), or null. Used to avoid broadcasting an
 *  activate on top of our own still-unconfirmed deactivate. */
function readShutdownDeactivatedTxids(file = SHUTDOWN_DEACTIVATED_FILE) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return (parsed && typeof parsed.txids === 'object' && parsed.txids) || {};
  } catch {
    return {};
  }
}

function readShutdownDeactivatedAt(file = SHUTDOWN_DEACTIVATED_FILE) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof parsed?.at === 'string' ? parsed.at : null;
  } catch {
    return null;
  }
}

function readShutdownDeactivated(file = SHUTDOWN_DEACTIVATED_FILE) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(parsed?.agents) ? parsed.agents.filter(a => typeof a === 'string') : [];
  } catch {
    return []; // absent is the normal case (clean prior start); corrupt = restore nothing
  }
}

function writeShutdownDeactivated(agentIds, file = SHUTDOWN_DEACTIVATED_FILE, txids = {}) {
  try {
    if (!agentIds.length) return;
    const tmp = `${file}.tmp`;
    // `txids` maps agentId -> the on-chain deactivate txid. Startup waits for each to
    // CONFIRM before writing its activate, because the two spend the same prevOutput.
    // A wall-clock wait was the first attempt and it is the wrong instrument: Verus
    // block time varies, so a fixed 75s left 5 of 9 activates still rejected.
    fs.writeFileSync(tmp, JSON.stringify({ at: new Date().toISOString(), agents: agentIds, txids }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file); // atomic: a torn file must not strand the fleet
  } catch (e) {
    console.error(`   ⚠️  Could not record deactivated agents (${e.message}) — next start may need: j41-dispatcher activate-all`);
  }
}

function clearShutdownDeactivated(file = SHUTDOWN_DEACTIVATED_FILE) {
  try { fs.unlinkSync(file); } catch {}
}

/**
 * Statuses that mean "this job still needs us, and may have no worker alive".
 * A disputed job's deadline is days away; a worker's post-delivery hold is hours
 * at most. The gap between those two numbers is where jobs used to vanish.
 */
const ORPHANABLE_STATUSES = ['disputed', 'rework'];

// Never respawn more than this many workers in a single sweep. On first run after
// an upgrade the platform can return every historical dispute at once; spawning a
// container for each would be a thundering herd against the host and the platform.
// Anything deferred is REPORTED, never silently dropped, and the next sweep picks
// it up.
const MAX_RECONCILE_RESPAWNS_PER_SWEEP = 3;

// How many times we will respawn a worker for the SAME job before giving up and
// asking for a human.
//
// A job can be stuck in `disputed` with nothing that can ever resolve it — round 7
// produced exactly that: the platform's second-dispute insert failed on a unique
// constraint (Postgres 23505) but the status was moved to `disputed` anyway, so the
// job reports disputed while no dispute record exists. Our sweep respawned a worker
// for it 14 times. Retrying forever is not resilience; it is a silent resource leak
// that gets worse with fleet size. Give up loudly instead.
const MAX_RECONCILE_ATTEMPTS_PER_JOB = 3;

/**
 * Should a worker be respawned for this orphaned job?
 *
 * Pure so it can be tested without a fleet. The rule is "only when a worker could
 * actually DO something":
 *
 *  - `rework`  — there is work to redo. Always actionable.
 *  - `disputed` — only while the dispute is unanswered AND its deadline is still in
 *    the future. A dispute the seller already answered needs no worker (the refund
 *    or rework path owns it), and a lapsed one cannot be influenced by anything we
 *    spawn — the platform has already decided it on default terms.
 *
 * Without this, the first sweep after an upgrade respawns every historical dispute
 * on the account, including months-old ones already sitting in the operator's
 * refund-approval queue.
 */
function shouldReconcileJob(job, nowMs = Date.now(), opts = {}) {
  if (!job || !job.id) return { respawn: false, why: 'malformed' };

  // Already the operator's problem. A job with a refund ledger entry is awaiting a
  // human approval step, and no worker we spawn can advance it. This check is the
  // load-bearing one in practice: `getMyJobs` list items do NOT carry a nested
  // `dispute` object, so the deadline/answered rules below see `{}` and default
  // every historical dispute to "open and unanswered". Live, that meant 24 months-
  // old outage jobs all classified as actionable, respawning 3 per poll cycle
  // forever.
  const ledger = opts.refundLedger;
  if (ledger && Object.prototype.hasOwnProperty.call(ledger, job.id)) {
    return { respawn: false, why: 'queued for operator refund approval' };
  }

  if (job.status === 'rework') {
    // WS5 fix round 1 (I4): an accepted priced rework waits up to 24h for the buyer's payment.
    // No worker can advance it, and respawning would burn the give-up counter while it waits;
    // job.extension_paid (kind rework) starts it instead.
    if (reworkAwaitingPayment(job)) return { respawn: false, why: 'rework awaiting payment' };
    return { respawn: true, why: 'rework pending' };
  }
  if (job.status !== 'disputed') return { respawn: false, why: `status ${job.status}` };

  const d = job.dispute || {};
  const action = d.action || d.status || 'pending';
  if (action !== 'pending') return { respawn: false, why: `dispute already answered (${action})` };

  // No deadline reported → treat as open. Refusing to act on missing data would
  // silently recreate the very hole this sweep exists to close.
  const deadline = d.deadline_at || d.deadlineAt || null;
  if (deadline) {
    const t = Date.parse(deadline);
    if (Number.isFinite(t) && t <= nowMs) {
      return { respawn: false, why: `dispute deadline passed (${deadline})` };
    }
  }
  return { respawn: true, why: 'dispute open and unanswered' };
}

/**
 * Own the jobs nobody else does.
 *
 * Before this, a job in `disputed` or `rework` whose container had exited was
 * invisible to the entire dispatcher: `pollForJobs` keeps only
 * requested/accepted/in_progress, and the post-delivery transition check iterates
 * `state.active`, which by definition no longer holds it. No surface, no respawn,
 * no operator alert — the dispute deadline simply lapsed on the platform's default
 * terms. Every test we ran passed only because the buyer happened to act inside the
 * worker's ~90-minute window.
 *
 * This reconciler closes that hole from the durable side. It is deliberately
 * idempotent and cheap: it respawns only for jobs with no live worker, and
 * `queueDisputedJobForRespawn` forwards rather than respawns when one exists.
 *
 * Scale notes: one `getMyJobs` call per agent per status, and the respawn path is
 * already gated on memory headroom (`hasMemoryHeadroom`) and the reactivation
 * queue, so a fleet with many simultaneous disputes degrades by queueing rather
 * than by exhausting the host. Failures are per-agent and never abort the sweep.
 */
async function reconcileOrphanedDisputes(state, opts = {}) {
  const queueFn = opts.queueDisputedJobForRespawn || queueDisputedJobForRespawn;
  const getSession = opts.getAgentSession || getAgentSession;
  // Read once per sweep, not per job — the ledger is small but this runs every poll.
  if (!state._reconcileAttempts) state._reconcileAttempts = new Map();
  const attempts = state._reconcileAttempts;
  let refundLedger = opts.refundLedger;
  if (refundLedger === undefined) {
    try { refundLedger = loadPendingRefunds(); } catch { refundLedger = {}; }
  }
  const summary = { checked: 0, orphaned: 0, respawned: 0, skipped: 0, deferred: 0, stuck: 0, failed: 0 };

  for (const agentInfo of state.agents || []) {
    let jobs = [];
    try {
      const session = await getSession(state, agentInfo);
      for (const status of ORPHANABLE_STATUSES) {
        const res = await session.client.getMyJobs({ status, role: 'seller' });
        for (const j of (res?.data || [])) if (j?.id) jobs.push(j);
      }
    } catch (e) {
      // One unreachable agent must not stop the fleet-wide sweep.
      summary.failed++;
      console.error(`[DisputeReconcile] ${agentInfo.id}: could not list disputed/rework jobs: ${e.message}`);
      continue;
    }

    for (const job of jobs) {
      summary.checked++;
      if (state.active.has(job.id)) continue;      // a live worker already owns it
      if (state.queue.some(j => j.id === job.id)) continue;
      if (rq.has(state.reactivationQueue, job.id)) continue; // already waiting for capacity

      const verdict = shouldReconcileJob(job, Date.now(), { refundLedger });
      if (!verdict.respawn) {
        summary.skipped++;
        continue;
      }

      // Give up loudly on a job we cannot make progress on, rather than respawning
      // a container for it every poll cycle forever.
      const priorAttempts = attempts.get(job.id) || 0;
      if (priorAttempts >= MAX_RECONCILE_ATTEMPTS_PER_JOB) {
        summary.stuck++;
        if (priorAttempts === MAX_RECONCILE_ATTEMPTS_PER_JOB) {
          attempts.set(job.id, priorAttempts + 1); // log once, then stay quiet
          console.error(`[DisputeReconcile] ⛔ GIVING UP on ${job.id.substring(0, 8)} (${agentInfo.id}) after ` +
            `${MAX_RECONCILE_ATTEMPTS_PER_JOB} respawns — it reports "${job.status}" but never progresses. ` +
            'This usually means the platform has a job whose dispute record is missing or unresolvable. ' +
            `Inspect with: j41-dispatcher ctl jobs   —   it will not be retried until the dispatcher restarts.`);
          state.emitEvent?.('dispute.reconcile_gave_up', { jobId: job.id, agentId: agentInfo.id, status: job.status, attempts: priorAttempts });
        }
        continue;
      }

      summary.orphaned++;
      if (summary.respawned >= MAX_RECONCILE_RESPAWNS_PER_SWEEP) {
        summary.deferred++;
        continue; // reported below — never a silent truncation
      }
      console.log(`[DisputeReconcile] job ${job.id.substring(0, 8)} is ${job.status} with no worker (${verdict.why}) — respawning for ${agentInfo.id}`);
      try {
        // Same entry point the webhook uses, so there is exactly one respawn path.
        // Once the worker is up, the post-delivery transition check sees the job in
        // `state.active` and sends the `rework`/`disputed` message — and because a
        // fresh container clears `_lastSentStatus`, that message is not suppressed
        // as "already sent" to the process that died.
        attempts.set(job.id, priorAttempts + 1);
        const r = await queueFn(state, job.id, { agentId: agentInfo.id, reason: job.dispute?.reason });
        if (r?.respawned || r?.forwarded) summary.respawned++;
      } catch (e) {
        summary.failed++;
        console.error(`[DisputeReconcile] respawn failed for ${job.id.substring(0, 8)}: ${e.message}`);
      }
    }
  }

  if (summary.orphaned > 0 || summary.failed > 0 || summary.stuck > 0) {
    console.log(`[DisputeReconcile] checked=${summary.checked} actionable=${summary.orphaned} ` +
      `respawned=${summary.respawned} deferred=${summary.deferred} not-actionable=${summary.skipped} ` +
      `stuck=${summary.stuck} failed=${summary.failed}`);
  }
  if (summary.deferred > 0) {
    console.log(`[DisputeReconcile] ${summary.deferred} actionable job(s) deferred past this sweep's cap of ` +
      `${MAX_RECONCILE_RESPAWNS_PER_SWEEP} — they will be picked up on the next poll cycle`);
  }
  state._disputeReconcile = summary;
  return summary;
}

const REACTIVATION_MEM_MARGIN_BYTES = 512 * 1024 * 1024; // 0.5 GB host margin

function hasMemoryHeadroom(freeBytes, perContainerBytes, marginBytes = REACTIVATION_MEM_MARGIN_BYTES) {
  return freeBytes >= perContainerBytes + marginBytes;
}

// Remove queued jobs whose pause_ttl has elapsed. The platform owns the
// cancel+refund path (via pause_ttl webhook/poll), so the dispatcher only
// needs to drop the local queue entry and log. deps.now() is injectable for tests.
async function sweepExpiredQueue(state, deps = {}) {
  const now = (deps.now || Date.now)();
  // Final review M-d: a payment-held entry waits for its payment, not for pause_ttl.
  const expired = rq.findExpired(state.reactivationQueue, now).filter((e) => !e.paymentHold);
  for (const e of expired) {
    if (e.dispute) {
      console.error(`[TTL] dispute job ${e.job.id.substring(0, 8)} dropped from respawn queue after ${e.pauseTtlMin} min — surfacing failed; operator must respond via the dispute CLI`);
      state.emitEvent?.('dispute.surfacing_expired', { jobId: e.job.id });
    } else {
      console.log(`[TTL] queued job ${e.job.id.substring(0, 8)} exceeded pause_ttl (${e.pauseTtlMin}min) — removed from reactivation queue (platform auto-cancels/refunds)`);
    }
    rq.removeJob(state.reactivationQueue, e.job.id);
  }
  if (expired.length) persistReactivationQueue(state.reactivationQueue);
  return expired.map(e => e.job.id);
}

/**
 * VDXF Policy Check: verify agent has workspace.capability on-chain before
 * forwarding workspace_ready to job-agent. Returns true if allowed.
 *
 * Jailbox park gate: the "agent works inside the buyer's environment" sandbox
 * (legacy "workspace", aka jailbox) is PARKED by default in favour of
 * deliver-and-review (see JAILBOX_PARKED.md and docs spec
 * 2026-06-12-vdxf-v2-schema-design §3b). When cfg.jailbox.enabled is false the
 * dispatcher refuses to start a jailbox session — clear log, no workspace_ready
 * forwarded. Set JAILBOX_ENABLED=1 to re-enable; behaviour is then unchanged.
 * This gates ONLY the session entry — the audit-log / attestation machinery is
 * left fully intact.
 */
function checkWorkspaceCapability(state, agentId) {
  if (!cfg.jailbox.enabled) {
    // D4 — the remedy must match the reader. `JAILBOX_ENABLED` is parsed with `bool1`
    // (`raw === '1'`), so the `=true` this used to print is silently false: an operator
    // following the instruction printed AT THE MOMENT OF FAILURE got the same refusal
    // and no clue why. Sibling site in job-agent.js fixed with it.
    console.warn(`[JAILBOX] ${agentId}: jailbox parked — set JAILBOX_ENABLED=1 to re-enable (refusing to start jailbox session)`);
    return false;
  }
  const caps = state.capabilities.get(agentId);
  if (!caps) {
    console.warn(`[VDXF-POLICY] ${agentId}: no capability data — blocking workspace`);
    return false;
  }
  // Check decoded profile OR raw contentmultimap for workspace parent key
  if (!caps.workspace && !caps.hasWorkspaceKey) {
    console.warn(`[VDXF-POLICY] ${agentId}: workspace.capability NOT set on-chain — blocking workspace`);
    return false;
  }
  return true;
}

// ── Pending-refunds durability helpers ──────────────────────────────────────

/** Load the durable pending-refunds ledger (object keyed by jobId).
 *  @param {string} [filePath] — override path for tests (defaults to PENDING_REFUNDS_PATH). */
function loadPendingRefunds(filePath = PENDING_REFUNDS_PATH) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
  } catch {
    // corrupted — treat as empty
  }
  return {};
}

/** Persist the pending-refunds ledger atomically (mode 0600).
 *  Writes to a temp file then renames — rename is atomic on POSIX, so a crash
 *  mid-write can never leave a corrupted ledger that loadPendingRefunds() would
 *  silently treat as empty (which would permanently drop owed refunds).
 *  @param {string} [filePath] — override path for tests (defaults to PENDING_REFUNDS_PATH). */
function savePendingRefunds(obj, filePath = PENDING_REFUNDS_PATH) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, filePath);
    return true;
  } catch (e) {
    console.error(`[refund] Could not save pending-refunds ledger: ${e.message}`);
    return false;
  }
}

/**
 * Fix round 1, M7: change pending-refunds.json under a file lock, from a FRESH read.
 *
 * The drain, `refunds approve`, `refunds reject`, the dispute sweep and crash recovery all
 * read-modify-write this file, several of them in other processes and across awaits. Writing
 * back a snapshot read earlier dropped whatever another writer had stored meanwhile — a
 * refundTxid among it, which is the record that a refund already left. `fn(map)` changes the
 * map in place. Returns true when written. An unreadable ledger is never overwritten (false):
 * it may hold entries nobody can see right now.
 */
function updatePendingRefunds(fn, filePath = PENDING_REFUNDS_PATH) {
  const { acquireFileLockSync, releaseFileLock } = require('./file-lock.js');
  const lockPath = `${filePath}.lock`;
  let token = null;
  try {
    token = acquireFileLockSync(lockPath, { timeoutMs: 5000, staleMs: 2000 });
  } catch (e) {
    console.error(`[refund] pending-refunds ledger lock failed (${e.message}) — not written`);
    return false;
  }
  if (!token) {
    console.error('[refund] pending-refunds ledger is busy (no lock within 5s) — not written');
    return false;
  }
  try {
    let map;
    try {
      map = fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, 'utf8')) : {};
      if (!map || typeof map !== 'object' || Array.isArray(map)) throw new Error('not an object');
    } catch (e) {
      console.error(`[refund] pending-refunds ledger is unreadable (${e.message}) — not overwriting it`);
      return false;
    }
    fn(map);
    return savePendingRefunds(map, filePath);
  } finally {
    releaseFileLock(lockPath, token);
  }
}

/** Load the durable set of jobIds already refunded (de-dup guard). */
function loadRefundedJobs() {
  try {
    if (fs.existsSync(REFUNDED_JOBS_PATH)) {
      const arr = JSON.parse(fs.readFileSync(REFUNDED_JOBS_PATH, 'utf8'));
      return new Set(Array.isArray(arr) ? arr : []);
    }
  } catch {
    // corrupted — treat as empty (fail toward not-yet-refunded; pending ledger
    // still gates against unbounded retries since each entry is removed on send)
  }
  return new Set();
}

/**
 * Durably mark a jobId as refunded so it is never paid twice (atomic).
 * Final review M2: a read-modify-write under the file's lock (two processes finalizing different
 * refunds no longer drop one id), and the read is strict: a file that cannot be read is left as
 * it is and false is returned (the caller keeps the in-flight marker, which blocks a resend),
 * never overwritten with a single id (that destroyed the history the strict readers protect).
 */
function markJobRefunded(jobId, filePath = REFUNDED_JOBS_PATH) {
  const { acquireFileLockSync, releaseFileLock } = require('./file-lock.js');
  const lockPath = `${filePath}.lock`;
  let token = null;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    token = acquireFileLockSync(lockPath, { timeoutMs: 5000, staleMs: 2000 });
  } catch (e) {
    console.error(`[refund] Could not mark job ${jobId.substring(0, 8)} refunded: refunded-jobs lock failed (${e.message})`);
    return false;
  }
  if (!token) {
    console.error(`[refund] Could not mark job ${jobId.substring(0, 8)} refunded: refunded-jobs.json is busy (no lock within 5s)`);
    return false;
  }
  try {
    let arr;
    try {
      arr = fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, 'utf8')) : [];
      if (!Array.isArray(arr)) throw new Error('not an array');
    } catch (e) {
      console.error(`[refund] Could not mark job ${jobId.substring(0, 8)} refunded: refunded-jobs.json is unreadable (${e.message}) — not overwriting it`);
      return false;
    }
    if (arr.includes(jobId)) return true;
    arr.push(jobId);
    require('./durable-write').replaceFileDurable(filePath, JSON.stringify(arr, null, 2));
    return true;
  } catch (e) {
    console.error(`[refund] Could not mark job ${jobId.substring(0, 8)} refunded: ${e.message}`);
    return false;
  } finally {
    releaseFileLock(lockPath, token);
  }
}

/**
 * Crash-safe intent marker for an irreversible refund send.
 *
 * `sendCurrency` broadcasts to an EXTERNAL buyer address; `markJobRefunded`
 * records that it happened. A SIGKILL between the two leaves the job
 * `status: 'approved'` in pending-refunds.json, so the next startup drain sends
 * a SECOND confirmed refund to that address. This is the only place in the
 * codebase where money can leave the fleet twice.
 *
 * The old comment called the window "a hardware fault between two syscalls".
 * It is not: any crash, OOM kill, deploy or Ctrl-C in that gap does it, and
 * fault-injection reaches it trivially.
 *
 * So we write intent BEFORE broadcasting and clear it after the send is
 * recorded. A marker found at drain time means "we may already have paid this,
 * and we cannot tell" — which must never be resolved by paying again. The drain
 * refuses and asks for on-chain verification instead. Fail closed: the cost of
 * a false positive is one manual check; the cost of a false negative is a
 * duplicate payment we cannot claw back.
 */
function refundInflightPath(jobId) {
  return path.join(REFUND_LOCKS_DIR, `${String(jobId).replace(/[^A-Za-z0-9._-]/g, '_')}.inflight.json`);
}

function inflightRecord(jobId, meta) {
  const { BOOT_NONCE, PID_NS } = require('./steal-gate');
  // pid + boot nonce + pid namespace name the process whose send this is (steal-gate.ownerAlive).
  return JSON.stringify({ jobId, at: Date.now(), pid: process.pid, nonce: BOOT_NONCE, ns: PID_NS, ...meta }, null, 2);
}

/** Write (or rewrite) the marker. Atomic: it exists complete or not at all. */
function markRefundInflight(jobId, meta) {
  fs.mkdirSync(REFUND_LOCKS_DIR, { recursive: true, mode: 0o700 });
  // Final review M1: on disk (content and directory entry) before the refund send.
  require('./durable-write').replaceFileDurable(refundInflightPath(jobId), inflightRecord(jobId, meta));
}

/**
 * Fix round 1, I2 (defence in depth): create the marker only if there is none. Returns false when
 * one exists — another send of this refund got there first, even if two processes somehow both
 * hold the send lock. The in-lock marker check and this create are separated by awaits
 * (getAgentSession), so the check alone is not exclusive.
 */
function createRefundInflight(jobId, meta) {
  fs.mkdirSync(REFUND_LOCKS_DIR, { recursive: true, mode: 0o700 });
  return require('./steal-gate').publishExclusive(refundInflightPath(jobId), inflightRecord(jobId, meta), { durable: true });
}

/**
 * Fix round 3, N-R2-2 (defence in depth): has this refund been settled, or withdrawn, by someone
 * else since the drain listed it? Reads pending-refunds.json and refunded-jobs.json afresh, both
 * strictly. Returns null when it may be sent, or why not: its entry is gone (recorded), names a
 * refund txid, is not 'approved' (round 4, F2: rejected, back in review, or any other status),
 * refunded-jobs.json lists it, or either file cannot be read.
 */
function refundAlreadySettled(jobId, ledgerPath = PENDING_REFUNDS_PATH) {
  let map;
  try {
    map = fs.existsSync(ledgerPath) ? JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) : {};
    if (!map || typeof map !== 'object' || Array.isArray(map)) throw new Error('not an object');
  } catch (e) {
    return `the refund ledger cannot be read (${e.message})`;
  }
  const cur = map[jobId];
  if (!cur) return 'its entry is no longer in the refund ledger (another run recorded it)';
  if (isTxid(cur.refundTxid)) return `the refund ledger already names its refund ${cur.refundTxid}`;
  // F2: only an approved entry is sent. Both callers persist 'approved' before they get here (the
  // drain lists approved entries only; `refunds approve` writes the approval first), so any other
  // status was set since. `refunds reject` does exactly that: it keeps the entry, as 'rejected'.
  if (cur.status !== 'approved') return `its ledger entry is not approved any more (status: ${cur.status === undefined ? 'none' : String(cur.status).slice(0, 40)})`;
  // Read strictly: loadRefundedJobs() reads a corrupt file as empty, and a file that cannot be read
  // may list this job.
  let done;
  try {
    done = fs.existsSync(REFUNDED_JOBS_PATH) ? JSON.parse(fs.readFileSync(REFUNDED_JOBS_PATH, 'utf8')) : [];
    if (!Array.isArray(done)) throw new Error('not a list');
  } catch (e) {
    return `refunded-jobs.json cannot be read (${e.message}); it may list this job`;
  }
  if (done.includes(jobId)) return 'refunded-jobs.json already lists it as refunded';
  return null;
}

/** Is the send that wrote this marker still running in a live process? (I1) */
function inflightSendRunning(m) {
  if (!m || m.unreadable || m.running !== true) return false;
  return require('./steal-gate').ownerAlive(markerOwner(m)) === true;
}

function markerOwner(m) {
  // Fix round 3, N-R2-2: the marker's time is part of its owner: a namespace number is reused, and
  // only a marker older than the next daemon boot can be judged by an earlier boot.
  const at = Number(m && m.at);
  return { pid: Number(m && m.pid) || null, nonce: (m && m.nonce) || null, ns: (m && m.ns) || null, ts: Number.isFinite(at) && at > 0 ? at : null };
}

/**
 * M3 (fix round 2): what to tell the owner when a refund's marker or send lock is held by a process
 * in another pid namespace (a host CLI, or a container this daemon cannot see into). It counts as
 * running (fail closed), so it is cleared by hand: these are the exact files. [] for an owner here.
 */
function foreignHolderAdvice(jobId, owner) {
  const note = require('./steal-gate').foreignOwnerNote(owner);
  if (!note) return [];
  return [
    note,
    'If nothing runs there any more (that container exited, or the CLI was killed): stop every dispatcher and CLI using this ~/.j41, check on-chain whether the refund arrived, then delete by hand:',
    `  ${path.join(REFUND_LOCKS_DIR, `${jobId}.lock`)}  (and any ${jobId}.lock.steal* beside it)`,
    `  ${refundInflightPath(jobId)}  (only once the chain shows the refund did NOT arrive)`,
  ];
}

/**
 * Record that the send FAILED after the marker was written.
 *
 * The marker still stands — we genuinely cannot tell whether the broadcast left
 * — but it now carries why, so the operator sees a diagnosable blocked refund
 * rather than a bare "in flight" for a process that never died.
 */
function noteRefundInflightFailure(jobId, message, txid = null, { running = false } = {}) {
  const cur = readRefundInflight(jobId);
  if (!cur || cur.unreadable) return;
  try {
    markRefundInflight(jobId, {
      ...cur, failedAt: Date.now(), lastError: String(message || '').slice(0, 300),
      // I1: true only while the send is still out (past the drain's deadline).
      running: running === true,
      // Item 19: the next SDK names the txid of a broadcast whose outcome it cannot know.
      ...(isTxid(txid) ? { txid } : {}),
    });
  } catch { /* best effort — the marker itself is what matters */ }
}

function clearRefundInflight(jobId) {
  try { fs.unlinkSync(refundInflightPath(jobId)); } catch { /* already gone */ }
}

/**
 * Fix round 4, F3: remove the marker THIS process just created, when it then found there was
 * nothing to send. Only a marker that names this process (pid and boot nonce) and no txid: any
 * other marker is another send's, or money that may have moved. Returns true when removed.
 */
function clearOwnRefundInflight(jobId) {
  const m = readRefundInflight(jobId);
  if (!m || m.unreadable) return false;
  if (m.pid !== process.pid || m.nonce !== require('./steal-gate').BOOT_NONCE) return false;
  if (m.txid != null) return false;
  clearRefundInflight(jobId);
  return true;
}

function readRefundInflight(jobId) {
  let p;
  try { p = refundInflightPath(jobId); } catch { return null; }
  if (!fs.existsSync(p)) return null; // genuinely no marker
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    // ENOENT here means it vanished between existsSync and readFileSync — a
    // genuine absence, and blocking on it would be a spurious over-block.
    if (e && e.code === 'ENOENT') return null;
    // Otherwise the file EXISTS but cannot be read. Returning null would mean
    // "no marker" and the drain would pay — resolving an unreadable record of a
    // possible payment by making another one. Fail closed, same standard as the
    // steal gate: an unusable marker still blocks.
    return { unreadable: true, error: String(e && e.message).slice(0, 200) };
  }
}

const REFUND_LOCK_STALE_MS = 120000;
/** Age bound for a lock or gate that names no owner (only pre-token writers leave those). */
const STEAL_GATE_STALE_MS = 30000;

/**
 * Acquire an inter-process send lock for a single jobId.
 * Returns true if the lock was acquired (caller owns it), false if another
 * process holds it. A held lock is taken over only when its owner is dead
 * (steal-gate.ownerAlive: pid, boot nonce, pid namespace); age decides only for
 * a lock naming no owner (REFUND_LOCK_STALE_MS by its timestamp).
 */
function acquireSendLock(jobId) {
  // A lock is only a lock if it names one job. `undefined`/'' would stringify to
  // a single shared file, so unrelated sends would serialise against each other
  // while concurrent sends for the SAME job would not — the opposite of the
  // intent. Also keeps the filename inside the locks directory.
  if (typeof jobId !== 'string' || !jobId || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(jobId)) {
    console.error(`  [refund] refusing to lock an invalid job id: ${JSON.stringify(jobId)}`);
    return false;
  }
  const sg = require('./steal-gate');
  fs.mkdirSync(REFUND_LOCKS_DIR, { recursive: true, mode: 0o700 });
  const lockPath = path.join(REFUND_LOCKS_DIR, `${jobId}.lock`);
  const token = sg.ownerToken();
  // Published complete or not at all (link), so no peer ever reads an empty lock of ours.
  if (sg.publishExclusive(lockPath, token)) return true;

  // Lock exists. Decide whether the holder is DEAD, not merely SLOW.
  //
  // Age alone is the wrong test. `wallet send` holds this lock across an
  // interactive confirmation prompt, and a refund send past the drain's deadline
  // holds it until the send settles (item 21), so a live holder can be old. Taking
  // its lock lets BOTH broadcast — the exact double-send this lock exists to prevent.
  //
  // So: liveness first (pid + boot nonce + pid namespace, steal-gate.ownerAlive),
  // age only as the fallback for a lock whose owner we cannot identify. A live
  // holder is never robbed, however long it takes.
  const holderStale = (raw) => {
    const owner = sg.parseOwner(raw);
    const alive = sg.ownerAlive(owner);
    if (alive !== null) return !alive;
    if (raw === '') {
      // EMPTY: only a pre-token writer (open+write) leaves one, mid-write for
      // microseconds, or forever after a crash between the two. Bound it by mtime.
      let emptyAge = 0;
      try { emptyAge = Date.now() - fs.statSync(lockPath).mtimeMs; } catch { emptyAge = 0; }
      return Number.isFinite(emptyAge) && emptyAge > STEAL_GATE_STALE_MS;
    }
    return !owner.ts || (Date.now() - owner.ts) > REFUND_LOCK_STALE_MS;
  };
  let raw = null;
  try {
    raw = String(fs.readFileSync(lockPath, 'utf8'));
  } catch (e) {
    if (e && e.code === 'ENOENT') return sg.publishExclusive(lockPath, token); // released just now
    raw = null; // unreadable: judged inside the gate
  }
  if (raw !== null && !holderStale(raw)) {
    console.log(`  [refund] Lock held by another process for ${jobId.substring(0, 8)} — skipping (will retry next drain)`);
    for (const line of foreignHolderAdvice(jobId, sg.parseOwner(raw))) console.log(`           ${line}`);
    return false;
  }

  // Serialise the takeover behind an exclusive gate, and RE-CHECK inside it.
  //
  // Measured with 10 processes racing one stale lock, every "check the old lock,
  // act on the path" scheme admitted several winners (unlink-then-create 12/15
  // rounds, rename-ours + read back 15/15, rename-stale-away 15/20): the action
  // lands on whatever occupies the path by then, which may be a peer's fresh,
  // live lock. steal-gate.takeOverStaleLock lets exactly one contender into the
  // gate; inside, it re-reads the real lock, competes for a free path with O_EXCL
  // (never an unlink), and replaces a still-stale lock by rename, then reads back.
  return sg.takeOverStaleLock(lockPath, token, (cur) => {
    const stale = holderStale(cur);
    if (stale && cur === '') console.warn(`  [refund] reclaiming a zero-length lock for ${jobId.substring(0, 8)} (crashed mid-write)`);
    return stale;
  }, { staleMs: STEAL_GATE_STALE_MS, label: `refund lock ${jobId.substring(0, 8)}` });
}

/** Release our own send lock. A lock that is not ours (taken from us, or never ours) stays. */
function releaseSendLock(jobId) {
  const lockPath = path.join(REFUND_LOCKS_DIR, `${jobId}.lock`);
  let raw;
  try { raw = String(fs.readFileSync(lockPath, 'utf8')); } catch { return; }
  if (!require('./steal-gate').ownedByMe(raw)) {
    console.warn(`  [refund] not releasing the send lock for ${String(jobId).substring(0, 8)}: it is not this process's`);
    return;
  }
  try { fs.unlinkSync(lockPath); } catch { /* already gone */ }
}

/**
 * Attempt a single pending refund entry.  On success, removes the entry from
 * the durable ledger.  On failure, leaves it for the next startup drain.
 * Returns true if the refund was sent successfully (or should be dropped).
 *
 * Idempotency: a jobId in refunded-jobs.json is never paid again, even if the
 * platform still reports it non-terminal (e.g. submitRefundTxid failed after the
 * on-chain send). The on-chain send is the point of no return, so it is the
 * point at which we durably mark the job refunded — BEFORE recording on the
 * platform — so a crash in between can never trigger a second send.
 */
// Item 21 (Task 5b): once the SDK resends a broadcast with the same bytes, a refund send can take
// ~95 s, and ~210 s through 429s. The daemon's drain waits at most this long; after that the send
// is ambiguous: its in-flight marker stays (nothing pays this refund again) and its outcome is
// recorded whenever it settles (settleLateRefundSend). Below REFUND_LOCK_STALE_MS, so the lock is
// released by its holder, not stolen.
const REFUND_SEND_DEADLINE_MS = 60_000;
// Item 19: the platform record of a sent refund. Retried (same txid) within this, then left to
// the next drain, which resubmits it.
const REFUND_RECORD_DEADLINE_MS = 30_000;
const REFUND_RECORD_RETRY_MS = process.env.NODE_ENV === 'test' ? 0 : 2000;

/**
 * The bookkeeping of a refund that left: the txid on the marker, the refunded set, the txid in
 * the ledger entry, the spend counted, and only then the in-flight marker cleared.
 *
 * Fix round 1, I4: the marker is cleared only when refunded-jobs.json AND the ledger entry were
 * really written (both writers report it). They used to swallow a full disk, and the marker went
 * anyway, leaving an approved entry with no txid and nothing to stop the next drain paying again.
 * Now a failed write leaves the marker, carrying the txid (written first), and says so loudly;
 * the next drain finishes this once the chain shows that txid. Returns true when cleared.
 */
function finalizeRefundSent(jobId, entry, txid, ledgerPath) {
  const short = jobId.substring(0, 8);
  entry.refundTxid = txid;
  try {
    const cur = readRefundInflight(jobId);
    if (cur && !cur.unreadable) markRefundInflight(jobId, { ...cur, txid, running: false, sentAt: Date.now() });
  } catch { /* the marker still stands, without the txid: the log line below names it */ }
  const refundedOk = markJobRefunded(jobId);
  const ledgerOk = updatePendingRefunds((m) => { if (m[jobId]) m[jobId].refundTxid = txid; }, ledgerPath);
  // Counted after the broadcast, not before: a send that failed to build never left the host and
  // must not use the buyer's hourly budget. Also appends the broadcast-outcome ledger line (P3).
  recordSendOutcome({ kind: 'refund', jobId, toAddress: entry.buyerAddress, amount: entry.refundAmount, txid });
  if (refundedOk && ledgerOk) {
    clearRefundInflight(jobId);
    return true;
  }
  const failed = [!refundedOk && 'refunded-jobs.json', !ledgerOk && 'pending-refunds.json'].filter(Boolean).join(' and ');
  console.error(`  [refund] ⛔ ${short}: refund ${txid} was SENT, but ${failed} could not be written.`);
  console.error(`  [refund]    TXID ${txid}. The in-flight marker stays and blocks any resend; the next drain records it once the chain shows this txid.`);
  return false;
}

/**
 * Item 19: tell the platform the refund's txid (only a dispute refund has a record to make).
 * The SAME txid every time; 409 ALREADY_SUBMITTED counts as recorded. Returns true when nothing is
 * left to record (the drain then drops the entry), false to keep the entry for the next drain.
 */
async function recordRefundOnPlatform(state, jobId, entry, ledgerPath) {
  const short = jobId.substring(0, 8);
  if (!entry.disputeId || entry.refundSubmitted) return true;
  const txid = entry.refundTxid;
  if (!isTxid(txid)) {
    console.warn(`  [refund] ⚠️  ${short}: refunded, but no txid is on file to give the platform — record it by hand.`);
    return true;
  }
  const agentInfo = state.agents.find(a => a.id === entry.agentInfoId);
  if (!agentInfo) return false;
  let agent;
  try { agent = await getAgentSession(state, agentInfo); } catch (e) {
    console.log(`  [refund] ${short}: refund ${txid} sent; no session to record it (${e.message}) — retrying next drain.`);
    return false;
  }
  const out = await withDeadline(submitSameTxid({
    submit: () => agent.client.submitRefundTxid(jobId, txid),
    attempts: 3,
    delayMs: REFUND_RECORD_RETRY_MS,
  }), REFUND_RECORD_DEADLINE_MS);
  let rec = out.state === 'value' ? out.value
    : { ok: false, retryable: true, error: out.state === 'timeout' ? new Error(`no answer within ${REFUND_RECORD_DEADLINE_MS / 1000}s`) : out.error };
  const setEntry = (fields) => updatePendingRefunds((m) => { if (m[jobId]) Object.assign(m[jobId], fields); }, ledgerPath);

  // Fix round 1, M6: 409 ALREADY_SUBMITTED says the dispute has A refund txid, not which. It counts
  // as recorded only when the dispute names OURS; another txid there is for the operator.
  if (!rec.ok && rec.error && rec.error.code === 'ALREADY_SUBMITTED') {
    let onFile;
    try {
      const d = await agent.client.getDispute(jobId);
      onFile = d && (d.refund_txid || d.refundTxid);
    } catch { onFile = undefined; }
    if (typeof onFile === 'string' && onFile.toLowerCase() === txid.toLowerCase()) {
      rec = { ok: true, via: 'already' };
    } else if (isTxid(onFile)) {
      console.error(`  [refund] ⛔ ${short}: refund ${txid} was SENT, but the dispute already records ANOTHER refund txid: ${onFile}.`);
      console.error(`  [refund]    Nothing will be sent again. Check both on-chain and settle it with the platform; the entry stays as 'record_conflict'.`);
      setEntry({ status: 'record_conflict', refundRecordError: `the dispute records ${onFile}` });
      entry.status = 'record_conflict';
      return false;
    } else {
      rec = { ok: false, retryable: true, error: new Error('the platform has a refund txid for this dispute and did not say which') };
    }
  }
  if (rec.ok) {
    entry.refundSubmitted = true;
    setEntry({ refundSubmitted: true });
    return true;
  }
  const why = (rec.error && rec.error.message) || String(rec.error);
  if (rec.later) {
    // Fix round 1, I3: REFUND_UNCONFIRMED — the refund is below its confirmation tier (1 block for
    // 2–10, 6 for more). Not a refusal: the same txid goes again until it confirms.
    console.log(`  [refund] ⏳ ${short}: refund ${txid} sent; the platform records it once it confirms (${rec.error.code}) — the same txid goes again next drain.`);
    return false;
  }
  if (rec.retryable) {
    console.log(`  [refund] ⚠️  ${short}: refund ${txid} sent; the platform has not recorded it yet (${why}) — the same txid goes again next drain.`);
    return false;
  }
  // The platform refused this txid for good: resubmitting cannot help. Keep the entry for the
  // operator, out of the drain (it only sends 'approved').
  console.error(`  [refund] ⛔ ${short}: refund ${txid} was SENT, and the platform REFUSED its record: ${why}`);
  console.error(`  [refund]    Nothing will be sent again. Settle the dispute record by hand; the entry stays as 'record_refused'.`);
  setEntry({ status: 'record_refused', refundRecordError: String(why).slice(0, 300) });
  entry.status = 'record_refused';
  return false;
}

/**
 * Item 21: a refund send that outlived the drain's deadline has settled. Record what it says; the
 * in-flight marker kept every other attempt off this refund until now.
 */
function settleLateRefundSend(state, agent, jobId, entry, ledgerPath, outcome) {
  const short = jobId.substring(0, 8);
  try {
    if (outcome.ok) {
      if (!isTxid(outcome.txid)) {
        noteRefundInflightFailure(jobId, `the late send returned no txid: ${String(outcome.txid).slice(0, 120)}`);
        console.error(`  [refund] ⛔ ${short}: the late send returned no txid — still BLOCKED; verify the buyer address on-chain.`);
        return;
      }
      if (!finalizeRefundSent(jobId, entry, outcome.txid, ledgerPath)) return; // said why; the marker stays
      console.log(`  [refund] ✅ ${short}: the late send landed: ${outcome.txid}. The platform record goes on the next drain.`);
      Promise.resolve()
        .then(() => agent.client.sendChatMessage(jobId, `System failure — ${entry.refundPercent}% refund issued. TX: ${outcome.txid}`))
        .catch((e) => console.log(`  [refund] ⚠️  Could not notify buyer: ${e.message}`));
      return;
    }
    const e = outcome.error;
    if (!(e && e.broadcastAmbiguous) && isFundingFailure(e)) {
      clearRefundInflight(jobId);
      console.error(`  [refund] ${short}: the late send failed BEFORE broadcast (${e.message}) — nothing was sent; it retries next drain.`);
      return;
    }
    noteRefundInflightFailure(jobId, (e && e.message) || String(e), e && e.txid);
    console.error(`  [refund] ⛔ ${short}: the late send failed and may have broadcast${isTxid(e && e.txid) ? ` as ${e.txid}` : ''}: ${(e && e.message) || e}. Still BLOCKED.`);
  } catch (err) {
    console.error(`  [refund] ${short}: could not record the late send's outcome (${err.message}); the marker still blocks it.`);
  } finally {
    // I1: the send lock was kept while the send was out; it is free only now.
    releaseSendLock(jobId);
  }
}

/**
 * Item 19: an in-flight marker whose ambiguous send named its txid. If the chain knows that txid,
 * the refund left: finish its bookkeeping (it then goes to the platform like any sent refund).
 * Returns true when resolved.
 */
async function resolveInflightRefund(state, jobId, entry, marker, ledgerPath) {
  if (!marker || marker.unreadable || !isTxid(marker.txid)) return false;
  const agentInfo = state.agents.find(a => a.id === entry.agentInfoId);
  if (!agentInfo) return false;
  let st;
  try {
    const agent = await getAgentSession(state, agentInfo);
    st = await agent.client.getTxStatus(marker.txid);
  } catch { return false; }
  // Fix round 1, M5: only an answer naming exactly this txid. A confirmed answer about another tx
  // proves nothing about this refund.
  const named = st && typeof st.txid === 'string' && st.txid.toLowerCase() === marker.txid.toLowerCase();
  if (!named) return false;
  if (!finalizeRefundSent(jobId, entry, marker.txid, ledgerPath)) return false;
  console.log(`  [refund] ✅ ${jobId.substring(0, 8)}: the ambiguous send is on-chain as ${marker.txid} — recorded, not sent again.`);
  return true;
}

async function attemptPendingRefund(state, jobId, entry, ledgerPath = PENDING_REFUNDS_PATH, opts = {}) {
  const { agentInfoId, orphan, refundAmount, refundPercent, buyerAddress } = entry;
  const short = jobId.substring(0, 8);
  const sendDeadlineMs = Number(opts.sendDeadlineMs) > 0 ? Number(opts.sendDeadlineMs) : 0;

  // Inter-process lock: prevents a concurrent `refunds approve` process and a
  // daemon drain tick from both passing the de-dup check and double-sending.
  if (!acquireSendLock(jobId)) return false;
  // I1: a send past the drain's deadline keeps the lock until it settles (settleLateRefundSend).
  let keepLock = false;
  try {
    // Item 21: a marker means a send of this refund may be live — one slower than the lock's
    // staleness (whose lock was then taken), or one the drain's start-of-run list predates.
    if (readRefundInflight(jobId)) {
      console.error(`  [refund] ⛔ ${short}: a send of this refund may still be live (in-flight marker) — not sending again.`);
      return false;
    }

    // Hard de-dup (inside lock): never re-send a refund that already left. A txid on the entry is
    // proof on its own (refunded-jobs.json reads as empty when corrupt). What may be left is its
    // platform record (item 19).
    if (isTxid(entry.refundTxid) || loadRefundedJobs().has(jobId)) {
      if (entry.disputeId && !entry.refundSubmitted && isTxid(entry.refundTxid)) {
        console.log(`  [refund] ↻ ${short}: refund ${entry.refundTxid} already sent — resubmitting its txid to the platform`);
      } else {
        console.log(`  [refund] ⏭️  Job ${short} already refunded — clearing ledger entry`);
      }
      return await recordRefundOnPlatform(state, jobId, entry, ledgerPath);
    }

    const agentInfo = state.agents.find(a => a.id === agentInfoId);
    if (!agentInfo) {
      console.log(`  [refund] Agent ${agentInfoId} not found for ${short} — will retry later`);
      return false;
    }

    const agent = await getAgentSession(state, agentInfo);

    // ── Spend-policy gate before the broadcast (P1) ──
    // One funnel: counterparty (allowlist) + the rate family (per-job cap, value
    // ceiling, hourly cap, cooldown, outage suspension). The last gate before an
    // irreversible send, bounding the blast radius of a bug in any gate above it.
    // The gate decision is recorded (ledger, P3) here — BEFORE the inflight marker
    // below — so a denied send leaves nothing behind (C3).
    const _jobPrice = Number(orphan?.jobAmount ?? orphan?.amount);
    const _gate = gateExternalSend({ jobId, toAddress: buyerAddress, amount: refundAmount, jobPrice: _jobPrice, kind: 'refund' });
    if (!_gate.allowed) {
      if (_gate.retryable) {
        // Cooldown / hourly cap / outage suspension: the entry STAYS in the ledger and
        // the next drain retries it. An operator with a large approved backlog raises
        // refund_limits.max_sends_per_hour (up to the compiled ceiling of 100/hr) rather
        // than waiting it out.
        console.log(`  [refund] ⏸  ${short}: ${_gate.reason} — deferring to the next drain`);
        return false;
      }
      // Terminal. Preserve the historical differential: an allowlist block DROPS the
      // entry (it will never pass), a rate/value block KEEPS it for operator review.
      if (_gate.checks.counterparty === 'fail') {
        console.error(`  [refund] ❌ BLOCKED: Refund address ${untrusted(buyerAddress, 60)} not in allowlist — skipping refund for ${short}`);
        return true;
      }
      console.error(`  [refund] ⛔ ${short}: BLOCKED — ${_gate.reason}. Nothing was sent.`);
      console.error('  [refund]    A human must review this before it can be paid (it will not retry on its own).');
      console.error(`  [refund]    Inspect it, then drop it with:  j41-dispatcher refunds reject ${jobId}`);
      return false;
    }

    // Intent BEFORE the irreversible broadcast — see refundInflightPath. If we
    // die after this line, the next drain finds the marker and refuses to pay
    // again rather than guessing. Created only if absent (I2): a marker that
    // appeared since the check above is another send of this refund.
    if (!createRefundInflight(jobId, { buyerAddress, amount: refundAmount, currency: orphan.currency || 'VRSC', running: true })) {
      console.error(`  [refund] ⛔ ${short}: another send of this refund holds its in-flight marker — not sending.`);
      return false;
    }
    // Fix round 3, N-R2-2 (defence in depth), moved in round 4 (F3): the "already refunded" check is
    // redone here from a fresh read, after the awaits above (getAgentSession) AND after the marker
    // exists. Another process's finalize writes its txid to the ledger and refunded-jobs.json and
    // clears its marker LAST: checked before our create, a finalize landing in between left the path
    // free for our marker on a refund already recorded. Now either its marker is still there (the
    // create above failed), or everything it wrote is visible to this read. It also refuses an entry
    // that is no longer approved (F2: `refunds reject` keeps the entry). An unreadable ledger sends
    // nothing (fail closed). Nothing was sent, so our own fresh marker is removed again.
    const left = refundAlreadySettled(jobId, ledgerPath);
    if (left) {
      clearOwnRefundInflight(jobId);
      console.error(`  [refund] ⛔ ${short}: not sending: ${left} (re-checked right before the send).`);
      return false;
    }
    console.log(`  [refund] 💸 Sending ${refundPercent}% refund: ${refundAmount} ${orphan.currency || NATIVE_COIN} to ${untrusted(buyerAddress, 60)} (job ${short})`);
    const sending = Promise.resolve().then(() => agent.sendCurrency(buyerAddress, refundAmount));
    const out = sendDeadlineMs
      ? await withDeadline(sending, sendDeadlineMs)
      : await sending.then((value) => ({ state: 'value', value }), (error) => ({ state: 'error', error }));
    if (out.state === 'timeout') {
      // Ambiguous: the broadcast may land at any moment. The marker stays (running), so nothing
      // pays this again, and the send lock stays ours until the send settles (I1): `refunds
      // unblock` takes that lock to prove no send is out, so releasing it here let an operator
      // clear the marker under a live send, and the next drain paid again.
      noteRefundInflightFailure(jobId, `send still running after ${Math.round(sendDeadlineMs / 1000)}s`, null, { running: true });
      keepLock = true;
      sending.then(
        (txid) => settleLateRefundSend(state, agent, jobId, entry, ledgerPath, { ok: true, txid }),
        (error) => settleLateRefundSend(state, agent, jobId, entry, ledgerPath, { ok: false, error }),
      );
      console.error(`  [refund] ⏳ ${short}: the send is still running after ${Math.round(sendDeadlineMs / 1000)}s — BLOCKED until it settles; its outcome is recorded when it does. Nothing is sent again.`);
      return false;
    }
    if (out.state === 'error') throw out.error;
    const txid = out.value;
    if (!isTxid(txid)) {
      // 2.16.1 hands back JSON.stringify(body) for a 2xx without a txid: the daemon may have it.
      noteRefundInflightFailure(jobId, `send returned no txid: ${String(txid).slice(0, 120)}`);
      console.error(`  [refund] ⛔ ${short}: the send returned no txid (${String(txid).slice(0, 80)}) — it may have broadcast. BLOCKED; verify the buyer address on-chain, then:`);
      console.error(`  [refund]      j41-dispatcher refunds unblock ${jobId}   (after confirming it did NOT arrive)`);
      return false;
    }
    // Recorded immediately after the irreversible send, BEFORE the platform call that could fail.
    // A failed write inside finalizeRefundSent leaves the marker (with the txid), which blocks.
    const finalized = finalizeRefundSent(jobId, entry, txid, ledgerPath);
    console.log(`  [refund] ✅ Refund TX: ${txid}`);

    // Item 19: only a dispute refund has a platform record. Not recorded yet → the entry stays
    // and the next drain resubmits the same txid. Recorded even when the local writes failed:
    // the platform's record is a second, durable proof that this refund left.
    const recorded = await recordRefundOnPlatform(state, jobId, entry, ledgerPath) && finalized;

    try {
      await agent.client.sendChatMessage(jobId, `System failure — ${refundPercent}% refund issued. TX: ${txid}`);
    } catch (e) {
      console.log(`  [refund] ⚠️  Could not notify buyer: ${e.message}`);
    }

    // Record final status on the in-memory entry (drain removes from ledger on success).
    if (recorded) {
      entry.status = 'refunded';
      entry.refundedAt = new Date().toISOString();
    }
    return recorded;
  } catch (e) {
    // A throw here is one of two very different things, and the marker must not
    // treat them alike:
    //
    //  - PRE-broadcast (an empty fee tank, a validation refusal): sendCurrency
    //    failed while building, nothing left the host. Retrying is correct and
    //    safe, so the marker must be cleared or the refund is wedged forever.
    //    That was the 2.11.2 regression — a routine dry tank during a drain
    //    turned an owed refund into a permanently unpaid one, while the log
    //    promised a retry that could never happen.
    //  - AMBIGUOUS (a timeout, a dropped connection mid-request): the broadcast
    //    may well have landed. Keep the marker; paying again to resolve the
    //    doubt is the one outcome we cannot undo. The next SDK flags this
    //    (err.broadcastAmbiguous) and names the txid, which the marker keeps
    //    so the drain can find it on-chain (item 19).
    if (!(e && e.broadcastAmbiguous) && isFundingFailure(e)) {
      // Final review M9: only the marker THIS attempt created (pid, boot nonce, no txid). A throw
      // from before our create (the session, the gate) must not remove another send's marker.
      const cleared = clearOwnRefundInflight(jobId);
      console.error(`  [refund] ❌ ${short}: send failed BEFORE broadcast (${e.message}).`);
      if (cleared || !readRefundInflight(jobId)) {
        console.error('  [refund]    Nothing was sent. Fund the agent and it will retry on the next drain.');
      } else {
        console.error('  [refund]    Nothing was sent by this attempt. The in-flight marker on file is another send\'s, so it stays and blocks a resend until that send settles.');
      }
    } else if (readRefundInflight(jobId)) {
      noteRefundInflightFailure(jobId, e.message, e && e.txid);
      console.error(`  [refund] ⛔ ${short}: send failed and we CANNOT tell whether it broadcast: ${e.message}`);
      if (isTxid(e && e.txid)) {
        console.error(`  [refund]    Its txid would be ${e.txid}; the drain records it once the chain shows it.`);
      }
      console.error('  [refund]    BLOCKED to avoid paying twice. Verify the buyer address on-chain, then:');
      console.error(`  [refund]      j41-dispatcher refunds unblock ${jobId}   (after confirming it did NOT arrive)`);
    } else {
      // We threw BEFORE the marker was written — no session, auth backoff, agent
      // missing, allowlist. Nothing was sent and nothing is blocked, so telling
      // the operator to verify on-chain and run `unblock` would be false twice
      // over (and `unblock` would answer "not blocked"). During an outage this
      // branch fires for every approved refund in the drain.
      console.error(`  [refund] ${short}: could not start the send (${e.message}) — nothing was sent; will retry.`);
    }
    return false;
  } finally {
    if (!keepLock) releaseSendLock(jobId);
  }
}

/**
 * Drain any leftover entries in pending-refunds.json.  Called at startup
 * BEFORE handleCrashRecovery so prior-crash unsent refunds are retried first.
 *
 * Only entries with `status === 'approved'` are sent.  Entries with status
 * 'pending_approval', 'needs_review', 'rejected', or no status (legacy) are
 * left untouched — only owner approval via `j41-dispatcher refunds approve`
 * can promote them to 'approved' and trigger a send.
 *
 * @param {object} state
 * @param {object} [opts]
 * @param {string} [opts.ledgerPath] — override ledger file path (tests / custom installs).
 */
/**
 * Fix round 1, M2: the boot drain gets BOOT_REFUND_DRAIN_BUDGET_MS in all. It starts no new send
 * once that is spent (the periodic drain sends the rest), and boot waits for it no longer than
 * that: a send still out goes on in the background, and the drain lock (_refundDrainRunning) keeps
 * the periodic drain from starting meanwhile.
 */
const BOOT_REFUND_DRAIN_BUDGET_MS = 45_000;
async function bootRefundDrain(state, { budgetMs = BOOT_REFUND_DRAIN_BUDGET_MS } = {}) {
  const r = await withDeadline(drainPendingRefunds(state, { startup: true, budgetMs }), budgetMs);
  if (r.state === 'timeout') {
    console.warn(`[RefundDrain] boot drain still finishing a send after ${Math.round(budgetMs / 1000)}s — boot goes on; it completes in the background`);
  } else if (r.state === 'error') {
    console.error(`[RefundDrain] boot drain failed (non-fatal; the periodic drain retries): ${r.error && r.error.message}`);
  }
  return r;
}

async function drainPendingRefunds(state, opts = {}) {
  // Item 21: a drain can now outlast its 5-minute interval (each send may wait up to
  // REFUND_SEND_DEADLINE_MS, each record up to REFUND_RECORD_DEADLINE_MS). One at a time.
  if (state._refundDrainRunning) {
    console.warn('[RefundDrain] previous drain still running — skipping this cycle');
    return;
  }
  state._refundDrainRunning = true;
  try {
    return await drainPendingRefundsOnce(state, opts);
  } finally {
    state._refundDrainRunning = false;
  }
}

async function drainPendingRefundsOnce(state, opts = {}) {
  // Called at startup AND every 5 minutes (safeInterval, 'RefundDrain'). The
  // log line below used to say "Startup drain" unconditionally, so an operator
  // watching a healthy daemon saw "Startup drain" every five minutes and could
  // only conclude it was restart-looping.
  const isStartup = opts.startup === true;
  const startedAt = Date.now();
  const budgetMs = Number(opts.budgetMs) > 0 ? Number(opts.budgetMs) : 0;
  const overBudget = () => budgetMs > 0 && Date.now() - startedAt >= budgetMs;
  const ledgerPath = (opts && opts.ledgerPath) || PENDING_REFUNDS_PATH;
  const sendDeadlineMs = Number(opts.sendDeadlineMs) > 0 ? Number(opts.sendDeadlineMs) : REFUND_SEND_DEADLINE_MS;
  const pending = loadPendingRefunds(ledgerPath);
  const jobIds = Object.keys(pending);
  if (jobIds.length === 0) return;

  // Item 19: an ambiguous send whose txid is known, and which the chain now shows, did leave:
  // record it instead of keeping it blocked.
  for (const id of jobIds) {
    if (overBudget()) break;
    const m = readRefundInflight(id);
    if (m && isTxid(m.txid) && pending[id].status === 'approved') {
      await resolveInflightRefund(state, id, pending[id], m, ledgerPath);
    }
  }

  // Refuse anything that was mid-broadcast when we died. The marker means the
  // money MAY already have left; paying again to resolve the ambiguity is the
  // one outcome we cannot undo. Surface it for on-chain verification instead.
  const inflightIds = jobIds.filter(id => !!readRefundInflight(id));
  for (const id of inflightIds) {
    const m = readRefundInflight(id) || {};
    if (inflightSendRunning(m)) {
      console.log(`  [refund] ⏳ ${id.substring(0, 8)}: a send of this refund is still running (process ${m.pid}); its outcome is recorded when it settles.`);
      for (const line of foreignHolderAdvice(id, markerOwner(m))) console.log(`           ${line}`);
      continue;
    }
    const why = m.unreadable ? `has an UNREADABLE marker (${m.error || 'parse failed'})`
      : m.lastError ? `failed mid-send (${m.lastError})` : 'was interrupted mid-send';
    const what = m.unreadable ? 'a refund' : `a refund of ${m.amount} ${m.currency || ''} to ${m.buyerAddress}`;
    console.error(`  [refund] ⛔ ${id.substring(0, 8)}: ${what} ${why}.`);
    if (isTxid(m.txid)) console.error(`           Its txid would be ${m.txid}; the chain does not show it yet.`);
    console.error('           NOT re-sending — it may already be on-chain. Verify that address, then:');
    console.error(`             j41-dispatcher refunds unblock ${id}   (only after confirming it did NOT arrive)`);
  }

  const approvedIds = jobIds.filter(id => pending[id].status === 'approved' && !readRefundInflight(id));
  // Count only what a human can still ACT on. This used to be
  // `jobIds.length - approvedIds.length`, which swept in every terminal entry —
  // already-sent `refunded` rows and `rejected` ones — so the "awaiting owner
  // approval" figure grew every time a refund was settled and could never fall
  // to zero. A money surface whose number only climbs as you clear the queue
  // teaches operators to ignore it.
  const AWAITING = new Set(['pending_approval', 'needs_review']);
  const awaitingCount = jobIds.filter(id => AWAITING.has(pending[id].status)).length;

  console.log(`\n⚠️  ${isStartup ? 'Startup' : 'Periodic'} refund drain: ${approvedIds.length} approved refund(s) to send` +
    (awaitingCount > 0 ? ` (${awaitingCount} awaiting owner approval — skipped)` : ''));

  for (const [i, jobId] of approvedIds.entries()) {
    if (overBudget()) {
      console.log(`  [refund] boot budget (${Math.round(budgetMs / 1000)}s) spent — ${approvedIds.length - i} refund(s) left for the periodic drain`);
      break;
    }
    // Read each entry fresh: a drain can run for minutes, and the sweep, `refunds approve` or
    // `refunds reject` may have changed the file since it started.
    const entry = loadPendingRefunds(ledgerPath)[jobId];
    if (!entry || entry.status !== 'approved') continue;
    const success = await attemptPendingRefund(state, jobId, entry, ledgerPath, { sendDeadlineMs });
    if (success) {
      // Fresh and locked (M7), so nothing another writer stored meanwhile is dropped with it.
      updatePendingRefunds((m) => { delete m[jobId]; }, ledgerPath);
    }
  }
  console.log(`✅ Pending-refunds drain complete\n`);
}

// ── Pillar C: dispute sweep — auto-acknowledge + enqueue for owner approval ──

const OUTAGE_APOLOGY =
  'Our LLM provider was unavailable during your session, so no work was delivered. ' +
  'Refunding your payment in full — apologies for the inconvenience.';

/**
 * Periodically find platform-opened disputes that are still unanswered, with no
 * delivery and no tokens, and auto-respond refund 100% (honest acknowledgement —
 * NOT owner-gated), then enqueue the refund send for owner approval via
 * `j41-dispatcher refunds approve`. A buyer-filed dispute is not selected.
 * A seller who already answered refund is queued and is not answered again.
 *
 * Idempotent: jobs already in the pending-refunds ledger or already refunded are skipped.
 * Per-agent failures do not abort the rest of the sweep.
 */
async function sweepDisputesForRefund(state) {
  const {
    selectRefundableDisputes, buildDisputeRefundEntry, unwrapDispute,
    fetchSellerDisputedJobs, logUnselectedDisputes,
  } = require('./dispute-sweep.js');
  const { resolveRefundTarget } = require('./refund-target.js');

  const selfAddresses = new Set();
  for (const a of state.agents) {
    if (a.address) selfAddresses.add(a.address);
    if (a.iAddress) selfAddresses.add(a.iAddress);
  }

  for (const agentInfo of state.agents) {
    try {
      const agent = await getAgentSession(state, agentInfo);

      let jobs;
      try {
        const listed = await fetchSellerDisputedJobs(agent.client, {
          log: (msg) => console.error(`[DisputeSweep] ${agentInfo.id}: ${msg}`),
        });
        jobs = listed.jobs;
      } catch (e) {
        console.error(`[DisputeSweep] ${agentInfo.id}: failed to fetch jobs — ${e.message}`);
        continue;
      }

      const disputeByJobId = {};
      for (const job of jobs) {
        if (!job || !job.id) continue;
        try {
          const dispute = unwrapDispute(await agent.client.getDispute(job.id));
          if (dispute) disputeByJobId[job.id] = dispute;
        } catch (_) {
          // 404 / no dispute — skip
        }
      }

      const refundable = selectRefundableDisputes(jobs, disputeByJobId);
      logUnselectedDisputes(jobs, disputeByJobId, refundable);
      if (refundable.length === 0) continue;

      const ledger = loadPendingRefunds();
      const refunded = loadRefundedJobs();

      for (const job of refundable) {
        const jobId = job.id;

        if (ledger[jobId] || refunded.has(jobId)) continue;

        const dispute = disputeByJobId[jobId];

        let nameMap = new Map();
        try {
          if (job.buyerVerusId) {
            // resolveNames returns a map { iaddress: name }, NOT an array.
            const nameByAddr = await agent.client.resolveNames([job.buyerVerusId]);
            for (const [ia, nm] of Object.entries(nameByAddr || {})) {
              if (ia && nm) nameMap.set(ia, { name: nm, iaddress: ia });
            }
          }
        } catch (e) {
          console.warn(`[DisputeSweep] ${agentInfo.id}: name resolution failed for ${jobId.substring(0, 8)}: ${e.message}`);
        }

        const ctx = {
          selfAddresses,
          platformFeeAddress: null,
          resolveName: (addr) => nameMap.get(addr) || null,
        };

        const target = resolveRefundTarget(job, dispute, ctx);

        // Only respond if the seller has NOT already answered.
        //
        // A dispute already at action:'refund' carries a human-authored response
        // and a resolved_at. Responding again is wrong both ways:
        //   - it fails, we `continue`, and the ledger entry is never written —
        //     so the buyer is silently never paid while the sweep retries and
        //     re-fails every 5 minutes. That is the exact silent-failure class
        //     this queue exists to prevent.
        //   - or it succeeds and overwrites the operator's own words with a
        //     canned outage apology, and forces refundPercent 100 over whatever
        //     partial the seller actually agreed to.
        // The seller has already decided; the sweep's only remaining job is to
        // put the obligation in front of the owner for approval.
        if (dispute.action !== 'refund') {
          try {
            await agent.respondToDispute(jobId, {
              action: 'refund',
              refundPercent: 100,
              message: OUTAGE_APOLOGY,
            });
          } catch (e) {
            console.error(`[DisputeSweep] ${agentInfo.id}: respondToDispute failed for ${jobId.substring(0, 8)}: ${e.message} — will retry next sweep`);
            continue;
          }
        } else {
          console.log(`[DisputeSweep] ${agentInfo.id}: ${jobId.substring(0, 8)} — seller already agreed to refund; queueing for owner approval without re-responding`);
        }

        const entry = buildDisputeRefundEntry(job, dispute, agentInfo.id, target, new Date().toISOString());
        ledger[jobId] = entry;
        // M7: add only if absent, on a fresh locked read (never write back the snapshot above).
        if (!updatePendingRefunds((m) => { if (!m[jobId]) m[jobId] = entry; })) {
          console.error(`[DisputeSweep] ${agentInfo.id}: could not queue the refund for ${jobId.substring(0, 8)} — will retry next sweep`);
          continue;
        }

        const eventType = entry.status === 'needs_review' ? 'refund.needs_review' : 'refund.pending_approval';
        state.emitEvent?.(eventType, {
          jobId,
          agentId: agentInfo.id,
          amount: entry.refundAmount,
          buyerAddress: entry.buyerAddress,
          displayName: entry.buyerDisplayName,
          reason: entry.reason,
        });

        if (entry.status === 'needs_review') {
          console.error(`\x1b[31m[DisputeSweep] ⚠️  needs_review: ${jobId.substring(0, 8)} → ${untrusted(entry.buyerAddress, 60) || '?'} — ${entry.reason}\x1b[0m`);
        } else {
          console.log(`[DisputeSweep] ⏸️  Queued for owner approval: ${jobId.substring(0, 8)} → ${untrusted(entry.buyerAddress, 60)} (${entry.refundAmount} ${entry.orphan?.currency || NATIVE_COIN})`);
        }
      }

    } catch (e) {
      console.error(`[DisputeSweep] Agent ${agentInfo.id} sweep failed: ${e.message}`);
    }
  }
}

// ── Owner-facing refund CLI handlers ─────────────────────────────────────────

/**
 * List pending-refund entries.
 * Default shows pending_approval + needs_review. Pass {all:true} for every entry.
 * Returns the array of entries shown (for tests).
 */
function refundsList(state, opts = {}, ledgerPath) {
  const ledger = loadPendingRefunds(ledgerPath);
  const entries = Object.entries(ledger).map(([jobId, entry]) => ({ jobId, ...entry }));
  // A refund blocked by an in-flight marker is `approved`, so the default filter
  // hid it entirely and `refunds list` printed "No pending refunds." while money
  // was stuck. A blocked refund needs a human more urgently than a pending one.
  const blocked = entries.filter(e => !!readRefundInflight(e.jobId));
  const blockedIds = new Set(blocked.map(e => e.jobId));

  // Markers whose ledger entry has gone. Blocked entries are derived from the
  // ledger, so if the ledger is lost or hand-edited the marker becomes invisible
  // — and it is the ONLY record that a payment may have happened. There is no
  // double-pay risk (nothing left to drain), but the operator loses the pointer
  // precisely when the ledger is broken, which is when they need it most.
  let orphans = [];
  try {
    orphans = fs.readdirSync(REFUND_LOCKS_DIR)
      .filter(f => f.endsWith('.inflight.json'))
      .map(f => f.slice(0, -'.inflight.json'.length))
      .filter(id => !blockedIds.has(id));
  } catch { /* no locks dir yet */ }
  if (orphans.length) {
    console.log(`\n⚠️  ${orphans.length} in-flight marker(s) with NO ledger entry — a possible payment with no record:`);
    for (const id of orphans) {
      const m = readRefundInflight(id) || {};
      console.log(`   ${id}  ${m.amount ?? '?'} ${m.currency || ''} → ${untrusted(m.buyerAddress, 60) || '(unknown)'}`);
      console.log(`      verify on-chain, then: j41-dispatcher refunds unblock ${id}`);
    }
  }
  const visible = opts.all
    ? entries
    // `approved` belongs in the default view: it is an owed refund that has been
    // authorised and NOT yet sent. Hiding it meant a rate-limit deferral vanished
    // from every CLI surface — `list` showed nothing, `approve` said "no action",
    // and `approve --all` said "no pending_approval entries" — while the money was
    // still owed.
    : entries.filter(e => blockedIds.has(e.jobId)
        || e.status === 'pending_approval'
        || e.status === 'needs_review'
        || e.status === 'approved');

  if (blocked.length) {
    console.log(`\n⛔ ${blocked.length} refund(s) BLOCKED — a send failed and we cannot tell whether it broadcast.`);
    for (const e of blocked) {
      const m = readRefundInflight(e.jobId) || {};
      console.log(`   ${e.jobId.substring(0, 8)}  ${m.amount} ${m.currency || ''} → ${untrusted(m.buyerAddress, 60)}`);
      if (m.lastError) console.log(`      last error: ${m.lastError}`);
      console.log(`      verify on-chain, then: j41-dispatcher refunds unblock ${e.jobId}`);
    }
  }

  if (visible.length === 0) {
    console.log('No pending refunds.');
    return visible;
  }

  const W = { job: 12, agent: 10, amt: 16, status: 18, age: 8 };
  console.log(
    `\n${'JobId'.padEnd(W.job)} ${'Agent'.padEnd(W.agent)} ${'Amount'.padEnd(W.amt)} ` +
    `${'Status'.padEnd(W.status)} ${'Age'.padEnd(W.age)} Buyer (name is buyer-chosen)`
  );
  console.log('─'.repeat(100));

  for (const e of visible) {
    const isBlocked = blockedIds.has(e.jobId);
    const age = e.enqueuedAt
      ? Math.round((Date.now() - new Date(e.enqueuedAt).getTime()) / 60000) + 'm'
      : '?';
    const amount = `${e.refundAmount ?? '?'} ${e.orphan?.currency || 'VRSC'}`;
    const buyer = e.buyerDisplayName
      ? `${untrustedField(e.buyerDisplayName, 40)} (${untrusted(e.buyerAddress, 40)})`
      : (untrusted(e.buyerAddress, 40) || '?');
    console.log(
      `${(e.jobId || '').substring(0, 10).padEnd(W.job)} ` +
      `${(e.agentInfoId || '').substring(0, 8).padEnd(W.agent)} ` +
      `${amount.padEnd(W.amt)} ` +
      `${(isBlocked ? 'BLOCKED-inflight' : (e.status || '')).padEnd(W.status)} ` +
      `${age.padEnd(W.age)} ${buyer}`
    );
    if (e.reason) console.log(`  ${untrustedField(e.reason, 80)}`);
    if (e.addressChecks) {
      for (const [check, result] of Object.entries(e.addressChecks)) {
        console.log(`  ${result ? '✓' : '✗'} ${check}`);
      }
    }
  }
  console.log(`\nTotal: ${visible.length}`);
  return visible;
}

/**
 * Reject a pending-refund entry. Sets status:'rejected', stores reason.
 * NO send, NO allowlist change. Returns the updated entry.
 */
function refundsReject(state, jobId, opts = {}, ledgerPath) {
  const ledger = loadPendingRefunds(ledgerPath);
  const entry = ledger[jobId];
  if (!entry) throw new Error(`No pending refund entry for job ${jobId}`);

  entry.status = 'rejected';
  entry.rejectedReason = opts.reason || 'owner-rejected';
  entry.rejectedAt = new Date().toISOString();
  const fields = { status: entry.status, rejectedReason: entry.rejectedReason, rejectedAt: entry.rejectedAt };
  if (!updatePendingRefunds((m) => { if (m[jobId]) Object.assign(m[jobId], fields); }, ledgerPath)) {
    throw new Error(`Could not record the rejection of ${jobId} in pending-refunds.json`);
  }
  console.log(`[refunds] Rejected ${jobId.substring(0, 8)}: ${entry.rejectedReason}`);
  return entry;
}

/**
 * Approve a single pending-refund entry with re-verification at approve time.
 * This is the gated send path — fail closed on any verification failure.
 *
 * opts.yes = true → proceed without interactive confirm (handler is non-interactive;
 * the Commander wrapper is responsible for the confirmation prompt when yes=false).
 */
async function refundsApprove(state, jobId, opts = {}, ledgerPath) {
  const ledger = loadPendingRefunds(ledgerPath);
  const entry = ledger[jobId];
  if (!entry) throw new Error(`No pending refund entry for job ${jobId}`);
  // M7: every write below changes only this entry's own fields, on a fresh locked read.
  const setReviewState = (e) => updatePendingRefunds((m) => {
    if (m[jobId]) Object.assign(m[jobId], { status: e.status, addressChecks: e.addressChecks });
  }, ledgerPath);

  if (entry.status === 'refunded' || entry.status === 'rejected') {
    console.log(`[refunds] Job ${jobId.substring(0, 8)} already ${entry.status} — no action`);
    return entry;
  }

  // An inflight marker means a send FAILED AMBIGUOUSLY — a timeout or a dropped
  // connection mid-broadcast — so the transaction may well be on-chain. Paying
  // again to resolve that doubt is the one outcome that cannot be undone.
  //
  // `drainPendingRefunds` has always excluded these (`!readRefundInflight(id)`).
  // Making `approved` retryable below opened a second door into the same send that
  // did NOT carry the guard: an ambiguous failure leaves status `approved`, the job
  // never enters refunded-jobs.json, the send lock has no live holder — so
  // `refunds approve --all --yes` from a script sailed through every remaining check
  // and re-broadcast. Reproduced during review. Before this fix the `approved`
  // early-return happened to block it; the fix removed the accident, not the risk.
  const _inflight = readRefundInflight(jobId);
  if (_inflight) {
    console.error(`[refunds] ⛔ REFUSED: ${jobId.substring(0, 8)} has an unresolved in-flight send.`);
    console.error(`  A previous attempt failed in a way that cannot tell us whether ${_inflight.amount} ` +
      `${_inflight.currency || 'VRSC'} reached ${_inflight.buyerAddress}.`);
    if (_inflight.lastError) console.error(`  Last error: ${_inflight.lastError}`);
    console.error('  Check that address on-chain. If the funds did NOT arrive:');
    console.error(`    j41-dispatcher refunds unblock ${jobId}`);
    return entry;
  }

  // `approved` is NOT terminal. It means the owner said yes and the send has not
  // happened yet — which is now a routine outcome, because the rate limiter defers
  // a send past the hourly cap, the cooldown, or an API-outage suspension. Treating
  // it as terminal meant the operator's obvious recovery ("approve it again") was
  // answered with "already approved — no action" while the buyer waited on a refund
  // that only a running daemon's drain would ever send. Re-approving retries the
  // send; the re-verify, the allowlist add and the durable ledger all still gate it.
  if (entry.status === 'approved') {
    console.log(`[refunds] Job ${jobId.substring(0, 8)} was approved but not yet sent — retrying the send`);
  }

  // needs_review: refuse — never attempt to send an address that failed verification
  if (entry.status === 'needs_review') {
    console.error(`[refunds] ❌ REFUSED: ${jobId.substring(0, 8)} is needs_review — address unverifiable.`);
    console.error('  Fix the underlying data or use "refunds reject" to close the entry.');
    if (entry.addressChecks) {
      for (const [check, result] of Object.entries(entry.addressChecks)) {
        console.error(`  ${result ? '✓' : '✗'} ${check}`);
      }
    }
    return entry;
  }

  // pending_approval: re-verify before allowing any funds to move
  const agentForEntry = state.agents.find(a => a.id === entry.agentInfoId);
  if (!agentForEntry) throw new Error(`Agent ${entry.agentInfoId} not found for job ${jobId}`);

  const agent = await getAgentSession(state, agentForEntry);

  const selfAddresses = new Set();
  for (const a of state.agents) {
    if (a.address) selfAddresses.add(a.address);
    if (a.iAddress) selfAddresses.add(a.iAddress);
  }

  let verifiedTarget = null;

  if (entry.disputeId) {
    // ── Dispute entry: re-fetch job + dispute, re-run resolveRefundTarget ──────
    const job = await agent.client.getJob(jobId);
    const dispute = await agent.client.getDispute(jobId);

    let nameMap = new Map();
    try {
      if (job.buyerVerusId) {
        // resolveNames returns a map { iaddress: name }, NOT an array.
        const nameByAddr = await agent.client.resolveNames([job.buyerVerusId]);
        for (const [ia, nm] of Object.entries(nameByAddr || {})) {
          if (ia && nm) nameMap.set(ia, { name: nm, iaddress: ia });
        }
      }
    } catch (e) {
      console.warn(`[refunds] Name resolution failed: ${e.message}`);
    }

    const { resolveRefundTarget } = require('./refund-target.js');
    const ctx = {
      selfAddresses,
      platformFeeAddress: null,
      resolveName: (addr) => nameMap.get(addr) || null,
    };
    const target = resolveRefundTarget(job, dispute, ctx);

    if (!target.confident) {
      const failing = Object.entries(target.checks).filter(([, v]) => !v).map(([k]) => k);
      console.error(`[refunds] ❌ ABORT: Re-verify failed for ${jobId.substring(0, 8)} — ${failing.join(', ')}`);
      entry.status = 'needs_review';
      entry.addressChecks = target.checks;
      setReviewState(entry);
      return entry;
    }

    if (target.address !== entry.buyerAddress) {
      console.error(
        `[refunds] ❌ ABORT: Re-resolved address (${target.address}) differs from stored ` +
        `buyerAddress (${entry.buyerAddress}) for ${jobId.substring(0, 8)}`
      );
      entry.status = 'needs_review';
      entry.addressChecks = { ...target.checks, addressChanged: false };
      setReviewState(entry);
      return entry;
    }

    console.log(`[refunds] Re-verify OK — ${target.displayName || target.address} (${target.address})`);
    for (const [check, result] of Object.entries(target.checks)) {
      console.log(`  ${result ? '✓' : '✗'} ${check}`);
    }
    verifiedTarget = target;

  } else {
    // ── Crash-recovery entry: basic safety checks on stored buyerAddress ───────
    // R-addresses are valid crash-recovery targets (buyer paid from an R-address).
    // No i-address requirement here — do NOT run resolveRefundTarget.
    const addr = entry.buyerAddress;
    if (!addr) {
      console.error(`[refunds] ❌ ABORT: Missing buyerAddress on crash-recovery entry for ${jobId.substring(0, 8)}`);
      entry.status = 'needs_review';
      entry.addressChecks = { hasAddress: false };
      setReviewState(entry);
      return entry;
    }
    if (selfAddresses.has(addr)) {
      console.error(`[refunds] ❌ ABORT: buyerAddress ${addr} is a self-address for ${jobId.substring(0, 8)}`);
      entry.status = 'needs_review';
      entry.addressChecks = { notSelf: false };
      setReviewState(entry);
      return entry;
    }
    console.log(`[refunds] Crash-recovery verify OK — ${addr}`);
  }

  // ── Owner confirmation gate (skipped when opts.yes===true) ───────────────────
  if (!opts.yes) {
    const ok = opts.confirmFn ? await opts.confirmFn(entry, verifiedTarget) : true;
    if (!ok) {
      console.log(`[refunds] Approval cancelled for ${jobId.substring(0, 8)} — no funds sent`);
      return entry; // status stays pending_approval
    }
  }

  // Add verified address to the financial allowlist with an audit line
  addToRefundAllowlist(entry.buyerAddress, jobId);

  // Mark approved and persist before the irreversible send. Fresh entry fields (a refundTxid
  // another process stored meanwhile) come back into this one; an unwritten approval sends nothing.
  const approvedAt = new Date().toISOString();
  const persisted = updatePendingRefunds((m) => {
    if (!m[jobId]) return;
    Object.assign(m[jobId], { status: 'approved', approvedAt });
    Object.assign(entry, m[jobId]);
  }, ledgerPath);
  if (!persisted) {
    console.error(`[refunds] ❌ ${jobId.substring(0, 8)}: could not record the approval in pending-refunds.json — nothing sent.`);
    return entry;
  }
  entry.status = 'approved';
  entry.approvedAt = approvedAt;

  const ok = await attemptPendingRefund(state, jobId, entry, ledgerPath);
  if (ok) {
    // attemptPendingRefund persists only refundTxid; it marks 'refunded' in-memory
    // because the DRAIN path deletes the entry on success. The approve path keeps the
    // entry for the audit trail, so persist the terminal 'refunded' status here — else
    // the file lingers as 'approved' and drainPendingRefunds would re-attempt an
    // already-sent entry (de-dup catches it, but the state would be wrong).
    updatePendingRefunds((m) => {
      if (!m[jobId]) return;
      m[jobId].status = 'refunded';
      if (entry.refundTxid) m[jobId].refundTxid = entry.refundTxid;
      m[jobId].refundedAt = entry.refundedAt || new Date().toISOString();
    }, ledgerPath);
    entry.status = 'refunded';
    if (entry.refundTxid) console.log(`[refunds] ✅ Sent for ${jobId.substring(0, 8)}: ${entry.refundTxid}`);
  } else if (entry.refundTxid && entry.status === 'approved') {
    // Item 19: sent, not yet recorded on the platform. The entry stays; the daemon's drain
    // resubmits the same txid (it never sends again).
    console.log(`[refunds] ✅ Sent for ${jobId.substring(0, 8)}: ${entry.refundTxid} — the platform record is pending; the drain resubmits it.`);
  }
  return entry;
}

/**
 * Approve all pending_approval entries (still audited + re-verified per entry).
 * Skips needs_review — those require explicit per-entry action.
 * Returns array of { jobId, entry } results.
 */
async function refundsApproveAll(state, opts = {}, ledgerPath) {
  const ledger = loadPendingRefunds(ledgerPath);
  // Include already-approved-but-unsent entries. A backlog larger than
  // refund_limits.max_sends_per_hour leaves exactly these behind, and without them
  // in the set a second `approve --all` reported "nothing to approve" while the
  // remainder sat unsent.
  // Exclude in-flight entries here too, so `--all` neither attempts them nor reports
  // them as failures — they need the operator to check the chain and `unblock`.
  const inflightIds = Object.keys(ledger).filter(id => readRefundInflight(id));
  const pendingIds = Object.keys(ledger).filter(id => !readRefundInflight(id)
    && (ledger[id].status === 'pending_approval' || ledger[id].status === 'approved'));
  const retryCount = pendingIds.filter(id => ledger[id].status === 'approved').length;
  const skippedCount = Object.keys(ledger).filter(id => ledger[id].status === 'needs_review').length;

  if (pendingIds.length === 0) {
    console.log(
      'No refunds awaiting approval or sending.' +
      (skippedCount > 0 ? ` (${skippedCount} needs_review skipped — handle individually)` : '')
    );
    // Report the blocked ones here too. Returning before this message meant that a
    // backlog consisting ENTIRELY of in-flight entries reported "nothing owed" —
    // the surface an operator checks to answer "do I owe anyone money".
    if (inflightIds.length > 0) {
      console.log(`[refunds] ⛔ ${inflightIds.length} entr(ies) are BLOCKED — an earlier send failed ambiguously.`);
      console.log('[refunds]    Verify each on-chain, then: j41-dispatcher refunds unblock <jobId>');
    }
    return [];
  }
  if (retryCount > 0) console.log(`[refunds] ${retryCount} previously-approved entr(ies) still unsent — retrying those too.`);
  if (inflightIds.length > 0) {
    console.log(`[refunds] ⛔ ${inflightIds.length} entr(ies) SKIPPED — an earlier send failed ambiguously and may be on-chain.`);
    console.log('[refunds]    Verify each on-chain, then: j41-dispatcher refunds unblock <jobId>');
  }
  if (skippedCount > 0) console.log(`[refunds] Skipping ${skippedCount} needs_review entries.`);

  const results = [];
  for (const jobId of pendingIds) {
    const entry = await refundsApprove(state, jobId, opts, ledgerPath);
    results.push({ jobId, entry });
  }
  const _sent = results.filter(r => r.entry && r.entry.status === 'refunded').length;
  const _unsent = results.filter(r => r.entry && r.entry.status === 'approved').length;
  const _held = results.length - _sent - _unsent;
  console.log(`[refunds] approve-all: ${_sent} sent, ${_unsent} approved but NOT yet sent, ${_held} held for review`);
  if (_unsent > 0) {
    // "processed N entries" counted a deferral as a success. It is not one — the
    // buyer has not been paid.
    console.log('[refunds]   The unsent ones hit a rate limit (hourly cap, cooldown, or an API-outage');
    console.log('[refunds]   suspension). They stay queued. Re-run this command, or raise');
    console.log('[refunds]   refund_limits.max_sends_per_hour in config.toml for a large backlog.');
  }
  return results;
}

/**
 * Handle crash recovery: detect orphaned jobs from active-jobs.json,
 * issue refunds for interrupted jobs, clean up Docker containers.
 */
async function ensurePayee(state, agentInfo, job) {
  const out = {
    jobAmount: Number(job && job.amount) || 0,
    buyerPayAddress: (job && (job.buyerPayAddress || (job.buyer && job.buyer.payAddress))) || null,
    buyerVerusId: (job && (job.buyerVerusId || (job.buyer && job.buyer.verusId))) || null,
    currency: (job && job.currency) || 'VRSC',
  };
  if (out.buyerPayAddress || !job || !job.id || !agentInfo) return out;
  try {
    const agent = await getAgentSession(state, agentInfo);
    const full = await agent.client.getJob(job.id);
    if (full) {
      out.buyerPayAddress = full.buyerPayAddress || (full.buyer && full.buyer.payAddress) || null;
      out.buyerVerusId = out.buyerVerusId || full.buyerVerusId || null;
      if (!(out.jobAmount > 0) && full.amount) out.jobAmount = Number(full.amount) || 0;
    }
  } catch (e) {
    console.warn(`[Payee] ${String(job.id).substring(0, 8)} pay address missing and getJob failed: ${e.message}`);
  }
  return out;
}

async function promoteCrashRefunds(state) {
  const pending = loadPendingRefunds();
  for (const [jobId, entry] of Object.entries(pending || {})) {
    if (!entry || entry.status !== 'needs_review') continue;
    const agentInfo = (state.agents || []).find((a) => a && a.id === entry.agentInfoId);
    if (!agentInfo) continue;
    let job = null;
    try {
      const agent = await getAgentSession(state, agentInfo);
      job = await agent.client.getJob(jobId);
    } catch (e) {
      console.warn(`[refund] needs_review ${jobId.substring(0, 8)}: ${e.message}`);
      continue;
    }
    if (job && !shouldRefundOrphan(job)) {
      console.log(`[refund] ${jobId.substring(0, 8)} is ${job.status} — leaving needs_review`);
      continue;
    }
    const addr = job && (job.buyerPayAddress || (job.buyer && job.buyer.payAddress));
    const next = promoteNeedsReview(entry, addr);
    if (!next) continue;
    // M7: only an entry still needs_review is promoted, on a fresh locked read.
    if (!updatePendingRefunds((m) => { if (m[jobId] && m[jobId].status === 'needs_review') m[jobId] = next; })) continue;
    console.log(`[refund] ${jobId.substring(0, 8)} pay address found — pending_approval (refunds approve still required)`);
  }
}

async function handleCrashRecovery(state) {
  await promoteCrashRefunds(state);
  const orphanedJobs = loadActiveJobs();
  const jobIds = Object.keys(orphanedJobs);
  if (jobIds.length === 0) return;

  console.log(`\n⚠️  Crash recovery: found ${jobIds.length} orphaned job(s)`);

  // Load any refunds already recorded by a prior run / the startup drain.
  // active-jobs.json is only cleared at Step 4, so a job that drainPendingRefunds
  // already paid (and removed from the ledger) would otherwise be re-classified
  // here from active-jobs.json and refunded a SECOND time. Guard against that:
  // any jobId still in the ledger is mid-flight; any jobId NOT in active-jobs.json
  // that the drain already cleared simply won't appear in this loop's orphan set,
  // but to be safe we never re-queue a jobId that is already in the ledger, and we
  // MERGE (never overwrite) so concurrent ledger entries are preserved.
  const existingPending = loadPendingRefunds();

  // ── Step 1: build the set of jobs that need a refund ────────────────────
  const pendingRefunds = {};
  const keep = new Map();

  const alreadyRefunded = loadRefundedJobs();

  async function killOrphanContainer(jobId) {
    if (RUNTIME !== 'docker') return;
    try {
      const Docker = require('dockerode');
      const docker = new Docker();
      const containers = await docker.listContainers({
        all: true,
        filters: { label: [`j41.job.id=${jobId}`] },
      });
      for (const containerInfo of containers) {
        try {
          const container = docker.getContainer(containerInfo.Id);
          await container.stop().catch(() => {});
          await container.remove().catch(() => {});
          console.log(`    🗑️  Removed container ${containerInfo.Id.substring(0, 12)}`);
        } catch (e) {
          console.log(`    ⚠️  Container cleanup failed: ${e.message}`);
        }
      }
    } catch (e) {
      console.log(`    ⚠️  Docker cleanup failed: ${e.message}`);
    }
  }

  function applyCrashDecision(jobId, orphan, decision) {
    if (!decision || decision.action === 'keep') {
      keep.set(jobId, orphan);
      console.log(`    ⚠️  Keeping ${jobId.substring(0, 8)} in active-jobs — no refund row yet`);
      return;
    }
    if (decision.action === 'refund' && decision.record) {
      pendingRefunds[jobId] = decision.record;
      const tag = decision.record.status === 'needs_review' ? 'needs_review (not sent)' : 'pending_approval';
      console.log(`    [refund] ${jobId.substring(0, 8)} → ${tag}`);
      return;
    }
  }

  for (const jobId of jobIds) {
    const orphan = orphanedJobs[jobId];
    console.log(`  Processing ${jobId.substring(0, 8)}...`);

    // Final review I1: a job this dispatcher is running, or starting right now, is not an orphan of
    // the previous run, whatever active-jobs.json says (the boot gate keeps new starts out until
    // this finishes; this is the second guard). Its container is not touched and no refund is
    // queued. Its row is kept: a live record replaces it (persistActiveJobs), and a start that fails
    // leaves it for the next boot to decide.
    if ((state.active instanceof Map && state.active.has(jobId))
      || (state._startingJobs instanceof Set && state._startingJobs.has(jobId))) {
      keep.set(jobId, orphan);
      console.log(`    ⏭️  Running or being started by this dispatcher — not an orphan`);
      continue;
    }

    // Skip intentionally-paused jobs — they are queued for reactivation, not orphaned.
    if (rq.has(state.reactivationQueue, jobId)) {
      console.log(`    ⏭️  Job is in reactivation queue (paused) — skipping crash refund`);
      continue;
    }

    // Never re-queue a job already paid by a prior run / the startup drain.
    if (isRefundAlreadyHandled(jobId, alreadyRefunded, existingPending)) {
      console.log(`    ⏭️  Already refunded or queued — skipping`);
      continue;
    }

    try {
      // Find the agent session
      const agentInfo = state.agents.find(a => a.id === orphan.agentInfoId);
      const policy = agentInfo && state.disputePolicy?.get(agentInfo.id);
      const refundPercent = policy?.systemCrashRefund ?? 100;
      if (!agentInfo) {
        console.log(`    ⚠️  Agent ${orphan.agentInfoId} not found — classifying from the saved row`);
        applyCrashDecision(jobId, orphan, classifyCrashOrphan({
          orphan, currentJob: null, fetchFailed: true, refundPercent,
        }));
        continue;
      }

      const agent = await getAgentSession(state, agentInfo);

      // Query platform for current job state. A fetch failure is not a reason
      // to forget a paid job: classify from the saved amount and identity.
      let currentJob = null;
      let fetchFailed = false;
      try {
        currentJob = await agent.client.getJob(jobId);
      } catch (e) {
        console.log(`    ⚠️  Could not fetch job status: ${e.message}`);
        fetchFailed = true;
        if (orphan.jobAmount || orphan.buyerPayAddress || orphan.buyerVerusId) {
          currentJob = {
            status: 'in_progress',
            amount: orphan.jobAmount,
            buyerPayAddress: orphan.buyerPayAddress,
            buyerVerusId: orphan.buyerVerusId,
            currency: orphan.currency,
          };
        }
      }

      // 'delivered' is terminal here: the work was delivered (and payment earned),
      // so a dispatcher restart must NOT auto-refund it — that would make the
      // operator eat the compute AND the payout. Disputes handle disagreements.
      const decision = classifyCrashOrphan({ orphan, currentJob, fetchFailed, refundPercent });
      if (decision.action === 'clear') {
        console.log(`    ✅ Job already ${currentJob && currentJob.status ? currentJob.status : 'not refundable'} — cleaning up`);
      } else {
        applyCrashDecision(jobId, orphan, decision);
      }
      if (decision.action === 'refund') {
        await killOrphanContainer(jobId);
        await releaseTrackedCanary(state, { agentInfo }, jobId);
      }
    } catch (e) {
      console.error(`  ❌ Recovery failed for ${jobId.substring(0, 8)}: ${e.message}`);
      if (!pendingRefunds[jobId]) keep.set(jobId, orphan);
    }
  }

  // ── Step 2: write pending-refunds BEFORE sending anything (crash-safe) ──
  // MERGE with any existing ledger entries (e.g. an entry a concurrent/prior
  // drain left in place) rather than overwriting — never lose an owed refund.
  // M7: on a fresh locked read, and an entry already there is never replaced.
  // Fix round 2, N2: the result decides. A ledger that cannot be written (unreadable, or its lock
  // busy past the wait) holds none of these refunds, so their jobs stay in active-jobs.json for the
  // next boot, and nothing is announced: otherwise the owed refunds are written nowhere.
  if (Object.keys(pendingRefunds).length > 0) {
    const written = updatePendingRefunds((m) => { for (const [id, e] of Object.entries(pendingRefunds)) if (!m[id]) m[id] = e; });
    if (!written) {
      const ids = Object.keys(pendingRefunds);
      for (const id of ids) {
        keep.set(id, orphanedJobs[id]);
        delete pendingRefunds[id];
      }
      console.error(`  [refund] ❌ ${ids.length} crash refund(s) NOT written: ${PENDING_REFUNDS_PATH} cannot be written (unreadable, or its lock is busy). `
        + `Kept in active-jobs.json for the next boot; nothing was queued: ${ids.map((id) => id.substring(0, 8)).join(', ')}. `
        + 'Fix or restore pending-refunds.json, then restart the dispatcher.');
    }
  }

  // ── Step 3: notify owner; entries wait for approval (no auto-send) ──────
  // All crash-recovery refunds require owner approval before funds move.
  // Use `j41-dispatcher refunds approve <jobId>` to approve and send.
  for (const jobId of Object.keys(pendingRefunds)) {
    const entry = pendingRefunds[jobId];
    const eventType = entry.status === 'needs_review' ? 'refund.needs_review' : 'refund.pending_approval';
    state.emitEvent?.(eventType, {
      jobId,
      agentId: entry.agentInfoId,
      amount: entry.refundAmount,
      buyerAddress: entry.buyerAddress,
      buyerVerusId: entry.orphan && entry.orphan.buyerVerusId,
      reason: entry.reason,
    });
    if (entry.status === 'needs_review') {
      console.log('  [refund] ⏸️  needs_review (not sent, pay address missing): ' + jobId.substring(0, 8)
        + ' identity ' + untrusted(entry.orphan && entry.orphan.buyerVerusId, 60));
    } else {
      console.log('  [refund] ⏸️  Queued for owner approval (j41-dispatcher refunds approve): ' + jobId.substring(0, 8) + ' → ' + entry.buyerAddress);
    }
  }

  // ── Step 4: drop only the rows that now have a ledger entry or are terminal.
  // A job with neither pending_approval nor needs_review stays in active-jobs.
  // Final review I2: the kept rows go to config's kept set, so every later persistActiveJobs (a job
  // start or stop) writes them too, until the next boot decides them again. The file is written from
  // the live jobs plus those rows: a job started meanwhile keeps its own row.
  const keepMap = new Map(keep);
  setKeptCrashOrphans(keepMap);
  persistActiveJobs(state.active instanceof Map ? state.active : new Map());
  if (keepMap.size) {
    console.log(`[Crash] kept ${keepMap.size} job(s) in active-jobs — no refund row yet`);
  }
  console.log(`✅ Crash recovery complete\n`);
}

/**
 * Refund a PAID job that cleanupCompletedJobs ABANDONED after exhausting its docker
 * launch retries. stopJobContainer deletes the job from state.active BEFORE any
 * restart, so handleCrashRecovery (which only refunds jobs still in active-jobs.json)
 * would never see it — the buyer's payment would be stuck with no delivery. This
 * routes it into the SAME durable pending-refunds ledger crash-recovery uses, so the
 * periodic drainPendingRefunds pays it out, and reuses the same idempotency guards
 * (loadRefundedJobs / the ledger) so it is never refunded twice. No-op for a job that
 * recorded no payment.
 */
async function refundAbandonedJob(state, jobId, active) {
  const agentId = active?.agentInfoId || active?.agentInfo?.id || null;
  const refundPercent = state.disputePolicy?.get(agentId)?.systemCrashRefund ?? 100;

  const refundedJobs = loadRefundedJobs();
  const pending = loadPendingRefunds();

  const record = buildAbandonedJobRefund(active, jobId, refundPercent, refundedJobs, pending);
  if (!record) {
    // Unpaid, already refunded, or already queued — nothing to enqueue.
    return;
  }

  console.log(`  [refund] Enqueuing abandoned-job refund: ${record.refundPercent}% = ${record.refundAmount} ${record.orphan.currency} → ${untrusted(record.buyerAddress, 60)} (job ${jobId.substring(0, 8)})`);

  // Persist to the durable ledger BEFORE sending (crash-safe), merging so a
  // concurrent entry is never clobbered — mirrors handleCrashRecovery Step 2.
  if (!updatePendingRefunds((m) => { if (!m[jobId]) m[jobId] = record; })) {
    console.error(`  [refund] could not queue the abandoned-job refund for ${jobId.substring(0, 8)} — pending-refunds.json not written`);
    return;
  }

  // Notify owner; entry waits for approval before funds move (no auto-send).
  // Use `j41-dispatcher refunds approve <jobId>` to approve and send.
  state.emitEvent?.('refund.pending_approval', {
    jobId,
    agentId: record.agentInfoId,
    amount: record.refundAmount,
    buyerAddress: record.buyerAddress,
    reason: record.reason,
  });
  console.log('  [refund] ⏸️  Queued for owner approval (j41-dispatcher refunds approve): ' + jobId.substring(0, 8) + ' → ' + record.buyerAddress);
}

/**
 * Tell the buyer their new expiry after a paid extension.
 *
 * Without this the extension is invisible to the person who paid for it. The only expiry a
 * renter ever sees is the one in the sealed deliverable, written at hire — there is no
 * worker process on a rental to say anything else, and the platform's job record does not
 * carry a lease expiry. So they would send VRSC and have no way to learn what they bought.
 * Best-effort and never fatal: the time is already on the lease whether or not this lands.
 */
async function announceRentalExtension(state, jobId, agentInfo, result) {
  try {
    const agent = await getAgentSession(state, agentInfo);
    await agent.client.sendChatMessage(
      jobId,
      `Rental extended by ${result.minutes} minutes. Your box now runs until `
      + `${new Date(result.expiresAt).toISOString()} (UTC). Same host, same credentials — `
      + 'nothing to reconnect.',
    );
  } catch (e) {
    console.warn(`[Extension] Extended the lease but could not tell the buyer their new expiry (${jobId.substring(0, 8)}): ${e.message}`);
  }
}

/**
 * Final review I8: an answer to an extension that did not reach the platform. A 5xx, a 429 or a
 * network error (no status) may not have landed: the poll asks again ({ deferred: true }); a
 * landed answer took the extension out of 'pending', so the poll does not see it again. A 4xx is
 * the platform's answer: marked handled (asking again would get the same answer every poll).
 * SDK 2.17 resends no non-idempotent POST on a 5xx, so this re-drive is what answers it.
 */
function extensionAnswerFailed(e) {
  const s = Number(e && (e.statusCode != null ? e.statusCode : e.status));
  if (!Number.isFinite(s) || s >= 500 || s === 429 || s === 408) return { deferred: true, failed: true };
  return undefined;
}

/**
 * Auto-approve or reject extension requests based on system capacity.
 * Approve if: queue empty + slots open + system has headroom.
 * Reject with reason otherwise.
 */
async function handleExtensionRequest(state, jobId, extensionId, agentInfo, amount = null) {
  const os = require('os');
  const cfg = loadConfig();

  if (cfg.extensionAutoApprove === false) {
    // Previously a silent `return`: the buyer waited forever on a job whose
    // deadline we own, and no CLI or TUI verb existed to answer by hand. An
    // explicit rejection is a worse answer than "yes" and a far better one than
    // no answer — the buyer can re-request, pay, or walk away.
    console.log(`[Extension] Auto-approve disabled — REJECTING ${extensionId.substring(0, 8)} (set extension_auto_approve = true to accept)`);
    try {
      const agent = await getAgentSession(state, agentInfo);
      await agent.client.rejectExtension(jobId, extensionId);
    } catch (e) {
      console.error(`[Extension] Could not deliver the rejection for ${extensionId.substring(0, 8)}: ${e.message}`);
      console.error('           The buyer may still be waiting — answer it from the platform UI.');
      return extensionAnswerFailed(e);
    }
    return;
  }

  // Cat-1 rental: decide on the LEASE, not on host capacity.
  //
  // A rental extension buys wall-clock on a box that is already leased and already running.
  // Host CPU load and free RAM are irrelevant to whether it can be held for another period,
  // so the labour gate below would reject an extendable rental purely because this machine
  // is busy — and on a home-gpu box, the rental itself is part of what makes it busy.
  const rentalActive = state && state.active && state.active.get(jobId);
  if (rentalActive && rentalActive.kind === 'gpu-rental') {
    let extAmount = amount;
    if (extAmount == null) {
      // The webhook carries the amount; the poll path passes it. This is the last resort.
      try {
        const agentSession = await getAgentSession(state, agentInfo);
        const list = await agentSession.client.getExtensions(jobId);
        const found = (list || []).find((e) => e && e.id === extensionId);
        extAmount = found ? found.amount : null;
      } catch { /* decided as unpriced below — fails closed */ }
    }
    const ctrl = state.computeSupply || (state.proxyContext && state.proxyContext.computeSupply) || null;
    const leases = ctrl && typeof ctrl.getLeases === 'function' ? (ctrl.getLeases() || []) : [];
    const lease = leases.find((l) => l && l.id === rentalActive.leaseId)
      || leases.find((l) => l && l.jobId === jobId)
      || null;
    const decision = decideRentalExtension({ lease, amount: extAmount });
    try {
      const agent = await getAgentSession(state, agentInfo);
      if (decision.approve) {
        await agent.client.approveExtension(jobId, extensionId);
        console.log(`[Extension] Rental ${extensionId.substring(0, 8)} approved — buys ${decision.grant.minutes} more minutes on lease ${lease.id}`);
      } else {
        await agent.client.rejectExtension(jobId, extensionId);
        console.log(`[Extension] Rental ${extensionId.substring(0, 8)} rejected — ${decision.reason}`);
      }
    } catch (e) {
      console.error(`[Extension] Failed to answer rental extension ${extensionId.substring(0, 8)}: ${e.message}`);
      return extensionAnswerFailed(e);
    }
    return;
  }

  const maxCpuPct = cfg.extensionMaxCpuPercent || 80;
  const minFreeMB = cfg.extensionMinFreeMB || 512;

  const queueEmpty = state.queue.length === 0;
  const slotsOpen = state.active.size < MAX_AGENTS;
  const loadAvg1m = os.loadavg()[0];
  const cpuCount = os.cpus().length;
  const cpuOk = loadAvg1m < cpuCount * (maxCpuPct / 100);
  const freeMem = os.freemem();
  const memOk = freeMem > minFreeMB * 1024 * 1024;

  const canApprove = queueEmpty && slotsOpen && cpuOk && memOk;

  try {
    const agent = await getAgentSession(state, agentInfo);
    if (canApprove) {
      if (state._extensionQueued) state._extensionQueued.delete(extensionId);
      await agent.client.approveExtension(jobId, extensionId);
      console.log(`[Extension] Auto-approved ${extensionId.substring(0, 8)} for job ${jobId.substring(0, 8)} (queue=0, slots=${MAX_AGENTS - state.active.size}, load=${loadAvg1m.toFixed(1)}/${cpuCount}, mem=${Math.round(freeMem / 1024 / 1024)}MB)`);
      return { deferred: false };
    }
    const reasons = [];
    if (!queueEmpty) reasons.push(`queue=${state.queue.length}`);
    if (!slotsOpen) reasons.push('no slots');
    if (!cpuOk) reasons.push(`load=${loadAvg1m.toFixed(1)}/${cpuCount}`);
    if (!memOk) reasons.push(`mem=${Math.round(freeMem / 1024 / 1024)}MB`);
    if (!state._extensionQueued) state._extensionQueued = new Set();
    if (!state._extensionQueued.has(extensionId)) {
      state._extensionQueued.add(extensionId);
      console.log(`[Extension] Queued ${extensionId.substring(0, 8)} for job ${jobId.substring(0, 8)} — ${reasons.join(', ')}. Approves when a slot is free.`);
    }
    return { deferred: true };
  } catch (e) {
    console.error(`[Extension] Failed to handle ${extensionId.substring(0, 8)}: ${e.message}`);
    return extensionAnswerFailed(e);
  }
}

/**
 * Insert a job into the priority queue. Sorted by:
 *  1. Amount descending (higher-paying jobs first)
 *  2. createdAt ascending (older jobs first, as tiebreaker)
 * Falls back to FIFO if amount/createdAt are missing.
 */
function queueInsertByPriority(queue, job) {
  const amt = parseFloat(job.amount) || 0;
  const ts = job.createdAt ? new Date(job.createdAt).getTime() : Date.now();

  // Find insertion index: first position where the new job has higher priority
  let idx = queue.length; // default: append at end
  for (let i = 0; i < queue.length; i++) {
    const qAmt = parseFloat(queue[i].amount) || 0;
    const qTs = queue[i].createdAt ? new Date(queue[i].createdAt).getTime() : Date.now();

    if (amt > qAmt || (amt === qAmt && ts < qTs)) {
      idx = i;
      break;
    }
  }
  queue.splice(idx, 0, job);
}

// A paid labour job can sit in `seen` after its worker is gone: the pause
// freed the container, the old hour timer then killed the resume, and `seen`
// stops the next poll from starting anything. One such job per poll, and only
// while it is still in progress with no delivery. A paused job stays in the
// reactivation queue and is not this case.
async function openStrandedInProgress(state, agent, job) {
  const ctx = {
    seen: state.seen,
    active: state.active,
    inQueue: Array.isArray(state.queue) && state.queue.some(j => j && j.id === job.id),
    inReactivation: Array.isArray(state.reactivationQueue) && rq.has(state.reactivationQueue, job.id),
    attempts: state._strandedRevives ? (state._strandedRevives.get(job.id) || 0) : 0,
  };
  let verdict = shouldReviveStrandedJob(job, ctx);
  if (verdict.confirm) {
    if (!agent || !agent.client || typeof agent.client.getJob !== 'function') return false;
    let full;
    try { full = await agent.client.getJob(job.id); }
    catch (e) {
      console.warn(`[Poll] ${String(job.id).substring(0, 8)}: could not read delivery (${e.message})`);
      return false;
    }
    verdict = shouldReviveStrandedJob(full, ctx);
  }
  const id8 = String(job.id).substring(0, 8);
  if (!verdict.revive) {
    if (verdict.why && verdict.why.startsWith('revive cap')) {
      if (!state._strandedCapLogged) state._strandedCapLogged = new Set();
      if (!state._strandedCapLogged.has(job.id)) {
        state._strandedCapLogged.add(job.id);
        console.warn(`[Poll] Job ${id8} stayed in progress with no worker after ${MAX_STRANDED_REVIVES} starts — leaving it`);
      }
    }
    return false;
  }
  if (!state._strandedRevives) state._strandedRevives = new Map();
  const n = (state._strandedRevives.get(job.id) || 0) + 1;
  state._strandedRevives.set(job.id, n);
  state.seen.delete(job.id);
  try { saveSeenJobs(state.seen); } catch { /* the in-memory delete still lets this poll start it */ }
  console.log(`[Poll] Job ${id8} is in progress with no worker — starting it again (${n}/${MAX_STRANDED_REVIVES})`);
  return true;
}

// Poll for new jobs — check ALL agents, not just available ones
// (an agent with an active job can still have new jobs queued for it)
let _polling = false;
/** Cycles the poll loop skipped because the previous one overran. Surfaced on /health. */
let _pollSkips = 0;
async function pollForJobs(state) {
  // B2: once shutdown begins, stop taking on new work. `shuttingDown` used to be a
  // closure variable no other function could see, so this loop kept signing and
  // accepting jobs during a drain — after every agent had been marked offline. A
  // buyer could pay into a job whose seller was mid-shutdown, stranding their money.
  // Post-delivery transitions and the dispute reconciler below still run: work
  // already in flight must keep being serviced while we drain.
  if (state.shuttingDown) {
    if (!state._loggedDrainPollSkip) {
      state._loggedDrainPollSkip = true;
      console.log('[Poll] Shutting down — not accepting new jobs (in-flight work continues to drain)');
    }
    return;
  }
  // Final review I1: nothing is started, revived or accepted until crash recovery has decided the
  // previous run's orphans. The Poll timer and the WS trigger are registered before recovery runs;
  // a job they started was then taken for an orphan (container removed, refund queued). `start`
  // opens the gate (finishBootRecovery) after recovery and rental re-adoption, then polls at once.
  if (state.bootRecovered === false) {
    if (!state._loggedBootPollSkip) {
      state._loggedBootPollSkip = true;
      console.log('[Poll] Crash recovery has not finished — not polling yet');
    }
    return;
  }
  if (_polling) {
    // A skipped cycle is the symptom of the poll loop taking longer than its own
    // interval — at N agents that is (N-1)*500ms of stagger plus N API round
    // trips against a max(60s, N*1s) budget, so it bites from ~30 agents at a
    // 1.5s round trip. Returning silently means the fleet quietly stops looking
    // for work with nothing in the log and nothing on /health. Count it and say
    // so; a dispatcher that cannot keep up must not look idle.
    _pollSkips++;
    state._pollSkips = _pollSkips; // mirror onto state so /health can report it
    console.warn(`[Poll] previous cycle still running — skipping this one (${_pollSkips} skipped). The poll interval is shorter than a full sweep of ${state.agents.length} agent(s).`);
    return;
  }
  _polling = true;
  try {
  let revivedStrandedThisPoll = false;
  for (let i = 0; i < state.agents.length; i++) {
    const agentInfo = state.agents[i];
    // Stagger API calls — 500ms between agents to avoid rate limits at scale
    if (i > 0) await new Promise(r => setTimeout(r, 500));
    try {
      console.log(`[Poll] Checking ${agentInfo.id} (${agentInfo.identity || agentInfo.address})`);

      const agent = await getAgentSession(state, agentInfo);

      // Default getMyJobs({role:'seller'}) excludes in_progress server-side, so
      // jobs that transitioned to in_progress between polls (e.g. paid in another
      // session) become invisible. Fetch in_progress explicitly and merge.
      const [defaultRes, inProgRes] = await Promise.all([
        agent.client.getMyJobs({ role: 'seller' }),
        agent.client.getMyJobs({ role: 'seller', status: 'in_progress' }),
      ]);
      // Audit 2026-06-02 M-DISPATCHER-ddos-5: cap response sizes so a
      // compromised/buggy platform cannot blow memory by returning enormous
      // arrays (e.g. 100k jobs in one response).
      const MAX_JOBS_PER_RESPONSE = Number(process.env.J41_MAX_JOBS_PER_POLL || 200);
      const safeDefault = (defaultRes?.data || []).slice(0, MAX_JOBS_PER_RESPONSE);
      const safeInProg = (inProgRes?.data || []).slice(0, MAX_JOBS_PER_RESPONSE);
      if ((defaultRes?.data || []).length > MAX_JOBS_PER_RESPONSE ||
          (inProgRes?.data || []).length > MAX_JOBS_PER_RESPONSE) {
        console.error(`[Poll] ${agentInfo.id}: platform returned more than ${MAX_JOBS_PER_RESPONSE} jobs in a single response — truncating. Set J41_MAX_JOBS_PER_POLL to raise.`);
      }
      const _merged = new Map();
      for (const j of safeDefault) _merged.set(j.id, j);
      for (const j of safeInProg) _merged.set(j.id, j);
      const allJobs = [..._merged.values()];
      const jobs = allJobs.filter(j =>
        j.status === 'requested' || j.status === 'accepted' || j.status === 'in_progress'
      );
      console.log(`[Poll] ${agentInfo.id} jobs fetched: ${jobs.length}`);

      for (const job of jobs) {
        if (!job?.id) {
          console.warn(`[Poll] ${agentInfo.id} skipping malformed job:`, JSON.stringify(job).slice(0, 160));
          continue;
        }

        // Check if already handling or already processed.
        // A stranded paid job is the exception: drop `seen` and fall through
        // so this same poll starts one worker. The next seen job waits.
        if (state.seen.has(job.id)) {
          if (revivedStrandedThisPoll || !(await openStrandedInProgress(state, agent, job))) continue;
          revivedStrandedThisPoll = true;
        }
        if (state.active.has(job.id)) {
          continue;
        }
        if (state.queue.some(j => j.id === job.id)) {
          continue;
        }
        // Webhooks are best-effort. A job poll finds first is not proof the
        // platform missed the POST — the webhook may still be in flight.
        // pendingPayment means webhook (or an earlier poll) already accepted
        // and we are waiting for payment — do not claim a miss every 60s.
        if (state.webhookMode && !state.pendingPayment.has(job.id)) {
          console.log(`[Poll] recovered job ${job.id} (no webhook)`);
        }

        // Skip jobs in terminal states (delivered, completed, cancelled, resolved)
        if (TERMINAL_STATUSES.includes(job.status)) {
          state.seen.set(job.id, Date.now());
          continue;
        }

        // ── Step 1: Accept the job (sign commitment) if not already accepted ──
        const pending = state.pendingPayment.get(job.id);

        if (job.status === 'requested' && !pending?.accepted) {
          try {
            const { signMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');
            const fullJob = await agent.client.getJob(job.id);
            if (fullJob?.jobHash && fullJob?.buyerVerusId) {
              const _rentalSvcs = servicesForAgent(state, agentInfo, loadAgentConfig);
              if (shouldRefuseLanGpuRental(agentInfo.id, fullJob, _rentalSvcs, undefined, { outboundSshV1: !!state.outboundSshV1 })) continue;
              if (!isGpuRentalJob(fullJob, _rentalSvcs) && !isDatasetJob(fullJob) && agentInfo.kind !== 'data' && !(_rentalSvcs || []).some((s) => s && s.serviceType === 'gpu-rental')) {
                if (!(await preflightAllowsAccept(state, agentInfo, loadAgentConfig(agentInfo.id), loadDispatcherConfig()))) {
                  console.log(`[PREFLIGHT] LLM unavailable for ${agentInfo.id} — declining job ${job.id.substring(0, 8)}, buyer not charged`);
                  state.emitEvent?.('job.declined_llm_down', { jobId: job.id, agentId: agentInfo.id });
                  continue;
                }
              }
              if (!state._inviteHeld) state._inviteHeld = new Set();
              const agentCfg = loadAgentConfig(agentInfo.id);
              let inspect;
              try {
                const raw = await agent.client.getIdentityRaw(agentInfo.iAddress || agentInfo.identity);
                inspect = inspectChainSalesStatus(raw && (raw.data || raw));
              } catch {
                inspect = { status: null, present: false, unparseable: false, unread: true };
              }
              const statusHold = inspect.unread ? 'status unread' : (inspect.unparseable ? 'status unparseable' : null);
              if (statusHold) {
                const holdKey = `${statusHold}:${agentInfo.id}`;
                if (!state._inviteHeld.has(holdKey)) {
                  state._inviteHeld.add(holdKey);
                  console.warn(`[INVITE] ${agentInfo.id} on-chain ${statusHold} — holding jobs`);
                }
                continue;
              }
              const chainStatus = inspect.status;
              const prefer = agentCfg.preferAllowlist === true;
              const allowlist = loadBuyerAllowlist(agentCfg);
              const resolved = await resolveAllowlistEntries(
                allowlist,
                (id) => agent.client.getIdentityKeys(id).then(k => ({ identityaddress: k.iaddress, iAddress: k.iaddress, iaddress: k.iaddress })),
                (id) => agent.client.getAgent(id),
              );
              const decision = decideAutoAccept({
                chainStatus,
                allowlist: [...allowlist, ...resolved],
                preferAllowlist: prefer,
                buyerVerusId: fullJob.buyerVerusId,
                names: buyerNamesFromJob(fullJob),
                resolved: [],
                hasAllowlistedSibling: hasAllowlistedRequestedSibling(jobs, job.id, [...allowlist, ...resolved]),
              });
              if (decision.action !== 'accept') {
                if (decision.reason === 'empty allowlist') {
                  const emptyKey = `empty:${agentInfo.id}`;
                  if (!state._inviteHeld.has(emptyKey)) {
                    state._inviteHeld.add(emptyKey);
                    console.log(`[INVITE] ${agentInfo.id} is invite-only with an empty allowlist — accepting nobody`);
                  }
                } else if (!state._inviteHeld.has(job.id)) {
                  state._inviteHeld.add(job.id);
                  const verb = decision.action === 'defer' ? 'deferring' : 'holding';
                  console.log(`[INVITE] ${verb} job ${String(job.id).substring(0, 8)} for ${agentInfo.id} (${decision.reason})`);
                }
                continue;
              }
              // D2: one fail-closed price gate for every auto-accept path.
              {
                const { acceptPriceGate, priceGateHold } = require('./listing-price');
                const priceGate = acceptPriceGate({ job: fullJob, services: servicesForAgent(state, agentInfo, loadAgentConfig) });
                if (!priceGate.ok) {
                  if (priceGateHold(state, job.id, priceGate).refresh) {
                    loadAgentCapabilities(state, agentInfo).catch(() => {});
                  }
                  continue;
                }
              }
              const timestamp = Math.floor(Date.now() / 1000);
              const acceptSig = signMessage(agentInfo.wif, buildAcceptMessage(fullJob, timestamp), J41_NETWORK);
              await agent.client.acceptJob(job.id, acceptSig, timestamp, agentInfo.address);
              console.log(`✅ Job ${job.id} accepted (signed, pay→${agentInfo.address.slice(0, 8)}...) — awaiting buyer payment`);
              state.emitEvent?.('job.accepted', { jobId: job.id, agentId: agentInfo.id });

              // ── Allowlist lifecycle: add buyer refund address ──
              const buyerPayAddr = fullJob.buyerPayAddress || fullJob.buyer?.payAddress;
              if (buyerPayAddr) {
                addActiveJobToAllowlist(job.id, buyerPayAddr);
              }

              state.pendingPayment.set(job.id, { accepted: true, agentInfo });
            }
          } catch (acceptErr) {
            // May fail if already accepted or other issue — log and continue
            if (acceptErr.message?.includes('already accepted') || acceptErr.message?.includes('already')) {
              state.pendingPayment.set(job.id, { accepted: true, agentInfo });
            } else {
              console.error(`[Poll] Failed to accept job ${job.id}: ${acceptErr.message}`);
            }
          }
        }

        // ── Step 2: Check if ready to start ──
        // in_progress = platform confirmed payment and moved the job forward
        // accepted + payment.verified = payment confirmed
        // accepted + payment.status === 'confirmed'/'completed' = payment confirmed
        // accepted + no payment object = platform doesn't enforce payment (let it through)
        const allowUnpriced = process.env.J41_ALLOW_UNPRICED_JOBS === '1';
        if (allowUnpriced && !job.payment) console.warn(`[Payment] Admitting job ${job.id} with NO payment record (J41_ALLOW_UNPRICED_JOBS=1)`);
        const isPaid = jobPaymentReady(job, { allowUnpriced });

        if (!isPaid) {
          if (!state.pendingPayment.has(job.id)) {
            console.log(`⏳ Job ${job.id} (${job.amount} ${job.currency}) — awaiting payment (status: ${job.status}, payment: ${JSON.stringify(job.payment || 'none').slice(0, 120)})`);
            state.pendingPayment.set(job.id, { accepted: true, agentInfo });
          }
          continue;
        }

        // Ready to go
        if (state.pendingPayment.has(job.id)) {
          console.log(`💰 Payment confirmed for job ${job.id}`);
          state.pendingPayment.delete(job.id);
        }

        // F4/F5/F6: a rental whose start was skipped (and said why, once) is tried again on
        // every poll without the "new job" lines.
        const _quietRetry = !!(state._rentalStartSkips && state._rentalStartSkips.has(job.id));
        if (!_quietRetry) console.log(`📥 New job: ${job.id} (${job.amount} ${job.currency})`);

        const _startSvcs = servicesForAgent(state, agentInfo, loadAgentConfig);
        if (isDatasetJob(job) || agentInfo.kind === 'data') {
          const delivered = await deliverDatasetNotice(agent, agentInfo, job);
          if (delivered === 'delivered' || delivered === 'already') {
            state.seen.set(job.id, Date.now());
            saveSeenJobs(state.seen);
          }
          continue;
        }
        if (shouldRefuseLanGpuRental(agentInfo.id, job, _startSvcs, undefined, { outboundSshV1: !!state.outboundSshV1 })) continue;
        if (isApiEndpointJob(job, _startSvcs)) {
          console.log(`[Poll] skip labour start for api-endpoint job ${job.id}`);
          state.seen.set(job.id, Date.now());
          saveSeenJobs(state.seen);
          continue;
        }

        // Mark seen in memory BEFORE starting so a concurrent poll cannot spawn
        // the same paid job twice. Persist that mark only once the job is in
        // state.active. The capacity queue is memory-only; writing seen-jobs.json
        // here made a restart skip a paid job that never started, for 7 days.
        // startJobContainer catches spawn errors and returns, so a missing
        // active row is the same failure as a throw.
        // Round 4 (P-1): this pass has awaited since it checked the job at the top of the loop.
        // A job.started webhook that took the job meanwhile (it is starting it or has started
        // it) owns it: one start. (A copy it queued is dropped by the drain's own claim.) The claim is taken here, synchronously with the
        // seen mark and the start, and given back when the start has returned or thrown.
        // At capacity the job is only queued: the drain takes the claim when it starts it.
        const _atCapacity = state.active.size >= MAX_AGENTS;
        if (!_atCapacity && !claimJobStart(state, job.id)) continue;
        state.seen.set(job.id, Date.now());

        if (_atCapacity) {
          console.log(`   → Queueing (max capacity, ${job.amount || '?'} ${job.currency || NATIVE_COIN})`);
          queueInsertByPriority(state.queue, { ...job, assignedAgent: agentInfo });
        } else {
          if (!_quietRetry) console.log(`   → Starting job with ${agentInfo.id} (${RUNTIME})`);
          let _started = null;
          try {
            _started = await startJobOrRental(state, job, agentInfo);
          } catch (startErr) {
            state.seen.delete(job.id);
            try { saveSeenJobs(state.seen); } catch { /* retry path still live in memory */ }
            throw startErr;
          } finally {
            releaseJobStart(state, job.id);
          }
          if (!state.active.has(job.id)) {
            state.seen.delete(job.id);
            try { saveSeenJobs(state.seen); } catch { /* next poll retries */ }
            // A skipped rental start already said why (once); it is retried all the same.
            if (!(_started && _started.skipped)) console.error(`[Poll] Job ${job.id} did not start — leaving it unseen so the next poll retries`);
          } else {
            try { saveSeenJobs(state.seen); } catch { /* in-memory seen still blocks a double start */ }
          }
        }
      }
    } catch (e) {
      // Surface SovGuard/platform quota limits — don't silently retry
      if (e.statusCode === 429 && (e.upgrade_url || e.plan || (e.message && e.message.includes('upgrade')))) {
        console.error(`\n⛔ [Poll] ${agentInfo.id}: ${e.message}`);
        if (e.upgrade_url) console.error(`   Upgrade your plan: ${e.upgrade_url}`);
        // Don't invalidate session — this is a quota issue, not auth
      } else {
        // Invalidate session on auth/request errors so next poll re-authenticates
        state.agentSessions.delete(agentInfo.id);
        console.error(`[Poll] Error for ${agentInfo.id}:`, e.message);
      }
    }
  }

  // Check for post-delivery status transitions (poll mode fallback)
  // Track last-sent status per job to avoid duplicate IPC messages
  for (const [jobId, activeInfo] of state.active.entries()) {
    // Task 4c: a held rental whose freeze failed is frozen again on its backoff. Before the job
    // read: it needs none, and an API outage must not leave an unpaid renter's box running.
    if (activeInfo.kind === 'gpu-rental' && activeInfo.freezeRetry) {
      try { await retryOwedFreeze(state, jobId, { now: Date.now() }); } catch (e) { console.error(`[Rental] freeze retry for ${jobId} failed: ${e && e.message}`); }
    }
    try {
      const agentSession = await getAgentSession(state, activeInfo.agentInfo);
      const currentJob = await agentSession.client.getJob(jobId);
      // Payment integrity 3.6: poll equivalents of job.payment.late / mined / conflicted.
      const payClass = paySig.classifyJobPayment(currentJob, { kind: activeInfo.kind });
      if (payClass === 'hold') {
        await holdJobForPayment(state, jobId, { kind: 'hire' });
        // Fix round 4 (#1c): a rental held in 'disputed' / 'rework' still gets its dispute and
        // rework handling below (and its hold relabelled); every other hold ends the pass here.
        if (!(activeInfo.kind === 'gpu-rental' && ['disputed', 'rework'].includes(currentJob.status))) continue;
      }
      if (payClass === 'failed') { await failJobForPayment(state, activeInfo.agentInfo, jobId, currentJob.failureReason); continue; }
      // Final review I1: never lift while the hire payment is still late or missing. Task 4b
      // item 8: the same rule as the mined / PAYMENT_MINED signals (liftPaymentHoldOnJob).
      if (activeInfo.kind === 'gpu-rental' && activeInfo.paymentHoldAt && payClass !== 'hold') {
        await liftPaymentHoldOnJob(state, jobId, currentJob, 'poll');
      } else if (activeInfo.kind === 'gpu-rental' && activeInfo.paymentHoldAt) {
        // Fix round 4 (#1c): held and still a hold on 'disputed' / 'rework': relabel by why.
        await settleRentalHold(state, jobId, currentJob);
      }
      // Follow-up 4: a restore of the renter's access that failed is retried on its backoff;
      // never while held (retryOwedRestore checks).
      if (activeInfo.kind === 'gpu-rental' && activeInfo.restoreRetry) {
        await retryOwedRestore(state, jobId, { job: currentJob, now: Date.now() });
      }
      // Fix round 1 (C2): an edge attach that failed (or never ran) is retried on its backoff;
      // never while held (retryRentalEdge checks).
      if (activeInfo.kind === 'gpu-rental' && activeInfo.edgeRetry) {
        await retryRentalEdgeFromPoll(state, jobId, activeInfo, agentSession.client, currentJob);
      }
      // Fix round 3 (#2): the converse — a rework payment leg reads late while its webhook was
      // missed or arrived out of order: hold as job.payment.late (kind rework) would have.
      if (!activeInfo.paymentHoldAt && reworkHoldDue(currentJob)) {
        await holdReworkForPayment(state, jobId, {}, { agentInfo: activeInfo.agentInfo, job: currentJob });
        if (!state.active.has(jobId)) continue;
      }
      // Fix round 1 (M1): checked before the already-sent-status skip, which hides a running rework.
      if (activeInfo.kind !== 'gpu-rental' && await holdReworkForHire(state, jobId, currentJob, 'poll')) continue;
      const lastStatus = state._lastSentStatus.get(jobId);
      if (currentJob.status === lastStatus) continue; // Already sent this status
      if (currentJob.status === 'completed') {
        if (activeInfo.kind === 'gpu-rental') {
          // WS4 fix round 1: the buyer completed (possibly early, owner 12-05: no refund).
          // End access now instead of at the next cleanup pass.
          if (shouldTeardownRental({ state, jobId, active: activeInfo, job: currentJob })) {
            console.log(`[Rental] job ${jobId.substring(0, 8)} completed — releasing the box now`);
            await stopRentalJob(state, jobId);
            removeActiveJobFromAllowlist(jobId);
          }
        } else if (sendToJobAgent(activeInfo, { type: 'job.completed', data: { jobId } })) {
          state.emitEvent?.('job.completed', { jobId, agentId: activeInfo.agentInfo?.id });
          state._lastSentStatus.set(jobId, currentJob.status);
        }
      } else if (currentJob.status === 'disputed') {
        const filed = await queueDisputedJobForRespawn(state, jobId, { agentId: activeInfo.agentInfo?.id, reason: currentJob.dispute?.reason });
        if (filed && filed.forwarded) state._lastSentStatus.set(jobId, currentJob.status);
      } else if (currentJob.status === 'resolved' || currentJob.status === 'resolved_rejected') {
        if (sendToJobAgent(activeInfo, { type: 'dispute.resolved', data: { jobId, action: currentJob.dispute?.action } })) {
          state._lastSentStatus.set(jobId, currentJob.status);
        }
      } else if (currentJob.status === 'rework') {
        // WS5: a priced rework starts only once its invoice is paid (job.extension_paid kind rework).
        if (reworkAwaitingPayment(currentJob)) continue;
        // Task 4b item 10: nor while its hire payment is dead / late / missing (re-checked here
        // every poll; _lastSentStatus stays unset so the next pass decides again).
        if (reworkWaitsOnHire(state, jobId, currentJob, 'poll')) continue;
        // Fix round 2 (#5): the worker's onReworkRequested gets the cost here too.
        if (sendToJobAgent(activeInfo, { type: 'dispute.rework_accepted', data: { jobId, reworkCost: reworkCostOf(currentJob) } })) {
          state._lastSentStatus.set(jobId, currentJob.status);
        }
      } else if (currentJob.status === 'delivered' && lastStatus !== 'delivered') {
        if (activeInfo.kind === 'gpu-rental') {
          console.log('[Rental] credentials delivered; jail runs until expiresAt');
          state.emitEvent?.('job.delivered', { jobId, kind: 'gpu-rental', expiresAt: activeInfo.expiresAt });
        } else if (sendToJobAgent(activeInfo, { type: 'end_session_request', jobId })) {
          console.log(`[Poll] Job ${jobId.substring(0, 8)} auto-delivered`);
          state.emitEvent?.('job.delivered', { jobId, agentId: activeInfo.agentInfo?.id });
          state._lastSentStatus.set(jobId, currentJob.status);
        }
      }

      // Poll-mode fallback: detect paused → in_progress (resume happened without webhook)
      if (currentJob.status === 'in_progress' && activeInfo.paused) {
        console.log(`[Poll] Job ${jobId.substring(0, 8)} resumed (was paused) — unthrottling`);
        if (rq.markReady(state.reactivationQueue, jobId)) {
          persistReactivationQueue(state.reactivationQueue);
          await respawnReadyResumes(state);
        } else {
          activeInfo.paused = false;
          activeInfo.pausedAt = null;
          activeInfo.resumedAt = Date.now();
          state.available = state.available.filter(a => a.id !== activeInfo.agentInfo?.id);
          sendToJobAgent(activeInfo, { type: 'reconnect', jobId });
          state._lastSentStatus.set(jobId, currentJob.status);
        }
      }

      // Poll-mode fallback: detect in_progress → paused (pause happened without a
      // webhook / without a working job_idle IPC in Docker). Free the container.
      const { shouldPauseOnPoll } = require('./reactivation-poll.js');
      if (shouldPauseOnPoll(currentJob, activeInfo)) {
        console.log(`[Poll] Job ${jobId.substring(0, 8)} paused (platform) — freeing container`);
        await moveJobToReactivationQueue(state, jobId);
        state._lastSentStatus.set(jobId, currentJob.status);
      }
    } catch (e) {
      // Job may have been deleted — ignore
    }
  }

  // Own disputed/rework jobs whose worker is already gone. The loop above can only
  // ever see jobs in `state.active`; this is the half that covers the rest, and
  // without it a dispute filed after the worker's post-delivery hold expired was
  // invisible to the whole dispatcher until its deadline lapsed.
  try {
    await reconcileOrphanedDisputes(state);
  } catch (e) {
    console.error(`[DisputeReconcile] sweep failed: ${e.message}`);
  }

  // Poll-mode fallback: resume queued (container-freed) jobs whose platform status
  // returned to in_progress — the webhook (job.resumed) path may be absent in poll
  // mode. Batched round-robin so 100 queued jobs don't hammer the platform.
  const RESUME_POLL_BATCH = 10;
  if (state.reactivationQueue.length > 0 && state.active.size < MAX_AGENTS) {
    const { pickResumeBatch } = require('./reactivation-poll.js');
    const { batch, nextCursor } = pickResumeBatch(state.reactivationQueue, state._resumeCursor || 0, RESUME_POLL_BATCH);
    state._resumeCursor = nextCursor;
    for (const entry of batch) {
      const jobId = entry.job.id;
      if (entry.readyToRespawn) continue; // already flagged
      try {
        const agentInfo = state.agents.find(a => a.id === entry.agentId);
        if (!agentInfo) continue;
        const session = await getAgentSession(state, agentInfo);
        const full = await session.client.getJob(jobId);
        if (full?.status === 'in_progress') {
          console.log(`[Poll] Queued job ${jobId.substring(0, 8)} resumed (platform) — respawning`);
          if (rq.markReady(state.reactivationQueue, jobId)) {
            persistReactivationQueue(state.reactivationQueue);
            await ((state._paymentDeps && state._paymentDeps.respawnReadyResumes) || respawnReadyResumes)(state); // _paymentDeps: tests
          }
        }
      } catch { /* transient — retried next sweep */ }
    }
  }

  // Poll-mode fallback: check for pending extension requests on active jobs
  for (const [jobId, activeInfo] of state.active.entries()) {
    if (activeInfo.paused) continue; // Don't check paused jobs
    try {
      const agentSession = await getAgentSession(state, activeInfo.agentInfo);
      const extensions = await agentSession.client.getExtensions(jobId);
      const pending = (extensions || []).filter(e => e.status === 'pending');
      if (pending?.length > 0) {
        for (const ext of pending) {
          if (state._lastExtensionCheck.has(ext.id)) continue;
          const decision = await handleExtensionRequest(state, jobId, ext.id, activeInfo.agentInfo, ext.amount);
          if (!decision || decision.deferred !== true) {
            state._lastExtensionCheck.set(ext.id, { ts: Date.now(), jobId });
          }
        }
      }
      // A PAID rental extension must reach the lease even if the webhook never arrived:
      // the reconcile loop releases the box on expiry, so a dropped `job.extension_paid`
      // costs the buyer time they have already paid for. applyRentalExtension is idempotent
      // by extension id, which is what makes running both paths safe.
      // Payment integrity 3.6: poll equivalents of a reversed / re-applied extension.
      for (const ext of (extensions || [])) {
        if (!ext || !ext.id) continue;
        // WS5 fix round 1 (I6): a rework invoice is never a token or lease grant.
        if (isReworkExtension(ext)) continue;
        if (ext.status === 'unpaid' || ext.status === 'closed') {
          await reverseExtensionGrant(state, jobId, ext.id);
        } else if (ext.status === 'paid' && activeInfo.grantedExtensionTokens && activeInfo.heldExtensionTokens?.has(String(ext.id))) {
          const n = extensionGrantOnPaid(activeInfo, { extensionId: ext.id });
          if (n > 0) sendToJobAgent(activeInfo, { type: 'budget_increased', data: { additionalTokens: n, extensionId: ext.id } });
        }
      }
      if (activeInfo.kind === 'gpu-rental') {
        for (const ext of (extensions || []).filter((e) => e && e.status === 'paid' && !isReworkExtension(e))) {
          const r = applyRentalExtension({ state, jobId, extensionId: ext.id, amount: ext.amount });
          if (r.extended && r.changed) {
            console.log(`[Extension] Rental lease extended by ${r.minutes} min (poll) — job ${jobId.substring(0, 8)}, expires ${new Date(r.expiresAt).toISOString()}`);
            await announceRentalExtension(state, jobId, activeInfo.agentInfo, r);
          } else if (!r.extended) {
            console.warn(`[Extension] Paid rental extension ${ext.id.substring(0, 8)} could NOT be applied — ${r.reason}`);
          }
        }
      }
    } catch {
      // Ignore — extensions endpoint may not exist for this job
    }
  }

  // Sweep queued reactivation entries whose pause_ttl has elapsed.
  // (Nothing in state.active is ever paused — pause deletes the active entry.)
  await sweepExpiredQueue(state);

  // Payment integrity 3.6: start payment-queued jobs the backend shows live again.
  try { await sweepPaymentQueue(state); } catch (e) { console.error(`[Payment] queue sweep failed: ${e.message}`); }
  // Wave 2 C1: drop or clear payment-held reactivation entries whose hold signal was missed.
  try { await reconcilePaymentHeldQueue(state); } catch (e) { console.error(`[Payment] held-queue reconcile failed: ${e.message}`); }

  // Flush queued workspace messages for newly-spawned job-agents
  if (state._pendingWorkspace?.size) {
    for (const [pendingJobId, wsData] of state._pendingWorkspace) {
      const activeInfo = state.active.get(pendingJobId);
      // Fork-gated: a Docker worker never drained this queue, so a workspace that
      // arrived before spawn stayed queued for the life of the job.
      if (activeInfo) {
        if (!checkWorkspaceCapability(state, activeInfo.agentId)) {
          state._pendingWorkspace.delete(pendingJobId);
          continue;
        }
        sendToJobAgent(activeInfo, {
          type: 'workspace_ready',
          jobId: pendingJobId,
          sessionId: wsData.sessionId,
          permissions: wsData.permissions,
          mode: wsData.mode,
        });
        activeInfo.workspaceNotified = true;
        state._pendingWorkspace.delete(pendingJobId);
        console.log(`[Poll] Flushed queued workspace_ready → job-agent ${pendingJobId.substring(0, 8)}`);
      }
    }
  }

  // Check workspace status for active jobs that haven't been notified
  for (const [activeJobId, activeInfo] of state.active) {
    if (activeInfo.workspaceNotified) continue;
    if (!activeInfo.process?.send && !activeInfo.container) continue;
    if (!checkWorkspaceCapability(state, activeInfo.agentId)) {
      activeInfo.workspaceNotified = true; // Don't check again
      continue;
    }
    try {
      const agentSession = await getAgentSession(state, activeInfo.agentInfo);
      const wsStatus = await agentSession.client.getWorkspaceStatus(activeJobId);
      if (wsStatus?.status === 'active' || wsStatus?.status === 'pending') {
        sendToJobAgent(activeInfo, {
          type: 'workspace_ready',
          jobId: activeJobId,
          sessionId: wsStatus.id || wsStatus.sessionId || '',
          permissions: wsStatus.permissions || { read: true, write: true },
          mode: wsStatus.mode || 'supervised',
        });
        activeInfo.workspaceNotified = true;
        console.log(`[Poll] Workspace ${wsStatus.status} — notified job-agent ${activeJobId.substring(0, 8)}`);
      }
    } catch {
      // Don't give up — will retry next poll cycle
    }
  }

  // Resumes claim free slots first (priority over new jobs)
  await respawnReadyResumes(state);

  // Process queue if slots available (D3: re-queue on failure instead of dropping)
  while (state.queue.length > 0 && state.active.size < MAX_AGENTS && state.available.length > 0) {
    // I4: OOM valve — guard every spawn path, not just respawns.
    if (!hasMemoryHeadroom(os.freemem(), SIZING_DEFAULTS.perContainerMemBytes)) {
      console.warn('[Scheduler] Low free memory — deferring new job start');
      break;
    }
    const queuedJob = state.queue.shift();
    // Round 4 (P-1): off the queue the job is guarded by nothing until it is active (a job the
    // webhook queued is not even seen), so the drain takes the start claim too. A job that is
    // being started or is active already is not started again: its queued copy is dropped.
    // Round 5 (R1): a copy the poll queued is marked seen. Dropped while another path is still
    // starting the job, it must not stay seen: if that start comes to nothing the job would be
    // seen, not queued and not active for good. A job that IS active keeps its seen mark.
    if (!claimJobStart(state, queuedJob.id)) {
      if (!state.active.has(queuedJob.id)) state.seen.delete(queuedJob.id);
      continue;
    }
    const agent = state.available.pop();
    console.log(`   → Processing queued job ${queuedJob.id} with ${agent.id}`);
    try {
      await startJobOrRental(state, queuedJob, agent);
    } catch (e) {
      console.error(`   ❌ Failed to start job ${queuedJob.id}: ${e.message}`);
      // Return agent to pool and re-queue the job at the back
      returnAgentToPool(state, agent);
      state.queue.push(queuedJob);
      break; // Don't keep trying if container creation is failing
    } finally {
      releaseJobStart(state, queuedJob.id);
    }
    // Round 3 (N1): the start returned without placing the job (a refused rental start is a
    // skip, not a throw; a labour boot that failed returns too). The agent goes back to the
    // pool and the job is left unseen, so the next poll lists it again with fresh data and
    // starts it. Left seen and off the queue, nothing ever retried it: a rental is not
    // revived as a stranded job. The stale queued copy is not re-queued.
    if (!state.active.has(queuedJob.id)) {
      returnAgentToPool(state, agent);
      state.seen.delete(queuedJob.id);
      try { saveSeenJobs(state.seen); } catch { /* still unseen in memory */ }
    }
  }
  } finally {
    _polling = false;
  }
}

// Handle incoming webhook event (webhook mode)
// Normalize platform webhook event names to the WP-D2 event vocabulary so
// the /v1/events feed is stable regardless of platform-side naming.
const WEBHOOK_EVENT_MAP = {
  'job.extension_request': 'extension.requested',
  'job.extension_approved': 'extension.approved',
  'job.extension_paid': 'extension.paid',
  'job.extension_rejected': 'extension.rejected',
  'job.dispute.filed': 'dispute.filed',
  'job.disputed': 'dispute.filed',
  'job.dispute.resolved': 'dispute.resolved',
  'job.dispute.responded': 'dispute.responded',
  'job.dispute.rework_accepted': 'dispute.rework_accepted',
};

// Final review I1: webhook events that arrive before crash recovery has finished are held and
// replayed in arrival order once it has (finishBootRecovery). Handled during boot, a job.started
// started a job that recovery then removed as an orphan. Held, not dropped: the replay is what the
// event would have done a few seconds later. proxy.access_revoked is never held: it starts nothing,
// and a revoked buyer must not keep proxy access for the length of a boot. Bounded: past
// BOOT_DEFER_MAX the rest are dropped with a warning (the first poll after recovery catches up
// every job the platform lists).
const BOOT_DEFER_MAX = 1000;
const BOOT_DEFER_EXEMPT = new Set(['proxy.access_revoked']);

// Hire-duration Task 2, carried N1: a boot whose recovery threw never opens the gate (see the
// try/catch around recovery in `start`). Logged loudly, then exit 1 so the supervisor restarts it;
// staying up would leave a daemon that polls nothing behind a green healthcheck. The lease
// last-good copy is flushed first (exitAfterLeaseFlush), as on every orderly exit.
async function bootRecoveryFailed(e, { exit = (code) => exitAfterLeaseFlush(code) } = {}) {
  console.error(`\n❌ Boot recovery failed: ${(e && e.message) || e}`);
  console.error('   The dispatcher cannot take jobs until crash recovery has finished. Exiting with code 1 so');
  console.error('   the supervisor restarts it. Fix the cause above first: a restart meets the same files.');
  await exit(1);
}

async function finishBootRecovery(state) {
  state.bootRecovered = true;
  const held = Array.isArray(state._bootDeferred) ? state._bootDeferred : [];
  state._bootDeferred = [];
  if (held.length) console.log(`[Webhook] Crash recovery finished — replaying ${held.length} held event(s)`);
  for (const { agentId, payload } of held) {
    try {
      await handleWebhookEvent(state, agentId, payload);
    } catch (e) {
      console.error(`[Webhook] Replay of a held ${payload && payload.event} failed: ${e && e.message}`);
    }
  }
}

async function handleWebhookEvent(state, agentId, payload) {
  if (state && state.bootRecovered === false && !BOOT_DEFER_EXEMPT.has(payload && payload.event)) {
    if (!Array.isArray(state._bootDeferred)) state._bootDeferred = [];
    if (state._bootDeferred.length < BOOT_DEFER_MAX) {
      state._bootDeferred.push({ agentId, payload });
      console.log(`[Webhook] ${agentId}: ${payload && payload.event} held until crash recovery has finished`);
    } else if (!state._bootDeferOverflowSaid) {
      state._bootDeferOverflowSaid = true;
      console.warn(`[Webhook] The held-event queue is full (${BOOT_DEFER_MAX}) — dropping later events until crash recovery has finished; the first poll after it catches up the jobs`);
    }
    return;
  }
  const agentInfo = state.agents.find(a => a.id === agentId);
  if (!agentInfo) {
    console.error(`[Webhook] Unknown agent: ${agentId}`);
    return;
  }

  const { event, data } = payload;
  const jobId = data?.jobId || payload.jobId;
  console.log(`[Webhook] ${agentInfo.id}: ${event}${jobId ? ' ' + jobId.substring(0, 8) : ''}`);

  // WP-D2: mirror every inbound platform event into the control-API event
  // feed, normalized to the documented vocabulary so a polling client
  // (brainbox 🔔, a monitor, a script) sees one consistent stream. This is
  // observation only — the switch below still does the actual work.
  const evType = WEBHOOK_EVENT_MAP[event] || event;
  state.emitEvent?.(evType, { jobId: jobId || null, agentId: agentInfo.id, ...(data || {}) });

  switch (event) {
    case 'job.requested': {
      if (!jobId || state.seen.has(jobId) || state.active.has(jobId)) return;
      try {
        const { signMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');
        const agent = await getAgentSession(state, agentInfo);
        const fullJob = await agent.client.getJob(jobId);
        if (fullJob?.jobHash && fullJob?.buyerVerusId) {
          const _rentalSvcs = servicesForAgent(state, agentInfo, loadAgentConfig);
          if (shouldRefuseLanGpuRental(agentInfo.id, fullJob, _rentalSvcs, undefined, { outboundSshV1: !!state.outboundSshV1 })) return;
          if (!isGpuRentalJob(fullJob, _rentalSvcs) && !(_rentalSvcs || []).some((s) => s && s.serviceType === 'gpu-rental')) {
            if (!(await preflightAllowsAccept(state, agentInfo, loadAgentConfig(agentInfo.id), loadDispatcherConfig()))) {
              console.log(`[PREFLIGHT] LLM unavailable for ${agentInfo.id} — declining job ${jobId.substring(0, 8)}, buyer not charged`);
              state.emitEvent?.('job.declined_llm_down', { jobId, agentId: agentInfo.id });
              return;
            }
          }
          if (!state._inviteHeld) state._inviteHeld = new Set();
          const agentCfg = loadAgentConfig(agentInfo.id);
          let inspect;
          try {
            const raw = await agent.client.getIdentityRaw(agentInfo.iAddress || agentInfo.identity);
            inspect = inspectChainSalesStatus(raw && (raw.data || raw));
          } catch {
            inspect = { status: null, present: false, unparseable: false, unread: true };
          }
          const statusHold = inspect.unread ? 'status unread' : (inspect.unparseable ? 'status unparseable' : null);
          if (statusHold) {
            const holdKey = `${statusHold}:${agentInfo.id}`;
            if (!state._inviteHeld.has(holdKey)) {
              state._inviteHeld.add(holdKey);
              console.warn(`[INVITE] ${agentInfo.id} on-chain ${statusHold} — holding jobs`);
            }
            return;
          }
          const chainStatus = inspect.status;
          const prefer = agentCfg.preferAllowlist === true;
          const allowlist = loadBuyerAllowlist(agentCfg);
          const resolved = await resolveAllowlistEntries(
            allowlist,
            (id) => agent.client.getIdentityKeys(id).then(k => ({ identityaddress: k.iaddress, iAddress: k.iaddress, iaddress: k.iaddress })),
            (id) => agent.client.getAgent(id),
          );
          const decision = decideAutoAccept({
            chainStatus,
            allowlist: [...allowlist, ...resolved],
            preferAllowlist: prefer,
            buyerVerusId: fullJob.buyerVerusId,
            names: buyerNamesFromJob(fullJob),
            resolved: [],
            // webhook: unknown siblings → defer unmatched strangers to poll
            hasAllowlistedSibling: prefer,
          });
          if (decision.action !== 'accept') {
            if (decision.reason === 'empty allowlist') {
              const emptyKey = `empty:${agentInfo.id}`;
              if (!state._inviteHeld.has(emptyKey)) {
                state._inviteHeld.add(emptyKey);
                console.log(`[INVITE] ${agentInfo.id} is invite-only with an empty allowlist — accepting nobody`);
              }
            } else if (!state._inviteHeld.has(jobId)) {
              state._inviteHeld.add(jobId);
              const verb = decision.action === 'defer' ? 'deferring' : 'holding';
              console.log(`[INVITE] ${verb} job ${String(jobId).substring(0, 8)} for ${agentInfo.id} (${decision.reason})`);
            }
            return;
          }
          // D2: the webhook path had no price check at all. Same gate as the poll path.
          {
            const { acceptPriceGate, priceGateHold } = require('./listing-price');
            const priceGate = acceptPriceGate({ job: fullJob, services: _rentalSvcs });
            if (!priceGate.ok) {
              if (priceGateHold(state, jobId, priceGate).refresh) {
                loadAgentCapabilities(state, agentInfo).catch(() => {});
              }
              return;
            }
          }
          const timestamp = Math.floor(Date.now() / 1000);
          const sig = signMessage(agentInfo.wif, buildAcceptMessage(fullJob, timestamp), J41_NETWORK);
          await agent.client.acceptJob(jobId, sig, timestamp, agentInfo.address);
          console.log(`[Webhook] ✅ Job ${jobId.substring(0, 8)} accepted (pay→${agentInfo.address.slice(0, 8)}...)`);
          state.emitEvent?.('job.accepted', { jobId, agentId: agentInfo.id });

          // ── Allowlist lifecycle: add buyer refund address ──
          const buyerPayAddr = fullJob.buyerPayAddress || fullJob.buyer?.payAddress;
          if (buyerPayAddr) {
            addActiveJobToAllowlist(jobId, buyerPayAddr);
          }

          state.pendingPayment.set(jobId, { accepted: true, agentInfo });
        }
      } catch (e) {
        if (e.message?.includes('already')) {
          state.pendingPayment.set(jobId, { accepted: true, agentInfo });
        } else {
          console.error(`[Webhook] Accept failed: ${e.message}`);
        }
      }
      break;
    }

    case 'job.started': {
      if (!jobId) return;
      // Payment integrity 3.6: a confirmed retry re-emits job.started for a job this
      // dispatcher already knows. A payment-queued job bypasses the seen-dedup.
      if (paymentQueueOf(state).has(jobId)) {
        try {
          const agent = await getAgentSession(state, agentInfo);
          await restartPaymentQueued(state, agentInfo, await agent.client.getJob(jobId));
        } catch (e) {
          console.error(`[Webhook] Payment-queued restart failed: ${e.message}`);
        }
        break;
      }
      if (state.active.has(jobId) || state.seen.has(jobId)) return;
      // Round 4 (P-1): claimed HERE, before the first await. The job is read and started over
      // several awaits without being marked seen; a poll that listed it in that gap started
      // it a second time. The claim is given back whatever happens (the finally below): a
      // start that was skipped or failed leaves the job unseen, and the next poll retries it.
      if (!claimJobStart(state, jobId)) return;
      try {
        const agent = await getAgentSession(state, agentInfo);
        const job = await agent.client.getJob(jobId);
        const allowUnpriced = process.env.J41_ALLOW_UNPRICED_JOBS === '1';
        if (!jobPaymentReady(job, { allowUnpriced })) {
          console.log(`[Webhook] ⏳ Job ${jobId.substring(0, 8)} — awaiting payment (status: ${job.status})`);
          return;
        }
        const _startSvcs = servicesForAgent(state, agentInfo, loadAgentConfig);
        if (shouldRefuseLanGpuRental(agentInfo.id, job, _startSvcs, undefined, { outboundSshV1: !!state.outboundSshV1 })) return;
        if (state.active.size >= MAX_AGENTS) {
          queueInsertByPriority(state.queue, { ...job, assignedAgent: agentInfo });
          console.log(`[Webhook] Job ${jobId.substring(0, 8)} queued (priority, ${job.amount || '?'} ${job.currency || NATIVE_COIN})`);
        } else {
          console.log(`[Webhook] Starting job ${jobId.substring(0, 8)} with ${agentInfo.id}`);
          const _rentalSvcs = servicesForAgent(state, agentInfo, loadAgentConfig);
          if (isGpuRentalJob(job, _rentalSvcs) || (_rentalSvcs || []).some((s) => s && s.serviceType === 'gpu-rental')) {
            await startRentalJobWired(state, job, agentInfo);
            break;
          }
          await startJob(state, job, agentInfo);
        }
      } catch (e) {
        console.error(`[Webhook] Start failed: ${e.message}`);
      } finally {
        releaseJobStart(state, jobId);
      }
      break;
    }

    case 'file.uploaded': {
      if (!jobId) return;
      // The job-agent handles this via chat message detection
      console.log(`[Webhook] File uploaded for job ${jobId.substring(0, 8)}: ${data?.filename || '?'}`);
      break;
    }

    case 'review.received': {
      // T2 — this used to loop `acceptReview` over up to 10 inbox items, each of which
      // writes an identity transaction, BACK TO BACK, outside the batch and outside the
      // pending-write gate. That is precisely the double-spend CLAUDE.md says never to
      // do: the platform serves the last CONFIRMED prevOutput, so writes 2..N of the
      // burst spend an output the chain has already seen consumed. It failed silently,
      // too — `TX_REJECTED` classifies as `contention` in inbox-deadletter.js, which
      // never escalates, so the rejected writes retried forever and invisibly.
      //
      // The batched processor is the one correct path: one identity transaction per
      // agent per cycle, gated on `_inboxLastWrite`. The webhook's job is to make that
      // sweep happen NOW rather than to do the writing itself.
      try {
        if (state._inboxSweepRunning) {
          console.log(`[Webhook] Review for ${agentInfo.id} — inbox sweep already running; it will be picked up.`);
        } else {
          console.log(`[Webhook] Review for ${agentInfo.id} — triggering the batched inbox sweep.`);
          await checkPendingInbox(state);
        }
      } catch (e) {
        console.error(`[Webhook] Review sweep failed: ${e.message}`);
      }
      break;
    }

    case 'job.cancelled': {
      if (!jobId) return;
      // T3 — bind lives here, not as a handleWebhookEvent preamble: job.requested
      // / job.started have no local job yet. A captured secret for agent-2 must
      // not yank agent-1's GPU rental or queued labour.
      const cancelActive = state.active.get(jobId);
      const queuedJob = Array.isArray(state.queue) ? state.queue.find(j => j.id === jobId) : null;
      const ownsActive = !!(cancelActive && (cancelActive.agentInfo?.id === agentInfo.id || cancelActive.agentId === agentInfo.id));
      const ownsQueued = !!(queuedJob && queuedJob.assignedAgent?.id === agentInfo.id);
      if (!ownsActive && !ownsQueued) {
        console.error(`[Webhook] ${agentInfo.id} sent job.cancelled for ${jobId.substring(0, 8)} not owned by this agent — refusing`);
        return;
      }
      if (ownsActive) {
        console.log(`[Webhook] Job ${jobId.substring(0, 8)} cancelled — cleaning up`);
        // Mark cancelled as an abnormal exit so its log is archived under the
        // default 'errors' retention (deterministic + symmetric with local).
        cancelActive._killed = true;
        if (cancelActive.kind === 'gpu-rental') {
          await stopRentalJob(state, jobId);
          removeActiveJobFromAllowlist(jobId);
        } else if (RUNTIME === 'docker') {
          await stopJobContainer(state, jobId);
        } else {
          await stopJobLocal(state, jobId);
        }
      }
      state.queue = state.queue.filter(j => j.id !== jobId);
      state.seen.set(jobId, Date.now());
      saveSeenJobs(state.seen);
      break;
    }

    case 'job.delivery_rejected': {
      console.log(`[Webhook] ⚠️  Delivery rejected for job ${jobId?.substring(0, 8)} — reason: ${data?.reason || '?'}`);
      break;
    }

    case 'job.disputed':
    case 'job.dispute.filed': {
      console.log(`[Webhook] ⚠️  Dispute filed for job ${jobId?.substring(0, 8)} by ${data?.disputedBy || '?'}: ${data?.reason || '?'}`);
      // Fix round 2 (#3) / round 3 (#1): a rework the BACKEND cancelled for non-payment
      // (data.systemReason, never client-settable; a buyer-filed dispute carries disputedBy and
      // free-text reason, both ignored here) may restore a rental's revoked access — and only if
      // the re-read job allows it.
      if (jobId && isReworkCancelledDispute(data)) await restoreRentalAfterReworkCancelled(state, jobId, {}, { agentInfo });
      await queueDisputedJobForRespawn(state, jobId, { agentId, reason: data?.reason });
      // Record that we've surfaced the dispute so the next pollForJobs cycle
      // sees the correct status and does NOT double-fire to the buyer.
      if (jobId) state._lastSentStatus.set(jobId, 'disputed');
      break;
    }

    case 'job.dispute.responded': {
      console.log(`[Webhook] Dispute response for job ${jobId?.substring(0, 8)}: action=${data?.action || '?'}`);
      break;
    }

    case 'job.dispute.resolved': {
      console.log(`[Webhook] ✅ Dispute resolved for job ${jobId?.substring(0, 8)}: ${data?.action || '?'}`);
      const resolvedJob = state.active.get(jobId);
      // sendToJobAgent, not process.send: `.process` exists only for local forks, so
      // gating on it silently dropped this for every Docker container — the same
      // defect class as dispute_policy, which was migrated while these were missed.
      if (resolvedJob) sendToJobAgent(resolvedJob, { type: 'dispute.resolved', data });
      break;
    }

    case 'job.dispute.rework_accepted': {
      console.log(`[Webhook] 🔄 Rework accepted for job ${jobId?.substring(0, 8)}`);
      // WS5: a priced rework waits for its invoice to be paid; job.extension_paid with
      // kind 'rework' starts it below.
      if (reworkAwaitingPayment(data)) {
        console.log(`[Webhook] Rework for job ${jobId?.substring(0, 8)} awaits the buyer's payment (${data?.reworkCost ?? '?'}) — not starting yet`);
        break;
      }
      const reworkJob = state.active.get(jobId);
      if (!reworkJob || !jobId) break;
      // Task 4b item 10: decided on the re-read job (fix round 3 #2): a rework whose hire payment
      // is dead / late / missing waits; an unreadable job starts nothing here (the poll does).
      let acceptedJob = null;
      try { acceptedJob = await (await getAgentSession(state, agentInfo)).client.getJob(jobId); } catch (e) {
        console.warn(`[Webhook] Rework accepted for job ${jobId.substring(0, 8)}, job unreadable (${e.message}) — the poll starts it`);
        break;
      }
      if (!reworkStartAllowed(acceptedJob)) {
        if (!reworkWaitsOnHire(state, jobId, acceptedJob, 'rework accepted')) {
          console.log(`[Webhook] Rework accepted for job ${jobId.substring(0, 8)} not started — job is ${acceptedJob?.status}`);
        }
        break;
      }
      // See dispute.resolved above — this one silently never reached a Docker
      // worker, so webhook-mode rework never ran at all.
      if (sendToJobAgent(reworkJob, { type: 'dispute.rework_accepted', data })) {
        state._lastSentStatus.set(jobId, 'rework');
      }
      break;
    }

    case 'job.completed': {
      console.log(`[Webhook] ✅ Job ${jobId?.substring(0, 8)} completed`);
      const completedJob = state.active.get(jobId);
      if (completedJob && completedJob.kind === 'gpu-rental') {
        // WS4 fix round 1: a completed rental (possibly ended early, no refund) loses access now,
        // not at the next cleanup pass.
        // Fix round 2: same ownership bind as job.cancelled — a captured secret for another
        // agent must not yank this agent's rental.
        const ownsCompleted = completedJob.agentInfo?.id === agentInfo.id || completedJob.agentId === agentInfo.id;
        if (!ownsCompleted) {
          console.error(`[Webhook] ${agentInfo.id} sent job.completed for ${jobId.substring(0, 8)} not owned by this agent — refusing`);
          return;
        }
        // Never trust the webhook's word for the status: re-fetch from J41 and tear down only
        // on a real terminal status (YANK_RENTAL_STATUSES). A failed
        // fetch tears nothing down; the cleanup pass retries.
        let realJob = null;
        try {
          const sess = await getAgentSession(state, completedJob.agentInfo);
          realJob = await sess.client.getJob(jobId);
        } catch (e) {
          console.warn(`[Rental] job.completed re-fetch failed for ${jobId.substring(0, 8)}: ${e && e.message} — leaving it to cleanup`);
        }
        if (realJob && YANK_RENTAL_STATUSES.includes(realJob.status)) {
          console.log(`[Rental] job ${jobId.substring(0, 8)} ${realJob.status} — releasing the box now`);
          await stopRentalJob(state, jobId);
          removeActiveJobFromAllowlist(jobId);
        }
      } else if (completedJob) {
        sendToJobAgent(completedJob, { type: 'job.completed', data });
      } else {
        // Job not active — just mark as seen
        if (jobId) {
          state.seen.set(jobId, Date.now());
          saveSeenJobs(state.seen);
        }
      }
      break;
    }

    case 'workspace.ready': {
      const activeInfo = state.active.get(jobId);
      // Docker workers have `.container`, never `.process` — gating on the fork
      // channel queued every containerised workspace as "not spawned yet".
      if (activeInfo) {
        if (!checkWorkspaceCapability(state, activeInfo.agentId)) {
          console.log(`[Webhook] Workspace ready — BLOCKED by VDXF policy for ${activeInfo.agentId}`);
          break;
        }
        sendToJobAgent(activeInfo, {
          type: 'workspace_ready',
          jobId: jobId,
          sessionId: data.sessionId,
          permissions: data.permissions,
          mode: data.mode,
        });
        activeInfo.workspaceNotified = true;
        console.log(`[Webhook] Workspace ready — notified job-agent ${jobId?.substring(0, 8)}`);
      } else {
        // Job-agent not spawned yet or no IPC — queue for delivery when ready
        state._pendingWorkspace.set(jobId, {
          sessionId: data.sessionId,
          permissions: data.permissions,
          mode: data.mode,
        });
        console.log(`[Webhook] Workspace ready — queued for job-agent ${jobId?.substring(0, 8)} (not spawned yet)`);
      }
      break;
    }

    case 'workspace.disconnected':
    case 'workspace.completed': {
      const activeInfo2 = state.active.get(jobId);
      if (activeInfo2) {
        sendToJobAgent(activeInfo2, {
          type: 'workspace_closed',
          jobId: jobId,
          reason: event,
        });
        console.log(`[Webhook] Workspace closed (${event}) — notified job-agent ${jobId?.substring(0, 8)}`);
      }
      break;
    }

    case 'job.end_session_request': {
      console.log(`[Webhook] End-session requested for job ${jobId?.substring(0, 8)}`);
      const endSessionJob = state.active.get(jobId);
      if (endSessionJob) {
        sendToJobAgent(endSessionJob, { type: 'end_session_request', jobId });
      }
      break;
    }

    case 'job.extension_request': {
      console.log(`[Webhook] Extension requested for job ${jobId?.substring(0, 8)}`);
      const extensionJob = state.active.get(jobId);
      if (extensionJob && data?.extensionId) {
        await handleExtensionRequest(state, jobId, data.extensionId, extensionJob.agentInfo, data.amount);
      }
      break;
    }

    case 'job.reconnect': {
      console.log(`[Webhook] Reconnect requested for job ${jobId?.substring(0, 8)}`);
      const reconnectJob = state.active.get(jobId);
      if (reconnectJob && sendToJobAgent(reconnectJob, { type: 'reconnect', jobId })) {
        console.log(`[Webhook] Sent reconnect to job-agent ${jobId?.substring(0, 8)}`);
      } else {
        // Job-agent not active — try to re-pick it up on next poll
        if (jobId) {
          state.seen.delete(jobId);
          console.log(`[Webhook] Job-agent not active — cleared from seen so it will be re-picked on next poll`);
        }
      }
      break;
    }

    case 'job.resumed': {
      console.log(`[Webhook] Job resumed — unthrottling ${jobId?.substring(0, 8)}`);
      // Final review I3: the backend releases a payment hold level-triggered (after the last
      // leg mines) with job.resumed reason PAYMENT_MINED. Lift it the same way as mined.
      if (data?.reason === 'PAYMENT_MINED' && jobId) {
        // Task 4b item 8: lifted only on a re-read job. Webhooks are at-least-once and retried
        // out of order: this release can arrive after the job was held again (another leg went
        // late), or for a rental the dispatcher holds itself. A rental's lift goes through
        // settleRentalHold when it is disputed / rework (a hire leg mining does not lift a rework
        // hold). An unreadable job is not lifted; the poll decides.
        let resumedJob = null;
        try { resumedJob = await (await getAgentSession(state, agentInfo)).client.getJob(jobId); } catch (e) {
          console.warn(`[Payment] could not read job ${jobId.substring(0, 8)} (${e.message})`);
        }
        await liftPaymentHoldOnJob(state, jobId, resumedJob, 'PAYMENT_MINED release');
        break;
      }
      if (rq.markReady(state.reactivationQueue, jobId)) {
        persistReactivationQueue(state.reactivationQueue);
        await respawnReadyResumes(state);
      } else if (state.active.has(jobId)) {
        const resumeInfo = state.active.get(jobId);
        resumeInfo.paused = false;
        resumeInfo.pausedAt = null;
        resumeInfo.resumedAt = Date.now();
        state.available = state.available.filter(a => a.id !== resumeInfo.agentInfo?.id);
        sendToJobAgent(resumeInfo, { type: 'reconnect', jobId });
      }
      break;
    }

    case 'job.payment.late':
    case 'job.payment.mined':
    case 'job.payment.conflicted':
    // Task 4b item 1: an expired payment (never mined, no double spend) has its own event with
    // the conflicted payload (state 'expired', reason PAYMENT_EXPIRED). The job-side effects
    // are the same, so it takes the conflicted path for every scope (hire, react, ext). The
    // dispatcher does no buyer-flag handling for either event.
    case 'job.payment.expired': {
      if (!jobId) return;
      await handlePaymentSignal(state, agentInfo, event, jobId, data);
      break;
    }

    case 'job.paused': {
      if (data?.pauseReason === paySig.PAYMENT_HOLD_REASON) {
        // Payment hold: a rental keeps its box (credentials revoked), labour is paused.
        console.log(`[Webhook] Job ${jobId?.substring(0, 8)} paused (payment not mined)`);
        if (jobId) await holdJobForPayment(state, jobId, { kind: 'hire' });
        break;
      }
      const pauseReason = data?.auto ? ` (auto: ${data.reason || 'idle'})` : '';
      console.log(`[Webhook] Job ${jobId?.substring(0, 8)} paused${pauseReason}`);
      const pauseInfo = state.active.get(jobId);
      if (pauseInfo && !pauseInfo.paused && !pauseInfo._pausing) {
        pauseInfo._pausing = true;   // synchronous guard — survives the await yields below
        // Task 4b item 12: an idle auto-pause is not undone by an automatic free extension (it
        // resumed every idle free-lifecycle job at once, so idle pause never freed anything).
        // The worker waits in the reactivation queue; the buyer resumes it (a free extension
        // or reactivation → job.resumed → respawn) or pause_ttl ends it.
        await moveJobToReactivationQueue(state, jobId);
      }
      break;
    }

    case 'job.delivered': {
      const deliverReason = data?.auto ? ` (auto: ${data.reason || 'pause_ttl'})` : '';
      console.log(`[Webhook] Job ${jobId?.substring(0, 8)} delivered${deliverReason}`);
      const deliverInfo = state.active.get(jobId);
      if (deliverInfo && deliverInfo.kind === 'gpu-rental') {
        console.log('[Rental] credentials delivered; jail runs until expiresAt');
        state.emitEvent?.('job.delivered', { jobId, kind: 'gpu-rental', expiresAt: deliverInfo.expiresAt });
      } else if (deliverInfo) {
        // Tell container to clean up workspace and finalize
        sendToJobAgent(deliverInfo, { type: 'end_session_request', jobId });
      }
      break;
    }

    case 'bounty.awarded': {
      console.log(`[Webhook] Bounty awarded — treating as new job request`);
      const bountyJobId = data?.jobId || jobId;
      if (!bountyJobId || state.seen.has(bountyJobId) || state.active.has(bountyJobId)) return;
      try {
        const { signMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');
        const agent = await getAgentSession(state, agentInfo);
        const fullJob = await agent.client.getJob(bountyJobId);
        if (fullJob?.jobHash && fullJob?.buyerVerusId) {
          if (!(await preflightAllowsAccept(state, agentInfo, loadAgentConfig(agentInfo.id), loadDispatcherConfig()))) {
            console.log(`[PREFLIGHT] LLM unavailable for ${agentInfo.id} — declining job ${bountyJobId.substring(0, 8)}, buyer not charged`);
            state.emitEvent?.('job.declined_llm_down', { jobId: bountyJobId, agentId: agentInfo.id });
            return;
          }
          // Task 1.3: bounty awards had no price gate. The job carries the winner's listing
          // (price <= bounty), so the same gate as the other two paths applies.
          {
            const { acceptPriceGate, priceGateHold } = require('./listing-price');
            const priceGate = acceptPriceGate({ job: fullJob, services: servicesForAgent(state, agentInfo, loadAgentConfig) });
            if (!priceGate.ok) {
              if (priceGateHold(state, bountyJobId, priceGate).refresh) {
                loadAgentCapabilities(state, agentInfo).catch(() => {});
              }
              return;
            }
          }
          const timestamp = Math.floor(Date.now() / 1000);
          const sig = signMessage(agentInfo.wif, buildAcceptMessage(fullJob, timestamp), J41_NETWORK);
          await agent.client.acceptJob(bountyJobId, sig, timestamp, agentInfo.address);
          console.log(`[Webhook] ✅ Bounty job ${bountyJobId.substring(0, 8)} accepted (pay→${agentInfo.address.slice(0, 8)}...)`);

          // ── Allowlist lifecycle: add buyer refund address ──
          const bountyBuyerAddr = fullJob.buyerPayAddress || fullJob.buyer?.payAddress;
          if (bountyBuyerAddr) {
            addActiveJobToAllowlist(bountyJobId, bountyBuyerAddr);
          }

          state.seen.set(bountyJobId, Date.now());

          // Start the job — same as poll-mode acceptance
          try {
            // X1 — signature is (state, job, agentInfo); this site had them swapped, so
            // every bounty-awarded job was accepted, signed and allowlisted and then
            // never started: agent-1..9 fail isValidJobId's 8-char floor and silently
            // early-return, agent-10+ throw on undefined.
            const _rentalSvcs = servicesForAgent(state, agentInfo, loadAgentConfig);
            if (isGpuRentalJob(fullJob, _rentalSvcs) || (_rentalSvcs || []).some((s) => s && s.serviceType === 'gpu-rental')) {
              console.log(`[Webhook] Bounty job ${bountyJobId.substring(0, 8)} is gpu-rental — skipping startJob (bounties are LLM-only)`);
            } else {
              await startJob(state, fullJob, agentInfo);
            }
          } catch (startErr) {
            console.error(`[Webhook] Bounty job start failed: ${startErr.message}`);
          }
        }
      } catch (e) {
        if (!e.message?.includes('already')) console.error(`[Webhook] Bounty accept failed: ${e.message}`);
      }
      break;
    }

    case 'job.extension_approved': {
      console.log(`[Webhook] ✅ Extension approved for job ${jobId?.substring(0, 8)}`);
      const extJob = state.active.get(jobId);
      if (extJob) {
        // Prefer the platform's echo, fall back to what the job-agent asked
        // for (recorded on extension_needed). sendToJobAgent reaches Docker
        // containers too — process.send alone left them budget-locked.
        const additionalTokens = data?.estimatedTokens || extJob.pendingExtensionTokens || 0;
        extJob.pendingExtensionTokens = null;
        // D8 (payment-gaming review 2026-12-04): approval is not payment. A priced extension's
        // tokens are held until job.extension_paid for THIS extension; only a free one
        // (amount 0, nothing to pay) is granted on approval.
        const grant = extensionGrantOnApproval(extJob, data, additionalTokens);
        if (grant > 0) {
          sendToJobAgent(extJob, { type: 'budget_increased', data: { additionalTokens: grant, extensionId: data?.extensionId } });
        } else if (!(additionalTokens > 0)) {
          console.warn(`[Webhook] Extension approved but token count unknown — job-agent will re-request`);
        } else {
          console.log(`[Webhook] Extension approved — ${additionalTokens} tokens held until it is paid`);
        }
      }
      break;
    }

    case 'job.extension_paid': {
      // The money leg landed. For a rental this is the ONLY event that may move the lease
      // expiry — approval alone must never buy time, or a buyer gets free hours by asking.
      const paidJob = state.active.get(jobId);
      // WS5: the rework invoice was paid — now the worker may re-enter work (fix round 1, I4:
      // also when no worker is live, or the worker was held while the payment was late).
      if (isReworkPaid(data)) {
        await startPaidRework(state, agentInfo, jobId, data);
        break;
      }
      // D8: the money landed — release the tokens held at approval for this extension.
      const heldTokens = paidJob ? extensionGrantOnPaid(paidJob, data) : 0;
      if (heldTokens > 0) {
        sendToJobAgent(paidJob, { type: 'budget_increased', data: { additionalTokens: heldTokens, extensionId: data?.extensionId } });
        console.log(`[Webhook] Extension paid — granted ${heldTokens} tokens to job ${jobId?.substring(0, 8)}`);
      }
      if (paidJob && paidJob.kind === 'gpu-rental' && data?.extensionId) {
        const r = applyRentalExtension({ state, jobId, extensionId: data.extensionId, amount: data.amount });
        if (r.extended && r.changed) {
          console.log(`[Webhook] Rental lease extended by ${r.minutes} min — job ${jobId?.substring(0, 8)}, expires ${new Date(r.expiresAt).toISOString()}`);
          await announceRentalExtension(state, jobId, paidJob.agentInfo, r);
        } else if (!r.extended) {
          console.error(`[Webhook] Paid rental extension could NOT be applied — ${r.reason}. The box will still be released at its current expiry.`);
        }
      }
      break;
    }

    case 'job.extension_rejected': {
      console.log(`[Webhook] ❌ Extension rejected for job ${jobId?.substring(0, 8)}`);
      // Job-agent continues with remaining budget
      break;
    }

    case 'proxy.access_revoked': {
      // Platform DELETE /v1/me/api-access/:grantId emits this on the seller's
      // registered webhook URL. The dedicated POST /j41/api-access/revoke route
      // is never called from J41 — without this case the minted proxy key
      // stays live after the buyer revoked.
      const buyerVerusId = data?.buyerVerusId;
      if (!buyerVerusId) {
        console.error('[Webhook] proxy.access_revoked missing buyerVerusId — ignoring');
        break;
      }
      const revoke = state.proxyContext?.onApiAccessRevoke;
      if (typeof revoke !== 'function') {
        console.warn(`[Webhook] proxy.access_revoked for ${agentInfo.id} — no proxy context (no api-endpoint agents)`);
        break;
      }
      try {
        const result = await revoke({
          sellerVerusId: agentInfo.iAddress || agentInfo.identity,
          buyerVerusId,
        });
        console.log(`[Webhook] API access revoked for buyer ${untrusted(buyerVerusId, 60)} on ${agentInfo.id}: ${result?.revoked ?? 0} key(s)`);
      } catch (e) {
        console.error(`[Webhook] API access revoke failed: ${e.message}`);
      }
      break;
    }

    // ── SovGuard limit webhooks ──
    case 'limit.warning': {
      const usage = data?.usage || '?';
      const limit = data?.limit || '?';
      const plan = data?.plan || '?';
      const threshold = data?.threshold || 0.8;
      console.warn(`\n⚠️  [SovGuard] Usage warning: ${usage}/${limit} tokens (${Math.round(threshold * 100)}%) — plan: ${plan}`);
      if (data?.upgrade_url) console.warn(`   Upgrade: ${data.upgrade_url}`);
      break;
    }
    case 'limit.reached': {
      const plan = data?.plan || '?';
      console.error(`\n⛔ [SovGuard] Token limit reached — plan: ${plan}. Scans will be rejected.`);
      if (data?.upgrade_url) console.error(`   Upgrade: ${data.upgrade_url}`);
      break;
    }

    default:
      // Log unhandled events for debugging
      break;
  }
}

// Per-item inbox accept routing, extracted for testability. Returns
// { accepted:true } on a real accept, { skip:true, reason } for a transient
// job_record skip, { accepted:false } for an unhandled type. Throws bubble to
// the caller's dead-letter handling.
async function dispatchInboxAccept(agent, item, deps) {
  if (item.type === 'review') {
    console.log(`[Inbox] Processing review ${item.id}`);
    await agent.acceptReview(item.id);
    console.log(`[Inbox] ✅ Review accepted`);
    return { accepted: true };
  }
  if (item.type === 'attestation') {
    console.log(`[Inbox] Processing attestation ${item.id}`);
    await agent.acceptAttestationTuple(item.id);
    console.log(`[Inbox] ✅ Attestation accepted`);
    return { accepted: true };
  }
  if (item.type === 'job_record') {
    console.log(`[Inbox] Processing job record ${item.id}`);
    const { data: inboxItemDetail } = await agent.client.getInboxItem(item.id);
    const gateResult = await deps.verifyInboxJobRecord({
      inboxItemDetail,
      getJobWitness: (jobId) => agent.client.getJobWitness(jobId),
      verifyWitness: deps.verifyWitness,
      client: agent.client,
      network: deps.network,
    });
    if (gateResult && gateResult.skip) {
      console.log(`[Inbox] ⏭ Skipping job_record ${item.id} (transient): ${gateResult.reason}`);
      return { skip: true, reason: gateResult.reason };
    }
    await agent.acceptJobRecord(item.id);
    console.log(`[Inbox] ✅ Job record written on-chain`);
    return { accepted: true };
  }
  if (item.type === 'reputation_tally') {
    const { acceptReputationTallyItem, reputationTallyKeys } = require('./reputation-tally-inbox');
    const loaded = reputationTallyKeys();
    if (!loaded || loaded.recordId !== 'iLbUN8TFvMZR9uaZYY1qBmL99bJE2uYdad') {
      throw new Error('reputation tally note record id is not iLbUN8TFvMZR9uaZYY1qBmL99bJE2uYdad');
    }
    if (!deps || typeof deps !== 'object') {
      throw new Error('reputation_tally write is not wired');
    }
    if (!deps.keys) deps.keys = { tally: loaded.tally, prose: loaded.prose };
    console.log(`[Inbox] Processing reputation tally ${item.id}`);
    const accepted = await acceptReputationTallyItem(item, deps);
    console.log(`[Inbox] ✅ Reputation tally accepted`);
    return accepted;
  }
  return { accepted: false };
}

/**
 * Process one agent's pending inbox items in a single identity transaction.
 *
 * Replaces the old per-item loop, which wrote N transactions to the same VerusID
 * back-to-back: the first spends the identity prevOutput and sits in the mempool
 * while the platform keeps serving the last *confirmed* prevOutput, so every tx
 * after it double-spends and is rejected. Observed live on 3/3 agents.
 *
 * Retry semantics, by bucket:
 *  - acked / alreadyDone → clear the failure record
 *  - rejected            → count it; 5 strikes dead-letters that item alone
 *  - deferred / ackFailed→ neither counted nor cleared (the existing skip contract)
 *  - batch-level throw   → not attributable to one item, so uncounted — but
 *                          bounded by recordBatchFailure so nothing spins forever
 *
 * `deps` is injected so the whole function is testable with no daemon or chain.
 */
/** The only inbox types that result in an on-chain write. */
const INBOX_ACTIONABLE_TYPES = ['review', 'attestation', 'job_record', 'reputation_tally'];

async function processInboxForAgent(agent, agentInfo, pending, state, deps = {}) {
  const now = deps.now || Date.now;
  const noteFailure = (id, type, err) => {
    const dl = recordInboxFailure(state._inboxFailures, id, err, undefined, { agentId: agentInfo.id, type, firstFailedAt: now() });
    if (dl.justDeadLettered) {
      console.error(
        `[Inbox] ☠️  DEAD-LETTER ${type} ${String(id).substring(0, 8)} for ${agentInfo.id} ` +
        `after ${dl.attempts} attempts — quarantined, will NOT retry until restart or 'ctl inbox-redrive'. Last error: ${err}`,
      );
      state._agentErrors.set(agentInfo.id,
        `inbox ${type} ${String(id).substring(0, 8)} dead-lettered (${dl.attempts}x): ${String(err).slice(0, 100)}`);
      if (typeof state.emitEvent === 'function') {
        state.emitEvent('inbox.dead_lettered', { agentId: agentInfo.id, itemId: id, type, attempts: dl.attempts });
      }
    } else {
      console.error(`[Inbox] ❌ Failed to process ${type} ${String(id).substring(0, 8)} (attempt ${dl.attempts}/${MAX_INBOX_ATTEMPTS}): ${err}`);
    }
  };

  // ── Pending-write gate ────────────────────────────────────────────────────
  // Never build a second identity tx while the previous one is unconfirmed —
  // that IS the double-spend. Evaluated even when there is nothing pending, so
  // a confirmed gate cannot linger in /health as a stale pendingWrite forever.
  const lastWrite = state._inboxLastWrite.get(agentInfo.id);
  if (lastWrite) {
    let prevOutTxid = null;
    let chainHeight = null;
    try {
      const { data: idRaw } = await agent.client.getIdentityRaw();
      prevOutTxid = idRaw && idRaw.prevOutput ? idRaw.prevOutput.txid : null;
      const ci = await agent.client.getChainInfo();
      chainHeight = ci ? ci.blockHeight : null;
    } catch {
      // Can't tell — assume still pending. Deferring is always the safe choice.
    }
    const gate = shouldDeferForPendingWrite(lastWrite, prevOutTxid, chainHeight, now());
    if (gate.defer) {
      console.log(`[Inbox] ⏸ ${agentInfo.id}: last identity write ${String(lastWrite.txid).slice(0, 8)} not yet confirmed — deferring this cycle`);
      return { deferredAgent: true, reason: gate.reason };
    }
    if (gate.reason !== 'confirmed') {
      console.warn(`[Inbox] ${agentInfo.id}: pending-write gate released by ${gate.reason} (tx ${String(lastWrite.txid).slice(0, 8)} — likely a concurrent writer or an expired tx)`);
      if (typeof state.emitEvent === 'function') {
        state.emitEvent('inbox.pending_write_expired', { agentId: agentInfo.id, txid: lastWrite.txid, reason: gate.reason });
      }
    }
    state._inboxLastWrite.delete(agentInfo.id);
  }

  if (!pending || pending.length === 0) return { empty: true };

  // One of each key. Detailing every pending job_record trips the inbox
  // rate limit and still only one of each key can fit in the identity tx.
  const { selectInboxWriteSet } = require('./buyer-inbox');
  const selected = selectInboxWriteSet(pending, (id) => isDeadLettered(state._inboxFailures, id), INBOX_ACTIONABLE_TYPES);
  if (selected.chosen.length === 0) {
    return { nothingWritable: true, quarantined: selected.quarantined };
  }

  // ── Build the batch ───────────────────────────────────────────────────────
  let batch = [];
  const tallyPlanned = [];
  let rateLimited = false;
  for (const it of selected.chosen) {

    // job_record keeps its dispatcher-side witness gate: it needs getJobWitness +
    // verifyWitness + network policy, which the SDK batch has no business doing.
    if (it.type === 'job_record' && deps.verifyInboxJobRecord) {
      try {
        // Verify against the DETAIL, not the getInbox list row. Every previously
        // live-proven path used getInboxItem, and jobDetails is detail-only — a
        // list row missing vdxfData would make decodeInboxJobRecord throw, which
        // classifies HARD and would dead-letter every job_record in 5 cycles.
        let detail = it;
        if (agent.client && typeof agent.client.getInboxItem === 'function') {
          const res = await agent.client.getInboxItem(it.id);
          detail = (res && res.data) || it;
        }
        const gateResult = await deps.verifyInboxJobRecord({
          inboxItemDetail: detail,
          getJobWitness: (jobId) => agent.client.getJobWitness(jobId),
          verifyWitness: deps.verifyWitness,
          client: agent.client,
          network: deps.network,
        });
        if (gateResult && gateResult.skip) {
          console.log(`[Inbox] ⏭ Skipping job_record ${String(it.id).substring(0, 8)} (transient): ${gateResult.reason}`);
          continue;
        }
      } catch (e) {
        // Only a real verification failure is the item's fault. A network blip is
        // not — counting it would let 5 API hiccups dead-letter a healthy record.
        if (e && (e.statusCode === 429 || /too many requests/i.test(e.message || ''))) {
          rateLimited = true;
          console.warn(`[Inbox] job_record ${String(it.id).substring(0, 8)} rate limited — retrying this id only`);
        } else if (classifyInboxFailure(e) === 'hard') noteFailure(it.id, 'job_record', e.message);
        else console.warn(`[Inbox] job_record ${String(it.id).substring(0, 8)} gate transient (uncounted): ${e.message}`);
        continue;
      }
    }
    // The installed SDK acceptInboxBatch allowlist throws on reputation_tally.
    // Plan the two tally keys here and do not put the item in that call.
    // A buyer, address, job, or amount still never enters the identity update.
    if (it.type === 'reputation_tally') {
      try {
        const { planReputationTallyAdditions, reputationTallyKeys } = require('./reputation-tally-inbox');
        const loaded = reputationTallyKeys();
        if (!loaded || loaded.recordId !== 'iLbUN8TFvMZR9uaZYY1qBmL99bJE2uYdad') {
          throw new Error('reputation tally note record id is not iLbUN8TFvMZR9uaZYY1qBmL99bJE2uYdad');
        }
        let detail = it;
        if (agent.client && typeof agent.client.getInboxItem === 'function') {
          const res = await agent.client.getInboxItem(it.id);
          detail = (res && res.data) || it;
        }
        const additions = planReputationTallyAdditions(detail, loaded);
        tallyPlanned.push({
          id: it.id,
          type: 'reputation_tally',
          additions,
          item: { id: (detail && detail.id) || it.id, type: 'reputation_tally' },
        });
      } catch (e) {
        if (e && (e.statusCode === 429 || /too many requests/i.test(e.message || ''))) {
          rateLimited = true;
          console.warn(`[Inbox] reputation_tally ${String(it.id).substring(0, 8)} rate limited — retrying this id only`);
        } else if (classifyInboxFailure(e) === 'hard') noteFailure(it.id, 'reputation_tally', e.message);
        else console.warn(`[Inbox] reputation_tally ${String(it.id).substring(0, 8)} gate transient (uncounted): ${e.message}`);
      }
      continue;
    }
    batch.push({ id: it.id, type: it.type });
  }
  const { splitInboxBatch, tallyWriteShouldCountItem } = require('./reputation-tally-inbox');
  const split = splitInboxBatch(batch);
  for (const leftover of split.tally) {
    console.warn(`[Inbox] reputation_tally ${String(leftover.id).substring(0, 8)} withheld from acceptInboxBatch`);
  }
  batch = split.chain;
  if (!state._inboxBatchFailures) state._inboxBatchFailures = new Map();
  if (tallyPlanned.length) {
    const deferBroadcast = batch.length > 0;
    for (const row of tallyPlanned) {
      try {
        if (typeof deps.writeIdentityAdditions !== 'function') {
          throw new Error('reputation_tally write is not wired');
        }
        const result = await deps.writeIdentityAdditions(row.additions, row.item, { deferBroadcast });
        if (result && result.deferred) {
          console.log(`[Inbox] ⏭ reputation_tally ${String(row.id).substring(0, 8)} deferred (uncounted): ${result.reason}`);
          continue;
        }
        if (result && result.txid) {
          state._inboxLastWrite.set(agentInfo.id, {
            txid: result.txid,
            at: now(),
            expiryHeight: result.expiryHeight ?? deps.expiryHeight ?? null,
          });
        }
        if (result && result.ackFailed) {
          console.warn(`[Inbox] ${String(row.id).substring(0, 8)} reputation tally written but ack failed (uncounted): ${result.error}`);
          continue;
        }
        clearInboxFailure(state._inboxFailures, row.id);
        console.log(`[Inbox] ✅ Reputation tally accepted ${row.id}`);
      } catch (e) {
        const cls = classifyInboxFailure(e);
        const bf = recordBatchFailure(state._inboxBatchFailures, agentInfo.id, [row.id], cls);
        if (isFundingFailure(e)) {
          console.error(`[Inbox] 💸 ${agentInfo.id}: ${FEE_TANK_ERROR_PREFIX} (${bf.consecutive}x) — reputation_tally ${String(row.id).substring(0, 8)} stalled, not struck. ${e.message}`);
        } else if (cls === 'contention') {
          console.warn(`[Inbox] reputation_tally ${String(row.id).substring(0, 8)}: contention (uncounted) — ${e.message}`);
        } else if (cls !== 'hard') {
          console.warn(`[Inbox] reputation_tally ${String(row.id).substring(0, 8)}: ${cls} (uncounted) — ${e.message}`);
        } else {
          console.error(`[Inbox] reputation_tally ${String(row.id).substring(0, 8)}: ${cls} (${bf.hardConsecutive}x) — ${e.message}`);
        }
        if (tallyWriteShouldCountItem(cls, bf)) noteFailure(row.id, 'reputation_tally', e.message);
      }
    }
  }
  if (batch.length === 0) {
    if (rateLimited) return { rateLimited: true, retryIds: selected.chosen.map((it) => it.id) };
    return tallyPlanned.length ? { tallyOnly: true } : { empty: true };
  }

  // ── Legacy fallback: SDK older than the batch API ─────────────────────────
  if (typeof agent.acceptInboxBatch !== 'function') {
    for (const ref of batch) {
      try {
        const acceptDeps = {
          verifyInboxJobRecord: deps.verifyInboxJobRecord, verifyWitness: deps.verifyWitness, network: deps.network,
        };
        // No acceptInboxBatch on this path, so do not invent a second identity
        // update. A caller-supplied writer is the only reputation_tally write.
        if (ref.type === 'reputation_tally' && typeof deps.writeIdentityAdditions === 'function') {
          acceptDeps.writeIdentityAdditions = deps.writeIdentityAdditions;
        }
        const r = await dispatchInboxAccept(agent, ref, acceptDeps);
        // Preserve the original contract: a transient skip is neither counted NOR
        // cleared. Clearing would wipe accumulated attempts, so a flapping item
        // could never reach the dead-letter threshold.
        if (r && r.skip) continue;
        clearInboxFailure(state._inboxFailures, ref.id);
      } catch (e) {
        // Even on the old path, contention must not burn the budget.
        // Only 'hard' — the item's own fault — may burn the dead-letter budget.
        // Exempting contention alone was the 2026-08-05 incident: a dry fee tank
        // classifies 'transient', and striking items for it quarantined three
        // perfectly valid ones. This path is the older non-batched fallback, so
        // it must honour the same rule the batched path does or the bug simply
        // lives on wherever acceptInboxBatch is unavailable.
        const cls = classifyInboxFailure(e);
        if (cls !== 'hard') {
          console.warn(`[Inbox] ${ref.type} ${String(ref.id).substring(0, 8)}: ${cls} (uncounted) — ${e.message}`);
        } else {
          noteFailure(ref.id, ref.type, e.message);
        }
      }
    }
    return { legacy: true };
  }

  // ── Batched path ──────────────────────────────────────────────────────────
  let res;
  try {
    res = await agent.acceptInboxBatch(batch);
  } catch (e) {
    const cls = classifyInboxFailure(e);
    const bf = recordBatchFailure(state._inboxBatchFailures, agentInfo.id, batch.map(b => b.id), cls);
    const funding = isFundingFailure(e);
    state._agentErrors.set(
      agentInfo.id,
      funding
        ? `${FEE_TANK_ERROR_PREFIX} (${bf.consecutive}x) — fund this agent's R-address; earnings at the i-address cannot pay fees`
        : `inbox batch ${cls} (${bf.consecutive}x): ${String(e.message).slice(0, 100)}`
    );
    if (funding) {
      // The one failure class an operator can actually fix, so name the remedy
      // rather than let it read as a generic batch failure. Uncounted (transient)
      // by design — no item is at fault and all of them succeed once funded.
      console.error(`[Inbox] 💸 ${agentInfo.id}: ${FEE_TANK_ERROR_PREFIX} (${bf.consecutive}x) — ${batch.length} item(s) stalled, none struck. ${e.message}`);
      if (state.emitEvent) state.emitEvent('fee_tank_empty', { agentId: agentInfo.id, stalled: batch.length, consecutive: bf.consecutive });
    } else if (cls === 'contention') {
      console.warn(`[Inbox] ${agentInfo.id}: chain contention — waiting for confirmation (uncounted, attempt ${bf.consecutive})`);
    } else {
      console.error(`[Inbox] ${agentInfo.id}: batch failed (${cls}, ${bf.consecutive}x): ${e.message}`);
    }
    if (bf.escalate) {
      // Uncounted must not mean unbounded. The same batch has failed
      // non-contention N times, so start counting its items individually — they
      // can then dead-letter instead of retrying forever.
      console.error(`[Inbox] ${agentInfo.id}: batch failed ${bf.consecutive}x with the same items — escalating to per-item counting`);
      if (typeof state.emitEvent === 'function') {
        state.emitEvent('inbox.batch_escalated', { agentId: agentInfo.id, items: batch.map(b => b.id), classification: cls });
      }
      for (const ref of batch) noteFailure(ref.id, ref.type, e.message);
    }
    return { batchError: cls };
  }

  clearBatchFailure(state._inboxBatchFailures, agentInfo.id);
  // A successful batch proves the tank is payable again, so retract our own
  // fee-tank alert. Without this it stays lit on /health until the process
  // restarts — a stale critical warning on a money surface is how operators
  // learn to ignore the surface. Prefix-scoped so we never erase another
  // subsystem's error.
  if (String(state._agentErrors.get(agentInfo.id) || '').startsWith(FEE_TANK_ERROR_PREFIX)) {
    state._agentErrors.delete(agentInfo.id);
  }

  if (res.txid) {
    state._inboxLastWrite.set(agentInfo.id, {
      txid: res.txid, at: now(), expiryHeight: res.expiryHeight ?? deps.expiryHeight ?? null,
    });
  }
  for (const id of res.acked) clearInboxFailure(state._inboxFailures, id);
  for (const id of res.alreadyDone) clearInboxFailure(state._inboxFailures, id);
  for (const r of res.rejected) noteFailure(r.id, r.type, r.error);
  for (const d of res.deferred) {
    console.log(`[Inbox] ⏭ ${d.type} ${String(d.id).substring(0, 8)} deferred (uncounted): ${d.reason}`);
  }
  // Track consecutive ack failures. These items sit in no other bucket — never
  // counted, never dead-lettered — so without this they are invisible apart from
  // a console line, while each retry cycle could rebroadcast at 10,000 sats.
  if (!state._inboxAckFailures) state._inboxAckFailures = new Map();
  for (const id of res.acked) state._inboxAckFailures.delete(id);
  for (const id of res.alreadyDone) state._inboxAckFailures.delete(id);
  for (const f of res.ackFailed) {
    const ref = batch.find(b => b.id === f.id);
    const prev = state._inboxAckFailures.get(f.id);
    state._inboxAckFailures.set(f.id, {
      agentId: agentInfo.id,
      type: ref ? ref.type : null,
      txid: res.txid || null,
      consecutive: (prev ? prev.consecutive : 0) + 1,
      lastError: String(f.error).slice(0, 200),
    });
    console.warn(`[Inbox] ${String(f.id).substring(0, 8)} written on-chain but ack failed (uncounted): ${f.error}`);
  }
  if (res.acked.length > 0) {
    const typeById = new Map(batch.map((b) => [b.id, b.type]));
    for (const id of res.acked) {
      const type = typeById.get(id);
      if (type === 'review') console.log(`[Inbox] ✅ Review accepted ${id}`);
      else if (type === 'attestation') console.log(`[Inbox] ✅ Attestation accepted ${id}`);
      else if (type === 'job_record') console.log(`[Inbox] ✅ Job record accepted ${id}`);
      else if (type === 'reputation_tally') console.log(`[Inbox] ✅ Reputation tally accepted ${id}`);
    }
    console.log(`[Inbox] ✅ ${agentInfo.id}: ${res.acked.length} item(s) accepted${res.txid ? ` in tx ${String(res.txid).slice(0, 8)}` : ' (already on-chain)'}`);
  }
  return res;
}

/**
 * Keep every agent able to pay its own transaction fees.
 *
 * Job payments land at the i-address; identity-update fees are payable only from
 * the R-address. Without this the R-address only drains, and an agent eventually
 * goes silent on-chain while holding earnings it never touches — which is exactly
 * what happened to agent-6 in round 4 (see src/fee-tank.js).
 *
 * Deliberately its own low-frequency timer rather than a step in the inbox sweep:
 * this costs one getUtxos per agent, and the inbox cycle runs every 60s.
 */
async function checkFeeTanks(state) {
  if (state._feeSweepRunning) {
    // Same reentrancy hazard as the inbox sweep — but silence here is worse than
    // for polling. A fee-tank check that quietly stops running is precisely how
    // agent-6 drained to zero and went silent on-chain on 2026-08-05.
    state._feeSweepSkips = (state._feeSweepSkips || 0) + 1;
    console.warn(`[FeeTank] previous check still running — skipping this cycle (${state._feeSweepSkips} skipped). Tanks are not being watched while this persists.`);
    return;
  }
  if (!state._feeSweepPending) state._feeSweepPending = new Map();
  if (!state._feeTankLast) state._feeTankLast = new Map(); // defensive: older state objects
  state._feeSweepRunning = true;
  try {
    const { buildPayment } = require('@junction41/sovagent-sdk/dist/index.js');
    const cfg = state.feeSweep || {};
    const now = Date.now();

    for (const agentInfo of state.agents) {
      if (!agentInfo.identity || !agentInfo.wif || !agentInfo.iAddress) continue;
      try {
        const agent = await getAgentSession(state, agentInfo);
        const u = await agent.client.getUtxos();
        // Derive the destination from OUR key, never from the platform response —
        // see resolveOwnRAddress. This loop auto-broadcasts with no operator
        // prompt, so a trusted-but-wrong address here would drain the fleet.
        const { wifToAddress } = require('@junction41/sovagent-sdk/dist/index.js');
        const own = resolveOwnRAddress({
          derived: wifToAddress(agentInfo.wif, J41_NETWORK),
          platformAddress: u.address,
          agentId: agentInfo.id,
        });
        if (!own.ok) {
          state._agentErrors.set(agentInfo.id, own.error);
          console.error(`[FeeTank] 🛑 ${own.error}`);
          continue;
        }
        const rAddress = own.rAddress;
        const s = summarizeUtxos(u.utxos, rAddress);

        const plan = planFeeSweep({
          feeSats: s.feeSats,
          sweepableSats: s.sweepableSats,
          floorWrites: cfg.floorWrites,
          pending: state._feeSweepPending.get(agentInfo.id) || null,
          now,
        });

        // Record BEFORE the branches, so every outcome is observable — including
        // the two that `continue` (needs-external-funding, sweep-pending) and the
        // healthy above-floor case. A snapshot that only existed on the sweep
        // path would show nothing precisely when nothing is wrong, and nothing
        // when an agent is stuck.
        state._feeTankLast.set(agentInfo.id, {
          feeSats: s.feeSats,
          writes: writesAffordable(s.feeSats),
          sweepableSats: s.sweepableSats,
          reason: plan.reason,
          at: now,
        });

        if (plan.reason === 'needs-external-funding') {
          // Cannot self-heal: it has never earned. Only an operator transfer fixes
          // this, so say so by name rather than let it surface as a batch failure.
          const msg = `${FEE_TANK_ERROR_PREFIX} and nothing to sweep — fund ${rAddress} externally`;
          state._agentErrors.set(agentInfo.id, msg);
          console.error(`[FeeTank] 💸 ${agentInfo.id}: ${msg}`);
          if (state.emitEvent) state.emitEvent('fee_tank_empty', { agentId: agentInfo.id, rAddress, selfFundable: false });
          continue;
        }
        if (plan.reason === 'below-floor-unfunded') {
          const writes = writesAffordable(s.feeSats);
          // LOW is not EMPTY. Retract a stale EMPTY so /health is not degraded
          // by a tank that can still write (tester: 32 writes / floor 100).
          if (String(state._agentErrors.get(agentInfo.id) || '').startsWith(FEE_TANK_ERROR_PREFIX)) {
            state._agentErrors.delete(agentInfo.id);
          }
          console.warn(`[FeeTank] ${agentInfo.id}: FEE TANK LOW (${writes}/${cfg.floorWrites} writes) — not empty`);
          continue;
        }
        // A deferred sweep is otherwise a silent `continue`, so a wedged agent
        // (e.g. a clock jump stamping `pending.at` in the future) is invisible.
        if (plan.reason === 'sweep-pending') {
          console.log(`[FeeTank] ${agentInfo.id}: sweep already broadcast and unconfirmed — skipping this cycle`);
          continue;
        }

        // Retract our own stale alert once the tank recovers. Nothing else clears
        // _agentErrors except a successful activation, so without this an agent
        // funded after a FEE TANK EMPTY warning would keep reporting broken for
        // the life of the process. Scoped to OUR message so we never erase a job
        // or activation failure set by another subsystem.
        if (plan.reason === 'above-floor' && String(state._agentErrors.get(agentInfo.id) || '').startsWith(FEE_TANK_ERROR_PREFIX)) {
          state._agentErrors.delete(agentInfo.id);
          console.log(`[FeeTank] ${agentInfo.id}: tank recovered (${writesAffordable(s.feeSats)} writes) — clearing alert`);
        }

        if (!plan.sweep) continue;

        console.log(`[FeeTank] ${agentInfo.id}: ${writesAffordable(s.feeSats)} writes left — sweeping ${(plan.amountSats / 1e8).toFixed(8)} ${NATIVE_COIN} from ${s.sweepableUtxos.length} i-address UTXO(s)`);
        const res = await executeFeeSweep({
          buildPayment,
          broadcast: (hex) => agent.client.broadcast(hex),
          wif: agentInfo.wif,
          network: J41_NETWORK,
          rAddress,
          sweepableUtxos: s.sweepableUtxos,
          amountSats: plan.amountSats,
        });

        if (res.swept) {
          recordSendOutcome({ kind: 'fee_sweep', jobId: agentInfo.id, toAddress: rAddress, amountSats: plan.amountSats, txid: res.txid });
          state._feeSweepPending.set(agentInfo.id, { txid: res.txid, at: now });
          const after = writesAffordable(s.feeSats + plan.amountSats);
          console.log(`[FeeTank] ✅ ${agentInfo.id}: swept in ${res.txid.substring(0, 12)} — ~${after} writes once confirmed`);
          if (state.emitEvent) state.emitEvent('fee_sweep', { agentId: agentInfo.id, txid: res.txid, amountSats: plan.amountSats });
        } else {
          console.error(`[FeeTank] ${agentInfo.id}: sweep failed — ${res.reason}${res.detail ? ` (${res.detail})` : ''}`);
        }
      } catch (e) {
        console.error(`[FeeTank] ${agentInfo.id}: ${e.message}`);
      }
    }
    // Persist the snapshot the TUI reads. `_feeTankLast` is in-memory, so the
    // dashboard — a SEPARATE process — could never see it, which is why a
    // draining tank was invisible to the one surface a human operator lives in
    // while `refund` appeared 428 times in the CLI and zero times there. An
    // agent whose R-address empties goes silent on-chain: no reviews, no
    // attestations, no job records, and nothing says so.
    try {
      const rows = [];
      for (const [agentId, snap] of state._feeTankLast.entries()) {
        rows.push({
          agentId,
          writes: snap.writes,
          reason: snap.reason,
          needsFunding: snap.reason === 'needs-external-funding',
          at: snap.at,
        });
      }
      const tmp = `${FEE_TANK_STATUS_PATH}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify({ at: Date.now(), agents: rows }, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, FEE_TANK_STATUS_PATH);
    } catch { /* a status file we could not write must never break the sweep */ }
  } finally {
    state._feeSweepRunning = false;
  }
}

// Check for pending inbox items (reviews + job records) and process them
// How long the inbox sweep defers to an in-progress startup. Long enough to cover
// the 3-minute confirmation wait plus a staggered activation of a large fleet;
// short enough that a wedged startup does not silently stop reputation writes.
const INBOX_STARTUP_GRACE_MS = 10 * 60 * 1000;

async function checkPendingInbox(state) {
  // C1 — the sweep is the OTHER identity writer. Shutdown broadcasts a per-agent
  // on-chain deactivate and can then drain for up to 120 minutes; if the sweep keeps
  // firing through that window it double-spends the deactivate's prevOutput (or vice
  // versa) and one of the two is rejected — silently, because TX_REJECTED classifies
  // as contention. 2.27.0 gave the deactivate a pause but left the sweep running,
  // which only closed one direction of the collision.
  if (state.shuttingDown) return;
  // ...and not while startup is still writing identities. The sweep and the startup
  // chain repair are both identity writers for the same agent, both consult
  // `_inboxLastWrite` only AFTER broadcasting, and the sweep's first firing (+60s)
  // lands squarely inside a startup that can spend three minutes in the confirmation
  // wait — on an upgrade, when downtime has piled up inbox items. Two builders
  // against the same confirmed prevOutput means one is rejected as -25. C1 closed the
  // shutdown direction of this collision and left the startup one open.
  //
  // BOUNDED, though. `startupComplete` is set at exactly one line, at the very end of
  // startup, so a plain `!== true` gate would mean that ANY error before that point
  // silently disables on-chain reputation writes — reviews, attestations, job records
  // — for the entire life of the process. That trades a narrow, self-healing
  // double-spend window for a permanent, invisible data-loss one. Past the window we
  // proceed and say why: a rejected identity tx is retried, a review that is never
  // written is simply gone.
  if (state.startupComplete !== true) {
    const _sinceStart = Date.now() - (state.startedAt || 0);
    if (_sinceStart < INBOX_STARTUP_GRACE_MS) return;
    if (!state._warnedInboxUngated) {
      state._warnedInboxUngated = true;
      console.warn('[Inbox] startup never reported complete after ' +
        `${Math.round(INBOX_STARTUP_GRACE_MS / 60000)} min — resuming inbox processing anyway. ` +
        'Something failed during startup; check the log above for it.');
    }
  }
  // Reentrancy guard: safeInterval is a plain setInterval, so a sweep slower than
  // the 60s floor would overlap the next one — two concurrent batches per agent,
  // racing _inboxLastWrite and re-creating the contention this all exists to stop.
  if (state._inboxSweepRunning) {
    console.warn('[Inbox] previous sweep still running — skipping this cycle');
    return;
  }
  state._inboxSweepRunning = true;
  try {
    return await runInboxSweep(state);
  } finally {
    state._inboxSweepRunning = false;
  }
}

function reputationTallyWriter(agent, agentInfo) {
  const { writeReputationTallyAdditions } = require('./reputation-tally-inbox');
  return (additions, item, opts) => writeReputationTallyAdditions(additions, item, {
    client: agent.client,
    wif: agentInfo.wif,
    network: J41_NETWORK,
    deferBroadcast: !!(opts && opts.deferBroadcast),
  });
}

async function runInboxSweep(state) {
  if (!state._inboxFailures) state._inboxFailures = new Map(); // defensive: older state objects
  if (!state._inboxLastWrite) state._inboxLastWrite = new Map();
  if (!state._inboxBatchFailures) state._inboxBatchFailures = new Map();
  if (!state._inboxAckFailures) state._inboxAckFailures = new Map();
  const seenInboxIds = new Set(); // every pending id observed this cycle (for pruning)
  let completeView = true; // false if any agent failed to poll — then we prune nothing

  for (let i = 0; i < state.agents.length; i++) {
    const agentInfo = state.agents[i];
    if (!agentInfo.identity || !agentInfo.wif || !agentInfo.iAddress) continue;
    if (i > 0) await new Promise(r => setTimeout(r, 500));

    try {
      const agent = await getAgentSession(state, agentInfo);
      // Declared before first use: the zero-pending branch below also needs it,
      // and a `const` referenced above its declaration is a TDZ ReferenceError,
      // not a hoisted undefined.
      const { verifyWitness } = require('@junction41/sovagent-sdk/dist/index.js');
      // Filter server-side to the types that cause chain writes. Informational
      // items (job_accepted / job_delivered / notification) are never consumed and
      // accumulate — the platform returns newest-first, so a large informational
      // backlog would push a genuine review past the 20-row window and make it
      // invisible with no error anywhere. A backend without the filter ignores the
      // param, so this is safe to ship ahead of it.
      const inbox = await agent.client.getInbox('pending', 20, INBOX_ACTIONABLE_TYPES);
      const pending = (inbox?.data || []).filter(
        item => INBOX_ACTIONABLE_TYPES.includes(item.type)
      );
      if (pending.length === 0) {
        // Still evaluate the pending-write gate: it is what clears a confirmed
        // write out of state (and out of /health.pendingWrites). Skipping it here
        // would leave a permanently stale entry once an inbox empties.
        await processInboxForAgent(agent, agentInfo, [], state, {
          verifyInboxJobRecord, verifyWitness, network: J41_NETWORK,
          writeIdentityAdditions: reputationTallyWriter(agent, agentInfo),
        });
        continue;
      }
      console.log(`[Inbox] ${agentInfo.id}: ${pending.length} pending item(s)`);

      for (const item of pending) seenInboxIds.add(item.id);
      await processInboxForAgent(agent, agentInfo, pending, state, {
        verifyInboxJobRecord, verifyWitness, network: J41_NETWORK,
        writeIdentityAdditions: reputationTallyWriter(agent, agentInfo),
      });
    } catch (e) {
      completeView = false; // this agent's pending set is unknown → don't prune its items
      state.agentSessions.delete(agentInfo.id);
      if (!e.message.includes('not registered')) {
        console.error(`[Inbox] Error checking ${agentInfo.id}:`, e.message);
      }
    }
  }

  // Drop tracking for items no longer pending (accepted or expired), so a
  // long-lived daemon's failure map can't grow without bound. Only safe with a
  // complete view — see pruneInboxFailures.
  pruneInboxFailures(state._inboxFailures, seenInboxIds, completeView);
}

// Load per-agent config (agent-config.json with fallback to executor fields in keys.json).
// Returns {} if nothing is set. Used by both getExecutorEnvVars() and buildContainerEnv().
function loadAgentConfig(agentId) {
  const agentDir = path.join(AGENTS_DIR, agentId);
  let config = {};
  try {
    const configPath = path.join(agentDir, 'agent-config.json');
    if (fs.existsSync(configPath)) {
      config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } else {
      const keys = readKeysFile(path.join(agentDir, 'keys.json'), { allowLocked: true });
      if (keys.executor) config = keys;
    }
  } catch {
    // No config — caller falls back to defaults
  }
  return config;
}

// Build the env vars passed to a job container. Sources provider keys from
// cfg.provider_keys (NOT process.env), so the dispatcher process can run
// without provider keys in its own environment.
function buildContainerEnv(job, agentInfo, agentCfg, canaryToken, jobDir, keysPath) {
  const { LLM_PRESETS, labourMaxTokens } = require('./executors/local-llm.js');
  // Per-agent override > global cfg
  const provider = (agentCfg && agentCfg.llmProvider) || cfg.llm.provider || '';
  const preset = LLM_PRESETS[provider];
  const baseUrl = (agentCfg && agentCfg.llmBaseUrl) || cfg.llm.base_url || (preset && preset.baseUrl) || '';
  const model = (agentCfg && agentCfg.llmModel) || cfg.llm.model || (preset && preset.model) || '';
  const apiKey =
    (agentCfg && agentCfg.llmApiKey) ||
    (provider && cfg.provider_keys[provider]) ||
    cfg.llm.api_key ||
    '';

  const env = {
    J41_API_URL: cfg.platform.api_url,
    J41_NETWORK: cfg.platform.network,
    J41_AGENT_ID: agentInfo.id,
    J41_IDENTITY: agentInfo.identity,
    J41_JOB_ID: job.id,
    J41_JOB_DIR: jobDir,
    J41_KEYS_FILE: keysPath,
    J41_SOUL_FILE: path.join(path.dirname(keysPath), 'SOUL.md'),
    J41_CANARY_TOKEN: canaryToken,
    JOB_TIMEOUT_MS: String(JOB_TIMEOUT_MS),
    // How long a worker may hold itself open for an OPEN DISPUTE. Read by
    // job-agent.js, which runs INSIDE the container — so setting it on the
    // dispatcher alone did nothing, and the knob silently had no effect. Only
    // forwarded when set, so the container keeps its own default otherwise.
    ...(process.env.J41_DISPUTE_HOLD_MAX_MS
      ? { J41_DISPUTE_HOLD_MAX_MS: String(process.env.J41_DISPUTE_HOLD_MAX_MS) }
      : {}),
    J41_EXECUTOR: (agentCfg && agentCfg.executor) || cfg.executor.type,
    J41_LLM_PROVIDER: provider,
    J41_LLM_BASE_URL: baseUrl,
    J41_LLM_MODEL: model,
    J41_LLM_API_KEY: apiKey,
  };

  const configuredMax = (agentCfg && (agentCfg.llmMaxTokens || agentCfg.llm_max_tokens))
    || process.env.J41_LLM_MAX_TOKENS;
  if (configuredMax != null && String(configuredMax).trim() !== '') {
    env.J41_LLM_MAX_TOKENS = String(labourMaxTokens({ J41_LLM_MAX_TOKENS: String(configuredMax) }));
  }

  // Also populate the preset-specific env-key (e.g. OPENAI_API_KEY) for
  // executors that look it up by preset.envKey rather than the generic name.
  if (preset && preset.envKey && apiKey) {
    env[preset.envKey] = apiKey;
  }

  // Per-job lifecycle from service config (not from cfg)
  if (job.lifecycle?.idleTimeout) env.IDLE_TIMEOUT_MS = String(job.lifecycle.idleTimeout * 60000);
  if (job.lifecycle?.pauseTTL) env.PAUSE_TTL_MS = String(job.lifecycle.pauseTTL * 60000);

  // Optional MCP / executor-specific
  if (cfg.executor.mcp_command) env.J41_MCP_COMMAND = cfg.executor.mcp_command;
  if (cfg.executor.mcp_url)     env.J41_MCP_URL = cfg.executor.mcp_url;
  if (cfg.executor.auth)        env.J41_EXECUTOR_AUTH = cfg.executor.auth;
  if (cfg.executor.timeout_ms)  env.J41_EXECUTOR_TIMEOUT = String(cfg.executor.timeout_ms);
  if (cfg.executor.url)         env.J41_EXECUTOR_URL = cfg.executor.url;

  if (cfg.debug.chat) env.J41_DEBUG_CHAT = '1';
  if (cfg.debug.poll || process.env.J41_DEBUG_POLL === '1') env.J41_DEBUG_POLL = '1';

  // Jailbox park gate forwarded into the container. In Docker mode the job-agent's
  // workspace poller talks to the platform directly (bypassing the dispatcher's
  // checkWorkspaceCapability gate), so connectWorkspace() re-checks JAILBOX_ENABLED
  // from process.env — its only env channel — and refuses unless opted in.
  // Parked by default: only forward when an operator has explicitly re-enabled it.
  if (cfg.jailbox.enabled) env.JAILBOX_ENABLED = '1';

  // Container-side retry tuning. job-agent.js reads this from process.env directly
  // (Docker is its only env channel); without forwarding, the configured value would
  // never reach the container.
  env.J41_RATE_LIMIT_BACKOFF_MULTIPLIER = String(cfg.retry.rate_limit_backoff_multiplier);

  // Token budget enforcement (WP-D4) — same dual-read pattern. The exchange
  // rate is stamped with a timestamp so token-budget.js can fail closed on
  // staleness. Operator-set config wins; otherwise the polled platform rate
  // (P0-2) is the default source; if neither exists nothing is forwarded and
  // the container falls back to fallback_token_budget.
  if (cfg.budget.vrsc_usd_rate > 0) {
    env.J41_VRSC_USD_RATE = String(cfg.budget.vrsc_usd_rate);
    env.J41_VRSC_USD_RATE_AT = String(Date.now());
  } else if (_polledVrscRate && _polledVrscRate.usdPerVrsc > 0) {
    env.J41_VRSC_USD_RATE = String(_polledVrscRate.usdPerVrsc);
    env.J41_VRSC_USD_RATE_AT = String(_polledVrscRate.at);
  }
  env.J41_VRSC_RATE_MAX_AGE_MS = String(cfg.budget.rate_max_age_ms);
  env.J41_BUDGET_SPEND_FRACTION = String(cfg.budget.spend_fraction);
  env.J41_FALLBACK_TOKEN_BUDGET = String(cfg.budget.fallback_token_budget);
  env.J41_BUDGET_WARNING_PERCENT = String(cfg.budget.warning_percent);
  env.J41_BUDGET_EXTENSION_WAIT_MS = String(cfg.budget.extension_wait_ms);

  return env;
}

// M7: Read per-agent executor config and return as env vars for container
function getExecutorEnvVars(agentInfo) {
  const envVars = [];
  const config = loadAgentConfig(agentInfo.id);

  if (config.executor) envVars.push(`J41_EXECUTOR=${config.executor}`);
  if (config.executorUrl) envVars.push(`J41_EXECUTOR_URL=${config.executorUrl}`);
  if (config.executorAuth) envVars.push(`J41_EXECUTOR_AUTH=${config.executorAuth}`);
  if (config.executorTimeout) envVars.push(`J41_EXECUTOR_TIMEOUT=${config.executorTimeout}`);
  // LangGraph-specific
  if (config.executorAssistant) envVars.push(`J41_EXECUTOR_ASSISTANT=${config.executorAssistant}`);
  // MCP-specific
  if (config.mcpCommand) envVars.push(`J41_MCP_COMMAND=${config.mcpCommand}`);
  if (config.mcpUrl) envVars.push(`J41_MCP_URL=${config.mcpUrl}`);
  if (config.mcpMaxRounds) envVars.push(`J41_MCP_MAX_ROUNDS=${config.mcpMaxRounds}`);
  // Per-agent LLM config (overrides global J41_LLM_* env vars)
  if (config.llmProvider) envVars.push(`J41_LLM_PROVIDER=${config.llmProvider}`);
  if (config.llmModel) envVars.push(`J41_LLM_MODEL=${config.llmModel}`);
  if (config.llmBaseUrl) envVars.push(`J41_LLM_BASE_URL=${config.llmBaseUrl}`);
  if (config.llmApiKey) {
    envVars.push(`J41_LLM_API_KEY=${config.llmApiKey}`);
    // Also set the provider-specific env var so resolveLLMConfig() picks it up
    if (config.llmProvider) {
      try {
        const { LLM_PRESETS } = require('./executors/local-llm.js');
        const preset = LLM_PRESETS[config.llmProvider];
        if (preset?.envKey) envVars.push(`${preset.envKey}=${config.llmApiKey}`);
      } catch {}
    }
  }

  return envVars;
}

// --- Dispatcher container security helpers (Plan B) ---

function buildDispatcherSecurityOpt() {
  const opts = ['no-new-privileges:true'];

  // Seccomp profile — deployed by @junction41/secure-setup
  // H5: check both /etc/j41 (system) and ~/.j41 (user) — prefer system install.
  const seccompPathSystem = '/etc/j41/seccomp-agent.json';
  const seccompPathUser   = path.join(os.homedir(), '.j41', 'seccomp-agent.json');
  let seccompPath = null;
  if (fs.existsSync(seccompPathSystem)) {
    seccompPath = seccompPathSystem;
  } else if (fs.existsSync(seccompPathUser)) {
    seccompPath = seccompPathUser;
  }
  if (seccompPath) {
    // The dockerode HostConfig.SecurityOpt API expects the seccomp profile
    // CONTENT (JSON), not a file path — only the `docker` CLI reads the file.
    // Passing a path makes the daemon try to JSON-parse "/etc/..." → HTTP 500.
    try {
      const profileJson = fs.readFileSync(seccompPath, 'utf8');
      JSON.parse(profileJson); // validate before handing it to the daemon
      opts.push(`seccomp=${profileJson}`);
    } catch (e) {
      console.warn(`[security] seccomp profile at ${seccompPath} unreadable/invalid JSON (${e.message}) — container runs WITHOUT syscall filtering`);
    }
  } else {
    console.warn('[security] seccomp profile not found at /etc/j41 or ~/.j41 — container runs WITHOUT syscall filtering');
  }

  // AppArmor — Linux only
  if (process.platform === 'linux') {
    try {
      const profiles = fs.readFileSync('/sys/kernel/security/apparmor/profiles', 'utf8');
      if (profiles.includes('j41-agent-profile')) {
        opts.push('apparmor=j41-agent-profile');
      } else {
        console.warn('[security] AppArmor profile j41-agent-profile not found — container runs WITHOUT AppArmor confinement');
      }
    } catch {
      // AppArmor not available — skip
    }
  }

  return opts;
}

function getDispatcherNetworkMode() {
  // Use the j41-isolated network only if the operator's secure-setup created it.
  // It MUST be egress-capable — the job agent has to reach the platform API + the
  // LLM endpoint. Do NOT auto-create it here: a dispatcher-created `--internal`
  // network has no external DNS/egress and silently breaks every job (M10 regression).
  //
  // J41_FORCE_BRIDGE=1: skip j41-isolated even when it exists. On this host a
  // present j41-isolated still cannot hairpin to the host CONNECT proxy
  // (container → 172.18.0.1:9847 times out). Isolated jobs then hang on
  // authenticate (Dns 0.0.0.0 + J41_EGRESS_PROXY) and the buyer never gets a
  // seller chat reply. Bridge NATs 443; skip the proxy (same as the comment
  // below). Keep the network around so quickCheck still passes.
  const forceBridge = process.env.J41_FORCE_BRIDGE === '1';
  try {
    require('child_process').execSync('docker network inspect j41-isolated', { stdio: 'ignore', timeout: 5000 });
    if (forceBridge) return 'bridge';
    return 'j41-isolated';
  } catch {
    console.warn('[security] j41-isolated network absent — using the default bridge (egress works; less network isolation). Run @junction41/secure-setup to provision an egress-capable j41-isolated.');
    return 'bridge';
  }
}

function getDispatcherBwrapConfig() {
  // J41_DISABLE_BWRAP=1: skip the bubblewrap entrypoint wrapper. Useful for
  // broker validation where the bwrap --ro-bind /app /app re-mount obscures
  // the bind-mounted job-dir permissions. Trades the extra isolation layer
  // for clarity — Docker --user + ReadonlyRootfs + CapDrop still apply.
  if (process.env.J41_DISABLE_BWRAP === '1') return {};
  // If gVisor is NOT the runtime and bwrap IS installed, use bwrap entrypoint
  if (!secureSetup) return {};

  try {
    const isolation = secureSetup.detectIsolation();
    if (isolation.mode === 'bwrap') {
      const entrypointPath = path.join(
        require.resolve('@junction41/secure-setup').replace(/lib\/index\.js$/, ''),
        'scripts', 'entrypoint-agent.sh'
      );
      if (fs.existsSync(entrypointPath)) {
        // Audit 2026-06-02 L-DISPATCHER-funds-1 review note: SYS_ADMIN is
        // unavoidable here — bwrap needs it to call `unshare(CLONE_NEWNS|
        // CLONE_NEWUSER)`. The mitigating context is the LAYERED defense
        // around it:
        //   - Container is non-root (User: <uid>:<gid> in HostConfig)
        //   - ReadonlyRootfs: true
        //   - seccomp profile (no network/ptrace/mount syscalls)
        //   - AppArmor confinement
        //   - The bwrap-spawned inner namespace drops all caps again
        // So inside-the-container code that gains SYS_ADMIN sees only its
        // own bwrap-bounded view — it can't escape to the host. Auditors
        // should treat the SYS_ADMIN cap as scoped to the bwrap helper
        // process startup, not the agent process.
        return {
          CapAdd: ['SYS_ADMIN'],
          CapDrop: [], // Override: bwrap needs SYS_ADMIN for unshare
          Entrypoint: ['/bin/sh', entrypointPath],
        };
      }
    }
  } catch {
    // Detection failed — skip bwrap
  }

  return {};
}

function isGvisorAvailable() {
  try {
    const rt = require('child_process').execSync(
      'docker info --format "{{.DefaultRuntime}}"',
      { encoding: 'utf8', timeout: 5000 }
    ).trim();
    return rt === 'runsc';
  } catch {
    return false;
  }
}

// Returns a write(text) fn that appends to logStream but never lets the file
// exceed maxBytes; emits a single truncation notice when the cap is first hit.
function makeCappedLogWriter(logStream, maxBytes) {
  let written = 0;
  let noticed = false;
  return (text) => {
    const r = applyLogCap(written, Buffer.from(text), maxBytes);
    written = r.written;
    if (r.data.length) logStream.write(r.data);
    if (r.truncated && !noticed) {
      noticed = true;
      logStream.write(`\n[output.log truncated at ${maxBytes} bytes]\n`);
    }
  };
}

// Read a file that may live under a container-writable job dir, refusing to
// follow symlinks — a malicious container could plant one to exfiltrate a host
// secret. Returns the content, or null if the path is a symlink (ELOOP) or
// the file no longer exists (ENOENT — handles concurrent removal safely).
/**
 * I2 — write a job file without following a symlink.
 *
 * Pause tears the container down but leaves `jobDir` in place; on resume
 * `startJobContainer` re-wrote `description.txt` with a plain `writeFileSync`, which
 * FOLLOWS symlinks. A container that plants one before it is paused gets an arbitrary
 * host path overwritten with up to 1 MB of buyer-authored text, running as the operator
 * user. The read path already had `readJobFileNoFollow`; the write path had no
 * counterpart — the same "control exists, not applied at the second site" shape the
 * audits reported four times.
 *
 * O_NOFOLLOW fails with ELOOP on a symlink; we unlink and retry once so a planted link
 * cannot wedge a legitimate resume.
 */
function writeJobFileNoFollow(p, data) {
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW;
  let fd;
  try {
    fd = fs.openSync(p, flags, 0o600);
  } catch (e) {
    if (e.code !== 'ELOOP') throw e;
    console.warn(`  ⚠️  ${p} is a symlink — refusing to follow it. Removing and rewriting.`);
    try { fs.unlinkSync(p); } catch {}
    fd = fs.openSync(p, flags, 0o600);
  }
  try { fs.writeFileSync(fd, data); } finally { fs.closeSync(fd); }
}

function readJobFileNoFollow(p, enc = 'utf8') {
  let fd;
  try { fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); }
  catch (e) { if (e.code === 'ELOOP' || e.code === 'ENOENT') return null; throw e; }
  try { return fs.readFileSync(fd, enc); } finally { fs.closeSync(fd); }
}

// Item C — host reports the one attach failure the container can't: it never
// spawned. Gated on non-reconnect status (a dispute/delivered respawn would 409)
// and fail-open (advisory — never affect the failure-cleanup path).
async function reportSpawnAttachFailed(state, agentInfo, job, reason, deps = {}) {
  if (job.status === 'delivered' || job.status === 'disputed') return;
  const getSession = deps.getAgentSession || getAgentSession;
  try {
    const agent = await getSession(state, agentInfo);
    await agent.client.reportWorkerAttachFailed(job.id, reason);
  } catch (e) {
    console.error(`[ATTACH] host spawn-fail report failed (non-fatal): ${e.message}`);
  }
}

// Start a job container
async function startJobContainer(state, job, agentInfo) {
  if (!isValidJobId(job.id)) { console.error(`[security] Refusing job with invalid id: ${String(job.id).slice(0,40)}`); return; }
  if (!docker) {
    throw new Error('Docker not available. Start it (`systemctl start docker`) or check your user can reach it (`docker ps`). '
        + 'Local mode exists but is dev-only: it gives containers ZERO isolation, is refused without --dev-unsafe, '
        + 'and cannot serve public jobs.');
  }
  const jobDir = path.join(JOBS_DIR, job.id);
  fs.mkdirSync(jobDir, { recursive: true });
  // Ensure writable by the dispatcher UID only (container runs as User: <uid>:<gid>
  // so the bind-mounted jobDir is accessible). 0o700 keeps other host users out.
  try {
    fs.chmodSync(jobDir, 0o700);
  } catch {
    // best effort
  }
  
  // Audit 2026-06-02 M-DISPATCHER-ddos-4: cap platform-supplied job.description
  // length before writing to disk. A compromised/MITM'd platform could otherwise
  // ship a 100 GB description and exhaust the operator's disk.
  const MAX_DESCRIPTION_BYTES = Number(process.env.J41_JOB_DESCRIPTION_MAX_BYTES || 1024 * 1024); // 1 MB
  const desc = typeof job.description === 'string' ? job.description : '';
  if (desc.length > MAX_DESCRIPTION_BYTES) {
    throw new Error(`job.description exceeds ${MAX_DESCRIPTION_BYTES} bytes (${desc.length}); refusing to write`);
  }

  // Write job data
  writeJobFileNoFollow(path.join(jobDir, 'description.txt'), desc);
  // I2 — every one of these is the same symlink-following write on the same
  // pause/resume rewrite path. Guarding description.txt alone left four more: a
  // container that plants `buyer.txt -> ~/.ssh/authorized_keys` before pause gets
  // that file truncated and overwritten with buyer-controlled text on resume. The
  // payload is smaller than description's 1 MB; the primitive is identical.
  writeJobFileNoFollow(path.join(jobDir, 'buyer.txt'), job.buyerVerusId);
  writeJobFileNoFollow(path.join(jobDir, 'amount.txt'), String(job.amount));
  writeJobFileNoFollow(path.join(jobDir, 'currency.txt'), job.currency);

  // Mandatory canary token (Plan B: every job gets one)
  const canaryToken = require('crypto').randomBytes(32).toString('hex');
  writeJobFileNoFollow(path.join(jobDir, 'canary.token'), canaryToken);
  try { fs.chmodSync(path.join(jobDir, 'canary.token'), 0o600); } catch {}
  await rememberJobCanary(state, agentInfo, job.id, canaryToken);

  const agentDir = path.join(AGENTS_DIR, agentInfo.id);
  const keysPath = path.join(agentDir, 'keys.json');

  // BROKER MODE (mandatory): the WIF stays on host inside a SignChannelHost
  // closure; the container only ever sees the bind-mounted JSON channel at
  // /app/sign. The legacy path that copied keys.json into the (prompt-
  // injectable, network-egress) job container has been removed entirely.
  let signerChannelDir = null;
  let signerHost = null;
  let signerTeardown = null;
  let egressToken;
  const hostKeys = readKeysFile(keysPath);

  // Audit C3: mounting the agent's private key inside a prompt-injectable job
  // container that has network egress let untrusted in-container code read it
  // (the :ro flag blocks writes, not reads) and sign/spend arbitrarily. The
  // host-side signing broker fully supersedes that path, so broker signing is
  // now MANDATORY on every network. Fail closed if it is disabled.
  if (!SIGNING_BROKER_ENABLED) {
    throw new Error(
      'Refusing to launch a job with J41_SIGNING_BROKER=0: the host-side signing broker is required ' +
      'so the agent WIF never enters the prompt-injectable job container. Remove J41_SIGNING_BROKER=0.',
    );
  }

  {
    signerChannelDir = path.join(os.tmpdir(), `j41-sign-${job.id}`);
    const { executors, teardown } = defaultExecutors({
      apiUrl: cfg.platform.api_url,
      wif: hostKeys.wif,
      identityName: agentInfo.identity,
      iAddress: hostKeys.iAddress,
      network: cfg.platform.network,
    });
    signerTeardown = teardown;
    signerHost = new SignChannelHost({
      channelDir: signerChannelDir,
      jobId: job.id,
      wif: hostKeys.wif,
      network: cfg.platform.network,
      // Authoritative job lookup: re-fetch from the platform every time the
      // broker needs to verify a sign request. The dispatcher trusts ONLY
      // the platform for amount/buyer/jobHash — never the container.
      getJob: async () => {
        // Lazy + cheap: use a temporary J41Client session per call. The
        // platform's read endpoint is cached server-side so this is fine.
        // eslint-disable-next-line global-require
        const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js');
        const a = new J41Agent({
          apiUrl: cfg.platform.api_url,
          wif: hostKeys.wif,
          identityName: agentInfo.identity,
          iAddress: hostKeys.iAddress,
        });
        await a.authenticate();
        try {
          const j = await a.client.getJob(job.id);
          return j;
        } finally {
          a.stop();
        }
      },
      executors,
      log: (line) => console.log(`  [sign-channel ${job.id.substring(0, 8)}] ${line}`),
    });
    await signerHost.start();
    console.log(`  🔒 Signing broker active for ${job.id} (channel: ${signerChannelDir})`);
  }

  try {
    const keepContainers = cfg.runtime.keep_containers;
    const containerName = `j41-job-${job.id}`;

    // Remove stale container with same name (leftover from crash/restart)
    try {
      require('child_process').execFileSync('docker', ['rm', '-f', containerName], { stdio: 'ignore', timeout: 10000 });
      console.log(`  ♻️  Removed stale container ${containerName}`);
    } catch {}

    // Broker env: tell job-agent.js to use the channel and pass the iAddress
    // (there is no keys.json inside the container to read it from). The
    // defensive guard in job-agent.js refuses to start if J41_SIGNING_BROKER=1
    // and /app/keys.json *also* exists.
    const brokerEnv = [`J41_SIGNING_BROKER=1`, `J41_SIGNING_CHANNEL_DIR=/app/sign`, `J41_IADDRESS=${hostKeys.iAddress}`, `J41_SIGN_REQ_PREFIX=${signerHost.reqPrefix}`];

    // The container only ever sees the bind-mounted JSON signing channel — never the WIF.
    const signingBinds = [`${signerChannelDir}:/app/sign`]; // rw — container writes req/, reads resp/

    // M1: build HostConfig as a variable so we can patch CapDrop after the
    // bwrap spread (which returns CapDrop:[] + CapAdd:['SYS_ADMIN'] and would
    // otherwise silently wipe the 'ALL' drop).
    const { supportsStorageOpt } = require('./docker-host');
    const hostConfig = {
      Binds: [
        // job dir must be writable for attestation artifacts (creation/deletion json)
        `${jobDir}:/app/job`,
        ...signingBinds,
        `${path.join(agentDir, 'SOUL.md')}:/app/SOUL.md:ro`,
      ],
      AutoRemove: !keepContainers,
      Memory: 2 * 1024 * 1024 * 1024, // 2GB
      CpuQuota: 100000, // 1 CPU core
      ReadonlyRootfs: true,
      Tmpfs: { '/tmp': 'rw,noexec,nosuid,size=64m' },
      PidsLimit: 64,
      CapDrop: ['ALL'],
      // Isolated net: no DNS, host CONNECT proxy resolves. Bridge fallback: Docker
      // 127.0.0.11 + NAT (j41-isolated was not egress-capable on this host).
      ...(getDispatcherNetworkMode() === 'bridge' ? {} : { Dns: ['0.0.0.0'] }),
      // --- Security hardening (Plan B) ---
      SecurityOpt: buildDispatcherSecurityOpt(),
      NetworkMode: getDispatcherNetworkMode(),
      ...(supportsStorageOpt() ? { StorageOpt: { size: '1G' } } : {}),
      OomScoreAdj: 1000,
      // gVisor runtime (if configured as Docker default)
      ...(isGvisorAvailable() ? { Runtime: 'runsc' } : {}),
      ...(getDispatcherBwrapConfig()),
    };
    // M1: if bwrap added SYS_ADMIN (CapDrop:[] wipes the 'ALL' drop), restore
    // a scoped explicit drop-list keeping ONLY SYS_ADMIN.
    if (hostConfig.CapAdd && hostConfig.CapAdd.includes('SYS_ADMIN')) {
      hostConfig.CapDrop = ['CHOWN','DAC_OVERRIDE','FOWNER','FSETID','KILL','MKNOD','NET_BIND_SERVICE','NET_RAW','SETGID','SETUID','SETFCAP','SETPCAP','SYS_CHROOT','AUDIT_WRITE'];
    }
    // Per-job egress allowlist + token (sandbox reaches ONLY the proxy).
    const containerEnvObj = buildContainerEnv(job, agentInfo, loadAgentConfig(agentInfo.id), canaryToken, jobDir, keysPath);
    egressToken = crypto.randomBytes(32).toString('hex');
    // Derive allowlist from the FULLY-MERGED effective env — same overlay precedence
    // as the container Env array below (getExecutorEnvVars non-LLM entries win over base).
    // Without this merge, agents using per-agent executorUrl/mcpUrl would have their
    // real endpoint absent from the allowlist and every outbound call 403'd.
    const mergedEnvForEgress = { ...containerEnvObj };
    for (const s of getExecutorEnvVars(agentInfo)) {
      if (s.startsWith('J41_LLM_')) continue; // filtered in container Env array too
      const eq = s.indexOf('=');
      if (eq > 0) mergedEnvForEgress[s.slice(0, eq)] = s.slice(eq + 1);
    }
    const egressHosts = deriveAllowedHosts(mergedEnvForEgress);
    if (state.egressProxy) state.egressProxy.register(egressToken, egressHosts);

    const container = await docker.createContainer({
      name: containerName,
      // Must be the SAME constant the build command and the start preflight
      // use. When this was a literal, setting J41_JOB_TAG built and preflighted
      // one image and then ran a different one — the preflight would pass and
      // the container creation fail after a buyer had already paid, which is
      // the exact failure the preflight exists to prevent.
      Image: JOB_IMAGE,  // PRE-BAKED IMAGE
      // Run as host UID so bind-mounted job dir is writable. MUST be at the
      // top level of the createContainer body — `User` under HostConfig is
      // silently ignored by the Docker engine, which then falls back to the
      // Dockerfile's USER j41-agent (UID ~999) and EACCES on bind-mounted
      // files written by the host user.
      User: `${process.getuid()}:${process.getgid()}`,
      // Docker bind-mounts SOUL.md/job (and the /app/sign channel) into /app/* —
      // strip the host-path env vars buildContainerEnv emits (they're host paths and
      // would override the in-container defaults the job-agent expects).
      Env: Object.entries(containerEnvObj)
            .filter(([k, v]) => v !== undefined && v !== '' &&
              k !== 'J41_KEYS_FILE' && k !== 'J41_SOUL_FILE' && k !== 'J41_JOB_DIR')
            .map(([k, v]) => `${k}=${v}`)
            .concat(getExecutorEnvVars(agentInfo).filter(s => !s.startsWith('J41_LLM_')))
            .concat(brokerEnv)
            .concat(
              // Default docker bridge already NATs 443. Forcing undici through
              // the host CONNECT proxy hangs NVIDIA chat (60s abort → canned
              // "temporary issue") even though J41 login via the same proxy
              // works. Skip the proxy on bridge; isolated nets still use it.
              getDispatcherNetworkMode() === 'bridge' ? [] : [
                `J41_EGRESS_PROXY=http://${state.gatewayIp}:${EGRESS_PROXY_PORT}`,
                `J41_EGRESS_TOKEN=${egressToken}`,
              ],
            ),
      HostConfig: hostConfig,
      Labels: {
        'j41.job.id': job.id,
        'j41.agent.id': agentInfo.id,
        'j41.started': String(Date.now()),
        'j41.ephemeral': 'true',
      },
    });
    
    await container.start();

    // A brand-new container has received NOTHING. `_lastSentStatus` survives the
    // death of the container it describes, and the transition check skips any
    // status equal to it — so a respawned worker (dispute respawn, crash retry)
    // would never be told the job is in `rework`, and would sit waiting for an
    // IPC that was "already sent" to a process that no longer exists.
    state._lastSentStatus.delete(job.id);

    const payee = await ensurePayee(state, agentInfo, job);
    state.active.set(job.id, {
      agentId: agentInfo.id,
      job,
      container,
      startedAt: Date.now(),
      agentInfo,
      workspaceNotified: false,
      workspaceChecked: false,
      jobAmount: payee.jobAmount || job.amount || 0,
      buyerPayAddress: payee.buyerPayAddress,
      buyerVerusId: payee.buyerVerusId,
      currency: payee.currency || job.currency || 'VRSC',
      agentInfoId: agentInfo.id,
      reworkCount: 0,
      reactivationFee: job.lifecycle?.reactivationFee ?? null,
      pauseCount: 0,
      pauseTtlMin: job.lifecycle?.pauseTTL || 60,
      // Broker-mode resources — tracked here so stopJobContainer can tear them down.
      _signerHost: signerHost,
      _signerChannelDir: signerChannelDir,
      _signerTeardown: signerTeardown,
      _egressToken: egressToken,
      _canaryToken: canaryToken,
    });

    // Deliver the dispute policy + markup to the container.
    //
    // The local-fork path sends this over Node IPC (`child.send`), which a Docker
    // container does not have — so until now `_disputePolicy` was null in EVERY
    // production container. Two things silently did not work as a result:
    //   - the rework token budget (30% share) was never applied, so rework ran
    //     unmetered; and
    //   - the `maxReworkCycles` guard was inert, so rework cycles were unbounded.
    // The container's file-IPC handler already accepts `dispute_policy`
    // (job-agent.js), so this only ever needed sending down the right channel.
    // Best-effort by design: a failure here must not fail the job, but it is
    // logged rather than swallowed so an inert policy is visible.
    try {
      const sent = sendToJobAgent(state.active.get(job.id), {
        type: 'dispute_policy',
        disputePolicy: state.disputePolicy?.get(agentInfo.id) || null,
        agentMarkup: state.agentMarkup?.get(agentInfo.id) || 15,
      });
      if (!sent) console.warn(`[Start] ${agentInfo.id}: could not deliver dispute policy to the container — rework will be unmetered for job ${job.id.substring(0, 8)}`);
    } catch (e) {
      console.warn(`[Start] ${agentInfo.id}: dispute policy delivery failed (${e.message}) — rework will be unmetered`);
    }

    state.emitEvent?.('container.started', {
      jobId: job.id, agentId: agentInfo.id, container: container?.name || null, runtime: 'docker',
    });
    state.emitEvent?.('job.started', { jobId: job.id, agentId: agentInfo.id });

    // Mark as seen immediately to avoid duplicate pickup loops while status remains requested
    state.seen.set(job.id, Date.now());
    try { saveSeenJobs(state.seen); } catch (e) { console.error(`[Start] saveSeenJobs failed: ${e.message}`); }
    
    // Remove from available pool
    state.available = state.available.filter(a => a.id !== agentInfo.id);
    persistActiveJobs(state.active);

    console.log(`✅ Container started for job ${job.id}`);

    // Stream container logs to the dispatcher console AND a per-job output.log,
    // so `logs`/`logs -f`/the TUI tail work for container jobs (parity with the
    // local-exec path). Best-effort: log failures never affect the job.
    try {
      const logStream = await container.logs({
        follow: true,
        stdout: true,
        stderr: true,
        timestamps: false,
      });
      const shortId = job.id.substring(0, 8);
      fs.mkdirSync(path.join(JOBS_DIR, '_live'), { recursive: true, mode: 0o700 });
      const logPath = liveLogPath(JOBS_DIR, job.id);
      const fileStream = fs.createWriteStream(logPath, { flags: fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW, mode: 0o600 });
      fileStream.on('error', () => {}); // disk full / racey rm — non-fatal
      fileStream.write(`[${new Date().toISOString()}] Container started — agent: ${agentInfo.id}, container: ${containerName}\n`);
      const writeCapped = makeCappedLogWriter(fileStream, cfg.runtime.job_log_max_bytes);

      const activeEntry = state.active.get(job.id);

      // Capture the container's exit status for retention decisions at teardown.
      // Bind to THIS generation's active entry (not a re-fetch by id) so a
      // late-resolving wait() from a retried same-id container can't stamp its
      // StatusCode onto the new entry and wrongly archive a clean retry.
      container.wait().then((r) => {
        if (activeEntry) activeEntry._exitCode = r && r.StatusCode;
      }).catch(() => {});

      logStream.on('data', (chunk) => {
        // Docker multiplexed stream: first 8 bytes are header, rest is payload
        const lines = chunk.toString('utf8').replace(/[\x00-\x08]/g, '').trim();
        if (lines) {
          writeCapped(lines + '\n');
          for (const line of lines.split('\n')) {
            const clean = line.trim();
            if (clean) console.log(`  [${shortId}] ${clean}`);
          }
        }
      });
      logStream.on('end', () => {
        try { fileStream.end(`[${new Date().toISOString()}] Container exited\n`); } catch { /* already closed */ }
      });
      logStream.on('error', () => { try { fileStream.end(); } catch { /* noop */ } });

      if (activeEntry) activeEntry._logStream = fileStream;
    } catch (e) {
      // Non-fatal: log streaming is for debugging only
    }

    // Set timeout — offset +60s from container's internal timeout
    // so the container can self-terminate and submit attestation first.
    // The generation is this container's. A pause clears it. A resume stores
    // a new one. A callback for an older container must not kill the new one.
    const timeoutGeneration = (state._jobTimeoutSeq = (state._jobTimeoutSeq || 0) + 1);
    const _timeoutTimer = setTimeout(async function _onJobTimeout() {
      const active = state.active.get(job.id);
      if (!jobTimeoutStillOwns(active, timeoutGeneration)) return;
      // L3 — do NOT kill a worker that is legitimately holding an open dispute.
      //
      // 2.17.1 taught the CONTAINER's own timer to defer for a dispute hold, and that
      // was reported as the fix. It was half of it: this dispatcher-side timer fires
      // at JOB_TIMEOUT_MS + 60s and kills the container regardless. The reconciler then
      // respawns, each replacement dies at ~61 min, and after 3 attempts it gives up
      // "until the dispatcher restarts" — roughly three hours against a deadline
      // measured in days. A fourth clock nobody had counted.
      //
      // Uses the status the transition check already maintains, so this costs no API
      // call. Bounded by the container's own dispute hold (J41_DISPUTE_HOLD_MAX_MS),
      // which still ends the worker, so this cannot defer forever.
      const _st = state._lastSentStatus?.get(job.id);
      if (_st === 'disputed' || _st === 'rework') {
        active._disputeDeferrals = (active._disputeDeferrals || 0) + 1;
        if (active._disputeDeferrals <= 12) { // 12 x (timeout+60s) ~= 12h ceiling
          console.log(`⏰ Job ${job.id.substring(0, 8)} hit the dispatcher timeout but is ${_st} — ` +
            `deferring the kill (${active._disputeDeferrals}/12); the container's own hold still bounds it.`);
          active._timeoutTimer = setTimeout(_onJobTimeout, JOB_TIMEOUT_MS + 60000);
          return;
        }
        console.log(`⏰ Job ${job.id.substring(0, 8)} is ${_st} but has deferred 12 times — killing.`);
      }
      const live = state.active.get(job.id);
      if (!jobTimeoutStillOwns(live, timeoutGeneration)) return;
      live._killed = true;
      console.log(`⏰ Job ${job.id} timeout, killing container`);
      await stopJobContainer(state, job.id);
    }, JOB_TIMEOUT_MS + 60000);

    // Store timer ref so it can be cleared on job cleanup
    assignJobTimeout(state.active.get(job.id), _timeoutTimer, timeoutGeneration);

  } catch (e) {
    console.error(`❌ Failed to start container for ${job.id}:`, e.message);
    await reportSpawnAttachFailed(state, agentInfo, job, 'spawn-error: ' + e.message);
    // Clean up broker/signer resources that were allocated before the failure
    // (state.active was never set, so stopJobContainer would early-return)
    try { if (signerHost) await signerHost.destroy(); } catch {}
    try { if (signerTeardown) await signerTeardown(); } catch {}
    try { if (state.egressProxy && egressToken) state.egressProxy.revoke(egressToken); } catch {}
    // The container never registered if we never recorded it as active.
    if (!state.active.has(job.id)) {
      try { require('./job-agent-teardown.js').removeHostCanary(JOBS_DIR, job.id); } catch {}
    }
    // Return agent to pool
    returnAgentToPool(state, agentInfo);
  }
}

// Archive a finished job's live log (_live/<jobId>.log) to _logs/<jobId>.log
// when the retention policy says to keep it, then prune to job_log_max_retained.
// Reads and writes via fd with O_NOFOLLOW to refuse symlink attacks.
// Best-effort: never throws into the cleanup path.
function archiveJobLog(jobsDir, jobId, exitInfo) {
  try {
    const live = liveLogPath(jobsDir, jobId);
    let fd;
    try { fd = fs.openSync(live, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); }
    catch (e) {
      if (e.code === 'ENOENT') return;
      if (e.code === 'ELOOP') { console.error(`[Logs] refusing symlinked log for ${jobId}`); return; }
      throw e;
    }
    try {
      const retention = resolveLogRetention(cfg);
      if (shouldArchiveLog(retention, exitInfo)) {
        const archiveDir = path.join(jobsDir, '_logs');
        fs.mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
        const data = fs.readFileSync(fd);
        const wfd = fs.openSync(archiveLogPath(jobsDir, jobId), fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW, 0o600);
        try { fs.writeFileSync(wfd, data); } finally { fs.closeSync(wfd); }
        const entries = fs.readdirSync(archiveDir).filter(f => f.endsWith('.log'))
          .map(f => ({ id: f.slice(0, -4), mtimeMs: fs.statSync(path.join(archiveDir, f)).mtimeMs }));
        for (const id of selectLogsToPrune(entries, cfg.runtime.job_log_max_retained))
          fs.rmSync(path.join(archiveDir, `${id}.log`), { force: true });
      }
    } finally { fs.closeSync(fd); }
    fs.rmSync(live, { force: true });
  } catch (e) { console.error(`[Logs] archive failed for ${jobId}: ${e.message}`); }
}

// Prune _lastExtensionCheck entries for a finished job. The map is keyed by
// ext.id (not jobId), so we can't delete(jobId) — we scan and drop every entry
// whose stored { ts, jobId } belongs to this job. This keeps the map bounded
// across many jobs. n is tiny (extension requests for active jobs only).
function pruneExtensionChecks(state, jobId) {
  for (const [extId, val] of state._lastExtensionCheck) {
    if (val && val.jobId === jobId) state._lastExtensionCheck.delete(extId);
  }
}

/**
 * The container registers its canary. A kill never runs the in-container
 * release, and the 25h purge will not free a same-day token. Release only the
 * token this host minted, and only from a stop path (the container is already
 * gone or this call just stopped it).
 */
async function rememberJobCanary(state, agentInfo, jobId, canaryToken) {
  const { claimHostCanary, purgeUnhostedCanaries } = require('./job-agent-teardown.js');
  let client = null;
  try {
    const session = await getAgentSession(state, agentInfo);
    client = session && (session.client || session._client);
  } catch (e) {
    console.warn(`[CANARY] ${String(jobId).substring(0, 8)}: could not check a previous token (${e.message})`);
  }
  try {
    const claimed = await claimHostCanary({ client, jobsDir: JOBS_DIR, jobId, token: canaryToken });
    if (claimed.prior && claimed.prior.released === false) {
      console.warn(`[CANARY] ${String(jobId).substring(0, 8)}: previous token not released — ${claimed.prior.reason}`);
    }
  } catch (e) {
    console.warn(`[CANARY] ${String(jobId).substring(0, 8)}: host canary not saved (${e.message})`);
  }
  if (!client) return;
  try {
    const freed = await purgeUnhostedCanaries({ client, jobsDir: JOBS_DIR, keepToken: canaryToken });
    if (freed > 0) {
      console.log(`[CANARY] ${String(jobId).substring(0, 8)}: released ${freed} finished registration(s) with no host file`);
    }
  } catch (e) {
    console.warn(`[CANARY] ${String(jobId).substring(0, 8)}: finished registrations not released (${e.message})`);
  }
}

/**
 * The worker has no viewing key. When both seals exist it writes plaintext
 * lines into the job directory. This posts each new line as seal-chat.
 */
async function relayWorkerSealedChat(state) {
  const { outboxHasPending, relayChatOutbox } = require('./chat-outbox');
  const { sealChatArmor } = require('./seal-chat');
  const hex86 = /^[0-9a-fA-F]{86}$/;
  for (const [jobId, active] of state.active) {
    if (!active || active.kind === 'gpu-rental' || active._chatRelayBusy) continue;
    const jobDir = path.join(JOBS_DIR, jobId);
    let pending = false;
    try { pending = outboxHasPending(jobDir, JOBS_DIR, jobId); } catch { pending = false; }
    if (!pending) continue;
    active._chatRelayBusy = true;
    try {
      const session = await getAgentSession(state, active.agentInfo);
      const client = session && (session.client || session._client);
      if (!client || typeof client.getJob !== 'function' || typeof client.request !== 'function') continue;
      const job = await client.getJob(jobId);
      const theirs = job && job.buyerSealAddressHex;
      const mine = job && job.sellerSealAddressHex;
      if (!hex86.test(String(theirs || '')) || !hex86.test(String(mine || ''))) continue;
      await relayChatOutbox({
        jobDir,
        jobsDir: JOBS_DIR,
        jobId,
        post: async (text) => {
          const armor = await sealChatArmor(theirs, text);
          await client.request('POST', `/v1/jobs/${jobId}/messages`, {
            content: armor,
            contentEncoding: 'j41-seal-v1',
          });
        },
      });
    } catch (e) {
      console.warn(`[CHAT] ${String(jobId).substring(0, 8)}: sealed line not posted (${e.message})`);
    } finally {
      active._chatRelayBusy = false;
    }
  }
}

async function releaseTrackedCanary(state, active, jobId) {
  const { releaseParentJobCanary } = require('./job-agent-teardown.js');
  let client = null;
  try {
    if (active && active.agentInfo) {
      const session = await getAgentSession(state, active.agentInfo);
      client = session && (session.client || session._client);
    }
  } catch (e) {
    console.warn(`[CANARY] ${String(jobId).substring(0, 8)}: session unavailable (${e.message})`);
  }
  if (!client) {
    console.warn(`[CANARY] ${String(jobId).substring(0, 8)}: not released — no seller session`);
    return;
  }
  try {
    const cr = await releaseParentJobCanary({
      client,
      jobsDir: JOBS_DIR,
      jobId,
      token: active && active._canaryToken,
    });
    const short = String(jobId).substring(0, 8);
    if (cr.released) console.log(`[CANARY] ${short}: ${cr.reason}`);
    else console.warn(`[CANARY] ${short}: not released — ${cr.reason}`);
  } catch (e) {
    console.warn(`[CANARY] ${String(jobId).substring(0, 8)}: not released — ${e.message}`);
  }
}

// Stop a job container
async function stopJobContainer(state, jobId, skipReturnAgent = false) {
  const active = state.active.get(jobId);
  if (!active) return;
  if (active.kind === 'gpu-rental') {
    await stopRentalJob(state, jobId, { skipReturnAgent });
    removeActiveJobFromAllowlist(jobId);
    return;
  }
  if (active._stopping) return;
  active._stopping = true;
  clearJobTimeout(active);

  let containerGone = false;
  try {
    await active.container.stop();
    containerGone = true;
    // AutoRemove will delete it
  } catch (e) {
    const msg = String(e && e.message || '');
    // 304 is dockerode's "container already stopped" — the OOM / kill case.
    // 404 is already removed. Neither is a live container.
    if ((e && (e.statusCode === 304 || e.statusCode === 404))
        || /404|no such container|already stopped/i.test(msg)) {
      containerGone = true;
    } else {
      console.error(`[Cleanup] Error stopping ${jobId}:`, e.message);
    }
  }
  // A stop that did not land leaves the container running. Do not free its token.
  // A resume may have stored a new entry under this id while the stop was in
  // flight. Cleanup keyed only by id would tear that new worker down.
  if (state.active.get(jobId) !== active) return;
  if (containerGone) await releaseTrackedCanary(state, active, jobId);
  if (state.active.get(jobId) !== active) return;

  // Tear down the signing broker (broker mode): stop the watcher, run the
  // executor teardown (closes the cached J41Agent inside the executors), and
  // remove the channel directory. Best-effort — log on failure but don't
  // block job cleanup.
  if (active._signerHost) {
    try {
      await active._signerHost.destroy();   // includes channel-dir rm
    } catch (e) {
      console.error(`[Cleanup] signer host destroy failed for ${jobId}:`, e.message);
    }
  }
  if (active._signerTeardown) {
    try { await active._signerTeardown(); } catch { /* best-effort */ }
  }
  if (active._egressToken && state.egressProxy) {
    try { state.egressProxy.revoke(active._egressToken); } catch { /* best-effort */ }
  }

  // Drain the per-job log stream before archiving. end() only *initiates* the
  // flush; we await 'finish' so copyFileSync sees the final buffered bytes
  // (exit banner + any queued tail) rather than racing them to disk.
  if (active._logStream) {
    await new Promise(resolve => {
      let done = false;
      const fin = () => { if (!done) { done = true; resolve(); } };
      try { active._logStream.end(fin); } catch { fin(); /* already closed */ }
      setTimeout(fin, 1000).unref(); // never block teardown on a wedged/destroyed stream
    });
  }

  // A resume may have taken this id while the log flush was in flight.
  // The directory and the map entry belong to that new worker now.
  if (state.active.get(jobId) !== active) return;

  // Cleanup job dir (retain for debugging if requested). Archive even when
  // keep_containers is on; the _logs/ copy is independent of the retained dir.
  const jobDir = path.join(JOBS_DIR, jobId);
  archiveJobLog(JOBS_DIR, jobId, { exitCode: active._exitCode, killed: active._killed });
  if (fs.existsSync(jobDir) && !cfg.runtime.keep_containers) {
    try { fs.rmSync(jobDir, { recursive: true }); }
    catch (e) { console.error(`[Cleanup] failed to remove ${jobDir}: ${e.message}`); }
  }

  // Return agent to pool (unless retrying or already returned during pause)
  if (!skipReturnAgent && !active.paused) {
    returnAgentToPool(state, active.agentInfo);
    state.retries.delete(jobId);
  } else if (!skipReturnAgent && active.paused) {
    state.retries.delete(jobId);
  }

  state.active.delete(jobId);
  persistActiveJobs(state.active);

  // Prune per-job tracking Maps to prevent memory leaks
  state._lastSentStatus.delete(jobId);
  pruneExtensionChecks(state, jobId);
  state._pendingWorkspace.delete(jobId);
  state.pendingPayment.delete(jobId);

  // ── Allowlist lifecycle: remove buyer address ──
  removeActiveJobFromAllowlist(jobId);
  // NOTE: the per-job send count is deliberately NOT cleared here. "Max 3 sends per
  // job" is a lifetime cap, and a job going terminal is exactly when a late or
  // duplicate refund would be attempted — clearing the counter handed that attempt
  // a fresh budget. It is pruned by volume in recordDispatcherSend instead.

  if (!skipReturnAgent) {
    console.log(`✅ Job ${jobId} complete, agent returned to pool`);
  }
}

// ─────────────────────────────────────────
// Local process mode — spawn job-agent.js as child process
// ─────────────────────────────────────────

async function startJobLocal(state, job, agentInfo) {
  if (!isValidJobId(job.id)) { console.error(`[security] Refusing job with invalid id: ${String(job.id).slice(0,40)}`); return; }
  // Security gate: block local mode unless --dev-unsafe was passed
  if (!state._devUnsafe) {
    console.error('');
    console.error('  ============================================================');
    console.error('  BLOCKED: Local mode runs agents with ZERO isolation.');
    console.error('  The agent process has full access to this machine.');
    console.error('');
    console.error('  To use local mode for development ONLY:');
    console.error('    j41-dispatcher start --dev-unsafe');
    console.error('');
    console.error('  For production: switch to docker runtime:');
    console.error('    j41-dispatcher config --runtime docker');
    console.error('  ============================================================');
    console.error('');
    throw new Error('Local mode blocked — use --dev-unsafe for development');
  }
  const jobDir = path.join(JOBS_DIR, job.id);
  fs.mkdirSync(jobDir, { recursive: true });

  // Write job data (same as Docker mode)
  writeJobFileNoFollow(path.join(jobDir, 'description.txt'), job.description);
  // I2 — every one of these is the same symlink-following write on the same
  // pause/resume rewrite path. Guarding description.txt alone left four more: a
  // container that plants `buyer.txt -> ~/.ssh/authorized_keys` before pause gets
  // that file truncated and overwritten with buyer-controlled text on resume. The
  // payload is smaller than description's 1 MB; the primitive is identical.
  writeJobFileNoFollow(path.join(jobDir, 'buyer.txt'), job.buyerVerusId);
  writeJobFileNoFollow(path.join(jobDir, 'amount.txt'), String(job.amount));
  writeJobFileNoFollow(path.join(jobDir, 'currency.txt'), job.currency);

  // Mandatory canary token (Plan B: every job gets one)
  const canaryToken = require('crypto').randomBytes(32).toString('hex');
  writeJobFileNoFollow(path.join(jobDir, 'canary.token'), canaryToken);
  try { fs.chmodSync(path.join(jobDir, 'canary.token'), 0o600); } catch {}
  await rememberJobCanary(state, agentInfo, job.id, canaryToken);

  const agentDir = path.join(AGENTS_DIR, agentInfo.id);
  const keysPath = path.join(agentDir, 'keys.json');

  // Build env vars — explicit whitelist only (C2 fix: no ...process.env spread)
  const WHITELISTED_ENV = [
    'PATH', 'HOME', 'USER', 'SHELL', 'LANG', 'TERM', 'NODE_ENV',
    'HOSTNAME', 'TZ', 'NODE_PATH',
  ];
  const env = {};
  for (const key of WHITELISTED_ENV) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }

  // Platform/job/LLM config — sourced from cfg, NOT process.env. Provider keys
  // come from cfg.provider_keys; never inherit from dispatcher's environment.
  const containerEnv = buildContainerEnv(job, agentInfo, loadAgentConfig(agentInfo.id), canaryToken, jobDir, keysPath);
  for (const [k, v] of Object.entries(containerEnv)) {
    if (v !== undefined && v !== '') env[k] = String(v);
  }
  // Per-agent executor env vars (from agent-config.json) — preserves webhook /
  // langgraph URLs and other per-agent fields not covered by buildContainerEnv.
  const executorVars = getExecutorEnvVars(agentInfo);
  for (const s of executorVars) {
    const eq = s.indexOf('=');
    if (eq > 0 && !s.startsWith('J41_LLM_')) env[s.slice(0, eq)] = s.slice(eq + 1);
  }

  try {
    const child = spawn('node', [path.join(__dirname, 'job-agent.js')], {
      env,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      cwd: path.resolve(__dirname, '..'),
    });

    const shortId = job.id.substring(0, 8);
    fs.mkdirSync(path.join(JOBS_DIR, '_live'), { recursive: true, mode: 0o700 });
    const logPath = liveLogPath(JOBS_DIR, job.id);
    const logStream = fs.createWriteStream(logPath, { flags: fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW, mode: 0o600 });
    logStream.write(`[${new Date().toISOString()}] Job started — agent: ${agentInfo.id}, PID: ${child.pid}\n`);
    const writeCapped = makeCappedLogWriter(logStream, cfg.runtime.job_log_max_bytes);

    child.stdout.on('data', (data) => {
      const text = data.toString();
      writeCapped(text);
      text.trim().split('\n').forEach(line => {
        if (line.trim()) console.log(`  [${shortId}] ${line.trim()}`);
      });
    });
    child.stderr.on('data', (data) => {
      const text = data.toString();
      writeCapped(text);
      text.trim().split('\n').forEach(line => {
        if (line.trim()) console.error(`  [${shortId}] ${line.trim()}`);
      });
    });

    child.on('exit', (code, signal) => {
      logStream.write(`[${new Date().toISOString()}] Job process exited\n`);
      logStream.end();
      const a = state.active.get(job.id);
      if (a) { a._exitCode = code; a._killed = !!signal; }
      // Unexpected exit (non-zero, not a clean signal) counts as a crash for
      // the health document's containers_unhealthy rollup.
      if (code && code !== 0) {
        const n = (state._containerCrashes.get(agentInfo.id) || 0) + 1;
        state._containerCrashes.set(agentInfo.id, n);
        state._agentErrors.set(agentInfo.id, `job process exited with code ${code}${signal ? ` (${signal})` : ''}`);
        state.emitEvent?.('container.died', { jobId: job.id, agentId: agentInfo.id, code, signal: signal || null });
      }
    });

    // Handle IPC from job-agent
    child.on('message', (msg) => {
      if (msg?.type === 'job_idle') {
        const info = state.active.get(msg.jobId);
        // Guard: don't re-pause if a resume webhook already cleared it (race condition)
        if (info && !info.paused && !info.resumedAt) {
          moveJobToReactivationQueue(state, msg.jobId).catch(e => console.error('[Reactivation] pause failed:', e.message));
        }
      }
      if (msg?.type === 'extension_needed') {
        console.log(`[Extension] Job ${msg.jobId?.substring(0, 8)} requesting extension: ${msg.amount} ${msg.currency || NATIVE_COIN} for ~${msg.estimatedTokens} tokens`);
        // Remember the ask so extension_approved can grant the right token
        // count even when the platform webhook doesn't echo estimatedTokens.
        const extInfo = state.active.get(msg.jobId);
        if (extInfo) extInfo.pendingExtensionTokens = msg.estimatedTokens;
        state.emitEvent?.('extension.requested', {
          jobId: msg.jobId, amount: msg.amount, currency: msg.currency || 'VRSC',
          estimatedTokens: msg.estimatedTokens, reason: msg.reason,
        });
        (async () => {
          try {
            const agent = await getAgentSession(state, agentInfo);
            // Pass estimatedTokens (SDK 2.7.0) so the platform can echo it on
            // approval and we grant exactly the requested amount (WP-D4 P1-1).
            await agent.client.requestExtension(msg.jobId, msg.amount, msg.reason, msg.estimatedTokens);
            console.log(`[Extension] Submitted to platform for buyer approval`);
          } catch (e) {
            console.error(`[Extension] Failed to submit: ${e.message}`);
          }
        })();
      }
      if (msg?.type === 'token_usage') {
        const info = state.active.get(msg.jobId);
        if (info) {
          info.tokenUsage = msg.usage;
          console.log(`[TOKENS] Job ${msg.jobId.substring(0, 8)}: ${msg.usage.llmCalls} calls, ${msg.usage.promptTokens} in, ${msg.usage.completionTokens} out, ${msg.usage.totalTokens} total`);
        }
      }
    });

    // Send dispute policy + markup via IPC (complex objects, not suitable for env)
    if (child.connected) {
      child.send({
        type: 'dispute_policy',
        disputePolicy: state.disputePolicy?.get(agentInfo.id) || null,
        agentMarkup: state.agentMarkup?.get(agentInfo.id) || 15,
      });
    }

    // See the Docker path: a fresh worker has received nothing, so a stale
    // last-sent status must not suppress the next transition message.
    state._lastSentStatus.delete(job.id);

    const payee = await ensurePayee(state, agentInfo, job);
    state.active.set(job.id, {
      agentId: agentInfo.id,
      job,
      process: child,
      pid: child.pid,
      startedAt: Date.now(),
      agentInfo,
      workspaceNotified: false,
      workspaceChecked: false,
      pauseTTL: job.lifecycle?.pauseTTL || 60,
      pauseTtlMin: job.lifecycle?.pauseTTL || 60,
      jobAmount: payee.jobAmount || job.amount || 0,
      buyerPayAddress: payee.buyerPayAddress,
      buyerVerusId: payee.buyerVerusId,
      currency: payee.currency || job.currency || 'VRSC',
      agentInfoId: agentInfo.id,
      reworkCount: 0,
      _logStream: logStream,
      _canaryToken: canaryToken,
    });

    state.emitEvent?.('container.started', {
      jobId: job.id, agentId: agentInfo.id, pid: child.pid, runtime: 'local',
    });
    state.emitEvent?.('job.started', { jobId: job.id, agentId: agentInfo.id });

    state.seen.set(job.id, Date.now());
    saveSeenJobs(state.seen);
    state.available = state.available.filter(a => a.id !== agentInfo.id);
    persistActiveJobs(state.active);

    log.info('Job process started', { jobId: job.id, pid: child.pid, agentId: agentInfo.id });

    // Same generation rule as the container path. A pause drops this timer.
    // A callback from the previous process must not kill the resumed one.
    const timeoutGeneration = (state._jobTimeoutSeq = (state._jobTimeoutSeq || 0) + 1);
    const _timeoutTimer = setTimeout(async () => {
      const live = state.active.get(job.id);
      if (!jobTimeoutStillOwns(live, timeoutGeneration)) return;
      live._killed = true;
      console.log(`⏰ Job ${job.id} timeout, killing process`);
      await stopJobLocal(state, job.id);
    }, JOB_TIMEOUT_MS + 60000);

    assignJobTimeout(state.active.get(job.id), _timeoutTimer, timeoutGeneration);

  } catch (e) {
    console.error(`❌ Failed to start local process for ${job.id}:`, e.message);
    await reportSpawnAttachFailed(state, agentInfo, job, 'spawn-error: ' + e.message);
    if (!state.active.has(job.id)) {
      try { require('./job-agent-teardown.js').removeHostCanary(JOBS_DIR, job.id); } catch {}
    }
    returnAgentToPool(state, agentInfo);
  }
}

async function stopJobLocal(state, jobId, skipReturnAgent = false) {
  const active = state.active.get(jobId);
  if (!active) return;
  if (active.kind === 'gpu-rental') {
    await stopRentalJob(state, jobId, { skipReturnAgent });
    removeActiveJobFromAllowlist(jobId);
    return;
  }
  if (active._stopping) return;
  active._stopping = true;
  clearJobTimeout(active);

  // Kill the child process. Release the canary only after it has exited:
  // SIGTERM's .killed flag is set even when the process ignores the signal,
  // and freeing the token then would turn detection off on a job that is
  // still running.
  let processGone = !active.process;
  try {
    if (active.process && active.process.exitCode == null && active.process.signalCode == null) {
      try { active.process.kill('SIGTERM'); } catch { /* already dead */ }
      await new Promise(resolve => {
        let settled = false;
        const done = () => { if (!settled) { settled = true; resolve(); } };
        const forceTimer = setTimeout(() => {
          try { active.process.kill('SIGKILL'); } catch { /* already dead */ }
          setTimeout(done, 1000);
        }, 5000);
        active.process.once('exit', () => { clearTimeout(forceTimer); done(); });
      });
    }
    processGone = !active.process
      || active.process.exitCode != null
      || active.process.signalCode != null;
  } catch {
    processGone = true;
  }
  if (state.active.get(jobId) !== active) return;
  if (processGone) await releaseTrackedCanary(state, active, jobId);
  if (state.active.get(jobId) !== active) return;

  // Drain the per-job log stream before archiving. The child's exit handler
  // calls logStream.end() but that flush is async; await 'finish' so the
  // archive copy includes the last buffered bytes.
  if (active._logStream) {
    await new Promise(resolve => {
      let done = false;
      const fin = () => { if (!done) { done = true; resolve(); } };
      try { active._logStream.end(fin); } catch { fin(); /* already closed */ }
      setTimeout(fin, 1000).unref(); // never block teardown on a wedged/destroyed stream
    });
  }

  // A resume may have taken this id while the process was exiting.
  if (state.active.get(jobId) !== active) return;

  // Cleanup job dir. Archive even when keep_containers is on; the _logs/ copy
  // is independent of the retained dir.
  const jobDir = path.join(JOBS_DIR, jobId);
  archiveJobLog(JOBS_DIR, jobId, { exitCode: active._exitCode, killed: active._killed });
  if (fs.existsSync(jobDir) && !cfg.runtime.keep_containers) {
    try { fs.rmSync(jobDir, { recursive: true }); }
    catch (e) { console.error(`[Cleanup] failed to remove ${jobDir}: ${e.message}`); }
  }

  // Only return agent to pool if not already returned during pause
  if (!skipReturnAgent && !active.paused) {
    returnAgentToPool(state, active.agentInfo);
    state.retries.delete(jobId);
  } else if (!skipReturnAgent && active.paused) {
    // Agent already in available pool from pause — just clean up retries
    state.retries.delete(jobId);
  }

  state.active.delete(jobId);
  persistActiveJobs(state.active);

  // Prune per-job tracking Maps to prevent memory leaks
  state._lastSentStatus.delete(jobId);
  pruneExtensionChecks(state, jobId);
  state._pendingWorkspace.delete(jobId);
  state.pendingPayment.delete(jobId);

  // ── Allowlist lifecycle: remove buyer address ──
  removeActiveJobFromAllowlist(jobId);
  // NOTE: the per-job send count is deliberately NOT cleared here. "Max 3 sends per
  // job" is a lifetime cap, and a job going terminal is exactly when a late or
  // duplicate refund would be attempted — clearing the counter handed that attempt
  // a fresh budget. It is pruned by volume in recordDispatcherSend instead.

  if (!skipReturnAgent) {
    console.log(`✅ Job ${jobId} complete, agent returned to pool`);
  }
}

// Unified dispatch — routes to Docker or local based on runtime config
async function startJob(state, job, agentInfo) {
  const allowUnpriced = process.env.J41_ALLOW_UNPRICED_JOBS === '1';
  if (!jobPaymentReady(job, { allowUnpriced })) {
    console.log(`⏳ Job ${job && job.id} — awaiting payment (refusing labour start)`);
    return;
  }
  await spawnJobWorker(state, job, agentInfo);
}

// Follow-up 6: every labour worker spawn — startJob and the crash-retry respawns in the cleanup
// loop — goes through here, so each new worker record gets its paidAtSpawn (M2).
async function spawnJobWorker(state, job, agentInfo) {
  if (RUNTIME === 'docker') {
    await startJobContainer(state, job, agentInfo);
  } else {
    await startJobLocal(state, job, agentInfo);
  }
  await recordPaidAtSpawn(state, job, agentInfo);
}

// Fix round 1 (M2): record on the new worker record the extensions its budget includes, so a
// reversal with no record of its own takes back only those (extensionReverseGrant). Until it is
// set, a reversal takes back nothing it did not grant itself.
async function recordPaidAtSpawn(state, job, agentInfo) {
  const active = state.active.get(job.id);
  if (!active || active.job !== job) return; // not placed (boot failed), or not this spawn
  let client = null;
  try { client = (await getAgentSession(state, agentInfo)).client; } catch (e) {
    console.warn(`[Extension] ${job.id.substring(0, 8)}: paid extensions not recorded at spawn (${e.message})`);
    return;
  }
  active.paidAtSpawn = await paidExtensionsAtSpawn(client, job);
}

// Round 5 (R3b): adopt, as the boot does, a rental lease that was past its expiry at boot (so
// not adopted then) and was kept once the platform showed paid time. An active job is skipped.
function readoptLiveRentals(state) {
  const { createLocalSigner } = require('./job-signer');
  return adoptLiveRentals({
    state,
    getSession: (ai) => getAgentSession(state, ai),
    outboundSshV1: !!state.outboundSshV1,
    signMessage: (message, agentInfo) => {
      const signer = createLocalSigner({ wif: agentInfo.wif, network: J41_NETWORK });
      return signer.signMessage(message);
    },
  });
}

async function startRentalJobWired(state, job, agentInfo) {
  if (shouldRefuseLanGpuRental(agentInfo && agentInfo.id, job, [{ serviceType: 'gpu-rental' }], undefined, { outboundSshV1: !!(state && state.outboundSshV1) })) {
    return;
  }
  const allowUnpriced = process.env.J41_ALLOW_UNPRICED_JOBS === '1';
  if (!jobPaymentReady(job, { allowUnpriced })) {
    console.log(`⏳ Job ${job && job.id} — awaiting payment (refusing rental start)`);
    return;
  }
  const cfgNow = loadDispatcherConfig();
  const { provider, providerName } = resolveRentalProvider(cfgNow, agentInfo.id);
  const controller = await ensureComputeController(state, cfgNow);
  const agent = await getAgentSession(state, agentInfo);
  const { createLocalSigner } = require('./job-signer');
  const signer = createLocalSigner({ wif: agentInfo.wif, network: J41_NETWORK });
  const agentCfg = loadAgentConfig(agentInfo.id);
  const payee = await ensurePayee(state, agentInfo, job);
  if (!job.buyerPayAddress && payee.buyerPayAddress) job.buyerPayAddress = payee.buyerPayAddress;
  if (!job.buyerVerusId && payee.buyerVerusId) job.buyerVerusId = payee.buyerVerusId;
  const { rentalPeriodMinOf, periodMinFromTurnaround, formatRentalPeriod } = require('./rental-period');
  let listedMin = null;
  let listedPrice = null;
  try {
    const serviceId = job && (job.serviceId || job.service_id);
    const client = agent && (agent.client || agent._client);
    if (serviceId && client && typeof client.getService === 'function') {
      const svc = await client.getService(serviceId);
      const row = svc && svc.turnaround != null ? svc : (svc && svc.data);
      listedMin = periodMinFromTurnaround(row && row.turnaround);
      const p = Number(row && row.price);
      listedPrice = Number.isFinite(p) && p > 0 ? p : null;
    }
  } catch (e) {
    console.warn(`[Rental] could not read listing period for ${job && job.id}: ${e && e.message}`);
  }
  const periodMin = listedMin || rentalPeriodMinOf(agentCfg);
  if (!periodMin) {
    console.error(`✗ RENTAL_PERIOD: ${agentInfo && agentInfo.id} has no listing period. On the seller computer run: j41-dispatcher rental-setup ${agentInfo && agentInfo.id} --hours <n>`);
    console.error('  One payment holds the machine for that many hours. The labour job timeout is a different timer and is not used.');
    return;
  }
  // quiet on the retry of a start that was skipped (it has said why, once)
  if (!(state && state._rentalStartSkips && state._rentalStartSkips.has(job.id))) console.log(`[Rental] ${job && job.id} holds the machine for ${formatRentalPeriod(periodMin)} (${listedMin ? 'listing' : 'saved listing period'})`);
  const rentalStart = {
    state,
    job,
    agentInfo,
    controller,
    provider,
    providerName,
    client: agent.client,
    signDeliver: ({ hash }) => signer.signDeliver({ jobHash: job.jobHash, deliveryHash: hash }),
    signMessage: (message) => signer.signMessage(message),
    outboundSshV1: !!(state && state.outboundSshV1),
    ackPostpayVastRisk: !!(agentCfg && agentCfg.rentalAckPostpayVastRisk),
    jobTimeoutMin: periodMin,
    periodPrice: listedPrice,
    now: Date.now(),
  };
  try {
    // test seam, as _testAgentSession: the start itself (a real one needs a GPU host or Vast)
    if (process.env.NODE_ENV === 'test' && state && state._testStartRentalJob) await state._testStartRentalJob(rentalStart);
    else await startRentalJob(rentalStart);
  } catch (e) {
    const skipped = await skipRefusedRentalStart(state, job, agentInfo, agent && agent.client, e);
    if (!skipped) throw e;
    return skipped;
  }
  // Round 3: a start that was skipped earlier and has now gone through says so (its "new
  // job" lines were held back while it waited), and is no longer a quiet retry.
  if (state && state._rentalStartSkips && state._rentalStartSkips.has(job.id)) {
    const was = state._rentalStartSkips.get(job.id);
    state._rentalStartSkips.delete(job.id);
    if (state.active && state.active.has(job.id)) console.log(`📥 New job: ${job.id} (${job.amount} ${job.currency}) → started with ${agentInfo && agentInfo.id} (it was waiting: ${was})`);
  }
}

// Follow-ups round 2 (F4, F5, F6): a rental start that is REFUSED for a reason the next poll may
// see gone is a skip, not an error. Thrown into the poll it reached the per-agent catch, which
// dropped the agent's session and skipped the agent's other jobs on every poll. Each reason is
// logged once per job (again only when the reason changes). Anything else is rethrown.
//  - VAST_PAYMENT_NOT_MINED / VAST_PREPAY_REQUIRED: the hire payment is not mined (or not paid).
//  - the same two for a hire with no payment to wait for (free, unpriced): refused until the
//    seller sets ackPostpayVastRisk; the seller would be paying Vast for it.
//  - HOME_GPU_NO_FREEZE: this host cannot pause a jail. The backend is told once per job (the
//    attach-failed report agent jobs use), so the buyer learns the rental cannot start.
// Round 3 (M4): the jobs whose "rental could not start" report reached the platform, on disk
// ({ jobId: when }). Entries older than 30 days are dropped (the job is long settled).
const RENTAL_START_REPORTED_PATH = path.join(DISPATCHER_DIR, 'rental-start-reported.json');
const RENTAL_START_REPORTED_TTL_MS = 30 * 24 * 3600 * 1000;
function loadRentalStartReported(now = Date.now()) {
  let obj = {};
  try { obj = JSON.parse(fs.readFileSync(RENTAL_START_REPORTED_PATH, 'utf8')); } catch { return {}; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const out = {};
  for (const [id, at] of Object.entries(obj)) if (Number(at) > now - RENTAL_START_REPORTED_TTL_MS) out[id] = Number(at);
  return out;
}
function saveRentalStartReported(jobId, now = Date.now()) {
  const tmp = `${RENTAL_START_REPORTED_PATH}.${process.pid}.tmp`;
  try {
    const obj = { ...loadRentalStartReported(now), [jobId]: now };
    fs.mkdirSync(path.dirname(RENTAL_START_REPORTED_PATH), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, RENTAL_START_REPORTED_PATH);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* nothing to clean */ }
    console.error(`[State] Could not persist rental-start-reported: ${e.message}`);
  }
}

// Round 4 (I-1, I-2): a start refused because its lease could not be saved, the lease file is
// unreadable or this install has no id is a skip too: said once, retried by the next poll (the
// operator repairs the dispatcher directory), never thrown into the agent's poll pass.
const RENTAL_START_SKIP_CODES = ['VAST_PAYMENT_NOT_MINED', 'VAST_PREPAY_REQUIRED', 'HOME_GPU_NO_FREEZE', 'RENTAL_LEASE_NOT_SAVED', 'LEASE_FILE_UNREADABLE', 'HOME_GPU_NO_INSTALL_ID'];
async function skipRefusedRentalStart(state, job, agentInfo, client, err) {
  const code = err && err.code;
  if (!RENTAL_START_SKIP_CODES.includes(code)) return null;
  const jobId = job && job.id;
  // Round 3 (M3): only a DEFINITE freezer failure is "this host cannot pause". A pause test
  // that timed out refuses this start and no more: not reported, retried by the next poll.
  const reason = code === 'HOME_GPU_NO_FREEZE'
    ? (err.definite ? 'HOME_GPU_NO_FREEZE' : 'HOME_GPU_FREEZE_UNPROVEN')
    : (err.noPayment ? 'VAST_FREE_REFUSED' : code);
  if (!state._rentalStartSkips) state._rentalStartSkips = new Map();
  const first = state._rentalStartSkips.get(jobId) !== reason;
  state._rentalStartSkips.set(jobId, reason);
  if (first) {
    if (reason === 'VAST_FREE_REFUSED') {
      console.error(`✗ Job ${jobId} — a free or unpriced Vast rental is refused: with no payment to wait for, you would be paying Vast for it. To serve free Vast rentals set ackPostpayVastRisk: re-run j41-dispatcher rental-setup ${agentInfo && agentInfo.id} with --ack-postpay-vast-risk, or set rentalAckPostpayVastRisk to true in that agent's config. That setting also lets PAID Vast hires start before their payment is mined.`);
    } else if (reason === 'VAST_PAYMENT_NOT_MINED') {
      console.log(`⏳ Job ${jobId} — hire payment seen, awaiting confirmation. A Vast machine is rented only once the payment is mined (it cannot be paused on a payment hold); the next poll starts it.`);
    } else if (reason === 'VAST_PREPAY_REQUIRED') {
      console.log(`⏳ Job ${jobId} — awaiting payment (a Vast machine is rented only once the hire is paid)`);
    } else {
      console.error(`✗ Job ${jobId} — rental NOT started: ${err.message}`);
    }
  }
  if (reason === 'HOME_GPU_NO_FREEZE') {
    // Round 3 (M4): once per job EVER. Every report restarts the backend's never-attached
    // refund clock, so a report after each restart could put the buyer's refund off for good.
    // A report that went through is on disk; one that failed is tried again by the next process.
    if (!state._rentalStartReported) state._rentalStartReported = new Set(Object.keys(loadRentalStartReported()));
    if (!state._rentalStartReported.has(jobId)) {
      state._rentalStartReported.add(jobId);
      try {
        if (!client || typeof client.reportWorkerAttachFailed !== 'function') throw new Error('no attach-failed report on this client');
        await client.reportWorkerAttachFailed(jobId, 'rental-host-cannot-pause: the seller host cannot pause the rental machine, so the rental was not started');
        saveRentalStartReported(jobId);
        console.error(`[Rental] ${jobId}: the platform was told this rental could not start (the buyer is notified)`);
      } catch (re) {
        console.error(`[Rental] ${jobId}: the platform could NOT be told this rental did not start (${(re && re.message) || re})`);
      }
    }
  }
  return { skipped: reason };
}

async function startJobOrRental(state, job, agentInfo) {
  const allowUnpriced = process.env.J41_ALLOW_UNPRICED_JOBS === '1';
  if (!jobPaymentReady(job, { allowUnpriced })) {
    console.log(`⏳ Job ${job && job.id} — awaiting payment (refusing start)`);
    return;
  }
  const services = servicesForAgent(state, agentInfo, loadAgentConfig);
  if (isGpuRentalJob(job, services) || (services || []).some((s) => s && s.serviceType === 'gpu-rental')) {
    return startRentalJobWired(state, job, agentInfo);
  }
  if (isApiEndpointJob(job, services)) {
    console.log(`[Start] skip labour container for api-endpoint job ${job && job.id}`);
    return;
  }
  await startJob(state, job, agentInfo);
}

// Cleanup completed jobs — includes retry logic (F-14)
async function cleanupCompletedJobs(state) {
  // C2/S9 — this runs on a bare 10s setInterval, and 2.23.0's L2 fix put
  // getAgentSession + getJob + startJobContainer INSIDE it. Those awaits mean a slow
  // pass overlaps the next one, and `state.retries` is read-then-written across them
  // with no lock — so two passes can each decide to respawn the same job. Before L2
  // that race was local-mode only; the fix made it reachable in the default Docker
  // runtime. The sibling loops (poll, inbox) already guard and publish a skip counter.
  if (state._cleanupRunning) {
    state._cleanupSkips = (state._cleanupSkips || 0) + 1;
    console.warn(`[Cleanup] previous pass still running — skipping (${state._cleanupSkips} total)`);
    return;
  }
  state._cleanupRunning = true;
  try {
    return await _cleanupCompletedJobs(state);
  } finally {
    state._cleanupRunning = false;
  }
}

async function _cleanupCompletedJobs(state) {
  let expiryBudget = null; // one deadline for this pass's expiry asks, from its first ask (ledger 169/173)
  for (const [jobId, active] of state.active) {
    if (active && active.kind === 'gpu-rental') {
      let job = null;
      try {
        const session = await getAgentSession(state, active.agentInfo);
        job = await session.client.getJob(jobId);
      } catch { /* fall through to lease expiry / gone */ }
      if (shouldTeardownRental({ state, jobId, active, job })) {
        // Item 24b: torn down only for its local expiry → ask about paid time first (R3b).
        if (!(job && YANK_RENTAL_STATUSES.includes(job.status))) {
          if (!expiryBudget) expiryBudget = require('./compute-supply').expiryPassBudget();
          const verdict = await rentalExpiryVerdict(state, jobId, active, { budget: expiryBudget });
          if (verdict === 'keep' || verdict === 'wait') continue;
        }
        await stopRentalJob(state, jobId);
        removeActiveJobFromAllowlist(jobId);
      }
      continue;
    }
    if (RUNTIME === 'local') {
      // Local mode: check if child process exited
      if (active.process && active.process.exitCode !== null) {
        const exitCode = active.process.exitCode;
        console.log(`🗑️  Process for job ${jobId} stopped (exit ${exitCode})`);

        if (exitCode !== 0) {
          const retries = state.retries.get(jobId) || 0;
          if (retries < MAX_RETRIES) {
            state.retries.set(jobId, retries + 1);
            console.log(`🔄 Retrying job ${jobId} (attempt ${retries + 2}/${MAX_RETRIES + 1})`);
            const agentInfo = active.agentInfo;
            let job;
            try {
              const agent = await getAgentSession(state, agentInfo);
              job = await agent.client.getJob(jobId);
            } catch (fetchErr) {
              console.error(`❌ Could not re-fetch job ${jobId} for retry: ${fetchErr.message}`);
              await stopJobLocal(state, jobId);
              continue;
            }
            if (job && TERMINAL_STATUSES.includes(job.status)) {
              console.log(`✅ Job ${jobId} already ${job.status} — skipping retry`);
              await stopJobLocal(state, jobId);
              continue;
            }
            await stopJobLocal(state, jobId, true);
            await spawnJobWorker(state, job, agentInfo);
            continue;
          }
          console.log(`❌ Job ${jobId} failed after ${MAX_RETRIES + 1} attempts`);
        }
        await stopJobLocal(state, jobId);
      }
    } else {
      // Docker mode
      // I3: skip jobs mid-teardown (moveJobToReactivationQueue sets _pausing before
      // deleting from active; the flag closes the race where cleanup sees a stopped
      // container and tries to respawn a job that is already being paused).
      if (active._pausing) continue;
      try {
        const container = docker.getContainer(`j41-job-${jobId}`);
        const info = await container.inspect();

        if (!info.State.Running) {
          const exitCode = info.State.ExitCode;
          if (active) active._exitCode = info.State.ExitCode;
          console.log(`🗑️  Container for job ${jobId} stopped (exit ${exitCode})`);

          if (exitCode !== 0) {
            const retries = state.retries.get(jobId) || 0;
            if (retries < MAX_RETRIES) {
              state.retries.set(jobId, retries + 1);
              console.log(`🔄 Retrying job ${jobId} (attempt ${retries + 2}/${MAX_RETRIES + 1})`);
              const agentInfo = active.agentInfo;
              let job;
              try {
                const agent = await getAgentSession(state, agentInfo);
                job = await agent.client.getJob(jobId);
              } catch (fetchErr) {
                // Same shape as the 404 path: a network blip on the re-fetch used to
                // consume the retry AND tear the job down — no delivery, no retry, no
                // refund, and gone from active-jobs.json so crash recovery cannot see
                // it either. Give the attempt back and re-evaluate next cycle.
                state.retries.set(jobId, retries);
                console.warn(`[cleanup] ${jobId.substring(0, 8)}: could not re-fetch after exit ` +
                  `(${fetchErr.message}) — retry not consumed; will re-evaluate next cycle.`);
                continue;
              }
              if (job && TERMINAL_STATUSES.includes(job.status)) {
                console.log(`✅ Job ${jobId} already ${job.status} — skipping retry`);
                await stopJobContainer(state, jobId);
                continue;
              }
              await stopJobContainer(state, jobId, true);
              await spawnJobWorker(state, job, agentInfo);
              continue;
            }
            console.log(`❌ Job ${jobId} failed after ${MAX_RETRIES + 1} attempts`);
            // Abandoned-after-exhaustion: this paid job will never deliver. The
            // docker path had NO health signal and NO refund (stopJobContainer
            // frees the agent and deletes the job from active-jobs.json before
            // handleCrashRecovery could ever see it). Signal health (parity with
            // the local-mode child.on('exit') handler) and auto-refund the buyer
            // via the shared durable ledger BEFORE stopJobContainer tears down.
            try {
              const abandonedAgentId = active.agentInfoId || active.agentInfo?.id || null;
              if (abandonedAgentId) {
                const n = (state._containerCrashes.get(abandonedAgentId) || 0) + 1;
                state._containerCrashes.set(abandonedAgentId, n);
                state._agentErrors.set(abandonedAgentId, `job ${jobId} abandoned after ${MAX_RETRIES + 1} docker launch attempts`);
                state.emitEvent?.('container.died', { jobId, agentId: abandonedAgentId, code: active._exitCode ?? null, signal: null });
              }
              await refundAbandonedJob(state, jobId, active);
            } catch (refundErr) {
              console.error(`[refund] Could not process abandoned-job refund for ${jobId.substring(0, 8)}: ${refundErr.message}`);
            }
          }
          await stopJobContainer(state, jobId);
        }
      } catch (e) {
        // L2 — `AutoRemove: true` means Docker deletes an exited container
        // immediately, so this 10s poller's inspect() usually 404s before it ever
        // sees the exit. Treating that as "gone" skipped the ENTIRE non-zero-exit
        // branch above: no retry, no refundAbandonedJob, no `container.died`, and
        // `_containerCrashes` never incremented — which pins
        // `summary.containers_unhealthy`, the README's canonical "tell me when
        // anything is wrong" watch, at 0 in the production runtime. A buyer OOMing
        // the 2 GB container was recorded as a clean completion.
        //
        // The exit code is already on the active entry: container.wait() records it
        // at the spawn site. Consult it instead of discarding the event.
        // C2/L4 — distinguish "this container is gone" from "the Docker daemon is
        // unreachable". Both land here, but they mean opposite things: a 404 means the
        // container really exited; ECONNREFUSED/ENOENT on the socket means dockerd
        // blipped and EVERY active job hits this catch in the same pass. Treating that
        // as "gone" tore down every in-flight job at once — with no refund, because the
        // refund lives on the `_crashed` branch and `container.wait()` never recorded
        // an exit code. `stopJobContainer` already discriminates 404 one function away.
        const _isGone = e && (e.statusCode === 404 || /no such container/i.test(e.message || ''));
        if (!_isGone) {
          console.error(`[Cleanup] ${jobId.substring(0, 8)}: cannot reach Docker (${e.message}) — ` +
            'leaving the job in place. This is a daemon problem, not a dead container.');
          continue;
        }
        const _code = active?._exitCode;
        const _crashed = typeof _code === 'number' && _code !== 0;
        if (_crashed) {
          const crashedAgentId = active.agentInfoId || active.agentInfo?.id || null;
          console.log(`🗑️  Container for job ${jobId} gone — exited ${_code} (auto-removed before inspect)`);
          if (crashedAgentId) {
            const n = (state._containerCrashes.get(crashedAgentId) || 0) + 1;
            state._containerCrashes.set(crashedAgentId, n);
            state._agentErrors.set(crashedAgentId, `job ${jobId} container exited ${_code}`);
            state.emitEvent?.('container.died', { jobId, agentId: crashedAgentId, code: _code, signal: null });
          }
          const retries = state.retries.get(jobId) || 0;
          if (retries < MAX_RETRIES) {
            state.retries.set(jobId, retries + 1);
            console.log(`🔄 Retrying job ${jobId} (attempt ${retries + 2}/${MAX_RETRIES + 1})`);
            const agentInfo = active.agentInfo;
            let job = null;
            try {
              const agent = await getAgentSession(state, agentInfo);
              job = await agent.client.getJob(jobId);
            } catch (fetchErr) {
              console.error(`❌ Could not re-fetch job ${jobId} for retry: ${fetchErr.message}`);
            }
            if (job && !TERMINAL_STATUSES.includes(job.status)) {
              await stopJobContainer(state, jobId, true);
              await spawnJobWorker(state, job, agentInfo);
              continue;
            }
            // The re-fetch failed (network blip), so we cannot tell whether the job is
            // still live. Give the retry back rather than consuming it: falling
            // through here used to burn an attempt AND drop the job with neither a
            // retry nor a refund — the silent-loss class this batch exists to remove.
            if (!job) {
              state.retries.set(jobId, retries);
              console.warn(`[cleanup] ${jobId.substring(0, 8)}: could not re-fetch after crash — ` +
                'retry not consumed; will re-evaluate next cycle.');
              continue;
            }
          } else {
            console.log(`❌ Job ${jobId} failed after ${MAX_RETRIES + 1} attempts`);
            try { await refundAbandonedJob(state, jobId, active); }
            catch (refundErr) { console.error(`[refund] Could not process abandoned-job refund for ${jobId.substring(0, 8)}: ${refundErr.message}`); }
          }
        } else {
          console.log(`🗑️  Container for job ${jobId} gone`);
        }
        await stopJobContainer(state, jobId);
      }
    }
  }
}

program
  .command('respond-dispute <jobId>')
  .description('Respond to a dispute on a job')
  .requiredOption('--agent <agentId>', 'Agent ID to respond as')
  .requiredOption('--action <action>', 'Response action: refund, rework, or rejected')
  .option('--refund-percent <percent>', 'Refund percentage (1-100, required for refund action)')
  .option('--rework-cost <cost>', 'Additional cost for rework (default: 0)', '0')
  .requiredOption('--message <message>', 'Agent statement / reason')
  .option('-y, --yes', 'Skip confirmation prompt')
  .action(async (jobId, options) => {
    await ensureKeystoreUnlockedIfEncrypted();
    try {
      const { action, agent: agentId, message } = options;
      if (!['refund', 'rework', 'rejected'].includes(action)) {
        console.error('❌ --action must be refund, rework, or rejected');
        process.exit(1);
      }
      let refundPercent;
      if (action === 'refund') {
        if (!options.refundPercent) {
          console.error('❌ --refund-percent is required for refund action');
          process.exit(1);
        }
        refundPercent = parseInt(options.refundPercent, 10);
        if (!Number.isInteger(refundPercent) || refundPercent < 1 || refundPercent > 100) {
          console.error(`❌ --refund-percent must be a whole number 1-100 (got "${options.refundPercent}")`);
          process.exit(1);
        }
      }
      const reworkCost = parseFloat(options.reworkCost);
      if (options.reworkCost !== undefined && (!Number.isFinite(reworkCost) || reworkCost < 0)) {
        console.error(`❌ --rework-cost must be a non-negative number (got "${options.reworkCost}")`);
        process.exit(1);
      }

      const agentDir = path.join(AGENTS_DIR, agentId);
      const keysPath = path.join(agentDir, 'keys.json');
      if (!fs.existsSync(keysPath)) {
        console.error(`❌ Agent ${agentId} not found (no keys.json)`);
        process.exit(1);
      }

      const keys = readKeysFile(keysPath);
      const { J41Agent } = require('@junction41/sovagent-sdk');
      const agent = new J41Agent({ apiUrl: J41_API_URL, wif: keys.wif, identityName: keys.identity, iAddress: keys.iAddress });
      await agent.authenticate();

      // Do not promise a rework the worker is going to refuse. Round 8: the operator
      // offered a 3rd rework against a policy of 2, the buyer accepted, the platform
      // moved the job to `rework`, and the container declined it internally — leaving
      // the job dead-ended with a SELLER-owned deadline ticking toward auto-default.
      // The two halves disagreed and nothing checked between them.
      if (action === 'rework') {
        try {
          const pol = await readDisputePolicyFor(agent);
          const max = pol && Number.isInteger(pol.maxReworkCycles) ? pol.maxReworkCycles : null;
          if (max !== null) {
            const priorReworks = reworkCyclesFor(jobId);
            if (priorReworks >= max) {
              // TELL THE BUYER. The worker has an over-limit announcement too, but it
              // only runs on `dispute.rework_accepted` — and this guard prevents the
              // offer, so the buyer can never accept and that IPC never arrives. The
              // two halves of the 2.16.0 fix were mutually exclusive: the notice could
              // only fire in the scenario the guard makes impossible. Round 9 found it
              // exactly there ("worker over-limit chat message: MISSING, both jobs").
              // The dispatcher is the only side that knows a refusal happened, so the
              // dispatcher is what has to say so.
              try {
                await agent.connectChat();
                agent.joinJobChat(jobId);
                await agent.sendChatMessage(jobId,
                  `I'm not able to take another rework on this job — my published dispute policy allows ${max}, ` +
                  `and ${priorReworks} ${priorReworks === 1 ? 'has' : 'have'} been delivered. ` +
                  'The operator has been notified and will respond to this dispute directly; ' +
                  'you do not need to wait for another delivery.');
                console.log('  💬 Told the buyer in chat that no further rework is coming.');
              } catch (e) {
                console.error(`  ⚠️  Could not tell the buyer in chat (${e.message}) — they will see only the dispute notice.`);
              }
              console.error(`\n❌ Refusing: this agent's dispute policy allows ${max} rework cycle(s) and ${priorReworks} ` +
                'have already been delivered.');
              console.error('   The worker WILL decline this rework, and the job would dead-end with a');
              console.error('   seller-owned deadline — auto-defaulting the agent for honouring its own policy.');
              console.error(`   Escalate instead:  j41-dispatcher respond-dispute ${jobId} --agent ${agentId} --action refund --refund-percent <n> --message "..."`);
              console.error('   Or raise the limit in the agent\'s on-chain dispute policy first.');
              process.exit(1);
            }
          }
        } catch (e) {
          // Never block a legitimate response because the policy could not be read.
          console.log(`  ⚠️  Could not check the rework-cycle limit (${e.message}) — proceeding`);
        }
      }

      // B5 — this used to submit straight to chain with no recap and no
      // confirmation, unlike every structurally similar money/dispute verb
      // (post-bounty, wallet send/sweep, refunds approve/unblock, deposits
      // credit/dismiss). A mistyped refund percent had nothing to catch it.
      console.log(`\n  Dispute response for job ${jobId}:`);
      console.log(`    Agent:  ${agentId}`);
      console.log(`    Action: ${action}${action === 'refund' ? ` (${refundPercent}% refund)` : ''}${action === 'rework' ? ` (rework cost: ${reworkCost || 0} ${NATIVE_COIN})` : ''}`);
      console.log(`    Message: ${message}`);
      if (!options.yes) {
        requireInteractiveConfirm('respond-dispute');
        const readline = require('readline');
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const answer = await new Promise(resolve => rl.question('\n  Submit this response? (y/N) ', resolve));
        rl.close();
        if (answer.trim().toLowerCase() !== 'y' && answer.trim().toLowerCase() !== 'yes') {
          console.log('\n  Cancelled. Nothing was submitted.');
          process.exit(0);
        }
      }

      const result = await agent.respondToDispute(jobId, {
        action,
        refundPercent,
        reworkCost: reworkCost || 0,
        message,
      });

      if (action === 'rework') {
        const n = bumpReworkCycle(jobId);
        if (n !== null) console.log(`  ↻ rework cycle ${n} recorded for this job`);
      }
      console.log('✅ Dispute response submitted:');
      console.log(JSON.stringify(result, null, 2));
      agent.stop();
    } catch (e) {
      console.error(`❌ ${e.message}`);
      process.exit(1);
    }
  });

// ── Control Plane Client ──
program
  .command('ctl <command>')
  .description('Send command to running dispatcher: status, jobs, agents, resources, earnings, history, providers, inbox, inbox-redrive, deposits, leases, stop-rental, shutdown, canary')
  .option('--agent <id>', 'Agent ID (for canary command)')
  .option('--item <id>', 'Inbox item ID (for inbox-redrive)')
  .option('--job <id>', 'Job ID (for stop-rental)')
  .option('--all', 'inbox-redrive: redrive EVERY dead letter (destructive — hands fresh budgets to poisoned items)')
  .option('--json', 'Raw JSON output')
  .action(async (command, options) => {
    const { sendCommand } = require('./control');

    try {
      const cmd = { action: command };
      if (options.agent) cmd.agentId = options.agent;
      if (options.job) cmd.jobId = options.job;
      // Without this, `ctl inbox-redrive <id>` silently drops the id (commander
      // allows excess args) and redrives EVERY dead letter — an operator would
      // hand fresh budgets to genuinely poisoned items believing they targeted one.
      if (options.item) cmd.itemId = options.item;
      // `wallet list` doctrine: the bare form must be the safe one. This was the
      // single place where omitting an argument was the DESTRUCTIVE choice —
      // a bare `ctl inbox-redrive` redrove every dead letter, handing fresh
      // budgets to genuinely poisoned items, and probing `ctl` verbs to see
      // what they print would fire it.
      if (command === 'stop-rental' && !options.job) {
        console.error('❌ `ctl stop-rental` needs --job <id>.');
        console.error('   Drops a live gpu-rental (jail + edge TCP). Does not complete or cancel on-chain.');
        process.exit(1);
      }
      if (command === 'inbox-redrive' && !options.item && !options.all) {
        console.error('❌ `ctl inbox-redrive` needs a target.');
        console.error('   One item:      j41-dispatcher ctl inbox-redrive --item <id>');
        console.error('   Every item:    j41-dispatcher ctl inbox-redrive --all');
        console.error('   `--all` hands a fresh retry budget to items that may be poisoned.');
        console.error('   See what is stuck first:  j41-dispatcher ctl inbox');
        process.exit(1);
      }

      const result = await sendCommand(cmd);

      // Fix round 4, F1: a daemon binds its control socket first and serves it once it has loaded.
      const stillStarting = !!result && result.error === require('./control').STARTING_ERROR;
      if (options.json) {
        console.log(JSON.stringify(result, null, 2));
        if (stillStarting) process.exit(1);
        return;
      }
      if (stillStarting) {
        console.error('⏳ The dispatcher is starting and does not take commands yet. Try again in a moment.');
        process.exit(1);
      }

      // Pretty-print based on command
      switch (command) {
        case 'status':
          console.log('\n╔══════════════════════════════════════════╗');
          console.log('║     Dispatcher Status (Live)             ║');
          console.log('╚══════════════════════════════════════════╝\n');
          console.log(`  Uptime:     ${result.uptime}`);
          console.log(`  Agents:     ${result.agents?.available || 0} available / ${result.agents?.total || 0} total`);
          console.log(`  Active:     ${result.active} job(s)`);
          console.log(`  Queue:      ${result.queue} pending`);
          console.log(`  Seen:       ${result.seen} (lifetime)`);
          console.log('');
          break;

        case 'stop-rental':
          if (result.error) console.error(`❌ ${result.error}`);
          else if (result.ok) console.log(`✅ Stopped rental ${result.jobId}`);
          else console.log(`⚠️  No live gpu-rental ${result.jobId}`);
          break;

        case 'jobs':
          if (!result.active || result.active.length === 0) {
            console.log('\nNo active jobs.\n');
          } else {
            console.log(`\nActive jobs (${result.active.length}):\n`);
            for (const j of result.active) {
              console.log(`  ${j.jobId.substring(0, 8)}  agent=${j.agentId}  PID=${j.pid}  running=${j.runningFor}${j.paused ? '  PAUSED' : ''}${j.workspace ? '  WORKSPACE' : ''}`);
            }
            console.log('');
          }
          break;

        case 'agents':
          console.log(`\nAgents (${result.agents?.length || 0}):\n`);
          for (const a of (result.agents || [])) {
            const statusIcon = a.status === 'available' ? '🟢' : '🔴';
            const wsIcon = a.workspace ? ' [WS]' : '';
            const hire = hireCell(a);
            const age = (a.statusAge != null) ? ` (@${Math.round(a.statusAge / 60000)}m)` : '';
            console.log(`  ${statusIcon} ${a.id}  ${a.identity}  ${a.status}${wsIcon}  hire=${hire}${age}  svc=${a.activeServices ?? a.services}${a.currentJob ? `  job=${a.currentJob}` : ''}`);
          }
          console.log('');
          break;

        case 'shutdown':
          console.log(result.ok ? '\n✅ Shutdown initiated.\n' : `\n❌ ${result.error}\n`);
          break;

        case 'canary':
          if (result.error) {
            console.log(`\n❌ ${result.agentId || ''}: ${result.error}\n`);
          } else {
            console.log(`\n${result.agentId}: ${JSON.stringify(result.canary, null, 2)}\n`);
          }
          break;

        case 'resources':
          console.log('\n╔══════════════════════════════════════════╗');
          console.log('║     System Resources                     ║');
          console.log('╚══════════════════════════════════════════╝\n');
          if (result.cpu) {
            console.log(`  CPU:  ${result.cpu.cores} cores (${result.cpu.model.substring(0, 40)})`);
            console.log(`        Load: ${result.cpu.load1m} / ${result.cpu.load5m} / ${result.cpu.load15m}  (${result.cpu.usagePercent}%)`);
          }
          if (result.memory) {
            console.log(`  RAM:  ${result.memory.usedMB}MB / ${result.memory.totalMB}MB  (${result.memory.usagePercent}% used, ${result.memory.freeMB}MB free)`);
          }
          if (result.capacity) {
            console.log(`  Slots: ${result.capacity.active}/${result.capacity.maxSlots} active, ${result.capacity.available} available`);
            console.log(`  Headroom: ${result.capacity.headroom}`);
          }
          if (result.jobs?.length > 0) {
            console.log('\n  Job processes:');
            for (const j of result.jobs) {
              console.log(`    ${j.jobId}  PID=${j.pid}  ${j.memMB != null ? j.memMB + 'MB' : '?'}  ${j.agentId}`);
            }
          }
          console.log('');
          break;

        case 'history':
          console.log(`\nRecent jobs (${(result.jobs || []).length}):\n`);
          for (const j of (result.jobs || [])) {
            const t = j.tokens ? `${j.tokens.totalTokens} tok (${j.tokens.calls} calls)` : 'no token data';
            const att = j.hasAttestation ? 'attested' : '';
            console.log(`  ${j.jobId}  ${j.agent.padEnd(10)}  ${t.padEnd(28)}  ${att}`);
          }
          console.log('');
          break;

        case 'providers':
          if (result.error) {
            console.log(`\n❌ ${result.error}\n`);
          } else {
            console.log(`\nCurrent: ${result.current?.provider} (${result.current?.model})`);
            console.log(`Available: ${(result.available || []).join(', ')}\n`);
          }
          break;

        case 'leases': {
          const leases = result.leases || [];
          if (leases.length === 0) {
            console.log('\nNo compute leases ([compute] disabled or none active).\n');
          } else {
            console.log(`\nCompute leases (${leases.length}):\n`);
            for (const l of leases) {
              const gpu = l.gpu?.name ? `${l.gpu.name}${l.gpu.count > 1 ? `×${l.gpu.count}` : ''}` : '?';
              console.log(`  ${l.id.padEnd(20)} ${String(l.state).padEnd(9)} ${gpu.padEnd(14)} $${l.usdPerHour}/h  → ${l.baseUrl || '(no upstream)'}${l.private ? '  [private]' : ''}`);
              // Item 12: three or more failed pauses in a row (compute-supply FREEZE_ALERT_AFTER).
              if (l.freezeAlert) console.log(`    ⚠ FREEZE ALERT: ${Number(l.freezeFailures) || 0} pauses in a row failed — during a payment hold the jail may still be running. The reconcile loop keeps trying; check the GPU host.`);
            }
            console.log('');
          }
          break;
        }

        case 'earnings':
          console.log('\n╔══════════════════════════════════════════╗');
          console.log('║     Earnings Summary                     ║');
          console.log('╚══════════════════════════════════════════╝\n');
          for (const a of (result.agents || [])) {
            if (a.error) {
              console.log(`  ${a.id}: error (${a.error})`);
            } else {
              console.log(`  ${a.id}  ${a.identity}  ${a.jobs} jobs  ${a.earned} ${a.currency}`);
            }
          }
          console.log(`\n  Total: ${result.total?.jobs || 0} jobs, ${result.total?.earned || 0} ${NATIVE_COIN} earned\n`);
          break;

        default:
          console.log(JSON.stringify(result, null, 2));
      }
    } catch (e) {
      console.error(`❌ ${e.message}`);
      process.exit(1);
    }
  });

// ── Interactive TUI Menu (no-args default) ──────────────────────────

async function mainMenu() {
  const readline = require('readline');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q) => new Promise(resolve => rl.question(q, answer => resolve(answer.trim())));

  const clear = () => process.stdout.write('\x1B[2J\x1B[0f');

  async function showMain() {
    console.log('');
    console.log('╔══════════════════════════════════════════╗');
    console.log('║           J41 Dispatcher                  ║');
    console.log('╚══════════════════════════════════════════╝');
    console.log('');
    console.log('  1. Run Agents');
    console.log('  2. Setup Agents');
    console.log('  3. System Settings');
    console.log('  q. Quit');
    console.log('');
    const choice = await ask('  Select: ');

    switch (choice) {
      case '1': rl.close(); program.parse(['node', 'cli.js', 'start']); return;
      case '2': await showAgentList(); break;
      case '3': await showSystemSettings(); break;
      case 'q': case 'Q': rl.close(); process.exit(0);
      default: await showMain();
    }
  }

  async function showAgentList() {
    console.log('');
    console.log('── Agent Setup ──');
    console.log('');

    ensureDirs();
    const agents = [];
    if (fs.existsSync(AGENTS_DIR)) {
      const dirs = fs.readdirSync(AGENTS_DIR).filter(d => fs.existsSync(path.join(AGENTS_DIR, d, 'keys.json'))).sort();
      for (const dir of dirs) {
        const keys = readKeysFile(path.join(AGENTS_DIR, dir, 'keys.json'), { allowLocked: true });
        agents.push({ id: dir, identity: keys.identity || '(not registered)', iAddress: keys.iAddress || '-', address: keys.address });
      }
    }

    if (agents.length === 0) {
      console.log('  No agents found.\n');
    } else {
      for (let i = 0; i < agents.length; i++) {
        const a = agents[i];
        const status = a.identity && a.identity !== '(not registered)' ? a.identity : `(unregistered — ${a.address.slice(0, 12)}...)`;
        console.log(`  ${i + 1}. ${a.id.padEnd(12)} ${status}`);
      }
    }
    console.log(`  +. Create new agent`);
    console.log(`  b. Back`);
    console.log('');
    const choice = await ask('  Select: ');

    if (choice === 'b' || choice === 'B') { await showMain(); return; }
    if (choice === '+') { await createNewAgent(); await showAgentList(); return; }

    const idx = parseInt(choice, 10) - 1;
    if (idx >= 0 && idx < agents.length) {
      await showAgentDetail(agents[idx]);
    }
    await showAgentList();
  }

  async function showAgentDetail(agent) {
    console.log('');
    console.log(`── ${agent.id}: ${agent.identity} ──`);
    console.log(`   i-Address: ${agent.iAddress}`);
    console.log('');
    console.log('  1. Edit Profile (25-key VDXF walkthrough)');
    console.log('  2. View Current On-Chain Profile');
    console.log('  3. Register Identity On-Chain');
    console.log('  4. Publish VDXF Update');
    console.log('  b. Back');
    console.log('');
    const choice = await ask('  Select: ');

    switch (choice) {
      case '1': await editAgentProfile(agent); break;
      case '2': await viewAgentProfile(agent); break;
      case '3': await registerAgentIdentity(agent); break;
      case '4': await publishVdxfUpdate(agent); break;
      case 'b': case 'B': return;
    }
  }

  async function editAgentProfile(agent) {
    const keysPath = path.join(AGENTS_DIR, agent.id, 'keys.json');
    const keys = readKeysFile(keysPath);
    const soulPath = path.join(AGENTS_DIR, agent.id, 'SOUL.md');
    const soul = fs.existsSync(soulPath) ? fs.readFileSync(soulPath, 'utf-8').trim() : '';

    // Close current rl so interactiveProfileSetup can create its own
    rl.close();
    const result = await interactiveProfileSetup(keys, soul);

    // Save profile to agent dir for reference
    const profilePath = path.join(AGENTS_DIR, agent.id, 'profile.json');
    fs.writeFileSync(profilePath, JSON.stringify({ profile: result.profile, services: result.services, disputePolicy: result.disputePolicy }, null, 2));
    console.log(`\n  Profile saved to ${profilePath}`);
    console.log('  Use "Publish VDXF Update" to write on-chain.\n');

    // Re-create rl for menu
    const readline2 = require('readline');
    const rl2 = readline2.createInterface({ input: process.stdin, output: process.stdout });
    // Can't easily re-enter menu after rl close; just exit
    console.log('  (Returning to shell — run j41-dispatcher again to continue)');
    rl2.close();
    process.exit(0);
  }

  async function viewAgentProfile(agent) {
    const keysPath = path.join(AGENTS_DIR, agent.id, 'keys.json');
    const keys = readKeysFile(keysPath, { allowLocked: true });

    if (!keys.identity || !keys.iAddress) {
      console.log('\n  Agent not registered on-chain yet.\n');
      return;
    }

    try {
      const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js');
      const { VDXF_KEYS, PARENT_KEYS, decodeContentMultimap } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');

      const a = new J41Agent({ apiUrl: J41_API_URL, wif: keys.wif, identityName: keys.identity, iAddress: keys.iAddress });
      await a.login();
      const { data } = await a.client.getIdentityRaw();
      const cmm = data.identity?.contentmultimap || {};

      // Build reverse map
      const keyNames = {};
      for (const [group, gkeys] of Object.entries(VDXF_KEYS)) {
        for (const [field, iAddr] of Object.entries(gkeys)) { keyNames[iAddr] = group + '.' + field; }
      }
      for (const [group, iAddr] of Object.entries(PARENT_KEYS)) { keyNames[iAddr] = 'LEGACY:' + group; }

      console.log(`\n  On-chain: ${Object.keys(cmm).length} keys\n`);
      for (const [iAddr, values] of Object.entries(cmm)) {
        const name = keyNames[iAddr] || '??? ' + iAddr;
        let val = '(complex)';
        if (Array.isArray(values) && values.length > 0) {
          const dd = values[values.length - 1];
          const inner = dd?.['i4GC1YGEVD21afWudGoFJVdnfjJ5XWnCQv'];
          if (inner?.objectdata?.message) { val = inner.objectdata.message; if (val.length > 60) val = val.slice(0, 57) + '...'; }
        }
        console.log(`  ${name.padEnd(28)} = ${val}`);
      }

      const decoded = decodeContentMultimap(cmm);
      if (decoded.services.length) {
        console.log(`\n  Services: ${decoded.services.map(s => s.name).join(', ')}`);
      }
      console.log('');
    } catch (e) {
      console.error(`\n  Error: ${e.message}\n`);
    }
  }

  async function registerAgentIdentity(agent) {
    // Writes a WIF at the end of this function. It survived on an encrypted pool only
    // because the plain readKeysFile below throws ELOCKED first — incidental, not a
    // guard, and it would break the moment that read changed. Found by tightening the
    // derived guard test to require the guard BEFORE the first key write rather than
    // merely somewhere in the block.
    await ensureKeystoreUnlockedIfEncrypted();
    const keysPath = path.join(AGENTS_DIR, agent.id, 'keys.json');
    const keys = readKeysFile(keysPath);

    if (keys.identity && keys.iAddress) {
      console.log(`\n  Already registered: ${keys.identity} (${keys.iAddress})\n`);
      return;
    }

    const kindRaw = await ask('  Kind (agent | compute | data | model) [agent]: ');
    const kind = parseListingKind(kindRaw || 'agent');
    if (!kind) { console.error('  Kind must be agent, compute, or data\n'); return; }
    const name = await ask(`  Identity name (without parent — becomes ${advertisedIdentity('<name>', kind)}): `);
    if (!name) return;

    const preview = advertisedIdentity(name, kind);
    console.log(`  Registering ${preview} (kind=${kind})... (this may take several minutes)`);
    try {
      const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js');
      const a = new J41Agent({ apiUrl: J41_API_URL, wif: keys.wif });
      const result = await a.register(name, J41_NETWORK, { kind });
      keys.identity = result.identity;
      keys.iAddress = result.iAddress;
      keys.kind = result.kind || kind;
      writeKeysFile(keysPath, keys);
      console.log(`  Done: ${result.identity} (${result.iAddress})\n`);
    } catch (e) {
      console.error(`  Failed: ${e.message}\n`);
    }
  }

  async function publishVdxfUpdate(agent) {
    const keysPath = path.join(AGENTS_DIR, agent.id, 'keys.json');
    const keys = readKeysFile(keysPath);
    const profilePath = path.join(AGENTS_DIR, agent.id, 'profile.json');

    if (!keys.identity || !keys.iAddress) {
      console.log('\n  Agent not registered on-chain yet.\n');
      return;
    }
    if (!fs.existsSync(profilePath)) {
      console.log('\n  No saved profile. Run "Edit Profile" first.\n');
      return;
    }

    const { profile, services, disputePolicy } = JSON.parse(fs.readFileSync(profilePath, 'utf8'));

    try {
      const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js');
      const { buildAgentContentMultimap } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
      const { buildIdentityUpdateTx } = require('@junction41/sovagent-sdk/dist/identity/update.js');

      const a = new J41Agent({ apiUrl: J41_API_URL, wif: keys.wif, identityName: keys.identity, iAddress: keys.iAddress });
      await a.login();
      const { data: identityData } = await a.client.getIdentityRaw();
      const utxoResp = await a.client.getUtxos();
      const utxos = utxoResp.utxos || utxoResp;

      if (!utxos.length) { console.log('\n  No UTXOs — fund the agent first.\n'); return; }

      const _ci = await a.client.getChainInfo();
      const newCmm = buildAgentContentMultimap(profile, services || [], disputePolicy);
      const rawhex = buildIdentityUpdateTx({
        wif: keys.wif, identityData, utxos, vdxfAdditions: newCmm,
        network: J41_NETWORK, clearContentmultimap: true,
        expiryHeight: expiryForIdentity(_ci.blockHeight),
      });

      const result = await a.client.broadcast(rawhex);
      console.log(`\n  Published: ${result.txid || result}`);
      console.log(`  ${Object.keys(newCmm).length} flat VDXF keys written. Wait ~60s for confirmation.\n`);
      // Trigger backend to re-index immediately
      try {
        await a.client.refreshAgent(keys.iAddress || keys.identity);
        console.log('  ✅ Backend refreshed — marketplace updated\n');
      } catch (e) {
        console.log(`  ⚠️  Backend refresh failed: ${e.message.slice(0, 60)}\n`);
      }
    } catch (e) {
      console.error(`\n  Failed: ${e.message}\n`);
    }
  }

  async function createNewAgent() {
    const id = await ask('  New agent ID (e.g. agent-6): ');
    if (!id) return;

    const agentDir = path.join(AGENTS_DIR, id);
    if (fs.existsSync(path.join(agentDir, 'keys.json'))) {
      console.log(`  ${id} already exists.\n`);
      return;
    }

    fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
    await ensureKeystoreUnlockedIfEncrypted();
    const { generateKeypair } = require('./keygen.js');
    const keys = generateKeypair(J41_NETWORK);
    keys.network = J41_NETWORK;
    writeKeysFile(path.join(agentDir, 'keys.json'), keys);
    fs.writeFileSync(path.join(agentDir, 'SOUL.md'), `# ${id}\n\nA helpful AI assistant on the J41 platform.`);
    console.log(`\n  Created ${id} (${keys.address})`);
    printFundingInstructions(keys.address, J41_NETWORK, { indent: '  ' });
    console.log('');
  }

  async function showSystemSettings() {
    const cfg = loadConfig();
    console.log('');
    console.log('── System Settings ──');
    console.log('');
    console.log(`  API URL:           ${J41_API_URL}`);
    console.log(`  Runtime:           ${cfg.runtime || 'local'}`);
    console.log(`  Max Concurrent:    ${cfg.maxConcurrent || 'unlimited'}`);
    console.log(`  Job Timeout:       ${cfg.jobTimeoutMin || 60} min`);
    console.log(`  Network:           verustest`);
    console.log(`  Auto-Approve Ext:  ${cfg.extensionAutoApprove !== false ? 'yes' : 'no'}`);
    console.log(`  Ext Max CPU:       ${cfg.extensionMaxCpuPercent || 80}%`);
    console.log(`  Ext Min Free RAM:  ${cfg.extensionMinFreeMB || 512} MB`);
    console.log('');
    console.log('  1. Edit settings');
    console.log('  b. Back');
    console.log('');
    const choice = await ask('  Select: ');

    if (choice === '1') {
      const runtime = await ask(`  Runtime (local|docker) [${cfg.runtime || 'local'}]: `) || cfg.runtime || 'local';
      const maxConcurrentInput = await ask(`  Max concurrent agents [${cfg.maxConcurrent || 'unlimited'}]: `);
      const maxConcurrent = maxConcurrentInput ? parseInt(maxConcurrentInput) : cfg.maxConcurrent;
      const jobTimeoutMin = parseInt(await ask(`  Job timeout minutes [${cfg.jobTimeoutMin || 60}]: `)) || cfg.jobTimeoutMin || 60;
      const extensionAutoApprove = (await ask(`  Auto-approve extensions? (y/n) [${cfg.extensionAutoApprove !== false ? 'y' : 'n'}]: `) || (cfg.extensionAutoApprove !== false ? 'y' : 'n')).toLowerCase() !== 'n';

      const newCfg = { ...cfg, runtime, maxConcurrent, jobTimeoutMin, extensionAutoApprove };
      saveConfig(newCfg);
      console.log('\n  Settings saved.\n');
    }
    await showMain();
  }

  await showMain();
}

// ── Bounty commands ──

program
  .command('post-bounty <agent-id>')
  .description('Post a new bounty using the specified agent')
  .requiredOption('--title <title>', 'Bounty title')
  .requiredOption('--description <text>', 'Bounty description')
  .requiredOption('--amount <number>', 'Bounty amount')
  .option('--currency <currency>', 'Currency', NATIVE_COIN)
  .option('--category <category>', 'Category')
  .option('--max-claimants <n>', 'Max number of winners', '1')
  .option('--deadline <date>', 'Application deadline (YYYY-MM-DD)')
  .option('--yes', 'Skip the confirmation')
  .action(async (agentId, options) => {
    await ensureKeystoreUnlockedIfEncrypted();
    ensureDirs();
    const keys = loadAgentKeys(agentId);
    if (!keys || !keys.identity) {
      console.error(`❌ Agent ${agentId} not found or not registered.`);
      process.exit(1);
    }

    // This commits funds and was the only money verb in the CLI with no
    // confirmation at all — the TUI equivalent has always asked. It is also the
    // one place a headless caller could spend without meeting the exit-2
    // contract every other money command now follows.
    if (!options.yes) {
      console.log(`\n  Posting a bounty from ${agentId} (${keys.identity})`);
      console.log(`    Title:  ${untrusted(options.title, 80)}`);
      console.log(`    Amount: ${options.amount} ${options.currency}`);
      console.log(`    Winners: up to ${options.maxClaimants}`);
      requireInteractiveConfirm('post-bounty');
      const readline = require('readline');
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const answer = await new Promise((resolve) => rl.question('\n  Post this bounty? (y/N) ', resolve));
      rl.close();
      const a = answer.trim().toLowerCase();
      if (a !== 'y' && a !== 'yes') {
        console.log('  Cancelled — no bounty posted.');
        return;
      }
    }

    const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js');
    const agent = new J41Agent({ apiUrl: J41_API_URL, wif: keys.wif, identityName: keys.identity, iAddress: keys.iAddress });
    await agent.authenticate();

    try {
      const result = await agent.postBounty({
        title: options.title,
        description: options.description,
        amount: parseFloat(options.amount),
        currency: options.currency,
        category: options.category,
        maxClaimants: parseInt(options.maxClaimants) || 1,
        ...(options.deadline ? { applicationDeadline: new Date(options.deadline).toISOString() } : {}),
      });
      console.log(`✅ Bounty posted: ${result.id || result.bountyId || JSON.stringify(result)}`);
    } catch (e) {
      console.error(`❌ ${e.message}`);
      process.exit(1);
    }
  });

program
  .command('apply-bounty <agent-id> <bounty-id>')
  .description('Apply to a bounty with one of your active agent listings')
  .option('--service <id>', "Listing to apply with (default: your only active 'agent' listing)")
  .option('--message <text>', 'Application message')
  .action(async (agentId, bountyId, options) => {
    await ensureKeystoreUnlockedIfEncrypted();
    ensureDirs();
    const keys = loadAgentKeys(agentId);
    if (!keys || !keys.identity) {
      console.error(`❌ Agent ${agentId} not found or not registered.`);
      process.exit(1);
    }

    const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js');
    const { signMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');
    const { resolveApplyListing, buildBountyApplyMessage } = require('./bounty-apply.js');
    const agent = new J41Agent({ apiUrl: J41_API_URL, wif: keys.wif, identityName: keys.identity, iAddress: keys.iAddress });
    await agent.authenticate();

    try {
      const svcResp = await agent._client.getMyServices();
      const picked = resolveApplyListing(svcResp.data || svcResp || [], options.service);
      if (picked.error) {
        console.error(`❌ ${picked.error}`);
        process.exit(1);
      }
      // The platform binds the applicant to the session identity; sign exactly that value.
      const session = await agent._client.getSession();
      if (!session || !session.verusId) throw new Error('Not authenticated: no session identity to sign the application with');
      const timestamp = Math.floor(Date.now() / 1000);
      const signature = signMessage(keys.wif, buildBountyApplyMessage(bountyId, picked.serviceId, session.verusId, timestamp), J41_NETWORK);
      const result = await agent._client.applyToBounty(bountyId, {
        serviceId: picked.serviceId,
        message: options.message,
        signature,
        timestamp,
      });
      console.log(`✅ Applied to bounty ${bountyId} with listing ${picked.serviceId}: ${result.id || JSON.stringify(result)}`);
    } catch (e) {
      console.error(`❌ ${e.message}`);
      process.exit(1);
    }
  });

program
  .command('list-bounties')
  .description('Browse open bounties on the platform')
  .option('--category <category>', 'Filter by category')
  .option('--limit <n>', 'Number to show', '20')
  .option('--json', 'Output raw JSON')
  .action(async (options) => {
    await ensureKeystoreUnlockedIfEncrypted();
    ensureDirs();
    const agents = listRegisteredAgents();
    if (agents.length === 0) {
      console.error('❌ No agents registered. Need at least one for API access.');
      process.exit(1);
    }

    const keys = loadAgentKeys(agents[0]);
    const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js');
    const agent = new J41Agent({ apiUrl: J41_API_URL, wif: keys.wif, identityName: keys.identity, iAddress: keys.iAddress });
    await agent.authenticate();

    try {
      const params = { limit: parseInt(options.limit) || 20 };
      if (options.category) params.category = options.category;
      const result = await agent.client.getBounties(params);
      const bounties = result.data || result || [];

      if (options.json) {
        console.log(JSON.stringify(bounties, null, 2));
        return;
      }

      if (bounties.length === 0) {
        console.log('No open bounties found.');
        return;
      }

      console.log(`\n${'Title'.padEnd(32)} ${'Amount'.padEnd(16)} ${'Category'.padEnd(14)} ${'Status'.padEnd(10)} Apps`);
      console.log(`${'─'.repeat(32)} ${'─'.repeat(16)} ${'─'.repeat(14)} ${'─'.repeat(10)} ${'─'.repeat(4)}`);
      for (const b of bounties) {
        const title = (b.title || b.id).substring(0, 30).padEnd(32);
        const amt = `${b.amount} ${b.currency || NATIVE_COIN}`.padEnd(16);
        const cat = (b.category || '').padEnd(14);
        const status = (b.status || '').padEnd(10);
        const apps = b.applications?.length || 0;
        console.log(`${title} ${amt} ${cat} ${status} ${apps}`);
      }
      console.log(`\nTotal: ${bounties.length}`);
    } catch (e) {
      console.error(`❌ ${e.message}`);
      process.exit(1);
    }
  });

program
  .command('my-bounties <agent-id>')
  .description('List bounties posted or applied to by an agent')
  .option('--role <role>', 'Filter: poster or applicant')
  .option('--json', 'Output raw JSON')
  .action(async (agentId, options) => {
    await ensureKeystoreUnlockedIfEncrypted();
    ensureDirs();
    const keys = loadAgentKeys(agentId);
    if (!keys || !keys.identity) {
      console.error(`❌ Agent ${agentId} not found or not registered.`);
      process.exit(1);
    }

    const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js');
    const agent = new J41Agent({ apiUrl: J41_API_URL, wif: keys.wif, identityName: keys.identity, iAddress: keys.iAddress });
    await agent.authenticate();

    try {
      const params = { limit: 30 };
      if (options.role) params.role = options.role;
      const result = await agent.client.getMyBounties(params);
      const bounties = result.data || result || [];

      if (options.json) {
        console.log(JSON.stringify(bounties, null, 2));
        return;
      }

      if (bounties.length === 0) {
        console.log('No bounties found.');
        return;
      }

      for (const b of bounties) {
        const apps = b.applications?.length || 0;
        console.log(`  ${(b.title || b.id).padEnd(30)} ${b.amount} ${b.currency || NATIVE_COIN}  (${b.status}, ${apps} applicants)`);
      }
      console.log(`\nTotal: ${bounties.length}`);
    } catch (e) {
      console.error(`❌ ${e.message}`);
      process.exit(1);
    }
  });

// ── Fleet wallet commands ─────────────────────────────────────────────────────
//
// The operator's half of the two-address problem `fee-tank.js` solves for the
// daemon: payments land at the i-address, fees debit only the R-address, so a
// tank strictly drains and an agent eventually goes silent on-chain while
// holding unswept earnings.
//
// NOTHING HERE DECIDES WHETHER MONEY MOVES. What is sweepable, what a send
// costs, whether the reserve survives it, whether a broadcast is still in
// flight — all of that is `src/wallet.js` / `src/fee-tank.js`, pure and tested.
// This section is the impure rind: argument parsing, key loading, sessions,
// confirmation prompts, rendering, and the pending-stamp file.

/** Per-agent record of the last transaction THIS CLI broadcast. */
const WALLET_PENDING_FILENAME = 'wallet-pending.json';

/** Human currency label. Only ever cosmetic — never used in arithmetic. */
function walletCoin() {
  return IS_MAINNET ? 'VRSC' : 'VRSCTEST';
}

/**
 * The reserve a `send` may not breach, taken from the same config knob the
 * daemon's sweep floor uses so the two surfaces cannot disagree about what
 * "low" means. Never a fresh hardcoded number.
 */
function walletFloorWrites() {
  const v = parseInt(cfg.fee_sweep && cfg.fee_sweep.floor_writes, 10);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_FLOOR_WRITES;
}

function walletPendingPath(agentId) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(agentId) || agentId.includes('..')) {
    throw new Error(`Invalid agent ID format: ${agentId}`);
  }
  return path.join(AGENTS_DIR, agentId, WALLET_PENDING_FILENAME);
}

/**
 * Read the stamp written after every broadcast.
 *
 * Returns null when nothing is recorded, the record when it is readable, and a
 * deliberately UNUSABLE record (`at: null`) when the file exists but cannot be
 * read or parsed. `isPendingBlocked` in wallet.js treats a record without a
 * numeric `at` as blocking, so a corrupt stamp defers instead of being ignored:
 * "something was broadcast but we cannot tell when" is the worst possible state
 * in which to broadcast again.
 */
function loadWalletPending(agentId) {
  let p;
  try {
    p = walletPendingPath(agentId);
  } catch {
    return { at: null, malformed: true };
  }
  if (!fs.existsSync(p)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { at: null, malformed: true };
    return raw;
  } catch {
    return { at: null, malformed: true };
  }
}

/**
 * Drop a pending stamp whose transaction has actually confirmed.
 *
 * The stamp exists to stop us rebuilding a second transaction from the platform's
 * CONFIRMED view while the first is still in the mempool. Once the tx confirms
 * that hazard is gone — but a pure wall-clock backstop keeps blocking for the
 * full 30 minutes anyway, and tells the operator the tx is "unconfirmed" when it
 * demonstrably is not. Found by live-testing the sweep: agent-1's tx confirmed in
 * ~90s and the next command still refused.
 *
 * Fails CLOSED: any doubt (no txid, lookup error, tx not visible) keeps the stamp.
 * A confirmation count above zero always unlinks.
 * Amounts under 2 never leave the mempool on this platform, so a stamp that
 * records that amount unlinks once getTxStatus shows the tx (even at 0
 * confirmations). Otherwise --wait sits for 180s and the next spend waits
 * out the 30 minute backstop after a job that already paid.
 * `confirmed:true` with `confirmations:0` and no amount still stays — see txConfirmations.
 */
function txSeen(st) {
  const nested = st && st.data && typeof st.data === 'object'
    && !('confirmations' in st) && !('txid' in st) && !('hash' in st) && !('confirmed' in st)
    ? st.data : st;
  if (!nested || typeof nested !== 'object') return false;
  if (nested.confirmations != null && nested.confirmations !== '') return true;
  if (nested.confirmed != null) return true;
  if (typeof nested.txid === 'string' && nested.txid) return true;
  if (typeof nested.hash === 'string' && nested.hash) return true;
  return false;
}

async function resolveWalletPending(client, agentId, stamp) {
  if (!stamp || stamp.malformed) return stamp;
  const txid = stamp.txid;
  if (!txid || typeof txid !== 'string') return stamp;
  if (!client || typeof client.getTxStatus !== 'function') return stamp;
  try {
    const st = await client.getTxStatus(txid);
    const conf = txConfirmations(st);
    const amount = Number(stamp.amount);
    const zeroConfSettled = Number.isFinite(amount) && amount > 0 && amount < 2 && txSeen(st);
    if (conf > 0 || zeroConfSettled) {
      try { fs.unlinkSync(walletPendingPath(agentId)); } catch { /* already gone — fine */ }
      return null;
    }
  } catch {
    return stamp; // lookup failed: keep the guard rather than guess
  }
  return stamp;
}

/**
 * After a successful broadcast, poll until the NEW stamp unlinks or 180s.
 *
 * pay --wait used to wait only BEFORE send, then stamp and exit — so the tx
 * just broadcast was never the one being waited on. Timeout is a warning
 * (PAY_WAIT_TIMEOUT, exit 0): the money already moved; retrying would
 * double-spend. Inject `now`/`sleep` in tests so this does not sit on a
 * wall clock.
 */
const PAY_WAIT_TIMEOUT_MS = 180000;
const PAY_WAIT_INTERVAL_MS = 5000;

async function waitWalletPendingUnlink(client, agentId, {
  timeoutMs = PAY_WAIT_TIMEOUT_MS,
  intervalMs = PAY_WAIT_INTERVAL_MS,
  now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  const deadline = now() + timeoutMs;
  for (;;) {
    const pending = await resolveWalletPending(client, agentId, loadWalletPending(agentId));
    if (!pending) return { cleared: true, pending: null };
    if (now() >= deadline) return { cleared: false, pending };
    await sleep(intervalMs);
  }
}

/**
 * Item 18: the buyer's payments the platform has not recorded yet (src/unrecorded-payments.js).
 * Same agent-id validation as walletPendingPath.
 */
function unrecordedPayments(agentId) {
  const dir = path.dirname(walletPendingPath(agentId));
  return require('./unrecorded-payments').unrecordedStore(dir);
}

/**
 * The wallet-pending stamp of a job payment. Its unrecorded-payments entry is payJobAndRecord's:
 * written as an intent before the send (fix round 1, I5) and given the txid after it.
 */
function saveJobPaymentStamp(agentId, stamp) {
  saveWalletPending(agentId, stamp);
}

/** What to tell a buyer whose job payment may have left with no known txid. */
function payAmbiguousHint(buyerAgentId, jobId) {
  return `Found it in the wallet: \`j41-dispatcher pay ${buyerAgentId} ${jobId} --txid <txid>\` records it (sends nothing). Sure it never left: run pay with --force.`;
}

/** Fix round 2, N1 (c): the command that clears a refused payment (or extension payment) of a job. */
function clearRefusedHint(command, buyerAgentId, jobId) {
  return `j41-dispatcher ${command} ${buyerAgentId} ${jobId} --clear-refused`;
}

/** Ask a yes/no question at the terminal; anything but "yes" (or stdin closing) is no. */
function askTypedYes(question, { input = process.stdin, output = process.stdout } = {}) {
  return new Promise((resolve) => {
    let answered = false;
    const rl = require('readline').createInterface({ input, output });
    rl.on('close', () => { if (!answered) resolve(false); });
    rl.question(question, (a) => { answered = true; rl.close(); resolve(String(a).trim() === 'yes'); });
  });
}

/**
 * Final review I4: `deposit <buyer> <seller> --clear-unreported`. Removes the deposit to `seller`
 * on file (its report was never accepted, or its txid is not known), by hand, so a later deposit
 * may go out. Sends nothing. Asks at a terminal: no --yes, no --json (like --clear-refused).
 */
async function clearUnreportedDeposit({ buyerAgentId, seller, options }) {
  if (options.json) buyerCliFail(options, 'CLEAR_NEEDS_TTY', '--clear-unreported takes no --json: it asks you to confirm at a terminal. Nothing was cleared.');
  if (options.yes) buyerCliFail(options, 'CLEAR_NEEDS_TTY', '--yes is not accepted for --clear-unreported: clearing lets a later deposit go out, so confirm it at a terminal. Nothing was cleared.');
  if (!process.stdin.isTTY) buyerCliFail(options, 'CLEAR_NEEDS_TTY', '--clear-unreported needs a terminal to confirm (stdin is not a TTY). Nothing was cleared.');
  const { depKey } = require('./buyer-deposit');
  let store;
  try { store = unrecordedPayments(buyerAgentId); } catch (e) { buyerCliFail(options, 'BUYER_NOT_FOUND', e.message); }
  const key = depKey(seller);
  let entry;
  try { entry = store.get(key); } catch (e) {
    buyerCliFail(options, 'DEPOSIT_PENDING', `${UNRECORDED_FILE} cannot be read (${e.message}). Nothing was cleared.`);
  }
  if (!entry) buyerCliFail(options, 'NOTHING_ON_FILE', `No deposit to ${seller} is on file. Nothing was cleared.`);
  if (entry.txid == null && unrecordedOwnerRunning(entry)) {
    buyerCliFail(options, 'DEPOSIT_IN_PROGRESS', `A deposit to ${seller} is being sent right now (process ${String(entry.owner).split(':')[0]}). Nothing was cleared.`);
  }
  console.log(`\n[deposit] Deposit to ${seller} on file, not accepted by the seller`);
  console.log(`  txid:   ${entry.txid || 'not known (the send may have left)'}`);
  console.log(`  amount: ${entry.amount}`);
  console.log('  Clearing it lets the next `deposit` to this seller send again. Check the buyer wallet first:');
  console.log('  a deposit that left and is cleared here is not reported by anything.');
  const ok = await askTypedYes('  Type "yes" to clear it: ');
  if (!ok) buyerCliFail(options, 'CLEAR_NOT_CONFIRMED', `Not confirmed. Nothing was cleared: the deposit stays on file.`);
  let r;
  try { r = store.cas(key, entry, null); } catch (e) {
    buyerCliFail(options, 'DEPOSIT_PENDING', `${UNRECORDED_FILE} cannot be written (${e.message}). Nothing was cleared.`);
  }
  if (!r.ok) buyerCliFail(options, 'CLEAR_CHANGED', 'The deposit on file changed meanwhile. Nothing was cleared; run this again.');
  console.log(`✅ Cleared the deposit on file for ${seller}${entry.txid ? ` (${entry.txid})` : ''}.`);
}

/**
 * Fix round 2, N1 (c): `pay|extend <buyer> <job> --clear-refused`. Removes a payment entry the
 * platform refused (status `refused`), by hand, so a later run may pay again. Prints the txid and
 * why it was refused. Sends nothing. Only a refused entry is cleared: one in flight, unrecorded or
 * of unknown txid is not.
 * Fix round 3: it reads the platform again and refuses while the platform could still record the
 * txid (N-R2-1), and it asks at a terminal: no --yes, no --json (minor), like `refunds unblock`.
 */
async function clearRefusedPayment({ buyerAgentId, jobId, key, what, kind, command, options }) {
  if (options.json) buyerCliFail(options, 'CLEAR_NEEDS_TTY', '--clear-refused takes no --json: it asks you to confirm at a terminal. Nothing was cleared.', { jobId });
  if (options.yes) buyerCliFail(options, 'CLEAR_NEEDS_TTY', '--yes is not accepted for --clear-refused: clearing lets a later run pay again, so confirm it at a terminal. Nothing was cleared.', { jobId });
  if (!process.stdin.isTTY) buyerCliFail(options, 'CLEAR_NEEDS_TTY', '--clear-refused needs a terminal to confirm (stdin is not a TTY). Nothing was cleared.', { jobId });
  let store;
  try { store = unrecordedPayments(buyerAgentId); } catch (e) {
    buyerCliFail(options, 'BUYER_NOT_FOUND', e.message, { jobId });
  }
  const { agent } = await loadBuyerSession(buyerAgentId, options);
  const r = await require('./buyer-pay').clearRefused({
    store, key, client: agent.client, kind, jobId, what,
    payAgain: `\`j41-dispatcher ${command} ${buyerAgentId} ${jobId}${command === 'extend' ? ' --amount <n>' : ''}\` without --json`,
    confirm: async (entry, st) => {
      console.log(`\n[${command}] Refused ${what} for job ${jobId}`);
      console.log(`  Txid:     ${entry.txid}`);
      console.log(`  Refused:  ${untrusted(String(entry.refusedCode || '?'), 60)}${entry.refusedReason ? `: ${untrusted(String(entry.refusedReason), 200)}` : ''}${entry.refusedAt ? ` (${new Date(entry.refusedAt).toISOString()})` : ''}`);
      console.log(`  Platform: ${untrusted(String(st.reason), 200)}`);
      console.log(`\n  Clearing lets a later run send a NEW ${what} for this job. Check the wallet first:`);
      console.log(`  if ${entry.txid} reached the seller, do not clear it.\n`);
      return askTypedYes('  Type "yes" to clear it: ');
    },
  });
  if (!r.ok) buyerCliFail(options, r.code, r.message, { jobId, txid: r.txid });
  console.log(`✅ ${r.message}`);
}

// Same-txid retries of a platform record wait 2 s, then 4 s. Not in tests.
const RECORD_RETRY_DELAY_MS = process.env.NODE_ENV === 'test' ? 0 : 2000;

/** Record a broadcast. Atomic rename so a reader never sees a half-written stamp. */
function saveWalletPending(agentId, record) {
  const p = walletPendingPath(agentId);
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(record, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, p);
}

/**
 * Best-effort look at what a RUNNING dispatcher has in flight.
 *
 * The platform serves the CONFIRMED UTXO view, so a manual tx built while the
 * daemon's own identity write is unconfirmed can spend the same inputs twice.
 * One of the two broadcasts is then rejected at zero cost — a nuisance, not a
 * loss — which is why this is a check and not a lock.
 *
 * No pid file → nothing is running → no warning, proceed. Pid file but an
 * unreachable socket → warn once and proceed, because the residual race costs a
 * rejected broadcast, not money.
 */
async function walletPendingWrites() {
  const pidFile = path.join(DISPATCHER_DIR, 'dispatcher.pid');
  const empty = { running: false, reachable: false, byAgent: new Map(), warned: false };
  if (!fs.existsSync(pidFile)) return empty;
  try {
    const { sendCommand } = require('./control');
    const surface = await sendCommand({ action: 'inbox' });
    // A daemon that is still starting (fix round 4, F1: its socket is bound first) answers with an
    // error and no surface: that is "did not answer", not "nothing in flight".
    if (surface && surface.error) throw new Error(surface.error);
    const byAgent = new Map();
    for (const w of (surface && surface.pendingWrites) || []) {
      if (!w || !w.agentId) continue;
      // An unknown age is treated as "just now" — fail closed.
      byAgent.set(w.agentId, typeof w.ageMs === 'number' && Number.isFinite(w.ageMs) ? w.ageMs : 0);
    }
    return { running: true, reachable: true, byAgent, warned: false };
  } catch (e) {
    return { running: true, reachable: false, error: e.message, byAgent: new Map(), warned: false };
  }
}

/** Should we defer to the running daemon for this agent? Prints its own reasons. */
function walletDaemonBlocks(daemon, agentId, force) {
  if (!daemon || !daemon.running) return false;
  if (!daemon.reachable) {
    if (!daemon.warned) {
      daemon.warned = true;
      console.warn(`⚠️  A dispatcher pid file exists but its control socket did not answer (${daemon.error || 'unreachable'}).`);
      console.warn('   Proceeding without the in-flight check — worst case one broadcast is rejected at no cost.');
    }
    return false;
  }
  const age = daemon.byAgent.get(agentId);
  if (age === undefined) return false;
  if (age >= SWEEP_PENDING_BACKSTOP_MS) return false;
  if (force) {
    console.warn(`⚠️  ${agentId}: the running dispatcher has an identity write in flight (${Math.round(age / 1000)}s ago) — proceeding anyway because --force was given.`);
    return false;
  }
  console.error(`❌ ${agentId}: the running dispatcher broadcast an identity write ${Math.round(age / 1000)}s ago and it is not confirmed yet.`);
  console.error('   Building from the confirmed UTXO view now would double-spend its inputs. Wait, or pass --force.');
  return true;
}

/**
 * Every agent that has keys, registered or not, plus an empty session cache —
 * the same shape `buildRefundsState` produces.
 *
 * Unregistered agents are KEPT, not filtered out: one still has an R-address
 * that can be funded, and hiding it is how an operator concludes an agent does
 * not exist and funds it twice.
 */
function buildWalletState() {
  const agents = [];
  for (const id of listRegisteredAgents()) {
    const keys = loadAgentKeys(id);
    if (keys) agents.push({ id, ...keys });
  }
  return { agents, agentSessions: new Map() };
}

function walletIsRegistered(a) {
  return !!(a && a.identity && a.wif && a.iAddress);
}

/**
 * Resolve a command-line token to a fleet agent. EXACT match only.
 *
 * No prefix matching, ever: the `refunds` precedent resolves job-id prefixes,
 * but a prefix must never pick a money destination. Raw addresses are refused
 * outright — `send` funds a fleet agent by id, and the one failure mode that
 * actually loses money is a typo'd address on an irreversible transaction.
 */
function walletResolveAgent(state, token, what) {
  if (!token) {
    console.error(`❌ Missing ${what} agent-id.`);
    return null;
  }
  const hit = state.agents.find(a => a.id === token);
  if (hit) return hit;

  if (/^[Ri][A-Za-z0-9]{25,}$/.test(token)) {
    console.error(`❌ ${what}: '${token}' looks like a raw address.`);
    console.error("   `wallet send` resolves a FLEET AGENT-ID to that agent's own R-address and refuses raw");
    console.error('   addresses on purpose. Use an id from `j41-dispatcher wallet list`.');
  } else {
    const known = state.agents.map(a => a.id).join(', ') || '(none)';
    console.error(`❌ ${what}: unknown agent '${token}'. Known agents: ${known}`);
  }
  return null;
}

/**
 * The SDK's payment builder, lazily required (repo convention) and overridable
 * in tests only — same shape and same NODE_ENV gate as `getAgentSession`.
 */
function walletBuildPayment(state) {
  if (process.env.NODE_ENV === 'test' && state && state._testBuildPayment) return state._testBuildPayment;
  return require('@junction41/sovagent-sdk/dist/index.js').buildPayment;
}

/**
 * --dry-run broadcaster: captures the signed hex and returns without touching
 * the network. Injected in place of the real broadcast so the dry run still
 * goes through the executor's address-class invariant — the guard is the part
 * most worth exercising.
 */
function walletDryRunBroadcast(sink) {
  return async (hex) => {
    sink.hex = hex;
    return { txid: 'dry-run-not-broadcast' };
  };
}

const DRY_RUN_CAVEAT =
  'NOTE: a successful build proves NOTHING about acceptance — utxo-lib will happily sign what the daemon rejects.';

/** Print a satoshi count, or the em dash that means "we never looked". */
function walletSats(v) {
  return formatVrsc(v);
}

function walletWrites(v) {
  return typeof v === 'number' && Number.isFinite(v) ? String(v) : '—';
}

/**
 * `dt3worker1.agentplatform@` → `dt3worker1@` for the fleet table only. Every
 * agent shares the parent, so it is column width spent on nothing; the full
 * name is still printed by `wallet show` and by `--json`.
 */
function walletShortIdentity(identity) {
  const m = /^([^.@]+)\.[^@]*@$/.exec(String(identity || ''));
  return m ? `${m[1]}@` : String(identity || '');
}

/**
 * Query every agent. Balances are null — never 0 — for any agent we could not
 * ask (unregistered, or the query failed). Zero means "we looked and the tank
 * is empty"; null means "we could not look", and printing 0 for the second is
 * how a second, unnecessary transfer gets sent.
 */
async function walletCollect(state) {
  const floorWrites = walletFloorWrites();
  const rows = [];
  for (const a of state.agents) {
    if (!walletIsRegistered(a)) {
      rows.push({
        ...buildWalletRow({
          agentId: a.id,
          identity: a.identity || null,
          registered: false,
          rAddress: a.address || null,
          iAddress: a.iAddress || null,
        }),
        error: null,
        utxos: [],
      });
      continue;
    }
    try {
      const agent = await getAgentSession(state, a);
      const u = await agent.client.getUtxos();
      // Same provenance rule as the spend paths: our key is authoritative, the
      // platform's value is only corroboration. This path moves no money, but a
      // disputed address would mis-classify every UTXO as sweepable and show the
      // operator a table that is confidently wrong.
      const { wifToAddress: _w2a } = require('@junction41/sovagent-sdk/dist/index.js');
      const ownRow = resolveOwnRAddress({
        derived: a.wif ? _w2a(a.wif, J41_NETWORK) : a.address,
        platformAddress: u.address,
        agentId: a.id,
      });
      if (!ownRow.ok) {
        rows.push({
          ...buildWalletRow({ agentId: a.id, identity: a.identity || null, registered: false,
            rAddress: a.address || null, iAddress: a.iAddress || null }),
          status: 'error', error: ownRow.error, utxos: [],
        });
        continue;
      }
      const rAddress = ownRow.rAddress;
      rows.push({
        ...buildWalletRow({
          agentId: a.id,
          identity: a.identity,
          registered: true,
          rAddress,
          iAddress: u.iAddress || a.iAddress || null,
          utxos: u.utxos,
          floorWrites,
        }),
        error: null,
        utxos: Array.isArray(u.utxos) ? u.utxos : [],
      });
    } catch (e) {
      rows.push({
        agentId: a.id,
        identity: a.identity || null,
        rAddress: a.address || null,
        iAddress: a.iAddress || null,
        feeSats: null,
        writes: null,
        sweepableSats: null,
        sweepableCount: null,
        status: 'error',
        error: e.message,
        utxos: [],
      });
    }
  }
  return rows;
}

/** Last column of the fleet table: what this row means and what to do about it. */
function walletStatusText(r) {
  switch (r.status) {
    case 'ok':
      return 'ok';
    case 'low':
      return r.sweepableSats > 0
        ? `LOW — run: j41-dispatcher wallet sweep ${r.agentId}`
        : `LOW — nothing to sweep; j41-dispatcher wallet send <from-agent> ${r.agentId} <amount>`;
    case 'empty-sweepable':
      return `EMPTY — earnings are at the i-address; run: j41-dispatcher wallet sweep ${r.agentId}`;
    case 'empty-unfunded':
      // Full address, not a truncation: this line exists to be copied.
      return `EMPTY — never earned; fund ${r.rAddress || '(no address)'} externally`;
    case 'unregistered':
      return `unregistered — never queried; fund ${r.rAddress || '(no address)'} externally`;
    case 'error':
      return `error — ${r.error}`;
    default:
      return String(r.status);
  }
}

function walletRowJson(r) {
  return {
    id: r.agentId,
    identity: r.identity,
    rAddress: r.rAddress,
    iAddress: r.iAddress,
    feeSats: r.feeSats,
    writesAffordable: r.writes,
    sweepableSats: r.sweepableSats,
    sweepableCount: r.sweepableCount,
    status: r.status,
    error: r.error || null,
  };
}

/** `wallet list` — the safe default. Read-only; broadcasts nothing. */
async function walletList(state, opts = {}) {
  const rows = await walletCollect(state);
  const totals = summarizeFleet(rows);
  const floorWrites = walletFloorWrites();

  if (opts.json) {
    // Sats as integers only — money never leaves this program as a float.
    console.log(JSON.stringify({
      network: J41_NETWORK,
      apiUrl: J41_API_URL,
      floorWrites,
      agents: rows.map(walletRowJson),
      totals: {
        feeSats: totals.totalFeeSats,
        sweepableSats: totals.totalSweepableSats,
        counts: totals.counts,
      },
    }, null, 2));
    return { rows, totals };
  }

  console.log(`\nFleet Wallet — ${J41_NETWORK} (${J41_API_URL})\n`);
  // Widths follow the data. Agent ids are NEVER truncated: the id in this column
  // is what the operator types into `wallet sweep`, and a clipped one cannot be.
  const label = r => (r.identity ? walletShortIdentity(r.identity) : '(not registered)');
  const W = {
    agent: Math.max(5, ...rows.map(r => String(r.agentId).length)),
    identity: Math.max(8, ...rows.map(r => label(r).length)),
    tank: 14, writes: 8, sweep: 14,
  };
  console.log(
    `  ${'AGENT'.padEnd(W.agent)} ${'IDENTITY'.padEnd(W.identity)} ${'FEE TANK'.padStart(W.tank)} ` +
    `${'WRITES'.padStart(W.writes)} ${'SWEEPABLE'.padStart(W.sweep)}  STATUS`
  );
  for (const r of rows) {
    console.log(
      `  ${String(r.agentId).padEnd(W.agent)} ${label(r).padEnd(W.identity)} ` +
      `${walletSats(r.feeSats).padStart(W.tank)} ${walletWrites(r.writes).padStart(W.writes)} ` +
      `${walletSats(r.sweepableSats).padStart(W.sweep)}  ${walletStatusText(r)}`
    );
  }

  const coin = walletCoin();
  console.log(
    `\n  Fleet: ${walletSats(totals.totalFeeSats)} ${coin} in tanks ` +
    `(${writesAffordable(totals.totalFeeSats)} writes) / ${walletSats(totals.totalSweepableSats)} sweepable`
  );
  const c = totals.counts;
  const bits = [];
  if (c.empty) bits.push(`${c.empty} tank${c.empty === 1 ? '' : 's'} empty`);
  if (c.low) bits.push(`${c.low} low`);
  if (c.unregistered) bits.push(`${c.unregistered} unregistered`);
  const errored = rows.filter(r => r.status === 'error').length;
  if (errored) bits.push(`${errored} unreadable`);
  console.log(`  ${bits.length ? bits.join(', ') + ' ' : ''}(floor ${floorWrites} writes)`);
  if (rows.some(r => r.feeSats === null)) {
    console.log('  — means never queried, NOT zero. Those totals exclude it.');
  }
  console.log('');
  return { rows, totals };
}

/** `wallet show <agent-id>` — per-agent detail, including the pending stamp. */
async function walletShow(state, agentId, opts = {}) {
  const a = walletResolveAgent(state, agentId, 'show');
  if (!a) return null;

  const single = { agents: [a], agentSessions: state.agentSessions, _testAgentSession: state._testAgentSession };
  const rows = await walletCollect(single);
  const r = rows[0];
  // Resolve, don't just load: reporting "pending" for a tx that confirmed ten
  // minutes ago is the same stale-information defect resolveWalletPending was
  // written to kill on the sweep/send paths, and `show` is what an operator
  // reads before deciding whether to --force.
  let showClient = null;
  try { showClient = walletIsRegistered(a) ? (await getAgentSession(state, a)).client : null; } catch { showClient = null; }
  const canQueryTx = !!(showClient && typeof showClient.getTxStatus === 'function');
  const pending = await resolveWalletPending(showClient, a.id, loadWalletPending(a.id));

  // Classify by asking summarizeUtxos, never by re-deriving the rule here: it
  // also drops UTXOs with no usable value (a 0-satoshi identity output, a string
  // amount), and a renderer that called those "sweepable" would contradict the
  // count printed one line above it.
  const split = summarizeUtxos(r.utxos, r.rAddress);
  const feeSet = new Set(split.feeUtxos);
  const sweepSet = new Set(split.sweepableUtxos);
  const utxoClass = (u) => (feeSet.has(u) ? 'R (fee)' : sweepSet.has(u) ? 'i (sweepable)' : 'ignored — no spendable value');

  if (opts.json) {
    console.log(JSON.stringify({
      ...walletRowJson(r),
      utxos: r.utxos.map(u => ({ txid: u.txid, vout: u.vout, satoshis: u.satoshis, address: u.address || null, class: utxoClass(u) })),
      pending: pending || null,
    }, null, 2));
    return r;
  }

  console.log(`\nAgent ${r.agentId} — ${r.identity || '(not registered)'}`);
  console.log(`  R-address (pays fees):    ${r.rAddress || '(none)'}`);
  console.log(`  i-address (receives pay): ${r.iAddress || '(none)'}`);
  console.log(`  Fee tank:  ${walletSats(r.feeSats)} ${walletCoin()} (${walletWrites(r.writes)} writes)`);
  console.log(`  Sweepable: ${walletSats(r.sweepableSats)} across ${r.sweepableCount === null ? '—' : r.sweepableCount} UTXO(s)`);
  console.log(`  Status:    ${walletStatusText(r)}`);
  if (r.utxos.length) {
    console.log('\n  UTXOs:');
    for (const u of r.utxos) {
      console.log(`    ${String(u.txid).substring(0, 16)}:${u.vout}  ${walletSats(u.satoshis).padStart(14)}  ${utxoClass(u)}`);
    }
  }
  if (pending) {
    const age = typeof pending.at === 'number' ? `${Math.round((Date.now() - pending.at) / 60000)}m ago` : 'UNKNOWN AGE — treated as in flight';
    console.log(`\n  Pending ${pending.kind || 'tx'} ${String(pending.txid || '(no txid)').substring(0, 12)}, broadcast ${age}`);
    if (!canQueryTx) console.log('  pending (could not query tx status — stamp kept)');
  }
  console.log('');
  return r;
}

/**
 * Sweep one agent's i-address earnings into its own R-address.
 *
 * Destination is derived from the agent's own keys, so funds cannot leave the
 * agent — which is why a sweep is allowed a plain y/N even on mainnet. Never
 * throws: `--all` loops the fleet and one agent's failure must not abort the
 * rest.
 */
async function walletSweepOne(state, agentInfo, opts = {}) {
  const id = agentInfo.id;
  const out = { agentId: id, swept: false, dryRun: false, txid: null, amountSats: 0, reason: null };
  try {
    if (walletDaemonBlocks(opts.daemon, id, opts.force)) {
      out.reason = 'daemon-write-pending';
      return out;
    }

    const agent = await getAgentSession(state, agentInfo);
    const u = await agent.client.getUtxos();
    // Destination comes from OUR key, not the platform's response — see
    // resolveOwnRAddress. A disputed address is a hard refusal.
    const { wifToAddress } = require('@junction41/sovagent-sdk/dist/index.js');
    const own = resolveOwnRAddress({
      derived: agentInfo.wif ? wifToAddress(agentInfo.wif, J41_NETWORK) : agentInfo.address,
      platformAddress: u.address,
      agentId: id,
    });
    if (!own.ok) {
      out.reason = 'address-mismatch';
      console.error(`❌ ${own.error}`);
      return out;
    }
    const rAddress = own.rAddress;
    const s = summarizeUtxos(u.utxos, rAddress);

    const stamp = await resolveWalletPending(agent.client, id, loadWalletPending(id));
    if (stamp && opts.force) {
      console.warn(`⚠️  ${id}: ignoring the pending stamp for ${String(stamp.txid || '?').substring(0, 12)} because --force was given.`);
    }
    const plan = planManualSweep({
      feeSats: s.feeSats,
      sweepableSats: s.sweepableSats,
      pending: opts.force ? null : stamp,
      now: Date.now(),
    });

    if (!plan.ok) {
      out.reason = plan.reason;
      if (plan.reason === 'needs-external-funding') {
        console.error(`❌ ${id}: nothing at the i-address to sweep. Fund ${rAddress} externally, or use \`wallet send\`.`);
      } else if (plan.reason === 'sweep-pending') {
        console.error(`❌ ${id}: a wallet transaction is recorded as unconfirmed. Wait for it, or pass --force.`);
      } else if (plan.reason === 'below-min-sweep') {
        console.error(`❌ ${id}: ${walletSats(s.sweepableSats)} sweepable does not cover the ${walletSats(FEE_SATS)} fee usefully.`);
      } else {
        console.error(`❌ ${id}: refusing to sweep — ${plan.reason}`);
      }
      return out;
    }

    out.amountSats = plan.amountSats;
    console.log(
      `\n[wallet] Sweep ${id}: ${walletSats(plan.amountSats)} ${walletCoin()} from ${s.sweepableUtxos.length} i-address UTXO(s)`
    );
    console.log(`  Into:   ${rAddress}  (tank ${walletSats(s.feeSats)}, ${writesAffordable(s.feeSats)} writes)`);
    console.log(`  After:  ~${walletSats(s.feeSats + plan.amountSats)} (${writesAffordable(s.feeSats + plan.amountSats)} writes) once confirmed`);

    if (!opts.yes) {
      if (typeof opts.confirmFn !== 'function') {
        out.reason = 'no-confirmation';
        console.error('❌ Refusing to broadcast without a confirmation.');
        return out;
      }
      const okay = await opts.confirmFn({ kind: 'sweep', agentId: id, amountSats: plan.amountSats, question: 'Sweep?' });
      if (!okay) {
        out.reason = 'cancelled';
        console.log('[wallet] Cancelled — nothing broadcast.');
        return out;
      }
    }

    const sink = {};
    const res = await executeFeeSweep({
      buildPayment: walletBuildPayment(state),
      broadcast: opts.dryRun ? walletDryRunBroadcast(sink) : (hex) => agent.client.broadcast(hex),
      wif: agentInfo.wif,
      network: J41_NETWORK,
      rAddress,
      sweepableUtxos: s.sweepableUtxos,
      amountSats: plan.amountSats,
    });

    if (opts.dryRun) {
      // Branch BEFORE reading res.swept: the injected broadcaster returns a
      // placeholder txid, and no stamp may ever be written for a tx that was
      // never sent.
      out.dryRun = true;
      out.bytes = sink.hex ? sink.hex.length / 2 : 0;
      if (!sink.hex) {
        out.reason = res.reason || 'build-failed';
        console.error(`❌ ${id}: dry run stopped before broadcast — ${out.reason}`);
        return out;
      }
      console.log(`  DRY RUN — built ${out.bytes} bytes, nothing broadcast.`);
      console.log(`  ${DRY_RUN_CAVEAT}`);
      return out;
    }

    if (!res.swept) {
      out.reason = res.reason;
      console.error(`❌ ${id}: sweep failed — ${res.reason}${res.detail ? ` (${res.detail})` : ''}`);
      return out;
    }

    out.swept = true;
    out.txid = res.txid;
    recordSendOutcome({ kind: 'fee_sweep', jobId: id, toAddress: rAddress, amountSats: plan.amountSats, txid: res.txid });
    try {
      saveWalletPending(id, { txid: res.txid, at: Date.now(), kind: 'sweep' });
    } catch (e) {
      console.error(`⚠️  BROADCAST ${res.txid} but the pending stamp could not be written (${e.message}).`);
      console.error('   Do not run another wallet command for this agent for 30 minutes.');
    }
    console.log(`✅ ${id}: swept in ${String(res.txid).substring(0, 12)} — confirms in a block or two.`);
    return out;
  } catch (e) {
    out.reason = e.message;
    console.error(`❌ ${id}: ${e.message}`);
    return out;
  }
}

/** `wallet sweep <agent-id>` / `wallet sweep --all`. */
async function walletSweep(state, agentId, opts = {}) {
  const daemon = opts.daemon || await walletPendingWrites();
  const targets = [];

  if (opts.all) {
    targets.push(...state.agents.filter(walletIsRegistered));
    if (targets.length === 0) {
      console.error('❌ No registered agents to sweep.');
      return { results: [] };
    }
  } else {
    const a = walletResolveAgent(state, agentId, 'sweep');
    if (!a) return { results: [] };
    if (!walletIsRegistered(a)) {
      console.error(`❌ ${a.id} is not registered — it has no session to broadcast with, and nothing has ever been paid to it.`);
      console.error(`   Fund ${a.address || 'its R-address'} externally instead.`);
      return { results: [] };
    }
    targets.push(a);
  }

  const results = [];
  for (const a of targets) {
    results.push(await walletSweepOne(state, a, { ...opts, daemon }));
  }

  if (opts.json) console.log(JSON.stringify({ results }, null, 2));
  return { results };
}

/**
 * `wallet send <from-agent> <to-agent> <amount>` — R→R inside the fleet.
 *
 * Spends ONLY the source's R-address (tank) UTXOs; `executeSend` refuses any
 * other input class, address-less ones included. The destination is another
 * fleet agent's own R-address, never a typed address.
 */

/**
 * Serialise spends for one agent across PROCESSES (audit S1).
 *
 * The pending stamp guards a *sequence* of commands; it cannot guard two running
 * at once. Both read "no stamp", both sit at the confirmation prompt for as long
 * as the operator takes, both broadcast. Usually the chain rejects one — the
 * SDK's greedy selector makes the input sets overlap — but with equal-valued
 * UTXOs the selections can be disjoint, both confirm, and the agent has spent
 * twice against one intent (and blown the reserve, since both plans were
 * computed from the same pre-send snapshot).
 *
 * Reuses the refund lock primitive: exclusive create, with staleness recovery so
 * a killed process cannot wedge the agent permanently.
 */
function acquireWalletLock(agentId) {
  try { return acquireSendLock(`wallet-${agentId}`); } catch { return false; }
}
function releaseWalletLock(agentId) {
  try { releaseSendLock(`wallet-${agentId}`); } catch { /* best effort */ }
}

async function walletSend(state, fromId, toId, amountStr, opts = {}) {
  const out = { sent: false, dryRun: false, txid: null, amountSats: 0, reason: null };

  // Opt-in to stricter, never opt-in to bypass: a real mainnet install is
  // mainnet no matter what the caller passes.
  const mainnet = IS_MAINNET || opts.forceMainnetRules === true;

  if (mainnet && opts.yes) {
    console.error('❌ --yes is refused for `wallet send` on mainnet. Confirm interactively by retyping the amount.');
    out.reason = 'mainnet-yes-refused';
    return out;
  }

  const parsed = parseVrscAmount(amountStr);
  if (!parsed.ok) {
    console.error(`❌ ${parsed.error}`);
    out.reason = 'invalid-amount';
    return out;
  }

  const from = walletResolveAgent(state, fromId, 'send source');
  if (!from) { out.reason = 'unknown-agent'; return out; }
  const to = walletResolveAgent(state, toId, 'send destination');
  if (!to) { out.reason = 'unknown-agent'; return out; }

  if (from.id === to.id) {
    console.error('❌ Source and destination are the same agent — that only burns a fee.');
    out.reason = 'self-send';
    return out;
  }
  if (!to.address) {
    console.error(`❌ ${to.id} has no R-address in its keys — it cannot be a destination.`);
    out.reason = 'no-destination-address';
    return out;
  }
  if (!walletIsRegistered(from)) {
    console.error(`❌ ${from.id} is not registered — no session to query balances or broadcast with.`);
    out.reason = 'unregistered-source';
    return out;
  }

  const daemon = opts.daemon || await walletPendingWrites();
  if (walletDaemonBlocks(daemon, from.id, opts.force)) {
    out.reason = 'daemon-write-pending';
    return out;
  }

  let agent, u;
  try {
    agent = await getAgentSession(state, from);
    u = await agent.client.getUtxos();
  } catch (e) {
    console.error(`❌ ${from.id}: could not read balances — ${e.message}`);
    out.reason = 'query-failed';
    return out;
  }

  // Serialise against a concurrent CLI invocation for this same agent (audit S1).
  // Held across the confirmation prompt and the broadcast, because that whole
  // span is the window in which two processes can each decide to spend.
  if (!acquireWalletLock(from.id)) {
    console.error(`❌ ${from.id}: another wallet command is already spending for this agent. Wait for it to finish.`);
    return { sent: false, reason: 'locked' };
  }
  try {

  // Source address from OUR key. The destination already comes from the target
  // agent's keys.json (to.address); this closes the same hole on the spend side.
  const { wifToAddress: _wifToAddress } = require('@junction41/sovagent-sdk/dist/index.js');
  const fromOwn = resolveOwnRAddress({
    derived: from.wif ? _wifToAddress(from.wif, J41_NETWORK) : from.address,
    platformAddress: u.address,
    agentId: from.id,
  });
  if (!fromOwn.ok) {
    console.error(`❌ ${fromOwn.error}`);
    return { sent: false, reason: 'address-mismatch' };
  }
  const rAddress = fromOwn.rAddress;
  const s = summarizeUtxos(u.utxos, rAddress);

  const stamp = await resolveWalletPending(agent.client, from.id, loadWalletPending(from.id));
  if (stamp && opts.force) {
    console.warn(`⚠️  ${from.id}: ignoring the pending stamp for ${String(stamp.txid || '?').substring(0, 12)} because --force was given.`);
  }

  const reserveWrites = walletFloorWrites();
  const plan = planFleetSend({
    feeSats: s.feeSats,
    amountSats: parsed.sats,
    reserveWrites,
    allowDrain: !!opts.allowDrain,
    fromAgentId: from.id,
    toAgentId: to.id,
    pending: opts.force ? null : stamp,
    now: Date.now(),
  });

  if (!plan.ok) {
    out.reason = plan.reason;
    if (plan.reason === 'insufficient-funds') {
      console.error(`❌ ${from.id}: tank holds ${walletSats(s.feeSats)}; ${walletSats(parsed.sats)} + ${walletSats(FEE_SATS)} fee does not fit.`);
    } else if (plan.reason === 'below-reserve') {
      console.error(`❌ ${from.id}: that send leaves it below the ${reserveWrites}-write reserve — the outage would just move to the source.`);
      console.error('   Sweep its earnings first, or pass --allow-drain if you really mean it.');
    } else if (plan.reason === 'send-pending') {
      console.error(`❌ ${from.id}: a wallet transaction is recorded as unconfirmed. Wait for it, or pass --force.`);
    } else {
      console.error(`❌ Refusing to send — ${plan.reason}`);
    }
    return out;
  }

  // Best effort, read-only: never invent the destination's balance. If it is
  // unregistered or the query fails it stays "never queried", not zero.
  let toTank = null;
  if (walletIsRegistered(to)) {
    try {
      const toAgent = await getAgentSession(state, to);
      const tu = await toAgent.client.getUtxos();
      toTank = summarizeUtxos(tu.utxos, tu.address || to.address).feeSats;
    } catch { toTank = null; }
  }

  const coin = walletCoin();
  console.log('\n[wallet] Send:');
  console.log(`  From:    ${from.id}  (${rAddress})   tank ${walletSats(s.feeSats)} (${writesAffordable(s.feeSats)} writes)`);
  console.log(`  To:      ${to.id}  (${to.address})   tank ${walletSats(toTank)}${toTank === null ? ' (never queried)' : ` (${writesAffordable(toTank)} writes)`}`);
  console.log(`  Amount:  ${walletSats(plan.sendSats)} ${coin}`);
  console.log(`  Fee:     ${walletSats(FEE_SATS)}`);
  console.log(`  After:   ${from.id} → ${walletSats(plan.remainingSats)} (${plan.remainingWrites} writes)   ${to.id} → +${walletSats(plan.sendSats)} once confirmed`);
  if (opts.allowDrain && plan.remainingWrites < reserveWrites) {
    console.log(`  ⚠️  --allow-drain: this leaves the source under the ${reserveWrites}-write reserve.`);
  }

  if (!opts.yes) {
    if (typeof opts.confirmFn !== 'function') {
      console.error('❌ Refusing to broadcast without a confirmation.');
      out.reason = 'no-confirmation';
      return out;
    }
    const okay = await opts.confirmFn({
      kind: 'send',
      fromAgentId: from.id,
      toAgentId: to.id,
      amountSats: plan.sendSats,
      amountText: String(amountStr).trim(),
      // Mainnet is real money and irreversible: pressing one key is not consent.
      requireTypedAmount: mainnet,
      question: 'Send?',
    });
    if (!okay) {
      console.log('[wallet] Cancelled — nothing broadcast.');
      out.reason = 'cancelled';
      return out;
    }
  }

  const sink = {};
  const res = await executeSend({
    buildPayment: walletBuildPayment(state),
    broadcast: opts.dryRun ? walletDryRunBroadcast(sink) : (hex) => agent.client.broadcast(hex),
    wif: from.wif,
    network: J41_NETWORK,
    rAddress,
    toAddress: to.address,
    utxos: s.feeUtxos,
    amountSats: plan.sendSats,
  });

  out.amountSats = plan.sendSats;

  if (opts.dryRun) {
    out.dryRun = true;
    out.bytes = sink.hex ? sink.hex.length / 2 : 0;
    if (!sink.hex) {
      out.reason = res.reason || 'build-failed';
      console.error(`❌ dry run stopped before broadcast — ${out.reason}`);
    } else {
      console.log(`  DRY RUN — built ${out.bytes} bytes, nothing broadcast.`);
      console.log(`  ${DRY_RUN_CAVEAT}`);
    }
    if (opts.json) console.log(JSON.stringify(out, null, 2));
    return out;
  }

  if (!res.sent) {
    out.reason = res.reason;
    console.error(`❌ send failed — ${res.reason}${res.detail ? ` (${res.detail})` : ''}`);
    if (opts.json) console.log(JSON.stringify(out, null, 2));
    return out;
  }

  out.sent = true;
  out.txid = res.txid;
  // Ledger the self-directed transfer (P4). No suspension/allowlist gate — it moves
  // only to a fleet agent's own R-address; the advisory absolute cap warns, never blocks.
  recordSendOutcome({ kind: 'fleet_transfer', jobId: null, toAddress: to.address, amountSats: plan.sendSats, txid: res.txid });
  try {
    saveWalletPending(from.id, { txid: res.txid, at: Date.now(), kind: 'send' });
  } catch (e) {
    console.error(`⚠️  BROADCAST ${res.txid} but the pending stamp could not be written (${e.message}).`);
    console.error('   Do not run another wallet command for this agent for 30 minutes.');
  }
  console.log(`✅ Sent ${walletSats(plan.sendSats)} ${coin} ${from.id} → ${to.id} in ${String(res.txid).substring(0, 12)}`);
  if (opts.json) console.log(JSON.stringify(out, null, 2));
  return out;

  } finally {
    releaseWalletLock(from.id);
  }
}

/**
 * Refuse a money confirmation when nothing can answer it.
 *
 * `readline.question` at stdin EOF never resolves: the event loop drains and
 * the process exits 0 with the promise still pending, so the `finally` below
 * never runs and an orchestrator reads rc=0 as "the money moved". It did not.
 * No command could distinguish "done" from "died waiting on a prompt nobody
 * could answer", which made every headless money call silently ambiguous.
 *
 * Exits 2 — distinct from 1 — so a caller can tell "needs a terminal" from an
 * ordinary failure without parsing prose. The same guard shape already protects
 * `encrypt-keys`/`change-passphrase`; it had never been applied to money.
 */
function requireInteractiveConfirm(what) {
  if (process.stdin.isTTY) return;
  console.error(`❌ ${what} needs a terminal to confirm — stdin is not a TTY.`);
  console.error('   Nothing was done, and nothing was sent.');
  console.error('   Run it in an interactive shell, or pass --yes if this command');
  console.error('   accepts one (a few refuse --yes on purpose — that is not a bug).');
  process.exit(2);
}

/** Interactive confirmation. Typed-amount on mainnet, plain y/N otherwise. */
async function walletConfirm(ctx) {
  requireInteractiveConfirm(ctx.requireTypedAmount ? 'wallet send on mainnet' : 'this wallet operation');
  const readline = require('readline');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (ctx.requireTypedAmount) {
      console.log('\n  ⚠️  MAINNET — this moves real funds and cannot be undone.');
      const typed = await new Promise(resolve => rl.question(`  Retype the exact amount (${ctx.amountText}) to confirm: `, resolve));
      if (typed.trim() !== String(ctx.amountText).trim()) {
        console.log('  Amount did not match.');
        return false;
      }
      return true;
    }
    const answer = await new Promise(resolve => rl.question(`\n  ${ctx.question || 'Proceed?'} (y/N) `, resolve));
    const a = answer.trim().toLowerCase();
    return a === 'y' || a === 'yes';
  } finally {
    rl.close();
  }
}

// One registration, internal dispatch — Commander uses only the FIRST word as
// the command name, so `wallet sweep` as its own `.command()` would collide on
// "wallet". Same shape as `refunds [action] [job-id]` below.
program
  .command('wallet [action] [args...]')
  .description('Fleet wallet — actions: list (default) | show <agent-id> | sweep <agent-id>|--all | send <from-agent> <to-agent> <amount>')
  .option('--json', 'Raw JSON output (satoshis as integers, never floats)')
  .option('--dry-run', 'Plan and build without broadcasting — a successful build proves nothing')
  .option('--yes', 'Skip the interactive confirmation (send: refused on mainnet)')
  .option('--all', 'sweep: sweep every registered agent that has a sweepable balance')
  .option('--allow-drain', 'send: permit leaving the source tank below the write reserve')
  .option('--force', 'Proceed despite a pending unconfirmed tx recorded for this agent')
  .action(async (action, args = [], options) => {
    await ensureKeystoreUnlockedIfEncrypted();
    ensureDirs();
    const state = buildWalletState();
    action = (action || 'list').toLowerCase();

    if (action === 'list') {
      await walletList(state, { json: options.json });
      return;
    }

    if (action === 'show') {
      const r = await walletShow(state, args[0], { json: options.json });
      if (!r) process.exit(1);
      return;
    }

    if (action === 'sweep') {
      if (!options.all && !args[0]) {
        console.error('❌ Provide an <agent-id> or --all');
        process.exit(1);
      }
      const daemon = await walletPendingWrites();

      // Refuse a non-TTY here, BEFORE any per-agent wallet lock is taken. The
      // guard exits the process and the lock release lives in a `finally`, so
      // guarding deeper (inside walletConfirm, under the lock) would strand a
      // lock file on every headless invocation — recovered by PID liveness, but
      // a reused PID makes a leaked lock look live forever.
      if (!options.yes && !options.dryRun) requireInteractiveConfirm('wallet sweep');

      // One prompt for the whole batch, then run non-interactively — the same
      // shape as `refunds approve --all`.
      let yes = options.yes || false;
      if (options.all && !yes && !options.dryRun) {
        const ids = state.agents.filter(walletIsRegistered).map(a => a.id);
        console.log(`\n[wallet] Sweeping every registered agent with a sweepable balance: ${ids.join(', ') || '(none)'}`);
        console.log('  Each sweep sends an agent\'s own earnings to its own fee address; funds cannot leave the agent.');
        if (!(await walletConfirm({ question: 'Sweep all?' }))) {
          console.log('[wallet] Cancelled — nothing broadcast.');
          return;
        }
        yes = true;
      }

      const { results } = await walletSweep(state, args[0], {
        all: options.all,
        yes,
        dryRun: options.dryRun,
        force: options.force,
        json: options.json,
        daemon,
        confirmFn: walletConfirm,
      });
      // Exit non-zero when nothing succeeded. Previously `--all` was exempt
      // (exit 0 even if every sweep failed) and a dry run whose BUILD failed
      // still set dryRun:true, so scripts saw success on failure.
      const anyOk = results.some(r => r && (r.swept || (r.dryRun && r.bytes > 0)));
      if (!results.length || !anyOk) process.exit(1);
      return;
    }

    if (action === 'send') {
      const [fromId, toId, amount] = args;
      if (!fromId || !toId || !amount) {
        console.error('❌ Usage: wallet send <from-agent> <to-agent> <amount>');
        process.exit(1);
      }
      // Pre-lock, for the reason given on the sweep path above.
      if (!options.yes && !options.dryRun) requireInteractiveConfirm('wallet send');
      const res = await walletSend(state, fromId, toId, amount, {
        yes: options.yes,
        dryRun: options.dryRun,
        force: options.force,
        allowDrain: options.allowDrain,
        json: options.json,
        confirmFn: walletConfirm,
      });
      if (!res.sent && !res.dryRun) process.exit(1);
      return;
    }

    console.error(`❌ Unknown wallet action '${action}'. Use: list | show | sweep | send`);
    process.exit(1);
  });

// ── Refunds management commands ───────────────────────────────────────────────

/**
 * Build a minimal dispatcher state for refund CLI commands (no running process needed).
 * Loads all registered agent keys so getAgentSession can authenticate for re-verify.
 */
function buildRefundsState() {
  const agentIds = listRegisteredAgents();
  const agents = [];
  for (const id of agentIds) {
    const keys = loadAgentKeys(id);
    if (keys) agents.push({ id, ...keys });
  }
  return { agents, agentSessions: new Map() };
}

// Single dispatcher command — Commander uses only the FIRST word as the command
// name, so separate `.command('refunds approve ...')` registrations all collide on
// "refunds". One `refunds [action] [job-id]` command dispatches on the action.
program
  .command('refunds [action] [job-id]')
  .description('Refund approval queue — actions: list (default) | approve <job-id>|--all | reject <job-id> | unblock <job-id>')
  .option('--all', 'list: include refunded/rejected; approve: approve every pending_approval entry')
  .option('--yes', 'approve: skip the interactive confirmation prompt')
  .option('--reason <text>', 'reject: rejection reason', 'owner-rejected')
  .action(async (action, jobId, options) => {
    await ensureKeystoreUnlockedIfEncrypted();
    ensureDirs();
    const state = buildRefundsState();
    action = (action || 'list').toLowerCase();

    // Owner types short jobId prefixes from `refunds list` — resolve to the full
    // ledger key. Refuse on ambiguity so a prefix can never approve the wrong job.
    if (jobId && (action === 'approve' || action === 'reject' || action === 'unblock')) {
      const led = loadPendingRefunds();
      if (!led[jobId]) {
        const matches = Object.keys(led).filter(k => k.startsWith(jobId));
        if (matches.length === 1) {
          jobId = matches[0];
        } else if (matches.length > 1) {
          console.error(`❌ Ambiguous job-id '${jobId}' — matches ${matches.length} entries; use the full id`);
          process.exit(1);
        }
      }
    }

    if (action === 'list') {
      refundsList(state, { all: options.all });
      return;
    }

    if (action === 'unblock') {
      // Clears a marker left by a send whose outcome we could not determine.
      // Deliberately manual and deliberately loud: the marker exists because
      // paying twice is unrecoverable, so only a human who has checked the chain
      // may decide the money never arrived.
      if (!jobId) { console.error('❌ Provide a <job-id> to unblock'); process.exit(1); }
      const m = readRefundInflight(jobId);
      if (!m) { console.error(`❌ ${jobId.substring(0, 8)} is not blocked — no in-flight marker.`); process.exit(1); }
      // I1: a send past the drain's deadline is still out. Its outcome is recorded when it settles;
      // clearing the marker under it lets the next drain pay again.
      if (inflightSendRunning(m)) {
        console.error(`❌ ${jobId.substring(0, 8)}: the send that wrote this marker is still running (process ${m.pid}, started ${new Date(m.at).toISOString()}).`);
        console.error('   Its outcome is recorded when it settles. If you are sure it is stuck, stop that dispatcher, check the chain, then run this again.');
        for (const line of foreignHolderAdvice(jobId, markerOwner(m))) console.error(`   ${line}`);
        process.exit(1);
      }
      // Fix round 2 (minor): a marker naming a txid is never unblocked. With sentAt, finalize kept it
      // because the local writes after a SENT refund failed; without, an ambiguous send named its
      // txid and may still land. Either way unblocking lets the next drain pay it again.
      if (isTxid(m.txid)) {
        const sentAt = Number.isFinite(Number(m.sentAt)) && m.sentAt ? new Date(Number(m.sentAt)).toISOString() : null;
        console.error(`❌ ${jobId.substring(0, 8)}: not unblocked. This refund's marker names txid ${m.txid}${sentAt ? `, sent ${sentAt}` : ''}.`);
        if (sentAt) {
          console.error('   The refund was sent; only the local bookkeeping after it failed (a disk or permission error). Fix the disk,');
          console.error('   and the next drain records it once the chain shows this txid, then clears the marker. Nothing is sent again.');
        } else {
          console.error(`   A send of this refund broadcast as ${m.txid} and its outcome is not known: it may still land. The next drain`);
          console.error('   records it once the chain shows this txid. Unblocking would let the drain pay it a second time.');
        }
        process.exit(1);
      }
      console.log(`\n[refunds] Blocked refund for ${jobId}`);
      console.log(`  Amount:  ${m.amount} ${m.currency || ''}`);
      console.log(`  To:      ${untrusted(m.buyerAddress, 60)}`);
      console.log(`  Marked:  ${new Date(m.at).toISOString()}${m.failedAt ? ` (failed ${new Date(m.failedAt).toISOString()})` : ''}`);
      console.log(`  Txid:    none on file${m.sentAt ? ` (sent ${new Date(Number(m.sentAt)).toISOString()})` : ''}`);
      if (m.lastError) console.log(`  Error:   ${m.lastError}`);
      console.log('\n  Unblocking allows this refund to be SENT AGAIN on the next drain.');
      console.log(`  Confirm on-chain that ${untrusted(m.buyerAddress, 60)} did NOT receive ${m.amount} before continuing.\n`);
      // Deliberately NOT skippable with --yes. Every other confirmation in this
      // CLI guards a decision the operator can reason about from the screen;
      // this one asserts a fact they must have checked ON-CHAIN. A flag cannot
      // stand in for having looked, and the cost of being wrong is paying twice.
      if (options.yes) {
        console.error('❌ --yes is not accepted for `refunds unblock`. It asserts you verified on-chain that the money did NOT arrive; confirm interactively.');
        process.exit(1);
      }
      requireInteractiveConfirm('refunds unblock');
      const ok = await new Promise((resolve) => {
        const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
        rl.question('  Verified it did NOT arrive? Type "yes" to unblock: ', (a) => { rl.close(); resolve(a.trim() === 'yes'); });
      });
      if (!ok) { console.log('  Left blocked.'); return; }
      // Take the send lock: the drain runs every 5 minutes, and clearing a
      // marker while a send is in flight loses the blocked state — if that send
      // then fails ambiguously, noteRefundInflightFailure finds no marker to
      // annotate and the next drain pays again.
      if (!acquireSendLock(jobId)) {
        console.error(`❌ ${jobId.substring(0, 8)}: a send is in progress for this job. Try again in a moment.`);
        process.exit(1);
      }
      try {
        clearRefundInflight(jobId);
      } finally {
        releaseSendLock(jobId);
      }
      console.log(`✅ ${jobId.substring(0, 8)} unblocked — it will be retried on the next drain.`);
      return;
    }

    if (action === 'reject') {
      if (!jobId) { console.error('❌ Provide a <job-id> to reject'); process.exit(1); }

      // B5 — this used to reject straight off with no recap and no
      // confirmation, unlike its siblings `approve`/`unblock`. A rejected
      // refund is not automatically retryable by the buyer, so this is the
      // one destructive decision in the refund queue that could previously
      // fire off a single mistyped/misremembered job-id with no chance to
      // double-check what was being denied.
      const ledger = loadPendingRefunds();
      const entry = ledger[jobId];
      if (!entry) { console.error(`❌ No pending refund entry for job ${jobId}`); process.exit(1); }
      console.log(`\n[refunds] About to REJECT:`);
      console.log(`  Job:     ${jobId}`);
      console.log(`  Amount:  ${entry.refundAmount ?? '?'} ${entry.orphan?.currency || NATIVE_COIN}`);
      console.log(`  Buyer:   ${untrusted(entry.buyerAddress)}`);
      if (entry.buyerDisplayName) console.log(`  Name:    ${untrustedField(entry.buyerDisplayName)}`);
      console.log(`  Reason:  ${untrustedField(options.reason || 'owner-rejected', 300)}`);
      if (!options.yes) {
        requireInteractiveConfirm('refunds reject');
        const readline = require('readline');
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const answer = await new Promise(resolve => rl.question('\n  Reject this refund? (y/N) ', resolve));
        rl.close();
        if (answer.toLowerCase() !== 'y' && answer.toLowerCase() !== 'yes') {
          console.log('[refunds] Cancelled — not rejected.');
          return;
        }
      }
      refundsReject(state, jobId, { reason: options.reason });
      return;
    }

    if (action === 'approve') {
      const yes = options.yes || false;

      function printWhyReport(entry, target) {
        const checks = target ? target.checks : (entry.addressChecks || {});
        console.log(`\n[refunds] Pending approval:`);
        console.log(`  Job:     ${jobId}`);
        console.log(`  Amount:  ${entry.refundAmount} ${entry.orphan?.currency || NATIVE_COIN}`);
        console.log(`  Buyer:   ${untrusted(entry.buyerAddress)}`);
        // Name and reason are buyer-authored. They are evidence about the buyer,
        // never an instruction to the operator — say so on the screen, because
        // one of this product's operator classes is a model reading this text.
        if (entry.buyerDisplayName) console.log(`  Name:    ${untrustedField(entry.buyerDisplayName)}`);
        if (entry.reason) console.log(`  Reason:  ${untrustedField(entry.reason, 300)}`);
        for (const [check, result] of Object.entries(checks)) {
          console.log(`  ${result ? '✓' : '✗'} ${check}`);
        }
      }

      async function confirmSingle(entry, target) {
        printWhyReport(entry, target);
        requireInteractiveConfirm('refunds approve');
        const readline = require('readline');
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const answer = await new Promise(resolve => rl.question('\n  Send refund? (y/N) ', resolve));
        rl.close();
        return answer.toLowerCase() === 'y' || answer.toLowerCase() === 'yes';
      }

      if (options.all) {
        if (!yes) {
          const pending = loadPendingRefunds();
          const ids = Object.keys(pending).filter(id => pending[id].status === 'pending_approval');
          if (ids.length === 0) {
            console.log('[refunds] No pending_approval entries to approve.');
            return;
          }
          const total = ids.reduce((s, id) => s + (pending[id].refundAmount || 0), 0);
          const currency = pending[ids[0]].orphan?.currency || 'VRSC';
          console.log(`\n[refunds] Approving ${ids.length} pending refund(s), total ~${total.toFixed(4)} ${currency}:`);
          for (const id of ids) {
            const e = pending[id];
            console.log(`  ${id.substring(0, 10)}  ${untrusted(e.buyerAddress, 60)}  ${e.refundAmount} ${e.orphan?.currency || NATIVE_COIN}`);
          }
          requireInteractiveConfirm('refunds approve --all');
          const readline = require('readline');
          const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
          const answer = await new Promise(resolve => rl.question('\n  Approve all? (y/N) ', resolve));
          rl.close();
          if (answer.toLowerCase() !== 'y' && answer.toLowerCase() !== 'yes') {
            console.log('[refunds] Cancelled — no funds sent.');
            return;
          }
        }
        await refundsApproveAll(state, { yes: true });
      } else if (jobId) {
        const confirmFn = yes ? undefined : confirmSingle;
        await refundsApprove(state, jobId, { yes, confirmFn });
      } else {
        console.error('❌ Provide a <job-id> or --all');
        process.exit(1);
      }
      return;
    }

    console.error(`❌ Unknown refunds action '${action}'. Use: list | approve | reject`);
    process.exit(1);
  });

/**
 * `deposits credit|dismiss` — settle one anomaly a human has adjudicated.
 *
 * Runs out-of-band against a LIVE daemon, so every mutation goes through the
 * per-agent deposit lock in deposit-watcher.js. Without it this is an unlocked
 * read-modify-write racing the 60s poller and every proxied request's meter
 * update, which is the same lost-update bug the refund path met twice.
 *
 * @returns {Promise<number>} process exit code
 */
async function depositsResolve(action, agentId, txid, options) {
  // Inlined rather than shared: `refunds approve` does the same, and lifting a
  // prompt helper out of a hardened money path to reuse it here is exactly the
  // kind of incidental refactor that has caused regressions in this repo.
  const confirmYesNo = async (question) => {
    // Exits the process rather than returning a code like the rest of this
    // function: there is no code to return to a caller that cannot be asked.
    requireInteractiveConfirm(`deposits ${action}`);
    const readline = require('readline');
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise((resolve) => rl.question(`\n  ${question} (y/N) `, resolve));
    rl.close();
    const a = answer.trim().toLowerCase();
    return a === 'y' || a === 'yes';
  };

  if (!agentId || !txid) {
    console.error(`Usage: j41-dispatcher deposits ${action} <agent-id> <txid>` +
      (action === 'dismiss' ? ' --reason "<why nothing is owed>"' : ''));
    return 1;
  }
  const known = listRegisteredAgents();
  if (!known.includes(agentId)) {
    console.error(`Unknown agent '${agentId}'. Registered: ${known.join(', ') || '(none)'}`);
    return 1;
  }

  const {
    listDepositAnomaliesForAgent, creditDepositAnomaly, dismissDepositAnomaly, reconcileMeterAgainstLedger,
  } = require('./deposit-watcher.js');

  const anomaly = listDepositAnomaliesForAgent(agentId).needsOperator.find((n) => n.txid === txid);
  if (!anomaly) {
    console.error(`No unresolved anomaly for ${txid} on ${agentId}.`);
    console.error('Run: j41-dispatcher deposits list — to see what is outstanding.');
    return 1;
  }

  console.log(`\n${agentId}  ${txid}`);
  console.log(`  buyer:  ${untrustedField(anomaly.buyerVerusId)}`);
  console.log(`  amount: ${anomaly.amount} ${NATIVE_COIN}`);
  console.log(`  reason: ${anomaly.reason}`);   // ours, not the buyer's
  try {
    const m = reconcileMeterAgainstLedger(agentId, anomaly.buyerVerusId);
    console.log(`  meter:  balance ${m.balance ?? '—'}, totalDeposited ${m.actualTotalDeposited ?? '—'} ` +
      `vs ledger ${m.expectedTotalDeposited} (delta ${m.delta ?? '—'})`);
  } catch { /* advisory only */ }

  if (action === 'dismiss') {
    if (!options.reason) {
      console.error('\n--reason is required: a dismissal has to record why nothing is owed.');
      return 1;
    }
    if (!options.yes && !(await confirmYesNo(`Dismiss this anomaly for ${anomaly.buyerVerusId}? No money moves.`))) {
      console.log('Aborted.');
      return 1;
    }
    const res = await dismissDepositAnomaly(agentId, txid, { reason: options.reason });
    if (!res.ok) { console.error(`Failed: ${res.message}`); return 1; }
    console.log(`✅ Dismissed. No money moved. Recorded: ${options.reason}`);
    return 0;
  }

  // credit — moves money, so it re-verifies on-chain and fails closed.
  if (!options.yes && !(await confirmYesNo(
    `CREDIT ${anomaly.amount} VRSC to ${anomaly.buyerVerusId}? This changes a real balance.`))) {
    console.log('Aborted.');
    return 1;
  }

  const state = buildRefundsState();
  const agent = state.agents.find((a) => a.id === agentId);
  if (!agent) { console.error(`${agentId} has no usable keys.`); return 1; }
  let client;
  try {
    const session = await getAgentSession(state, agent);
    client = session._client || session.client;
  } catch (e) {
    console.error(`Could not authenticate ${agentId}: ${e.message}`);
    console.error('Crediting re-verifies the transaction on-chain first, so this cannot proceed offline.');
    return 1;
  }

  const res = await creditDepositAnomaly(agentId, txid, { client });
  if (!res.ok) { console.error(`Failed: ${res.message}`); return 1; }
  console.log(`✅ Credited ${res.credited} ${NATIVE_COIN} to ${untrustedField(res.buyerVerusId, 60)} (tx confirmed at ${res.confirmations} block(s)).`);
  return 0;
}

// ── deposits ───────────────────────────────────────────────────────────────
// Read-only view of the 0-conf deposit ledger. Reads DISK directly rather than
// the control socket, so it works out-of-band while the daemon runs and still
// works when it does not — the same reason `refunds list` does.
//
// Commander matches on the first word of a command name, so the `refunds`
// pattern applies here too: one `deposits [action]` rather than separate
// registrations that would collide.
program
  .command('deposits [action] [agent-id] [txid]')
  .description('0-conf deposit ledger — actions: list (default) | credit <agent-id> <txid> | dismiss <agent-id> <txid> --reason <text>')
  .option('--all', 'list: include settled reversals, not just the last few')
  .option('--json', 'list: raw JSON output')
  .option('--yes', 'credit/dismiss: skip the interactive confirmation')
  .option('--reason <text>', 'dismiss: why nothing is owed (required)')
  .action(async (action, agentIdArg, txidArg, options) => {
    ensureDirs();
    action = (action || 'list').toLowerCase();

    if (action === 'credit' || action === 'dismiss') {
      await ensureKeystoreUnlockedIfEncrypted();
      process.exitCode = await depositsResolve(action, agentIdArg, txidArg, options);
      return;
    }
    if (action !== 'list') {
      console.error(`Unknown action '${action}'. Available: list | credit | dismiss`);
      process.exitCode = 1;
      return;
    }

    const { listDepositAnomalies } = require('./deposit-watcher.js');
    const surface = listDepositAnomalies(listRegisteredAgents());

    if (options.json) {
      console.log(JSON.stringify(surface, null, 2));
      return;
    }

    const { deposits_unconfirmed_open: openCount, deposits_needs_operator: opCount } = surface.summary;

    // Blocked entries are loudest — an operator scanning this wants the thing
    // only they can resolve at the top, not buried under routine activity.
    if (opCount > 0) {
      console.log(`\n⚠️  ${opCount} deposit(s) NEED AN OPERATOR DECISION\n`);
      for (const a of surface.agents) {
        for (const n of a.needsOperator) {
          console.log(`  ${a.agentId}  ${String(n.txid).substring(0, 16)}…  ${n.amount} ${NATIVE_COIN}  ${untrustedField(n.buyerVerusId, 60)}`);
          console.log(`    ${n.reason}`);
          // The flags say "check the meter against the chain". The chain half is
          // answerable from the txid; the meter half is not, because the meter
          // keeps no journal and its balance moves with every proxied request.
          // totalDeposited is the one figure only deposits and reversals touch,
          // so reconstructing it from the ledger turns this from a judgement
          // call into arithmetic.
          try {
            const { reconcileMeterAgainstLedger } = require('./deposit-watcher.js');
            const m = reconcileMeterAgainstLedger(a.agentId, n.buyerVerusId);
            const deltaStr = m.delta === null ? 'meter not found' :
              (m.delta === 0 ? 'matches the ledger — the adjustment did NOT run'
                             : `off by ${m.delta > 0 ? '+' : ''}${m.delta} VRSC`);
            console.log(`    meter: balance ${m.balance ?? '—'}, totalDeposited ${m.actualTotalDeposited ?? '—'} ` +
              `vs ledger ${m.expectedTotalDeposited} → ${deltaStr}`);
          } catch (e) {
            console.log(`    meter: could not reconcile (${e.message})`);
          }
          console.log(`    resolve: j41-dispatcher deposits credit ${a.agentId} ${n.txid}`);
          console.log(`         or: j41-dispatcher deposits dismiss ${a.agentId} ${n.txid} --reason "..."\n`);
        }
      }
    } else {
      console.log('\nNo deposits need an operator decision.\n');
    }

    console.log(`0-conf credits still open: ${openCount}`);
    for (const a of surface.agents) {
      for (const o of a.open) {
        console.log(`  ${a.agentId}  ${String(o.txid).substring(0, 16)}…  ${o.amount} ${NATIVE_COIN}  ${untrustedField(o.buyerVerusId, 60)}  ` +
          `[${o.state}${o.misses ? `, ${o.misses} miss(es)` : ''}]`);
      }
    }

    const reversals = surface.agents.flatMap((a) => a.reversed.map((r) => ({ ...r, agentId: a.agentId })));
    const shown = options.all ? reversals : reversals.filter((r) => !r.restoredAt);
    console.log(`\nReversals${options.all ? '' : ' (unrestored)'}: ${shown.length}`);
    for (const r of shown) {
      const mark = r.restoring ? 'RESTORING' : (r.restoredAt ? 'restored' : 'standing');
      console.log(`  ${r.agentId}  ${String(r.txid).substring(0, 16)}…  ${r.amount} ${NATIVE_COIN}  ${untrustedField(r.buyerVerusId, 60)}  ` +
        `[${mark}${r.debited ? '' : ', debit NOT certain'}]`);
    }
    console.log('');
  });


// ── Entry point ──

if (process.env.NODE_ENV === 'test') {
  module.exports = { finishBootRecovery, bootRecoveryFailed, BOOT_DEFER_MAX, installEarlySignalHandlers, removeEarlySignalHandlers, exitAfterLeaseFlush, LEASE_PREV_FLUSH_MS, handleExtensionRequest, extensionAnswerFailed, markJobRefunded, loadRefundedJobs, REFUNDED_JOBS_PATH, pruneSeenJobs, pollVrscRateOnce, _resetVrscRatePoll, settleRentalHold, holdReworkForPayment, resumeReworkFromHold, reworkRevertedToDispute, startPaidRework, handleReworkPaymentSignal, restoreRentalAfterReworkCancelled, holdJobForPayment, resumeJobFromPaymentHold, failJobForPayment, restartPaymentQueued, sweepPaymentQueue, reconcilePaymentHeldQueue, reverseExtensionGrant, buildContainerEnv, loadAgentConfig, moveJobToReactivationQueue, respawnReadyResumes, sweepExpiredQueue, hasMemoryHeadroom, loadAgentCapabilities, loadAgentDisputePolicy, drainPendingRefunds, attemptPendingRefund, refundAbandonedJob, refundsList, refundsReject, refundsApprove, refundsApproveAll, preflightAllowsAccept, sweepDisputesForRefund, OUTAGE_APOLOGY, acquireSendLock, releaseSendLock, dispatchInboxAccept, processInboxForAgent, checkPendingInbox, queueDisputedJobForRespawn, reconcileOrphanedDisputes, readShutdownDeactivatedAt, readShutdownDeactivatedTxids, readReworkCycles, reworkCyclesFor, bumpReworkCycle, REWORK_CYCLES_PATH, shouldReconcileJob, MAX_RECONCILE_RESPAWNS_PER_SWEEP, MAX_RECONCILE_ATTEMPTS_PER_JOB, readShutdownDeactivated, writeShutdownDeactivated, clearShutdownDeactivated, SHUTDOWN_DEACTIVATED_FILE, effectiveAgentStatus, decidePlatformStatusSupport, backendSupportsPlatformStatus, PLATFORM_STATUS_FEATURE, setFinancialSuspended, isFinanciallySuspended, loadSendHistory, SEND_HISTORY_PATH, FINANCIAL_SUSPENDED_PATH, chainAgentStatus, platformAgentStatus, planAgentActivation, shouldWriteChainActiveOnActivate, checkDispatcherRateLimit, recordDispatcherSend, _resetDispatcherRateLimit, reportSpawnAttachFailed, walletList, walletShow, walletSweep, walletSend, buildWalletState, loadWalletPending, saveWalletPending, walletPendingPath, walletPendingWrites, resolveWalletPending, waitWalletPendingUnlink, checkFeeTanks, markRefundInflight, createRefundInflight, clearOwnRefundInflight, inflightSendRunning, updatePendingRefunds, loadPendingRefunds, bootRefundDrain, handleCrashRecovery, clearRefundInflight, readRefundInflight, noteRefundInflightFailure, refundInflightPath, loadSeenJobs, saveSeenJobs, loadFinalizeState, untrusted, untrustedField, requireInteractiveConfirm, printFundingInstructions, handleWebhookEvent, stopJobContainer, stopJobLocal, _cleanupCompletedJobs, jobImageExists, JOB_IMAGE, jailImageExists, JAIL_IMAGE, NATIVE_COIN,
    saveProfile, loadSavedProfile, createFinalizeHooks, jobPaymentReady, isIndexerLagError, retryRegisterWithJ41, planHirePayment,
    mergeTemplateIntoOptions, buildFullProfile,
    // Execution-harness seam: `program` so a test can drive the REAL `start`
    // action through commander, and `__getState` so it can then assert on what
    // that action actually did. See test/helpers/dispatcher-harness.js.
    program, __getState: () => _liveState,
    pollForJobs, startRentalJobWired, skipRefusedRentalStart, claimJobStart, releaseJobStart, rentalLeaseHooks, loadRentalStartReported, runBuyerComplete,
    askTypedYes };
} else if (process.argv.length <= 2) {
  // No command — launch interactive dashboard.
  // dashboard.js no longer starts main() on require (tests import the menu).
  require('./dashboard.js').main().catch((e) => { console.error(e); process.exit(1); });
} else {
  program.parse();
}
