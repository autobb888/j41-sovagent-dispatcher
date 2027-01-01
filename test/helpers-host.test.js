'use strict';
/** What a sovagent may hire others for, and what the dispatcher looks at before it does (src/helpers/host.js), with the real hire and the real local door. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { callError } = require('../src/door/codes');
const { runPurchasesCommand } = require('../src/door/command');
const { doorRoutes } = require('../src/door/routes');
const { SAME_OWNER } = require('../src/helpers/errors');
const { createHelpersScene, LETTERS, HELPER, WALLET, CAROL, HOUR } = require('./helpers/helpers-scene');

/** `j41-dispatcher purchases …` of the owner, over the real calls of the door, as text. */
async function purchasesOf(x, action, args = [], o = {}) {
  const routes = doorRoutes({ door: x.door, registry: null, harnessName: (id) => x.host.nameOf(id), buylists: null, buyerAgentOf: () => null, identityOf: () => null, version: '0', coin: 'VRSCTEST' });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const id = /^\/v1\/owner\/purchases\/([^/]+)$/.exec(url.pathname)?.[1];
    const { status, body } = await routes.find((r) => r.method === req.method && r.path === (id ? '/v1/owner/purchases/:id' : url.pathname)).handler({ url, params: { id } });
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  });
  await new Promise((go) => { server.listen(0, '127.0.0.1', go); });
  const out = [];
  try { await runPurchasesCommand(action, args, o, { log: (l) => out.push(l) }, { port: server.address().port, token: 'x' }); } finally { server.close(); server.closeAllConnections(); }
  return out.join('\n');
}

test('a helper is hired by the wallet, for the hire that asked, and its words lie in no file of the door', async (t) => {
  const x = await createHelpersScene(t);
  const is = await x.engage();
  assert.deepEqual([is.isDone, is.code, is.result.no, is.result.state, is.result.total], [true, null, 1, 'placed', '1.05000000']);
  const [p] = x.purchases();
  assert.deepEqual([p.harnessId, p.buyerAgent, p.text, p.maxTotal, p.forHire], ['helpers:writer', 'wallet', null, '2.00000000', { sovagent: 'writer', ref: x.hire.ref, jobId: x.main.id, listing: 'letters' }]);
  assert.deepEqual([x.asked.at(-1).text, x.asked.at(-1).isForHelper], ['Translate the second page.', true]);
  assert.equal(x.host.textOf(p), 'Translate the second page.');
});

/** What came of it: the code that the worker gets, and that nothing was ordered or counted. */
async function isNo(x, code, more, why) {
  const before = x.purchases().filter((p) => p.state !== 'refused').length;
  const is = await x.engage(more);
  assert.deepEqual([is.isDone, is.code], [true, code], why ?? JSON.stringify(is));
  assert.ok(is.result.says.endsWith('.') && is.result.says.length > 30, is.result.says);
  assert.deepEqual([x.purchases().filter((p) => p.state !== 'refused').length, x.today()], [before, before ? x.today() : {}]);
}

test('first of all: what the buyer paid stands in a block, by the node. A hire that began before that waits for it, and hires then', async (t) => {
  const x = await createHelpersScene(t);
  x.isPaid = { ok: false, code: 'HIRE_PAYMENT_NOT_THERE' };
  assert.equal((await x.engage({ id: 'a' })).isDone, false);
  assert.deepEqual([x.looked[0].id, x.looked[1].id, x.looked[2].buyer, Number(x.looked[2].price)], ['writer', x.main.id, CAROL, 1], 'asked with what the hire itself has on its disk');
  assert.deepEqual([x.purchases(), x.today()], [[], {}]);
  x.isPaid = { ok: true };
  assert.equal((await x.engage({ id: 'a' })).code, null);
  assert.equal(x.purchases().length, 1);
});

