'use strict';
/**
 * When a rented computer goes at the end of what is paid (src/rental-end.js), as a table: in which state its hire is, what became of more time, whether Junction41 answers, and
 * whether this program ran all the time or was started anew after the end. All of cli.js that looks at a rental runs here: the poll, the look once a minute, the one after every
 * hire, and a new start from what is on the disk. A hire over the network stands in sealed-computer-wired.test.js. The end itself is one for both sides: where Junction41's is
 * later, that one counts (the last column, and the tests after the table).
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
const { holdRentalForPayment, releaseRentalPaymentHold, startRentalJob, stopRentalJob } = require('../src/rental-worker');
const { createRentals } = require('../src/sealed-hires/rentals');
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
  const w = { at: -60, said: [], isAway: false, isSeen: true, ext: null, endThere: null, kept: { asks: {} }, status: 'delivered' };
  const end = 1_800_000_000_000;
  for (const file of [LEASES_PATH, LEASES_PREV_PATH]) fs.rmSync(file, { force: true }); // what a test before this one wrote down
  const jobId = `3333333a-2222-4333-8444-${String(made += 1).padStart(12, '0')}`;
  t.mock.method(Date, 'now', () => end + w.at * MINUTE);
  for (const how of ['log', 'warn', 'error']) t.mock.method(console, how, (...a) => w.said.push(a.join(' ')));
  const answer = (of) => async () => { if (w.isAway) throw new Error('no answer'); return structuredClone(of()); };
  const job = () => ({
    id: jobId, status: w.status, amount: price, currency: 'VRSCTEST', serviceType: 'gpu-rental', buyerVerusId: BUYER, buyerPayAddress: BUYER, sellerVerusId: SELLER,
    payment: { verified: true, txid: 'aa'.repeat(32), status: 'confirmed' }, timestamps: { created: new Date(end - 3 * 60 * MINUTE).toISOString() },
    reviewWindowExpiresAt: w.endThere === null ? null : new Date(end + w.endThere * MINUTE).toISOString(),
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
  /** In which minute its time ends, as it is written down with it. */
  w.ends = () => (JSON.parse(fs.readFileSync(LEASES_PATH, 'utf8'))[w.id].expiresAt - end) / MINUTE;
  /** `isOld`: a program before this one wrote it down, without the moment of its delivery. */
  w.hired = async (isOld = false) => {
    box.there.add(w.id);
    await w.starts();
    w.state.computeSupply.recordLease({
      id: w.id, provider: 'box', providerName: 'mine', state: 'ready', jobId, usdPerHour: 0, meta: {}, appliedExtensions: [], rentalPeriodMin: 2 * DAY, rentalPeriodAmount: PRICE, expiresAt: end,
      ...(isOld || { startedAt: end - 2 * DAY * MINUTE, deliveredAt: end - 2 * DAY * MINUTE }),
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
const LATER = 'answers, and its end is two minutes later';
const of = (...rows) => Object.fromEntries([...RAN, ...STARTED, LATER].map((name, i) => [name, rows[i]]));
const IS_NO = (...rows) => Object.fromEntries(['expired', 'stranded', 'closed', 'unpaid', 'a word of later'].map((word) => [word, of(...rows)]));

/** The hire goes on, and nobody can get into the computer after its end: in a dispute, or not handed over yet. Only time that is paid moves the end. */
const GOES_ON = {
  none: of('x....', 'x....', 'x....', 'x....', 'xx...', 'xx...', 'xx...'),
  approved: of('x....', 'x....', 'x....', 'x....', 'xxx..', 'xx...', 'xx...'),
  'paid and seen': of('xxxxx', 'xxxxx', 'xxxxx', 'xxxxx', 'xxx..', 'xxxxx', 'xxxxx'),
  'paid, not seen': of('x....', 'x....', 'x....', 'x....', 'xxx..', 'xx...', 'xx...'),
  ...IS_NO('x....', 'x....', 'x....', 'x....', 'xxx..', 'xx...', 'xx...'),
};
/** No state that this program knows: what is paid runs to its end, and nothing is added. */
const alike = (...rows) => ({ ...Object.fromEntries(Object.keys(MORE).map((more) => [more, of(...rows)])), none: of(...rows.slice(0, 4), 'xx...', ...rows.slice(5)) });
const NOT_KNOWN = alike('x....', 'x....', 'x....', 'x....', 'xxx..', 'xx...', 'xx...');
/** Over, and its computer goes as soon as that is heard, also before the end. */
const OVER = alike('.....', '.....', '.....', 'x....', 'xxx..', 'xx...', '.....');
/** Junction41 pauses no hire of a computer. Should it call one paused, this program lets go of it, so what is paid then is added only by an answer at the end. */
const PAUSED = { ...GOES_ON, 'paid and seen': of('xxxxx', 'x....', 'x....', 'xxxxx', 'xxx..', 'xxxxx', 'xxxxx') };
const TABLE = {
  delivered: {
    none: of('x....', 'xx...', 'xx...', 'x....', 'xx...', 'xx...', 'xx...'),
    approved: of('xxx..', 'xxx..', 'xxx..', 'xxx..', 'xxx..', 'xxx..', 'xxxx.'),
    'paid and seen': of('xxxxx', 'xxxxx', 'xxxxx', 'xxxxx', 'xxx..', 'xxxxx', 'xxxxx'),
    'paid, not seen': of('xxx..', 'xxx..', 'xxx..', 'xxx..', 'xxx..', 'xxx..', 'xxxx.'),
    ...IS_NO('x....', 'xx...', 'xx...', 'x....', 'xxx..', 'xx...', 'xx...'),
  },
  accepted: GOES_ON, in_progress: GOES_ON, paused: PAUSED, disputed: GOES_ON, rework: GOES_ON,
  completed: OVER, cancelled: OVER, failed: OVER, resolved: OVER, resolved_rejected: OVER,
  requested: NOT_KNOWN, defaulted: NOT_KNOWN, attach_failed: NOT_KNOWN, 'a state of later': NOT_KNOWN,
};

/** One row, from ten minutes before the end to a day after it. `starts`: in which minutes the program is started anew; it is off from 20 minutes before the end to the first one. */
async function rowOf(t, { status, more, answers, starts }) {
  const w = world(t);
  if (answers === LATER) w.endThere = 2;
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

/**
 * A computer that is started now, for two days: `waits` minutes until it answers, `delivers` minutes until its delivery is taken. Its hire is sealed, or from before that (`isReadable`).
 * Junction41 counts from the delivery.
 */
async function rented(t, { waits = 5, delivers = 1, isReadable = false }) {
  const w = world(t);
  await w.starts();
  w.at = -2 * DAY;
  const { state } = w;
  const controller = state.computeSupply;
  const ssh = { host: 'gpu.example.com', port: 2222, user: 'renter', hostKey: 'ssh-ed25519 AAAA', ...(isReadable && { password: 'pw' }) };
  const provider = {
    capabilities: { canSsh: true, isElastic: false }, discover: async () => [{ id: 'one', usdPerHour: 0 }], acquire: async () => ({ id: w.id, provider: 'box', state: 'pending', usdPerHour: 0, meta: {} }),
    waitReady: async (lease) => { w.at += waits; box.there.add(w.id); return { ...lease, state: 'ready', ssh }; },
  };
  const taken = () => { w.at += delivers; w.endThere = w.at + 2 * DAY; };
  w.posted = [];
  const client = {
    confirmWorkerAttached: async () => {}, getJob: async () => ({ id: w.jobId, status: 'in_progress' }), postRentalSecret: async (_, secret) => { w.posted.push(secret); }, deliverJob: async () => { taken(); return {}; },
  };
  await startRentalJob({
    state, controller, provider, providerName: 'mine', client, agentInfo: AGENT, job: { id: w.jobId, amount: PRICE, currency: 'VRSCTEST', payment: { verified: true, txid: 'aa'.repeat(32) } },
    jobTimeoutMin: 2 * DAY, periodPrice: PRICE, now: Date.now(), ...(isReadable ? { signDeliver: async () => ({ signature: 's', timestamp: 1 }) } : { renterKey: 'ssh-ed25519 AAAA' }),
  });
  w.rentals = createRentals({ state, settings: () => CFG, clientOf: () => client });
  if (!isReadable) { taken(); w.rentals.delivered(w.jobId, Date.now()); }
  return w;
}

test('a computer that takes five minutes to start has its whole time from the delivery on, and a payment that Junction41 counts in its last minute still gives time', async (t) => {
  const w = await rented(t, {});
  assert.equal(w.ends(), w.endThere);
  const end = w.endThere;
  w.at = end - 30;
  w.more('approved');
  await w.looks();
  w.at = end - 1;
  await w.looks();
  assert.ok(w.isThere(), 'the buyer has the time that they paid for');
  w.at = end + 24.5; // Junction41 counts a payment until 25 minutes after the end
  await w.looks();
  assert.ok(w.isThere(), w.said.join('\n'));
  w.more('paid');
  await w.looks();
  assert.deepEqual([w.isThere(), w.ends()], [true, end + 2 * DAY]);
  box.there.clear();
});

test('a hire from before the sealed ones: its time counts from the delivery too, and the end that its buyer reads is that one', async (t) => {
  const w = await rented(t, { isReadable: true });
  assert.equal(w.ends(), w.endThere);
  const [{ expiresAt }] = w.posted;
  assert.ok(Math.abs(new Date(expiresAt).getTime() - w.lease().expiresAt) <= MINUTE, 'but for the minute that the delivery itself took');
  box.there.clear();
});

test('a second delivery of the same computer doesn\'t begin its time again, and one from before its start is none of its own', async (t) => {
  const w = await rented(t, {});
  const end = w.ends();
  w.at += 60;
  w.rentals.delivered(w.jobId, Date.now());
  assert.equal(w.ends(), end);
  const { deliveredAt, ...undelivered } = w.lease();
  w.state.computeSupply.recordLease(undelivered, undefined, 'agent-1');
  w.rentals.delivered(w.jobId, undelivered.startedAt - 1);
  assert.equal(w.lease().deliveredAt, undefined);
  box.there.clear();
});

test('a computer that runs at the update takes the later end from Junction41\'s first answer on, also where that comes only after its own end, and keeps it over a new start', async (t) => {
  for (const hears of [-60, 1]) {
    const w = world(t);
    w.endThere = 6;
    w.isAway = hears > 0;
    await w.hired(true);
    assert.equal(w.ends(), hears > 0 ? 0 : 6);
    w.at = 1;
    w.isAway = false;
    await w.looks();
    assert.deepEqual([w.isThere(), w.ends()], [true, 6], w.said.join('\n'));
    w.isAway = true;
    await w.starts();
    w.at = 5;
    await w.looks();
    assert.deepEqual([w.isThere(), w.ends()], [true, 6]);
    w.isAway = false;
    w.at = 7;
    await w.looks();
    assert.equal(w.isThere(), false);
    t.mock.restoreAll();
  }
});

test('a new start, and the look once a minute, ask for Junction41\'s end themselves, also where no poll heard it before', async (t) => {
  for (const asks of [(w) => w.starts(), (w) => w.state.computeSupply.reconcileTick()]) {
    const w = world(t);
    w.endThere = 6;
    w.isAway = true;
    await w.hired(true);
    w.at = 1;
    w.isAway = false;
    await asks(w);
    assert.deepEqual([w.isThere(), w.ends()], [true, 6], w.said.join('\n'));
    box.there.clear();
    t.mock.restoreAll();
  }
});

test('more time twice is added to the one end, and taking one back takes only its own time', async (t) => {
  const w = world(t);
  w.endThere = 1;
  await w.hired();
  assert.equal(w.ends(), 1);
  const more = (id) => { w.state.computeSupply.extendLease(w.id, 2 * DAY * MINUTE, id); };
  more('ext-a');
  await w.looks(); // Junction41's end doesn't have it yet
  more('ext-b');
  assert.equal(w.ends(), 4 * DAY);
  w.endThere += 4 * DAY;
  await w.looks();
  await w.looks();
  assert.equal(w.ends(), 1 + 4 * DAY);
  w.state.computeSupply.revertLeaseExtension(w.id, 'ext-a');
  w.endThere -= 2 * DAY;
  await w.looks();
  assert.equal(w.ends(), 1 + 2 * DAY);
  box.there.clear();
});

test('Junction41 has added more time before this program does: with the poll that adds it the end is the old one and that time, never two minutes more, and never twice', async (t) => {
  for (const [isOld, clock] of [[false, 0], [false, 1], [true, 6]]) {
    const w = world(t);
    w.endThere = clock;
    await w.hired(isOld);
    assert.equal(w.ends(), clock);
    w.at = -25;
    w.more('approved');
    await w.looks();
    assert.equal(w.ends(), clock);
    w.more('paid');
    w.endThere += 2 * DAY;
    const ends = [];
    w.isSeen = false; // its payment isn't seen here yet, so the time isn't added
    await cli.pollForJobs(w.state);
    ends.push(w.ends());
    w.isSeen = true;
    for (let i = 0; i < 3; i += 1) { await cli.pollForJobs(w.state); ends.push(w.ends()); await w.state.computeSupply.reconcileTick(); }
    await w.starts();
    await w.looks();
    ends.push(w.ends());
    assert.deepEqual(ends, [isOld ? 12 : 2, ...Array(4).fill(clock + 2 * DAY)]);
    // At the end it is asked the same way.
    w.at = clock + 2 * DAY + 1;
    await w.looks();
    assert.equal(w.isThere(), false);
    t.mock.restoreAll();
  }
});

test('an end far off in Junction41\'s answer keeps no computer: two minutes more count, and twelve where nobody here knows when it was delivered, asked however often', async (t) => {
  for (const [isOld, most] of [[false, 2], [true, 12]]) {
    const w = world(t);
    w.endThere = 90 * DAY;
    await w.hired(isOld);
    for (w.at = -50; w.at < 0; w.at += 10) await w.looks();
    assert.equal(w.ends(), most);
    const heard = w.lease().endsThere;
    w.endThere += DAY;
    await w.looks();
    assert.deepEqual([w.ends(), w.lease().endsThere - heard], [most, DAY * MINUTE], 'what Junction41 said last is kept, also where it changes nothing yet');
    w.at = most + 1;
    await w.looks();
    assert.equal(w.isThere(), false);
    t.mock.restoreAll();
  }
});

test('a payment hold that began while this program was off: after it the computer stays as long as Junction41 says, for so much longer as the hold lasted here, and no more', async (t) => {
  for (const [there, ends] of [[60, 60], [30 + 30 + 2, 62], [90 * DAY, 62]]) { // held from minute -50 on, heard of at -40, over at -10: 30 minutes here
    const w = world(t);
    await w.hired();
    w.at = -40;
    await w.starts();
    await holdRentalForPayment(w.state, w.jobId);
    w.at = -10;
    assert.equal(await releaseRentalPaymentHold(w.state, w.jobId), true);
    assert.equal(w.ends(), 30);
    w.endThere = there;
    await w.looks();
    assert.equal(w.ends(), ends);
    await w.starts();
    assert.equal(w.ends(), ends, 'also after a new start');
    w.at = ends - 1;
    await w.looks();
    assert.equal(w.isThere(), true);
    w.at = ends + 1;
    await w.looks();
    assert.equal(w.isThere(), false);
    t.mock.restoreAll();
  }
});

test('no end in Junction41\'s answer, or an earlier one, changes nothing', async (t) => {
  const w = world(t);
  await w.hired();
  for (const [there, ends] of [[null, 0], [-50, 0], [1, 1], [null, 1]]) {
    w.endThere = there;
    await w.looks();
    assert.equal(w.ends(), ends, `${there}`);
  }
  for (const status of ['completed', 'resolved', 'a word of later']) w.state.computeSupply.noteHire(w.id, { status, endsAt: Date.now() + 90 * DAY * MINUTE });
  assert.equal(w.ends(), 1, 'a hire that doesn\'t go on gives no time');
  box.there.clear();
});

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
  const other = { ...ready, id: 'box:other', jobId: 'job-other' };
  w.state.computeSupply.recordLease(other, undefined, 'agent-1');
  box.there.add(other.id);
  assert.deepEqual([await stop(), w.isThere(), await stop()], [true, false, false]);
  assert.deepEqual([box.there.has(other.id), w.state.computeSupply.getLeases().find((l) => l.id === other.id)?.state], [true, ready.state], 'the computer of another buyer stays');
  box.there.clear();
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
