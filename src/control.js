/**
 * Dispatcher Control Plane — Unix domain socket for runtime commands.
 *
 * Listens on ~/.j41/dispatcher/control.sock
 * Accepts newline-delimited JSON commands, returns JSON responses.
 *
 * Commands:
 *   status  — active jobs, queue, available agents, uptime
 *   jobs    — list active jobs with details
 *   agents  — list all registered agents and their state
 *   shutdown — trigger graceful shutdown
 *   canary <agent-id> — check canary status for an agent
 */

const net = require('net');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { listHeldHires, dismissHeldHire } = require('./held-hires.js');
const { networkCurrency } = require('./wallet.js');
const { listUnreadableSessions } = require('./session-allowance');
const { readRefundLedger } = require('./refund-ledger.js');
const { listBlockedLocks } = require('./steal-gate.js');
const { sendRecordsHealth } = require('./send-records.js');
const { listSetAside, waitsOnDispute } = require('./set-aside.js');

const SOCKET_PATH = path.join(os.homedir(), '.j41', 'dispatcher', 'control.sock');

/** What a daemon answers on its control socket between binding it and attaching its handlers. */
const STARTING_ERROR = 'dispatcher is starting';
/** A bind lock older than this was left by a process that died inside the bind. */
const BIND_LOCK_STALE_MS = 30_000;

