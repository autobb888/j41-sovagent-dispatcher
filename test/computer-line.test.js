'use strict';
/**
 * The line from the seller's program to Junction41's relay, by which the buyer of a computer gets in, with real sockets: it is made again for as long as the rental runs, however
 * often it ends, and never after that.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { attachAndDial, dropEdgeSockets, keepOutboundUntilBuyer, pacer } = require('../src/compute-edge');
const { createEcho, createRelay, until } = require('./helpers/relay');

/** As in the program, only that a minute is short here. */
const QUICK = { free: 5, everyMs: 4, waitMs: 4, longestMs: 60 };
const ms = (n) => new Promise((go) => { setTimeout(go, n); });

async function line(t, { relay, pace = QUICK, echo, ...more }) {
  const { port } = echo ?? await createEcho(t);
  const attachOpts = { client: relay.client, jobId: 'job-1', signMessage: async () => 'sig', localPort: port };
  const said = [];
  const session = keepOutboundUntilBuyer(await attachAndDial(attachOpts), { attachOpts, pace, log: (s) => said.push(s), ...more });
  t.after(() => dropEdgeSockets(session));
  return { session, said };
}

test('a buyer who comes forty times gets in forty times', async (t) => {
  const relay = createRelay(t);
  await line(t, { relay });
  for (let i = 1; i <= 40; i++) assert.equal(await relay.come(`number ${i}\nexit\n`), `SSH-2.0-me\nnumber ${i}\nexit\n`);
});

test('a computer that nobody uses keeps its way in: the relay closes an unused line again and again, and each time there is a new one', async (t) => {
  const relay = createRelay(t, { idleMs: 3 });
  await line(t, { relay });
  await until(() => relay.attached.length > 60, 'sixty lines');
  await relay.isThere();
});

test('scp and an editor come a few times in a row, and each is let in at once. Whoever goes on so waits for the next place', async (t) => {
  const relay = createRelay(t);
  const everyMs = 150;
  await line(t, { relay, pace: { ...QUICK, everyMs } });
  for (let i = 0; i < 8; i++) await relay.come('exit\n');
  await relay.isThere();
  const [first, ...again] = relay.attached;
  const quick = again.slice(0, 5);
  assert.ok(quick.at(-1) - first < everyMs, `${quick.at(-1) - first} ms for five`);
  assert.ok(again[7] - first >= 3 * everyMs - 20, 'and the next three have one place each in that time');
});

test('the numbers: five at once, then one in ten seconds, and five again once it was quiet for a while. An unused line that the relay closes each half hour never waits', () => {
  let at = 1e6;
  const its = pacer(undefined, { now: () => at, random: () => 0 });
  const waits = (n) => Array.from({ length: n }, () => { const wait = its.next(); at += wait; its.made(); return wait; });
  assert.deepEqual(waits(8), [0, 0, 0, 0, 0, 10_000, 10_000, 10_000]);
  at += 10_000;
  assert.deepEqual(waits(2), [0, 10_000]);
  at += 60_000;
  assert.deepEqual(waits(6), [0, 0, 0, 0, 0, 10_000]);
  for (let i = 0; i < 100; i++) { at += 1_800_000; assert.deepEqual(waits(1), [0]); }
});

test('the numbers where it can\'t be reached: the waits double up to a minute, not all programs wait the same, and once it works they begin anew', () => {
  const its = pacer(undefined, { now: () => 0, random: () => 0 });
  const waits = () => Array.from({ length: 8 }, () => its.missed());
  assert.deepEqual(waits(), [1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000]);
  for (let i = 0; i < 2000; i++) assert.equal(its.missed(), 60_000);
  its.made();
  assert.equal(its.missed(), 1000);
  assert.equal(pacer(undefined, { random: () => 0.999 }).missed() > 500, true);
});

