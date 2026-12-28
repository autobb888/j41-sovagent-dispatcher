'use strict';
/** Which commands wait for this dispatcher's node, and for what (src/signer/commands.js). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'signing-commands-'));
process.env.J41_NETWORK = 'verustest';
process.env.NODE_ENV = 'test'; // cli.js gives its commands, and runs none
test.after(() => fs.rmSync(process.env.HOME, { recursive: true, force: true }));
const { program } = require('../src/cli.js');
const { needs } = require('../src/node/room');
const { chooseHere, needOf, NEEDS, waitBefore } = require('../src/signer/commands');

const names = (at, before = '') => at.commands.flatMap((c) => [`${before}${c.name()}`, ...names(c, `${before}${c.name()} `)]);
/** A command as the program has it, called with that. */
const called = (name, args = [], options = {}) => {
  const [first, second] = name.split(' ');
  const parent = { name: () => first, parent: { name: () => 'j41-dispatcher', parent: null } };
  return { name: () => second ?? first, parent: second ? parent : parent.parent, args, opts: () => options };
};

test('each one that waits is there', () => {
  const all = names(program);
  assert.deepEqual(Object.keys(NEEDS).filter((name) => !all.includes(name)), []);
  assert.deepEqual(needOf(Object.assign(program.commands.find((c) => c.name() === 'datasets').commands.find((c) => c.name() === 'publish'), { args: ['x'] })), 'money', 'by the program\'s own command');
});

test('the commands that make a key take --light, and what the pages say a node needs is what the program looks for', () => {
  const light = names(program).filter((name) => {
    const at = name.split(' ').reduce((c, part) => c.commands.find((x) => x.name() === part), program);
    return at.options.some((o) => o.long === '--light');
  });
  assert.deepEqual(light.sort(), ['buyer add', 'init', 'quickstart', 'setup']);
  const { setup, stays, memory: [least, most], peak } = needs('verustest');
  const page = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8').replaceAll('\n   ', ' ');
  assert.ok(page.includes(`${setup} GB free on the disk during the setup and ${stays} GB for good, ${least} to ${most} GB of memory, at times ${peak}`));
  assert.ok(page.includes(`**${setup} GB free on the disk.**`) && page.includes(`and ${stays} GB stay.`));
});

test('what pays or writes on the chain waits for money, what only signs waits for less, and what looks waits for nothing', () => {
  const of = (list) => list.map(([name, ...o]) => [`${name} ${(o[0] ?? []).join(' ')} ${JSON.stringify(o[1] ?? {})}`, needOf(called(name, ...o))]);
  const money = [['pay', ['me', 'job']], ['hire', ['me', 'x@'], { pay: true }], ['wallet', ['send', 'a', 'b', '1']], ['wallet', ['pass-on', 'a']], ['keys', ['move']], ['offer', ['set', 'a', 'o']], ['packs', ['add', 'a']], ['buyer empty', ['a']], ['deactivate', ['a']]];
  const texts = [['hire', ['me', 'x@']], ['guest add', ['a']], ['deactivate', ['a'], { platformOnly: true }]];
  const nothing = [['wallet', []], ['wallet', ['list']], ['wallet', ['sweep', 'a'], { dryRun: true }], ['keys', ['move'], { dryRun: true }], ['offer', ['list', 'a']], ['packs', ['list', 'a']], ['pay', ['me', 'job'], { json: true }], ['node status'], ['node setup'], ['refunds', ['list']], ['toString']];
  assert.deepEqual([...of(money).map(([, need]) => need), ...of(texts).map(([, need]) => need), ...of(nothing).map(([, need]) => need)], [...money.map(() => 'money'), ...texts.map(() => 'texts'), ...nothing.map(() => null)]);
});

test('--light against the environment: refused, because light would be saved and the node would sign', async (t) => {
  process.env.J41_SIGNING_MODE = 'full';
  t.after(() => { delete process.env.J41_SIGNING_MODE; });
  const { doorHere } = require('../src/signer/here');
  await assert.rejects(chooseHere({ door: doorHere(), isLight: true }), { code: 'SIGNING_ENV' });
  assert.equal(fs.existsSync(path.join(process.env.HOME, '.j41', 'dispatcher', 'config.toml')), false, 'nothing is saved');
});

test('where our own code signs, no command waits', () => {
  for (const mode of ['light', null]) assert.equal(waitBefore(called('pay', ['me', 'job']), { door: { state: () => ({ mode }) }, stop: assert.fail }), undefined);
});