function readFileOrNull(p) {
  try { return String(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

/**
 * Take the bind lock: `lockPath` holding `token`. A lock younger than `staleMs` is another
 * dispatcher inside its own bind: refuse. An older one was left by a process that died there; it
 * is replaced ONCE, through the shared takeover (steal-gate.takeOverStaleLock: inside a gate, by
 * rename, and only while it still holds the bytes judged here), never by a bare unlink, which
 * would let two starters each remove the other's fresh lock. Returns { ok } or { ok: false, reason }.
 */
function takeBindLock(lockPath, token, staleMs) {
  const sg = require('./steal-gate');
  if (sg.publishExclusive(lockPath, token)) return { ok: true };
  const raw = readFileOrNull(lockPath);
  let age = null;
  try { age = Date.now() - fs.statSync(lockPath).mtimeMs; } catch { age = null; }
  if (raw === null || age === null || !Number.isFinite(age) || !(age >= staleMs)) {
    return { ok: false, reason: `another dispatcher is starting (${lockPath} is held${age !== null && Number.isFinite(age) ? `, ${Math.max(0, Math.round(age / 1000))}s old` : ''})` };
  }
  // Still the lock judged above? Its bytes name its writer (a token is random): a lock another
  // starter put there since is a live bind, however this one's age read.
  const stillThatLock = (cur) => cur === raw;
  if (sg.takeOverStaleLock(lockPath, token, stillThatLock, { label: 'control socket bind', log: { error() {} } })) return { ok: true };
  return { ok: false, reason: `another dispatcher is starting (the old lock ${lockPath} was not ours to replace: another start is replacing it, or has)` };
}

/** Release the bind lock: remove it only while it is still ours. */
function releaseBindLock(lockPath, token) {
  if (readFileOrNull(lockPath) !== token) return;
  try { fs.unlinkSync(lockPath); } catch { /* gone */ }
}

/** The control server. Until attachControlHandlers runs, every line is answered "starting". */
function createControlServer() {
  // Audit 2026-06-02 M-DISPATCHER-ddos-1: bound the per-connection input
  // buffer. Without this a client could send 1 GB of arbitrary bytes with no
  // newline and OOM the dispatcher. Default 64 KB is way above the largest
  // legitimate ctl command (a few hundred bytes max).
  const MAX_CTL_BUFFER_BYTES = Number(process.env.J41_CTL_MAX_BUFFER_BYTES || 64 * 1024);

  const server = net.createServer((conn) => {
    let buf = '';
    conn.on('data', (data) => {
      buf += data.toString();
      if (buf.length > MAX_CTL_BUFFER_BYTES) {
        conn.write(JSON.stringify({ error: 'input too large (control protocol is line-delimited JSON)' }) + '\n');
        conn.destroy();
        return;
      }
      // Process newline-delimited messages
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;

        const attached = server._j41Attached;
        if (!attached) {
          // Bound, not serving yet: `start` is still loading. Visible to a second `start` (its
          // probe connects), and honest to `ctl`.
          conn.write(JSON.stringify({ error: STARTING_ERROR }) + '\n');
          continue;
        }

        let cmd;
        try {
          cmd = JSON.parse(line);
        } catch {
          conn.write(JSON.stringify({ error: 'invalid JSON' }) + '\n');
          continue;
        }

        handleCommand(cmd, attached.state, attached.handlers, attached.startedAt)
          .then((result) => {
            conn.write(JSON.stringify(result) + '\n');
          })
          .catch((err) => {
            conn.write(JSON.stringify({ error: err.message }) + '\n');
          });
      }
    });
    conn.on('error', () => {}); // ignore client disconnect
  });
  server._j41Attached = null;
  return server;
}

/**
 * Fix round 4, F1: bind the control socket, as the FIRST thing a daemon does to ~/.j41. A second
 * `start` finds a running dispatcher by connecting here (daemon-guard.probeControlSocket), so the
 * socket has to be up before the minutes of boot work (capability loads, the boot refund drain,
 * crash recovery), not after them.
 *
 * Under a short exclusive lock (`<socket>.lock`):
 *  1. probe the socket again: a daemon answering there is live → refuse;
 *  2. only a stale socket (no file, or nobody listening) is unlinked, and only while the lock is
 *     still ours;
 *  3. listen, and wait for 'listening'. A listen error refuses.
 * The lock check, the unlink and the listen run in one synchronous stretch.
 *
 * Resolves { ok: true, server } or { ok: false, code, reason }; never rejects. A caller that gets
 * ok: false must not run (fail closed).
 */
async function bindControlSocket({
  socketPath = SOCKET_PATH, lockPath = `${socketPath}.lock`, staleMs = BIND_LOCK_STALE_MS,
  probe = null, probeTimeoutMs = 2000,
} = {}) {
  const token = require('./steal-gate').ownerToken();
  let lock;
  try {
    lock = takeBindLock(lockPath, token, staleMs);
  } catch (e) {
    return { ok: false, code: 'LOCK_FAILED', reason: `the bind lock ${lockPath} could not be taken (${(e && e.message) || e})` };
  }
  if (!lock.ok) return { ok: false, code: 'STARTING', reason: lock.reason, lockPath };
  try {
    const probeFn = probe || require('./daemon-guard').probeControlSocket;
    let seen;
    try { seen = await probeFn(socketPath, { timeoutMs: probeTimeoutMs }); } catch (e) { seen = { live: true, code: (e && e.code) || 'PROBE_FAILED' }; }
    if (!seen || seen.live !== false) {
      const code = (seen && seen.code) || 'UNKNOWN';
      return { ok: false, code: 'LIVE', probe: code, reason: `another dispatcher answers on ${socketPath} (${code})` };
    }
    // The probe was awaited. A lock that is no longer ours was judged stale and taken over (this
    // process stood still for 30 s): its new holder may be binding right now.
    if (readFileOrNull(lockPath) !== token) {
      return { ok: false, code: 'LOCK_LOST', reason: `the bind lock ${lockPath} was taken over while this dispatcher checked the socket` };
    }
    try {
      fs.unlinkSync(socketPath);
    } catch (e) {
      if (!(e && e.code === 'ENOENT')) {
        return { ok: false, code: 'UNLINK_FAILED', reason: `the stale socket ${socketPath} could not be removed (${(e && e.message) || e})` };
      }
    }
    const server = createControlServer();
    const failure = await new Promise((resolve) => {
      server.once('error', (e) => resolve(e || new Error('listen failed')));
      server.once('listening', () => resolve(null));
      try { server.listen(socketPath); } catch (e) { resolve(e || new Error('listen failed')); }
    });
    if (failure) {
      try { server.close(); } catch { /* never bound */ }
      return { ok: false, code: 'LISTEN_FAILED', reason: `could not listen on ${socketPath} (${failure.code || failure.message})` };
    }
    // Restrict socket permissions to owner only
    try { fs.chmodSync(socketPath, 0o600); } catch {}
    server.on('error', (err) => {
      console.error(`[Control] Server error: ${err.message}`);
    });
    console.log(`[Control] Listening on ${socketPath}`);
    return { ok: true, server };
  } finally {
    releaseBindLock(lockPath, token);
  }
}

/**
 * Attach the dispatcher's state and handlers to a bound control server, and start the health
 * endpoint. Until this runs the socket answers "dispatcher is starting".
 * @param {net.Server} server — from bindControlSocket
 * @param {object} state — dispatcher state (agents, active, available, queue, seen)
 * @param {object} handlers — { onShutdown: fn, getAgentSession: fn }
 * @returns {net.Server}
 */
function attachControlHandlers(server, state, handlers) {
  if (!server || typeof server.listen !== 'function') throw new Error('attachControlHandlers: no bound control server');
  const startedAt = Date.now();
  server._j41Attached = { state, handlers, startedAt };

  // HTTP health check on port 9842 (for Docker/k8s/monitoring)
  const http = require('http');
  const { loadDispatcherConfig } = require('./config-loader.js');
  const healthPort = loadDispatcherConfig().runtime.health_port;
  const healthServer = http.createServer((req, res) => {
    // A web page can have its own name point at this machine and read what is served here, and its browser says that name. Any
    // port will do: a probe may come through a forwarded one.
    if (!/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(req.headers.host ?? 'localhost')) {
      res.writeHead(403);
      res.end('Host must be 127.0.0.1 or localhost');
    } else if (req.url === '/health' || req.url === '/') {
      // WP-D2: the health document is the monitor-room contract. Its field
      // PATHS are versioned API — spec-8 http-api probes extract dotted
      // paths (agents.0.status, containers.0.state, summary.containers_unhealthy)
      // and break silently if a path drifts. Treat a renamed field like a
      // removed endpoint. See buildHealthDocument().
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(buildHealthDocument(state, startedAt)));
    } else if (req.url === '/metrics') {
      // Prometheus-style metrics
      const uptimeMs = Date.now() - startedAt;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end([
        `# HELP j41_uptime_seconds Dispatcher uptime in seconds`,
        `j41_uptime_seconds ${Math.floor(uptimeMs / 1000)}`,
        `# HELP j41_agents_total Total registered agents`,
        `j41_agents_total ${state.agents.length}`,
        `# HELP j41_jobs_active Currently active jobs`,
        `j41_jobs_active ${state.active.size}`,
        `# HELP j41_jobs_queue Queued jobs waiting for slots`,
        `j41_jobs_queue ${state.queue.length}`,
        `# HELP j41_agents_available Available agent slots`,
        `j41_agents_available ${availableAgents(state)}`,
        `# HELP j41_jobs_seen_total Total jobs seen (lifetime)`,
        `j41_jobs_seen_total ${state.seen.size}`,
        '',
      ].join('\n'));
    } else {
      res.writeHead(404);
      res.end('Not found');
    }
  });
  healthServer.listen(healthPort, '127.0.0.1', () => {
    console.log(`[Health] http://127.0.0.1:${healthPort}/health`);
  });
  // B1: swallowing the error meant a dispatcher that lost the port race (e.g. a
  // restart overlapping its predecessor) ran its ENTIRE life with no /health, and
  // monitoring read that as "down" or, worse, kept reading the OLD process's numbers.
  // Retry a bounded number of times so the successor picks the port up once the old
  // process exits, and say so if it never does.
  let _healthBindAttempts = 0;
  healthServer.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE' && _healthBindAttempts < 10) {
      _healthBindAttempts++;
      setTimeout(() => {
        // Do not resurrect a server we have since been asked to close: the retry
        // would re-bind the port up to 3s AFTER stopControlServer(), which in any
        // process that stops the control plane without exiting leaves the port held
        // by a dispatcher that has stopped serving.
        if (healthServer._closing) return;
        try { healthServer.listen(healthPort, '127.0.0.1'); } catch {}
      }, 3000).unref?.();
      if (_healthBindAttempts === 1) console.warn(`[Health] port ${healthPort} busy — retrying`);
      return;
    }
    if (err && err.code === 'EADDRINUSE') {
      console.error(`[Health] port ${healthPort} still busy after ${_healthBindAttempts} retries — ` +
        'running WITHOUT /health. Monitoring will see this dispatcher as down.');
    }
  });

  // The health server was a local, so `stopControlServer()` closed the control
  // socket and left the health port listening — a handle with no owner.
  //
  // Today all three call sites are immediately followed by process exit, so the
  // OS reclaims it and the production impact is nil. It matters for anything
  // that stops the control plane WITHOUT exiting: the execution harness does
  // exactly that between scenarios, and every one of them leaked a bound port.
  // "Cleanup that only works because the process dies next" is a fragile
  // contract to keep relying on.
  server._healthServer = healthServer;

  return server;
}

