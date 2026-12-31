'use strict';
/**
 * Executing tests for the dispatcher's `start` action.
 *
 * These run the real action — real commander parse, real activation loop, real
 * marker handling, real control plane, real health document — against a stubbed
 * process edge (see test/helpers/dispatcher-harness.js). Nothing here greps
 * source text, because a grep for an identifier passes against `if (false)` and
 * that is precisely how the worst defects in 2.29.0 survived five review rounds.
 *
 * The invariant every scenario asserts, whatever else it is about:
 *
 *     chain.rejections.length === 0
 *
 * An identity may have one unconfirmed write in flight. A second one is a `-25`,
 * and on a nine-agent fleet that is nine agents the hire gate silently refuses
 * while every local surface reports healthy. Three consecutive live restarts
 * produced 9, then 5, then 3 of them.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { runStart } = require('./helpers/dispatcher-harness');

/** Drain microtasks so an interval-fired async pollForJobs can log. */
async function flushPoll() {
  for (let i = 0; i < 40; i++) await Promise.resolve();
  await new Promise((r) => setImmediate(r));
  for (let i = 0; i < 40; i++) await Promise.resolve();
}

/**
 * Default + in_progress + requested fetches — the three `pollForJobs` always makes per agent.
 * Disputed/rework fetches from the orphan reconciler (also inside pollForJobs)
 * are excluded so a duplicate 60s loop still shows up as a doubled count.
 */
function pollFetchCount(r) {
  return r.sdk.calls('getMyJobs').filter((c) => {
    const q = (c.args && c.args[0]) || {};
    return q.role === 'seller' && q.status !== 'disputed' && q.status !== 'rework';
  }).length;
}
const { FakeChain } = require('./helpers/fake-chain');

/** A fleet of n agents, both axes as given. */
function fleet(n, over = {}) {
  return Array.from({ length: n }, (_, i) => ({
    id: `agent-${i + 1}`,
    identity: `agent${i + 1}@`,
    iAddress: `iAgent${i + 1}`,
    chainStatus: 'active',
    platformStatus: 'active',
    ...(typeof over === 'function' ? over(i + 1) : over),
  }));
}

/** Run, assert startup actually completed, and hand back the result. */
async function started(scenario) {
  const r = await runStart(scenario);
  if (r.startError) {
    await r.teardown();
    throw r.startError;
  }
  if (r.timedOut) {
    const tail = r.output.slice(-25).join('\n');
    await r.teardown();
    throw new Error(`start did not complete within the harness budget. Tail:\n${tail}`);
  }
  // A run that called process.exit is NOT a completed startup. `timedOut` is
  // false whenever an exit was recorded, so without this a mutation that exits
  // after the marker is written but before `startupComplete` passed several
  // scenarios outright — every assertion in them was already settled by then.
  if (r.exits.length) {
    const tail = r.output.slice(-25).join('\n');
    await r.teardown();
    throw new Error(`start exited (${r.exits.join(',')}) instead of completing. Tail:\n${tail}`);
  }
  if (r.state?.startupComplete !== true) {
    await r.teardown();
    throw new Error('start never set startupComplete');
  }
  // A timer callback that throws would crash the real process. The virtual clock
  // records them instead of re-raising, so an interval that throws during startup
  // is otherwise completely invisible.
  const timerErrors = r.clock.errors();
  if (timerErrors.length) {
    await r.teardown();
    throw new Error(`timer callback(s) threw during startup: ${timerErrors.map((e) => e.message).join('; ')}`);
  }
  return r;
}

// ─────────────────────────────────────────────────────────────────────────────
// 0. The model itself must be able to fail.
//
// Every scenario below leans on FakeChain rejecting a second unconfirmed write.
// If that ever stops working, all of them pass for the wrong reason — the exact
// shape of "the test was theatre" this harness was built to end.
// ─────────────────────────────────────────────────────────────────────────────

test('a running dispatcher holds each sovagent with its key handle', async () => {
  const r = await started({ agents: fleet(2) });
  try {
    assert.deepEqual(r.state.agents.map((a) => [a.id, a.key && a.key.id, a.key && a.key.iAddress]), [['agent-1', 'agent-1', 'iAgent1'], ['agent-2', 'agent-2', 'iAgent2']]);
  } finally { await r.teardown(); }
});

test('harness self-test: the chain model rejects a second unconfirmed write', () => {
  const chain = new FakeChain([{ id: 'a', iAddress: 'ia', identity: 'a@' }], { blockTimeMs: 60000 });
  const t0 = 1000;
  chain.write('a', 'inactive', t0);
  assert.throws(() => chain.write('a', 'active', t0 + 5000), /-25/);
  assert.equal(chain.rejections.length, 1);

  // ...and accepts one after the block.
  chain.write('a', 'active', t0 + 60001);
  assert.equal(chain.rejections.length, 1);
  assert.equal(chain.get('a').chainStatus, 'inactive'); // the confirmed one
});

test('harness self-test: the audit matcher does not confuse deactivate with activate', async () => {
  // `'deactivate'.includes('activate')` is true. While the matcher used substring
  // search, `count('activate')` counted deactivates — so "exactly one activate per
  // agent" could be satisfied by a deactivate with the activate missing entirely.
  const { createSdkStub } = require('./helpers/sdk-stub');
  const stub = createSdkStub({ agents: [{ id: 'a', identity: 'a@', iAddress: 'ia' }] });
  const agent = new stub.modules.J41Agent({ iAddress: 'ia', identityName: 'a@' });
  await agent.deactivate({ onChain: false });

  assert.equal(stub.count('deactivate'), 1);
  assert.equal(stub.count('activate'), 0, 'a deactivate must never be counted as an activate');
  assert.equal(stub.byAgent('activate').size, 0);
});