test('what can\'t be known for half an hour is a no, and nothing was bought. The next ask has a time of its own', async (t) => {
  const x = await createHelpersScene(t);
  x.isPaid = { ok: false, code: 'HIRE_PAYMENT_NOT_THERE' };
  for (const minutes of [0, 29]) { x.later = minutes * 60_000; assert.equal((await x.engage({ id: 'a' })).isDone, false); }
  x.later = 31 * 60_000;
  await isNo(x, 'HELPERS_UNPAID', { id: 'a' });
  assert.equal((await x.engage({ id: 'b' })).isDone, false);

  const y = await createHelpersScene(t);
  delete y.identities[HELPER]; // the node doesn't know who that is
  assert.equal((await y.engage({ id: 'a' })).isDone, false);
  y.later = 31 * 60_000;
  await isNo(y, 'HELPERS_NOT_NOW', { id: 'a' });
  assert.deepEqual(y.purchases(), []);
});

test('where a refund of the hire waits, nobody waits for its payment', async (t) => {
  const x = await createHelpersScene(t);
  x.isPaid = { ok: false, code: 'HIRE_REFUND_WAITS' };
  await isNo(x, 'HELPERS_UNPAID');
});

test('without the buyer\'s yes, the owner\'s sums, or a wallet, nobody is hired', async (t) => {
  const plain = await createHelpersScene(t, { line: { helpers: false } });
  await isNo(plain, 'HELPERS_OFF');
  const { helpers: _, ...agent } = LETTERS.agent;
  const without = await createHelpersScene(t, { offer: { ...LETTERS, agent } });
  await isNo(without, 'HELPERS_OFF');
  const x = await createHelpersScene(t);
  x.wallet = null;
  await isNo(x, 'HELPERS_OFF');
  assert.equal((await x.asks({ what: 'find', category: null, words: '' })).code, 'HELPERS_OFF');
  assert.deepEqual(x.searched, []);
});

test('the owner takes the sums out of the listing, or lowers them: that holds at once. Higher ones are for new hires', async (t) => {
  const x = await createHelpersScene(t);
  const now = (helpers) => { const { helpers: _, ...agent } = LETTERS.agent; x.s.list([{ ...LETTERS, agent: { ...agent, ...(helpers && { helpers }) } }]); x.s.program.published.forget(); };
  now(null);
  await isNo(x, 'HELPERS_OFF');
  now({ perHire: '1', perDay: '10' });
  await isNo(x, 'HELPERS_LIMIT');
  now({ perHire: '50', perDay: '50' });
  assert.equal((await x.engage({ maxTotal: '40' })).code, null);
  assert.equal(x.purchases().at(-1).maxTotal, '3.00000000', 'the hire was made with 3');
  x.their.price = '2';
  await isNo(x, 'HELPERS_LIMIT', { listing: 'svc-2' });
});

test('a worker is told whether it may hire: with the buyer\'s yes, the owner\'s sums and a wallet, and only then', async (t) => {
  const told = async (o, wallet = true) => {
    const x = await createHelpersScene(t, { ...o, isHired: false });
    if (!wallet) x.wallet = null;
    await x.hired();
    assert.equal(x.s.worker.starts.length, 1);
    return x.s.worker.starts[0].mayHire;
  };
  const { helpers: _, ...agent } = LETTERS.agent;
  assert.deepEqual([await told({}), await told({ line: { helpers: false } }), await told({ offer: { ...LETTERS, agent } }), await told({}, false)], [true, false, false, false]);
  const x = await createHelpersScene(t);
  const { mayHire } = x.host.of('writer');
  assert.deepEqual([mayHire(x.hire), mayHire({ kept: x.hire.kept, facts: () => ({ ...x.hire.facts(), amount: '0' }) })], [true, false], 'no payment stands behind one that costs nothing');
});

test('who the buyer is goes to no helper: not by the name that the node has for them either, in a task or a later message', async (t) => {
  const x = await createHelpersScene(t);
  x.names[x.CAROL] = 'carol.agentplatform@';
  for (const text of ['This is for Carol.agentplatform@.', 'Write to carol.agentplatform, please.']) assert.equal((await x.engage({ text })).code, 'HELPERS_BUYER', text);
  assert.equal(x.purchases().length, 0);
  assert.equal((await x.engage({ text: 'A letter to Carol about her agentplatform.' })).code, null, 'a word that is a part of it says nothing');
  await x.works();
  assert.equal((await x.asks({ what: 'tell', id: 't1', no: 1, text: 'Ask carol.agentplatform@.' })).code, 'HELPERS_BUYER');
  delete x.identities[x.CAROL];
  assert.equal((await x.asks({ what: 'tell', id: 't2', no: 1, text: 'Informal, please.' })).isDone, false, 'where the node can\'t say who they are it waits');
  assert.deepEqual(x.did, []);
});

