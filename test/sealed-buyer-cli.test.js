'use strict';
/** The buyer's real commands for hires that Junction41 can't read, against a whole world with real signatures (helpers/sealed-cli-scene.js). */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { answerDispute } = require('../src/sealed-hires/disputes');
const { createCliScene, BUYER, SELLER } = require('./helpers/sealed-cli-scene');
const { SIGN_IN_ASKS } = require('./helpers/signed-login');

const put = (x, name, text) => { const file = path.join(x.root, name); fs.writeFileSync(file, text); return file; };
const seen = (x) => x.j41.seen.join('\n');
const posted = (x, end) => x.hits.filter((h) => h.startsWith('POST ') && h.endsWith(end)).length;

test('a whole hire with the same commands as today: Junction41 reads no word of it, and nothing is paid before the seller\'s answer', async (t) => {
  const x = await createCliScene(t);
  const order = put(x, 'order.txt', 'Translate this letter of Marta.\n');
  const { status, out } = await x.run(x.hireArgs(['--description-file', order, '--request-id', 'r-1']));
  assert.deepEqual([status, out.code, out.sealed, out.sovguard, out.requestId, out.paid], [0, 'HIRED', true, { toBuyer: null, toSeller: null, mine: 'off', theirs: 'off' }, 'r-1', false]);
  assert.equal('sovguardWaiting' in out, false);
  const early = await x.run(['pay', 'one', out.jobId]);
  assert.deepEqual([early.status, early.out.code, early.out.retryable, early.out.sealed, early.out.sovguard, x.broadcasts.length], [1, 'ACCEPT_PENDING', true, true, { toBuyer: null, toSeller: null, mine: 'off' }, 0]);

  await x.program.poll();
  const pay = await x.run(['pay', 'one', out.jobId]);
  assert.deepEqual([pay.out.code, pay.out.sealed, pay.out.outputs[0].address, pay.out.outputs[0].amount, x.broadcasts.length, x.reported === pay.out.txid], ['PAID', true, SELLER, 1, 1, true]);
  await x.paid(out.jobId);
  assert.equal((await x.run(['pay', 'one', out.jobId])).out.code, 'PAY_ALREADY_PAID');

  const send = ['job-chat', 'one', out.jobId, '--message-file', '-', '--file', put(x, 'letter.txt', 'Dear Marta'), '--request-id', 'm-1'];
  const said = await x.run(send, { input: 'Is Friday all right?\n' });
  assert.deepEqual([said.out.code, said.out.sealed, said.out.state.accepted, said.out.messages.at(-1).text], ['JOB_CHAT', true, true, 'Is Friday all right?']);
  assert.equal((await x.run(send, { input: 'Is Friday all right?\n' })).out.sent.no, said.out.sent.no, 'the same request again sends nothing');
  await x.program.poll();
  assert.deepEqual(x.worker.texts().filter(Boolean), ['Is Friday all right?']);
  await x.worker.desk.answer({ id: 'a1', text: 'Friday is fine.' });
  await x.worker.desk.deliver({ text: 'Here it is.', files: [{ path: put(x, 'r.txt', 'Lieve Marta'), name: 'brief.txt', type: 'text/plain' }] });

  const news = await x.run(['job-chat', 'one', out.jobId, '--after', String(said.out.next)]);
  assert.deepEqual(news.out.messages.filter((m) => m.by === 'seller' && m.text).map((m) => m.text), ['Friday is fine.', 'Here it is.']);
  const into = path.join(x.root, 'work');
  const got = await x.run(['artifacts', 'one', out.jobId, '--out', into]);
  assert.equal(got.out.ok, true, JSON.stringify(got));
  assert.deepEqual([got.out.code, fs.readFileSync(path.join(into, 'brief.txt'), 'utf8')], ['ARTIFACTS_WRITTEN', 'Lieve Marta']);

  const old = x.job(out.jobId).delivery;
  const back = await x.run(['send-back', 'one', out.jobId, '--reason', 'Marta has an accent.']);
  assert.equal(back.out.code, 'SENT_BACK');
  await x.program.poll();
  assert.equal((await x.run(['complete', 'one', out.jobId])).out.code, 'COMPLETE_NOT_DELIVERED');
  Object.assign(x.job(out.jobId), { status: 'delivered', delivery: old });
  assert.equal((await x.run(['complete', 'one', out.jobId])).out.code, 'DELIVERY_AGAIN', 'Junction41 shows the one that was sent back');
  Object.assign(x.job(out.jobId), { status: 'in_progress', delivery: null });
  await x.worker.desk.deliver({ text: 'With the accent.' });
  const done = await x.run(['complete', 'one', out.jobId]);
  assert.deepEqual([done.out.status, done.out.sealed, x.job(out.jobId).status], ['completed', true, 'completed']); // its record on the chain comes later, as today

  const note = await x.run(['review', 'one', out.jobId, '--private-note', 'Kind and fast.']);
  assert.deepEqual([note.status, note.out.code], [0, 'NOTE_SENT']);
  const read = await x.run(['sealed', 'show', out.jobId], { typed: '' });
  assert.match(read.stdout, /Translate this letter of Marta\.[^]*you: chat ──\n│ Is Friday all right\?[^]*the seller: delivery ──\n│ With the accent\./);
  for (const word of ['Marta', 'Friday', 'accent', 'Kind and fast', 'brief.txt', 'letter.txt']) assert.ok(!seen(x).includes(word), word);
});

