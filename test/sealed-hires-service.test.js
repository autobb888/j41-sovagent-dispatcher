'use strict';
/** The service over all sovagents of a dispatcher: whose hire is whose, the mark on the chain, and what the lists say. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { textAdditions } = require('../src/onchain-listing');
const { dispatcher, until, NETWORK, BUYER, LISTING } = require('./helpers/sealed-dispatcher');
const { identityOf } = require('./helpers/sealed-seller-scene');

test('two sovagents in one dispatcher: each takes its own orders with its own key, in its own folder', async (t) => {
  const d = await dispatcher(t);
  const [one, two] = d.sovagents;
  const [a, b] = [await d.buy(one, 'For one.'), await d.buy(two, 'For two.')];
  await d.poll();
  await until(() => a.accepted && b.accepted);
  assert.notEqual((await d.service.of(one).announcer.keyIds())[0], (await d.service.of(two).announcer.keyIds())[0]);
  assert.deepEqual([[one, a, b], [two, b, a]].map(([who, mine, other]) => [fs.existsSync(path.join(d.root, who.id, 'sealed-hires', mine.ref)), fs.existsSync(path.join(d.root, who.id, 'sealed-hires', other.ref)),
    d.service.isSealed(who, mine.id), d.service.isSealed(who, other.id)]), [[true, false, true, false], [true, false, true, false]]);
  assert.equal(await d.service.heard(two, 'job.started', a.id, {}), false, 'not a sealed hire of this one');
  d.j41.pay(a.id);
  d.j41.pay(b.id);
  await d.poll();
  await until(() => d.starts.length === 2);
  assert.deepEqual(d.starts.map((h) => [h.agentId, h.text]).sort(), [['one', 'For one.'], ['two', 'For two.']]);
  assert.equal(d.service.working(), 2);
});

test('a payment that the poll brings while that hire is still being taken isn\'t lost: the work begins without the next poll', async (t) => {
  let isPaid = false;
  const d = await dispatcher(t, {
    log: (line) => {
      if (isPaid || !line.includes('sealed: taken')) return;
      isPaid = true; // said in the last step of the taking, and the next poll comes just now
      for (const job of d.j41.jobs.values()) d.j41.pay(job.id);
      d.poll();
    },
  });
  await d.buy(d.sovagents[0], 'For one.');
  await d.poll();
  await until(() => isPaid);
  await until(() => d.starts.length === 1);
});

test('the own Verus node is back: what waited for it goes on at once, for every sovagent', async (t) => {
  let isAway = true;
  const d = await dispatcher(t, { checkPayment: async () => (isAway ? { ok: false, code: 'HIRE_PAYMENT_UNCHECKED', message: 'the node is away' } : { ok: true }) });
  const jobs = [];
  for (const [i, who] of d.sovagents.entries()) jobs.push(await d.buy(who, `For ${i}.`));
  await d.poll();
  await until(() => jobs.every((job) => job.accepted));
  for (const { id } of jobs) d.j41.pay(id);
  await d.poll();
  await until(() => d.service.list().filter((h) => h.code === 'HIRE_PAYMENT_UNCHECKED').length === 2);
  isAway = false;
  d.service.nodeIsBack();
  await until(() => d.starts.length === 2);
});

test('an order for one sovagent that Junction41 shows to the other isn\'t taken by either as its own', async (t) => {
  const d = await dispatcher(t);
  const [one, two] = d.sovagents;
  const job = await d.buy(one, 'For one.');
  job.seller = two.iAddress;
  await d.poll();
  await until(() => d.service.list()[0]?.code || d.service.list()[0]?.stage === 'elsewhere');
  assert.deepEqual([job.accepted, d.service.list().map((h) => h.agentId)], [false, ['two']]);
});

test('a new start of the dispatcher goes on with what was there, each once', async (t) => {
  const d = await dispatcher(t);
  const [one] = d.sovagents;
  const job = await d.buy(one, 'For one.');
  await d.poll();
  await until(() => job.accepted);
  d.j41.pay(job.id);
  await d.poll();
  await until(() => d.starts.length === 1);
  const accept = structuredClone(job.accept);
  await d.service.stop();
  assert.deepEqual([d.stopped, d.service.working()], [[[job.id, 'dispatcher_stops']], 0]);
  d.service = d.make();
  assert.equal(d.service.isSealed(one, job.id), true, 'known by its folder before anything is asked');
  await d.service.announce();
  await d.poll();
  await until(() => d.starts.length === 2);
  assert.deepEqual([d.starts.map((h) => h.isAgain), job.accept, d.j41.seen.filter((s) => s.includes('/accept')).length], [[false, true], accept, 1]);
});

test('a sovagent that isn\'t run here any more: its worker leaves and the other\'s stays, and where it comes back it goes on', async (t) => {
  const d = await dispatcher(t);
  const [one, two] = d.sovagents;
  const [a, b] = [await d.buy(one, 'For one.'), await d.buy(two, 'For two.')];
  await d.poll();
  await until(() => a.accepted && b.accepted);
  d.j41.pay(a.id);
  d.j41.pay(b.id);
  await d.poll();
  await until(() => d.starts.length === 2);
  await d.service.leave('nobody');
  await d.service.leave('one');
  assert.deepEqual([d.stopped.map(([id]) => id), d.service.working(), d.service.workingOn()], [[a.id], 1, [b.id]]);
  await d.service.leave('one');
  assert.equal(d.stopped.length, 1);
  await d.poll();
  await until(() => d.starts.length === 3);
  assert.deepEqual([d.starts[2].jobId, d.starts[2].isAgain, d.service.working()], [a.id, true, 2]);
});

test('a hire in work is followed in the chat, so a message is there without the minute\'s round; one that waits or is over isn\'t', async (t) => {
  const rooms = new Map();
  const calls = [];
  const chatOf = ({ id }) => (rooms.has(id) ? { joinJob: (jobId) => { calls.push(['join', jobId]); rooms.get(id).add(jobId); }, leaveJob: (jobId) => { calls.push(['leave', jobId]); rooms.get(id).delete(jobId); } } : null);
  const d = await dispatcher(t, { chatOf });
  const heard = [];
  d.onMessage = (m) => { heard.push(m.text); };
  const [one, two] = d.sovagents;
  const { mine, job } = await d.order(one, 'For one.');
  const other = await d.buy(two, 'For two.');
  await d.poll();
  await until(() => job.accepted && other.accepted);
  await mine.accepted((({ text, swrap, sellerSigKey, confirm }) => ({ text, swrap, sellerSigKey, confirm }))(job.accept));
  d.j41.pay(job.id);
  await d.poll(); // the chat isn't there yet
  await until(() => d.starts.length === 1);
  assert.deepEqual(calls, []);
  rooms.set('one', new Set()).set('two', new Set());
  await d.poll();
  await d.poll();
  assert.deepEqual(calls, [['join', job.id]], 'once, and not for a hire that nobody has paid');
  await mine.say({ id: 'q', kind: 'chat', text: 'Which tone?' });
  assert.deepEqual(heard, []);
  await d.service.wrote(job.id);
  await until(() => heard.length === 1);
  assert.deepEqual(heard, ['Which tone?']);
  await d.service.tick();
  assert.deepEqual(calls.length, 1, 'the round with the whole list has it too');
  job.status = 'delivered';
  await d.poll();
  assert.deepEqual(calls, [['join', job.id], ['leave', job.id]]);
  job.status = 'rework';
  await d.poll();
  job.status = 'cancelled'; // in no list of open hires any more
  await d.service.tick();
  assert.deepEqual([calls.slice(2), rooms.get('one').size, heard.length], [[['join', job.id], ['leave', job.id]], 0, 1]);
});

test('Junction41 is away at the end of a hire: the attestation goes later, also when no list has the hire any more', async (t) => {
  const d = await dispatcher(t);
  const [one] = d.sovagents;
  const job = await d.buy(one, 'For one.');
  await d.poll();
  await until(() => job.accepted);
  d.j41.pay(job.id);
  await d.poll();
  await until(() => d.starts.length === 1);
  job.status = 'completed';
  d.j41.attestations.isAway = true;
  await d.service.heard(one, 'job.completed', job.id, { sealed: true });
  assert.deepEqual([d.j41.attestations.length, d.service.list()[0].stage, d.service.list()[0].code], [0, 'over', 'HIRE_STEP_LATER']);
  d.j41.attestations.isAway = false;
  d.ahead += 31 * 60_000;
  d.service.poll(one, []);
  await until(() => d.j41.attestations.length === 1);
  await until(() => d.service.list()[0].code === null);
  assert.equal(d.j41.attestations[0].jobId, job.id);
});

test('the first look of a start goes to every hire that lies here, also to one that is over and in no list: what was left of its end is done then', async (t) => {
  const closed = [];
  const d = await dispatcher(t, { helpersOf: () => ({ mayHire: () => false, asks: {}, news: async () => {}, handed: async () => {}, isFile: () => false, close: async (hire) => { closed.push(hire.jobId); } }) });
  const [one] = d.sovagents;
  const job = await d.buy(one, 'For one.');
  await d.poll();
  await until(() => job.accepted);
  d.j41.pay(job.id);
  await d.poll();
  await until(() => d.starts.length === 1);
  job.status = 'completed';
  await d.service.heard(one, 'job.completed', job.id, { sealed: true });
  await until(() => d.j41.attestations.length === 1);
  assert.deepEqual(closed, [job.id]);
  await d.service.stop();
  d.service = d.make();
  await d.service.tick();
  await until(() => closed.length === 2);
  assert.deepEqual([closed, d.j41.attestations.length], [[job.id, job.id], 1]);
});

test('the lists say what a person needs, and no word of the order', async (t) => {
  const d = await dispatcher(t);
  const job = await d.buy(d.sovagents[0], 'A secret text.');
  await d.poll();
  await until(() => job.accepted);
  await until(() => d.service.list()[0].stage === 'taken');
  const [{ ref, orderedAt, stands, readBy, ...row }] = d.service.list();
  assert.deepEqual(row, { jobId: job.id, agentId: 'one', stage: 'taken', code: null, sentence: null, part: null, until: 0, gone: null, why: null, since: null, asks: [], sealed: true, buyer: BUYER, paid: false, status: row.status, amount: row.amount, currency: 'VRSCTEST', deadline: null, sovguard: { toBuyer: null, toSeller: null, mine: 'off' } });
  assert.deepEqual([stands, readBy], ['taken, not paid yet', 'no server of Junction41 reads it']);
  assert.doesNotMatch(JSON.stringify([d.service.list(), d.service.announced(), d.service.health(), d.lines]), /secret/);
  assert.deepEqual(d.service.announced().map((a) => [a.agentId, a.isAnnounced]), [['one', true], ['two', true]], d.lines.join('\n'));
});

test('the mark goes on the chain first and once, and sealed hires are taken once it is there; one with the old key names is told once', async (t) => {
  const d = await dispatcher(t, { isMarked: false });
  const [one, two] = d.sovagents;
  const codes = () => d.service.announced().map((a) => a.code);
  assert.deepEqual([codes(), d.j41.bindings.size], [['MARK_WAITS', 'MARK_WAITS'], 0]);
  const writes = [];
  let onChain = {};
  const own = async (plan) => {
    const { vdxfAdditions } = plan({ identity: d.chain.get(one.iAddress) });
    if (!vdxfAdditions) return { written: false };
    writes.push(vdxfAdditions);
    onChain = vdxfAdditions;
    return { written: true, txid: 'ab'.repeat(32) };
  };
  assert.equal(await d.service.putMark(one, own), 'ab'.repeat(32));
  assert.equal(await d.service.putMark(one, own), null, 'not again within the hour');
  await d.service.tick();
  assert.deepEqual([codes()[0], d.j41.bindings.size], ['MARK_WAITS', 0], 'it is on its way, and nothing is said yet');
  d.ahead += 61 * 60_000;
  assert.equal(await d.service.putMark(one, own), 'ab'.repeat(32), 'it never got there: once more');
  Object.assign(d.chain.get(one.iAddress).contentmultimap, onChain);
  d.ahead += 61_000;
  await d.service.tick();
  assert.deepEqual([codes(), [...d.j41.bindings.keys()]], [[null, 'MARK_WAITS'], [one.iAddress]], 'a minute after it is there');
  assert.equal(d.lines.filter((l) => l.includes('one takes sealed hires')).length, 1);

  const [address] = Object.keys(onChain);
  const mark = d.chain.get(one.iAddress).contentmultimap[address];
  delete d.chain.get(one.iAddress).contentmultimap[address];
  d.ahead += 61 * 60_000;
  assert.equal(await d.service.putMark(one, own), null, 'a chain that doesn\'t show it any more costs no transaction');
  d.chain.get(one.iAddress).contentmultimap[address] = mark;
  await d.service.stop();
  d.service = d.make();
  await d.service.announce();
  assert.equal(await d.service.putMark(one, own), null, 'it is there');
  assert.equal(writes.length, 2);

  d.chain.get(two.iAddress).contentmultimap = textAdditions('agent.services', JSON.stringify([LISTING]), { network: NETWORK, form: 'before' });
  for (let i = 0; i < 2; i++) {
    d.ahead += 61 * 60_000;
    await d.service.announce();
    assert.equal(await d.service.putMark(two, async () => assert.fail('nothing is written')), null);
  }
  assert.deepEqual([codes()[1], d.lines.filter((l) => l.includes('keys move')).length], ['KEY_NAMES_OLD', 1]);
  d.chain.get(two.iAddress).contentmultimap = identityOf([LISTING], { iAddress: two.iAddress, isMarked: false }).contentmultimap; // keys move
  d.ahead += 4 * 60_000;
  await d.service.tick();
  assert.equal(codes()[1], 'MARK_WAITS', 'seen without a restart, and the mark is next');
  assert.equal(await d.service.putMark(two, async (plan) => { assert.ok(plan({ identity: d.chain.get(two.iAddress) }).vdxfAdditions); return { written: true, txid: 'cd'.repeat(32) }; }), 'cd'.repeat(32));
});

test('a sovagent that joined while its listing is on its way to the chain takes sealed hires once it is there, and not at the next hour', async (t) => {
  const d = await dispatcher(t);
  const codes = () => d.service.announced().map((a) => a.code);
  const listings = d.sovagents.map((a) => d.chain.get(a.iAddress).contentmultimap);
  const show = (is) => d.sovagents.forEach((a, i) => { d.chain.get(a.iAddress).contentmultimap = is ? listings[i] : {}; });
  show(false);
  d.ahead += 61 * 60_000;
  await d.service.announce();
  await d.service.announce(d.sovagents[0], { isListingNew: true });
  assert.deepEqual(codes(), ['NOTHING_FOR_SALE', 'NOTHING_FOR_SALE']);
  d.ahead += 60_000;
  await d.service.tick();
  assert.equal(codes()[0], 'NOTHING_FOR_SALE', 'the block isn\'t there yet');
  show(true);
  d.ahead += 60_000;
  await d.service.tick();
  assert.deepEqual(codes(), [null, 'NOTHING_FOR_SALE'], 'nobody asks every minute for one that has nothing to sell');
});

/** One of the two begins anew: no key of it was ever made, and its identity has the key that it really signs with. `show(node, j41)`: which of the two sees its listing. */
async function notYetAnnounced(t, o) {
  const d = await dispatcher(t, o);
  const [one] = d.sovagents;
  await d.service.stop();
  d.j41.bindings.delete(one.iAddress);
  fs.rmSync(path.join(d.root, 'one', 'intake-keys.json'));
  const after = { ...d.chain.get(one.iAddress), primaryaddresses: [one.address] };
  const before = { ...after, contentmultimap: {} };
  const puts = d.j41.seen.length;
  const is = () => d.service.announced()[0];
  return Object.assign(d, {
    one, after, is,
    show(node, j41) { d.chain.set(one.iAddress, node ? after : before); d.j41.identities.set(one.iAddress, j41 ? after : before); },
    start() { d.service = d.make(); d.lines.length = 0; return d.service.announce(one); },
    minute() { d.ahead += 60_000; return d.service.tick(); },
    sent: () => d.j41.seen.slice(puts).filter((x) => x.startsWith('PUT /v1/keys/bindings ')).length,
    unsure: () => d.lines.filter((line) => line.includes('HIRE_LISTING_UNSURE')),
  });
}

