'use strict';
// Stage 1D Task 3: buy lists (spec §5.3, map §3.5 autoTopUp, R11, I7).
// A zone far from UTC, so local midnight and UTC midnight fall on different instants.
process.env.TZ = 'Pacific/Auckland';
const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/all-contract-modes'); // these contracts are metered
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-buylist-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher'), { recursive: true });

const { scene, SELLER: PAID } = require('./helpers/pay-scene');
const { matchRule, validateRules, bindingFor, createBuyLists, createRuleSpend, runBuylistCommand } = require('../src/harness-buylist');

const SELLER = 'iSeLLeRxxxxxxxxxxxxxxxxxxxxxxxxxxx';
const OTHER = 'iOtHeRxxxxxxxxxxxxxxxxxxxxxxxxxxxx';
const allow = (over = {}) => ({
  effect: 'allow', kind: 'model', seller: 'any', listing: 'any', modes: ['metered_term', 'pass'], maxUnitPrice: '0.0001',
  maxTotal: '10', maxTermDays: 30, autoRenew: true, dailyCap: '20', autoTopUp: null, ...over,
});
const deny = (over = {}) => ({ effect: 'deny', kind: 'model', seller: 'any', listing: 'any', ...over });
const req = (over = {}) => ({
  kind: 'model', seller: SELLER, listingId: 'svc-1', mode: 'metered_term', term: 30, budget: '5', unitPrice: '0.0001', firstPayment: '1.05', ...over,
});
const fresh = () => fs.mkdtempSync(path.join(TEST_HOME, 'bl-'));

test('the first matching rule wins', () => {
  const rules = validateRules([allow({ id: 'a', seller: SELLER, maxTotal: '3' }), allow({ id: 'b' })]);
  const r = matchRule(rules, req({ budget: '5' }), {});
  assert.equal(r.decision, 'queue', 'rule a matched first and its total is 3');
  assert.equal(r.rule.id, 'a');
  assert.equal(matchRule(rules, req({ seller: OTHER }), {}).rule.id, 'b');
});

test('a deny rule above an allow rule denies; one below it does not', () => {
  assert.equal(matchRule(validateRules([deny({ seller: SELLER }), allow()]), req(), {}).decision, 'deny');
  assert.equal(matchRule(validateRules([allow(), deny({ seller: SELLER })]), req(), {}).decision, 'allow');
});

test('no matching rule queues', () => {
  const r = matchRule(validateRules([allow({ listing: 'svc-other' }), allow({ kind: 'data' })]), req(), {});
  assert.deepEqual({ d: r.decision, reason: r.reason }, { d: 'queue', reason: 'no_rule' });
  assert.equal(matchRule([], req(), {}).decision, 'queue');
});

test('each field outside its rule\'s limit queues', () => {
  const rules = validateRules([allow({ id: 'r' })]);
  const cases = [
    ['mode', req({ mode: 'per_request', term: null })],
    ['unit_price', req({ unitPrice: '0.00010001' })],
    ['unit_price', req({ unitPrice: undefined })],
    ['total', req({ budget: '10.00000001' })],
    ['term', req({ term: 31 })],
    ['daily_cap', req({ firstPayment: '20.00000001' })],
    ['auto_renew_off', null],
  ];
  for (const [why, r] of cases) {
    if (!r) continue;
    const m = matchRule(rules, r, {});
    assert.deepEqual({ d: m.decision, why: m.reason }, { d: 'queue', why }, why);
  }
  assert.equal(matchRule(rules, req(), {}).decision, 'allow');
  assert.equal(matchRule(rules, req({ budget: '10', term: 30, unitPrice: '0.0001' }), {}).decision, 'allow', 'exactly at each limit');
  assert.equal(matchRule(rules, req({ mode: 'pass', unitPrice: undefined }), {}).decision, 'allow', 'a pass has no unit price');
});

test('an auto-renew-off rule never renews', () => {
  const rules = validateRules([allow({ autoRenew: false })]);
  assert.equal(matchRule(rules, req(), {}).decision, 'allow', 'a first purchase is fine');
  const m = matchRule(rules, req({ renewal: true }), {});
  assert.deepEqual({ d: m.decision, why: m.reason }, { d: 'queue', why: 'auto_renew_off' });
  assert.equal(matchRule(validateRules([allow({ autoRenew: true })]), req({ renewal: true }), {}).decision, 'allow');
});