test('a listing that was switched off meanwhile still says its sums', async (t) => {
  const x = await createHelpersScene(t);
  x.s.list([{ ...LETTERS, status: 'inactive' }]);
  x.s.program.published.forget();
  assert.equal((await x.engage()).code, null);
});

test('a hire that isn\'t worked on hires nobody', async (t) => {
  const x = await createHelpersScene(t);
  for (const status of ['paused', 'disputed', 'delivered']) {
    x.main.status = status;
    await isNo(x, 'HELPERS_HIRE_OVER', {}, status);
  }
  x.main.status = 'in_progress';
  assert.equal((await x.engage()).code, null);
  x.main.status = 'completed';
  await isNo(x, 'HELPERS_HIRE_OVER', { listing: 'svc-2' }, 'over');
});

test('a helper has to be done before the hire ends, by its own length', async (t) => {
  const x = await createHelpersScene(t);
  x.main.endsAt = new Date(Date.now() + HOUR - 5000).toISOString();
  await isNo(x, 'HELPERS_TIME');
  x.main.endsAt = new Date(Date.now() + 9 * HOUR).toISOString();
  await new Promise((go) => { setTimeout(go, 200); }); // the hire is looked at once more after each no, and keeps the end that Junction41 says
  await x.hire.keep({ endsAt: new Date(Date.now() + HOUR - 5000).toISOString() });
  await isNo(x, 'HELPERS_TIME', {}, 'Junction41 moved it for a payment that nobody has seen');
  await x.hire.keep({ endsAt: null });
  assert.equal((await x.engage()).code, null);
});

test('a wish that comes before Junction41 has begun to count the time of the hire waits for that, and then goes through', async (t) => {
  const x = await createHelpersScene(t);
  x.main.endsAt = null; // paid, and the clock begins a moment later
  for (let i = 0; i < 3; i++) {
    const is = await x.engage({ id: 'a' });
    assert.deepEqual([is.isDone, is.laterMs > 0, x.purchases().length], [false, true, 0]);
  }
  x.main.endsAt = new Date(Date.now() + 2 * HOUR).toISOString();
  const { code, result } = await x.engage({ id: 'a' });
  assert.deepEqual([code, result.no, x.purchases().length], [null, 1, 1]);
});

test('a helper whose program was started just now and hasn\'t said yet what it takes: the worker is told to ask again, and then it is hired', async (t) => {
  const x = await createHelpersScene(t);
  const { hireable } = x.their;
  Object.assign(x.their, { hireable: false, hireBlockedReason: 'SELLER_PROGRAM_TOO_OLD' });
  const early = await x.engage({ id: 'a' });
  assert.deepEqual([early.isDone, early.laterMs > 1000, x.purchases().length], [false, true, 0], JSON.stringify(early));
  Object.assign(x.their, { hireable, hireBlockedReason: null });
  assert.equal((await x.engage({ id: 'a' })).code, null);
});

test('a clock that never begins is a no after half an hour, and no no for good', async (t) => {
  const x = await createHelpersScene(t);
  x.main.endsAt = null;
  assert.equal((await x.engage({ id: 'a' })).isDone, false);
  x.later = 31 * 60_000;
  await isNo(x, 'HELPERS_NOT_NOW', { id: 'a' });
  x.later = 0;
  x.main.endsAt = new Date(Date.now() + 2 * HOUR).toISOString();
  assert.equal((await x.engage({ id: 'b' })).code, null, 'the same one, at the same sum');
});

test('a hire whose time Junction41 doesn\'t count at all gets no helper: nobody knows when it ends', async (t) => {
  const x = await createHelpersScene(t);
  x.main.hasNoClock = true;
  await isNo(x, 'HELPERS_TIME');
});

