'use strict';
/**
 * A stop of the dispatcher sets live hires aside; the next start continues them and the buyer
 * talks on. Real dispatcher and real worker processes against a stand-in Junction41
 * (test/helpers/standin-j41.js).
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { createStandin, until } = require('./helpers/standin-j41');

const A = 'aaaaaaaa-1111-4111-8111-111111111111';
const B = 'bbbbbbbb-2222-4222-8222-222222222222';
const C = 'cccccccc-3333-4333-8333-333333333333';
const D = 'dddddddd-4444-4444-8444-444444444444';
const RESTART = /The seller is restarting their service/;

const answersTo = (s, id, text) => s.seller(id).filter((t) => t === `Answer to: ${text}`).length;
const answered = (s, id, text) => until(`an answer to "${text}"`, () => answersTo(s, id, text) > 0, 45000);
const refunds = (s) => Object.keys(s.read('pending-refunds.json') || {});
const parked = (s) => (s.read('reactivation-queue.json') || []).filter((e) => e.setAside).map((e) => e.job.id);

/** What a stop must never do to a hire that goes on. */
function untouched(s, id) {
  assert.deepStrictEqual(s.calls('deliverJob', id), [], 'nothing is delivered');
  assert.deepStrictEqual(s.calls('submitAttestation').filter((c) => JSON.stringify(c.args).includes(id)), [], 'no deletion is attested');
  assert.deepStrictEqual(refunds(s), [], 'no refund is queued');
  assert.ok(fs.existsSync(path.join(s.dir, 'jobs', id)), 'the job folder stays');
}

async function live(opts, id = A, first = 'Write a haiku about rain') {
  const s = await createStandin(opts);
  s.addJob(id);
  const d = await s.start();
  await answered(s, id, first);
  return { s, d };
}

test('stop and start: the chat goes on, nothing is delivered, refunded or said twice', async (t) => {
  const { s, d } = await live();
  t.after(() => s.close());
  s.buyerSays(A, 'one');
  await answered(s, A, 'one');

  assert.strictEqual((await d.stop('SIGTERM')).code, 0);
  assert.deepStrictEqual(parked(s), [A]);
  assert.deepStrictEqual(s.workers(), []);
  assert.strictEqual(s.seller(A).filter((x) => RESTART.test(x)).length, 1, 'the buyer is told once');
  assert.ok(!/container\.died|retry/i.test(d.out.split('set aside')[1]), 'the exit of the worker is no crash');
  assert.ok(s.calls('deleteCanary').length + s.calls('getCanaries').length > 0, 'the canary is given back');
  untouched(s, A);

  s.buyerSays(A, 'written during the break');
  const d2 = await s.start();
  await answered(s, A, 'written during the break');
  assert.deepStrictEqual(parked(s), [], 'the hire runs again');
  s.buyerSays(A, 'two');
  await answered(s, A, 'two');
  await new Promise((r) => setTimeout(r, 9000)); // one round of the message poll: it reads the break again
  for (const text of ['one', 'written during the break', 'two', 'Write a haiku about rain']) {
    assert.strictEqual(answersTo(s, A, text), 1, `"${text}" is answered once`);
  }
  assert.strictEqual(s.seller(A).filter((x) => /Introduce yourself/.test(x)).length, 1, 'one greeting');
  untouched(s, A);
  // The model knows what was said before the stop, and does not take the restart line for an answer.
  const last = JSON.stringify(s.st.prompts[s.st.prompts.length - 1].messages);
  assert.match(last, /Answer to: one/);
  assert.ok(!RESTART.test(last));
  await d2.stop();
  untouched(s, A);
});

