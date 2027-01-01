'use strict';
/**
 * A program rents a computer and hires a model through the local door: ordered sealed, paid, and then the way in, which is asked anew each time and is never kept in the purchase. What
 * opens it stands in the files alone, because the rest is shown to an AI.
 */
process.env.NODE_ENV = 'test';
require('./helpers/own-home');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { purchaseOf } = require('../src/door/routes');
const { createDoorScene } = require('./helpers/door-scene');
const { accessOf } = require('../src/door/access');
const { createComputerScene } = require('./helpers/sealed-computer-scene');
const { createModelScene } = require('./helpers/sealed-model-scene');
const { createWayCli, BUYER, SELLER } = require('./helpers/sealed-way-cli');
const { holdsForms } = require('./helpers/way-in-forms');

async function open(t, make, kind, o) {
  const x = await createDoorScene(t, { world: (it, more) => createWayCli(it, () => make(it, o), { ...more, kind }) });
  x.delivers = null;
  const { wish } = x;
  x.wish = (key, more = {}) => ({ ...wish(key, { text: undefined, kind }), ...more });
  x.buy = (key, more) => x.call('POST /v1/harness/purchases', x.wish(key, more));
  await x.open();
  return x;
}
const access = (x, id) => x.call(`GET /v1/harness/purchases/${id}/access`);
const accept = (x, id, body) => x.call(`POST /v1/harness/purchases/${id}/accept`, body);
/** Accepted like work it isn't over: the program reads what that would do, and nothing went to Junction41. */
async function staysOn(x, id) {
  const { status } = x.job((await x.get(id)).jobId);
  for (const body of [undefined, {}, { endNow: false }]) {
    const no = await accept(x, id, body);
    assert.deepEqual([no.status, no.code, no.body.cause], [409, 'wrong_state', 'still_rented'], JSON.stringify(no.body));
    assert.match(no.body.error, /^That ends it at once, and what is left of its time or its tokens isn't paid back\. If nobody needs it any more, send `endNow`\. Nothing has to be accepted for it\b/);
  }
  for (const endNow of ['true', 1, null]) assert.deepEqual([(await accept(x, id, { endNow })).code], ['bad_request'], String(endNow));
  const p = await x.get(id);
  assert.deepEqual([p.state, x.job(p.jobId).status, (await access(x, id)).status], ['delivered', status, 200]);
}
/** Everything that this purchase is kept as, and everything that Junction41 has. */
const kept = (x) => fs.readdirSync(path.join(x.dir, 'purchases'), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => fs.readFileSync(path.join(e.parentPath, e.name), 'utf8')).join('\n');

test('a program sees what it can buy here, and which words of the way in its seller wrote', async (t) => {
  const x = await open(t, createComputerScene, 'compute');
  const about = await x.does('GET /v1/harness/about');
  assert.deepEqual(about.kinds, ['agent', 'data', 'skill', 'compute', 'model']);
  assert.ok(about.sellersWords.access.includes('models'));
  assert.equal(about.door, 1);
});

test('a computer whose seller is away: the program hears what Junction41 says of that, and when to ask again', async () => {
  const buyer = { wayIn: async () => { throw Object.assign(new Error('The seller\'s program isn\'t connected: for 6 minutes.'), { statusCode: 409, code: 'COMPUTE_EDGE_SELLER_AWAY' }); } };
  await assert.rejects(accessOf({ buyer, hire: { kind: 'computer' } }), { status: 409, code: 'wrong_state', message: 'The seller\'s program isn\'t connected: for 6 minutes.', more: { cause: 'COMPUTE_EDGE_SELLER_AWAY', retryAfter: 30 } });
});

test('a computer behind the relay: the program reads that, because one connection at a time goes through there', async () => {
  const way = { command: 'ssh …', host: 'h', port: 1, user: 'renter', fingerprint: 'f', keyFile: { name: 'a', text: 'x' }, hostFile: { name: 'b', text: 'y' } };
  for (const isRelayed of [true, false]) {
    const is = await accessOf({ buyer: { wayIn: async () => ({ ...way, isRelayed }) }, hire: { kind: 'computer' } });
    assert.equal(is.relay, isRelayed);
  }
});

test('a computer: what it costs and who can read it, then ordered and paid. Its way in is a command and two files, until the program is done with it', async (t) => {
  const x = await open(t, createComputerScene, 'compute');
  const { kind, seller, listingId } = x.wish('a');
  const price = await x.does('POST /v1/harness/purchases/price', { kind, seller, listingId });
  assert.deepEqual([price.price, price.sealed, price.state], ['0.50000000', true, 'placed'], JSON.stringify(price));
  assert.match(price.readers.join(' '), /No server of Junction41 can read/);
  assert.match(price.terms.lines.join(' '), /as long as the rented time runs/);

  const made = await x.does('POST /v1/harness/purchases', x.wish('a'));
  assert.deepEqual([made.kind, made.sealed, made.next], ['compute', true, ['cancel']], JSON.stringify(made));
  const early = await access(x, made.id);
  assert.deepEqual([early.status, early.code], [409, 'wrong_state']);
  const p = await x.goesTo(made.id, 'delivered');
  assert.deepEqual([p.next, p.files], [['access', 'accept', 'dispute', 'messages'], []]);

  const is = await access(x, p.id);
  assert.equal(is.status, 200, JSON.stringify(is.body));
  const { how, command, host, port, user, fingerprint, files, ...rest } = is.data;
  assert.deepEqual([how, typeof host, typeof port, typeof user, files.length, rest], ['ssh', 'string', 'number', 'string', 2, { relay: false }]);
  holdsForms(is.data);
  assert.match(command, /^ssh -F none /);
  assert.match(fingerprint, /^SHA256:/);
  for (const { name } of files) { assert.match(name, /^\w[\w.-]{0,99}$/); assert.ok(command.includes(name), `${command}: ${name}`); }
  const secret = files.find((f) => f.text.includes('PRIVATE KEY')).text.split('\n')[1];
  assert.ok(!JSON.stringify({ ...is.data, files: null }).includes(secret), 'the key is only in its file');
  assert.ok(!kept(x).includes(secret) && !kept(x).includes(user), 'and nothing of the way in is kept with the purchase');
  assert.ok(!x.log.includes(secret));

  assert.equal((await x.call(`POST /v1/harness/purchases/${p.id}/send-back`, { text: 'No.' })).code, 'wrong_state');
  await staysOn(x, p.id);
  const done = await x.does(`POST /v1/harness/purchases/${p.id}/accept`, { endNow: true });
  assert.equal(done.state, 'completed');
  assert.equal((await access(x, p.id)).code, 'wrong_state');
});

test('a computer that is gone before its time: its program reads that it doesn\'t come back and what it can do, and isn\'t told to ask again', async (t) => {
  const x = await open(t, createComputerScene, 'compute');
  const { id } = await x.does('POST /v1/harness/purchases', x.wish('a'));
  const p = await x.goesTo(id, 'delivered');
  assert.equal((await access(x, id)).status, 200);
  await x.s.breaks({ job: x.job(p.jobId) });
  await x.goes(() => x.s.lines.some((line) => line.includes('HIRE_COMPUTER_GONE')));
  const { status, code, body } = await access(x, id);
  assert.deepEqual([status, code, body.cause, body.retryAfter], [409, 'wrong_state', 'WAY_IN_GONE', undefined], JSON.stringify(body));
  assert.match(body.error, /is gone before its time was over, and it doesn't come back\. You can ask for money back: write to its seller, or open a dispute until \d{4}-\d\d-\d\d \d\d:\d\d UTC\.?$/);
  assert.deepEqual((await x.does(`GET /v1/harness/purchases/${id}`)).next, ['access', 'accept', 'dispute', 'messages']);
});

test('a computer whose time is over is accepted like all else, and work is accepted as before, with endNow or without', async (t) => {
  const x = await open(t, createComputerScene, 'compute');
  const { id } = await x.does('POST /v1/harness/purchases', x.wish('a'));
  const p = await x.goesTo(id, 'delivered');
  x.job(p.jobId).reviewWindowExpiresAt = new Date(Date.now() - 1000).toISOString();
  assert.equal((await x.does(`POST /v1/harness/purchases/${id}/accept`)).state, 'completed');

  const work = await createDoorScene(t);
  await work.open();
  for (const [key, body] of [['a', {}], ['b', { endNow: true }]]) {
    const its = await work.does('POST /v1/harness/purchases', work.wish(key));
    await work.goesTo(its.id, 'delivered');
    assert.equal((await accept(work, its.id, { endNow: 'yes' })).code, 'bad_request');
    assert.equal((await work.does(`POST /v1/harness/purchases/${its.id}/accept`, body)).state, 'completed', key);
    work.coins += 1;
  }
});

test('more time that was paid before the end can still wait for its block after it. Until that is settled a computer isn\'t over by itself, for half an hour at most', async (t) => {
  for (const [minutes, status, isOver] of [[29, 'expired', true], [29, 'approved', false], [31, 'approved', true]]) {
    const x = await open(t, createComputerScene, 'compute');
    const { id } = await x.does('POST /v1/harness/purchases', x.wish('a'));
    const p = await x.goesTo(id, 'delivered');
    const job = x.job(p.jobId);
    job.reviewWindowExpiresAt = new Date(Date.now() - minutes * 60_000).toISOString();
    (job.extensions ??= []).push({ id: 'more-time', kind: 'extension', status, amount: 0.5, requester: job.buyerVerusId });
    const is = await accept(x, id);
    assert.deepEqual([is.data?.state ?? is.body.cause, job.status], isOver ? ['completed', 'completed'] : ['still_rented', 'delivered'], `${minutes} ${status}: ${JSON.stringify(is.body)}`);
  }
});

test('a dispute about a computer or a model that is taken back ends it there: that is said first, and only `endNow` does it. For work nothing is asked', async (t) => {
  for (const [make, kind] of [[createComputerScene, 'compute'], [createModelScene, 'model']]) {
    const x = await open(t, make, kind);
    const { id } = await x.does('POST /v1/harness/purchases', x.wish('a'));
    const p = await x.goesTo(id, 'delivered');
    await x.does(`POST /v1/harness/purchases/${id}/dispute`, { text: 'It is slow.' });
    const back = (body) => x.call(`POST /v1/harness/purchases/${id}/withdraw`, body);
    for (const body of [undefined, {}, { endNow: false }]) {
      const no = await back(body);
      assert.deepEqual([no.status, no.code, no.body.cause], [409, 'wrong_state', 'still_rented'], JSON.stringify(no.body));
      assert.match(no.body.error, /^Taking it back doesn't open it again: that ends it at once, and what is left of its time or its tokens isn't paid back\. If that is meant, send `endNow`/);
    }
    for (const endNow of ['true', 1, null]) assert.equal((await back({ endNow })).code, 'bad_request', String(endNow));
    assert.deepEqual([(await x.get(id)).state, x.job(p.jobId).status], ['disputed', 'disputed']);
    const done = await back({ endNow: true });
    assert.deepEqual([done.data?.state, done.data?.reason, x.job(p.jobId).status], ['ended', 'dispute_withdrawn', 'resolved_rejected'], JSON.stringify(done.body));
  }
  const work = await createDoorScene(t);
  await work.open();
  const its = await work.does('POST /v1/harness/purchases', work.wish('a'));
  await work.goesTo(its.id, 'delivered');
  await work.does(`POST /v1/harness/purchases/${its.id}/dispute`, { text: 'It is in German.' });
  assert.equal((await work.does(`POST /v1/harness/purchases/${its.id}/withdraw`)).state, 'ended');
});

test('a computer whose seller\'s program was started just now: again in a minute, and with the same key it is bought then', async (t) => {
  const x = await open(t, createComputerScene, 'compute');
  const { programs } = x.s.j41;
  const says = programs.get(SELLER);
  programs.set(SELLER, ['hire-1']);
  const early = await x.buy('a');
  assert.deepEqual([early.status, early.code, early.body.cause, (await x.does('GET /v1/harness/purchases')).length], [503, 'seller_busy', 'SELLER_PROGRAM_TOO_OLD', 0], JSON.stringify(early.body));
  programs.set(SELLER, says);
  const made = await x.does('POST /v1/harness/purchases', x.wish('a'));
  assert.deepEqual([made.state, made.cause], ['placed', null], JSON.stringify(made));
});

test('the owner reads what is bought: the use of a computer or of a model, and no work', async (t) => {
  const { runApprovalsCommand } = require('../src/harness-approvals');
  const { runPurchasesCommand } = require('../src/door/command');
  for (const [make, kind, words] of [[createComputerScene, 'compute', 'the use of a computer'], [createModelScene, 'model', 'the use of a model']]) {
    const x = await open(t, make, kind);
    x.rules([]);
    const { id } = await x.does('POST /v1/harness/purchases', x.wish('a'));
    const list = async (command) => { const out = []; await command('list', [], {}, { log: (l) => out.push(l) }, { port: x.at.port, token: x.at.token }); return out.join('\n'); };
    assert.match(await list(runApprovalsCommand), new RegExp(`wants to buy ${words} from`));
    assert.match(await list(runPurchasesCommand), new RegExp(`${id} .*  ${words} from`));
  }
});

test('a model: paid in advance with as much as the program says, and called at its seller\'s address with a key that stands in its file alone', async (t) => {
  const x = await open(t, createModelScene, 'model');
  const made = await x.does('POST /v1/harness/purchases', x.wish('a', { amount: '1.5', text: 'For my shop.' }));
  assert.deepEqual([made.price, made.sealed], ['1.50000000', true], JSON.stringify(made));
  const p = await x.goesTo(made.id, 'delivered');
  assert.deepEqual(p.next, ['access', 'accept', 'dispute', 'messages']);
  const is = await access(x, p.id);
  assert.equal(is.status, 200, JSON.stringify(is.body));
  assert.equal(is.headers.get('cache-control'), 'no-store');
  const { how, baseUrl, models, send, files } = is.data;
  assert.deepEqual([how, models, send], ['api', ['small'], { j41JobId: p.jobId }]);
  holdsForms(is.data);
  const key = files[0].text;
  assert.deepEqual(x.s.asked, [BUYER], 'asked for as the VerusID that the hire names');
  assert.ok(!JSON.stringify({ ...is.data, files: null }).includes(key) && !kept(x).includes(key) && !x.log.includes(key));
  const first = () => fetch(`${baseUrl}/chat/completions`, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'small', ...send, messages: [{ role: 'user', content: 'Hello' }] }) });
  let answer; // Junction41 can say that it is paid a moment before the seller's program has opened it
  await x.until(async () => { answer = await first(); return answer.status !== 409 || !answer.headers.has('retry-after'); }, () => 'it never opened');
  assert.equal(answer.status, 200, await answer.text());
  assert.equal((await x.call(`POST /v1/harness/purchases/${p.id}/send-back`, { text: 'No.' })).code, 'wrong_state');

  await staysOn(x, p.id);
  const call = () => fetch(`${baseUrl}/chat/completions`, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'small', ...send, messages: [{ role: 'user', content: 'Again.' }] }) });
  assert.equal((await call()).status, 200);

  const job = x.job(p.jobId);
  job.status = 'paused';
  assert.deepEqual([(await access(x, p.id)).code, (await access(x, p.id)).body.cause], ['wrong_state', 'paused'], 'nobody is let in there now');
  job.status = 'in_progress';
  for (const file of fs.readdirSync(path.join(x.dir, 'agents', 'one'), { recursive: true, withFileTypes: true })) if (file.isFile() && fs.readFileSync(path.join(file.parentPath, file.name), 'utf8').includes(key)) fs.rmSync(path.join(file.parentPath, file.name));
  x.s.givesKey = null;
  const none = await access(x, p.id); // the key is gone, and its seller gives no other now
  assert.deepEqual([none.status, none.code, none.body.retryAfter], [409, 'wrong_state', 30], JSON.stringify(none.body));
  assert.equal(none.body.error, 'The seller\'s program doesn\'t let anybody in just now');
  assert.equal((await x.does(`POST /v1/harness/purchases/${p.id}/accept`, { endNow: true })).state, 'completed');
});