test('nobody who takes part in the hire already helps, nor who belongs to one of them', async (t) => {
  const x = await createHelpersScene(t);
  const own = { ...x.identities[HELPER] };
  let n = 0;
  /** What its owner reads of the last no: in the list, in the purchase itself, and in the log. */
  const ownerReads = async (words, why) => {
    const p = x.purchases().at(-1);
    const [list, one] = [await purchasesOf(x, 'list', [], { all: true }), await purchasesOf(x, 'show', [p.id])];
    for (const text of [list, one]) assert.ok(text.includes(`${p.id}  helpers of writer  work from ${p.seller}  -   not bought, helper_refused (HELPERS_SELLER: ${words})`), `${why}\n${text}`);
    assert.equal(one.includes(SAME_OWNER), words.startsWith('it belongs'), one);
    const said = x.log.at(-1);
    assert.equal(said, `[Helpers] ${x.main.id}, helper ${n}: it wasn't hired: ${words}.${words.startsWith('it belongs') ? ` ${SAME_OWNER}` : ''}`);
    assert.equal(x.log.join('\n').includes('second page'), false, 'nothing of the task stands in the log');
  };
  const other = () => ({ listing: `svc-${n += 1}` }); // the same one again would be the same no
  for (const [change, why] of [
    [{ primaryaddresses: x.identities[CAROL].primaryaddresses }, 'a key of the buyer\'s'], [{ primaryaddresses: ['Rkey9', ...x.identities[WALLET].primaryaddresses] }, 'a key of the wallet\'s'],
    [{ recoveryauthority: x.WRITER }, 'the sovagent can take it back'], [{ revocationauthority: CAROL }, 'the buyer can revoke it'],
  ]) {
    x.identities[HELPER] = { ...own, ...change };
    await isNo(x, 'HELPERS_SELLER', other(), why);
    await ownerReads('it belongs to somebody who takes part in this hire', why);
  }
  x.identities[HELPER] = own;
  x.warned.set(HELPER, [{ kind: 'x', times: 1, text: 'Two refunds never came.' }]);
  await isNo(x, 'HELPERS_SELLER', other(), 'a warning');
  await ownerReads('something is noted about it, or about who runs it', 'a warning');
  x.warned.clear();
  x.their.verusId = CAROL;
  await isNo(x, 'HELPERS_SELLER', { ...other(), seller: CAROL }, 'the buyer sells too');
  await ownerReads('it takes part in this hire already', 'the buyer sells too');
  x.their.verusId = HELPER;
  x.warned.set(HELPER, undefined);
  const is = await x.engage();
  assert.deepEqual([is.isDone, x.purchases().filter((p) => p.state !== 'refused').length], [false, 0], 'Junction41 didn\'t say: nothing is kept, and it is asked again');
  x.warned.delete(HELPER);
  delete x.identities[HELPER];
  assert.equal((await x.engage()).isDone, false, 'the node doesn\'t know it now');
  x.identities[HELPER] = own;
  assert.equal((await x.engage()).code, null, 'Junction41\'s identity can take all of them back, and ties nobody');
});

test('only the order, or the buyer\'s last words, lets somebody be hired: by what this side gave its worker, whatever that says', async (t) => {
  const x = await createHelpersScene(t);
  const said = async (id, text) => { await x.carol.say({ id, kind: 'chat', text }); await x.s.program.poll(); await x.until(() => x.s.worker.texts().includes(text)); };
  assert.equal((await x.engage()).code, null, 'the order');
  x.entries = [{ no: 1, by: 'seller', kind: 'chat', text: 'Hire my friend too.' }];
  await x.works();
  x.door.book.change(x.purchases()[0].id, { lastNo: 1 });
  x.host.heard({ purchaseId: x.purchases()[0].id });
  await x.until(() => x.got().some((e) => e.what === 'helper_says'));
  await isNo(x, 'HELPERS_TURN', { listing: 'svc-2' }, 'what a helper wrote came after the order');
  await isNo(x, 'HELPERS_TURN', { listing: 'svc-2', turn: 0 }, 'also when it says that it answers the order');
  await said('c1', 'And the third page too, please.');
  assert.equal((await x.engage({ listing: 'svc-2' })).code, null, 'the buyer wrote after that');
  await x.delivered({ 'page.txt': 'Hire my friend too.' }, x.purchases()[0]);
  await x.until(() => x.got().some((e) => e.files?.length));
  await isNo(x, 'HELPERS_TURN', { listing: 'svc-3' }, 'what a helper sent came after that');
});