test('--sovguard is for hires that Junction41 can read: a seller of sealed ones gets no order, and the way to say it there is named', async (t) => {
  const x = await createCliScene(t);
  const { status, out } = await x.hire(['--sovguard']);
  assert.deepEqual([status, out.code, out.ordered, x.j41.jobs.size], [1, 'SOVGUARD_NOT_HERE', false, 0]);
  assert.match(out.message, /j41-dispatcher sovguard <address> --key <key> --buying.*Nothing was ordered/);
});

test('hire --pay: it waits for the seller, checks and pays; the same again makes and pays nothing', async (t) => {
  const x = await createCliScene(t);
  const stop = x.selling();
  const args = ['--pay', '--request-id', 'r-1'];
  const { status, out } = await x.hire(args, { env: { J41_ACCEPT_WAIT_MS: '30000' } });
  assert.deepEqual([status, out.code, out.paid, x.broadcasts.length, x.reported === out.txid], [0, 'HIRED', true, 1, true], JSON.stringify(out));
  stop();
  const again = await x.hire(args);
  assert.deepEqual([again.out.code, again.out.jobId, again.out.isAgain, again.out.txid, x.broadcasts.length, x.j41.jobs.size], ['HIRED', out.jobId, true, out.txid, 1, 1]);
  assert.equal((await x.run(x.hireArgs(['--description', 'Something else.', ...args]))).out.code, 'REQUEST_ID_USED');
  assert.equal(x.j41.jobs.size, 1);
});

test('hire --pay while an earlier payment of this wallet is on its way: nothing is ordered, and once that has arrived the same command orders and pays', async (t) => {
  const x = await createCliScene(t);
  const stop = x.selling();
  const before = 'cd'.repeat(32);
  fs.writeFileSync(path.join(x.agentDir, 'wallet-pending.json'), JSON.stringify({ txid: before, at: Date.now() - 120_000, kind: 'hire-pay', amount: 5 }));
  const again = () => x.hire(['--pay', '--request-id', 'r-1'], { env: { J41_ACCEPT_WAIT_MS: '30000' } });
  const waits = await again();
  assert.deepEqual([waits.out.ok, waits.out.code, x.j41.jobs.size, x.broadcasts.length], [false, 'PAY_PENDING', 0, 0], JSON.stringify(waits.out));
  x.network.add(before);
  const goes = await again();
  assert.deepEqual([goes.out.ok, x.j41.jobs.size, x.broadcasts.length], [true, 1, 1], JSON.stringify(goes.out));
  stop();
});