test('an answer being written is finished before the worker leaves, and not written again', async (t) => {
  const { s, d } = await live();
  t.after(() => s.close());
  s.st.modelDelayMs = 3000;
  s.buyerSays(A, 'slow');
  s.buyerSays(A, 'right behind it');
  await until('the model to be asked', () => s.st.prompts.some((p) => p.asked === 'slow'));
  await d.stop('SIGINT');
  assert.strictEqual(answersTo(s, A, 'slow'), 1);
  assert.strictEqual(answersTo(s, A, 'right behind it'), 0, 'nothing new is begun');
  s.st.modelDelayMs = 0;
  await s.start();
  await answered(s, A, 'right behind it');
  assert.strictEqual(answersTo(s, A, 'slow'), 1);
  untouched(s, A);
});

test('kill -9 directly after the hires are on disk: the next start continues them, the open message is answered once', async (t) => {
  const { s, d } = await live();
  t.after(() => s.close());
  s.st.modelHold = 'held';
  s.buyerSays(A, 'held');
  await until('the model to be asked', () => s.st.prompts.some((p) => p.asked === 'held'));
  d.child.kill('SIGTERM');
  await until('the hire on disk', () => parked(s).length, 5000);
  d.child.kill('SIGKILL');
  await d.exit;
  assert.deepStrictEqual(Object.keys(s.read('active-jobs.json')), [A], 'the crash file still names it');
  const old = s.workers();
  assert.strictEqual(old.length, 1, 'its worker still waits for the model');

  s.buyerSays(A, 'and this one');
  const d2 = await s.start();
  await until('the new worker to ask the model', () => s.st.prompts.filter((p) => p.asked === 'held').length === 2);
  assert.ok(!s.workers().includes(old[0]), 'the old worker is gone: two would both answer');
  assert.match(d2.out, /stopped the worker from before the stop/);
  s.st.modelHold = null;
  await answered(s, A, 'and this one');
  assert.strictEqual(answersTo(s, A, 'held'), 1);
  untouched(s, A);
});

test('a second Ctrl+C leaves at once and loses nothing', async (t) => {
  const { s, d } = await live();
  t.after(() => s.close());
  s.st.modelHold = 'held';
  s.buyerSays(A, 'held');
  await until('the model to be asked', () => s.st.prompts.some((p) => p.asked === 'held'));
  // A terminal sends Ctrl+C to the whole process group, the local workers included.
  process.kill(-d.child.pid, 'SIGINT');
  await until('the hire on disk', () => parked(s).length, 5000);
  process.kill(-d.child.pid, 'SIGINT');
  assert.strictEqual((await d.exit).code, 1);
  assert.match(d.out, /go on at the next start/);
  s.st.modelHold = null;
  await s.start();
  await answered(s, A, 'held');
  assert.strictEqual(answersTo(s, A, 'held'), 1);
  untouched(s, A);
});

test('a hire that is over on Junction41 is let go, not started', async (t) => {
  const { s, d } = await live();
  t.after(() => s.close());
  await d.stop();
  s.st.jobs.get(A).status = 'completed';
  const said = s.seller(A).length;
  const d2 = await s.start();
  await until('the entry to go', () => parked(s).length === 0);
  await until('the folder to go', () => !fs.existsSync(path.join(s.dir, 'jobs', A)));
  assert.match(d2.out, /already completed on Junction41/);
  assert.deepStrictEqual(s.workers(), []);
  assert.strictEqual(s.seller(A).length, said);
  assert.deepStrictEqual(refunds(s), []);
});

test('Junction41 does not answer at the start: the hire waits, is listed, and goes on later', async (t) => {
  const { s, d } = await live();
  t.after(() => s.close());
  await d.stop();
  s.buyerSays(A, 'anyone there?');
  s.st.down = true;
  const d2 = await s.start();
  await until('it to say so', () => /gave no answer/.test(d2.out), 20000);
  assert.deepStrictEqual(parked(s), [A]);
  assert.match((await s.cli('ctl', 'jobs')).out, /Set aside by the last stop \(1\)[\s\S]*aaaaaaaa.* agent=agent-1 .*waits for Junction41/);
  assert.match((await s.cli('ctl', 'status')).out, /Set aside: {2}1 job/);
  assert.match((await s.cli('status')).out, /Set aside by the last stop \(1\)/);
  s.st.down = false;
  await until('an answer', () => answersTo(s, A, 'anyone there?') > 0, 90000);
  assert.strictEqual(answersTo(s, A, 'anyone there?'), 1);
  untouched(s, A);
});