test('the daily cap is counted per rule and resets at local midnight', () => {
  const dir = fresh();
  const late = new Date(2026, 11, 14, 23, 59, 0).getTime();
  const early = new Date(2026, 11, 15, 0, 1, 0).getTime();
  const spend = createRuleSpend({ dir });
  spend.add('h1', 'r', '19', late);
  spend.add('h1', 'other', '15', late);
  spend.add('h2', 'r', '15', late);
  const rules = validateRules([allow({ id: 'r' })]);
  assert.equal(matchRule(rules, req({ firstPayment: '1.05' }), spend.today('h1', late)).reason, 'daily_cap', '19 + 1.05 > 20');
  assert.equal(matchRule(rules, req({ firstPayment: '1' }), spend.today('h1', late)).decision, 'allow', 'exactly the cap');
  assert.equal(matchRule(rules, req({ firstPayment: '1.05' }), spend.today('h1', early)).decision, 'allow', 'a new day');
  assert.equal(matchRule(rules, req({ firstPayment: '5' }), spend.today('h2', late)).decision, 'allow', 'per harness');
  assert.equal(createRuleSpend({ dir }).today('h1', late).r, String(19n * 100000000n), 'kept on disk');
});

test('bindingFor takes the catalog\'s termsHash as it is, and never recomputes it', () => {
  const listing = { id: 'svc-1', termsHash: 'ab'.repeat(32), contractTerms: { modes: ['pass'], unitPrice: '9' }, payAddress: 'RPay' };
  assert.deepEqual(bindingFor(listing), { termsHash: 'ab'.repeat(32), payAddress: 'RPay' });
  assert.deepEqual(bindingFor({ ...listing, payAddress: undefined }), { termsHash: 'ab'.repeat(32), payAddress: null });
  assert.throws(() => bindingFor({ ...listing, termsHash: null }), /terms hash/);
});

test('autoTopUp is checked: belowPct 1–50, amount no more than the rule\'s total; a bad rule names its place', () => {
  assert.doesNotThrow(() => validateRules([allow({ autoTopUp: { belowPct: 50, amount: '10' } })]));
  for (const bad of [{ belowPct: 0, amount: '1' }, { belowPct: 51, amount: '1' }, { belowPct: 10, amount: '10.1' }, { belowPct: 10, amount: '0' }, { belowPct: 1.5, amount: '1' }]) {
    assert.throws(() => validateRules([allow(), allow({ autoTopUp: bad })]), /rule 2/);
  }
  assert.throws(() => validateRules([allow({ modes: [] })]), /modes/);
  assert.throws(() => validateRules([allow({ kind: 'cheese' })]), /kind/);
  assert.throws(() => validateRules([allow({ seller: 'bob' })]), /seller/);
  assert.throws(() => validateRules([allow({ dailyCap: undefined })]), /dailyCap/);
  assert.throws(() => validateRules([allow({ id: 'x' }), allow({ id: 'x' })]), /id/);
  const ids = validateRules([allow(), deny()]).map((r) => r.id);
  assert.equal(new Set(ids).size, 2);
});

test('buy lists are stored per harness, replaced whole, and a bad list leaves the old one', () => {
  const dir = fresh();
  const bl = createBuyLists({ dir });
  bl.put('h1', [allow({ id: 'a' })]);
  assert.equal(bl.get('h1')[0].id, 'a');
  assert.deepEqual(bl.get('h2'), []);
  assert.throws(() => bl.put('h1', [allow({ id: 'b' }), allow({ id: 'c', autoTopUp: { belowPct: 99, amount: '1' } })]));
  assert.equal(bl.get('h1')[0].id, 'a', 'unchanged');
  assert.equal(fs.statSync(path.join(dir, 'buylists.json')).mode & 0o777, 0o600);
});

