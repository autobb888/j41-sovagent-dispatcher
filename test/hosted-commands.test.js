'use strict';
/** The commands of this program, for a sovagent that is run here for somebody: each one is sorted, and those that aren't the host's to do say no. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { HOME, agentsDir, door, layOut, GUEST } = require('./helpers/guest-home');
const skills = require('../src/skills/command');
const { registerSkillCommands } = skills;
let skillParts;
skills.registerSkillCommands = (program, parts) => { skillParts = parts; return registerSkillCommands(program, parts); };
const cli = require('../src/cli.js');
const { SORTED, refusal } = require('../src/hosting/commands');

test.before(() => layOut());

const names = (at, before = '') => at.commands.flatMap((c) => [`${before}${c.name()}`, ...names(c, `${before}${c.name()} `)]);
const no = (name, args = [], options = {}) => refusal({ name, args, options }, { agentsDir, door });

test('every command is sorted, and none is sorted that isn\'t there', () => {
  const all = names(cli.program);
  assert.deepEqual(all.filter((n) => !Object.hasOwn(SORTED, n)), [], 'say in src/hosting/commands.js what it does for a guest');
  assert.deepEqual(Object.keys(SORTED).filter((n) => !all.includes(n)), []);
  assert.equal(no('made-up', ['guest']).code, 'GUEST_CANT', 'one that nobody sorted is refused');
  assert.equal(no('made-up', ['mine']), null);
});

const REFUSED = [
  ['hire', ['guest', 'seller@']], ['pay', ['guest', 'job']], ['extend', ['guest', 'job']], ['access', ['guest', 'x@']], ['chat', ['guest', 'x@']], ['review', ['guest', 'job']], ['pay-rework', ['guest', 'job']], ['reactivate', ['guest', 'job']],
  ['harness', ['add', 'x'], { as: 'guest' }], ['wanted', ['post', 'guest']], ['wanted', ['answer', 'guest', 'card', 'data']], ['post-bounty', ['guest']], ['apply-bounty', ['guest', 'b']], ['my-bounties', ['guest']],
  ['update-profile', ['guest']], ['service-price', ['guest', 's']], ['service-remove', ['guest', 's']], ['listing terms', ['guest', 'l']], ['offer', ['set', 'guest', 'o']], ['offer', ['retire', 'guest', 'o']], ['sales-mode', ['guest', 'invite']],
  ['register', ['guest', 'n']], ['setup', ['guest', 'n']], ['finalize', ['guest']], ['recover', ['guest']], ['api-setup', ['guest']], ['data-setup', ['guest']], ['datasets publish', ['guest']], ['rental-setup', ['guest']], ['tunnel-setup', ['guest']],
  ['packs', ['add', 'guest', 'l']], ['packs', ['remove', 'guest', 'l', 'p']], ['site', ['add', 'guest', 'l']], ['activate', ['guest']], ['deactivate', ['guest']], ['set-authorities', ['guest']],
  ['keys', ['move', 'guest']], ['brand', ['offer', 'guest', 'x@']], ['brand', ['offer', 'mine', 'guest']], ['brand', ['sign', 'guest']], ['respond-dispute', ['job'], { agent: 'guest', action: 'refund' }], ['respond-dispute', ['job'], { agent: 'guest', action: 'rework', reworkCost: '0.5' }], ['z-address', ['guest']], ['shield-proof', ['guest']], ['pay-shielded', ['guest', 'job']],
  ['wallet', ['sweep', 'guest']], ['wallet', ['send', 'guest', 'mine', '1']],
  ['skill publish', ['guest', 'folder']], ['skill get', ['seller@', 's'], { as: 'guest' }], ['skill result', ['s'], { as: 'guest' }],
];
const FREE = [
  ['wallet', ['list']], ['wallet', ['show', 'guest']], ['wallet', ['send', 'mine', 'guest', '1']], ['offer', ['list', 'guest']], ['offer', ['show', 'guest', 'o']], ['packs', ['list', 'guest']], ['packs', ['stop', 'guest']], ['brand', ['links', 'guest']],
  ['availability', ['guest', 'off']], ['accept-job', ['guest', 'job']], ['decline', ['guest', 'job']], ['inspect', ['guest']], ['doctor', ['guest']], ['logs', ['job'], { agent: 'guest' }], ['sealed', ['list'], { agent: 'guest' }], ['respond-dispute', ['job'], { agent: 'guest', action: 'rejected', reworkCost: '0' }], ['respond-dispute', ['job'], { agent: 'guest', action: 'rework', reworkCost: '0' }],
  ['warnings', ['guest']], ['refunds', ['list']], ['skill add', ['guest']], ['skill get', ['guest', 's'], { as: 'mine' }], ['hire', ['mine', 'guest']], ['wanted', ['list', 'guest']], ['start', []], ['keys', ['move'], { all: true }],
];

test('what isn\'t the host\'s to do says no, by any name of the guest, and does it for one\'s own', () => {
  for (const [name, args, options] of REFUSED) {
    for (const called of ['guest', 'guest.agentplatform@', 'guest.agentplatform', 'GUEST.agentplatform@', GUEST]) {
      const swap = (v) => (v === 'guest' ? called : v);
      const is = no(name, args.map(swap), Object.fromEntries(Object.entries(options ?? {}).map(([k, v]) => [k, swap(v)])));
      assert.equal(is?.code, 'GUEST_CANT', `${name} ${args.join(' ')} as ${called}`);
      assert.match(is.message, /^guest is run here for Ann@\. .+\.$/);
    }
    const own = (v) => (v === 'guest' ? 'mine' : v);
    if (name !== 'rental-setup') assert.equal(no(name, args.map(own), Object.fromEntries(Object.entries(options ?? {}).map(([k, v]) => [k, own(v)]))), null, `${name} for one's own`);
  }
  for (const [name, args, options] of FREE) assert.equal(no(name, args, options), null, `${name} ${args.join(' ')}`);
});

test('no computer is rented out beside a guest', () => {
  assert.equal(no('rental-setup', ['mine']).code, 'GUEST_COMPUTER');
  const file = path.join(agentsDir, 'guest', 'guest.json');
  const was = fs.readFileSync(file, 'utf8');
  try {
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(was), step: 'gone' }));
    assert.equal(no('rental-setup', ['mine']), null);
  } finally { fs.writeFileSync(file, was); }
});

test('what sells no packs says so in one sentence', () => {
  assert.equal(no('packs', ['add', 'guest', 'l']).message, 'guest is run here for Ann@. A sovagent that is run for somebody sells no packs yet.');
});

test('it stays the owner\'s after the end, and where it can\'t be read whose it is', () => {
  const file = path.join(agentsDir, 'guest', 'agent-config.json');
  const was = fs.readFileSync(file, 'utf8');
  try {
    fs.writeFileSync(file, JSON.stringify({ guest: { owner: 'x', agreement: 'agreement-1' } }));
    assert.equal(no('wallet', ['sweep', 'guest']).code, 'GUEST_CANT');
    fs.writeFileSync(file, JSON.stringify({ guest: { ...JSON.parse(was).guest, endedAt: '2026-12-26T00:00:00.000Z' } }));
    assert.equal(no('wallet', ['sweep', 'guest']).code, 'GUEST_CANT');
  } finally { fs.writeFileSync(file, was); }
});

const run = (...args) => spawnSync(process.execPath, ['--require', path.join(__dirname, 'helpers', 'no-network.js'), path.join(__dirname, '..', 'src', 'cli.js'), ...args], { env: { ...process.env, HOME, NODE_ENV: '', J41_SIGNING_MODE: 'light' }, encoding: 'utf8', timeout: 30_000 });

test('the program itself stops before it does anything', () => {
  for (const args of [['wallet', 'sweep', 'guest', '--yes'], ['deactivate', 'guest'], ['keys', 'move', 'guest', '--yes'], ['service-remove', 'guest', 'l']]) {
    const is = run(...args);
    assert.equal(is.status, 1, args.join(' '));
    assert.match(is.stderr, /❌ guest is run here for Ann@\. /, args.join(' '));
    assert.equal(is.stdout, '', args.join(' '));
  }
  const json = run('hire', 'guest', 'seller@', '--json', '--yes');
  assert.equal(json.status, 1);
  assert.equal(JSON.parse(json.stdout).code, 'GUEST_CANT');
  assert.equal(JSON.parse(json.stdout).ok, false);
});

test('what goes over every sovagent leaves a guest out', () => {
  const swept = run('wallet', 'sweep', '--all', '--yes', '--json').stdout;
  assert.match(swept, /mine/);
  assert.doesNotMatch(swept, /guest/);
  for (const args of [['activate-all'], ['deactivate-all']]) {
    const is = run(...args);
    assert.match(is.stdout + is.stderr, /mine/, args.join(' '));
    assert.doesNotMatch(is.stdout + is.stderr, /guest/, args.join(' '));
  }
});

test('who can buy here is one\'s own, so the one that buys where nobody is named isn\'t a guest', () => {
  assert.deepEqual(JSON.parse(run('buyers', '--json').stdout).data.map((b) => b.buyerAgentId), ['mine']);
  assert.deepEqual(skillParts.listRegisteredAgents(), ['mine']);
});

test('keys move --all leaves a guest out', async (t) => {
  const moved = [];
  t.mock.method(require('../src/keys-move'), 'runKeysMove', async ({ agents }) => { moved.push(...agents.map((a) => a.id)); return true; });
  t.mock.method(process, 'exit', () => {});
  await cli.program.parseAsync(['keys', 'move', '--all', '--yes'], { from: 'user' });
  assert.deepEqual(moved, ['mine']);
});