test('a seller who offers to give a computer once more: the program\'s yes isn\'t sent, because it brings nothing, and its no lets the seller answer with money back', async (t) => {
  const x = await open(t, createComputerScene, 'compute');
  const { id } = await x.does('POST /v1/harness/purchases', x.wish('a'));
  const p = await x.goesTo(id, 'delivered');
  const job = x.job(p.jobId);
  await x.does(`POST /v1/harness/purchases/${id}/dispute`, { text: 'It is broken.' });
  await x.s.offersAgain({ job }, 0);
  x.tells('job.dispute.responded', p.jobId);
  let is;
  await x.until(async () => { is = await x.get(id); return is.asks.some((a) => a.askId === 'rework'); }, () => `the offer isn't there: ${JSON.stringify(is)} ${JSON.stringify(job.dispute)}`);
  const answer = (yes) => x.call(`POST /v1/harness/purchases/${id}/answer`, { askId: 'rework', yes });
  const yes = await answer(true);
  assert.deepEqual([yes.status, yes.code, yes.body.cause, job.status], [409, 'wrong_state', 'REWORK_RENTED', 'disputed'], JSON.stringify(yes.body));
  assert.match(yes.body.error, /Say no, and the seller can answer with money back/);
  assert.equal((await answer(false)).status, 200);
  assert.deepEqual([(await x.get(id)).state, job.dispute.action ?? 'pending'], ['disputed', 'pending']);
});