test('the Verus node and Junction41 are a block apart when a sovagent announces its key: it goes out in the minute in which they say the same, once, and the log says why it waits, once', async (t) => {
  const d = await notYetAnnounced(t);
  d.show(false, true);
  await d.start();
  await d.service.announce(d.one, { isListingNew: true });
  assert.deepEqual([d.is().isAnnounced, d.is().code, d.sent()], [false, 'HIRE_LISTING_UNSURE', 0], 'the node is behind');
  await d.minute();
  await d.minute();
  d.show(true, false);
  await d.minute();
  assert.deepEqual([d.is().code, d.sent(), d.unsure().length], ['HIRE_LISTING_UNSURE', 0, 1], 'then it is ahead');
  assert.match(d.unsure()[0], /one HIRE_LISTING_UNSURE: its key for orders isn't up to date at Junction41\. It is tried again every minute\. Junction41 and the Verus node don't say the same/);
  await d.service.stop();
  await d.start();
  await d.minute();
  assert.deepEqual([d.is().code, d.sent(), d.unsure().length], ['HIRE_LISTING_UNSURE', 0, 1], 'and the dispatcher starts anew');
  d.show(true, true);
  await d.minute();
  assert.deepEqual([d.is().isAnnounced, d.is().code, d.sent()], [true, null, 1]);
  for (let i = 0; i < 3; i++) await d.minute();
  await d.service.announce(d.one);
  assert.equal(d.sent(), 1, 'what is there isn\'t sent again');
  await d.service.stop();
  await d.start();
  assert.deepEqual([d.is().isAnnounced, d.sent(), d.unsure().length], [true, 1, 0], 'nor by the next start');
});