test('more hires than places: the oldest first, and before any new hire', async (t) => {
  const s = await createStandin({ agents: [{ id: 'agent-1' }], maxConcurrent: 3 });
  t.after(() => s.close());
  s.addJob(A, { description: 'the younger one', createdAt: '2026-12-02 10:00:00+00' });
  s.addJob(B, { description: 'the older one', createdAt: '2026-12-01 10:00:00+00' });
  const d = await s.start();
  await answered(s, A, 'the younger one');
  await answered(s, B, 'the older one');
  await d.stop();
  assert.deepStrictEqual(parked(s).sort(), [A, B]);
  s.addJob(C, { description: 'a new hire', status: 'accepted' });
  s.addJob(D, { status: 'requested', serviceId: 'svc-1', payment: null });

  const d2 = await s.start({ places: 1 });
  await until('the older one to go on', () => new RegExp(`${B.slice(0, 8)}: goes on`).test(d2.out), 20000);
  s.buyerSays(B, 'hello again');
  await answered(s, B, 'hello again');
  await new Promise((r) => setTimeout(r, 3000)); // some polls
  assert.deepStrictEqual(parked(s), [A], 'the younger one waits');
  assert.deepStrictEqual(s.seller(C), [], 'and the new one waits behind it');
  assert.deepStrictEqual(s.calls('acceptJob'), [], 'no new hire is accepted meanwhile');
  assert.strictEqual(s.workers().length, 1);

  s.st.jobs.get(B).status = 'completed';
  process.kill(s.workers()[0], 'SIGTERM'); // its place becomes free
  await until('the younger one to go on', () => new RegExp(`${A.slice(0, 8)}: goes on`).test(d2.out), 60000);
  assert.deepStrictEqual(s.seller(C), []);
  assert.deepStrictEqual(s.calls('deliverJob', A), []);
  await until('the new hire to be accepted, now that none waits', () => s.calls('acceptJob', D).length, 20000);
});

test('ctl shutdown --finish delivers every live hire now, as before', async (t) => {
  const { s, d } = await live();
  t.after(() => s.close());
  const r = await s.cli('ctl', 'shutdown', '--finish');
  assert.match(r.out, /every live hire is delivered now/);
  await d.exit;
  assert.strictEqual(s.calls('deliverJob', A).length, 1);
  assert.deepStrictEqual(parked(s), []);
  assert.ok(!s.seller(A).some((x) => RESTART.test(x)));
});

test('the hires cannot be written to disk: it says so, and the crash path still covers them', async (t) => {
  const { s, d } = await live();
  t.after(() => s.close());
  fs.rmSync(path.join(s.dir, 'reactivation-queue.json'), { force: true });
  fs.mkdirSync(path.join(s.dir, 'reactivation-queue.json', 'in-the-way'), { recursive: true });
  await d.stop();
  assert.match(d.out, /could NOT be set aside on disk/);
  assert.deepStrictEqual(Object.keys(s.read('active-jobs.json')), [A]);
  assert.deepStrictEqual(s.calls('deliverJob', A), []);
  // The crash path files a refund (the queue is still in the way), and withdraws it when the poll
  // gives the hire its worker: never both.
  s.buyerSays(A, 'still there?');
  await s.start();
  await answered(s, A, 'still there?');
  assert.strictEqual(answersTo(s, A, 'still there?'), 1);
  untouched(s, A);
});

const crashEntry = (over = {}) => ({
  agentInfoId: 'agent-1', orphan: { jobAmount: 5, buyerPayAddress: 'RBuyerStandin', currency: 'VRSCTEST', agentInfoId: 'agent-1' },
  refundAmount: 5, refundPercent: 100, buyerAddress: 'RBuyerStandin', status: 'pending_approval', reason: 'crash-recovery: job interrupted (dispatcher restart) — undelivered paid job', ...over,
});