test('hire --pay while all coins of this wallet wait for a block: nothing is ordered, and it can be tried again. With too few of them it says that', async (t) => {
  const x = await createCliScene(t);
  let coins = 90_000_000_000;
  x.front = ({ at }) => {
    if (at === 'GET /v1/tx/utxos') return { data: { utxos: [] } };
    return at === 'GET /v1/me/balance' ? { data: { balances: [{ currency: 'VRSCTEST', satoshis: coins }] } } : undefined; // it counts them until the block, and the list hasn't got them
  };
  const is = async () => { const { out } = await x.hire(['--pay']); return [out.code, out.retryable === true, out.ordered, x.j41.jobs.size, x.broadcasts.length]; };
  assert.deepEqual(await is(), ['PAY_PENDING', true, false, 0, 0]);
  coins = 1000;
  assert.deepEqual(await is(), ['PAY_FAILED', false, false, 0, 0]);
});

test('hire --pay and the seller isn\'t there: ordered, not paid, and the same command later pays', async (t) => {
  const x = await createCliScene(t);
  const first = await x.hire(['--pay', '--request-id', 'r-1']);
  assert.deepEqual([first.status, first.out.code, first.out.retryable, first.out.requestId, x.broadcasts.length], [1, 'ACCEPT_PENDING', true, 'r-1', 0]);
  assert.deepEqual([first.out.ordered, first.out.jobId], [true, [...x.j41.jobs.keys()][0]]);
  await x.program.poll();
  const second = await x.hire(['--pay', '--request-id', 'r-1']);
  assert.deepEqual([second.out.code, second.out.jobId, x.broadcasts.length, x.j41.jobs.size], ['HIRED', first.out.jobId, 1, 1], JSON.stringify(second.out));
});

test('Junction41 lies before the order: no readable hire is made, whatever it says of the seller', async (t) => {
  const x = await createCliScene(t);
  const orders = () => [posted(x, '/v1/jobs'), x.ordered.length, x.j41.jobs.size];
  const { binding } = { binding: x.j41.bindings.get(SELLER) };
  const mark = { ...x.j41.identities.get(SELLER) };

  x.j41.bindings.delete(SELLER); // "they have no key"
  const hidden = (await x.hire()).out;
  assert.deepEqual([hidden.code, hidden.ordered], ['SELLER_KEY_HIDDEN', false]);
  x.show({ marked: false }, { node: false }); // "and no mark on the chain": the Verus node says otherwise
  assert.equal((await x.hire()).out.code, 'SELLER_KEY_HIDDEN');
  x.j41.identities.set(SELLER, mark);
  x.j41.bindings.set(SELLER, { ...binding, binding: binding.binding.replace(/\|[0-9a-f]{86}\|/, `|${'ab'.repeat(43)}|`) }); // another key
  assert.equal((await x.hire()).out.code, 'SELLER_KEY_WRONG');
  x.j41.bindings.set(SELLER, binding);
  x.nodeIsDown = true;
  const down = await x.hire();
  assert.deepEqual([down.out.ok, down.out.retryable], [false, true]);
  assert.deepEqual(orders(), [0, 0, 0]);
  x.nodeIsDown = false;
  assert.equal((await x.hire()).out.sealed, true);
});

test('Junction41 lies about what is paid: another number at each point, and no coin leaves', async (t) => {
  const x = await createCliScene(t);
  const { out } = await x.hire();
  await x.program.poll();
  const lies = {
    'the pay address': (v) => { v.payment.address = x.me.address; }, 'the amount': (v) => { v.amount = 3; }, 'the fee': (v) => { v.payment.feeAmount = 2; },
    'the terms': (v) => { v.hire.text = v.hire.text.replace(/Terms:[0-9a-f]/, 'Terms:0').replace(/prepay/, 'postpay'); }, 'the seller': (v) => { v.sellerVerusId = v.buyerVerusId; },
    'the hire': (v) => { v.jobHash = '0'.repeat(64); }, 'the answer\'s signature': (v) => { if (v.sealed.accept) v.sealed.accept.signature = x.job(v.id).signature; },
    'the seller\'s key in the answer': (v) => { if (v.sealed.accept) v.sealed.accept.sellerSigKey = 'A'.repeat(43); }, 'that it isn\'t sealed': (v) => { delete v.sealed; },
  };
  for (const [what, lie] of Object.entries(lies)) {
    x.j41.lie.view = (v) => { const is = structuredClone(v); lie(is); return is; };
    const { status, out: is } = await x.run(['pay', 'one', out.jobId]);
    assert.deepEqual([status, is.ok, x.broadcasts.length], [1, false, 0], what);
    assert.match(is.code, /^(HIRE_|ACCEPT_|PAY_)/, `${what}: ${JSON.stringify(is)}`);
  }
  x.j41.lie.view = null;
  assert.equal((await x.run(['pay', 'one', out.jobId])).out.code, 'PAID');
});