for (const [what, off, on] of [
  ['Junction41 doesn\'t answer', (relay) => { relay.isUp = false; }, (relay) => { relay.isUp = true; }],
  ['the relay itself can\'t be reached', (relay) => { relay.isOpen = false; }, (relay) => { relay.isOpen = true; }],
  ['the relay is full', (relay) => { relay.refusal = { code: 'COMPUTE_EDGE_BUSY', statusCode: 503 }; }, (relay) => { relay.refusal = null; }],
]) {
  test(`while ${what} it is tried again with longer waits for as long as it takes, which is said once, and then the way in is back`, async (t) => {
    const relay = createRelay(t);
    const { said } = await line(t, { relay, pace: { ...QUICK, waitMs: 5, longestMs: 80 } });
    off(relay);
    relay.cut();
    const before = relay.asked.length;
    await ms(600);
    const tries = relay.asked.length - before;
    assert.ok(tries >= 7 && tries <= 50, `${tries} tries`);
    assert.equal(relay.place, null);
    on(relay);
    const from = Date.now();
    await relay.isThere();
    assert.ok(Date.now() - from < 200, `back after ${Date.now() - from} ms`);
    assert.equal(await relay.come('exit\n'), 'SSH-2.0-me\nexit\n');
    assert.equal(said.length, 2, said.join('\n'));
    assert.match(said[0], /relay can't be reached now .*It is tried again/);
    assert.match(said[1], /there again/);
    await relay.isThere();
    relay.cut();
    const cut = Date.now();
    await relay.isThere();
    assert.ok(Date.now() - cut < 60, 'the next one is made at once again');
  });
}

test('once it is let go, nothing is asked any more: neither while it waits, nor while an answer is on its way', async (t) => {
  const relay = createRelay(t);
  const { session } = await line(t, { relay, pace: { ...QUICK, waitMs: 30, longestMs: 30 } });
  relay.isUp = false;
  relay.cut();
  await until(() => relay.asked.length > 3);
  dropEdgeSockets(session);
  relay.isUp = true;
  const { length } = relay.asked;
  await ms(120);
  assert.deepEqual([relay.asked.length, relay.place], [length, null]);

  const other = createRelay(t);
  const its = await line(t, { relay: other });
  const ask = other.client.request;
  let isAsked = false;
  other.client.request = async (method, at) => { const is = await ask(method, at); if (method === 'POST') { isAsked = true; await ms(30); } return is; };
  other.cut();
  await until(() => isAsked);
  dropEdgeSockets(its.session);
  await ms(100);
  assert.equal(other.place, null, 'what came after it was let go is closed');
});

test('a line that broke before anybody looked after it is made again too', async (t) => {
  const relay = createRelay(t);
  const { port } = await createEcho(t);
  const attachOpts = { client: relay.client, jobId: 'job-1', signMessage: async () => 'sig', localPort: port };
  const session = await attachAndDial(attachOpts);
  await relay.isThere();
  relay.cut();
  await until(() => session.remote.closed);
  keepOutboundUntilBuyer(session, { attachOpts, pace: QUICK, log() {} });
  t.after(() => dropEdgeSockets(session));
  assert.equal(await relay.come('exit\n'), 'SSH-2.0-me\nexit\n');
});

test('while nobody may come in, the line isn\'t made again. It is, where there is more time after all', async (t) => {
  const relay = createRelay(t);
  let isOn = true;
  await line(t, { relay, isOn: () => isOn, pace: { ...QUICK, longestMs: 20 } });
  isOn = false;
  relay.cut();
  const { length } = relay.asked;
  await ms(100);
  assert.equal(relay.asked.length, length);
  isOn = true;
  await relay.isThere();
});

test('a line that ends while its new place is still being told is made again too, and the last place is told last', async (t) => {
  const relay = createRelay(t);
  const told = [];
  let isSlow = true;
  await line(t, { relay, onReattached: async ({ port }) => { while (isSlow) await ms(5); told.push(port); } });
  relay.cut();
  await until(() => relay.attached.length === 2 && relay.place);
  relay.cut();
  await until(() => relay.attached.length === 3 && relay.place);
  isSlow = false;
  await until(() => told.length === 2);
  assert.equal(told.at(-1), relay.place.port);
});

test('what a buyer sends before the computer has answered arrives whole', async (t) => {
  const relay = createRelay(t);
  await line(t, { relay });
  const much = `${'0123456789abcdef'.repeat(20_000)}\n`;
  const words = Array.from({ length: 5 }, () => much).join('');
  assert.equal((await relay.come(`${words}exit\n`)).length, `SSH-2.0-me\n${words}exit\n`.length);
});

test('a computer that doesn\'t take its buyer yet gets a moment, and after that the place is free for the next try', { timeout: 20_000 }, async (t) => {
  const relay = createRelay(t);
  const echo = await createEcho(t);
  await line(t, { relay, echo });
  echo.stop();
  const first = relay.come('exit\n');
  await ms(300);
  await createEcho(t, { port: echo.port });
  assert.equal(await first, 'SSH-2.0-me\nexit\n', 'it was only late');

  const gone = await createEcho(t);
  const other = createRelay(t);
  await line(t, { relay: other, echo: gone });
  gone.stop();
  assert.equal(await other.come('exit\n'), '');
  await createEcho(t, { port: gone.port });
  assert.equal(await other.come('exit\n'), 'SSH-2.0-me\nexit\n');
});