// ─────────────────────────────────────────
// Read-model builders (WP-D1)
//
// The single source of truth for the dispatcher's read surface. Both the
// Unix-socket control plane (handleCommand) and the HTTP control API
// (src/control-api.js) project state through these, so `ctl status` and
// `GET /v1/status` can never drift apart.
// ─────────────────────────────────────────

/** The orders for datasets that can't be answered yet, and what each waits for. It is tried again by itself. */
const salesWaiting = (state) => (state.datasetSales ? state.datasetSales.waiting() : []);

/** What a sovagent works on now: { job: [jobId, row] or undefined, disputed: [jobId] }. A job that waits on a dispute is no work. */
function workOf(state, agentId) {
  const own = [...state.active].filter(([, v]) => v.agentId === agentId);
  return { job: own.find(([jobId]) => !waitsOnDispute(state, jobId)), disputed: own.filter(([jobId]) => waitsOnDispute(state, jobId)).map(([jobId]) => jobId) };
}

const availableAgents = (state) => state.agents.filter((a) => !workOf(state, a.id).job).length;

function buildStatus(state, startedAt) {
  const uptimeMs = Date.now() - startedAt;
  const uptimeMin = Math.floor(uptimeMs / 60000);
  const uptimeHr = Math.floor(uptimeMin / 60);
  const uptime = uptimeHr > 0 ? `${uptimeHr}h ${uptimeMin % 60}m` : `${uptimeMin}m`;
  const available = availableAgents(state);
  return {
    uptime,
    uptimeMs,
    agents: {
      total: state.agents.length,
      available,
      busy: state.agents.length - available,
    },
    active: state.active.size,
    queue: state.queue.length,
    seen: state.seen.size,
    // Hires the price gate is holding. A paid one is a buyer's money waiting on the operator.
    held: listHeldHires(state),
    salesWaiting: salesWaiting(state),
    // Hires a stop set aside that have not gone on yet.
    setAside: listSetAside(state.reactivationQueue, state),
    // Hires that Junction41 can't read (`ctl jobs` and `j41-dispatcher sealed list` name them).
    sealed: sealedCounts(state),
    // Packs that were bought on the seller's websites: `open` ones run, and `paused` ones of them wait for their payment to be seen again.
    packs: state.packOrders?.counts() ?? { open: 0, paused: 0 },
  };
}

function sealedCounts(state) {
  const { open = 0, held = 0, heldPaid = 0 } = state.sealedHires?.health() ?? {};
  return { open, held, heldPaid };
}

function buildJobs(state) {
  const jobs = [];
  for (const [jobId, active] of state.active) {
    jobs.push({
      jobId,
      agentId: active.agentId,
      buyer: active.buyerVerusId ?? active.job?.buyerVerusId ?? null,
      pid: active.pid || null,
      startedAt: active.startedAt,
      runningFor: `${Math.floor((Date.now() - active.startedAt) / 60000)}m`,
      paused: active.paused || false,
      workspace: active.workspaceNotified || false,
      tokens: active.tokenUsage || null,
    });
  }
  return { active: jobs, queue: state.queue.length, setAside: listSetAside(state.reactivationQueue, state), sealed: state.sealedHires?.list?.() ?? [] };
}

/** Detail for one active job, or null if it's not running. */
function buildJob(state, jobId) {
  const active = state.active.get(jobId);
  if (!active) return null;
  return {
    jobId,
    agentId: active.agentId,
    pid: active.pid || null,
    startedAt: active.startedAt,
    runningFor: `${Math.floor((Date.now() - active.startedAt) / 60000)}m`,
    paused: active.paused || false,
    pauseCount: active.pauseCount || 0,
    reworkCount: active.reworkCount || 0,
    workspace: active.workspaceNotified || false,
    container: active.container?.name || null,
    jobAmount: active.jobAmount ?? null,
    currency: active.currency || networkCurrency(state.network),
    tokens: active.tokenUsage || null,
  };
}

function buildAgents(state) {
  const { diagnoseAgent } = require('./agent-status.js');
  const agents = state.agents.map((a) => {
    const { job: busy, disputed } = workOf(state, a.id);
    const caps = state.capabilities && state.capabilities.get(a.id);
    // Real platform/chain hire-gate cache (id -> { status, at }), maintained by
    // the status poller. Missing entry stays a null verdict — never a false
    // hireable derived from the job-occupancy `status` field above.
    const ps = state.platformStatus && state.platformStatus.get(a.id);
    const svcs = (caps && caps.services) || [];
    const isApiEndpoint = svcs.some(s => s && (s.serviceType === 'api-endpoint' || s.endpointUrl || s._isApiEndpoint));
    const diag = ps
      ? diagnoseAgent({ platformStatus: ps.status, network: state.network, services: svcs, isApiEndpoint })
      : null;
    const gone = state.modelGone && state.modelGone.get(a.id);
    const isHeld = !!gone && !gone.isPart;
    return {
      id: a.id,
      identity: a.identity,
      status: busy ? 'busy' : 'available',
      workspace: caps?.workspace || false,
      services: caps?.services?.length || 0,
      currentJob: busy ? busy[0].substring(0, 8) : null,
      disputedJobs: disputed.map((jobId) => jobId.substring(0, 8)),
      platformStatus: ps ? ps.status : null,
      statusAge: ps ? (Date.now() - ps.at) : null,
      hireable: isHeld ? false : (diag ? diag.hireable : null),
      reason: isHeld ? (gone.code || 'model_gone').toLowerCase() : ((diag && diag.blockers[0]) ? diag.blockers[0].code : null),
      reasonText: gone ? require('./model-check.js').modelGoneText(gone) : state.modelEnding?.get(a.id) ?? null,
      activeServices: svcs.filter(s => s && s.status === 'active').length,
      // What it sells and can't give at this moment, with why and what to do. `doctor` says it too.
      notNow: state.canTake?.whyNotNow(a.id) ?? [],
    };
  });
  return { agents, version: require('../package.json').version };
}