test('kill -9 in the middle of a hire, with no stop before it: the next start goes on with it, and nothing is refunded', async (t) => {
  const { s, d } = await live();
  t.after(() => s.close());
  s.buyerSays(A, 'one');
  await answered(s, A, 'one');
  s.st.modelHold = 'held';
  s.buyerSays(A, 'held');
  await until('the model to be asked', () => s.st.prompts.some((p) => p.asked === 'held'));
  process.kill(-d.child.pid, 'SIGKILL'); // the machine, in effect: the workers go too
  await d.exit;
  assert.deepStrictEqual(parked(s), [], 'nothing was set aside');
  s.buyerSays(A, 'written while it was dead');
  s.st.modelHold = null;
  const d2 = await s.start();
  assert.match(d2.out, /aaaaaaaa goes on: a new worker takes it up/);
  await answered(s, A, 'written while it was dead');
  await answered(s, A, 'held');
  await new Promise((r) => setTimeout(r, 9000));
  for (const text of ['one', 'held', 'written while it was dead', 'Write a haiku about rain']) assert.strictEqual(answersTo(s, A, text), 1, text);
  untouched(s, A);
});

test('a refund that an earlier crash filed: withdrawn when the hire goes on; approved, the hire is not started', async (t) => {
  const { s, d } = await live();
  t.after(() => s.close());
  process.kill(-d.child.pid, 'SIGKILL');
  await d.exit;
  fs.writeFileSync(path.join(s.dir, 'pending-refunds.json'), JSON.stringify({ [A]: crashEntry() }));
  s.buyerSays(A, 'hello?');
  const d2 = await s.start();
  await answered(s, A, 'hello?');
  untouched(s, A);
  process.kill(-d2.child.pid, 'SIGKILL');
  await d2.exit;
  fs.writeFileSync(path.join(s.dir, 'pending-refunds.json'), JSON.stringify({ [A]: crashEntry({ status: 'approved' }) }));
  fs.writeFileSync(path.join(s.home, '.j41', 'financial-allowlist.json'), JSON.stringify({ permanent: [{ address: 'RBuyerStandin', added: '2026-01-01T00:00:00.000Z' }], operator: [], active_jobs: [] }));
  s.buyerSays(A, 'and now?');
  const d3 = await s.start();
  await until('two polls', () => (d3.out.match(/jobs fetched/g) || []).length >= 3);
  assert.deepStrictEqual(s.workers(), [], 'the money goes back, so nobody works on it');
  assert.strictEqual(answersTo(s, A, 'and now?'), 0);
});

test('a hire that goes on and whose worker keeps crashing: one refund for the seller to approve, and no more starts', async (t) => {
  const { s, d } = await live();
  t.after(() => s.close());
  process.kill(-d.child.pid, 'SIGKILL');
  await d.exit;
  fs.writeFileSync(path.join(s.home, 'workers-keep-dying'), '');
  const d2 = await s.start();
  await until('the refund', () => refunds(s).length, 120000);
  assert.strictEqual(s.read('pending-refunds.json')[A].status, 'pending_approval');
  fs.rmSync(path.join(s.home, 'workers-keep-dying'));
  const polls = () => (d2.out.match(/jobs fetched/g) || []).length;
  const n = polls();
  await until('three more polls', () => polls() >= n + 3);
  assert.deepStrictEqual(s.workers(), []);
  assert.deepStrictEqual(refunds(s), [A]);
  assert.match(d2.out, /not started again: no worker could be kept running/);
});