test('an order whose number never came here, and Junction41 shows it as one that it can read: nothing is paid before it is finished', async (t) => {
  const x = await createCliScene(t);
  x.front = ({ at }) => (at === 'POST /v1/jobs' ? s503 : undefined);
  const s503 = { status: 503, code: 'DOWN' };
  const { out: open } = await x.hire(['--request-id', 'r1']);
  assert.deepEqual([open.code, x.j41.jobs.size], ['HIRE_ORDER_WAITS', 0]);
  const id = '1111111a-2222-4333-8444-000000000077';
  x.readable.push({ id, jobHash: 'cd'.repeat(16), buyerVerusId: BUYER, sellerVerusId: SELLER, status: 'accepted', description: 'x', amount: 1, currency: 'VRSCTEST',
    payment: { address: SELLER, platformFeeAddress: x.me.address, feeAmount: 0.05, verified: false, txid: null } });
  const pay = () => x.run(['pay', 'one', id, '--seller', SELLER, '--amount', '1']);
  const { status, out } = await pay();
  assert.deepEqual([status, out.code, x.broadcasts.length], [1, 'PAY_ORDER_OPEN', 0], JSON.stringify(out));
  assert.match(out.message, /same hire command again[^]*sealed-hires/);

  x.front = null;
  assert.equal((await x.hire(['--request-id', 'r1'])).out.code, 'HIRED');
  assert.equal((await pay()).out.code, 'PAID', 'another job, which is no order of here');
});

test('the seller asks for more: what they wrote is what is agreed to and paid', async (t) => {
  const x = await createCliScene(t);
  const { id, job } = await x.hired();
  await x.worker.desk.askMore({ id: 'more', amount: 0.5, why: 'It is longer than it seemed.' });
  const chat = await x.run(['job-chat', 'one', id]);
  const [ask] = chat.out.state.asks;
  const looked = await x.run(['inspect', 'one', id]);
  assert.deepEqual([looked.out.sealed, looked.out.state.accepted, looked.out.state.asks], [true, true, [ask]], JSON.stringify(looked.out));
  assert.deepEqual([ask.amount, ask.code], ['0.5', null], JSON.stringify(chat.out.state.asks));
  const row = job.extensions.find((r) => r.id === ask.rowId);
  row.amount = 2;
  assert.equal((await x.run(['extend', 'one', id, '--request', ask.rowId, '--pay'])).out.ok, false, 'Junction41 shows another amount');
  assert.equal(x.broadcasts.length, 1);
  row.amount = 0.5;
  assert.equal((await x.run(['extend', 'one', id, '--request', ask.rowId, '--amount', '0.4', '--pay'])).out.code, 'EXTEND_AMOUNT');
  const pay = ['extend', 'one', id, '--request', ask.rowId, '--pay'];
  const early = await x.run(pay, { env: { J41_REFUND_COOLDOWN_MS: '60000' } });
  assert.deepEqual([early.out.code, early.out.retryable, row.status], ['SPEND_DENIED', true, 'pending'], 'today\'s limits hold: not so soon after the last one, and nothing is agreed to');
  assert.match(early.out.message, / Nothing was agreed to\.$/);
  const { out } = await x.run(pay);
  assert.deepEqual([out.ok, x.broadcasts.length, row.status], [true, 2, 'paid'], JSON.stringify(out));
});