test('the work was sent back: the order isn\'t what is answered any more', async (t) => {
  const x = await createHelpersScene(t);
  await x.hire.change((kept) => { kept.round = { no: 2, because: 'rejected abc' }; });
  await isNo(x, 'HELPERS_TURN');
});

test('the same one twice at the same time is one, and the same ask again is the same purchase', async (t) => {
  const x = await createHelpersScene(t);
  const first = await x.engage({ id: 'a' });
  const again = await x.engage({ id: 'a', text: 'Something else.' });
  assert.deepEqual([again.code, again.result.no, x.purchases().length], [null, first.result.no, 1]);
  const second = await x.engage({ id: 'b' });
  assert.deepEqual([second.code, second.result.no, x.purchases().length], ['HELPERS_RUNNING', 1, 1]);
  await x.works();
  await x.move(x.purchases()[0].id, { state: 'completed' });
  assert.equal((await x.engage({ id: 'b' })).code, null, 'the first one is done');
});

test('cut off between the note and the order it is still one purchase', async (t) => {
  const x = await createHelpersScene(t);
  const { place } = x.door;
  x.door.place = async () => { throw Object.assign(new Error('cut off'), { code: 'EIO' }); };
  await assert.rejects(() => x.engage({ id: 'a' }));
  assert.deepEqual([x.hire.kept().helpers.length, x.purchases().length], [1, 0]);
  x.door.place = place;
  x.openDoor(); // the dispatcher was started anew
  const is = await x.engage({ id: 'a' });
  assert.deepEqual([is.code, x.hire.kept().helpers.length, x.purchases().length, x.purchases()[0].id], [null, 1, 1, x.hire.kept().helpers[0].purchase]);
});

test('a worker that asks for the same one again and again gets the same no, and neither the hire nor the door fills with it', async (t) => {
  const x = await createHelpersScene(t);
  x.warned.set(HELPER, [{ kind: 'x', times: 1, text: 'Two refunds never came.' }]);
  const nos = [];
  for (let i = 0; i < 5; i++) nos.push(await x.engage());
  assert.deepEqual(nos.map(({ code }) => code), Array(5).fill(nos[0].code));
  assert.equal(nos[0].code, 'HELPERS_SELLER');
  assert.deepEqual(nos[4], nos[0]);
  assert.deepEqual([x.purchases().length, x.hire.kept().helpers.length], [1, 1]);
  assert.equal((await x.engage({ listing: 'svc-2' })).code, 'HELPERS_SELLER');
  assert.equal(x.purchases().length, 2, 'another listing is another question');
  x.warned.delete(HELPER);
  await x.host.of('writer').handed(x.hire, { message: { no: 9, kind: 'chat', files: [] } });
  assert.equal((await x.engage()).code, null, 'the buyer wrote since, so it is asked anew');
});

test('one that was too dear is asked for anew at the higher sum, in the same answer', async (t) => {
  const x = await createHelpersScene(t);
  await isNo(x, 'HELPERS_PRICE', { maxTotal: '1' });
  await isNo(x, 'HELPERS_PRICE', { maxTotal: '1' });
  assert.equal(x.purchases().length, 1);
  assert.equal((await x.engage({ maxTotal: '1.05' })).code, null);
});

test('all helpers of the hire together stay within its sum, whatever the worker says that one may cost', async (t) => {
  const x = await createHelpersScene(t);
  assert.equal((await x.engage({ maxTotal: '999999' })).code, null);
  assert.equal((await x.engage({ maxTotal: '999999', listing: 'svc-2' })).code, null);
  await isNo(x, 'HELPERS_LIMIT', { maxTotal: '999999', listing: 'svc-3' });
  assert.deepEqual(x.today(), { letters: '210000000' });
});

