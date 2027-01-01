'use strict';
/** `j41-dispatcher sealed …` and the lists: what a person sees of sealed hires and decides, beside a dispatcher that runs. The text of a hire is shown by `show`, and nowhere else. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { handleCommand } = require('../src/control');
const { createSealedCommands } = require('../src/sealed-hires/commands');
const { hireLines, plain, readBy, sealedLines, sealedNote } = require('../src/sealed-hires/show');
const { renderActiveJobs } = require('../src/tui/live-screen');
const { renderJobs } = require('../src/web/app');
const { dispatcher, until, BUYER, LISTING } = require('./helpers/sealed-dispatcher');

const GUARDED = { ...LISTING, sovguard: true };
/** The commands of another program over the same folders. `isRunning`: the dispatcher answers on its control socket. */
function person(d, { isRunning = true, yes = true, warnings = null } = {}) {
  const own = d.make();
  const p = { lines: [], asked: [] };
  const run = createSealedCommands({
    warnings, sendCommand: async (cmd) => { if (!isRunning) throw new Error('Dispatcher is not running'); return handleCommand(cmd, { sealedHires: d.service, active: new Map(), queue: [] }, {}, 0); },
    agentIds: () => d.sovagents.map((a) => a.id), partsOf: (id) => own.of(d.sovagents.find((a) => a.id === id)),
    askYes: async (q) => { p.asked.push(q); return yes; }, out: (line) => p.lines.push(line),
  });
  /** What it prints. */
  p.do = async (action, o = {}) => { p.lines = []; await run(action, o); return p.lines.join('\n'); };
  return p;
}
const rowOf = (d, job) => d.service.list().find((h) => h.jobId === job.id);
const offer = (job, amount) => { const row = { id: crypto.randomUUID(), jobId: job.id, requester: BUYER, amount, status: 'pending', estimatedTokens: null, kind: 'extension' }; job.extensions.push(row); return row; };
/** An order that was taken, whose buyer has the answer; paid when `isPaid`. */
async function taken(d, text, { line = {}, isPaid = true } = {}) {
  const { mine, job } = await d.order(d.sovagents[0], text, line);
  await d.poll();
  await until(() => job.accepted);
  const { text: accept, swrap, sellerSigKey, confirm } = job.accept;
  await mine.accepted({ text: accept, swrap, sellerSigKey, confirm });
  if (!isPaid) return { mine, job };
  d.j41.pay(job.id);
  await d.service.heard(d.sovagents[0], 'job.started', job.id, {});
  await until(() => rowOf(d, job).stage === 'working');
  return { mine, job };
}

test('the mark of the buyer stands in the list and in the head of `sealed show`, also before the order is taken', async (t) => {
  const d = await dispatcher(t);
  const warning = [{ kind: 'stopped', text: 'Stopped by Junction41' }];
  const { createWarnings } = require('../src/warning-mark');
  const p = person(d, { warnings: createWarnings({ client: () => ({ getWarnings: async (all) => all.filter((a) => a === BUYER).map((account) => ({ account, warning })) }) }) });
  const { job } = await taken(d, 'A secret order.', { isPaid: false });
  assert.match(await p.do('list'), /The buyer: \[!\] Warning: Stopped by Junction41/);
  assert.deepEqual(JSON.parse(await p.do('list', { json: true })).hires[0].warning, warning);
  assert.match(await p.do('show', { id: job.id }), /^Sealed hire [^\n]*\n {2}\[!\] Warning: Stopped by Junction41\n/);
  assert.deepEqual(JSON.parse(await p.do('show', { id: job.id, json: true })).warning, warning);
});