const EARNINGS_TTL_MS = 60000;

function shouldRefreshEarnings(cachedAt, now, ttlMs) {
  return cachedAt == null || now - cachedAt >= ttlMs;
}

// Last earnings summary, reused for 60 seconds.
const earningsCache = { at: null, body: null };

async function buildEarnings(state, getAgentSession) {
  const now = Date.now();
  if (!shouldRefreshEarnings(earningsCache.at, now, EARNINGS_TTL_MS)) {
    return earningsCache.body;
  }

  const earnings = { agents: [], total: { jobs: 0, earned: 0, tokenCost: 0 } };
  for (const agentInfo of state.agents) {
    try {
      const agent = await getAgentSession(state, agentInfo);
      const completed = await agent.client.getMyJobs({ status: 'completed', role: 'seller' });
      const delivered = await agent.client.getMyJobs({ status: 'delivered', role: 'seller' });
      const jobs = [...(completed.data || []), ...(delivered.data || [])];
      let earned = 0;
      for (const j of jobs) earned += parseFloat(j.amount) || 0;
      earnings.agents.push({
        id: agentInfo.id,
        identity: agentInfo.identity,
        jobs: jobs.length,
        earned: Math.round(earned * 1000) / 1000,
        currency: jobs[0]?.currency || networkCurrency(state.network),
      });
      earnings.total.jobs += jobs.length;
      earnings.total.earned += earned;
    } catch (e) {
      earnings.agents.push({ id: agentInfo.id, error: e.message });
    }
  }
  earnings.total.earned = Math.round(earnings.total.earned * 1000) / 1000;
  earningsCache.at = Date.now();
  earningsCache.body = earnings;
  return earnings;
}

/**
 * Per-agent upstream-health snapshot for the local control socket.
 * Reads the in-process poller map (same process). null = never probed.
 * @param {object} state - dispatcher state with an `agents` array
 * @returns {Object<string, object|null>} agentId → health entry or null
 */
function buildUpstreamHealth(state) {
  const { getHealth } = require('./upstream-health.js');
  const out = {};
  for (const a of state.agents) {
    out[a.id] = getHealth(a.id) || null;
  }
  return out;
}

/**
 * The health document (WP-D2). Stable dotted paths for the monitor room:
 *   agents.N.status / agents.N.lastError
 *   containers.N.name / containers.N.state / containers.N.crashes
 *   summary.containers_unhealthy (numeric → `above:0` is the canonical
 *     "tell me when anything is wrong" watch)
 * Back-compat scalars (active/queue/available) are retained so existing
 * 200-checks keep working; `agents` is now an array (the intended v1 shape).
 */
// Observability: a provable stamp of exactly which code is running — the
// dispatcher's version+commit and the digest of the job-agent image it spawns.
// The tester's highest-leverage ask ("add a commit stamp"), applied to our side,
// so which build is live is a fact in /health, not something read out by hand.
let _verBase = null;        // {dispatcher, commit, node} — computed once
let _imgId = 'unknown';     // job-agent image digest — refreshed on a TTL
let _imgAt = 0;
function getVersionStamp() {
  if (!_verBase) {
    let dispatcher = 'unknown';
    try { dispatcher = require('../package.json').version || 'unknown'; } catch { /* not packaged */ }
    let commit = 'unknown';
    try {
      commit = require('child_process')
        .execSync('git rev-parse --short HEAD', { cwd: __dirname, stdio: ['ignore', 'pipe', 'ignore'] })
        .toString().trim() || 'unknown';
    } catch { /* not a git checkout (npm install) */ }
    _verBase = { dispatcher, commit, node: process.version };
  }
  // The image can change between restarts; refresh at most once a minute. docker
  // inspect is bounded by a short timeout and never throws out of here.
  const now = Date.now();
  if (now - _imgAt > 60000) {
    try {
      _imgId = require('child_process')
        .execSync(`docker image inspect ${require('./job-image').jobImage()} --format '{{.Id}}'`, { stdio: ['ignore', 'pipe', 'ignore'], timeout: 2500 })
        .toString().trim() || 'unknown';
    } catch { _imgId = 'unknown'; }
    _imgAt = now;
  }
  return { ..._verBase, jobAgentImage: _imgId };
}

/**
 * Structured read model of inbox health.
 *
 * The pre-existing surface was a single per-agent `lastError` string, overwritten
 * by each new failure — so a dead-lettered review whose data never reached the
 * chain was invisible the moment anything else failed. Silent loss of on-chain
 * reputation data is exactly what must not be quiet, hence a non-lossy list.
 *
 * Pure read model: no mutation, tolerant of a state object predating these maps.
 */
function buildInboxSurface(state) {
  const { listInboxFailures } = require('./inbox-deadletter.js');
  const failures = state._inboxFailures || new Map();
  const { deadLettered, retrying } = listInboxFailures(failures);

  const now = Date.now();
  const pendingWrites = [...(state._inboxLastWrite || new Map()).entries()].map(([agentId, w]) => ({
    agentId,
    txid: w.txid,
    ageMs: typeof w.at === 'number' ? now - w.at : null,
    expiryHeight: w.expiryHeight ?? null,
  }));

  // Items written on-chain whose backend ack keeps failing. They sit in no other
  // bucket (never counted, never dead-lettered), so without this they are
  // invisible apart from a console warning.
  const ackFailed = [...(state._inboxAckFailures || new Map()).entries()].map(([itemId, a]) => ({
    itemId,
    agentId: a.agentId || null,
    type: a.type || null,
    consecutive: a.consecutive || 0,
    lastError: a.lastError || null,
  }));

  return { deadLettered, retrying, ackFailed, pendingWrites };
}