test('a key that arrived while its answer got lost isn\'t sent twice; one whose signature doesn\'t count any more is', async (t) => {
  const { J41Client } = require('@junction41/sovagent-sdk');
  const d = await notYetAnnounced(t);
  d.show(true, true);
  const put = J41Client.prototype.putKeyBinding;
  let isLost = true;
  t.mock.method(J41Client.prototype, 'putKeyBinding', async function lost(...a) { const is = await put.apply(this, a); if (isLost) throw Object.assign(new Error('no answer'), { code: 'TIMEOUT' }); return is; });
  await d.start();
  assert.deepEqual([d.is().isAnnounced, d.is().code, d.sent()], [false, 'TIMEOUT', 1]);
  await d.minute();
  assert.deepEqual([d.is().isAnnounced, d.sent()], [true, 1]);
  isLost = false;
  d.ahead += 3 * 24 * 3600_000;
  await d.service.announce(d.one); // the hourly round
  assert.deepEqual([d.is().isAnnounced, d.sent()], [true, 2], 'a buyer wants to see that it was signed in the last days');
  d.after.primaryaddresses = [d.sovagents[1].address]; // the owner gave it another key, and the paper of the old one opens nothing for a buyer
  await d.service.stop();
  await d.start();
  assert.deepEqual([d.is().isAnnounced, d.sent()], [true, 3]);
});