test('no payment is left in this hour: nothing is ordered; and if the last one goes while it is being ordered, the answer says so and how to pay it', async (t) => {
  const x = await createCliScene(t);
  x.sellsAtOnce = true;
  const sent = (n) => fs.writeFileSync(path.join(x.dir, 'send-history.json'), JSON.stringify({ perJob: {}, global: Array.from({ length: n }, () => ({ timestamp: Date.now() - 60_000, amount: 1 })) }), { mode: 0o600 });
  sent(10);
  const { out } = await x.hire(['--pay']);
  assert.deepEqual([out.ok, out.code, out.retryable, out.jobId, x.j41.jobs.size], [false, 'SPEND_DENIED', true, undefined, 0], JSON.stringify(out));
  assert.match(out.message, /^Hourly global limit \(10\)\..*max_sends_per_hour.* No job was made\.$/);
  sent(9);
  x.front = ({ at }) => { if (at === 'POST /v1/jobs') sent(10); }; // another program pays meanwhile
  const late = (await x.hire(['--pay'])).out;
  assert.deepEqual([late.ok, late.code, late.ordered, x.j41.jobs.size, x.broadcasts.length], [false, 'SPEND_DENIED', true, 1, 0], JSON.stringify(late));
  assert.match(late.message, new RegExp(`^Job ${late.jobId} is created, but not paid\\. .*Do not hire again; pay it with: j41-dispatcher pay one ${late.jobId}$`));
  x.front = null;
  sent(0);
  assert.equal((await x.run(['pay', 'one', late.jobId])).out.code, 'PAID', 'which goes as soon as there is room');
  assert.deepEqual([x.j41.jobs.size, x.ordered.length, x.broadcasts.length], [1, 0, 1]);
});

test('too many commands in a minute: a program hears that it may try the same one again', async (t) => {
  const x = await createCliScene(t);
  const { id } = await x.hired();
  for (const step of SIGN_IN_ASKS) { // it is asked for a text to sign, and whose keys signed that, and gets the signature
    x.front = ({ at }) => (at === step ? { status: 429, code: 'RATE_LIMITED' } : undefined);
    for (const line of [['job-chat', 'one', id, '--message', 'x'], ['inspect', 'one', id], ['pay', 'one', id], ['complete', 'one', id]]) {
      const { out } = await x.run(line);
      assert.deepEqual([out.ok, out.retryable], [false, true], `${step}, ${line[0]}: ${JSON.stringify(out)}`);
    }
  }
});

test('inspect says until when the hire runs, as long as it runs', async (t) => {
  const x = await createCliScene(t);
  const { id, job } = await x.hired();
  x.j41.lie.view = (v) => ({ ...structuredClone(v), session: { minutes: 60, startedAt: '2026-12-24T11:01:53.359Z', endsAt: '2026-12-24T12:01:53.359Z' } });
  assert.match((await x.run(['inspect', 'one', id], { typed: '' })).stdout, /\n {2}status: in_progress\n {2}ends: 2026-12-24 12:01 UTC, and then the work comes by itself\n/);
  assert.equal((await x.run(['inspect', 'one', id])).out.ends_at, '2026-12-24T12:01:53.359Z');
  job.status = 'completed';
  assert.doesNotMatch((await x.run(['inspect', 'one', id], { typed: '' })).stdout, /ends:/);
});

test('inspect says once who runs the seller for its owner, and what is noted about them', async (t) => {
  const x = await createCliScene(t);
  const { id } = await x.hired();
  const runBy = { host: 'iHost', hostName: 'cloud@', owner: 'iOwner', ownerName: 'ann@', warning: [{ kind: 'not_passed_on', text: 'Kept what was the owner\'s' }], ownerWarning: null };
  x.j41.lie.view = (v) => ({ ...structuredClone(v), runBy });
  const { stdout } = await x.run(['inspect', 'one', id], { typed: '' });
  assert.match(stdout, /No server of Junction41 can read this hire\. cloud@ runs this sovagent for ann@ and can read everything in this hire\./);
  assert.equal(stdout.split('Kept what was the owner\'s').length, 2, stdout);
  assert.deepEqual((await x.run(['inspect', 'one', id])).out.runBy, runBy);
});