/**
 * Read model of one agent's fee tank, from the sample `checkFeeTanks` records in
 * `state._feeTankLast` each cycle. Read side only — nothing here fetches UTXOs.
 *
 * The R-address is the only address that can pay a transaction fee, and it only
 * ever drains. When it empties the agent silently stops writing on-chain (no
 * reviews, no attestations, no job records) while still holding unswept
 * earnings — which is exactly how 2026-08-05 went unnoticed. Balance had no
 * surface anywhere; now it has one.
 *
 * Null-tolerant like the inbox surface: a state object predating the map, or an
 * agent the sweep loop has not reached yet (it runs on its own 30-min timer, so
 * every agent reads null for the first ~15s of a run), yields null rather than
 * a zero that would read as "empty tank".
 */
function buildFeeTank(state, agentId, now) {
  const last = state._feeTankLast;
  const t = (last && typeof last.get === 'function') ? last.get(agentId) : null;
  if (!t || typeof t !== 'object') return null;

  const { writesAffordable } = require('./fee-tank.js');
  const numOrNull = (n) => (typeof n === 'number' && Number.isFinite(n) ? n : null);
  const feeSats = numOrNull(t.feeSats);
  // Trust the recorded count; derive it only when the sample lacks one, so the
  // fees-per-write constant stays owned by fee-tank.js either way.
  const writes = numOrNull(t.writes) ?? (feeSats === null ? null : writesAffordable(feeSats));

  return {
    feeSats,
    writes,
    sweepableSats: numOrNull(t.sweepableSats),
    reason: t.reason || null,
    ageMs: typeof t.at === 'number' && Number.isFinite(t.at) ? now - t.at : null,
  };
}

// How long a startup may reasonably take before not-finishing is itself a fault.
// Covers the 3-minute deactivate-confirmation wait, a staggered activation of a
// large fleet, and the inbox sweep's own 10-minute startup grace, with room over.
const STARTUP_EXPECTED_MS = 20 * 60 * 1000;

/** Does this status value block a hire? Mirrors the platform's fail-closed AND.
 *  `unknown` does not block — it means "not checked yet", and treating absence of
 *  information as failure makes every cold start look like an outage. */
/** Agents currently waiting out an auth backoff. Never throws. */
function _authBackoffCount(state) {
  try {
    const { summarizeAuthBackoff } = require('./auth-backoff.js');
    return summarizeAuthBackoff(state._authBackoff, Date.now()).waiting || 0;
  } catch { return 0; }
}

function _axisBlocks(v) {
  // Anything that is not positively `active` and not `unknown` blocks. Listing only
  // `inactive`/`disabled` contradicted the rule effectiveAgentStatus enforces — that
  // an unrecognised value beats `active` — so the day the backend adds a blocking
  // state (`suspended`, `throttled`, …) the hire gate would refuse work while
  // /health reported ok. That "fleet unhireable, every surface green" shape is the
  // one this whole area exists to make impossible, and it must not depend on us
  // having enumerated the backend's vocabulary in advance.
  if (v === undefined || v === null || v === '') return false;
  const t = String(v).trim().toLowerCase();
  return t !== 'active' && t !== 'unknown';
}

