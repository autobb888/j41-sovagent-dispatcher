'use strict';
/** The three lists for the owner: what needs attention, what was sold, and refunds: from the files, from the running dispatcher, printed, as data, and in the menu. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createLists } = require('../src/lists');
const { ask, attentionLines, runListCommand } = require('../src/lists/command');
const { listRoutes } = require('../src/lists/routes');
const { createRunning } = require('../src/lists/running');
const { sealedLines } = require('../src/sealed-hires/show');
const { createListScreens, countAttention } = require('../src/tui/list-screens');

const TX = 'ab'.repeat(32);
const NOW = Date.parse('2026-12-26T12:00:00Z');
const jobNo = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function folder(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lists-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, '.j41', 'dispatcher');
  fs.mkdirSync(dir, { recursive: true });
  const put = (name, value) => {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), typeof value === 'string' ? value : JSON.stringify(value));
  };
  return { home, dir, put };
}

const refund = (status, more = {}) => ({ status, agentInfoId: 'agent-1', refundAmount: 1.5, orphan: { currency: 'VRSCTEST' }, buyerAddress: 'iBuyer', enqueuedAt: '2026-12-20T10:00:00.000Z', ...more });

/** One refund of each sort: 1 waits, 2 held, 3 blocked, 4 can't be sent here, 5 approved, 6 sent, 7 refused, 8 a marker alone, 9 not recorded, 10 not accepted. */
function putRefunds({ put }) {
  put('pending-refunds.json', {
    [jobNo(1)]: refund('pending_approval'), [jobNo(2)]: refund('pending_approval', { held: { reason: 'the payment isn\'t there' } }), [jobNo(3)]: refund('approved'),
    [jobNo(4)]: refund('needs_review', { reason: 'address unknown' }), [jobNo(5)]: refund('approved'), [jobNo(6)]: refund('refunded', { refundTxid: TX }), [jobNo(7)]: refund('rejected', { rejectedReason: 'no' }),
  });
  put(`refund-locks/${jobNo(3)}.inflight.json`, { jobId: jobNo(3), amount: 1.5, currency: 'VRSCTEST', buyerAddress: 'iBuyer', at: NOW });
  put(`refund-locks/stranded_hire_${jobNo(8)}.inflight.json`, { jobId: `stranded:hire:${jobNo(8)}`, amount: 2, currency: 'VRSCTEST', buyerAddress: 'iOther', at: NOW });
  put('dispute-refund-reports.json', { [jobNo(9)]: { txid: TX, agentInfoId: 'agent-1', queuedAt: new Date().toISOString() }, [jobNo(10)]: { txid: TX, agentInfoId: 'agent-1', queuedAt: new Date().toISOString(), refusedAt: NOW, refusedCode: 'TX_WRONG' } });
}

const cli = (home, args) => {
  const { NODE_ENV: _, ...env } = process.env;
  return spawnSync(process.execPath, [path.join(__dirname, '..', 'src', 'cli.js'), ...args], { env: { ...env, HOME: home }, encoding: 'utf8', timeout: 60_000 });
};

test('refunds: the printed list and the data have the same ones, each with its state, and what is over only with --all', (t) => {
  const f = folder(t);
  putRefunds(f);
  for (const all of [[], ['--all']]) {
    const data = JSON.parse(cli(f.home, ['refunds', 'list', '--json', ...all]).stdout);
    const states = Object.fromEntries(data.items.map((i) => [i.key.slice(-2), i.state]));
    assert.deepEqual(states, {
      '01': 'pending_approval', '02': 'held', '03': 'blocked', '04': 'needs_review', '05': 'approved', ...(all.length && { '06': 'refunded', '07': 'rejected' }), '08': 'blocked', '09': 'not_recorded', '10': 'not_accepted',
    });
    assert.deepEqual([data.next, data.notAsked], [null, []]);
    const text = cli(f.home, ['refunds', 'list', ...all]).stdout;
    // The table cuts a key to ten characters, so its rows are counted: the ones of the queue, and the others by their whole key.
    assert.match(text, new RegExp(`Total: ${all.length ? 7 : 5}\\b`));
    for (const n of [3, 8, 9, 10]) assert.ok(text.includes(n === 3 ? 'BLOCKED-inflight' : jobNo(n)), `${n}\n${text}`);
    assert.equal(/refunded/.test(text), all.length > 0);
  }
});

test('a refund that may have been paid already: what was seen, how to name it, and what the menu offers', async (t) => {
  const f = folder(t);
  const [one, two] = [TX, 'cd'.repeat(32)];
  const held = (...txids) => ({ held: { reason: `Junction41 has seen ${txids.join(' and ')}`, txids, since: NOW, checkedAt: NOW } });
  f.put('pending-refunds.json', { [jobNo(1)]: refund('pending_approval', held(one)), [jobNo(2)]: refund('approved', held(one, two)) });
  const { items } = await createLists({ dir: f.dir }).attention();
  assert.deepEqual(items.filter((i) => i.about === 'refund').map((i) => i.do), [`j41-dispatcher refunds report ${jobNo(1)} ${one}`, `j41-dispatcher refunds report ${jobNo(2)} <txid>`]);
  assert.ok(items.every((i) => i.about !== 'refund' || i.text.includes(one)));
  const text = cli(f.home, ['refunds', 'list']).stdout;
  assert.match(text, new RegExp(`refunds report ${jobNo(1)} ${one}`));
  assert.match(text, new RegExp(`refunds approve ${jobNo(1)}\\n`));
  assert.doesNotMatch(text, /--pay-unconfirmed/);
  const [ran, answers] = [[], [(q) => q.choices[0].value, 'not_these', '', (q) => q.choices[0].value, 'report', one, '', '__back']];
  await createListScreens({ dir: f.dir, call: async () => { throw new Error('is it running?'); }, clear: () => {}, print: () => {}, run: async (args) => { ran.push(args); }, prompt: async (q) => { const a = answers.shift(); return { [q.name]: typeof a === 'function' ? a(q) : a }; } }).refunds();
  assert.deepEqual(ran, [['refunds', 'approve', jobNo(1)], ['refunds', 'report', jobNo(1), one]]);
});