test('its words change and the new key doesn\'t arrive: it is sent again in the next minute, and until then nobody says that it is there', async (t) => {
  const { J41Client } = require('@junction41/sovagent-sdk');
  const d = await notYetAnnounced(t, { ask: () => assert.fail('nothing is looked at here') }); // with it a listing's yes to Junction41's SovGuard counts
  const words = () => d.j41.bindings.get(d.one.iAddress).binding.split('|')[8];
  d.show(true, true);
  await d.start();
  assert.equal(words(), 'seal-v2,hires-v2,sovguard-off');
  Object.assign(d.after, { contentmultimap: identityOf([{ ...LISTING, sovguard: 'true' }], { iAddress: d.one.iAddress }).contentmultimap });
  const put = J41Client.prototype.putKeyBinding;
  let isAway = true;
  t.mock.method(J41Client.prototype, 'putKeyBinding', function away(...a) { return isAway ? Promise.reject(Object.assign(new Error('no answer'), { code: 'TIMEOUT' })) : put.apply(this, a); });
  await d.service.announce(d.one);
  await d.minute();
  assert.deepEqual([d.is().isAnnounced, d.is().code, d.sent()], [false, 'TIMEOUT', 1]);
  isAway = false;
  await d.minute();
  assert.deepEqual([d.is().isAnnounced, words(), d.sent()], [true, 'seal-v2,hires-v2,sovguard-j41', 2]);
});

