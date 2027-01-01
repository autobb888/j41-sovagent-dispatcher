'use strict';
/**
 * A computer in a sealed hire, from the order to its end, at the seller's: the service of the sealed hires, the rentals and the real provider, over a Docker that keeps its files.
 * Junction41 is a stand-in that takes only what the real one takes, and keeps all that it got.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-sealed-computer-'));
os.homedir = () => process.env.HOME;
process.env.NODE_ENV = 'test';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createComputerScene, KEYS } = require('./helpers/sealed-computer-scene');
const { noAwardAndNoHelpers } = require('./helpers/no-award');

const HOUR = 3600_000;
const near = (ms, wanted) => assert.ok(Math.abs(ms - wanted) < 60_000, `${ms} isn't about ${wanted}`);

for (const relay of [false, true]) {
  test(`${relay ? 'through the relay' : 'reached directly'}: ordered, paid, started with the buyer's key, and only the buyer reads how to get in`, async (t) => {
    const s = await createComputerScene(t, { relay });
    const hired = await s.hired({ note: 'For a night of training.' });
    assert.equal(hired.job.status, 'delivered');
    const [access, ...more] = await s.told(hired);
    assert.deepEqual(more, []);
    assert.deepEqual(access, { at: relay ? 'relay' : { host: 'gpu.example.com', port: 2222 }, hostKey: s.hostKey(), user: 'renter' });
    const files = s.files(hired, access);
    assert.match(files.command, new RegExp(`^ssh -F none .* -p ${relay ? 40000 : 2222} renter@${relay ? 'edge' : 'gpu'}\\.example\\.com$`));
    assert.equal(s.box().text(KEYS).split('\n').filter(Boolean).length, 1, 'the buyer\'s key is the only one that opens it');
    near(s.lease(hired).expiresAt - Date.now(), 2 * HOUR); // one payment holds it as long as the listing says
    const readable = [JSON.stringify(s.j41.seen), s.lines.join('\n'), JSON.stringify(s.events)];
    for (const text of readable) for (const secret of [access.hostKey, s.box().text(KEYS).trim(), 'gpu.example.com', 'renter', 'night of training']) assert.ok(!text.includes(secret), `${secret} is readable`);
    assert.equal(hired.job.attached, 1);
    assert.equal(s.program.said()[0].stage, 'working');
  });
}

test('each hire has a host key of its own, and the place is free again once a hire is over', async (t) => {
  const s = await createComputerScene(t);
  const first = await s.hired();
  const [was] = await s.told(first);
  first.job.status = 'completed';
  await s.program.poll();
  assert.equal(s.box().isRemoved, true);
  assert.equal(s.program.state.active.size, 0);
  const second = await s.hired();
  const [is] = await s.told(second);
  assert.notEqual(is.hostKey, was.hostKey);
});

test('an order that isn\'t one of a computer, or that pays another price, is declined, and nothing is started', async (t) => {
  const s = await createComputerScene(t);
  for (const [its, reason] of [[{ text: 'I would like a computer.' }, 'terms_invalid'], [{ line: { amount: 0.4 } }, 'other'], [{ line: { amount: 1 } }, 'other'], [{ line: { helpers: true } }, 'terms_invalid']]) {
    const { job } = await s.order(its);
    await s.program.poll();
    assert.deepEqual([job.status, job.declined?.reason], ['cancelled', reason]);
  }
  assert.equal(s.docker.containers.length, 0);
});

test('an order for a computer is no award of a bounty and has no helpers: it is declined as no order, and nothing is started', async (t) => {
  const { s, orders } = await noAwardAndNoHelpers(t, createComputerScene);
  assert.deepEqual(orders.map(({ job }) => job.declined.reason), ['terms_invalid', 'terms_invalid']);
  assert.equal(s.docker.containers.length, 0);
});

test('there is one computer: a second order waits while the first one isn\'t paid yet or has it, and is taken when that is over', async (t) => {
  const s = await createComputerScene(t);
  const [first, second] = [await s.order(), await s.order()];
  await s.program.poll();
  assert.deepEqual([first.job, second.job].map((j) => j.status).sort(), ['accepted', 'requested'], 'two that come together don\'t both get it');
  const [taken, waits] = first.job.status === 'accepted' ? [first, second] : [second, first];
  assert.equal(s.said(waits).code, 'HIRE_COMPUTER_TAKEN');
  s.j41.pay(taken.job.id);
  await s.until(() => taken.job.status === 'delivered');
  await s.look(waits);
  assert.deepEqual([waits.job.status, s.said(waits).code], ['requested', 'HIRE_COMPUTER_TAKEN']);
  taken.job.status = 'completed';
  await s.program.poll();
  await s.look(waits);
  assert.equal(waits.job.status, 'accepted');
});

test('the computer runs as long as the listing says and the buyer paid for, whatever Junction41 says of its hours', async (t) => {
  const s = await createComputerScene(t);
  const hired = await s.taken();
  hired.job.leaseHours = 20;
  s.j41.pay(hired.job.id);
  await s.until(() => hired.job.status === 'delivered');
  near(s.lease(hired).expiresAt - Date.now(), 2 * HOUR);
});

test('two orders that come in one moment don\'t both get the one computer', async (t) => {
  const asking = [];
  const s = await createComputerScene(t, { rentals: { free: () => new Promise((go) => { asking.push(go); if (asking.length > 1) for (const is of asking) is(1); setTimeout(go, 300, 1); }) } });
  const both = [await s.order(), await s.order()];
  await s.until(() => both.some((h) => h.job.status === 'accepted') && both.some((h) => s.said(h).code === 'HIRE_COMPUTER_TAKEN'));
  assert.deepEqual(both.map((h) => h.job.status).sort(), ['accepted', 'requested']);
});

test('two orders that wait for the one computer: the first that is taken has it, and the others wait on, also after a new start', async (t) => {
  for (const isNew of [false, true]) {
    const s = await createComputerScene(t);
    const has = await s.hired();
    const three = [await s.order(), await s.order(), await s.order()];
    for (let i = 0; i < 2; i++) { for (const h of three) await s.look(h); } // each was seen while it waited
    assert.deepEqual(three.map((h) => [h.job.status, s.said(h).code]), Array(3).fill(['requested', 'HIRE_COMPUTER_TAKEN']));
    if (isNew) await s.restart();
    has.job.status = 'completed';
    await s.program.poll();
    for (let i = 0; i < 2; i++) { for (const h of three) await s.look(h); }
    assert.deepEqual(three.map((h) => h.job.status).sort(), ['accepted', 'requested', 'requested'], String(isNew));
    const taken = three.find((h) => h.job.status === 'accepted');
    s.j41.pay(taken.job.id);
    await s.until(() => taken.job.status === 'delivered');
    for (const h of three) await s.look(h);
    assert.deepEqual(three.map((h) => h.job.status).sort(), ['delivered', 'requested', 'requested']);
    taken.job.status = 'completed';
    await s.program.poll();
    for (let i = 0; i < 2; i++) { for (const h of three) await s.look(h); }
    assert.deepEqual(three.map((h) => h.job.status).sort(), ['accepted', 'completed', 'requested'], 'then it is the turn of one more');
  }
});

test('an order that nobody pays lets go of the computer once Junction41 has cancelled it', async (t) => {
  const s = await createComputerScene(t);
  const [first] = [await s.taken()];
  const second = await s.order();
  await s.program.poll();
  assert.equal(second.job.status, 'requested');
  first.job.status = 'cancelled';
  await s.look(second);
  assert.equal(second.job.status, 'accepted');
});

test('more time that the buyer pays for moves the end once, also after a restart, and when the program was off as it was paid', async (t) => {
  const s = await createComputerScene(t);
  const hired = await s.hired();
  const end = s.lease(hired).expiresAt;
  await s.more(hired, 0.5);
  near(s.lease(hired).expiresAt - end, 2 * HOUR);
  await s.restart();
  await s.program.poll();
  near(s.lease(hired).expiresAt - end, 2 * HOUR);

  const row = await s.more(hired, 1, { isPaid: false });
  await s.program.service.stop();
  s.paid(hired, row);
  await s.restart();
  await s.program.poll();
  near(s.lease(hired).expiresAt - end, 6 * HOUR);
  assert.equal((await s.told(hired)).length, 1, 'the way in is the same');
});

test('more time that is paid for before the computer runs counts once, and more time whose payment can\'t be seen adds nothing', async (t) => {
  let isBroken = true;
  let look = { ok: true };
  const s = await createComputerScene(t, { onStart: () => { if (isBroken) throw new Error('no such device'); }, service: { checkPayment: async (a, job, { part }) => (part ? look : { ok: true }) } });
  const hired = await s.taken();
  s.j41.pay(hired.job.id);
  await s.until(() => s.said(hired).code);
  await s.more(hired, 0.5);
  isBroken = false;
  await s.look(hired);
  await s.until(() => hired.job.status === 'delivered');
  near(s.lease(hired).expiresAt - Date.now(), 4 * HOUR);

  look = { ok: false, code: 'PAYMENT_MISSING', message: 'The node doesn\'t have that payment.', isQuiet: false };
  await s.more(hired, 0.5);
  near(s.lease(hired).expiresAt - Date.now(), 4 * HOUR);
  assert.equal(s.said(hired).code, 'PAYMENT_MISSING');
  look = { ok: true };
  await s.look(hired);
  near(s.lease(hired).expiresAt - Date.now(), 6 * HOUR);
  assert.equal(s.said(hired).code, null);
});

test('a computer that doesn\'t start is said to the buyer, and started again later', async (t) => {
  let isBroken = true;
  const s = await createComputerScene(t, { onStart: () => { if (isBroken) throw new Error('no such device'); } });
  const hired = await s.taken();
  s.j41.pay(hired.job.id);
  await s.until(() => s.said(hired).code);
  assert.equal(s.said(hired).code, 'HIRE_COMPUTER_NOT_STARTED');
  assert.equal(hired.job.attachFailed, 'COMPUTER_NOT_STARTED');
  assert.equal(hired.job.status, 'in_progress');
  assert.deepEqual(await s.told(hired), []);
  isBroken = false;
  await s.look(hired);
  await s.until(() => hired.job.status === 'delivered');
  assert.equal((await s.told(hired)).length, 1);
});

test('after a restart the buyer hears nothing new where the way in is the same, and one more message where it isn\'t', async (t) => {
  const s = await createComputerScene(t);
  const hired = await s.hired();
  await s.restart();
  await s.program.poll();
  assert.equal((await s.told(hired)).length, 1);
  await s.relayed(true);
  await s.program.poll();
  const told = await s.told(hired);
  assert.deepEqual(told.map(({ at }) => at.host ?? at), ['gpu.example.com', 'relay']);
  assert.equal(hired.job.deliveries, 1, 'and it is no new delivery');
});

test('a buyer who sends the computer back is told the way in anew, for the same computer and the same time', async (t) => {
  const s = await createComputerScene(t);
  const hired = await s.hired();
  const { expiresAt } = s.lease(hired);
  await s.sendBack(hired, 'It doesn\'t let me in.');
  await s.until(() => hired.job.deliveries === 2);
  assert.equal(hired.job.status, 'delivered');
  assert.equal((await s.told(hired)).length, 2);
  assert.deepEqual([s.docker.containers.length, s.lease(hired).expiresAt], [1, expiresAt]);
});

test('once its time is over, a computer that is sent back isn\'t started again: nobody paid for that. Its owner hears it once, also over a new start', async (t) => {
  const s = await createComputerScene(t);
  const hired = await s.hired();
  await s.ends(hired);
  await s.sendBack(hired, 'I want to go on.');
  const heard = () => s.lines.filter((line) => /its time is over or it is gone\. No other one is started/.test(line)).length;
  for (const isNew of [false, true]) {
    if (isNew) await s.restart();
    for (let i = 0; i < 3; i++) await s.look(hired);
    assert.deepEqual([hired.job.status, hired.job.deliveries, s.docker.containers.length, s.said(hired).code, heard()], ['in_progress', 1, 1, null, 1], String(isNew));
  }
  assert.deepEqual(await s.wrote(hired), [], 'its time was over, and nothing was paid on top');
  const next = await s.hired(); // and the computer is there for somebody who pays
  assert.equal(next.job.status, 'delivered');
});

test('more time that was paid for, and the computer was taken back before it could be given: no other one is started, and both sides hear it once, also over a new start', async (t) => {
  for (const isOff of [false, true]) {
    const s = await createComputerScene(t, { isStrict: true });
    const hired = await s.hired();
    await s.more(hired, 0.5); // in time, so it is used up with the rest
    const late = await s.more(hired, 1, { isPaid: false });
    assert.equal(late.status, 'approved');
    await s.look(hired);
    await s.ends(hired);
    assert.deepEqual(await s.wrote(hired), [], 'nobody has paid that yet');
    if (isOff) await s.program.service.stop();
    s.paid(hired, late);
    if (isOff) await s.restart();
    for (let i = 0; i < 3; i++) await s.look(hired);
    await s.restart();
    for (let i = 0; i < 2; i++) await s.look(hired);
    assert.deepEqual([s.docker.containers.length, hired.job.status, s.said(hired).code], [1, 'delivered', null], String(isOff));
    const [words, ...more] = await s.wrote(hired);
    assert.deepEqual(more, []);
    assert.match(words, /You paid 1 VRSCTEST for more time, and no time could be given for it.*You can ask for that money back: .*open a dispute/);
    const heard = s.lines.filter((line) => line.includes('HIRE_COMPUTER_PAID_LATE'));
    assert.equal(heard.length, 1);
    assert.match(heard[0], /paid 1 VRSCTEST .*No other computer is started for that.*there you can give money back: j41-dispatcher respond-dispute/i);
  }
});

test('once the computer is gone, a request for more time gets a no, also after a new start: nobody pays for what can\'t be given', async (t) => {
  for (const isNew of [false, true]) {
    const s = await createComputerScene(t, { isStrict: true });
    const hired = await s.hired();
    await s.ends(hired);
    if (isNew) await s.restart();
    assert.equal((await s.more(hired, 0.5, { isPaid: false })).status, 'rejected', String(isNew));
  }
  const s = await createComputerScene(t, { isStrict: true });
  const hired = await s.hired();
  await s.breaks(hired);
  await s.look(hired);
  assert.equal((await s.more(hired, 0.5, { isPaid: false, hasRead: false })).status, 'rejected', 'also where they asked before they read that it is gone');
});

test('a computer that is gone before its time: both sides hear it once, with what each can do, and no other one is started', async (t) => {
  const s = await createComputerScene(t);
  const hired = await s.hired();
  const end = new Date(s.lease(hired).expiresAt).toISOString().slice(0, 16).replace('T', ' ');
  await s.breaks(hired);
  for (let i = 0; i < 200 && !(await s.wrote(hired)).length; i++) await new Promise((done) => { setTimeout(done, 25); }); // nothing is asked for: that it was taken down is enough
  await s.restart();
  for (let i = 0; i < 2; i++) await s.look(hired);
  const words = await s.wrote(hired);
  assert.equal(words.length, 1);
  assert.match(words[0], new RegExp(`^This computer is gone before its time was over: you had paid for it until ${end} UTC\\..*no other one is started by itself\\..*open a dispute`));
  const heard = s.lines.filter((line) => line.includes('HIRE_COMPUTER_GONE'));
  assert.equal(heard.length, 1);
  assert.match(heard[0], /Its buyer was told.*there you can give money back: j41-dispatcher respond-dispute/);
  assert.deepEqual([s.docker.containers.length, hired.job.status], [1, 'delivered']);
});

test('a computer that isn\'t taken up again after a new start is gone as well. As long as the program can\'t tell, it says nothing', async (t) => {
  const s = await createComputerScene(t);
  const hired = await s.hired();
  await s.program.service.stop();
  require('../src/config').persistLeases(new Map()); // it knows of no computer any more
  let isSure = false;
  await s.restart();
  const { state } = s.program;
  const controller = state.computeSupply;
  state.computeSupply = { ...controller, bootInputProblem: () => (isSure ? null : 'The list of the computers can\'t be read.') };
  for (let i = 0; i < 2; i++) await s.look(hired);
  assert.deepEqual(await s.wrote(hired), []);
  isSure = true;
  await s.look(hired);
  assert.equal((await s.wrote(hired)).length, 1);
  assert.equal(s.lines.filter((line) => line.includes('HIRE_COMPUTER_GONE')).length, 1);
});

test('a dispute starts no computer that nobody paid for: to do it again is no answer here, and one that was given elsewhere starts one only if it was paid', async (t) => {
  const s = await createComputerScene(t);
  const hired = await s.hired();
  await assert.rejects(s.complains(hired), { code: 'HIRE_COMPUTER_NO_REWORK', message: /--action refund/ });
  assert.equal(hired.job.status, 'disputed');
  for (const [cost, computers] of [[0, 1], [0.5, 2]]) {
    const one = await createComputerScene(t);
    const theirs = await one.hired();
    await one.ends(theirs);
    await one.complains(theirs, { cost, isElsewhere: true });
    if (cost) one.j41.pay(theirs.job.id);
    for (let i = 0; i < 3; i++) await one.look(theirs);
    assert.deepEqual([one.docker.containers.length, theirs.job.deliveries], [computers, computers], `${cost}`);
  }
});

test('a payment that dies takes the computer away. Paid once more, the buyer gets another one, with all that was paid for', async (t) => {
  const s = await createComputerScene(t);
  const hired = await s.hired();
  const row = await s.more(hired, 0.5);
  Object.assign(hired.job, { status: 'failed', paid: false });
  await s.program.poll();
  assert.equal(s.box().isRemoved, true);
  s.j41.pay(hired.job.id);
  await s.until(() => hired.job.deliveries === 2);
  const [was, is] = await s.told(hired);
  assert.notEqual(is.hostKey, was.hostKey);
  assert.equal(is.hostKey, s.hostKey());
  near(s.lease(hired).expiresAt - Date.now(), 4 * HOUR);

  // Its end is there, and the program hasn't taken it down yet: what was added already is no payment that came too late.
  const { expiresAt } = s.lease(hired);
  s.program.state.computeSupply.recordLease({ ...s.lease(hired), expiresAt: Date.now() - 1000 }, undefined, s.agent.id);
  await s.look(hired);
  assert.equal(s.said(hired).code, null);
  s.program.state.computeSupply.recordLease({ ...s.lease(hired), expiresAt }, undefined, s.agent.id);

  // The payment for more time died: the rentals take its time back, and it isn't added again before it is there.
  row.status = 'unpaid';
  require('../src/rental-worker').revertRentalExtension({ state: s.program.state, jobId: hired.job.id, extensionId: row.id });
  await s.look(hired);
  near(s.lease(hired).expiresAt - Date.now(), 2 * HOUR);
  row.status = 'paid';
  await s.look(hired);
  near(s.lease(hired).expiresAt - Date.now(), 4 * HOUR);
});

test('more time is agreed to for a computer that runs, and for as much as a whole period costs. While it is started the answer waits', async (t) => {
  const s = await createComputerScene(t, { isStrict: true });
  const hired = await s.hired();
  const [small, whole] = [await s.more(hired, 0.4, { isPaid: false }), await s.more(hired, 0.5, { isPaid: false })];
  assert.deepEqual([small.status, whole.status], ['rejected', 'approved']);
  assert.equal(s.program.rentals.mayExtend('of-one-that-starts', '0.5'), 'later');
});

test('a computer that can only be reached with a password is offered to nobody, and the seller reads why: in the order, at the set-up and in the doctor', async (t) => {
  const { registerProvider } = require('../src/providers');
  registerProvider('rack', () => ({ capabilities: { canSsh: true }, discover: async () => [{ usdPerHour: 0 }] }));
  const s = await createComputerScene(t, { settings: { type: 'rack' } });
  const hired = await s.order();
  await s.program.poll();
  assert.deepEqual([hired.job.status, s.said(hired).code], ['requested', 'HIRE_COMPUTER_UNREADY']);
  assert.match(s.said(hired).sentence, /can only be reached with a password.*key of their own/);
  const cfg = { compute: { enabled: true, providers: { rack: { type: 'rack', agent_id: s.agent.id, ssh_hostname: 'gpu.example.com' } } } };
  assert.throws(() => require('../src/rental-setup').assertRentalSetupAllowed({ agentId: s.agent.id, cfg, services: [], paymentTerms: 'prepay' }), { code: 'RENTAL_PASSWORD_ONLY' });
  const { status, detail } = require('../src/doctor').rentalSshCheck([{ id: s.agent.id }], { cfg });
  assert.equal(status, 'fail');
  assert.match(detail, /RENTAL_PASSWORD_ONLY: .*can only be reached with a password/);
});

test('no order is taken for a computer whose time isn\'t in the listing, or that buyers can\'t reach', async (t) => {
  for (const [o, code] of [[{ listing: { turnaround: 'soon' } }, 'HIRE_COMPUTER_NO_TIME'], [{ settings: { ssh_hostname: '192.168.1.20' } }, 'HIRE_COMPUTER_UNREADY']]) {
    const { LISTING } = require('./helpers/sealed-computer-scene');
    const s = await createComputerScene(t, { ...o, listing: { ...LISTING, ...o.listing } });
    const hired = await s.order();
    await s.program.poll();
    assert.deepEqual([hired.job.status, s.said(hired).code], ['requested', code]);
  }
});