test('a payment that the buyer made twice: the list, what needs you and the menu say it in plain words, with a command that takes it alone', async (t) => {
  const f = folder(t);
  const sr = require('../src/stranded-refunds');
  const legId = `hire:${jobNo(1)}:again:${TX}`;
  const leg = sr.parseLeg({ legId, kind: 'hire', why: 'paid_twice', jobId: jobNo(1), payAddress: 'iBuyer', buyerVerusId: 'iBuyer', amount: 1.5, currency: 'VRSCTEST', txid: TX });
  const entry = sr.buildStrandedRefundEntry({ ...leg, end: sr.hireEndOf(legId, null, leg.why) }, 'agent-1', { nativeCoin: 'VRSCTEST' });
  f.put('pending-refunds.json', { [jobNo(1)]: refund('pending_approval'), [`stranded:${legId}`]: entry });
  const words = `Paid twice by the buyer, by mistake. Send it back: 1.5 VRSCTEST (job ${jobNo(1)}). It isn't the refund of the hire itself, and you did nothing wrong.`;
  const { items } = JSON.parse(cli(f.home, ['refunds', 'list', '--json']).stdout);
  const is = items.find((i) => i.key === `stranded:${legId}`);
  assert.deepEqual([is.state, is.jobId, is.text, is.do], ['pending_approval', jobNo(1), `It waits for your yes. ${words}`, `j41-dispatcher refunds approve stranded:${legId}`]);
  const text = cli(f.home, ['refunds', 'list']).stdout;
  assert.ok(text.includes(`\n  ${words}\n`), text);
  assert.ok(text.includes(`id: stranded:${legId}`), text);
  const waiting = (await createLists({ dir: f.dir }).attention()).items;
  assert.deepEqual(waiting.map((i) => [i.do, i.text.includes(words)]).sort(), [[`j41-dispatcher refunds approve ${jobNo(1)}`, false], [`j41-dispatcher refunds approve stranded:${legId}`, true]].sort());
  const ran = [];
  const printed = [];
  const rows = (q) => q.choices.map((c) => c.name.split(/ {2,}/).slice(1).join(' '));
  const answers = [(q) => { assert.deepEqual(rows(q).slice(0, 2).sort(), ['iBuyer waits for your yes', 'iBuyer waits for your yes (paid twice by the buyer)']); return q.choices.find((c) => c.name.includes('paid twice')).value; }, 'approve', '', '__back'];
  await createListScreens({
    dir: f.dir, call: async () => { throw new Error('is it running?'); }, clear: () => {}, print: (line) => { printed.push(line.trim()); }, run: async (args) => { ran.push(args); },
    prompt: async (q) => { const a = answers.shift(); return { [q.name]: typeof a === 'function' ? a(q) : a }; },
  }).refunds();
  assert.deepEqual([ran, printed.includes(`It waits for your yes. ${words}`)], [[['refunds', 'approve', `stranded:${legId}`]], true]);
});

test('a refund whose signed transaction can still get into a block: it isn\'t on the list of what waits for a person, and the menu offers only what works', async (t) => {
  const f = folder(t);
  const [rawhex, txid] = ['aa', TX];
  const marker = (n, more) => f.put(`refund-locks/${jobNo(n)}.inflight.json`, { jobId: jobNo(n), amount: 1.5, currency: 'VRSCTEST', buyerAddress: 'iBuyer', at: NOW, txid, ...more });
  f.put('pending-refunds.json', Object.fromEntries([1, 2, 3, 4].map((n) => [jobNo(n), refund('approved')])));
  marker(1, { rawhex, isAtOwnNode: true });
  marker(2, { rawhex, spentAt: 100 });
  marker(3, { rawhex, isOver: true });
  marker(4, {}); // of an older version
  const { items } = await createLists({ dir: f.dir }).attention();
  assert.deepEqual(items.filter((i) => i.about === 'refund').map((i) => i.id).sort(), [2, 3, 4].map(jobNo));
  const offered = [];
  const pickRow = (n) => (q) => q.choices[n].value;
  const answers = [0, 1, 2, 3].flatMap((n) => [pickRow(n), (q) => { offered.push(q.choices.map((c) => c.value).filter((v) => v !== '__back')); return '__back'; }]).concat('__back');
  await createListScreens({ dir: f.dir, call: async () => { throw new Error('is it running?'); }, clear: () => {}, print: () => {}, run: async () => assert.fail('nothing was chosen'), prompt: async (q) => { const a = answers.shift(); return { [q.name]: typeof a === 'function' ? a(q) : a }; } }).refunds();
  assert.deepEqual(offered, [[], ['unblock'], ['report', 'unblock'], ['report']]);
});