test('the CLI: show, add (with --deny and --position) and remove', async () => {
  const dir = fresh();
  const out = [];
  const io = { log: (l) => out.push(String(l)) };
  const o = { dir };
  await runBuylistCommand('add', ['h1'], { kind: 'model', modes: 'metered_term', maxUnitPrice: '0.0001', maxTotal: '10', maxTerm: '30', dailyCap: '5', autoRenew: true }, io, o);
  await runBuylistCommand('add', ['h1'], { kind: 'model', seller: SELLER, deny: true, position: '1' }, io, o);
  const rules = createBuyLists(o).get('h1');
  assert.deepEqual(rules.map((r) => r.effect), ['deny', 'allow']);
  out.length = 0;
  await runBuylistCommand('show', ['h1'], {}, io, o);
  assert.match(out.join('\n'), /deny .*model/);
  await runBuylistCommand('remove', ['h1', rules[0].id], {}, io, o);
  assert.deepEqual(createBuyLists(o).get('h1').map((r) => r.effect), ['allow']);
});

test('review I3: giving back a spend takes the day down to zero, never below', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-spend-back-'));
  const spend = createRuleSpend({ dir });
  const at = Date.UTC(2026, 11, 14, 12);
  spend.add('h1', 'r1', '1.5', at);
  spend.giveBack('h1', 'r1', '1', at);
  assert.equal(spend.today('h1', at).r1, '50000000');
  spend.giveBack('h1', 'r1', '2', at);
  assert.equal(spend.today('h1', at).r1, '0');
  spend.add('h1', 'r1', '0.25', at);
  assert.equal(spend.today('h1', at).r1, '25000000', 'a give-back never leaves room beyond what was spent');
});

// ── 2B Task 5, fix round 1: a rule may be pinned to one dataset ────────────────────────────────────────────────────
const { validateRule, ruleMatches } = require('../src/harness-buylist');

test('2B Task 5: a data rule may name one dataset (both shapes keep it); only with kind data and a named seller, and a valid id', () => {
  assert.equal(validateRule(allow({ kind: 'data', seller: SELLER, dataset: 'orchard' }), 1).dataset, 'orchard');
  assert.equal(validateRule(deny({ kind: 'data', seller: SELLER, dataset: 'orchard' }), 1).dataset, 'orchard');
  assert.equal(validateRule(allow({ kind: 'data', seller: SELLER }), 1).dataset, null, 'no dataset: every dataset of the listing');
  assert.equal(validateRule(deny({ kind: 'data' }), 1).dataset, null);
  assert.equal(validateRule(allow({ kind: 'data', seller: SELLER, dataset: null }), 1).dataset, null);
  for (const [why, r, re] of [
    ['a model rule', allow({ seller: SELLER, dataset: 'orchard' }), /dataset/],
    ['a model deny rule', deny({ seller: SELLER, dataset: 'orchard' }), /dataset/],
    ['not an id', allow({ kind: 'data', seller: SELLER, dataset: 'Orchard 2026' }), /dataset/],
    ['too long', allow({ kind: 'data', seller: SELLER, dataset: 'a'.repeat(49) }), /dataset/],
    ['"-"', allow({ kind: 'data', seller: SELLER, dataset: '-' }), /dataset/],
    ['not text', allow({ kind: 'data', seller: SELLER, dataset: 7 }), /dataset/],
    ['any seller', allow({ kind: 'data', seller: 'any', dataset: 'orchard' }), /seller/],
    ['seller left out (any)', allow({ kind: 'data', seller: undefined, dataset: 'orchard' }), /seller/],
    ['any seller, deny', deny({ kind: 'data', dataset: 'orchard' }), /seller/],
  ]) {
    assert.throws(() => validateRule(r, 3), (e) => /^rule 3: /.test(e.message) && re.test(e.message), why);
  }
});