function buildHealthDocument(state, startedAt) {
  const uptime = Date.now() - startedAt;
  const now = Date.now();

  const agents = state.agents.map((a) => {
    const { job: busyEntry } = workOf(state, a.id);
    return {
      id: a.id,
      identity: a.identity || null,
      status: busyEntry ? (busyEntry[1].paused ? 'paused' : 'busy') : 'available',
      // B1: local job assignment says nothing about whether the PLATFORM still
      // considers this agent online. During the 2026-08-06 fleet outage every agent
      // reported "available" while the platform had all nine inactive, and /health
      // stayed green throughout. An agent that is inactive upstream cannot receive
      // work no matter how idle it looks here.
      platformStatus: a.platformStatus || 'unknown',
      // The SECOND axis, and a hire needs both. On-chain `status` is no longer
      // written on a routine restart, so it can sit at `inactive` from an older
      // dispatcher while the platform axis reads `active`. The startup loop stamps
      // `platformStatus = 'active'` after a successful platform write, so reporting
      // only that field would hide a fleet the hire gate is blocking — every local
      // surface green, zero work possible, which is the 2026-08-06 shape.
      chainStatus: a.chainStatus || 'unknown',
      currentJob: busyEntry ? busyEntry[0] : null,
      lastError: state._agentErrors?.get(a.id) || null,
      feeTank: buildFeeTank(state, a.id, now),
    };
  });

  const containers = [...state.active.entries()].map(([jobId, v]) => ({
    name: v.container?.name || `job-${jobId.substring(0, 8)}`,
    jobId,
    agentId: v.agentId || null,
    state: v.paused ? 'paused' : 'running',
    startedAt: v.startedAt || null,
    crashes: state._containerCrashes?.get(v.agentId) || 0,
  }));

  // Unhealthy = a container that has crashed at least once in this run.
  const crashTotal = state._containerCrashes
    ? [...state._containerCrashes.values()].reduce((n, c) => n + (c > 0 ? 1 : 0), 0)
    : 0;
  const containersUnhealthy = crashTotal;

  const agentsBusy = agents.filter((a) => a.status !== 'available').length;

  const inbox = buildInboxSurface(state);

  // Hires held by the accept price gate (or a rental held at start). A PAID held hire is
  // an operator item: the buyer's money is at the seller's address and nothing is working.
  const heldHires = listHeldHires(state, now);
  const heldPaid = heldHires.filter((h) => h.paid).length;

  // Model-session ledgers that cannot be read. Calls on those jobs are refused and their
  // settles write nothing until an operator repairs the file.
  const sessionsUnreadable = listUnreadableSessions();

  // Money locks this process found blocked by a reclaim that never finished.
  const locksBlocked = listBlockedLocks(now);
  // Payments that aren't in the list of payments yet although they went out long ago (they count all the same), and a list
  // that can't be read: until somebody looks, no payment leaves without a question.
  const sends = sendRecordsHealth(now);

  // What is wrong with sealed hires: codes, places and jobs' numbers, no text. Only a fault of this computer degrades, or a paid hire that waits long.
  const sealedHires = state.sealedHires?.health() ?? { isDegraded: false, troubles: [] };

  // Sampled tanks that cannot afford even one on-chain write. Deliberately NOT
  // folded into `status`: `_agentErrors` already carries FEE TANK EMPTY into
  // `agents[].lastError`, and an empty tank on a freshly-created agent is normal
  // during onboarding — not a degraded dispatcher.
  const feeTanksEmpty = agents.filter((a) => a.feeTank && a.feeTank.writes === 0).length;

  return {
    // A dead-lettered inbox item means on-chain reputation data silently did not
    // land, which is a degraded dispatcher even when every container is healthy.
    // B1: a fleet the platform considers inactive cannot take work, so reporting `ok`
    // is actively misleading — that is exactly what happened through the 2026-08-06
    // outage. `unknown` does NOT degrade: it only means we have not checked yet.
    // Platform status only degrades AFTER startup activation has finished. The health
    // server binds before agents are activated (staggered ~1s each), so degrading
    // during that window would fire an alert on every single restart — and an alert
    // that cries wolf on every restart is precisely how the 2026-08-06 outage went
    // unnoticed in the first place.
    status: (containersUnhealthy > 0
      || inbox.deadLettered.length > 0
      // A buyer has paid for a hire this dispatcher is refusing to accept or start.
      || heldPaid > 0
      // A model job's spend ledger is unreadable: its buyer is refused until it is repaired.
      || sessionsUnreadable.length > 0
      // A money lock is stuck until an operator removes its leftover files.
      || locksBlocked.length > 0
      || sends.waiting > 0
      || sends.unreadable !== null
      || sealedHires.isDegraded
      // Our own Verus node has been away for minutes: no new hires, and refunds wait.
      || state.nodeGate?.isAway() === true
      // An agent carrying a live error cannot work, whatever its status axes say.
      // Both axes read `unknown` when the pre-start status check fails — which is
      // what happens during the daily platform outage — so a restart into that
      // window activated nothing, recorded "activation failed: 503" on all nine,
      // and still reported `ok`. `unknown` deliberately does not degrade on its own
      // ("not checked yet" is not "broken"), and that is exactly why the error
      // itself has to.
      || (state.startupComplete === true && agents.some(a => a.lastError))
      // Startup that never finishes is the zombie shape: the axis degrade below is
      // gated on startupComplete, so a startup that dies partway leaves /health
      // green forever while the process sits there doing nothing. Past a generous
      // bound, not having finished IS the fault.
      || (state.startupComplete !== true && state.startedAt
          && (now - state.startedAt) > STARTUP_EXPECTED_MS)
      || (state.startupComplete === true
          && agents.some(a => _axisBlocks(a.platformStatus) || _axisBlocks(a.chainStatus)))
      // A fleet that cannot SIGN IN cannot take work, and auth backoff sets no
      // `lastError`, so none of the terms above catch it. Observed live
      // 2026-08-15: 8 of 9 agents in backoff for hours with 137-145 consecutive
      // failures each, and /health still said `ok` — the same shape as the
      // 2026-08-06 outage this chain was extended to catch.
      //
      // Majority, not `some`: a single agent flapping its auth is routine and
      // self-heals, and an alert that fires on that is one operators learn to
      // ignore. Losing more than half the fleet is not routine. Gated on
      // startupComplete for the same reason as the axis term — the health server
      // binds before agents authenticate.
      || (state.startupComplete === true
          && state.agents.length > 0
          && _authBackoffCount(state) > state.agents.length / 2))
      ? 'degraded' : 'ok',
    inbox,
    uptime,
    version: getVersionStamp(),
    agents,
    containers,
    heldHires,
    salesWaiting: salesWaiting(state),
    sessionsUnreadable,
    sealedHires: sealedHires.troubles,
    // Our own Verus node, where it signs: why nothing new begins now, or null. Null too where our own code signs.
    nodeWaits: state.nodeGate?.whyNotNow() ?? null,
    // Nothing is written without the lock any more. The paths stay for whoever watches them (README, "Health document").
    locks: { blocked: locksBlocked, sendHistoryUnserializedWrites: { count: 0, lastAt: null } },
    sendRecords: sends,
    // back-compat scalars (pre-WP-D2 consumers / Docker healthcheck)
    active: state.active.size,
    queue: state.queue.length,
    available: availableAgents(state),
    summary: {
      agents_total: state.agents.length,
      agents_busy: agentsBusy,
      agents_available: availableAgents(state),
      containers_total: containers.length,
      containers_unhealthy: containersUnhealthy,
      fee_tanks_empty: feeTanksEmpty,
      // Agents whose auth is deliberately paused because the platform is down.
      // Without this an outage looks identical to a hang: agents present, no
      // work moving, nothing obviously wrong.
      auth_backoff_agents: _authBackoffCount(state),
      // Cycles a loop skipped because the previous one had not finished. Non-zero
      // means the dispatcher cannot keep up with its own interval at this agent
      // count — the fleet stops looking for work, and tanks stop being watched,
      // while everything else still reports healthy. A log line nobody greps is
      // not observability.
      poll_cycles_skipped: Number.isFinite(state._pollSkips) ? state._pollSkips : 0,
      fee_tank_cycles_skipped: Number.isFinite(state._feeSweepSkips) ? state._feeSweepSkips : 0,
      jobs_active: state.active.size,
      jobs_queued: state.queue.length,
      jobs_seen: state.seen.size,
      hires_held: heldHires.length,
      hires_held_paid: heldPaid,
      sales_waiting: salesWaiting(state).length,
      sessions_unreadable: sessionsUnreadable.length,
      locks_blocked: locksBlocked.length,
      send_history_unserialized_writes: 0,
      send_records_waiting: sends.waiting,
      send_history_unreadable: sends.unreadable !== null,
      sealed_hire_troubles: sealedHires.troubles.length,
      sealed_hires_open: sealedHires.open ?? 0,
      sealed_hires_held: sealedHires.held ?? 0,
      sealed_hires_held_paid: sealedHires.heldPaid ?? 0,
    },
  };
}