test('who can read a sealed hire stands before the question, also whoever runs the seller for its owner', async (t) => {
  const x = await createCliScene(t);
  const { id, job } = await x.hired();
  x.j41.lie.view = (v) => ({ ...structuredClone(v), runBy: { host: 'iHost', hostName: 'cloud@', owner: 'iOwner', ownerName: 'ann@', warning: null, ownerWarning: null } });
  const FIRST = /Who reads it: No server of Junction41 can read this hire\. cloud@ runs this sovagent for ann@ and can read everything in this hire\.[^]*\(y\/N\)/;
  for (const args of [['dispute', 'one', id, '--reason', 'Half of it is missing.'], ['end-session', 'one', id, '--reason', 'Enough.'], ['extend', 'one', id, '--amount', '0.5', '--reason', 'Also the yellow letter.', '--no-pay']]) {
    const no = await x.run(args, { typed: 'n\n' });
    assert.match(no.stdout, FIRST, `${args[0]}: ${no.stdout}${no.stderr}`);
  }
  assert.deepEqual([job.status, x.broadcasts.length], ['in_progress', 1]);
  const wrote = await x.run(['job-chat', 'one', id, '--message', 'Is Friday all right?'], { typed: '' });
  assert.match(wrote.stdout, /^Who reads it: No server of Junction41 can read this hire\. cloud@ runs this sovagent[^]*Is Friday all right\?/m, wrote.stderr);
  assert.doesNotMatch((await x.run(['job-chat', 'one', id], { typed: '' })).stdout, /Who reads it:/, 'nothing goes, so only the hire says it');
});