test('a hire whose sovagent is gone, or that Junction41 does not know: a refund for the seller to approve', async (t) => {
  const { s, d } = await live({ agents: [{ id: 'agent-1' }, { id: 'agent-2' }] });
  t.after(() => s.close());
  s.addJob(B, { sellerVerusId: s.recs[1].iAddress });
  await answered(s, B, 'Write a haiku about rain');
  await d.stop();
  fs.rmSync(path.join(s.dir, 'agents', 'agent-2'), { recursive: true });
  s.st.jobs.delete(A);
  await s.start();
  await until('both refunds', () => refunds(s).length === 2);
  await until('both to leave the list', () => parked(s).length === 0); // written after the refunds
  for (const id of [A, B]) assert.strictEqual(s.read('pending-refunds.json')[id].status, 'pending_approval');
});

test('a worker that is also sent SIGTERM while it leaves attests nothing and says it once', async (t) => {
  const { s, d } = await live();
  t.after(() => s.close());
  s.st.modelHold = 'held';
  s.buyerSays(A, 'held');
  await until('the model to be asked', () => s.st.prompts.some((p) => p.asked === 'held'));
  d.child.kill('SIGTERM');
  await until('the worker to be told', () => /this hire is set aside/.test(d.out));
  process.kill(s.workers()[0], 'SIGTERM');
  assert.strictEqual((await d.exit).code, 0);
  assert.strictEqual(s.seller(A).filter((x) => RESTART.test(x)).length, 1);
  untouched(s, A);
});

test('the worker that continues a hire crashes: its next attempt still knows what was answered', async (t) => {
  const { s, d } = await live();
  t.after(() => s.close());
  s.st.modelDelayMs = 3000;
  s.buyerSays(A, 'one');
  s.buyerSays(A, 'two'); // the answer to "one" stands after it in the chat
  await until('the model to be asked', () => s.st.prompts.some((p) => p.asked === 'one'));
  await d.stop();
  s.st.modelDelayMs = 0;
  fs.writeFileSync(path.join(s.home, 'worker-dies'), '');
  const d2 = await s.start();
  await answered(s, A, 'two');
  assert.match(d2.out, /Retrying job/);
  await new Promise((r) => setTimeout(r, 9000));
  for (const text of ['one', 'two', 'Write a haiku about rain']) assert.strictEqual(answersTo(s, A, text), 1, text);
  untouched(s, A);
});

test('stopped in the middle of the first piece of work: the next worker does it, once, and greets nobody twice', async (t) => {
  const s = await createStandin();
  t.after(() => s.close());
  s.st.modelHold = 'haiku';
  s.addJob(A, { status: 'accepted' }); // Junction41 may say `accepted` through a whole hire
  const d = await s.start();
  await until('the model to be asked', () => s.st.prompts.some((p) => p.asked.includes('haiku')), 45000);
  assert.strictEqual((await d.stop()).code, 0); // the model does not answer within the bound
  assert.match(d.out, /the next worker writes it/);
  assert.strictEqual(answersTo(s, A, 'Write a haiku about rain'), 0);
  s.st.modelHold = null;
  await s.start();
  await answered(s, A, 'Write a haiku about rain');
  s.buyerSays(A, 'thanks');
  await answered(s, A, 'thanks');
  assert.strictEqual(answersTo(s, A, 'Write a haiku about rain'), 1);
  assert.strictEqual(s.seller(A).filter((x) => /Introduce yourself/.test(x)).length, 1);
  untouched(s, A);
});

test('a sovagent with its own backend: the stop ends nothing there, and the hire goes on in the same session', async (t) => {
  const { s, d } = await live({ webhook: true });
  t.after(() => s.close());
  s.buyerSays(A, 'one');
  await answered(s, A, 'one');
  assert.strictEqual((await d.stop()).code, 0);
  s.buyerSays(A, 'in the break');
  await s.start();
  await answered(s, A, 'in the break');
  assert.deepStrictEqual(s.st.backend.map((e) => e.event), ['job_started', 'message', 'message', 'message']);
  const last = s.st.backend[3];
  assert.strictEqual(last.sessionId, 'their-session');
  assert.match(JSON.stringify(last.conversationLog), /Answer to: one/);
  assert.strictEqual(s.seller(A).filter((x) => /Hello from the backend/.test(x)).length, 1, 'one greeting');
  untouched(s, A);
});

