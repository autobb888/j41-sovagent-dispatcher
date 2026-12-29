'use strict';
/** A program hires a sovagent through the local door: the running dispatcher's own wiring, against a seller, a wallet and a Verus node. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createDoorScene, once } = require('./helpers/door-scene');
const { identityOf, LISTING } = require('./helpers/sealed-seller-scene');
const { causeOf, reasonOf } = require('../src/door/codes');
const { createWork } = require('../src/door/work');
const { door: { terms: { sellerPicks } } } = require('../src/junction41-rules');

test('from the price to the files, and accepted', async (t) => {
  const x = await createDoorScene(t);
  await x.open();
  const about = await x.call('GET /v1/harness/about');
  assert.deepEqual([about.data.door, about.data.program.name, about.data.kinds.includes('agent'), about.data.allowed[0].leftToday], [1, 'brain', true, '100.00000000']);

  const { idempotencyKey, ...body } = x.wish('a');
  const price = await x.call('POST /v1/harness/purchases/price', body);
  assert.equal(price.status, 200, `${JSON.stringify(price.body)}\n${x.log}`);
  assert.deepEqual([price.data.price, price.data.fee, price.data.total, price.data.currency, price.data.sealed, price.data.needsYes, price.data.reason, price.data.warning], ['1.00000000', '0.05000000', '1.05000000', 'VRSCTEST', true, false, null, null]);
  assert.equal(x.j41.jobs.size, 0);

  const made = await x.buy('a');
  assert.deepEqual([made.status, made.data.state], [200, 'placed'], JSON.stringify(made.body));
  const { id } = made.data;
  assert.equal((await x.buy('a')).data.id, id);
  assert.deepEqual([(await x.buy('a', { text: 'Something else' })).status, (await x.buy('a', { text: 'Something else' })).code], [409, 'idempotency_conflict']);

  const p = await x.goesTo(id, 'delivered');
  assert.deepEqual([x.j41.jobs.size, new Set(x.broadcasts).size, p.spent, p.next], [1, 1, '1.05000000', ['accept', 'send-back', 'dispute', 'messages']]);
  assert.deepEqual(p.files.map((f) => [f.no, f.name, f.size]), [[1, 'brief.txt', 11], [2, 'bijlage.csv', 8], [3, 'notice.txt', 11]]);
  assert.ok(p.reviewUntil && p.deliverySignedAt, JSON.stringify(p));
  const file = await x.call(`GET /v1/harness/purchases/${id}/files/1`);
  assert.deepEqual([file.status, file.body.toString(), file.headers.get('x-j41-sha256')], [200, 'Lieve Marta', p.files[0].sha256]);
  assert.equal((await x.call(`GET /v1/harness/purchases/${id}/files/9`)).code, 'not_found');

  const waits = x.call(`GET /v1/harness/purchases/${id}?wait=20&since=${p.version}`);
  assert.equal((await x.does(`POST /v1/harness/purchases/${id}/accept`)).state, 'completed');
  assert.ok((await waits).data.version > p.version);
  assert.equal((await x.call(`POST /v1/harness/purchases/${id}/accept`)).code, 'wrong_state');
  assert.deepEqual((await x.call('GET /v1/harness/purchases?state=open')).data, []);
  assert.equal((await x.call('GET /v1/harness/purchases')).data[0].id, id);

  // Who else is there: another program, which hears of nothing.
  const other = x.as((await x.registry.addHarness({ name: 'other' })).token);
  for (const call of [`GET /v1/harness/purchases/${id}`, `GET /v1/harness/purchases/${id}/files/1`, `POST /v1/harness/purchases/${id}/accept`, `GET /v1/harness/purchases/${id}/messages`]) {
    assert.deepEqual([(await other(call)).status, (await other(call)).code], [404, 'not_found'], call);
  }
  assert.deepEqual((await other('GET /v1/harness/purchases')).data, []);
  const own = await x.owner(`GET /v1/owner/purchases/${id}`);
  assert.deepEqual([own.data.harness.name, own.data.text], ['brain', x.wish('a').text]);
  assert.ok(!x.log.includes('Translate this') && !x.log.includes('Lieve Marta'), 'no text in what the dispatcher prints');
  assert.ok(!fs.readFileSync(path.join(x.dir, 'harness-events.jsonl'), 'utf8').includes('Translate this'));
});

test('work is only bought sealed: a seller who takes no such hires isn\'t hired, whatever an old rule says', async (t) => {
  const x = await createDoorScene(t, { isMarked: false, sellerIsOn: false });
  const file = path.join(x.dir, 'buylists.json');
  const lists = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const list of Object.values(lists.lists)) for (const rule of list) rule.readable = true; // as the version before wrote it
  fs.writeFileSync(file, JSON.stringify(lists));
  await x.open();
  const no = await x.goesTo((await x.does('POST /v1/harness/purchases', x.wish('a'))).id, 'refused');
  assert.deepEqual([no.state, no.reason, x.ordered.length], ['refused', 'not_sealed', 0]);
  assert.equal(no.cause, 'NOT_SEALED');
});

test('who still says that Junction41 may read it is hired for as everybody else: one sealed hire and no readable order, and the same key is the same purchase with and without it', async (t) => {
  const x = await createDoorScene(t);
  await x.open();
  const may = { readableBy: 'junction41' };
  const { idempotencyKey: _, ...body } = x.wish('a');
  const price = await x.does('POST /v1/harness/purchases/price', body);
  assert.deepEqual(await x.does('POST /v1/harness/purchases/price', { ...body, ...may }), price);
  assert.equal(price.sealed, true);

  const { id } = await x.does('POST /v1/harness/purchases', x.wish('a', may));
  assert.equal((await x.does('POST /v1/harness/purchases', x.wish('a'))).id, id);
  assert.equal((await x.does('POST /v1/harness/purchases', x.wish('a', may))).id, id);
  assert.equal((await x.call('POST /v1/harness/purchases', x.wish('a', { ...may, text: 'Something else' }))).code, 'idempotency_conflict');
  const p = await x.goesTo(id, 'delivered');
  assert.deepEqual([p.sealed, x.ordered.length, x.readable.length, x.j41.jobs.size, new Set(x.broadcasts).size], [true, 0, 0, 1, 1], JSON.stringify(p));

  for (const readableBy of ['x', null, true, ['junction41']]) {
    for (const at of ['POST /v1/harness/purchases/price', 'POST /v1/harness/purchases']) {
      const is = await x.call(at, at.endsWith('price') ? { ...body, readableBy } : x.wish('b', { readableBy }));
      assert.deepEqual([is.status, is.code], [400, 'bad_request'], JSON.stringify([at, readableBy, is.body]));
    }
  }
  assert.equal((await x.does('GET /v1/harness/purchases')).length, 1);
});

test('a purchase that can\'t be bought sealed says why: off here, off at Junction41, or the seller\'s key', async () => {
  const listing = { id: 'svc-1', agentId: 'i1', verusId: 'i1', serviceType: 'agent', status: 'active', price: 1, currency: 'VRSCTEST', acceptedCurrencies: [] };
  const client = { getService: async () => listing };
  const work = createWork({ tools: { openBuyer: async () => ({ agent: { client } }), coin: 'VRSCTEST', sealedAreOn: () => false } });
  assert.deepEqual(await work.offer({ kind: 'agent', seller: 'i1', listingId: 'svc-1', text: 'x' }, 'one'), { refuse: 'not_sealed', cause: 'SEALED_OFF_HERE' });
  const refused = { code: 'HIRE_ORDER_NOT_TAKEN', why: 'SEALED_HIRES_OFF' };
  assert.deepEqual([reasonOf(refused), causeOf(refused), reasonOf({ code: 'SELLER_KEY_OLD' })], ['not_sealed', 'SEALED_HIRES_OFF', 'not_sealed']);
});

test('a purchase of the version before that Junction41 can read: what was ordered goes on to its end, and its key gives it back', async (t) => {
  const x = await createDoorScene(t, { isMarked: false, sellerIsOn: false });
  const id = await x.boughtBefore('a');
  await x.open();
  const p = await x.goesTo(id, 'working');
  assert.deepEqual([p.sealed, p.spent, p.readers, x.ordered.length, x.broadcasts.length], [false, '1.05000000', ['Junction41 can read this hire'], 0, 1]);
  assert.equal(x.readable[0].payment.txid !== null, true);
  assert.equal((await x.does('POST /v1/harness/purchases', x.wish('a', { readableBy: 'junction41' }))).id, id);
  assert.equal((await x.does('POST /v1/harness/purchases', x.wish('a'))).id, id, 'also without the word that it was asked with');
});

test('one that the version before kept as `readable`, because it waited for a yes: it is given back so, and after the yes it is asked anew and bought sealed', async (t) => {
  const x = await createDoorScene(t, {});
  const id = await x.boughtBefore('a', { order: null, state: 'pending_approval', reason: 'readable', isOwners: false, todo: null, orderBy: null, expiresAt: new Date(Date.now() + 3600_000).toISOString() });
  await x.open();
  const kept = await x.get(id);
  assert.deepEqual([kept.state, kept.reason, kept.sealed], ['pending_approval', 'readable', false]);
  assert.equal((await x.owner(`POST /v1/owner/approvals/${id}/approve`)).status, 200);
  await x.until(async () => (await x.get(id)).reason === 'price_changed', () => 'it was never asked anew');
  const anew = await x.get(id);
  assert.deepEqual([anew.state, anew.sealed, x.readable.length, x.j41.jobs.size, x.broadcasts.length], ['pending_approval', true, 0, 0, 0], JSON.stringify(anew));
  assert.equal((await x.owner(`POST /v1/owner/approvals/${id}/approve`)).status, 200);
  const p = await x.goesTo(id, 'delivered');
  assert.deepEqual([p.sealed, p.reason, x.readable.length, x.j41.jobs.size], [true, null, 0, 1], JSON.stringify(p));
});

test('one that was agreed to before and not ordered yet is never ordered readable: it is looked at anew, and bought sealed or not at all', async (t) => {
  for (const isBegun of [false, true]) { // begun: its order may have left, and it isn't at Junction41
    const x = await createDoorScene(t, { rules: [] });
    await x.open();
    const { offer } = JSON.parse(fs.readFileSync(path.join(x.dir, 'purchases', `${(await x.does('POST /v1/harness/purchases', x.wish('a'))).id}.json`), 'utf8'));
    await x.shut();
    x.rules([{ ...once, id: 'r_1' }]);
    const id = await x.boughtBefore('a', {
      order: isBegun ? (key, o) => x.orderedBefore(key, { ...o, isNowhere: true }) : null, begun: isBegun, judgedAt: isBegun ? Date.now() : 0,
      isOwners: false, ruleId: 'r_1', taken: [{ ruleId: 'r_1', amount: '1.05', at: Date.now() }], offer: { ...offer, sealed: false },
    });
    await x.open();
    const p = await x.goesTo(id, 'delivered');
    assert.deepEqual([p.sealed, x.ordered.length, x.readable.length, x.j41.jobs.size, new Set(x.broadcasts).size], [true, 0, 0, 1, 1], JSON.stringify(p));
    await x.shut();
  }
  const x = await createDoorScene(t, { isMarked: false, sellerIsOn: false });
  const id = await x.boughtBefore('a', { order: null });
  await x.open();
  const p = await x.goesTo(id, 'refused', 'ended', 'needs_owner');
  assert.deepEqual([p.state, p.reason, x.ordered.length, x.broadcasts.length], ['refused', 'not_sealed', 0, 0], JSON.stringify(p));
});

test('a seller who picks who can order: the price says so, nothing is paid before their yes, and their no ends it with the reason', async (t) => {
  for (const isReadable of [false, true]) { // readable: ordered by the version before
    const x = await createDoorScene(t, isReadable ? { isMarked: false, sellerIsOn: false } : {});
    x.listing = { ...x.listing, sellerPicks: true };
    x.isTaken = false;
    x.tick = async () => {}; // the seller's program says nothing
    const before = isReadable && await x.boughtBefore('a');
    await x.open();
    if (!isReadable) assert.equal((await x.does('POST /v1/harness/purchases/price', x.wish('a'))).terms.lines.at(-1), sellerPicks);
    const id = before || (await x.does('POST /v1/harness/purchases', x.wish('a'))).id;
    let jobId = null;
    await x.until(async () => { ({ jobId } = await x.get(id)); return jobId && (!isReadable || x.hits.includes(`GET /v1/agents/${x.SELLER}`)); }, () => 'it was never ordered');
    assert.deepEqual([(await x.get(id)).state, x.broadcasts.length], ['placed', 0]);
    const job = isReadable ? x.readable[0] : x.job(jobId);
    Object.assign(job, { status: 'cancelled', declined: { reason: 'invite_only', message: 'The seller picks who can order this, and didn\'t say yes to you.', note: null } });
    x.tells('job.cancelled', jobId);
    const p = await x.goesTo(id, 'refused', 'ended', 'needs_owner');
    assert.deepEqual([p.state, p.reason, p.cause, p.spent, x.broadcasts.length], ['refused', 'seller_declined', 'invite_only', '0.00000000', 0], JSON.stringify(p));
    await x.shut();
  }
});

test('the seller says no to one that is paid: it ends with the reason and with what was spent, and nothing is paid again', async (t) => {
  const x = await createDoorScene(t, { isMarked: false, sellerIsOn: false });
  const id = await x.boughtBefore('a');
  await x.open();
  await x.goesTo(id, 'working');
  Object.assign(x.readable[0], { status: 'cancelled', declined: { reason: 'no_time', message: 'The seller has no time for this now.', note: null } });
  x.tells('job.cancelled', x.readable[0].id);
  const p = await x.goesTo(id, 'refused', 'ended', 'needs_owner');
  assert.deepEqual([p.state, p.reason, p.cause, p.spent, x.broadcasts.length], ['ended', 'seller_declined', 'no_time', '1.05000000', 1], JSON.stringify(p));
});

test('between the price and the order the seller stops taking hires that Junction41 can\'t read: nothing is ordered', async (t) => {
  const x = await createDoorScene(t);
  await x.open();
  let looks = 0;
  x.front = ({ at }) => {
    if (at !== 'GET /v1/services/svc-1' || (looks += 1) !== 2) return undefined;
    const bare = identityOf([LISTING], { isMarked: false });
    x.s.chain[x.SELLER] = bare;
    x.j41.identities.set(x.SELLER, bare);
    return undefined;
  };
  const p = await x.does('POST /v1/harness/purchases', x.wish('a'));
  assert.deepEqual([p.state, p.sealed], ['placed', true]);
  let is = null;
  await x.until(async () => { is = await x.get(p.id); return is.cause !== null; }, () => JSON.stringify(is));
  assert.deepEqual([is.state, is.cause, is.jobId, x.ordered.length, x.j41.jobs.size, x.broadcasts.length], ['placed', 'SELLER_KEY_WRONG', null, 0, 0, 0]);
  assert.equal((await x.does(`POST /v1/harness/purchases/${p.id}/cancel`)).state, 'ended');
});

for (const [memory, ends] of [['is there', ['placed', null, 'SELLER_KEY_HIDDEN']], ['is lost', ['refused', 'not_sealed', 'NOT_SEALED']]]) {
  test(`priced as one that Junction41 can't read, it is never ordered as one that it can; what is known of the seller ${memory}`, async (t) => {
    const x = await createDoorScene(t);
    await x.open();
    let looks = 0;
    x.front = ({ at }) => {
      if (at !== 'GET /v1/services/svc-1' || (looks += 1) !== 2) return undefined;
      const bare = identityOf([LISTING], { isMarked: false });
      x.s.chain[x.SELLER] = bare;
      x.j41.identities.set(x.SELLER, bare);
      x.j41.bindings.delete(x.SELLER);
      const notes = fs.readdirSync(x.s.root, { recursive: true }).filter((f) => path.basename(f) === 'sealed-sellers.json');
      assert.equal(notes.length, 1);
      if (memory === 'is lost') fs.rmSync(path.join(x.s.root, notes[0]));
      return undefined;
    };
    const p = await x.does('POST /v1/harness/purchases', x.wish('a'));
    assert.deepEqual([p.state, p.sealed], ['placed', true]);
    let is = null;
    await x.until(async () => { is = await x.get(p.id); return is.state !== 'placed' || is.cause !== null; }, () => JSON.stringify(is));
    assert.deepEqual([is.state, is.reason, is.cause], ends);
    assert.deepEqual([x.ordered.length, x.j41.jobs.size, x.broadcasts.length], [0, 0, 0]);
  });
}

test('completed, it can be reviewed once; the disk being full holds a delivery back, and it comes once there is room', async (t) => {
  const x = await createDoorScene(t);
  await x.open();
  const { id } = await x.does('POST /v1/harness/purchases', x.wish('a'));
  const at = `/v1/harness/purchases/${id}`;
  const files = path.join(x.dir, 'purchases', id);
  fs.writeFileSync(files, 'in the way'); // nothing can be saved in there
  const p = await x.goesTo(id, 'needs_owner', 'delivered');
  assert.deepEqual([p.state, p.files, p.next.includes('accept')], ['needs_owner', [], false], 'it can\'t be accepted before its files are here');
  assert.equal((await x.call(`POST ${at}/accept`)).code, 'wrong_state');
  fs.rmSync(files);
  x.tells('job.delivered', p.jobId);
  await x.goesTo(id, 'delivered');
  assert.equal((await x.call(`POST ${at}/review`, { rating: 5 })).code, 'wrong_state');
  await x.does(`POST ${at}/accept`);
  assert.equal((await x.call(`POST ${at}/review`, { rating: 6 })).code, 'bad_request');
  assert.deepEqual((await x.get(id)).next, ['review']);
});