test('a paid hire that is held for long turns /health to degraded; one that isn\'t paid doesn\'t', async (t) => {
  const d = await dispatcher(t);
  const [one] = d.sovagents;
  const job = await d.buy(one, 'For one.');
  await d.poll();
  await until(() => job.accepted);
  d.j41.lie.view = (v) => ({ ...v, currency: 'USDC' });
  const looked = async () => { await d.service.heard(one, 'job.updated', job.id, {}); const { isDegraded, held, heldPaid } = d.service.health(); return [isDegraded, held, heldPaid]; };
  assert.deepEqual(await looked(), [false, 1, 0]);
  d.ahead = 11 * 60_000;
  assert.deepEqual(await looked(), [false, 1, 0]);
  d.j41.pay(job.id);
  assert.deepEqual(await looked(), [true, 1, 1], 'it is held for eleven minutes already');
  d.j41.lie.view = null;
  assert.deepEqual(await looked(), [false, 0, 0]);
});

test('a sovagent without a VerusID takes no sealed hires, and nobody has to read that', async (t) => {
  const d = await dispatcher(t);
  const before = d.lines.length;
  for (const more of [{ iAddress: null }, { iAddress: 'none' }, { key: null }, { address: undefined }]) assert.equal(d.service.of({ ...d.sovagents[0], id: 'three', ...more }), null);
  assert.equal(d.lines.length, before);
});