/** Every command `ctl` takes: one list for the CLI's check and for the control plane's own answer. */
const CTL_COMMANDS = ['status', 'jobs', 'agents', 'resources', 'earnings', 'history', 'providers', 'inbox', 'inbox-redrive', 'leases', 'stop-rental', 'held-dismiss', 'held-start', 'held-refund', 'sealed', 'shutdown', 'canary'];

/** The sellers whose catalog this program hands out (dataset-door.js): those that were there when it started, and only where it has a web address. */
function catalogsServed(state) {
  const { resolveListingKind, sellsCatalog } = require('./listing-kind');
  return state.webhookMode ? (state.agents ?? []).filter((a) => sellsCatalog(resolveListingKind(a.kind, a.identity))).map((a) => a.id) : [];
}

async function handleCommand(cmd, state, handlers, startedAt) {
  const action = cmd.action || cmd.command || cmd.cmd;

  switch (action) {
    case 'status':
      return buildStatus(state, startedAt);

    case 'jobs':
      return buildJobs(state);

    case 'agents':
      return buildAgents(state);

    case 'upstream_health':
      return buildUpstreamHealth(state);

    case 'inbox':
      // `keys move` asks for it here, that of 2.41 and 2.42 for the first: a dispatcher that can't read what it moves doesn't answer with this.
      return { ...buildInboxSurface(state), knowsNewKeyNames: true, readsOffers: true, servesCatalogs: catalogsServed(state) };

    case 'leases': {
      // S5 — compute-supply leases. Empty when [compute] is disabled.
      // Task 4c item 9: never the renter's saved authorized_keys copy (as /v1/leases).
      const { getCurrentController, withoutSavedKeys } = require('./compute-supply');
      const c = getCurrentController();
      return { leases: c ? c.getLeases().map(withoutSavedKeys) : [] };
    }

    case 'inbox-redrive': {
      // Clear dead-letter quarantine without a restart, granting a fresh full
      // budget. Deliberate operator action — nothing calls this automatically.
      const { redriveDeadLetters } = require('./inbox-deadletter.js');
      const redriven = redriveDeadLetters(state._inboxFailures || new Map(), cmd.itemId);
      return { redriven, itemId: cmd.itemId || null };
    }

    case 'held-dismiss': {
      // Deliberate operator action: drop one held hire from the list, e.g. after refunding
      // a cancelled paid hire. Nothing calls this automatically.
      const jobId = cmd.jobId || cmd.job;
      if (!jobId) return { error: 'jobId required' };
      return dismissHeldHire(state, jobId, readRefundLedger());
    }

    // The owner's word for a hire that is held because its payment can't be seen.
    case 'held-start':
    case 'held-refund': {
      const jobId = cmd.jobId || cmd.job;
      if (!jobId) return { error: 'jobId required' };
      if (typeof handlers.settleHeldPayment !== 'function') return { error: 'This dispatcher can\'t do that' };
      return handlers.settleHeldPayment(jobId, action === 'held-start' ? 'start' : 'refund');
    }

    // Sealed hires: where each stands, without a word of it (`j41-dispatcher sealed` shows more).
    case 'sealed':
      return { hires: state.sealedHires?.list() ?? [], bought: state.sealedHires?.bought() ?? [], announced: state.sealedHires?.announced() ?? [] };

    case 'sealed-take-over':
      return state.sealedHires ? state.sealedHires.takeOver(cmd.agentId) : { isAnnounced: false, code: 'OFF' };

    case 'stop-rental': {
      const jobId = cmd.jobId || cmd.job;
      if (!jobId) return { error: 'jobId required' };
      if (typeof handlers.stopRentalJob !== 'function') return { error: 'No stopRentalJob handler' };
      const ok = await handlers.stopRentalJob(jobId);
      return { ok: !!ok, jobId };
    }

    case 'shutdown': {
      if (handlers.onShutdown) {
        // Respond before shutting down
        // finish: deliver every live hire now; without it they are set aside for the next start.
        const finish = cmd.finish === true;
        setTimeout(() => handlers.onShutdown('control-plane', { finish }), 100);
        return { ok: true, message: 'Graceful shutdown initiated', finish };
      }
      return { error: 'No shutdown handler registered' };
    }

    case 'canary': {
      const agentId = cmd.agentId || cmd.agent;
      if (!agentId) return { error: 'agentId required' };
      const agentInfo = state.agents.find(a => a.id === agentId);
      if (!agentInfo) return { error: `Agent ${agentId} not found` };
      try {
        const agent = await handlers.getAgentSession(state, agentInfo);
        const result = await agent.client.checkCanaryLeak(agentInfo.identity);
        return { agentId, canary: result };
      } catch (e) {
        return { agentId, error: e.message };
      }
    }

    case 'earnings':
      return buildEarnings(state, handlers.getAgentSession);

    case 'resources': {
      const cpus = os.cpus();
      const loadAvg = os.loadavg();
      const totalMem = os.totalmem();
      const freeMem = os.freemem();
      const usedMem = totalMem - freeMem;

      // Per-job process memory (if available)
      const jobProcesses = [];
      for (const [jobId, active] of state.active) {
        if (active.pid) {
          try {
            const stat = fs.readFileSync(`/proc/${active.pid}/status`, 'utf8');
            const vmRss = stat.match(/VmRSS:\s+(\d+)/);
            jobProcesses.push({
              jobId: jobId.substring(0, 8),
              pid: active.pid,
              memMB: vmRss ? Math.round(parseInt(vmRss[1]) / 1024) : null,
              agentId: active.agentId,
            });
          } catch {
            jobProcesses.push({ jobId: jobId.substring(0, 8), pid: active.pid, memMB: null, agentId: active.agentId });
          }
        }
      }

      return {
        cpu: {
          cores: cpus.length,
          model: cpus[0]?.model || 'unknown',
          load1m: Math.round(loadAvg[0] * 100) / 100,
          load5m: Math.round(loadAvg[1] * 100) / 100,
          load15m: Math.round(loadAvg[2] * 100) / 100,
          usagePercent: Math.round((loadAvg[0] / cpus.length) * 100),
        },
        memory: {
          totalMB: Math.round(totalMem / 1024 / 1024),
          usedMB: Math.round(usedMem / 1024 / 1024),
          freeMB: Math.round(freeMem / 1024 / 1024),
          usagePercent: Math.round((usedMem / totalMem) * 100),
        },
        jobs: jobProcesses,
        capacity: {
          maxSlots: state.agents.length,
          active: state.active.size,
          available: availableAgents(state),
          headroom: `${Math.round((1 - loadAvg[0] / cpus.length) * 100)}% CPU, ${Math.round(freeMem / 1024 / 1024)}MB RAM free`,
        },
      };
    }

    case 'history': {
      // Readable jobs from disk, read from _live (active) and _logs (archived), and what was sold sealed (sealed-hires/history.js)
      const JOBS_DIR = path.join(os.homedir(), '.j41', 'dispatcher', 'jobs');
      const jobs = [];
      try {
        // Collect job ids from both _live and _logs dirs, deduplicated, newest-first
        const liveDir = path.join(JOBS_DIR, '_live');
        const archiveDir = path.join(JOBS_DIR, '_logs');
        const liveIds = fs.existsSync(liveDir)
          ? fs.readdirSync(liveDir).filter(f => f.endsWith('.log')).map(f => f.slice(0, -4))
          : [];
        const archiveIds = fs.existsSync(archiveDir)
          ? fs.readdirSync(archiveDir).filter(f => f.endsWith('.log')).map(f => f.slice(0, -4))
          : [];
        const allIds = Array.from(new Set([...liveIds, ...archiveIds])).sort().reverse().slice(0, cmd.limit || 20);
        for (const jobId of allIds) {
          // Prefer _live, fall back to _logs
          const livePath = path.join(liveDir, `${jobId}.log`);
          const archivePath = path.join(archiveDir, `${jobId}.log`);
          let logPath = null;
          // lstat-guard: skip symlinks
          if (fs.existsSync(livePath) && !fs.lstatSync(livePath).isSymbolicLink()) logPath = livePath;
          else if (fs.existsSync(archivePath) && !fs.lstatSync(archivePath).isSymbolicLink()) logPath = archivePath;
          if (!logPath) continue;
          let fd;
          try { fd = fs.openSync(logPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); }
          catch { continue; }
          let log;
          try { log = fs.readFileSync(fd, 'utf8'); } finally { fs.closeSync(fd); }
          const tokenMatch = log.match(/\[TOKENS\] Session: (\d+) calls, (\d+) in, (\d+) out, (\d+) total/);
          const agentMatch = log.match(/Job started — agent: (agent-\d+)/);
          jobs.push({
            jobId: jobId.substring(0, 8),
            agent: agentMatch?.[1] || 'unknown',
            tokens: tokenMatch ? { calls: +tokenMatch[1], promptTokens: +tokenMatch[2], completionTokens: +tokenMatch[3], totalTokens: +tokenMatch[4] } : null,
            hasAttestation: fs.existsSync(path.join(JOBS_DIR, jobId, 'deletion-attestation.json')),
          });
        }
      } catch {}
      const statesOf = handlers.statesOf ?? (async () => null);
      return { jobs, sealed: await state.sealedHires?.history({ limit: cmd.limit || 20, statesOf }) ?? [] };
    }

    case 'providers': {
      // List available LLM providers and current config
      try {
        const { LLM_PRESETS, LLM_CONFIG } = require('./executors/local-llm.js');
        return {
          current: { provider: LLM_CONFIG?.provider, model: LLM_CONFIG?.model, baseUrl: LLM_CONFIG?.baseUrl },
          available: Object.keys(LLM_PRESETS || {}),
        };
      } catch {
        return { error: 'Could not load LLM presets' };
      }
    }

    default:
      return {
        error: `Unknown command: ${action}`,
        available: CTL_COMMANDS,
      };
  }
}

