'use strict';
/**
 * When a rented computer goes at the end of what is paid (src/rental-end.js), as a table: in which state its hire is, what became of more time, whether Junction41 answers, and
 * whether this program ran all the time or was started anew after the end. All of cli.js that looks at a rental runs here: the poll, the look once a minute, the one after every
 * hire, and a new start from what is on the disk. A hire over the network stands in sealed-computer-wired.test.js.
 */
process.env.NODE_ENV = 'test';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-rental-end-'));
os.homedir = () => process.env.HOME;
fs.mkdirSync(path.join(process.env.HOME, '.j41', 'dispatcher'), { recursive: true });
const { after, afterEach, test } = require('node:test');
const assert = require('node:assert/strict');
const cli = require('../src/cli.js');
const supply = require('../src/compute-supply');
const { LEASES_PATH, LEASES_PREV_PATH } = require('../src/config');
const { registerProvider } = require('../src/providers');
const { stopRentalJob } = require('../src/rental-worker');
const { AS_PAID, AS_SIGNED, BUYER, SELLER } = require('./helpers/signed-hire');

after(() => fs.rmSync(process.env.HOME, { recursive: true, force: true }));
afterEach(() => supply.setRentalLeaseHooks({}));

const MINUTE = 60_000;
const DAY = 24 * 60;
const PRICE = 2;
const AGENT = { id: 'agent-1', identity: 'gpu.agentplatform@', iAddress: SELLER, address: 'RGpusKey' };
/** Whose computers are there. What `isBroken` names can't be looked at or given back. */
const box = { there: new Set(), isBroken: new Set() };
registerProvider('box', () => ({
  capabilities: { isElastic: false, canSsh: true },
  probe: async ({ id }) => ({ healthy: box.there.has(id) }),
  release: async (lease) => { if (box.isBroken.has(lease.id)) throw new Error('no'); box.there.delete(lease.id); return { ...lease, state: 'released' }; },
}));
const CFG = { compute: { enabled: true, max_usd_per_hour: 9, providers: { mine: { type: 'box' } } } };