test('what is over goes from the lists after a day, and is still known as sealed', async (t) => {
  const d = await dispatcher(t);
  const [one] = d.sovagents;
  const job = await d.buy(one, 'For one.');
  await d.poll();
  await until(() => job.accepted);
  job.status = 'cancelled';
  await d.service.heard(one, 'job.cancelled', job.id, {});
  assert.equal(d.service.list()[0].stage, 'over');
  d.service.poll(one, []);
  assert.equal(d.service.list().length, 1);
  d.ahead = 25 * 3600 * 1000;
  d.service.poll(one, []);
  assert.deepEqual([d.service.list(), d.service.isSealed(one, job.id)], [[], true]);
});

test('workers of an earlier run that can\'t be ended: no hire goes on beside them, that is said once, and it goes on when they are gone', async (t) => {
  let isStuck = true;
  const d = await dispatcher(t, { clearOld: async () => { if (isStuck) throw Object.assign(new Error('/var/run/docker.sock'), { code: 'ECONNREFUSED' }); } });
  const job = await d.buy(d.sovagents[0], 'For one.');
  for (let i = 0; i < 3; i++) await d.poll();
  await until(() => d.lines.some((l) => l.includes('can\'t be ended')));
  assert.deepEqual([job.accepted, d.service.list(), d.lines.filter((l) => l.includes('can\'t be ended')).length, d.lines.join().includes('docker.sock')], [false, [], 1, false]);
  isStuck = false;
  await d.poll();
  await until(() => job.accepted);
});