test('the catalog says what a rented listing costs at least, and whether its seller takes the order sealed', () => {
  const entry = (kind, serviceType, price, more) => purchaseOf({ kind }, { serviceType, price, currency: 'VRSCTEST', acceptedCurrencies: [], ...more }, { kinds: ['compute', 'model'], coin: 'VRSCTEST' });
  const computer = entry('compute', 'gpu-rental', 0.5, { takesSealedHires: false, takesSealedOrders: true });
  assert.deepEqual([computer.available, computer.price, computer.takesSealedHires], [true, '0.50000000', true]);
  assert.equal(entry('compute', 'gpu-rental', 0.5, { takesSealedHires: true, takesSealedOrders: false }).takesSealedHires, false);
  assert.equal(entry('model', 'api-endpoint', 0, {}).price, '0.00010000', 'a model that names no price');
  assert.equal(entry('compute', 'gpu-rental', 0, {}).available, false, 'a computer without one can\'t be rented');
});

test('a listing of another kind than the program names isn\'t bought, and nothing is ordered', async (t) => {
  const x = await open(t, createModelScene, 'model');
  for (const kind of ['compute', 'agent']) {
    const is = await x.buy(kind, { kind, text: 'Hello.' });
    assert.deepEqual([is.data?.state ?? is.code, is.data?.reason], ['refused', 'kind_not_available'], JSON.stringify(is.body));
  }
  assert.equal(x.j41.jobs.size, 0);
});

test('a call that isn\'t right is refused before anything is asked of a seller, and nothing of it is kept', async (t) => {
  const x = await open(t, createModelScene, 'model');
  for (const more of [{ amount: 2 }, { amount: '0' }, { amount: 'much' }, { text: 7 }, { amount: '0.00000001' }]) {
    const is = await x.buy('a', more);
    assert.deepEqual([is.status, is.code], [400, 'bad_request'], JSON.stringify([more, is.body]));
  }
  assert.match((await x.buy('a', { amount: '0.00000001' })).body.error, /amount is at least 1/);
  assert.equal((await x.buy('b', { kind: 'compute', amount: '1' })).code, 'bad_request');
  assert.equal(x.j41.jobs.size, 0);
});