test('harness self-test: getIdentityRaw serves the LAST CONFIRMED prevOutput', () => {
  const chain = new FakeChain([{ id: 'a', iAddress: 'ia', identity: 'a@' }], { blockTimeMs: 60000 });
  const before = chain.identityRaw('a', 1000).data.prevOutput.txid;
  const txid = chain.write('a', 'inactive', 1000);
  assert.equal(chain.identityRaw('a', 1500).data.prevOutput.txid, before,
    'a pending write must NOT appear as prevOutput — that is why the second write double-spends');
  assert.equal(chain.identityRaw('a', 61001).data.prevOutput.txid, txid);
});

// ─────────────────────────────────────────────────────────────────────────────
// 1. The routine restart. This is the whole point of 2.29.0: zero transactions.
// ─────────────────────────────────────────────────────────────────────────────

test('routine restart of a healthy fleet performs ZERO on-chain writes', async (t) => {
  const r = await started({ agents: fleet(9) });
  t.after(() => r.teardown());

  assert.equal(r.chain.rejections.length, 0);
  assert.equal(r.sdk.count('setOnChainStatus'), 0, 'no chain-axis repair should be needed');
  assert.equal(r.sdk.count('activate'), 0, 'both axes active means the activation loop must skip entirely');
  for (const rec of Object.values(r.chain.snapshot())) assert.equal(rec.writes, 0);

  assert.equal(r.state.available.length, 9);
  assert.deepEqual(r.chain.hireable().sort(), fleet(9).map((a) => a.id).sort());
  assert.ok(r.logged('already active — no write needed'));
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. The upgrade restart from 2.28.x — the case this release exists for.
//
// The previous version deactivated on-chain at shutdown. On the first start
// after the upgrade each agent therefore has an UNCONFIRMED deactivate in the
// mempool, its platform axis already inactive, and its chain axis still reading
// `active` because the deactivate has not landed yet. Writing an activate now is
// the double-spend. The action must wait for each deactivate to confirm, and
// only then repair the chain axis — exactly once per agent.
// ─────────────────────────────────────────────────────────────────────────────

function upgradeFleet(n) {
  return fleet(n, (i) => ({
    chainStatus: 'active',                                   // last CONFIRMED value
    platformStatus: 'inactive',                              // shutdown's POST landed immediately
    pending: { txid: `tx-deact-${i}`, status: 'inactive' },  // still in the mempool
  }));
}

function upgradeMarker(n) {
  const txids = {};
  for (let i = 1; i <= n; i++) txids[`agent-${i}`] = `tx-deact-${i}`;
  return { at: '2026-08-13T11:55:00.000Z', agents: Object.keys(txids), txids };
}

test('2.28.x upgrade restart: waits out the pending deactivates, repairs each chain axis exactly once, zero rejections', async (t) => {
  const N = 9;
  const r = await started({
    agents: upgradeFleet(N),
    shutdownMarker: upgradeMarker(N),
    sdk: { blockTimeMs: 60000 },
  });
  t.after(() => r.teardown());

  assert.equal(r.chain.rejections.length, 0,
    `expected no rejected writes, got ${JSON.stringify(r.chain.rejections)}`);

  const repairs = r.sdk.byAgent('setOnChainStatus');
  assert.equal(repairs.size, N, 'every agent needs its chain axis repaired');
  for (const [agentId, n] of repairs) {
    assert.equal(n, 1, `${agentId}: expected exactly one on-chain repair, got ${n}`);
  }
  for (const call of r.sdk.calls('setOnChainStatus')) assert.deepEqual(call.args, ['active']);

  assert.ok(r.logged('deactivate confirmed'), 'should observe the deactivates landing');
  assert.ok(r.logged('repaired on-chain'));

  // Both axes back, and nothing left telling the next start to retry.
  r.chain.mineBlock(r.clock.now());
  assert.equal(r.chain.hireable().length, N);
  assert.equal(r.shutdownMarker(), null, 'a fully restored fleet must clear the marker');
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. The chain-stranded agent (live: agent-6 and agent-7 on 2026-08-12).
//
// chain=inactive, platform=active. The hire gate ANDs both axes, so the platform
// silently refuses these agents while `platformStatus` reads `active`.
//
// Two sub-cases, and they must behave DIFFERENTLY:
//
//   in the shutdown marker  → we turned it off; starting up is an instruction to
//                             bring it back, so repair the chain axis.
//   not in the marker       → we did not turn it off. The chain axis is where a
//                             genuine retirement is recorded, so auto-writing
//                             `active` would resurrect an agent its owner
//                             deliberately retired. Skip it — but say which axis
//                             is blocking, or the operator checks platformStatus,
//                             sees `active`, and concludes we are confused.
// ─────────────────────────────────────────────────────────────────────────────

test('a chain-stranded agent IN the shutdown marker is repaired; its healthy neighbour is not touched', async (t) => {
  const agents = [
    { id: 'agent-1', identity: 'agent1@', iAddress: 'iAgent1', chainStatus: 'active', platformStatus: 'active' },
    { id: 'agent-6', identity: 'agent6@', iAddress: 'iAgent6', chainStatus: 'inactive', platformStatus: 'active' },
  ];
  const r = await started({
    agents,
    shutdownMarker: { at: '2026-08-13T11:55:00.000Z', agents: ['agent-6'], txids: {} },
  });
  t.after(() => r.teardown());

  assert.equal(r.chain.rejections.length, 0);
  const byAgent = r.sdk.byAgent('setOnChainStatus');
  assert.equal(byAgent.get('agent-6'), 1, 'the stranded agent must be repaired');
  assert.equal(byAgent.get('agent-1'), undefined, 'the healthy agent must not be written to');

  const snap = r.chain.snapshot();
  assert.equal(snap['agent-1'].writes, 0);
  assert.equal(snap['agent-6'].writes, 1);

  // RECORD THE REPAIR TXID. Without this the repair is invisible to the inbox
  // sweep that fires at +60s, and the sweep then builds its batched identity
  // write from the last CONFIRMED prevOutput — double-spending the repair. That
  // is the C1 asymmetry the code's own comment criticises in 2.27.0, and the
  // repair is the write most likely to still be unconfirmed after an upgrade,
  // because downtime is exactly when reviews and attestations pile up.
  const repairTxid = r.sdk.calls('setOnChainStatus')[0].result;
  assert.equal(r.state._inboxLastWrite.get('agent-6')?.txid, repairTxid,
    'the repair write must be recorded so the first inbox sweep defers instead of double-spending it');
  assert.equal(r.state._inboxLastWrite.has('agent-1'), false, 'no write, nothing to record');
});

test('a chain-stranded agent NOT in the marker is skipped, and the skip names the blocking axis', async (t) => {
  const r = await started({
    agents: [
      { id: 'agent-1', identity: 'agent1@', iAddress: 'iAgent1', chainStatus: 'active', platformStatus: 'active' },
      { id: 'agent-6', identity: 'agent6@', iAddress: 'iAgent6', chainStatus: 'inactive', platformStatus: 'active' },
    ],
  });
  t.after(() => r.teardown());

  assert.equal(r.sdk.count('setOnChainStatus'), 0,
    'never write `active` on-chain for an agent we did not turn off — that axis is where retirement lives');
  assert.equal(r.state.agents.length, 1, 'the stranded agent is not polled');

  // Pin the WHOLE line, not the substring. `logged('chain=inactive')` would be
  // satisfied by that text appearing anywhere, including on a different agent.
  assert.ok(r.logged('agent-6 (agent6@): inactive — skipping (chain=inactive)'),
    'the skip line must name the axis that is actually blocking');
  assert.ok(!r.logged('agent-6 (agent6@): inactive on platform'),
    'the platform axis reads `active` here — saying otherwise sends the operator to the wrong field');
  assert.ok(!r.logged('platform=active'),
    'an axis that is fine must not be listed as a reason for skipping');
  assert.ok(r.logged('j41-dispatcher activate agent-6'));
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. A repair that cannot land must be LOUD, must not clear the marker, and must
//    show up on /health.
//
//    On the SDK's failure shapes, because getting this backwards sends the next
//    reader to the wrong branch: `setOnChainStatus` THROWS on a dry fee tank
//    ("No UTXOs available for TX fee") and on a rejected broadcast — that path is
//    covered by the fail-then-retry test below. It returns a null-ish txid only
//    when the broadcast resolves without one. Both branches exist in cli.js and
//    both are worth covering; this test is the null-return one.
// ─────────────────────────────────────────────────────────────────────────────

test('a repair that returns no txid degrades /health and keeps the agent in the marker', async (t) => {
  const r = await started({
    agents: [{
      id: 'agent-1', identity: 'agent1@', iAddress: 'iAgent1',
      chainStatus: 'active', platformStatus: 'inactive',
      pending: { txid: 'tx-deact-1', status: 'inactive' },
    }],
    shutdownMarker: { at: '2026-08-13T11:55:00.000Z', agents: ['agent-1'], txids: { 'agent-1': 'tx-deact-1' } },
    sdk: { blockTimeMs: 60000, faults: { 'agent-1': { setOnChainStatus: [{ return: null }] } } },
    keepHome: true,
  });
  t.after(() => r.teardown());

  assert.equal(r.chain.rejections.length, 0);
  assert.match(r.state._agentErrors.get('agent-1') || '', /on-chain status still inactive/);
  assert.ok(r.logged('the repair write returned no txid'));

  const health = r.health();
  // `notEqual(..., 'ok')` was too weak — it is satisfied by any value at all,
  // including undefined from a health builder that threw halfway.
  assert.equal(health.status, 'degraded', 'an unhireable agent must not report a healthy dispatcher');
  assert.match(health.agents.find((a) => a.id === 'agent-1').lastError || '', /on-chain status still inactive/);

  const marker = r.shutdownMarker();
  assert.ok(marker && marker.agents.includes('agent-1'),
    'an agent whose chain axis is still inactive has NOT been restored — the next start must retry it');
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. A repair that throws on one start must succeed on the next.
//
//    Two real starts against the same ~/.j41, with the chain state carried over.
// ─────────────────────────────────────────────────────────────────────────────

test('a start says whose update still waits for its block, and that the others are refreshed', async (t) => {
  const off = (id) => ({ id, identity: `${id}@`, iAddress: `i${id}`, chainStatus: 'inactive', platformStatus: 'inactive' });
  const r = await started({
    agents: [off('agent-1'), off('agent-2')],
    shutdownMarker: { at: '2026-08-13T11:55:00.000Z', agents: ['agent-1', 'agent-2'], txids: {} },
    sdk: { faults: { 'agent-1': { refreshAgent: Array(9).fill({ return: { data: { refreshed: true, waitsForBlock: true } } }) } } },
  });
  t.after(() => r.teardown());
  assert.ok(r.logged('Your update is sent and waits for its block.'));
  assert.ok(r.logged('agent-2: backend refreshed') && !r.logged('agent-1: backend refreshed'));
});

test('a repair that fails on one start is retried and lands on the next', async (t) => {
  const agents = [{
    id: 'agent-1', identity: 'agent1@', iAddress: 'iAgent1',
    chainStatus: 'inactive', platformStatus: 'inactive',
  }];
  const marker = { at: '2026-08-13T11:55:00.000Z', agents: ['agent-1'], txids: {} };

  const first = await started({
    agents,
    shutdownMarker: marker,
    sdk: { faults: { 'agent-1': { setOnChainStatus: [{ throw: 'No UTXOs available for TX fee' }] } } },
    keepHome: true,
  });
  // Register teardown BEFORE the assertions. Doing it only via the explicit call
  // below meant a failing assertion here skipped teardown and left the virtual
  // clock installed, hanging every later test in the file. teardown() is
  // idempotent so the explicit call below is still fine.
  t.after(() => first.teardown());
  const home = first.home;
  assert.equal(first.chain.rejections.length, 0);
  assert.match(first.state._agentErrors.get('agent-1') || '', /on-chain repair failed/);
  const afterFirst = first.shutdownMarker();
  assert.ok(afterFirst && afterFirst.agents.includes('agent-1'),
    'a failed repair must leave the agent in the marker');
  await first.teardown();

  // Second start: same home, same on-chain reality (still inactive), no fault.
  const second = await started({ home, agents, keepHome: false });
  t.after(() => second.teardown());

  assert.equal(second.chain.rejections.length, 0);
  assert.equal(second.sdk.byAgent('setOnChainStatus').get('agent-1'), 1);
  assert.ok(second.logged('repaired on-chain'));
  second.chain.mineBlock(second.clock.now());
  assert.deepEqual(second.chain.hireable(), ['agent-1']);
  assert.equal(second.shutdownMarker(), null, 'a successful repair clears the marker');
});

// ─────────────────────────────────────────────────────────────────────────────
// 5b. The pending-write gate in front of the chain repair.
//
// The inbox sweep records every identity write it makes in `state._inboxLastWrite`.
// The repair must consult that before broadcasting, because two writes on one
// prevOutput is the -25. This branch has never been reachable from a test, and it
// is where the round-2 defect lived: the map was created lazily by a +60s timer,
// so `.set` threw, the catch reported a SUCCESSFUL write as "repair FAILED", and
// the operator was told to run `activate` — broadcasting the second tx by hand.
// ─────────────────────────────────────────────────────────────────────────────

const REPAIR_NEEDED = [{
  id: 'agent-1', identity: 'agent1@', iAddress: 'iAgent1',
  chainStatus: 'inactive', platformStatus: 'inactive',
}];
const REPAIR_MARKER = { at: '2026-08-13T11:55:00.000Z', agents: ['agent-1'], txids: {} };

test('an unconfirmed identity write DEFERS the chain repair rather than double-spending it', async (t) => {
  const r = await started({
    agents: REPAIR_NEEDED,
    shutdownMarker: REPAIR_MARKER,
    onStateReady: (state) => {
      // A write we made moments ago that has not confirmed. Its txid deliberately
      // does not match the chain's prevOutput, which is what "unconfirmed" means.
      state._inboxLastWrite.set('agent-1', { txid: 'tx-inbox-unconfirmed', at: Date.now() });
    },
  });
  t.after(() => r.teardown());

  assert.equal(r.sdk.count('setOnChainStatus'), 0,
    'the repair must NOT broadcast while one of our own writes is unconfirmed');
  assert.equal(r.chain.rejections.length, 0);
  assert.ok(r.logged('SKIPPING the on-chain repair this pass'));
  assert.match(r.state._agentErrors.get('agent-1') || '', /repair deferred \(pending identity write\)/);

  const marker = r.shutdownMarker();
  assert.ok(marker && marker.agents.includes('agent-1'),
    'a deferred repair is not a completed one — the next start must retry it');
});

test('a CONFIRMED prior write clears the gate and the repair proceeds', async (t) => {
  const r = await started({
    agents: REPAIR_NEEDED,
    shutdownMarker: REPAIR_MARKER,
    onStateReady: (state) => {
      // Same seam, but this txid IS the chain's confirmed prevOutput, so
      // shouldDeferForPendingWrite() reports 'confirmed' and the gate opens.
      state._inboxLastWrite.set('agent-1', { txid: 'tx-genesis-agent-1', at: Date.now() });
    },
  });
  t.after(() => r.teardown());

  assert.equal(r.sdk.byAgent('setOnChainStatus').get('agent-1'), 1);
  assert.equal(r.chain.rejections.length, 0);
  assert.ok(!r.logged('SKIPPING the on-chain repair this pass'));
  assert.ok(r.logged('repaired on-chain'));
});

// ─────────────────────────────────────────────────────────────────────────────
// 5c. Status must not leak from one agent to the next.
//
// The per-agent axis variables were cleared only after `readyAgents.push(...)`,
// and three paths `continue` before reaching it. So a SKIPPED agent left its axes
// loaded, and the next agent whose `authenticate()` threw took the fail-open
// "including" path and was pushed carrying the skipped agent's status.
//
// Money is downstream of this: `planAgentActivation` reads `chainStatus`, so an
// inherited `inactive` broadcasts an on-chain identity write for an agent on the
// strength of a different agent's data. Found by review, fixed, and pinned here.
// ─────────────────────────────────────────────────────────────────────────────

test('an agent whose status probe fails does NOT inherit the previous agent\'s axes', async (t) => {
  const r = await started({
    agents: [
      // Healthy, goes through cleanly.
      { id: 'agent-1', identity: 'agent1@', iAddress: 'iAgent1', chainStatus: 'active', platformStatus: 'active' },
      // Inactive and NOT in the marker, so it is SKIPPED — and used to leave its
      // axes behind in the loop variables.
      { id: 'agent-2', identity: 'agent2@', iAddress: 'iAgent2', chainStatus: 'inactive', platformStatus: 'inactive' },
      // Its first authenticate throws (the daily 04:00 UTC 503 window), so the
      // outer catch includes it without ever reading its real status.
      { id: 'agent-3', identity: 'agent3@', iAddress: 'iAgent3', chainStatus: 'active', platformStatus: 'active' },
    ],
    sdk: { faults: { 'agent-3': { authenticate: [{ throw: 'platform unavailable (503 CHAIN_SYNCING)' }] } } },
  });
  t.after(() => r.teardown());

  assert.ok(r.logged('agent-3: could not check platform status'), 'the fail-open path must be the one taken');

  const a3 = r.state.agents.find((a) => a.id === 'agent-3');
  assert.ok(a3, 'a fail-open agent is still polled');
  assert.equal(a3.chainStatus, 'unknown',
    'we did not read this agent\'s chain axis, so it must stay `unknown` — not agent-2\'s `inactive`');

  // The two harms, one per direction of the leak.
  //
  // Inherited `chain=inactive` → a repair write for an agent whose chain axis is
  // actually fine, broadcast on another agent's data.
  assert.equal(r.sdk.count('setOnChainStatus'), 0);
  // Inherited `platform=active` → "already active — no write needed", the POST
  // never happens, and the agent is silently unhireable with /health green. So
  // the activate MUST have been made. (`platformStatus` reads `active` here
  // because the activation loop set it after a successful POST — that is the
  // proof it ran, not evidence of the leak.)
  assert.equal(r.sdk.byAgent('activate').get('agent-3'), 1,
    'a fail-open agent must still get its platform POST');
  assert.ok(!r.logged('agent-3: already active — no write needed'));
  assert.equal(a3.platformStatus, 'active');
  assert.equal(r.chain.rejections.length, 0);
  assert.equal(r.chain.snapshot()['agent-3'].writes, 0);
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. A deactivate that can never be matched must not re-arm the same three-minute
//    wait on every future start, and must not release the agent from the marker.
//
//    (An operator ran `activate-all` while we were down, so the chain reads
//    `active` and prevOutput is that other write — neither release condition can
//    ever fire for the txid we recorded.)
// ─────────────────────────────────────────────────────────────────────────────

test('an unresolvable deactivate wait drops the dead txid but keeps the agent in the marker', async (t) => {
  const r = await started({
    agents: [{
      id: 'agent-1', identity: 'agent1@', iAddress: 'iAgent1',
      chainStatus: 'active', platformStatus: 'inactive',
      prevOutput: 'tx-from-someone-else',
    }],
    shutdownMarker: {
      at: '2026-08-13T11:55:00.000Z',
      agents: ['agent-1'],
      txids: { 'agent-1': 'tx-we-never-see-again' },
    },
  });
  t.after(() => r.teardown());

  assert.equal(r.chain.rejections.length, 0);
  assert.ok(r.logged('still unconfirmed after 3 min'), 'the wait must be bounded, not indefinite');

  const marker = r.shutdownMarker();
  assert.ok(marker, 'an agent whose chain state we could not establish stays in the marker');
  assert.ok(marker.agents.includes('agent-1'));
  assert.equal(marker.txids['agent-1'], undefined,
    'the unmatchable txid must be dropped, or every future start re-arms the same dead 3-minute wait');

  // The chain axis reads `active`, so there was nothing to repair and we must not
  // have guessed. `unknown`/`active` never triggers a write.
  assert.equal(r.sdk.count('setOnChainStatus'), 0);
});

// ─────────────────────────────────────────────────────────────────────────────
// 7. An offline fleet must not send the operator to `register`. Re-registering
//    costs on-chain writes and does not fix an inactive agent — a routine
//    stop/start used to lose the whole fleet this way.
// ─────────────────────────────────────────────────────────────────────────────

test('a fleet that is inactive and unmarked exits with the recovery advice, not the register advice', async (t) => {
  const r = await runStart({
    agents: fleet(3, { chainStatus: 'inactive', platformStatus: 'inactive' }),
  });
  t.after(() => r.teardown());

  assert.deepEqual(r.exits, [1]);
  assert.ok(r.logged('none active on the platform'));
  assert.ok(r.logged('activate-all'), 'must point at the command that actually fixes it');
  assert.ok(r.logged('Do NOT re-register'));
  assert.ok(!r.logged('Run: j41-dispatcher register'),
    'never send an operator with a registered-but-offline fleet to `register`');
  assert.equal(r.chain.rejections.length, 0);
});

// ─────────────────────────────────────────────────────────────────────────────
// 8. The on-chain-off default is EARNED from /v1/version, never assumed. A
//    backend that does not advertise the feature means a platform-set `inactive`
//    gets reverted by the next re-index, and a hire can land on a stopped agent.
//    There is no escrow, so this one fails closed.
// ─────────────────────────────────────────────────────────────────────────────

test('a backend that does not advertise platform-status keeps on-chain writes ON', async (t) => {
  const r = await started({
    agents: fleet(2, { chainStatus: 'inactive', platformStatus: 'inactive' }),
    shutdownMarker: { at: '2026-08-13T11:55:00.000Z', agents: ['agent-1', 'agent-2'], txids: {} },
    sdk: { version: { version: '2.28.0', features: ['tx.status-notfound-code'] } },
  });
  t.after(() => r.teardown());

  assert.ok(r.logged('does not advertise agent.platform-status-v1'));
  assert.ok(r.logged('keeping on-chain status writes ON'));

  // Fail-closed means the activate itself carries the on-chain write — and that
  // must still be ONE write per agent, not an activate plus a separate repair.
  assert.equal(r.chain.rejections.length, 0);
  // Pin the COUNT before iterating. `for (const x of [])` asserts nothing, so
  // without this the next three lines pass just as happily against an activation
  // loop that never ran at all.
  assert.equal(r.sdk.count('activate'), 2, 'both agents must be activated');
  for (const call of r.sdk.calls('activate')) {
    assert.equal(call.args[0].onChain, true);
  }
  assert.equal(r.sdk.count('setOnChainStatus'), 0,
    'the activate is already writing on-chain; a separate repair would be a second write on one prevOutput');
  for (const rec of Object.values(r.chain.snapshot())) assert.equal(rec.writes, 1);
});

test('a fail-closed activate whose on-chain half returns no txid is reported, not ticked', async (t) => {
  // The SDK returns a null `onChainTxid` rather than throwing when the on-chain
  // half of an activate fails. We once printed "✅ active (on-chain txid: skipped)"
  // for that — which is how nine consecutive rejected writes were reported as
  // success while the fleet sat unhireable. No scenario previously made this
  // branch fire: every fail-closed run had a clean chain, so `onChainTxid` was
  // always non-null.
  //
  // A stuck pending write is what makes the activate's write fail here: the chain
  // model rejects a second unconfirmed write, and the SDK swallows that to null.
  const r = await started({
    agents: [{
      id: 'agent-1', identity: 'agent1@', iAddress: 'iAgent1',
      chainStatus: 'active', platformStatus: 'inactive',
      pending: { txid: 'tx-stuck-forever', status: 'inactive' },
    }],
    shutdownMarker: { at: '2026-08-13T11:55:00.000Z', agents: ['agent-1'], txids: {} },
    // No feature flag → on-chain writes stay ON (fail-closed).
    // A block time longer than the run keeps the pending write unconfirmed.
    sdk: { version: { version: '2.28.0', features: [] }, blockTimeMs: 6 * 60 * 60 * 1000 },
  });
  t.after(() => r.teardown());

  assert.equal(r.sdk.count('activate'), 1);
  assert.equal(r.sdk.calls('activate')[0].result.onChainTxid, null,
    'the scenario is only meaningful if the on-chain half actually failed');

  assert.match(r.state._agentErrors.get('agent-1') || '', /on-chain activate failed/);
  assert.ok(r.logged('ON-CHAIN activate FAILED'));
  assert.equal(r.health().status, 'degraded',
    'an agent whose chain axis may still say inactive must not leave /health green');
});

test('an unreachable /v1/version also keeps on-chain writes ON', async (t) => {
  const r = await started({
    agents: fleet(1, { chainStatus: 'inactive', platformStatus: 'inactive' }),
    shutdownMarker: { at: '2026-08-13T11:55:00.000Z', agents: ['agent-1'], txids: {} },
    sdk: { version: new Error('ECONNREFUSED') },
  });
  t.after(() => r.teardown());

  assert.ok(r.logged('could not read /v1/version'));
  assert.ok(r.logged('keeping on-chain status writes ON'));
  assert.equal(r.chain.rejections.length, 0);
});

// ─────────────────────────────────────────────────────────────────────────────
// 9. The health document is the monitor-room contract. The failure it exists to
//    prevent is "fleet unhireable, every surface green".
// ─────────────────────────────────────────────────────────────────────────────

test('/health reports both status axes for every agent', async (t) => {
  const r = await started({ agents: fleet(2) });
  t.after(() => r.teardown());

  const health = r.health();
  assert.equal(health.agents.length, 2);
  for (const a of health.agents) {
    assert.equal(a.platformStatus, 'active');
    assert.equal(a.chainStatus, 'active', 'the chain axis must be on the health document, not inferred');
  }
  assert.equal(health.status, 'ok');
});

// ─────────────────────────────────────────────────────────────────────────────
// 10. Webhook honesty + cheap poll (2.37.4).
//     J41 webhooks are best-effort. Webhook mode must run ONE pollForJobs
//     interval (same poll.interval_ms as poll mode) in addition to the HTTP
//     receiver. Poll mode already has that loop — a second 60s timer is a bug.
// ─────────────────────────────────────────────────────────────────────────────

test('webhook mode starts HTTP plus a 60s pollForJobs; banner is honest', async (t) => {
  const r = await started({
    agents: fleet(1),
    argv: ['--webhook-url', 'https://example.trycloudflare.com'],
  });
  t.after(() => r.teardown());

  assert.ok(r.sideEffects.some((s) => s.call === 'startWebhookServer'),
    'HTTP receiver must start in webhook mode');
  assert.ok(r.logged('Mode: WEBHOOK + poll (60s). J41 webhooks are best-effort; poll is the source of truth.'));
  assert.ok(r.logged('Named HTTP/TCP tunnels are operator infra — this process does not create them.'));
  assert.ok(!r.logged('Mode: WEBHOOK (event-driven)'),
    'old webhook-only banner must not remain');

  const before = pollFetchCount(r);
  r.clock.advance(60_000);
  await flushPoll();
  const after = pollFetchCount(r);
  assert.equal(after - before, 3,
    'webhook mode must fire exactly one pollForJobs at the 60s interval');
});

test('webhook mode has the chat on a website where the seller turned it on, for a sovagent that runs here', async (t) => {
  const r = await started({ agents: fleet(1), argv: ['--webhook-url', 'https://example.trycloudflare.com'] });
  t.after(() => r.teardown());
  const { site } = r.sideEffects.find((s) => s.call === 'startWebhookServer').args.at(-1);
  const ask = async (placement) => {
    const res = { writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(body); }, once() {} };
    await site.handle({ method: 'GET', url: `/j41/site/${placement}/state`, headers: {} }, res, { address: '203.0.113.9' });
    return res;
  };
  assert.equal((await ask('shop-0001')).status, 404);
  const dir = path.join(r.home, '.j41', 'dispatcher');
  fs.writeFileSync(path.join(dir, 'agents', 'agent-1', 'agent-config.json'), JSON.stringify({ llmProvider: 'custom', llmBaseUrl: 'http://127.0.0.1:1/v1', llmModel: 'made-up-1' }));
  const place = { state: 'on', listing: 'Apples', origin: 'https://shop.example' };
  fs.writeFileSync(path.join(dir, 'sites.json'), JSON.stringify({ v: 1, sites: { 'shop-0002': { ...place, agent: 'agent-1' }, 'shop-0003': { ...place, agent: 'agent-9' } } }));
  r.clock.advance(1_000);
  r.state.capabilities.set('agent-1', { services: [] });
  assert.equal((await ask('shop-0002')).status, 404, 'its listings aren\'t read yet');
  r.state.capabilities.set('agent-1', { services: [{ name: 'Apples' }] });
  assert.equal((await ask('shop-0002')).body.sovagent, r.state.agents[0].identity);
  assert.equal((await ask('shop-0003')).status, 404);
});

test('start warns about a Node version that one crafted JSON text can stop, and starts all the same', async (t) => {
  const real = Object.getOwnPropertyDescriptor(process, 'version');
  t.after(() => Object.defineProperty(process, 'version', real));
  for (const [version, said] of [['v22.16.0', 1], ['v22.22.2', 0]]) {
    Object.defineProperty(process, 'version', { ...real, value: version });
    const r = await started({ agents: fleet(1) });
    t.after(() => r.teardown());
    assert.equal(r.output.filter((l) => l.includes('CVE-2026-21717') && l.includes(version)).length, said, version);
    await r.teardown();
  }
});

test('poll mode does not start a second 60s pollForJobs loop', async (t) => {
  const r = await started({ agents: fleet(1) });
  t.after(() => r.teardown());

  assert.ok(r.logged('Mode: POLL'));
  assert.ok(!r.sideEffects.some((s) => s.call === 'startWebhookServer'),
    'poll mode must not start the webhook HTTP server');
  assert.ok(r.sideEffects.some((s) => s.call === 'chat.connect'), 'the chat says at once what the next poll would find');

  const before = pollFetchCount(r);
  r.clock.advance(60_000);
  await flushPoll();
  const after = pollFetchCount(r);
  assert.equal(after - before, 3,
    'poll mode already has one 60s loop; a duplicate would fetch twice');
});

test('webhook-mode poll logs recovered job when unseen at poll start', async (t) => {
  const jobs = { data: [] };
  const r = await started({
    agents: fleet(1),
    argv: ['--webhook-url', 'https://example.trycloudflare.com'],
    sdk: { responses: { getMyJobs: () => jobs } },
  });
  t.after(() => r.teardown());

  assert.ok(!r.logged('recovered job'), 'startup poll with an empty list must not claim a recovery');
  jobs.data = [{ id: 'job-no-webhook', status: 'requested' }];
  r.clock.advance(60_000);
  await flushPoll();
  assert.ok(r.logged('[Poll] recovered job job-no-webhook (no webhook)'));
});

test('webhook-mode poll does not log recovered job already in pendingPayment', async (t) => {
  const jobs = { data: [] };
  const r = await started({
    agents: fleet(1),
    argv: ['--webhook-url', 'https://example.trycloudflare.com'],
    sdk: { responses: { getMyJobs: () => jobs } },
  });
  t.after(() => r.teardown());

  // Webhook job.requested accepted and is waiting for payment — poll must not
  // tell the operator the webhook never arrived, every 60s, until paid.
  r.state.pendingPayment.set('job-webhooked', { accepted: true, agentInfo: r.state.agents[0] });
  jobs.data = [{ id: 'job-webhooked', status: 'accepted', amount: 1, currency: 'VRSCTEST' }];
  r.clock.advance(60_000);
  await flushPoll();
  assert.ok(!r.logged('recovered job job-webhooked'),
    'poll must not claim a webhook miss for a job the webhook already accepted');
});

test('webhook-mode poll logs recovered job only the first time poll discovers it', async (t) => {
  const jobs = { data: [] };
  const r = await started({
    agents: fleet(1),
    argv: ['--webhook-url', 'https://example.trycloudflare.com'],
    sdk: { responses: { getMyJobs: () => jobs } },
  });
  t.after(() => r.teardown());

  let recovered = 0;
  const inner = console.log;
  console.log = (...args) => {
    if (args.map(String).join(' ').includes('[Poll] recovered job job-repeat (no webhook)')) recovered++;
    return inner(...args);
  };

  jobs.data = [{ id: 'job-repeat', status: 'requested', amount: 1, currency: 'VRSCTEST' }];
  r.clock.advance(60_000);
  await flushPoll();
  assert.equal(recovered, 1, 'first poll that finds the job is the discoverer');
  assert.ok(r.state.pendingPayment.has('job-repeat'),
    'first poll must record pendingPayment so later polls do not re-claim a miss');

  r.clock.advance(60_000);
  await flushPoll();
  assert.equal(recovered, 1, 'subsequent polls must not re-log (no webhook) for the same unpaid job');
});

test('poll mode does not log recovered job (no webhook)', async (t) => {
  const r = await started({
    agents: fleet(1),
    sdk: { responses: { getMyJobs: () => ({ data: [{ id: 'job-poll', status: 'requested' }] }) } },
  });
  t.after(() => r.teardown());

  assert.ok(!r.logged('(no webhook)'),
    'the recovered-job log is webhook-mode only — poll is already the source of truth');
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 4 fix round 1 (I-1): `availability off` survives a restart.
//
// Stop posts `inactive` for every agent and records it in the shutdown marker;
// start used to restore every one of them. An agent whose operator ran
// `j41-dispatcher availability <id> off` carries availability-off.json, and
// start must leave its live availability off — while still polling it for the
// jobs it already has — and say why. Its unmarked neighbour restarts as before.
// ─────────────────────────────────────────────────────────────────────────────

const OFF_MARK = { 'availability-off.json': { since: '2026-12-11T10:00:00.000Z' } };

test('availability off → restart → still off; the unmarked neighbour comes back on', async (t) => {
  const agents = [
    { id: 'agent-1', identity: 'agent1@', iAddress: 'iAgent1', chainStatus: 'active', platformStatus: 'inactive', files: OFF_MARK },
    { id: 'agent-2', identity: 'agent2@', iAddress: 'iAgent2', chainStatus: 'active', platformStatus: 'inactive' },
  ];
  const r = await started({
    agents,
    shutdownMarker: { at: '2026-12-11T11:00:00.000Z', agents: ['agent-1', 'agent-2'], txids: {} },
  });
  t.after(() => r.teardown());

  assert.equal(r.chain.rejections.length, 0);
  const activates = r.sdk.byAgent('activate');
  assert.equal(activates.get('agent-1'), undefined, 'the marked agent is not switched back on');
  assert.equal(activates.get('agent-2'), 1, 'the unmarked agent restarts as before');
  assert.deepEqual(r.chain.hireable(), ['agent-2']);
  assert.ok(r.logged('agent-1: live availability is off'), 'start says why it left it off');
  assert.ok(r.logged('j41-dispatcher availability agent-1 on'), 'and how to turn it on');
  assert.ok(r.state.available.some((a) => a.id === 'agent-1'), 'still polled for the jobs it already has');
  assert.deepEqual(r.agentFile('agent-1', 'availability-off.json'), OFF_MARK['availability-off.json'], 'the marker stays');
  assert.equal(r.shutdownMarker(), null, 'both agents were dealt with');
});

test('data that a command paid for and didn\'t open is opened after a start, and it is said what came of it', async (t) => {
  const bought = { v: 1, step: 'released', jobId: 'job-d', seller: 'iPiVpd42L8USkzhvXNttuQCgioesR3Xf9x', sale: 1, terms: { dataset: 'apples', edition: 1, buy: 'whole', price: '0.5' }, record: {}, price: { rows: 1, bytes: 1, currency: 'VRSCTEST' } };
  const r = await started({
    agents: [{ id: 'agent-1', identity: 'agent1@', iAddress: 'iAgent1', chainStatus: 'active', platformStatus: 'active', files: { 'data-purchases/iPiVpd42L8USkzhvXNttuQCgioesR3Xf9x-1.json': bought } }],
  });
  t.after(() => r.teardown());
  const said = () => r.logged('[Data] agent-1: What Junction41 said about this dataset');
  assert.equal(said(), false, 'a command may be at it still');
  r.clock.advance(120_000);
  for (let i = 0; i < 100 && !said(); i++) await flushPoll();
  assert.equal(said(), true);
});

test('availability on (no marker) → restart → on', async (t) => {
  const r = await started({
    agents: [{ id: 'agent-1', identity: 'agent1@', iAddress: 'iAgent1', chainStatus: 'active', platformStatus: 'inactive' }],
    shutdownMarker: { at: '2026-12-11T11:00:00.000Z', agents: ['agent-1'], txids: {} },
  });
  t.after(() => r.teardown());
  assert.equal(r.sdk.byAgent('activate').get('agent-1'), 1);
  assert.deepEqual(r.chain.hireable(), ['agent-1']);
  assert.equal(r.logged('live availability is off'), false);
});

test('a marker whose switch was turned on elsewhere (J41 reads active) is cleared, not enforced', async (t) => {
  const r = await started({
    agents: [{ id: 'agent-1', identity: 'agent1@', iAddress: 'iAgent1', chainStatus: 'active', platformStatus: 'active', files: OFF_MARK }],
  });
  t.after(() => r.teardown());
  assert.equal(r.agentFile('agent-1', 'availability-off.json'), null, 'the stale marker is removed');
  assert.ok(r.logged('agent-1: live availability was turned on elsewhere'));
  assert.deepEqual(r.chain.hireable(), ['agent-1']);
  assert.equal(r.sdk.count('activate'), 0, 'already on: nothing to write');
});

test('a deactivate made while the dispatcher ran (marker, chain inactive) is not undone by the next start', async (t) => {
  const r = await started({
    agents: [
      { id: 'agent-1', identity: 'agent1@', iAddress: 'iAgent1', chainStatus: 'inactive', platformStatus: 'inactive', files: OFF_MARK },
      { id: 'agent-2', identity: 'agent2@', iAddress: 'iAgent2', chainStatus: 'active', platformStatus: 'inactive' },
    ],
    shutdownMarker: { at: '2026-12-11T11:00:00.000Z', agents: ['agent-1', 'agent-2'], txids: {} },
  });
  t.after(() => r.teardown());
  assert.equal(r.chain.rejections.length, 0);
  assert.equal(r.sdk.byAgent('setOnChainStatus').get('agent-1'), undefined, 'no chain repair for a deactivated sovagent');
  assert.equal(r.sdk.byAgent('activate').get('agent-1'), undefined);
  assert.equal(r.chain.snapshot()['agent-1'].writes, 0);
  assert.deepEqual(r.chain.hireable(), ['agent-2']);
});