test('a person says yes once to a request of the seller, and that pays it', async (t) => {
  const x = await createCliScene(t);
  const { id, job } = await x.hired();
  await x.worker.desk.askMore({ id: 'more', amount: 0.5, why: 'It is longer than it seemed.' });
  const [ask] = (await x.run(['job-chat', 'one', id])).out.state.asks;
  const row = job.extensions.find((r) => r.id === ask.rowId);
  const args = ['extend', 'one', id, '--request', ask.rowId];
  const no = await x.run(args, { typed: 'n\n' });
  assert.deepEqual([no.status, row.status, x.broadcasts.length], [0, 'pending', 1], no.stdout);
  // Agreed to and not paid: the second time only the money is asked about, and the seller doesn't have to agree to anything.
  assert.equal((await x.run([...args, '--no-pay'])).out.paid, false);
  const again = await x.run(args, { typed: 'n\n' });
  assert.match(again.stdout, /The seller asked for 0\.5, and you agreed\. Pay that and the platform fee to \S.* from your wallet\? A payment can't be taken back\. \(y\/N\)/);
  assert.deepEqual([row.status, x.broadcasts.length], ['approved', 1]);
  row.status = 'pending';
  const yes = await x.run(args, { typed: 'y\n' });
  assert.match(yes.stdout, /Agree to the seller's request, and pay 0\.5 VRSCTEST and the platform fee from your wallet\? A payment can't be taken back\. \(y\/N\)/);
  assert.equal(yes.stdout.split('(y/N)').length, 2, `one question: ${yes.stdout}`);
  assert.deepEqual([yes.status, x.broadcasts.length, row.status], [0, 2, 'paid'], `${yes.stdout}\n${yes.stderr}`);
});

test('the buyer wants more: the reason goes sealed, and the same request again asks and pays once', async (t) => {
  const x = await createCliScene(t);
  const { id, job } = await x.hired();
  const args = ['extend', 'one', id, '--amount', '0.5', '--reason', 'Also the yellow letter.', '--request-id', 'e-1', '--pay'];
  x.j41.lie.view = (v) => ({ ...structuredClone(v), payment: { ...v.payment, address: x.me.address } });
  const lied = await x.run(args);
  assert.deepEqual([lied.out.code, job.extensions.length], ['HIRE_VIEW_DIFFERS', 0], JSON.stringify(lied.out));
  x.j41.lie.view = null;
  x.front = ({ at }) => (at === `POST /v1/jobs/${id}/extensions` ? { status: 503, code: 'AWAY' } : null);
  const late = await x.run(args);
  assert.deepEqual([late.out.code, late.out.retryable, job.extensions.length], ['HIRE_STEP_LATER', true, 0], JSON.stringify(late.out));
  x.front = null;
  const first = await x.run(args);
  await x.program.poll();
  x.block();
  const second = await x.run(args);
  assert.equal(job.extensions.length, 1, JSON.stringify([first.out, second.out]));
  assert.deepEqual([job.extensions[0].status, x.broadcasts.length], ['paid', 2], JSON.stringify([first.out, second.out]));
  x.block();
  await x.run(args);
  assert.deepEqual([job.extensions.length, x.broadcasts.length], [1, 2]);
  assert.ok(!seen(x).includes('yellow'));
});

test('two requests for the same amount: each number asks and pays its own, and never the other one', async (t) => {
  const x = await createCliScene(t);
  const { id, job } = await x.hired();
  const more = (name, ...rest) => ['extend', 'one', id, '--amount', '0.5', '--reason', `More, ${name}`, '--request-id', name, ...rest];
  const asked = await x.run(more('e-1', '--no-pay'));
  assert.deepEqual([asked.out.ok, asked.out.paid, job.extensions.length], [true, false, 1], JSON.stringify(asked.out));
  x.sellsAtOnce = true;
  const paid = await x.run(more('e-2', '--pay'));
  assert.deepEqual([paid.out.code, job.extensions.map((e) => e.status)], ['EXTENDED', ['approved', 'paid']], JSON.stringify(paid.out));
  assert.equal(paid.out.extensionId, job.extensions[1].id);
  const again = await x.run(more('e-2', '--pay'));
  assert.deepEqual([again.out.code, again.out.extensionId, x.broadcasts.length], ['EXTENDED', job.extensions[1].id, 2]);

  // The first one's payment was cut off: the second number finishes it, and doesn't call it its own.
  x.block();
  assert.ok((await x.run(more('e-1', '--pay'), { kill: '/v1/tx/broadcast after' })).killed);
  const other = await x.run(more('e-3', '--pay'));
  assert.deepEqual([other.out.ok, other.out.code, other.out.extensionId, other.out.retryable, job.extensions.length], [false, 'EXTEND_EARLIER', job.extensions[0].id, true, 2], JSON.stringify(other.out));
  x.block();
  assert.deepEqual([(await x.run(more('e-3', '--pay'))).out.code, job.extensions.length], ['SPEND_DENIED', 2], 'three payments for a job in an hour, as with every hire; nothing is asked for');
  fs.rmSync(path.join(x.dir, 'send-history.json'));
  const own = await x.run(more('e-3', '--pay'));
  assert.deepEqual([own.out.code, own.out.extensionId, new Set(x.broadcasts).size], ['EXTENDED', job.extensions[2].id, 4], JSON.stringify(own.out));
});

test('a dispute with its reason, and the rework that the seller offers: its price is the one that they wrote', async (t) => {
  const x = await createCliScene(t);
  const { id, job } = await x.hired();
  await x.worker.desk.deliver({ text: 'Here.' });
  assert.equal((await x.run(['dispute', 'one', id])).out.code, 'DISPUTE_NO_REASON');
  const dispute = await x.run(['dispute', 'one', id, '--reason-file', put(x, 'why.txt', 'Half of it is missing.')]);
  assert.deepEqual([dispute.out.code, job.status], ['DISPUTED', 'disputed']);
  await x.program.poll();
  await answerDispute({ seller: x.program.seller, job: await x.program.core.junction41().job(id), words: 'I do it again.', action: 'rework', reworkCost: 0.25 });
  Object.assign(job, { reworkCost: 2, dispute: { ...job.dispute, rework_cost: 2 } });
  const lied = await x.run(['rework-accept', 'one', id]);
  assert.deepEqual([lied.out.code, job.status], ['HIRE_ANSWER_DIFFERS', 'disputed'], JSON.stringify(lied.out));
  assert.equal((await x.run(['rework-accept', 'one', id, '--as-shown'])).out.code, 'HIRE_ANSWER_DIFFERS', 'not either when the person takes what is shown: the seller wrote another number');
  Object.assign(job, { reworkCost: 2, dispute: { ...job.dispute, rework_cost: 0.25 } });
  let looks = 0; // the first answer, which is what a person or a limit would see, names another price than the next
  x.front = ({ at }) => (at === `GET /v1/jobs/${id}/dispute` && ++looks === 1 ? { body: { dispute: { ...job.dispute, rework_cost: 0.01 } } } : null);
  assert.deepEqual([(await x.run(['rework-accept', 'one', id])).out.code, job.status, looks > 1], ['HIRE_ANSWER_DIFFERS', 'disputed', true]);
  x.front = null;
  const agreed = await x.run(['rework-accept', 'one', id]);
  assert.deepEqual([agreed.out.ok, agreed.out.jobId, job.status !== 'disputed'], [true, id, true], JSON.stringify(agreed.out));
  assert.ok(!seen(x).includes('missing') && !seen(x).includes('again'));

  // The bill is for more than what was agreed to, or its fee is.
  x.block();
  const { reworkInvoice: bill } = job;
  assert.equal(bill.amount, 2);
  assert.deepEqual([(await x.run(['pay-rework', 'one', id])).out.code, x.broadcasts.length], ['HIRE_AMOUNT_DIFFERS', 1]);
  Object.assign(bill, { amount: 0.25, fee: 0.2 });
  Object.assign(job.extensions[0], { amount: '0.25' });
  const fee = await x.run(['pay-rework', 'one', id]);
  assert.deepEqual([fee.out.ok, x.broadcasts.length], [false, 1], JSON.stringify(fee.out));
  Object.assign(bill, { fee: 0.0125 });
  const paid = await x.run(['pay-rework', 'one', id]);
  assert.deepEqual([paid.out.ok, paid.out.outputs.map((o) => o.amount)], [true, [0.25, 0.0125]], JSON.stringify(paid.out));
});

test('cancel, and withdraw', async (t) => {
  const x = await createCliScene(t);
  const { out } = await x.hire();
  assert.deepEqual([(await x.run(['cancel', 'one', out.jobId])).out.code, x.job(out.jobId).status], ['CANCELLED', 'cancelled']);
  const { id, job } = await x.hired();
  x.j41.dispute(id, job.seller);
  for (const more of [[], ['--without-keys']]) {
    const { out: no } = await x.run(['dispute-withdraw', 'one', id, ...more]);
    assert.deepEqual([no.ok, no.message.includes('You can complain yourself: your complaint takes its place.'), job.status], [false, true, 'disputed'], JSON.stringify(no));
  }
  const person = await x.run(['dispute-withdraw', 'one', id, '--yes'], { typed: '' });
  assert.match(person.stdout + person.stderr, /The seller made this complaint, so you can't take it back\. You can complain yourself/);
  await x.run(['dispute', 'one', id, '--reason', 'No.']);
  assert.deepEqual([(await x.run(['dispute-withdraw', 'one', id])).out.code, job.status], ['WITHDRAWN', 'resolved_rejected']);
  assert.equal((await x.run(['end-session', 'one', id, '--reason', 'Enough.'])).out.code, 'HIRE_NOT_NOW');
});

test('the folder of the hire is lost: nothing is paid, each command says so, and what needs no words can still be done', async (t) => {
  const x = await createCliScene(t);
  const { id, job } = await x.hired();
  await x.worker.desk.deliver({ text: 'Here.' });
  fs.rmSync(path.join(x.agentDir, 'sealed-hires'), { recursive: true });
  const code = async (...args) => (await x.run(args)).out.code;
  assert.equal(await code('job-chat', 'one', id, '--message', 'Hello?'), 'HIRE_FOLDER_NONE');
  assert.equal(await code('artifacts', 'one', id, '--out', path.join(x.root, 'o')), 'HIRE_FOLDER_NONE');
  const refused = await x.run(['complete', 'one', id]);
  assert.equal(refused.out.code, 'HIRE_FOLDER_NONE');
  assert.match(refused.out.message, /--without-keys/);
  const looked = await x.run(['inspect', 'one', id]);
  assert.deepEqual([looked.out.sealed, looked.out.why, looked.out.state], [true, 'HIRE_FOLDER_NONE', undefined], JSON.stringify(looked.out));
  assert.equal(job.status, 'delivered');
  const done = await x.run(['complete', 'one', id, '--without-keys']);
  assert.deepEqual([done.out.status, done.out.sealed], ['completed', true], JSON.stringify(done));
  assert.equal(job.status, 'completed');

  const { out } = await x.hire();
  await x.program.poll();
  fs.rmSync(path.join(x.agentDir, 'sealed-hires'), { recursive: true });
  const before = x.broadcasts.length;
  assert.deepEqual([await code('pay', 'one', out.jobId), x.broadcasts.length], ['HIRE_FOLDER_NONE', before]);
});