test('refunds: files that are missing, empty or damaged', async (t) => {
  const f = folder(t);
  const lists = createLists({ dir: f.dir });
  assert.deepEqual(await lists.refunds(), { items: [], next: null, notAsked: [] });
  f.put('pending-refunds.json', {});
  assert.deepEqual((await lists.refunds()).items, []);
  f.put('pending-refunds.json', '{"half');
  f.put('stranded-reports.json', 'x');
  f.put(`refund-locks/${jobNo(3)}.inflight.json`, '{"ha');
  const is = await lists.refunds();
  assert.equal(is.notAsked.length, 2);
  assert.deepEqual(is.items.map((i) => [i.key, i.state]), [[jobNo(3), 'blocked']], 'a marker that can\'t be read may be a payment');
  assert.match(cli(f.home, ['refunds', 'list']).stdout, /can't be read/);
  f.put('pending-refunds.json', { [jobNo(3)]: refund('approved') });
  assert.deepEqual((await lists.refunds()).items.map((i) => [i.state, i.isYours]), [['blocked', true]], 'nor does it go out by itself');
});

test('attention: money first, then what has a deadline, and what couldn\'t be looked at', async (t) => {
  const f = folder(t);
  assert.deepEqual(await createLists({ dir: f.dir }).attention(), { items: [], next: null, notAsked: [{ what: 'hires that are held back', why: 'the dispatcher isn\'t running' }, { what: 'disputes', why: 'the dispatcher isn\'t running' }, { what: 'computers that stopped too early', why: 'the dispatcher isn\'t running' }, { what: 'what nobody can order', why: 'the dispatcher isn\'t running' }, { what: 'orders that nobody has paid', why: 'the dispatcher isn\'t running' }] });

  putRefunds(f);
  const bought = (no, more) => f.put(`purchases/pur_${no.repeat(32)}.json`, { v: 1, version: 1, id: `pur_${no.repeat(32)}`, kind: 'agent', seller: 'iSeller', sellerName: 'shop@', buyerAgent: 'agent-1', createdAt: '2026-12-26T10:00:00.000Z', updatedAt: '2026-12-26T10:00:00.000Z', offer: { total: '1.05', currency: 'VRSCTEST' }, ...more });
  bought('a', { state: 'pending_approval', expiresAt: '2026-12-27T10:00:00.000Z' });
  bought('b', { state: 'needs_owner', reason: 'not_enough_money' });
  bought('c', { state: 'working' });
  f.put(`purchases/pur_${'d'.repeat(32)}.json`, '{"v":1');
  f.put('fee-tank-status.json', { at: NOW, agents: [{ agentId: 'agent-1', writes: 0 }, { agentId: 'agent-2', writes: 500 }] });
  f.put('agents/agent-1/keys.json', {});
  f.put(`agents/agent-1/data-purchases/iPgkwWCcvvDurubJAgDfcBVfji9K6Q45id-7.json`, {
    v: 1, step: 'released', jobId: jobNo(20), sale: 7, seller: 'iPgkwWCcvvDurubJAgDfcBVfji9K6Q45id', at: '2026-12-25T10:00:00.000Z', partsExpireAt: '2026-12-31T10:00:00.000Z', terms: { v: 2, edition: 1, dataset: 'apples', buy: 'rows', rows: 50, price: '0.01' }, record: { title: 'T' }, price: { rows: 50, amount: '0.5', fee: '0.025', currency: 'VRSCTEST' },
  });
  const running = {
    agentIds: () => ['agent-1'],
    held: () => [{ jobId: jobNo(30), agentId: 'agent-1', paid: true, amount: 3, currency: 'VRSCTEST', reason: 'the price differs' }, { jobId: jobNo(31), agentId: 'agent-1', paid: false, reason: 'the price differs' },
      { jobId: jobNo(32), agentId: 'agent-1', paid: true, amount: 3, currency: 'VRSCTEST', code: 'HIRE_PAYMENT_NOT_THERE', reason: 'the node doesn\'t show it' }, { jobId: jobNo(33), agentId: 'agent-1', paid: true, code: 'HIRE_PAYMENT_UNCHECKED', isData: true, reason: 'no answer' },
      { jobId: jobNo(34), agentId: 'agent-1', paid: true, amount: 3, currency: 'VRSCTEST', code: 'HIRE_PAYMENT_NOT_THERE', part: { id: 'e', what: 'more', price: '0.5' }, reason: 'the node doesn\'t show it' },
      { jobId: jobNo(35), agentId: 'agent-1', paid: true, amount: 3, currency: 'VRSCTEST', code: 'HIRE_PAYMENT_TAKEN', reason: 'another one has begun with it' }],
    disputes: async () => ({ items: [{ jobId: jobNo(40), agentId: 'agent-1', until: '2026-12-26T18:00:00.000Z' }], notAsked: [{ what: 'the disputes of agent-2', why: 'it is away' }] }),
    gone: () => [],
    unpaid: async () => ({ items: [], notAsked: [] }),
  };
  const { items, notAsked } = await createLists({ dir: f.dir, running, warnings: { add: async (rows) => rows.map((r) => ({ ...r, warning: null })) }, now: () => NOW }).attention();
  assert.deepEqual(notAsked, [{ what: 'the disputes of agent-2', why: 'it is away' }]);
  const abouts = items.map((i) => i.about);
  assert.deepEqual(abouts.slice(-4), ['dispute', 'purchase', 'fee_wallet', 'hire'], JSON.stringify(items.map((i) => [i.key, i.until, i.since])));
  assert.deepEqual(items.slice(0, -4).reduce((n, i) => ({ ...n, [i.about]: (n[i.about] ?? 0) + 1 }), {}), { data: 1, refund: 6, purchase: 2, hire: 5 });
  for (const i of items) assert.deepEqual(Object.keys(i).sort(), ['about', 'agentId', 'amount', 'currency', 'do', 'id', 'key', 'since', 'text', 'until', 'warning']);
  assert.ok(!items.some((i) => [jobNo(5), jobNo(9)].includes(i.id)), 'what goes on by itself needs nobody');
  const [unseen, data] = [32, 33].map((no) => items.find((i) => i.id === jobNo(no)));
  assert.deepEqual([unseen.text, unseen.do], [`Nothing is begun for this hire: the node doesn't show it. To give the money back: j41-dispatcher ctl held-refund --job ${jobNo(32)}`, `j41-dispatcher ctl held-start --job ${jobNo(32)}`]);
  assert.equal(data.do, `j41-dispatcher ctl held-refund --job ${jobNo(33)}`, 'data is never handed over at a word');
  const more = items.find((i) => i.id === jobNo(34));
  assert.deepEqual([more.text, more.do, more.amount], [`The extra time of this hire hasn't begun: the node doesn't show it. To give the money back: j41-dispatcher ctl held-refund --job ${jobNo(34)}`, `j41-dispatcher ctl held-start --job ${jobNo(34)}`, '0.5']);
  const taken = items.find((i) => i.id === jobNo(35));
  assert.deepEqual([taken.text, taken.do], ['Nothing is begun for this hire: another one has begun with it.', `j41-dispatcher ctl held-start --job ${jobNo(35)}`], 'nothing came that could go back');
  const { until, amount, do: next } = items.find((i) => i.about === 'data');
  assert.deepEqual([until, amount, next], ['2026-12-31T10:00:00.000Z', '0.525', `j41-dispatcher data-open agent-1 ${jobNo(20)}`]);

  // A pack of a website: paused, going on, over; and one whose file is broken.
  const pack = (no, more) => f.put(`orders/J41-0000000${no}.json`, { v: 1, code: `J41-0000000${no}`, agent: 'agent-1', listing: 'Apples', sats: 142_500_000, unit: 'question', units: 50, used: 8, state: 'open', isPaused: true, lostAt: NOW, endsAt: NOW + 86_400_000, ...more });
  pack(1);
  pack(2, { isPaused: false });
  pack(3, { state: 'stopped' });
  f.put('orders/J41-00000004.json', '{');
  const withPacks = await createLists({ dir: f.dir, running, now: () => NOW }).attention();
  const [paused, ...others] = withPacks.items.filter((i) => i.about === 'pack');
  assert.deepEqual([others, paused.id, paused.agentId, paused.amount, paused.since, paused.until, paused.do], [[], 'J41-00000001', 'agent-1', '1.42500000', new Date(NOW).toISOString(), new Date(NOW + 86_400_000).toISOString(), 'j41-dispatcher packs list agent-1']);
  assert.match(paused.text, /is paused: 42 of 50 questions of "Apples" are left, .*packs stop J41-00000001$/);
  assert.match(withPacks.notAsked.find((n) => n.what === 'packs that were bought').why, /^1 file\(s\) can't be read: .*J41-00000004\.json$/);
  fs.rmSync(path.join(f.dir, 'orders'), { recursive: true });

  f.put('fee-tank-status.json', 'x');
  f.put(`agents/agent-1/data-purchases/iSeller-8.json`, '{');
  const worse = await createLists({ dir: f.dir, running }).attention();
  assert.equal(worse.notAsked.length, 3, JSON.stringify(worse.notAsked));
  assert.equal(worse.items.length, items.length - 1);
});

/** Junction41's lists of three sovagents: `count` sales in all, the newest first. */
function shop(count) {
  const kinds = ['agent', 'dataset', 'gpu-rental', 'api-endpoint'];
  const jobs = Array.from({ length: count }, (_, i) => ({
    id: jobNo(i), agent: `agent-${i % 3}`, serviceType: kinds[i % 4], buyerVerusId: 'iBuyer', status: 'completed', amount: 0.5, currency: 'VRSCTEST', payment: { verified: i % 5 !== 0 }, timestamps: { created: new Date(NOW - i * 60_000).toISOString() },
  }));
  const asked = [];
  return {
    asked, agentIds: () => ['agent-0', 'agent-1', 'agent-2'],
    jobsOf: async (id, { limit, offset }) => { asked.push([id, limit, offset]); return jobs.filter((j) => j.agent === id).slice(offset, offset + limit); },
  };
}

test('attention: what nobody can order from a sovagent, in the same words as `doctor`, and only those are looked at of whom something says so', async (t) => {
  const f = folder(t);
  const SINCE = Date.parse('2026-12-26T11:00:00Z');
  const asked = [];
  const said = { text: 'Nobody can order from data-1 now. What it sells is offered in the way from before. Publish it: j41-dispatcher datasets publish data-1', todo: 'Publish it: j41-dispatcher datasets publish data-1' };
  const answers = {
    'data-1': { id: 'data-1', canBe: false, ...said }, 'agent-2': { id: 'agent-2', canBe: true }, 'agent-3': { id: 'agent-3', canBe: null, text: 'agent-3: it isn\'t known now whether it can be hired.' },
    'model-1': { id: 'model-1', canBe: false, text: 'Its text', todo: 'Look whether its program runs' },
  };
  const state = {
    agents: ['data-1', 'agent-2', 'agent-3', 'model-1', 'agent-4'].map((id) => ({ id })),
    sellerNotices: { ordersSince: (id) => (['data-1', 'agent-2', 'agent-3'].includes(id) ? SINCE : null) }, canTake: { notNow: (id) => (id === 'model-1' ? ['a line'] : []) },
  };
  let at = NOW;
  const make = (more) => createRunning({ state, sessionOf: async () => ({ client: { getMyJobs: async () => ({ data: [] }) } }), now: () => at, hiresNow: async (ids) => { asked.push(ids); return ids.flatMap((id) => answers[id] ?? []); }, ...more });
  const look = async (running) => {
    const is = await createLists({ dir: f.dir, running, now: () => at }).attention();
    return { items: is.items.filter((i) => i.about === 'orders'), notAsked: is.notAsked };
  };
  const running = make();
  const { items, notAsked } = await look(running);
  assert.deepEqual(items.map(({ key, agentId, since, text, do: next }) => [key, agentId, since, text, next]), [
    ['orders:data-1', 'data-1', new Date(SINCE).toISOString(), said.text, 'j41-dispatcher datasets publish data-1'], ['orders:model-1', 'model-1', null, 'Its text', null],
  ]);
  assert.deepEqual(notAsked, [{ what: 'whether agent-3 can be ordered from', why: 'agent-3: it isn\'t known now whether it can be hired.' }]);
  at += 59_000;
  await look(running);
  assert.deepEqual(asked.splice(0), [['data-1', 'agent-2', 'agent-3', 'model-1']], 'kept for a minute');
  at += 2000;
  state.sellerNotices = undefined; // nothing was heard yet
  state.canTake = undefined;
  assert.deepEqual(await look(running), { items: [], notAsked: [] });
  assert.deepEqual(asked, [], 'nobody is looked at without a reason');

  // Many of them: some at a time, and it is said.
  state.agents = Array.from({ length: 30 }, (_, i) => ({ id: `s${String(i).padStart(2, '0')}` }));
  state.sellerNotices = { ordersSince: () => SINCE };
  for (const { id } of state.agents) answers[id] = { id, canBe: false, text: `${id} stands still`, todo: 'x' };
  const many = await look(make());
  assert.deepEqual([asked.splice(0).map((ids) => ids.length), many.items.length, many.notAsked], [[20], 20, [{ what: 'whether 10 more can be ordered from', why: 'all of them: j41-dispatcher doctor' }]]);
  const broken = await look(make({ hiresNow: async () => { throw new Error('no folder'); } }));
  assert.deepEqual([broken.items, broken.notAsked], [[], [{ what: 'what nobody can order', why: 'no folder' }]]);
  const { stdout } = cli(f.home, ['attention']);
  assert.match(stdout, /Not looked at: .*what nobody can order.*\(the dispatcher isn't running\)/);
});

test('sales: 5,000 of them a page at a time, each once and in order, and what was paid back', async (t) => {
  const f = folder(t);
  putRefunds(f);
  const running = shop(5000);
  const lists = createLists({ dir: f.dir, running });
  const all = [];
  let next;
  do {
    const page = await lists.sales({ next, limit: 100 });
    assert.ok(page.items.length <= 100);
    all.push(...page.items);
    ({ next } = page);
  } while (next);
  assert.deepEqual(all.map((s) => s.id), Array.from({ length: 5000 }, (_, i) => jobNo(i)));
  assert.ok(running.asked.every(([, limit]) => limit <= 100) && running.asked.length <= 3 * 52, `${running.asked.length}`);
  assert.deepEqual([all[6].paidBack, all[5].paidBack, all[5].paid, all[6].paid], ['1.5', null, false, true]);
  assert.deepEqual(all.slice(0, 4).map((s) => s.what), ['work', 'data', 'gpu', 'model']);

  const recent = await lists.sales({ since: new Date(NOW - 10 * 60_000).toISOString() });
  assert.deepEqual([recent.items.length, recent.next], [11, null]);
  await assert.rejects(lists.sales({ since: 'yesterday' }), /is a day/);
  await assert.rejects(lists.sales({ next: 'x' }), /page before/);
});

test('sales: the page that is printed has the rows of the data, a sovagent that can\'t be asked is named, and without the dispatcher that is said', async (t) => {
  const f = folder(t);
  const running = shop(120);
  const { jobsOf } = running;
  running.jobsOf = async (id, page) => { if (id === 'agent-2') throw new Error('it is away'); return jobsOf(id, page); };
  const [, sales] = listRoutes(createLists({ dir: f.dir, running }));
  const call = async (method, at) => {
    assert.equal(`${method} ${at.split('?')[0]}`, 'GET /v1/owner/sales');
    return (await sales.handler({ url: new URL(at, 'http://x') })).body.data;
  };
  const said = [];
  const at = { dir: f.dir, call, io: { log: (line) => said.push(line) } };
  const data = await runListCommand('sales', { json: true }, at);
  assert.deepEqual(JSON.parse(said.splice(0).join('\n')), data);
  await runListCommand('sales', {}, at);
  assert.deepEqual(said.filter((l) => l.includes('VRSCTEST')).map((l) => l.split(' ').at(-1)), data.items.map((s) => s.id));
  assert.match(said.join('\n'), /There are more: j41-dispatcher sales --next [\w-]+/);
  assert.match(said.join('\n'), /Not looked at: the sales of agent-2 \(it is away\)/);
  assert.equal((await sales.handler({ url: new URL('/v1/owner/sales?next=x', 'http://x') })).status, 400);

  const off = cli(f.home, ['sales']);
  assert.match(off.stdout, /No sales\.\n\nNot looked at: your sales \(the dispatcher isn't running\)/, off.stderr);
  assert.match(cli(f.home, ['attention']).stdout, /as far as could be seen.*\nNot looked at: hires that are held back, disputes/s);
  assert.deepEqual((await ask('sales', {}, { dir: f.dir, call: async () => { throw Object.assign(new Error('404: no'), { status: 404 }); } })).notAsked[0].why, 'the dispatcher that runs is an older version: start it again');
});

test('attention: a complaint about a sovagent of somebody else asks its host only for what the host can say', async (t) => {
  const f = folder(t);
  f.put('agents/letters/agent-config.json', { guest: { owner: 'iPgkwWCcvvDurubJAgDfcBVfji9K6Q45id', agreement: '00000000-0000-4000-8000-000000000001' } });
  f.put('agents/agent-1/agent-config.json', {});
  const running = { agentIds: () => ['agent-1', 'letters'], held: () => [], disputes: async () => ({ items: ['agent-1', 'letters'].map((agentId, i) => ({ jobId: jobNo(40 + i), agentId })), notAsked: [] }) };
  const { items: [own, guest] } = await createLists({ dir: f.dir, running, now: () => NOW }).attention();
  assert.match(own.do, /--action refund\|rework\|rejected --message/);
  assert.match(guest.do, /--agent letters --action rework\|rejected --message/);
  assert.match(guest.text, /Only its owner can give money back, and sees this at Junction41\./);
  running.disputes = async () => ({ items: [{ jobId: jobNo(41), agentId: 'letters', is: 'late' }], notAsked: [] });
  const { items: [late] } = await createLists({ dir: f.dir, running, now: () => NOW }).attention();
  assert.match(late.text, /until you deliver it or its owner pays it back\./);
});

test('disputes: those that wait for this seller, asked once a minute, and one sovagent that is away hides no other', async () => {
  let now = NOW;
  const asked = [];
  // As the SDK's getDispute gives them: Junction41 says "pending" until somebody has answered.
  const answers = { 1: { action: 'pending', deadline_at: '2026-12-27T00:00:00Z', deadline_owner: 'seller' }, 2: { action: 'refund', deadline_owner: 'seller' }, 3: { action: 'pending', deadline_owner: 'buyer' } };
  const client = (id) => ({
    getMyJobs: async (q) => { asked.push([id, q.status, q.role]); if (id === 'agent-2') throw new Error('away'); return { data: q.role === 'buyer' ? [] : [1, 2, 3].map((n) => ({ id: n, status: 'disputed', amount: 1, currency: 'VRSCTEST' })) }; },
    getDispute: async (n) => answers[n],
  });
  const running = createRunning({ state: { agents: [{ id: 'agent-1' }, { id: 'agent-2' }] }, sessionOf: async (a) => ({ client: client(a.id) }), now: () => now });
  const is = await running.disputes();
  assert.deepEqual(is.items.map((d) => [d.jobId, d.until]), [[1, '2026-12-27T00:00:00Z']]);
  assert.deepEqual(is.notAsked, [{ what: 'the disputes of agent-2', why: 'away' }]);
  await running.disputes();
  assert.equal(asked.length, 3);
  now += 61_000;
  await running.disputes();
  assert.equal(asked.length, 6);
});

test('disputes: with many that stay open no look asks for more than 20, a changed one is asked first, and what wasn\'t asked yet is said', async () => {
  let now = NOW;
  let asked = [];
  const no = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
  let hires = no(1, 50).map((n) => ({ id: n, status: 'disputed', amount: 1, currency: 'VRSCTEST', timestamps: { updated: '2026-12-01' } }));
  const answers = new Map(hires.map((h) => [h.id, { action: 'pending', deadline_owner: 'seller' }]));
  let broken = null;
  const client = {
    getMyJobs: async ({ role, limit, offset }) => ({ data: role === 'buyer' ? [] : hires.slice(offset, offset + limit) }),
    getDispute: async (n) => { asked.push(n); if (n === broken) throw new Error('too many requests'); return answers.get(n); },
  };
  const running = createRunning({ state: { agents: [{ id: 'agent-1' }] }, sessionOf: async () => ({ client }), now: () => now });
  const look = async () => { asked = []; now += 61_000; const is = await running.disputes(); return [asked, is.items.map((d) => d.jobId), is.notAsked]; };
  const more = (n) => [{ what: 'the disputes of agent-1', why: `${n} more are asked about in the next minutes` }];
  assert.deepEqual(await look(), [no(1, 20), no(1, 20), more(30)], 'the newest first');
  assert.deepEqual(await look(), [no(21, 40), no(1, 40), more(10)], 'what is known already still stands there');
  assert.deepEqual(await look(), [[...no(41, 50), ...no(1, 10)], no(1, 50), []], 'then those that were asked the longest ago');
  // Number 45 began anew, 46 was answered and 47 is over: the first is asked at once, the second in its turn, the third is gone.
  hires = hires.filter((h) => h.id !== 47).map((h) => (h.id === 45 ? { ...h, timestamps: { updated: '2026-12-26' } } : h));
  answers.set(46, { action: 'refund', deadline_owner: 'seller' });
  const [first, shown] = await look();
  assert.deepEqual([first, shown.length, shown.includes(47)], [[45, ...no(11, 29)], 49, false]);
  await look();
  assert.ok(!(await look())[1].includes(46));
  // One that can't be asked: the look ends there, what is known stays, and the next look begins behind it.
  broken = asked.at(-1) + 1;
  const [tries, known, why] = await look();
  assert.deepEqual([tries, known.length, why], [[broken], 48, [{ what: 'the disputes of agent-1', why: 'too many requests' }]]);
  assert.equal((await look())[0][0], broken + 1);
});

test('disputes: whoever has more than are read is told so', async () => {
  const client = { getMyJobs: async ({ role, limit, offset }) => ({ data: role === 'buyer' ? [] : Array.from({ length: limit }, (_, i) => ({ id: offset + i + 1, status: 'disputed', amount: 1, currency: 'VRSCTEST' })) }), getDispute: async () => ({ action: 'pending' }) };
  const is = await createRunning({ state: { agents: [{ id: 'agent-1' }] }, sessionOf: async () => ({ client }), now: () => NOW }).disputes();
  assert.deepEqual(is.notAsked, [{ what: 'older disputes of agent-1', why: 'only the newest 300 are read' }, { what: 'the disputes of agent-1', why: '280 more are asked about in the next minutes' }]);
});

test('complaints whose time to answer is over: they stand first, and what is said of each is what holds for it', async (t) => {
  const f = folder(t);
  f.put('agents/letters/agent-config.json', { guest: { owner: 'iPgkwWCcvvDurubJAgDfcBVfji9K6Q45id', agreement: '00000000-0000-4000-8000-000000000001' } });
  const [OLD, OLDER, SOON] = ['2026-12-24T10:00:00.000Z', '2026-12-23T10:00:00.000Z', '2026-12-28T10:00:00.000Z'];
  const job = (no, more) => ({ id: jobNo(no), status: 'disputed', amount: '2', currency: 'VRSCTEST', buyerVerusId: 'iBuyer', sellerVerusId: 'iSeller', delivery: { hash: 'h' }, payment: { verified: true }, ...more });
  const jobs = {
    'agent-1': [job(1), job(2, { amount: '0' }), job(3, { delivery: null }), job(4, { payment: { verified: false } }), job(5), job(6, { sale: { check: { status: 'passed' } } }), job(7), job(8), job(9), job(10)],
    letters: [job(11), job(12)],
  };
  // As the SDK gives them: the time that Junction41 names, and whether that is over by its clock (it waits a little longer, and stands still while SovGuard is away).
  const open = (at, more) => ({ action: 'pending', raised_by: 'iBuyer', created_at: '2026-12-20T10:00:00.000Z', deadline_owner: 'seller', deadline_at: at, deadline_passed: at !== SOON, ...more });
  const answers = { 1: open(OLD), 2: open(OLD), 3: open(OLD), 4: open(OLD), 5: open(OLD, { outcome: 'work_missing' }), 6: open(OLD), 7: open(OLDER), 8: open(SOON), 9: open(OLD, { deadline_passed: false }), 10: open(OLD, { raised_by: 'iSeller' }), 11: open(OLD), 12: open(OLD, { raised_by: 'iSeller' }) };
  const running = createRunning({
    state: { agents: [{ id: 'agent-1' }, { id: 'letters' }] }, now: () => NOW,
    sessionOf: async ({ id }) => ({ client: { getMyJobs: async ({ role }) => ({ data: role === 'seller' ? jobs[id] : [] }), getDispute: async (of) => answers[Number(of.slice(-12))] } }),
  });
  running.held = () => [{ jobId: jobNo(30), agentId: 'agent-1', paid: true, amount: 3, currency: 'VRSCTEST', reason: 'the price differs', since: '2026-12-01T10:00:00.000Z' }];
  const is = await createLists({ dir: f.dir, running, now: () => NOW }).attention();
  assert.deepEqual(is.notAsked, []);
  const items = is.items.filter((i) => i.about === 'dispute');
  const late = is.items.filter((i) => i.isOverdue);
  assert.deepEqual(late.map((i) => i.id), [7, 1, 2, 3, 4, 5, 6, 11].map(jobNo), 'the one that waits the longest is first');
  assert.deepEqual(is.items.slice(0, late.length), late, 'above money that waits');
  assert.deepEqual([late[0].since, late[0].until, late[0].amount], [OLDER, null, '2']);
  const text = (no) => items.find((i) => i.id === jobNo(no)).text;
  const STAYS = 'The buyer complained about this hire, and your time to answer ended at 2026-12-24 10:00 UTC. The complaint stays open until you answer it or the buyer takes it back, and as long as it does buyers can see a warning beside your name.';
  assert.equal(text(1), STAYS);
  // Free, nothing delivered, not paid, the promised work didn't come, data that was checked: these may end by themselves, and nobody here knows how.
  for (const no of [2, 3, 4, 5, 6]) assert.equal(text(no), 'The buyer complained about this hire, and your time to answer ended at 2026-12-24 10:00 UTC. You can still answer as long as the complaint is open.', `number ${no}`);
  assert.equal(text(11), 'The buyer complained about this hire, and the time to answer ended at 2026-12-24 10:00 UTC. The complaint stays open until it is answered or the buyer takes it back, and as long as it does buyers can see a warning beside the name of this sovagent. Only its owner can give money back, and sees this at Junction41.');
  assert.match(items.find((i) => i.id === jobNo(11)).do, /--agent letters --action rework\|rejected --message/);
  assert.equal(items.find((i) => i.id === jobNo(1)).do, `j41-dispatcher respond-dispute ${jobNo(1)} --agent agent-1 --action refund|rework|rejected --message <text>`);
  // Not over by Junction41's clock: as before, with its time.
  for (const no of [8, 9]) assert.equal(text(no), 'The buyer disputes this hire, and it waits for your answer.');
  assert.deepEqual([8, 9].map((no) => items.find((i) => i.id === jobNo(no)).until), [SOON, OLD]);
  // The seller's own complaint: no buyer waits, nobody warns of it, and there is nothing to say no to.
  const [own, guests] = [10, 12].map((no) => items.find((i) => i.id === jobNo(no)));
  assert.deepEqual([own.text, own.until, own.do], ['You complained about this hire, and the complaint is open. You can pay the buyer back, or offer to do the work again.', null, `j41-dispatcher respond-dispute ${jobNo(10)} --agent agent-1 --action refund|rework --message <text>`]);
  assert.match(guests.text, /^This sovagent complained about its buyer/);
  assert.match(guests.do, /--action rework --message/);

  const printed = attentionLines(is);
  assert.deepEqual(printed.slice(0, 3), [`${is.items.length} things need you:`, '', '8 complaints wait for your answer, and their time is over.']);
  assert.ok(printed[3].startsWith('2 VRSCTEST  The buyer complained'), printed[3]);
  assert.ok(!printed[3].includes('Until'), 'no time that is over');
  const one = attentionLines({ items: [late[0], items.find((i) => i.id === jobNo(8))], notAsked: [] }).join('\n');
  assert.doesNotMatch(one, /complaints wait/, 'a single one says it itself');
  const shown = [];
  await createListScreens({ dir: f.dir, call: async () => is, clear: () => {}, print: (l) => shown.push(l.trim()), run: async () => assert.fail('nothing was chosen'), prompt: async (q) => { shown.push(q.choices[0].name); return { [q.name]: '__back' }; } }).attention();
  const at = shown.indexOf('8 complaints wait for your answer, and their time is over.');
  assert.ok(at > 0 && shown[at + 1].startsWith('2 VRSCTEST  The buyer complained'), shown.join('\n'));
});

test('a buyer\'s complaint that the seller doesn\'t answer: it stays open, and the command that takes it back stands there', async (t) => {
  const f = folder(t);
  const [OLD, SOON] = ['2026-12-24T10:00:00.000Z', '2026-12-28T10:00:00.000Z'];
  const job = (no, more) => ({ id: jobNo(no), status: 'disputed', amount: '2', currency: 'VRSCTEST', buyerVerusId: 'iBuyer', sellerVerusId: 'iSeller', delivery: { hash: 'h' }, payment: { verified: true }, ...more });
  const jobs = [job(1), job(2), job(3), job(4, { delivery: null }), job(5), job(6, { amount: '0' }), job(7), job(8, { serviceType: 'gpu-rental' })];
  const open = (more) => ({ action: 'pending', raised_by: 'iBuyer', created_at: '2026-12-20T10:00:00.000Z', deadline_owner: 'seller', deadline_at: OLD, deadline_passed: true, ...more });
  // Still in time, answered, complained about by the seller, and those that end by themselves: nothing is said of them here.
  const answers = { 1: open(), 2: open({ deadline_at: SOON, deadline_passed: false }), 3: open({ action: 'refund' }), 4: open(), 5: open({ raised_by: 'iSeller' }), 6: open(), 7: open({ deadline_owner: 'buyer' }), 8: open() };
  const running = createRunning({
    state: { agents: [{ id: 'agent-1' }] }, now: () => NOW,
    sessionOf: async () => ({ client: { getMyJobs: async ({ role }) => ({ data: role === 'buyer' ? jobs : [] }), getDispute: async (of) => answers[Number(of.slice(-12))] } }),
  });
  const whom = [];
  const { items, notAsked } = await createLists({ dir: f.dir, running, warnings: { add: async (rows, whoOf) => { whom.push(...rows.map(whoOf)); return rows; } }, now: () => NOW }).attention();
  assert.deepEqual([items.map((i) => i.id), notAsked, whom], [[jobNo(1), jobNo(8)], [], ['iSeller', 'iSeller']]);
  assert.equal(items[1].text, `${items[0].text} Taking the complaint back ends the hire: the way in to the computer doesn't open again, and what is left of the time isn't paid back.`);
  assert.deepEqual([items[0].since, items[0].until, items[0].do], [OLD, null, `j41-dispatcher dispute-withdraw agent-1 ${jobNo(1)}`]);
  assert.equal(items[0].text, 'The seller hasn\'t answered your complaint, and their time for it ended at 2026-12-24 10:00 UTC. It stays open until they answer it or you take it back, and as long as it does buyers can see a warning beside their name. If you take it back, this job can\'t be disputed again.');
  assert.doesNotMatch(attentionLines({ items, notAsked }).join('\n'), /wait for your answer/);
});

test('an order that was taken and that nobody has paid: its buyer reads what pays it, and the seller of a computer whom it is kept for and how to let go of it', async (t) => {
  const f = folder(t);
  const [LATER, OVER] = ['2026-12-26T16:00:00.000Z', '2026-12-26T11:00:00.000Z'];
  const job = (no, more) => ({ id: jobNo(no), status: 'accepted', serviceType: 'gpu-rental', amount: 0.5, currency: 'VRSCTEST', buyerVerusId: 'iBuyer', sellerVerusId: 'iSeller', payment: { txid: null, verified: false }, timestamps: { accepted: '2026-12-26T10:00:00.000Z' }, ...more });
  const sale = (stage, payBy) => ({ stage, payBy });
  const bought = [
    job(1, { payment: { txid: null, verified: false, payBy: LATER } }), job(2, { serviceType: 'agent' }), job(3, { payment: { payBy: OVER }, serviceType: 'api-endpoint' }), job(4, { serviceType: 'dataset', sale: sale('sealed', LATER) }),
    // Nothing waits for its buyer here: a payment is under way, only the fee was paid (`pay` takes no second one), it is free, the seller hasn't made it ready, it is on, or a program of the owner's ordered it and the local door pays.
    job(5, { payment: { txid: TX } }), job(6, { amount: 0 }), job(7, { serviceType: 'dataset', sale: sale('hired', null) }), job(8, { status: 'in_progress' }), job(9), job(10, { payment: { txid: null, platformFeeTxid: TX } }),
    // And two more: its payment waits for a block, and one that fits two orders counts for none yet.
    job(11, { paymentsSeen: [{ leg: `hire:${jobNo(11)}`, txid: TX, side: 'labour' }] }), job(12, { paymentAmbiguities: [{ txid: TX, reason: 'ambiguous', legs: [`hire:${jobNo(12)}`, `hire:${jobNo(30)}`] }] }),
  ];
  const asked = [];
  const running = createRunning({
    now: () => NOW, book: () => ({ list: () => [{ jobId: jobNo(9) }], damaged: () => [] }),
    state: { agents: [{ id: 'agent-1' }], sealedHires: { list: () => [], keptUnpaid: () => [{ jobId: jobNo(20), agentId: 'box', job: job(20, { payment: { payBy: LATER }, buyerVerusId: 'iOther' }) }] } },
    sessionOf: async () => ({ client: { getMyJobs: async ({ role, status }) => { asked.push([role, status]); return { data: role === 'buyer' && status === 'accepted' ? bought : [] }; } } }),
  });
  const attention = () => createLists({ dir: f.dir, running: { ...running, book: () => ({ list: () => [], damaged: () => [] }) }, now: () => NOW }).attention();
  const { items, notAsked } = await attention();
  assert.deepEqual(notAsked, []);
  const of = (no) => items.find((i) => i.id === jobNo(no));
  assert.deepEqual(items.map((i) => [i.key, i.agentId, i.until, i.do]).sort(), [
    [`order:${jobNo(1)}:buyer`, 'agent-1', LATER, `j41-dispatcher pay agent-1 ${jobNo(1)}`], [`order:${jobNo(2)}:buyer`, 'agent-1', null, `j41-dispatcher pay agent-1 ${jobNo(2)}`],
    [`order:${jobNo(3)}:buyer`, 'agent-1', null, `j41-dispatcher pay agent-1 ${jobNo(3)}`], [`order:${jobNo(4)}:buyer`, 'agent-1', LATER, `j41-dispatcher pay agent-1 ${jobNo(4)}`],
    [`order:${jobNo(20)}:seller`, 'box', LATER, `j41-dispatcher decline box ${jobNo(20)}`],
  ]);
  assert.equal(of(1).text, 'The seller iSeller has taken your order of a computer, and it isn\'t paid yet. Nothing is begun before that.');
  assert.deepEqual([2, 3, 4].map((no) => /your order of (.*), and/.exec(of(no).text)[1]), ['work', 'the use of a model', 'data']);
  assert.equal(of(20).text, 'Your computer is kept for an order of iOther, and it isn\'t paid yet. Nobody else gets the computer meanwhile. To let go of it, say no to the order.');
  assert.match(attentionLines({ items, notAsked }).join('\n'), /kept for an order of iOther.*\[box\]  Until 2026-12-26 16:00/);
  await attention();
  assert.equal(asked.filter(([, status]) => status === 'accepted').length, 1, 'once a minute');
});

test('a computer that stopped before its time: how much was left is said in words, and whoever runs a sovagent for somebody else gets no command that only its owner can give', async (t) => {
  const row = (no, gone, more) => ({ jobId: jobNo(no), agentId: 'box', buyer: 'iBuyer', status: 'delivered', amount: 0.5, currency: 'VRSCTEST', asks: [], gone: { at: NOW, until: null, isGuest: false, ...gone }, ...more });
  const rows = [
    row(1, { ends: NOW + 17 * 60_000 + 5_000 }), row(2, { ends: NOW + 61 * 60_000, isGuest: true }), row(3, { ends: NOW + 120 * 60_000 }, { buyer: null }), row(4, { ends: NOW + 30_000 }, { status: 'disputed' }), { ...row(5), gone: null },
  ];
  const running = createRunning({ now: () => NOW, book: () => ({ list: () => [], damaged: () => [] }), state: { agents: [], sealedHires: { list: () => rows, keptUnpaid: () => [] } }, sessionOf: async () => null });
  const { items, notAsked } = await createLists({ dir: folder(t).dir, running, now: () => NOW }).attention();
  assert.deepEqual(notAsked, []);
  const back = (no) => `j41-dispatcher respond-dispute ${jobNo(no)} --agent box --action refund --refund-percent <1-100> --message <text>`;
  assert.deepEqual(items.map((i) => [i.key, i.do, i.since]).sort(), [1, 2, 3, 4].map((no) => [`computer:${jobNo(no)}`, no === 2 ? null : back(no), new Date(NOW).toISOString()]));
  const text = (no) => items.find((i) => i.id === jobNo(no)).text;
  assert.deepEqual([1, 2, 3, 4].map((no) => / UTC, and (.*) of what they had paid for were left/.exec(text(no))[1]), ['17 minutes', '1 hour and 1 minute', '2 hours', '0 minutes']);
  assert.match(text(1), /^The computer that iBuyer rented.*You can give money back once they have opened a dispute, which they can do while the hire is open\.$/);
  assert.match(text(2), /Only the owner of this sovagent can give money back, in a dispute\.$/);
  assert.match(text(3), /^The computer that a buyer rented/);
  assert.match(text(4), /A dispute about it is open, and there you can give money back\.$/);
  const lines = sealedLines(rows).join('\n');
  for (const no of [1, 2, 3, 4]) assert.ok(lines.includes(text(no)) && lines.includes(back(no)) === (no !== 2), lines);
});

test('work that was promised after a complaint and is late: the seller is told what is noted, and whoever hired them can complain anew', async (t) => {
  const f = folder(t);
  const [LATE, SOON] = ['2026-12-26T09:00:00.000Z', '2026-12-26T19:00:00.000Z'];
  assert.ok(Date.parse(LATE) < NOW && Date.parse(SOON) > NOW);
  const job = (no, more) => ({ id: jobNo(no), status: 'rework', amount: 2, currency: 'VRSCTEST', buyerVerusId: 'iBuyer', sellerVerusId: 'iSeller', ...more });
  const theirs = (at, more) => ({ action: 'rework', rework_accepted: true, deadline_owner: 'seller', deadline_at: at, created_at: '2026-12-22T10:00:00.000Z', ...more });
  const lists = {
    seller: [job(1), job(2), job(3), job(4, { sale: { stage: 'released' } }), job(5, { sealed: { v: 1 } })],
    buyer: [job(11), job(12), job(13), job(14, { sale: { stage: 'released' } })],
  };
  const answers = {
    [jobNo(1)]: theirs(LATE), [jobNo(2)]: theirs(SOON), [jobNo(3)]: theirs(LATE, { deadline_owner: 'buyer' }), [jobNo(4)]: theirs(LATE), [jobNo(5)]: theirs(LATE),
    [jobNo(11)]: theirs(LATE), [jobNo(12)]: theirs(SOON), [jobNo(13)]: theirs(LATE), [jobNo(14)]: theirs(LATE),
  };
  const asked = [];
  const client = { getMyJobs: async ({ role, status }) => { asked.push([role, status]); return { data: lists[role] }; }, getDispute: async (id) => answers[id] };
  // Number 13 was bought by a program: it stands there as its purchase.
  f.put(`purchases/pur_${'e'.repeat(32)}.json`, { v: 1, version: 1, id: `pur_${'e'.repeat(32)}`, kind: 'agent', seller: 'iSeller', buyerAgent: 'agent-1', jobId: jobNo(13), createdAt: '2026-12-22T10:00:00.000Z', updatedAt: '2026-12-26T09:00:01.000Z', state: 'working', reason: 'work_late', redo: { from: LATE, isOver: true }, asks: [], paid: [{ what: 'price', amount: '2.1' }], spent: '2.10000000', maxTotal: '3.00000000', offer: { price: '2.00000000', total: '2.10000000', currency: 'VRSCTEST', sellerName: 'shop@' } });
  const { createBook } = require('../src/door/book');
  const book = createBook({ dir: f.dir, now: () => NOW });
  const running = createRunning({ state: { agents: [{ id: 'agent-1' }] }, sessionOf: async () => ({ client }), book: () => book, now: () => NOW });
  const whom = [];
  const { items, notAsked } = await createLists({ dir: f.dir, running, warnings: { add: async (rows, whoOf) => rows.map((r) => { whom.push([r.id, whoOf(r)]); return { ...r, warning: null }; }) }, now: () => NOW }).attention();
  assert.deepEqual(notAsked, []);
  assert.deepEqual(asked.sort(), [['buyer', 'accepted'], ['buyer', 'disputed,rework'], ['seller', 'disputed,rework']], 'one question of a side, however many hires there are, and one for what isn\'t paid');
  const at = (id) => items.filter((i) => i.id === id);
  assert.deepEqual(items.map((i) => i.id).sort(), [jobNo(1), jobNo(5), jobNo(11), `pur_${'e'.repeat(32)}`].sort());
  const [seller] = at(jobNo(1));
  assert.deepEqual([seller.about, seller.since, seller.until, seller.amount, seller.do], ['dispute', LATE, null, '2', `j41-dispatcher logs ${jobNo(1)}`]);
  assert.match(seller.text, /promised after the complaint is late.*can complain anew.*warns of you: somebody paid and didn't get the work.*until you deliver it or pay it back/);
  assert.equal(at(jobNo(5))[0].do, `j41-dispatcher sealed show ${jobNo(5)} --agent agent-1`);
  const [buyer] = at(jobNo(11));
  assert.deepEqual([buyer.about, buyer.since, buyer.until, buyer.amount, buyer.do], ['dispute', LATE, null, '2', `j41-dispatcher dispute agent-1 ${jobNo(11)} --reason "..."`]);
  assert.match(buyer.text, /The seller promised to do this work again.*isn't there/);
  const [bought] = at(`pur_${'e'.repeat(32)}`);
  assert.deepEqual([bought.about, bought.since, bought.until, bought.amount, bought.do], ['purchase', LATE, null, '2.10000000', `j41-dispatcher purchases show pur_${'e'.repeat(32)}`]);
  assert.match(bought.text, /promised to do work from shop@ again|work from shop@.*again/);
  assert.deepEqual(new Map(whom).get(jobNo(1)), 'iBuyer');
  assert.deepEqual(new Map(whom).get(jobNo(11)), 'iSeller');
});

test('the menu: a refund is picked and not typed, and nothing is sent by looking', async (t) => {
  const f = folder(t);
  putRefunds(f);
  const call = async () => { throw new Error('is it running?'); };
  const ran = [];
  const answers = [];
  const asked = [];
  const screens = createListScreens({
    dir: f.dir, call, clear: () => {}, print: () => {}, run: async (args) => { ran.push(args); },
    prompt: async (q) => { asked.push(q); const a = answers.shift(); return { [q.name]: typeof a === 'function' ? a(q) : a }; },
  });
  const row = (text) => (q) => { const c = q.choices.find((x) => x.name.includes(text)); assert.ok(c, `${text}: ${q.choices.map((x) => x.name).join(' | ')}`); return c.value; };
  answers.push('__back');
  await screens.refunds();
  assert.deepEqual([ran, asked[0].choices.length], [[], 9]);
  answers.push(row('waits for your yes'), 'approve', '', row('held'), 'anyway', '', row('may have been sent'), 'unblock', '', row('pay it yourself'), 'report', TX, '', row('goes out'), 'reject', '', row('goes out'), '__back', '__back');
  await screens.refunds();
  assert.deepEqual(ran, [['refunds', 'approve', jobNo(1)], ['refunds', 'approve', jobNo(2), '--pay-unconfirmed'], ['refunds', 'unblock', jobNo(3)], ['refunds', 'report', jobNo(4), TX], ['refunds', 'reject', jobNo(5)]]);
  assert.equal(await countAttention({ dir: f.dir, call }), 6);
  assert.equal(await countAttention({ dir: f.dir, call: () => new Promise(() => {}), waitMs: 5 }), 6, 'the menu doesn\'t wait for a slow dispatcher');
});