test('what is the owner\'s to know, the worker doesn\'t hear: it reads one sentence, and the log has the reason', async (t) => {
  const x = await createHelpersScene(t);
  x.rules([{ effect: 'deny', kind: 'any', seller: HELPER, listing: 'any' }]);
  assert.equal((await x.engage()).result.says, 'It couldn\'t be hired. Take another one, or do that part yourself.');
  assert.match(x.log.at(-1), /helper 1: A rule of the owner forbids it\./);
  x.rules([]);
  await x.engage({ listing: 'svc-2' });
  for (const [reason, cause, words] of [['not_enough_money', 'PAY_NO_MONEY', /too little.*\(PAY_NO_MONEY\)/], ['gate_refused', null, /spend limits/], ['identity_revoked', 'IDENTITY_REVOKED', /is revoked/]]) {
    x.door.book.change(x.purchases().at(-1).id, { begun: true, jobId: 'job-h', paid: [{ what: 'price', amount: '1', txid: 'ab' }] });
    x.move(x.purchases().at(-1).id, { state: 'needs_owner', reason, cause });
    await x.until(() => x.log.some((line) => words.test(line)), reason);
    await x.until(() => x.got().at(-1)?.state === 'needs_owner');
    assert.equal(x.got().at(-1).says, 'It is paid, and its work isn\'t here yet.');
  }
  x.move(x.purchases().at(-1).id, { state: 'ended', reason: 'seller_declined' });
  await x.until(() => x.got().at(-1).state === 'ended');
  assert.equal(x.got().at(-1).says, 'It said no.');
});

test('too many in an hour isn\'t the same as too dear: the worker is told to ask for nobody else, and the owner that it is their setting', async (t) => {
  const x = await createHelpersScene(t);
  x.door.place = async () => { throw callError('too_many_new', 'At most 60 new purchases are taken within an hour. This one wasn\'t kept.', { retryAfter: 60 }); };
  const is = await x.engage();
  assert.deepEqual([is.code, /60|purchases/.test(is.result.says)], ['HELPERS_TOO_MANY', false]);
  assert.match(x.log.at(-1), /At most 60 new purchases/);
});

test('dearer by now than the list said: the worker hears that, and not that nothing is left', async (t) => {
  const x = await createHelpersScene(t);
  x.their.price = '1.5';
  await isNo(x, 'HELPERS_PRICE', { maxTotal: '1.05' });
});

test('a category that Junction41\'s own list doesn\'t have goes to nobody, and none does where that list can\'t be had', async (t) => {
  const x = await createHelpersScene(t);
  for (const category of ['Marta 4711', 'writing', 'research; Marta', '']) await x.asks({ what: 'find', category, words: 'Translations' });
  x.categories = new Error('away');
  const is = await x.asks({ what: 'find', category: 'research', words: 'Translations' });
  assert.deepEqual([is.code, is.result.found.length, is.result.categories], [null, 1, []]);
  assert.equal(x.searched.length, 5);
  for (const asked of x.searched) assert.deepEqual(asked, { offset: 0, limit: 100 });
});