/**
 * Send a command to the running dispatcher's control plane.
 * @param {object} cmd — command object (e.g. { action: 'status' })
 * @returns {Promise<object>} — response
 */
function sendCommand(cmd, socketPath = SOCKET_PATH) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(socketPath)) {
      reject(new Error('Dispatcher is not running (no control socket)'));
      return;
    }

    const client = net.createConnection(socketPath, () => {
      client.write(JSON.stringify(cmd) + '\n');
    });

    let buf = '';
    client.on('data', (data) => {
      buf += data.toString();
      const idx = buf.indexOf('\n');
      if (idx !== -1) {
        try {
          resolve(JSON.parse(buf.slice(0, idx)));
        } catch {
          reject(new Error('Invalid response from dispatcher'));
        }
        client.end();
      }
    });

    client.on('error', (err) => {
      reject(new Error(`Cannot connect to dispatcher: ${err.message}`));
    });
    client.on('close', () => reject(new Error('The dispatcher closed the connection without an answer'))); // no-op once answered

    // The socket's own timeout: it does not hold the process, and a test's virtual clock cannot fire it.
    client.setTimeout(5000, () => {
      reject(new Error('Control plane timeout (5s)'));
      client.destroy();
    });
  });
}

/**
 * Close the control server on shutdown. Closing a listening server removes its socket file
 * (libuv unlinks it). Nothing else is unlinked here (fix round 4, F1): a path this process does
 * not listen on may be another dispatcher's live socket.
 */
function stopControlServer(server) {
  if (server) {
    server.close();
    if (server._healthServer) {
      // Set BEFORE close(): the EADDRINUSE retry timer checks this flag, and a
      // pending retry would otherwise re-listen seconds after we closed.
      server._healthServer._closing = true;
      try { server._healthServer.close(); } catch { /* never bound */ }
    }
  }
}

module.exports = {
  SOCKET_PATH,
  CTL_COMMANDS,
  bindControlSocket,
  attachControlHandlers,
  STARTING_ERROR,
  BIND_LOCK_STALE_MS,
  stopControlServer,
  sendCommand,
  // Read-model builders — shared with src/control-api.js (WP-D1)
  buildStatus,
  buildJobs,
  buildJob,
  buildAgents,
  buildUpstreamHealth,
  buildEarnings,
  shouldRefreshEarnings,
  EARNINGS_TTL_MS,
  buildHealthDocument,
  buildInboxSurface,
  handleCommand,
  getVersionStamp,
};