for (const webhook of [false, true]) {
  test(`SIGTERM to dispatcher and workers at the same moment (a service manager, a shutdown)${webhook ? ', own backend' : ''}: nothing is attested or ended`, async (t) => {
    const s = await createStandin({ webhook });
    t.after(() => s.close());
    s.addJob(A);
    const d = await s.start();
    s.buyerSays(A, 'one');
    await answered(s, A, 'one');
    fs.writeFileSync(path.join(s.home, 'messages-late'), '');
    process.kill(-d.child.pid, 'SIGTERM');
    assert.strictEqual((await d.exit).code, 0);
    assert.deepStrictEqual(parked(s), [A]);
    untouched(s, A);
    assert.ok(!fs.existsSync(path.join(s.dir, 'jobs', A, 'deletion-attestation-sigterm.json')));
    assert.strictEqual(s.seller(A).filter((x) => RESTART.test(x)).length, 1);
    s.buyerSays(A, 'after');
    await s.start();
    await answered(s, A, 'after');
    assert.strictEqual(answersTo(s, A, 'after'), 1);
    assert.ok(!fs.existsSync(path.join(s.dir, 'jobs', A, 'set-aside')), 'the mark of the last stop is gone with it');
    assert.deepStrictEqual(s.st.backend.filter((e) => e.event === 'job_cleanup' || e.resumed), [], 'their session goes on');
    untouched(s, A);
  });
}

test('a worker sent SIGTERM although nothing sets the hire aside ends as before: it attests and leaves', async (t) => {
  const { s } = await live();
  t.after(() => s.close());
  process.kill(s.workers()[0], 'SIGTERM');
  await until('the attestation', () => s.calls('submitAttestation').length > 0, 15000);
});

for (const [how, broken] of [['the way to the model is cut', 'modelCut'], ["the seller's own backend fails", 'backendBad']]) {
  test(`a second signal, and ${how} while the last answer is written: the message stays open and is answered at the next start`, async (t) => {
    const s = await createStandin({ webhook: broken === 'backendBad' });
    t.after(() => s.close());
    s.addJob(A);
    const d = await s.start();
    s.buyerSays(A, 'one');
    await answered(s, A, 'one');
    s.st.modelHold = 'slow';
    const m = s.buyerSays(A, 'slow');
    await until('the answer to be asked for', () => s.st.prompts.some((p) => p.asked === 'slow') || s.st.backend.some((e) => e.message && e.message.content === 'slow'));
    d.child.kill('SIGTERM');
    await until('the hire on disk', () => parked(s).length, 5000);
    d.child.kill('SIGTERM');
    await d.exit;
    s.st[broken] = true;
    s.st.modelHold = null;
    const journal = () => JSON.parse(fs.readFileSync(path.join(s.dir, 'jobs', A, 'answered.json'), 'utf8'));
    await until('the worker to leave', () => !s.workers().length, 60000);
    assert.ok(!journal().answered.includes(m.id), 'it is not noted as answered');
    s.st[broken] = false;
    assert.ok(!s.seller(A).some((x) => /experienced an issue/.test(x)), 'no apology for a message that is still to be answered');
    await s.start();
    await answered(s, A, 'slow');
    assert.strictEqual(answersTo(s, A, 'slow'), 1);
    untouched(s, A);
  });
}

test("the seller's clock is an hour ahead: what the buyer writes in the break is answered", async (t) => {
  let { s, d } = await live({ clockBehindMs: 3600000 });
  t.after(() => s.close());
  for (const text of ['the first thing they write', 'the second']) {
    await d.stop();
    s.buyerSays(A, text);
    d = await s.start();
    await answered(s, A, text);
    assert.strictEqual(answersTo(s, A, text), 1);
    assert.ok(s.read(`jobs/${A}/answered.json`).newest, 'so the next look-back need not begin with the hire');
  }
  assert.strictEqual(answersTo(s, A, 'the first thing they write'), 1);
  untouched(s, A);
});