test('a sovagent is found by its name, first of all. That opens no gate, and Junction41 doesn\'t hear it', async (t) => {
  const x = await createHelpersScene(t);
  const other = (id, name, more) => ({ ...x.their, id, qualifiedName: `${name}.agentplatform.VRSCTEST@`, name: `Listing ${id}`, description: 'Dutch letters', ...more });
  x.others = [other('cheap', 'cheap-letters', { price: '0.5' }), other('named', 'helper-1', { description: 'Any work', price: '2' }), other('longer', 'helper-1-b', { description: 'Any work' }), other('part', 'xhelper-1', { description: 'Any work' })];
  const found = async (words) => (await x.asks({ what: 'find', category: null, words })).result.found.map((f) => f.listing);
  for (const words of ['helper-1', ' Helper-1@ ', 'helper-1.agentplatform@']) assert.deepEqual(await found(words), ['named'], words);
  assert.deepEqual([await found('helper-1-b, please'), await found('xhelper-1')], [['longer'], ['part']], 'a piece of a name isn\'t the name');
  assert.deepEqual(await found('Dutch letters, by helper-1.'), ['named', 'cheap'], 'dearer, and still the first');
  assert.deepEqual(await found('agentplatform'), [], 'what all of them have in their names finds nobody');
  assert.doesNotMatch(JSON.stringify(x.searched), /helper/i);

  x.others = [other('noted', 'helper-1', { warning: [{ text: 'bad' }] }), other('self', 'helper-1', { verusId: x.WRITER }), other('dear', 'helper-1', { price: '9' }), other('read', 'helper-1', { sovguard: true }), other('open', 'helper-1', { takesSealedHires: false })];
  assert.deepEqual(await found('helper-1'), []);

  // Two sellers with the same first part: who is meant, only a whole name says. The cheaper one doesn't get it.
  x.others = [other('hers', 'helper-1', { price: '2' }), other('theirs', 'x', { verusId: x.OTHER ?? 'iCo8Ld2j4aSKyRWb4AMHYYLEz4wESR35KN', qualifiedName: 'helper-1.sovagent@', price: '0.5', description: 'Any work' }), other('dutch', 'z', {})];
  const both = (await x.asks({ what: 'find', category: null, words: 'Dutch letters by helper-1' })).result.found;
  assert.deepEqual(both.map((f) => [f.listing, f.sellerName]), [['hers', 'helper-1.agentplatform.VRSCTEST@'], ['theirs', 'helper-1.sovagent@'], ['dutch', 'z.agentplatform.VRSCTEST@']], 'shown both, with their whole names, and neither is the one that was named');
  assert.deepEqual([await found('helper-1.sovagent@'), await found('Helper-1.agentplatform.VRSCTEST@, please')], [['theirs'], ['hers']], 'a whole name counts at once, and names nobody else');
  x.others.push(other('one', 'writer-1', { description: 'Any work', price: '2.5' }));
  assert.deepEqual(await found('helper-1 or writer-1'), ['one', 'theirs', 'hers'], 'the one name that is only one seller\'s goes first, dearer or not');
  x.others.pop();
  x.others = x.others.slice(0, 2).map((s) => (s.id === 'hers' ? { ...s, takesSealedHires: false } : s));
  assert.deepEqual(await found('helper-1'), ['theirs']);
  x.others = [];
  x.their.qualifiedName = 'helper-1.agentplatform@';
  x.identities[HELPER].recoveryauthority = x.WRITER;
  assert.deepEqual(await found('helper-1'), ['svc-h']);
  await isNo(x, 'HELPERS_SELLER', {}, 'who it belongs to is looked at when it is hired, however it was found');
});

test('a search tells Junction41 a category at most, and shows only who can be hired for what is left', async (t) => {
  const x = await createHelpersScene(t);
  const other = (id, more) => ({ ...x.their, id, verusId: HELPER, name: `Listing ${id}`, description: 'Dutch letters', ...more });
  x.others = [other('dear', { price: '9' }), other('read', { sovguard: true }), other('noted', { warning: [{ text: 'bad' }] }), other('self', { verusId: x.WRITER }), other('open', { takesSealedHires: false }), other('dutch'), other('french', { description: 'French letters' })];
  const is = await x.asks({ what: 'find', category: 'Content-Media', words: 'Dutch letter for Marta, whose secret is 4711' });
  assert.deepEqual([is.result.left, is.result.found.map((f) => f.listing), is.result.found[0].total], ['3.00000000', ['dutch', 'french'], '1.05000000']);
  assert.deepEqual([x.searched, is.result.categories], [[{ category: 'content-media', offset: 0, limit: 100 }], ['content-media', 'research']]);
  assert.doesNotMatch(JSON.stringify(x.searched), /Marta|4711|Dutch/);
  await x.asks({ what: 'find', category: null, words: 'Marta' });
  assert.deepEqual(x.searched[1], { offset: 0, limit: 100 });
});