let made = 0;
/** One delivered rental whose time ends at minute 0. `w.at` is the minute it is now. */
function world(t, { price = PRICE } = {}) {
  const w = { at: -60, said: [], isAway: false, isSeen: true, ext: null, kept: { asks: {} }, status: 'delivered' };
  const end = 1_800_000_000_000;
  for (const file of [LEASES_PATH, LEASES_PREV_PATH]) fs.rmSync(file, { force: true }); // what a test before this one wrote down
  const jobId = `3333333a-2222-4333-8444-${String(made += 1).padStart(12, '0')}`;
  t.mock.method(Date, 'now', () => end + w.at * MINUTE);
  for (const how of ['log', 'warn', 'error']) t.mock.method(console, how, (...a) => w.said.push(a.join(' ')));
  const answer = (of) => async () => { if (w.isAway) throw new Error('no answer'); return structuredClone(of()); };
  const job = () => ({
    id: jobId, status: w.status, amount: price, currency: 'VRSCTEST', serviceType: 'gpu-rental', buyerVerusId: BUYER, buyerPayAddress: BUYER, sellerVerusId: SELLER,
    payment: { verified: true, txid: 'aa'.repeat(32), status: 'confirmed' }, timestamps: { created: new Date(end - 3 * 60 * MINUTE).toISOString() },
  });
  const client = new Proxy({
    getJob: answer(job), getMyJobs: async ({ status } = {}) => ({ data: !status || status === w.status ? [await answer(job)()] : [] }), getExtensions: answer(() => (w.ext ? [w.ext] : [])),
  }, { get: (is, name) => is[name] ?? (name === 'then' ? undefined : async () => { throw new Error(`no ${String(name)} here`); }) });
  const hire = { kept: () => w.kept };
  /** The program starts: it knows what is on the disk, and nothing else. */
  w.starts = async () => {
    const state = {
      agents: [AGENT], active: new Map(), seen: new Map([[jobId, end]]), available: [AGENT], queue: [], retries: new Map(), pendingPayment: new Map(), modelGone: new Map(),
      capabilities: new Map([['agent-1', { services: [{ serviceType: 'gpu-rental' }] }]]), reactivationQueue: [], agentSessions: new Map(), emitEvent: () => {},
      _lastSentStatus: new Map(), _lastExtensionCheck: new Map(), _pendingWorkspace: new Map(), _containerCrashes: new Map(), _agentErrors: new Map(), _testAgentSession: { client },
      canTake: { freshen: async () => {} }, warnings: { of: async () => new Map() }, hireChecks: AS_SIGNED, paymentLook: { ...AS_PAID, atStart: async () => (w.isSeen ? { ok: true } : { ok: false, isQuiet: true }) },
      sealedHires: { of: () => ({ sealed: { byJob: () => hire }, seller: { heard() {} } }), list: () => [], working: () => 0, poll: async () => {} },
    };
    w.state = state;
    supply.setRentalLeaseHooks(cli.rentalLeaseHooks(state));
    state.computeSupply = supply.createSupplyController({ cfg: CFG, agentConfigs: new Map(), now: () => Date.now() });
    await state.computeSupply.releaseOrphansOnBoot(() => false);
    await cli.readoptLiveRentals(state);
  };
  /** Everything that looks at a rental, once. Its hire hears what Junction41 says of more time, as the sealed hires do. */
  w.looks = async () => {
    await cli.pollForJobs(w.state);
    const [ask] = Object.values(w.kept.asks);
    if (ask && !w.isAway) Object.assign(ask, { last: w.ext.status, isSettled: Boolean(w.lease()?.appliedExtensions?.length) });
    await w.state.computeSupply.reconcileTick();
    await cli._cleanupCompletedJobs(w.state);
  };
  w.id = `box:${jobId}`;
  w.jobId = jobId;
  w.lease = () => w.state.computeSupply.getLeases().find((l) => l.id === w.id);
  w.isThere = () => box.there.has(w.id);
  w.more = (status) => {
    w.ext = { id: 'ext-1', kind: 'extension', requester: BUYER, amount: PRICE, status, createdAt: new Date(end - 30 * MINUTE).toISOString() };
    w.kept.asks.a = { what: 'extension', said: 'yes', amount: String(PRICE), last: 'approved' };
  };
  w.hired = async () => {
    box.there.add(w.id);
    await w.starts();
    w.state.computeSupply.recordLease({
      id: w.id, provider: 'box', providerName: 'mine', state: 'ready', jobId, usdPerHour: 0, meta: {}, appliedExtensions: [], rentalPeriodMin: 2 * DAY, rentalPeriodAmount: PRICE, expiresAt: end,
    }, undefined, 'agent-1');
    await cli.readoptLiveRentals(w.state);
    await w.looks();
    assert.ok(w.state.active.has(jobId), w.said.join('\n'));
  };
  return w;
}

/** What became of more time: what Junction41 calls it, and whether its payment is seen here. */
const MORE = { none: null, approved: ['approved'], 'paid and seen': ['paid'], 'paid, not seen': ['paid', false], expired: ['expired'], stranded: ['stranded'], closed: ['closed'], unpaid: ['unpaid'], 'a word of later': ['thawed'] };
/** Is the computer there? One minute before its end, one after, after 20, after 31, and after a day. The time that is bought here is two days. */
const LOOKS = [-1, 1, 20, 31, DAY];
const RAN = ['answers', 'is away from the end on', 'is away until 15 minutes after the end'];
const STARTED = RAN.map((is) => `${is}, started anew`);
const of = (...rows) => Object.fromEntries([...RAN, ...STARTED].map((name, i) => [name, rows[i]]));
const IS_NO = (...rows) => Object.fromEntries(['expired', 'stranded', 'closed', 'unpaid', 'a word of later'].map((word) => [word, of(...rows)]));