test('where Junction41 didn\'t say whether anything is noted about the buyer: `sealed show` says that, before the order is taken too, and a program is told', async (t) => {
  const d = await dispatcher(t);
  const { createWarnings } = require('../src/warning-mark');
  const saying = (getWarnings) => createWarnings({ client: () => ({ getWarnings }) });
  const p = person(d, { warnings: saying(async () => { throw new Error('away'); }) });
  const { job } = await taken(d, 'A secret order.', { isPaid: false });
  const { job: open } = await d.order(d.sovagents[0], 'Another one.');
  const line = /^Sealed hire [^\n]*\n {2}Junction41 didn't say whether anything is noted about this buyer\.\n/;
  assert.doesNotMatch(await p.do('list'), /didn't say|Warning/);
  const [hire] = JSON.parse(await p.do('list', { json: true })).hires;
  assert.deepEqual([hire.warning, hire.warningUnknown], [null, true]);
  for (const id of [job.id, open.id]) {
    assert.match(await p.do('show', { id, agent: d.sovagents[0].id }), line);
    const is = JSON.parse(await p.do('show', { id, agent: d.sovagents[0].id, json: true }));
    assert.deepEqual([is.isTaken, is.warning, is.warningUnknown], [id === job.id, null, true]);
  }
  const none = person(d, { warnings: saying(async () => []) });
  assert.doesNotMatch(await none.do('show', { id: job.id }), /didn't say|Warning/);
  assert.equal('warningUnknown' in JSON.parse(await none.do('show', { id: job.id, json: true })), false);
});

test('the list says where each stands, and no text; without a running dispatcher it says what lies here', async (t) => {
  const d = await dispatcher(t);
  const p = person(d);
  assert.match(await p.do('list'), /one: takes sealed hires \(no server of Junction41 reads it\)[^]*No sealed hires\./);
  const { job } = await taken(d, 'A secret order.', { isPaid: false });
  const text = await p.do('list');
  assert.match(text, new RegExp(`${job.id}  agent=one  sealed  taken, not paid yet  1 VRSCTEST  ordered .* UTC  \\(no server of Junction41 reads it\\)`));
  const { isLive, hires } = JSON.parse(await p.do('list', { json: true }));
  assert.deepEqual([isLive, hires.length, hires[0].jobId], [true, 1, job.id]);
  const off = await person(d, { isRunning: false }).do('list');
  assert.match(off, new RegExp(`isn't running[^]*1 sealed hire[^]*${job.id}  agent=one`));
  for (const said of [text, off, JSON.stringify(hires), d.lines.join('\n')]) assert.doesNotMatch(said, /secret/);
});

test('an order that is over at Junction41 before it was taken: the list says so, and why, also when no message of its end came', async (t) => {
  const why = { took: [{}, 'its buyer took it back'], unpaid: [{ isTaken: true }, 'it wasn\'t paid in time'], declined: [{ declined: { reason: 'other', message: 'No.', note: null } }, 'you said no to it'] };
  for (const [name, [{ isTaken, ...end }, words]] of Object.entries(why)) {
    for (const isTold of [true, false]) {
      let held = true;
      const d = await dispatcher(t, { rules: async () => (held ? { code: 'WAITS_HERE', message: 'It waits.' } : null) });
      const p = person(d);
      const [one] = d.sovagents;
      if (isTaken) held = false;
      const { job } = isTaken ? await taken(d, 'A secret order.', { isPaid: false }) : await d.order(one, 'A secret order.');
      const { job: open } = await d.order(one, 'Another one.');
      await d.poll();
      await until(() => rowOf(d, job)?.stage === (isTaken ? 'taken' : null) && (isTaken || rowOf(d, job).code));
      Object.assign(job, { status: 'cancelled', ...end });
      if (isTold) await d.service.heard(one, 'job.cancelled', job.id, { jobId: job.id, sealed: true });
      else if (isTaken) await d.service.tick();
      else d.service.poll(one, [d.viewOf(open)], { isAll: true });
      await until(() => rowOf(d, job).stage === 'over');
      const text = await p.do('list');
      assert.match(text, new RegExp(`Over since yesterday \\(1\\):\\n  ${job.id}  agent=one  sealed  over: ${words}  1 VRSCTEST`), `${name}, ${isTold}: ${text}`);
      assert.doesNotMatch(text.split('Over since')[0], new RegExp(job.id));
      const row = JSON.parse(await p.do('list', { json: true })).hires.find((h) => h.jobId === job.id);
      assert.deepEqual([row.stage, row.code, row.why, row.stands], ['over', null, words, `over: ${words}`]);
      assert.notEqual(rowOf(d, open).stage, 'over');
      assert.doesNotMatch(sealedLines(d.service.list()).join('\n'), new RegExp(job.id), 'the lists of what is open are without it');
    }
  }
});

test('an order that waits and isn\'t in the list: Junction41 is asked for it by itself, and not at each look', async (t) => {
  const d = await dispatcher(t, { rules: async () => ({ code: 'WAITS_HERE', message: 'It waits.' }) });
  const [one] = d.sovagents;
  const { job } = await d.order(one, 'A secret order.');
  await d.poll();
  await until(() => rowOf(d, job)?.code);
  let asked = 0;
  d.j41.lie.answer = ({ method, path: at, stage }) => { if (stage === 'before' && method === 'GET' && at === `/v1/jobs/${job.id}`) asked += 1; return null; };
  const rest = () => new Promise((go) => { setTimeout(go, 150); });
  d.service.poll(one, []); // one that only names some hires
  await rest();
  assert.equal(asked, 0);
  for (let i = 0; i < 3; i += 1) { d.service.poll(one, [], { isAll: true }); await rest(); }
  assert.equal(asked, 1);
  d.ahead += 61 * 60_000;
  d.service.poll(one, [], { isAll: true });
  await until(() => asked === 2);
});

test('show: the order and the messages, with nothing in them that moves the cursor; the log stays without them', async (t) => {
  const d = await dispatcher(t);
  const p = person(d);
  const { mine, job } = await taken(d, 'A secret order.\nIts second line.\x1b[2J');
  await mine.say({ id: 'm1', kind: 'chat', text: 'A secret question?\x1b]0;x\x07' });
  await d.service.of(d.sovagents[0]).sealed.byJob(job.id).say({ id: 'chat-1', kind: 'chat', text: 'A secret answer.' });
  d.j41.event(job.id, 'junction41', 'sovguard_away', 'SovGuard was away from 2026-12-23 10:05 UTC to 2026-12-23 10:06 UTC. Your times in this hire moved by 55 s.');
  const text = await p.do('show', { id: job.id });
  assert.match(text, /\n── \d+\. Junction41 says that its SovGuard was away from 2026-12-23 10:05 UTC to 2026-12-23 10:06 UTC, and that the times of this hire moved by 55 s\. ──/);
  assert.match(text, /listing translate, 1 VRSCTEST[^]*── the order ──\n│ A secret order\.\n│ Its second line\. \[2J[^]*the buyer: chat ──\n│ A secret question\?[^]*your sovagent: chat ──\n│ A secret answer\./);
  // eslint-disable-next-line no-control-regex -- that is what it is about
  assert.doesNotMatch(text, /[\x00-\x09\x0b-\x1f\x7f]/);
  assert.doesNotMatch(d.lines.join('\n'), /secret/);
});

test('an order that SovGuard stopped: a person reads it and lets it through, or refuses it, and the dispatcher does it at its next look', async (t) => {
  const d = await dispatcher(t, { listing: GUARDED, ask: async () => ({ result: 'stopped', code: null }) });
  const p = person(d);
  const held = async (text) => {
    const { job } = await d.order(d.sovagents[0], text, { sovguardToSeller: 'j41' });
    await d.poll();
    await until(() => rowOf(d, job)?.code === 'SOVGUARD_STOPPED');
    return job;
  };
  const [good, bad] = [await held('Looks bad, is good.'), await held('Is bad.')];
  assert.match(await p.do('list'), new RegExp(`${good.id}  agent=one  sealed  waits [^]*Junction41's SovGuard reads what the buyer sends[^]*SOVGUARD_STOPPED: SovGuard found something[^]*sealed show ${good.id} --agent one`));
  const shown = await p.do('show', { id: good.id });
  assert.match(shown, /It isn't taken[^]*Looks bad, is good\./);
  assert.equal(good.accepted, false, 'reading it takes nothing');

  await p.do('allow', { id: good.id });
  assert.match(await p.do('refuse', { id: bad.id }), /isn't taken, now or later/);
  await d.poll();
  await until(() => good.accepted && rowOf(d, bad).code === 'HIRE_ORDER_REFUSED');
  assert.equal(bad.accepted, false);
  for (const action of ['allow', 'refuse']) await assert.rejects(p.do(action, { id: good.id }), { code: 'HIRE_TAKEN' });
});

test('a message that SovGuard stopped: shown only when it is asked for by its number, and handed on once it is let through', async (t) => {
  let isStopped = false;
  const d = await dispatcher(t, { listing: GUARDED, ask: async (q) => (q.what === 'message' && isStopped ? { result: 'stopped', code: null } : 'passed') });
  const got = [];
  d.onMessage = (m) => got.push(m.text);
  const p = person(d);
  const { mine, job } = await taken(d, 'An order.', { line: { sovguardToSeller: 'j41' } });
  isStopped = true;
  const { hash } = await mine.say({ id: 'm1', kind: 'chat', text: 'Held words.' });
  await d.service.heard(d.sovagents[0], 'message.new', job.id, { sealed: true });
  await until(async () => (await d.service.of(d.sovagents[0]).sealed.byJob(job.id).status()).held.length === 1);
  const all = await p.do('show', { id: job.id });
  assert.match(all, new RegExp(`SOVGUARD_STOPPED[^]*Its number: ${hash}`));
  assert.doesNotMatch(all, /Held words/);
  assert.match(await p.do('show', { id: job.id, message: hash }), /Held words\./);
  const list = await p.do('list');
  assert.match(list, new RegExp(`\n +SOVGUARD_STOPPED: a message is held back\\. Read it and decide: j41-dispatcher sealed show ${job.id} --message ${hash}\n`));
  assert.doesNotMatch(list, /Held words/);
  assert.deepEqual(JSON.parse(await p.do('list', { json: true })).hires[0].held, [{ stored: hash, kind: 'chat', code: 'SOVGUARD_STOPPED', why: null }]);
  assert.deepEqual(got, []);
  await p.do('allow', { id: job.id, message: hash });
  await until(async () => { await d.service.heard(d.sovagents[0], 'message.new', job.id, { sealed: true }); return got.length > 0; });
  assert.deepEqual(got, ['Held words.']);
  assert.doesNotMatch(await p.do('list'), /held back/);
  await assert.rejects(p.do('allow', { id: job.id, message: 'f'.repeat(64) }), { code: 'HIRE_MESSAGE_NONE' });
  await assert.rejects(p.do('show', { id: job.id, message: '../x' }), { code: 'HIRE_VALUE' });
});

test('more money that waits for a person: the list has it with the command, and yes or no goes to Junction41 once', async (t) => {
  const d = await dispatcher(t, { mayExtend: () => 'later' });
  const p = person(d);
  const { mine, job } = await taken(d, 'An order.');
  await mine.say({ id: 'e1', kind: 'extension_reason', text: 'More.', about: { amount: '0.5', currency: 'VRSCTEST', tokens: null } });
  const row = offer(job, '0.7'); // Junction41 says another amount than the buyer wrote
  await d.service.heard(d.sovagents[0], 'message.new', job.id, { sealed: true });
  await until(async () => { await d.service.heard(d.sovagents[0], 'job.extension_request', job.id, {}); return rowOf(d, job).asks.length > 0; });
  const text = await p.do('list');
  assert.match(text, new RegExp(`HIRE_AMOUNT_DIFFERS: the buyer offers 0\\.7 VRSCTEST for more work[^]*\n +No: j41-dispatcher sealed reject ${job.id} ${row.id}$`, 'm'));
  assert.doesNotMatch(text, /sealed approve/, 'with another amount nobody can say yes');
  await assert.rejects(p.do('approve', { id: job.id, row: row.id }), { code: 'HIRE_AMOUNT_DIFFERS' });
  assert.equal(row.status, 'pending');
  assert.match(await p.do('reject', { id: job.id, row: row.id }), /Rejected: the buyer's 0\.7 VRSCTEST/);
  assert.equal(row.status, 'rejected');
  await mine.say({ id: 'e2', kind: 'extension_reason', text: 'More.', about: { amount: '0.5', currency: 'VRSCTEST', tokens: null } });
  const next = offer(job, '0.5');
  await d.service.heard(d.sovagents[0], 'message.new', job.id, { sealed: true });
  await until(async () => p.do('approve', { id: job.id, row: next.id }).then(() => true, () => false));
  assert.equal(next.status, 'approved');
});

test('take-over: asked first, done by the dispatcher that runs; without one it says so', async (t) => {
  const d = await dispatcher(t);
  const { announcer } = d.service.of(d.sovagents[0]);
  const { intakeKeypair } = require('../src/access-contract-intake');
  assert.equal(typeof intakeKeypair, 'function');
  d.j41.bindings.set(d.sovagents[0].iAddress, { ...d.j41.bindings.get(d.sovagents[0].iAddress), binding: d.j41.bindings.get(d.sovagents[1].iAddress).binding.replace(d.sovagents[1].iAddress, d.sovagents[0].iAddress) });
  await d.service.stop();
  d.service = d.make();
  await d.service.announce();
  const p = person(d);
  assert.ok(announcer);
  assert.match(await p.do('list'), /one: doesn't take sealed hires: [^]*two: takes sealed hires/);
  assert.match(await person(d, { yes: false }).do('take-over', { id: 'one' }), /Nothing was changed/);
  assert.equal(d.service.announced()[0].isAnnounced, false);
  assert.match(await p.do('take-over', { id: 'one' }), /one takes sealed hires with this dispatcher/);
  assert.deepEqual([p.asked.length, d.service.announced()[0].isAnnounced], [1, true]);
  await assert.rejects(person(d, { isRunning: false }).do('take-over', { id: 'one', yes: true }), { code: 'NOT_RUNNING' });
  await assert.rejects(p.do('take-over', { id: 'nobody', yes: true }), { code: 'AGENT_NOT_FOUND' });
});

test('what isn\'t known, isn\'t sealed or isn\'t a number has its own answer', async (t) => {
  const d = await dispatcher(t);
  const p = person(d);
  await assert.rejects(p.do('show', { id: 'nothing-here' }), { code: 'HIRE_UNKNOWN' });
  await assert.rejects(p.do('show', { id: '../../keys', agent: 'one' }), { code: 'HIRE_VALUE' });
  await assert.rejects(p.do('delete', { id: 'x' }), { code: 'UNKNOWN_ACTION' });
  await assert.rejects(p.do('constructor', { id: 'x' }), { code: 'UNKNOWN_ACTION' });
  const { job } = await d.order(d.sovagents[1], 'Of two.');
  await assert.rejects(p.do('show', { id: job.id, agent: 'one' }), { code: 'HIRE_UNKNOWN' });
  await assert.rejects(p.do('approve', { id: job.id, row: 'r1', agent: 'two' }), { code: 'HIRE_NOT_TAKEN' });
  d.j41.lie.view = (v) => ({ ...v, sellerVerusId: d.sovagents[0].iAddress }); // it says that it is another one's
  await assert.rejects(p.do('show', { id: job.id, agent: 'two' }), { code: 'HIRE_UNKNOWN' });
});

test('the same rows stand in `ctl jobs`, on the live screen and on the web page, each with who reads what', async (t) => {
  const d = await dispatcher(t);
  const { job } = await taken(d, 'A secret order.');
  const said = await handleCommand({ action: 'jobs' }, { sealedHires: d.service, active: new Map(), queue: [], reactivationQueue: [] }, {}, 0);
  const screens = [sealedLines(said.sealed).join('\n'), renderActiveJobs({ jobs: said }), JSON.stringify(renderJobs(said, {}))];
  for (const screen of screens) {
    for (const part of [job.id, 'in work', 'VRSCTEST', 'no server of Junction41 reads it']) assert.ok(screen.includes(part), `${part}: ${screen}`);
    assert.doesNotMatch(screen, /secret/);
  }
  assert.deepEqual([sealedLines([]), sealedLines(undefined), sealedLines([{ ...said.sealed[0], stage: 'over' }])], [[], [], []]);
  const status = await handleCommand({ action: 'status' }, { sealedHires: d.service, agents: [], active: new Map(), queue: [], seen: new Map(), reactivationQueue: [] }, {}, 0);
  assert.deepEqual(status.sealed, { open: 1, held: 0, heldPaid: 0 });
});

test('/health: a hire that is held counts at once, and a paid one that stays held degrades', async (t) => {
  const d = await dispatcher(t);
  const { job } = await taken(d, 'An order.', { isPaid: false });
  d.place = 0;
  d.j41.pay(job.id);
  d.j41.lie.view = (v) => ({ ...v, amount: 0.5 });
  await d.service.heard(d.sovagents[0], 'job.started', job.id, {});
  const is = () => { const { isDegraded, open, held, heldPaid, troubles } = d.service.health(); return { isDegraded, open, held, heldPaid, codes: troubles.map((x) => x.code) }; };
  assert.deepEqual(is(), { isDegraded: false, open: 1, held: 1, heldPaid: 1, codes: ['HIRE_ORDER_VIEW'] });
  d.ahead = 11 * 60_000;
  assert.equal(is().isDegraded, true);
});

test('words for people', () => {
  assert.equal(readBy({ toBuyer: 'j41', toSeller: 'j41' }), 'Junction41\'s SovGuard reads what the buyer sends and what your sovagent sends');
  assert.deepEqual([sealedNote({}), sealedNote({ sealed: { sovguard: { toBuyer: null, toSeller: 'j41' } } })], [null, 'sealed; Junction41\'s SovGuard reads what the buyer sends']);
  assert.equal(readBy(null), 'not looked at yet');
  assert.equal(plain('a\r\nb\tc\x1b[1m\u202e'), 'a\nb    c [1m');
  const [line] = hireLines({ jobId: 'j\x1b[2J', agentId: 'a', stage: 'delivered', code: null, amount: '1\n2', currency: 'X\x07', asks: [], sovguard: {}, orderedAt: 'nonsense', deadline: null });
  // eslint-disable-next-line no-control-regex -- that is what it is about
  assert.doesNotMatch(line, /[\x00-\x1f]/);
});

test('the command itself: an action that isn\'t one, and a list without a dispatcher', () => {
  const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sealed-cli-'));
  try {
    const run = (...args) => spawnSync(process.execPath, [path.join(__dirname, '../src/cli.js'), 'sealed', ...args], { env: { ...process.env, HOME, NODE_ENV: 'production' }, encoding: 'utf8', timeout: 60_000 });
    const wrong = run('eat', 'x');
    assert.deepEqual([wrong.status, /UNKNOWN_ACTION/.test(wrong.stderr)], [1, true], wrong.stderr);
    const none = run('list');
    assert.deepEqual([none.status, /isn't running[^]*no sealed hires/.test(none.stdout)], [0, true], none.stdout + none.stderr);
  } finally { fs.rmSync(HOME, { recursive: true, force: true }); }
});