test('2B Task 5: a pinned rule matches only its dataset; a rule without one matches every dataset', () => {
  const pinned = validateRule(allow({ kind: 'data', seller: SELLER, dataset: 'orchard' }), 1);
  const wide = validateRule(allow({ kind: 'data', seller: SELLER }), 2);
  const data = (datasetId) => req({ kind: 'data', datasetId });
  assert.equal(ruleMatches(pinned, data('orchard')), true);
  assert.equal(ruleMatches(pinned, data('pears')), false);
  assert.equal(ruleMatches(pinned, data(undefined)), false, 'a request naming no dataset is not one dataset');
  assert.equal(ruleMatches(wide, data('pears')), true);
  assert.deepEqual(matchRule([pinned], data('pears')), { decision: 'queue', reason: 'no_rule' });
  assert.equal(matchRule([pinned, wide], data('pears')).rule.id, wide.id, 'the next rule decides');
  assert.equal(matchRule([pinned], data('orchard')).decision, 'allow');
  const no = validateRule(deny({ kind: 'data', seller: SELLER, dataset: 'pears' }), 3);
  assert.equal(matchRule([no, wide], data('pears')).decision, 'deny');
  assert.equal(matchRule([no, wide], data('orchard')).decision, 'allow');
});

test('2B Task 5: buylist add takes --dataset and show prints it', async () => {
  const dir = fresh();
  const out = [];
  const io = { log: (l) => out.push(String(l)) };
  const o = { dir };
  await runBuylistCommand('add', ['h1'], { kind: 'data', seller: SELLER, listing: 'svc-data', dataset: 'orchard', modes: 'metered_term', maxTotal: '10', dailyCap: '5' }, io, o);
  await runBuylistCommand('add', ['h1'], { kind: 'data', seller: SELLER, dataset: 'pears', deny: true }, io, o);
  await runBuylistCommand('add', ['h1'], { kind: 'model', modes: 'pass', maxTotal: '10', dailyCap: '5' }, io, o);
  assert.deepEqual(createBuyLists(o).get('h1').map((r) => [r.effect, r.dataset]), [['deny', 'pears'], ['allow', 'orchard'], ['allow', null]], 'a deny rule goes on top');
  out.length = 0;
  await runBuylistCommand('show', ['h1'], {}, io, o);
  assert.match(out[1], /allow data seller:\S+ listing:svc-data dataset:orchard modes:/);
  assert.match(out[0], /deny data seller:\S+ listing:any dataset:pears$/);
  assert.doesNotMatch(out[2], /dataset/);
  await assert.rejects(runBuylistCommand('add', ['h1'], { kind: 'data', dataset: 'orchard', modes: 'pass', maxTotal: '1', dailyCap: '1' }, io, o), /seller/);
  // The command line declares the option (commander refuses an undeclared one).
  const cli = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');
  const block = cli.slice(cli.indexOf(".command('buylist [action] [args...]')"), cli.indexOf('.action(', cli.indexOf(".command('buylist [action] [args...]')")));
  assert.match(block, /\.option\('--dataset <id>'/);
});

// ── one purchase: mode `once` ──

const THIRD = 'iThirdxxxxxxxxxxxxxxxxxxxxxxxxxxxx';
const once = (over = {}) => ({ effect: 'allow', kind: 'any', modes: ['once'], maxTotal: '5', dailyCap: '20', ...over });
const purchase = (over = {}) => ({ kind: 'agent', seller: SELLER, listingId: 'svc-1', mode: 'once', budget: '5', firstPayment: '2.1', ...over });

test('a rule for single purchases: any kind, at most this for one, at most that a day', () => {
  const [rule] = validateRules([once({ id: 'r1' })]);
  assert.deepEqual(rule, { id: 'r1', effect: 'allow', kind: 'any', seller: 'any', listing: 'any', dataset: null, modes: ['once'], maxTotal: '5', dailyCap: '20' });
  const says = (req, today) => { const m = matchRule([rule], req, today); return [m.decision, m.reason]; };
  assert.deepEqual(says(purchase()), ['allow', undefined]);
  assert.deepEqual(says(purchase({ kind: 'data', datasetId: 'apples' })), ['allow', undefined]);
  assert.deepEqual(says(purchase({ budget: '5.00000001' })), ['queue', 'total']);
  assert.deepEqual(says(purchase(), { r1: '1790000000' }), ['allow', undefined]);
  assert.deepEqual(says(purchase(), { r1: '1790000001' }), ['queue', 'daily_cap']);
  assert.deepEqual(says(purchase({ budget: undefined })), ['queue', 'total']);
});

test('a rule for single purchases says nothing of terms and unit prices, and needs both its limits', () => {
  for (const [over, why] of [[{ maxTotal: undefined }, /maxTotal/], [{ dailyCap: undefined }, /dailyCap/], [{ modes: ['once', 'pass'] }, /once/], [{ maxUnitPrice: '1' }, /once.*maxUnitPrice/], [{ maxTermDays: 3 }, /once.*maxTermDays/],
    [{ autoRenew: true }, /once.*autoRenew/], [{ carryCredit: true }, /once.*carryCredit/], [{ autoTopUp: { belowPct: 10, amount: '1' } }, /once.*autoTopUp/], [{ modes: ['pass'] }, /any/]]) {
    assert.throws(() => validateRules([once(over)]), why, JSON.stringify(over));
  }
});

test('a rule for contracts decides nothing about a single purchase, and the other way round; a denied seller is denied for both', () => {
  const contracts = allow({ id: 'c', kind: 'data' });
  const single = once({ id: 'o', kind: 'data' });
  assert.equal(matchRule(validateRules([contracts, single]), purchase({ kind: 'data', datasetId: 'apples' })).rule.id, 'o');
  assert.equal(matchRule(validateRules([single, contracts]), req({ kind: 'data' })).rule.id, 'c');
  assert.equal(matchRule(validateRules([contracts]), purchase({ kind: 'data' })).reason, 'no_rule');
  for (const one of [purchase(), req()]) assert.equal(matchRule(validateRules([deny({ kind: 'any', seller: SELLER }), single, contracts]), one).decision, 'deny');
});

test('the CLI: a rule for single purchases, and a deny rule goes on top', async () => {
  const dir = fresh();
  const said = [];
  const io = { log: (l) => said.push(l) };
  await runBuylistCommand('add', ['h_1'], { kind: 'any', modes: 'once', maxTotal: '5', dailyCap: '20' }, io, { dir });
  await runBuylistCommand('add', ['h_1'], { kind: 'any', seller: SELLER, deny: true }, io, { dir });
  await runBuylistCommand('add', ['h_1'], { kind: 'agent', seller: THIRD, deny: true, position: '2' }, io, { dir });
  assert.deepEqual(createBuyLists({ dir }).get('h_1').map((r) => [r.effect, r.seller]), [['deny', SELLER], ['deny', THIRD], ['allow', 'any']]);
  said.length = 0;
  await runBuylistCommand('show', ['h_1'], {}, io, { dir });
  assert.match(said[2], /^3\. r_\w+ {2}allow any seller:any listing:any modes:once total≤5 day≤20$/);
});

test('two purchases at once for the last of the day: one of them gets it, and what wasn\'t paid is there again', () => {
  const spend = createRuleSpend({ dir: fresh() });
  const [rule] = validateRules([once({ id: 'r1', dailyCap: '3' })]);
  assert.deepEqual([spend.take('h_1', rule, '2.1'), spend.take('h_1', rule, '2.1')], [true, false]);
  assert.equal(spend.today('h_1').r1, '210000000');
  spend.giveBack('h_1', 'r1', '2.1');
  assert.equal(spend.take('h_1', rule, '3'), true);
  assert.equal(spend.take('h_1', rule, '0.00000001'), false);
});

test('readable is gone: a file of before works, its rule holds, and one sentence says that the word means nothing any more; --readable is refused with why', async () => {
  const said = [];
  const io = { log: (l) => said.push(l) };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-bl-'));
  const old = { id: 'r_old', effect: 'allow', kind: 'agent', seller: 'any', listing: 'any', dataset: null, modes: ['once'], maxTotal: '5', dailyCap: '9', readable: true };
  fs.writeFileSync(path.join(dir, 'buylists.json'), JSON.stringify({ v: 1, lists: { h1: [old] } }), { mode: 0o600 });
  const ask = { kind: 'agent', seller: 'any', listingId: 'x', mode: 'once', budget: '2', firstPayment: '1' };
  assert.equal(matchRule(createBuyLists({ dir }).get('h1'), ask).decision, 'allow');
  await runBuylistCommand('show', ['h1'], {}, io, { dir });
  assert.match(said.join('\n'), /1\. r_old {2}allow agent [^\n]* day≤9\n {3}"readable" in rule r_old does nothing any more: everything is bought sealed now, and there is no other way\. The rule holds without it\.$/);

  const o = { kind: 'agent', modes: 'once', maxTotal: '5', dailyCap: '9' };
  await assert.rejects(runBuylistCommand('add', ['h1'], { ...o, readable: true }, io, { dir }), /--readable isn't there any more: everything is bought sealed now[^\n]* No rule was added\./);
  assert.equal(createBuyLists({ dir }).get('h1').length, 1);
  await runBuylistCommand('add', ['h1'], o, io, { dir });
  assert.deepEqual([createBuyLists({ dir }).get('h1').length, matchRule(createBuyLists({ dir }).get('h1'), ask).decision], [2, 'allow']);
});

test('buylist add: a rule for something that isn\'t there isn\'t added, and one that couldn\'t be checked says so', async (t) => {
  const { s, run, home } = await scene(t);
  const other = 'iBiAPsyHJ3PMNYtTizPBEnYuHHvQuYUrBJ';
  s.answers = ({ at, send }) => { if (!at.startsWith(`GET /v1/agents/${other}`)) return false; send(s.isAway ? 500 : 404, { error: { code: s.isAway ? 'INTERNAL' : 'NOT_FOUND', message: 'no' } }); return true; };
  const type = (args) => run(args, { typed: '' });
  const [, id] = /\((h_[0-9a-f]+)\)/.exec((await type(['harness', 'add', 'mine'])).stdout);
  const add = (harness, ...more) => type(['buylist', 'add', harness, '--kind', 'agent', '--modes', 'once', '--max-total', '5', '--daily-cap', '9', ...more]);
  const rules = () => createBuyLists({ dir: path.join(home, '.j41', 'dispatcher') }).get(id);

  const nobody = await add('h_0000000000000000');
  assert.deepEqual([nobody.status, nobody.stdout], [1, '']);
  assert.match(nobody.stderr, /There is no harness h_0000000000000000 here, so no rule was added\. Yours: j41-dispatcher harness list/);
  for (const [args, named] of [[['--seller', other], other], [['--seller', PAID, '--listing', 'svc-9'], 'svc-9'], [['--seller', other, '--deny'], other]]) {
    const { status, stdout, stderr } = await add(id, ...args);
    assert.deepEqual([status, stdout], [1, ''], stderr);
    assert.ok(stderr.includes(`Nothing with the id ${named} is on Junction41`) && stderr.includes('no rule was added'), stderr);
  }
  const { answers } = s;
  s.answers = ({ at, send }) => { if (at !== `GET /v1/skills/${PAID}/no-weather`) return false; send(404, { error: { code: 'SKILL_NOT_FOUND', message: 'no' } }); return true; };
  assert.match((await add(id, '--kind', 'skill', '--seller', PAID, '--dataset', 'no-weather')).stderr, /Nothing with the id no-weather is on Junction41 \(it should be a skill of that seller\), so no rule was added/);
  s.answers = answers;
  assert.deepEqual(rules(), []);

  assert.match((await add(id, '--seller', PAID, '--listing', 'svc-1', '--kind', 'any')).stdout, /^Rule \S+ added at 1 for \S+\.\n$/);
  s.isAway = true;
  assert.match((await add(id, '--seller', other)).stdout, /^Rule \S+ added at 2 .*\nJunction41 couldn't be asked about it .*it wasn't checked whether there is a seller /);
  assert.equal(rules().length, 2);
});

test('harness add points to the page that says how a program buys', async () => {
  assert.match(require('../src/harness-registry').BOUNDARY, /https:\/\/docs\.junction41\.io\/dispatcher\/local-door$/);
  const old = fs.readFileSync(path.join(__dirname, '..', 'docs', 'harness-quickstart.md'), 'utf8');
  assert.match(old, /\[Buying through the local door\]\(local-door\.md\)/);
  assert.match(old, /runs the command itself[^\n]*always passes `--terms <sha256>`/);
  assert.doesNotMatch(old, /six gateway tools|gateway_jobs/);
});