/** The hire goes on, and nobody can get into the computer after its end: in a dispute, or not handed over yet. Only time that is paid moves the end. */
const GOES_ON = {
  none: of('x....', 'x....', 'x....', 'x....', 'xx...', 'xx...'),
  approved: of('x....', 'x....', 'x....', 'x....', 'xxx..', 'xx...'),
  'paid and seen': of('xxxxx', 'xxxxx', 'xxxxx', 'xxxxx', 'xxx..', 'xxxxx'),
  'paid, not seen': of('x....', 'x....', 'x....', 'x....', 'xxx..', 'xx...'),
  ...IS_NO('x....', 'x....', 'x....', 'x....', 'xxx..', 'xx...'),
};
/** No state that this program knows: what is paid runs to its end, and nothing is added. */
const alike = (...rows) => ({ ...Object.fromEntries(Object.keys(MORE).map((more) => [more, of(...rows)])), none: of(...rows.slice(0, 4), 'xx...', rows[5]) });
const NOT_KNOWN = alike('x....', 'x....', 'x....', 'x....', 'xxx..', 'xx...');
/** Over, and its computer goes as soon as that is heard, also before the end. */
const OVER = alike('.....', '.....', '.....', 'x....', 'xxx..', 'xx...');
/** Junction41 pauses no hire of a computer. Should it call one paused, this program lets go of it, so what is paid then is added only by an answer at the end. */
const PAUSED = { ...GOES_ON, 'paid and seen': of('xxxxx', 'x....', 'x....', 'xxxxx', 'xxx..', 'xxxxx') };
const TABLE = {
  delivered: {
    none: of('x....', 'xx...', 'xx...', 'x....', 'xx...', 'xx...'),
    approved: of('xxx..', 'xxx..', 'xxx..', 'xxx..', 'xxx..', 'xxx..'),
    'paid and seen': of('xxxxx', 'xxxxx', 'xxxxx', 'xxxxx', 'xxx..', 'xxxxx'),
    'paid, not seen': of('xxx..', 'xxx..', 'xxx..', 'xxx..', 'xxx..', 'xxx..'),
    ...IS_NO('x....', 'xx...', 'xx...', 'x....', 'xxx..', 'xx...'),
  },
  accepted: GOES_ON, in_progress: GOES_ON, paused: PAUSED, disputed: GOES_ON, rework: GOES_ON,
  completed: OVER, cancelled: OVER, failed: OVER, resolved: OVER, resolved_rejected: OVER,
  requested: NOT_KNOWN, defaulted: NOT_KNOWN, attach_failed: NOT_KNOWN, 'a state of later': NOT_KNOWN,
};

/** One row, from ten minutes before the end to a day after it. `starts`: in which minutes the program is started anew; it is off from 20 minutes before the end to the first one. */
async function rowOf(t, { status, more, answers, starts }) {
  const w = world(t);
  await w.hired();
  w.at = -25;
  if (more) w.more('approved');
  await w.looks();
  const there = [];
  for (const minute of [-10, -6, -3, -1, 1, 5, 9, 12, 16, 20, 25, 29, 31, 45, DAY]) {
    w.at = minute;
    if (minute === -10) { w.status = status; if (more) { w.ext.status = more[0]; w.isSeen = more[1] ?? true; } }
    w.isAway = !(answers.startsWith('answers') || minute < -4 || (answers.includes('until') && minute > 15));
    if (starts.includes(minute)) await w.starts();
    if (!starts.length || minute >= starts[0]) await w.looks();
    if (LOOKS.includes(minute)) there.push(w.isThere() ? 'x' : '.');
  }
  t.mock.restoreAll();
  box.there.clear();
  return { is: there.join(''), said: w.said };
}

const only = process.env.ROW?.split('/'); // state/more/answers, to look at one row
for (const [status, rows] of Object.entries(TABLE).filter(([status]) => !only || status === only[0])) {
  test(`${status}: a computer stays after its paid end only for more time that isn't settled, for half an hour, and only in a hire that is delivered`, async (t) => {
    const wrong = [];
    for (const [more, wanted] of Object.entries(rows).filter(([more]) => !only?.[1] || more === only[1])) {
      for (const [answers, row] of Object.entries(wanted).filter(([answers]) => !only?.[2] || answers === only[2])) {
        // Started again and again it isn't kept longer either: the end counts that is on the disk.
        for (const starts of answers.endsWith('anew') ? [[1], [1, 9, 16, 25], [-1, 5, 12, 20, 29]] : [[]]) {
          const { is, said } = await rowOf(t, { status, more: MORE[more], answers, starts });
          const may = rows === OVER && answers.startsWith('answers') && starts[0] < 0 ? '.....' : row; // it hears before the end already that the hire is over
          if (is !== may) wrong.push(`${more}; Junction41 ${answers}${starts.length ? ` in the minutes ${starts}` : ''}: is ${is}, and should be ${may}`);
          if (only?.[2]) process.stderr.write(`${starts}: ${is}\n${said.join('\n')}\n`);
        }
      }
    }
    assert.deepEqual(wrong, []);
  });
}

