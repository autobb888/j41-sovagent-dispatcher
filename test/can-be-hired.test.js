'use strict';
/** `doctor` says of each sovagent that sells work whether it can be hired now, and if not what to do (sealed-hires/can-be-hired.js). */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { hiredNow } = require('../src/sealed-hires/can-be-hired');
const { HireError } = require('../src/sealed-hires/errors');
const { createCliScene, SELLER } = require('./helpers/sealed-cli-scene');
const { identityOf, LISTING } = require('./helpers/sealed-seller-scene');

const NOW = 1_800_000_000_000;
const binding = ({ who = SELLER, epoch = 3, caps = 'accept-v1,hires-v2', until = NOW / 1000 + 60 } = {}) => `J41-KEY-V2|intake|j41-seal-v2|${who}|-|${epoch}|${'a'.repeat(86)}|${'0'.repeat(64)}|${caps}|${until}|1`;
const identity = (o) => ({ identityaddress: SELLER, ...identityOf([LISTING], o) });
/** All is well, but for what a test says. */
const all = (o = {}) => ({
  id: 'shop', iAddress: SELLER, isRunning: true, isOn: true, now: () => NOW, epochs: () => [{ epoch: 3 }], sovguardTrouble: async () => null, ...o,
  published: { sellsWork: async () => true, marks: async () => [true, true], identity: async () => identity(), ...o.published }, client: () => ({ getKeyBinding: async () => o.served ?? { binding: binding() } }),
});
const says = async (o) => { const { canBe, code, text } = await hiredNow(all(o)); return [canBe, code, text]; };
const isNot = async (o, code, text) => {
  const is = await says(o);
  assert.deepEqual(is.slice(0, 2), [false, code]);
  assert.match(is[2], /^shop can't be hired now\. /);
  assert.match(is[2], text);
  assert.ok(!is[2].includes('<sovagent>'), is[2]);
};

test('one whose listing, mark and key are there, with its dispatcher running, can be hired; who reads its hires is said', async () => {
  assert.deepEqual(await says(), [true, null, 'shop can be hired now. No server of Junction41 can read its hires']);
});

test('each thing in the way is named, with what to do', async () => {
  await isNot({ isOn: false }, 'OFF', /mainnet/);
  await isNot({ published: { sellsWork: async () => false } }, 'NOTHING_FOR_SALE', /j41-dispatcher inspect shop/);
  await isNot({ isRunning: false }, 'NOT_RUNNING', /j41-dispatcher start/);
  const unmarked = { marks: async () => [true, false], identity: async () => identity({ isMarked: false }) };
  await isNot({ published: unmarked }, 'MARK_WAITS', /writes the mark in the next minutes/);
  await isNot({ published: unmarked, isRunning: false }, 'NOT_RUNNING', /start/);
  await isNot({ sovguardTrouble: async () => 'SOVGUARD_NOT_THERE' }, 'SOVGUARD_NOT_THERE', /sovguard/i);
  for (const served of [{ binding: null }, { binding: binding({ caps: 'accept-v1' }) }, { binding: binding({ until: NOW / 1000 - 1 }) }, { binding: binding({ who: 'iSomebodyElse' }) }]) await isNot({ served }, 'KEY_WAITS', /sends the key in the next minutes/);
  await isNot({ served: { binding: null }, isRunning: false }, 'NOT_RUNNING', /start/);
  await isNot({ epochs: () => [{ epoch: 2 }] }, 'HIRE_ELSEWHERE', /j41-dispatcher sealed take-over shop/);
  await isNot({ epochs: () => [], isRunning: false }, 'HIRE_ELSEWHERE', /take-over/);
});

test('nobody has its key: a 404 is an answer. Where nobody can be asked it is said that it isn\'t known, and never that it can be hired', async () => {
  const failing = (e) => ({ ...all(), client: () => ({ getKeyBinding: async () => { throw e; } }) });
  assert.equal((await hiredNow(failing(Object.assign(new Error('x'), { statusCode: 404 })))).code, 'KEY_WAITS');
  for (const o of [failing(Object.assign(new Error('x'), { statusCode: 502 })), all({ published: { sellsWork: async () => { throw new HireError('HIRE_LISTING_UNSURE'); } } }), all({ epochs: () => { throw new Error('damaged'); } })]) {
    const is = await hiredNow(o);
    assert.equal(is.canBe, null);
    assert.match(is.text, /^shop: it isn't known now whether it can be hired/);
  }
});

test('doctor: a line for each sovagent of this computer that sells work, asked without its passphrase', async (t) => {
  const x = await createCliScene(t);
  await x.program.poll();
  x.shop();
  const lines = async () => (await x.run(['doctor'], { typed: '', env: { J41_KEYS_PASSPHRASE: '' } })).stdout.split('\n').filter((l) => /hired/.test(l));
  const [line, ...more] = await lines();
  assert.match(line, /shop can't be hired now\. The dispatcher doesn't run, so nobody would answer\. Start it: j41-dispatcher start/);
  assert.deepEqual(more.filter((l) => !l.includes(line.trim().slice(line.trim().indexOf('shop')))), [], 'the sovagent that only buys has none');
  const one = await x.run(['doctor', 'shop'], { typed: '' });
  assert.match(one.stdout, /❌ shop[^\n]*\n(?: +[✗⚠][^\n]*\n)* +✗ \[not_running\] The dispatcher doesn't run, so nobody would answer → Start it: j41-dispatcher start/, one.stdout + one.stderr);
  assert.equal(one.status, 1);
  x.nodeIsDown = true;
  assert.deepEqual(await lines(), [], 'whether it sells anything isn\'t known here either');
  fs.writeFileSync(path.join(x.dir, 'agents', 'shop', 'profile.json'), JSON.stringify({ profile: { name: 'shop' }, services: [LISTING] }));
  assert.match((await lines())[0], /shop: it isn't known now whether it can be hired/);
});