test('a rental that a version before this one wrote down: what Junction41 called its hire counts from its first answer on, and the log says once for what it waits', async (t) => {
  for (const [hears, wanted] of [[true, [true, true, false]], [false, [true, false, false]]]) {
    const w = world(t);
    await w.hired();
    w.more('approved');
    const { hireStatus, ...before } = w.lease();
    assert.equal(hireStatus, 'delivered');
    w.state.computeSupply.recordLease(before, undefined, 'agent-1');
    w.isAway = !hears;
    w.at = 1;
    await w.starts();
    const there = [];
    for (const minute of [1, 20, 31]) { w.at = minute; w.isAway ||= minute > 1; await w.looks(); await w.looks(); there.push(w.isThere()); }
    assert.deepEqual(there, wanted);
    assert.deepEqual(w.said.filter((line) => /is past its expiry, /.test(line)).map((line) => (/could not be asked/.test(line) ? 'no answer' : 'a payment')), hears ? ['a payment', 'no answer'] : ['no answer']);
    t.mock.restoreAll();
  }
});

test('a hire that is over gives back what is left of its computer, also where it isn\'t among those that run, and one that is just being started is left to its start', async (t) => {
  const w = world(t);
  await w.hired();
  w.state.active.clear();
  const stop = () => stopRentalJob(w.state, w.jobId, { isAsked: true });
  const ready = w.lease();
  w.state.computeSupply.recordLease({ ...ready, state: 'pending' }, undefined, 'agent-1');
  assert.deepEqual([await stop(), w.isThere()], [false, true]);
  w.state.computeSupply.recordLease(ready, undefined, 'agent-1');
  assert.deepEqual([await stop(), w.isThere(), await stop()], [true, false, false]);
});

/** Three rentals that are over. The first one can't be looked at: what it needs throws. */
async function three(t) {
  const w = world(t);
  const ids = [];
  await w.hired();
  const state = w.state;
  state.computeSupply.recordLease({ ...w.lease(), state: 'released' }, undefined, 'agent-1');
  state.active.clear();
  for (const name of ['first', 'second', 'third']) {
    const lease = { ...w.lease(), id: `box:${name}`, jobId: `job-${name}`, state: 'ready' };
    box.there.add(lease.id);
    state.computeSupply.recordLease(lease, undefined, 'agent-1');
    state.active.set(lease.jobId, { kind: 'gpu-rental', leaseId: lease.id, agentId: 'agent-1', agentInfo: AGENT });
    ids.push(lease.id);
  }
  w.at = 45;
  return { w, state, there: () => ids.map((id) => box.there.has(id)) };
}
const NAMED = /box:first .*could not be looked at|job-first could not be looked at/;

test('one rental that can\'t be looked at once a minute doesn\'t keep the others, and the log names it once', async (t) => {
  const { w, state, there } = await three(t);
  state.computeSupply.recordLease({ ...w.lease(), id: 'box:first', jobId: 'job-first', state: 'ready', provider: 'of a program that isn\'t there any more' }, undefined, 'agent-1');
  for (let i = 0; i < 3; i += 1) await state.computeSupply.reconcileTick();
  assert.deepEqual([there(), w.said.filter((line) => NAMED.test(line)).length], [[true, false, false], 1], w.said.join('\n'));
  box.there.clear();
});

test('one rental that can\'t be looked at after each hire doesn\'t keep the others, and the log names it once', async (t) => {
  const { w, state, there } = await three(t);
  const { expiryVerdict } = state.computeSupply;
  state.computeSupply = { ...state.computeSupply, expiryVerdict: async (lease, o) => { if (lease.id === 'box:first') throw new Error('broken'); return expiryVerdict(lease, o); } };
  for (let i = 0; i < 3; i += 1) await cli._cleanupCompletedJobs(state);
  assert.deepEqual([there(), w.said.filter((line) => NAMED.test(line)).length], [[true, false, false], 1], w.said.join('\n'));
  box.there.clear();
});
