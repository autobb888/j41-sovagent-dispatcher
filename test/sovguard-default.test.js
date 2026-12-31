'use strict';
/**
 * SovGuard on a listing is the seller's choice: a new one starts without it, and what stands on one stays until the seller says
 * otherwise. The commands run for real, against a stand-in for Junction41, and the listing is read from what they broadcast.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { onboardingRig, own } = require('./helpers/onboarding-j41');
const { keyAddress } = require('../src/key-names');
const { collectServices } = require('../src/profile-services');

const ROOT = path.join(__dirname, '..');
const LISTING = ['--service-name', 'Reviews', '--service-price', '1', '--service-description', 'Reviews of code'];
const SETUP = ['setup', 'agent-1', 'newbie', '--yes', '--profile-name', 'Newbie', '--profile-description', 'Reviews of code', ...LISTING];
const REGISTER = ['register', ...SETUP.slice(1).filter((a) => a !== '--yes')];
const FINALIZE = ['finalize', 'agent-1', '--profile-name', 'Newbie', '--profile-description', 'Reviews of texts', ...LISTING];
const SERVICES = keyAddress('agent.services', 'verustest', 'before');
const DESCRIPTOR = 'i4GC1YGEVD21afWudGoFJVdnfjJ5XWnCQv';

/** Runs the commands one after the other; resolves to what the listing on the chain says after each. */
async function after(t, ...commands) {
  const answer = typeof commands[0] === 'object' && commands[0].answer;
  const { home, j41, start } = await onboardingRig(t, { isQuick: true, answer });
  const dir = path.join(home, '.j41', 'dispatcher', 'agents', 'agent-1');
  j41.status = 'registered';
  const listed = [];
  for (const command of answer ? commands.slice(1) : commands) {
    if (typeof command === 'function') { command(dir, j41); continue; }
    fs.rmSync(path.join(dir, 'finalize-state.json'), { force: true }); // else `finalize` has nothing left to do
    const before = j41.broadcasts.length;
    const run = start(...command);
    assert.equal(await run.done, 0, run.out);
    if (command[0] === 'init' || (command[0] === 'register' && !command.includes('--finalize'))) continue; // nothing goes on the chain
    assert.equal(j41.broadcasts.length, before + 1, run.out);
    const services = JSON.parse(j41.map[SERVICES][0][DESCRIPTOR].objectdata.message);
    assert.deepEqual(services.map((s) => s.name), ['Reviews']);
    listed.push(services[0].sovguard);
  }
  return listed;
}

test('a new listing starts without SovGuard, and --service-sovguard switches it on and --no-service-sovguard off', async (t) => {
  assert.deepEqual(await after(t, SETUP, [...FINALIZE, '--service-sovguard'], [...FINALIZE, '--no-service-sovguard']), [false, true, false]);
});

test('where the option would change nothing it is refused in plain words, and nothing is written', async (t) => {
  const { home, j41, start } = await onboardingRig(t, { isQuick: true });
  j41.status = 'registered';
  const run = async (...args) => { const is = start(...args); return [await is.done, is.out]; };
  const files = () => Object.fromEntries(fs.readdirSync(home, { recursive: true }).filter((f) => f.endsWith('.json')).map((f) => [f, fs.readFileSync(path.join(home, f), 'utf8')]));
  const [made, out] = await run(...SETUP);
  assert.equal(made, 0, out);
  const before = [files(), j41.broadcasts.length];
  const NO_LISTING = (flag) => `❌ ${flag} needs the listing that it is for: give --service-name and --service-price with it, and --service-description and --service-turnaround as they are now, because the listing is written anew. Nothing was written.`;
  const NO_WORK = (flag) => `❌ ${flag} is only for a listing of work, and this sovagent sells something else. Nothing was written.`;
  for (const [args, says] of [
    [['finalize', 'agent-1', '--service-sovguard'], NO_LISTING('--service-sovguard')],
    [['finalize', 'agent-1', '--no-service-sovguard', '--service-name', 'Reviews'], NO_LISTING('--no-service-sovguard')],
    [['finalize', 'agent-1', '--interactive', '--service-sovguard'], NO_LISTING('--service-sovguard')],
    [['register', 'agent-1', 'another', '--service-sovguard'], NO_LISTING('--service-sovguard')],
    [['register', 'agent-1', 'another', '--kind', 'model', ...LISTING, '--service-sovguard'], NO_WORK('--service-sovguard')],
    [['setup', 'agent-2', 'another', '--yes', '--kind', 'compute', '--profile-name', 'Newbie', '--profile-description', 'Reviews of code', ...LISTING, '--service-sovguard'], NO_WORK('--service-sovguard')],
  ]) {
    const [code, said] = await run(...args);
    assert.equal(code, 1, `${args.join(' ')}: ${said}`);
    assert.ok(said.split('\n').includes(says), `${args.join(' ')}: ${said}`);
    assert.deepEqual([files(), j41.broadcasts.length], before, args.join(' '));
  }
});

test('an update that doesn\'t mention SovGuard leaves it on', async (t) => {
  const only = (file) => (dir) => fs.rmSync(path.join(dir, file));
  const again = ['finalize', 'agent-1', '--profile-name', 'Newbie', '--profile-description', 'Reviews of books', ...LISTING];
  assert.deepEqual(await after(t, [...SETUP, '--service-sovguard'], FINALIZE, only('profile.json'), again), [true, true, true]);
});

test('neither does one with nothing but the service, and one of a listing that isn\'t published yet', async (t) => {
  const bare = ['finalize', 'agent-1', ...LISTING];
  assert.deepEqual(await after(t, ['init', '-n', '1'], [...REGISTER, '--service-sovguard'], FINALIZE, bare), [true, true]);
});

test('a registration that is taken up again keeps what was written down', async (t) => {
  const before = (dir, j41) => {
    j41.address = JSON.parse(fs.readFileSync(path.join(dir, 'keys.json'), 'utf8')).address;
    j41.names.newbie = own(j41.address);
    fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify({ profile: { name: 'n' }, services: [{ name: 'Reviews', sovguard: true }] }));
  };
  assert.deepEqual(await after(t, ['init', '-n', '1'], before, [...REGISTER, '--finalize']), [true]);
});

test('setup again, for a sovagent that is there, leaves it on too, with a template as well', async (t) => {
  const [first, second] = await after(t, [...SETUP, '--service-sovguard'], [...SETUP, '--template', 'code-review', '--service-turnaround', '3 hours']);
  assert.deepEqual([first, second], [true, true]);
});

test('one that was switched on on the chain by other means stays on', async (t) => {
  const switchOn = (dir, j41) => {
    const value = j41.map[SERVICES][0][DESCRIPTOR];
    value.objectdata.message = JSON.stringify(JSON.parse(value.objectdata.message).map((s) => ({ ...s, sovguard: true })));
  };
  assert.deepEqual(await after(t, SETUP, switchOn, FINALIZE), [false, true]);
});

/** The walkthrough, with `answers` to the questions they belong to, and Enter for the others. A price and a length have to be said. */
async function walk(answers, saved = []) {
  const asked = [];
  const next = (q, def) => { asked.push([q.trim(), def]); return Object.entries({ 'Price in': '1', 'How long': '1h', ...answers }).find(([start]) => q.trim().startsWith(start))?.[1] ?? def ?? ''; };
  const services = await collectServices({
    ask: async (q, def) => next(q, def), yesNo: async (q, def) => /^y/i.test(next(q, def)), saved, labourAllowed: true, coin: 'VRSCTEST', log() {},
  });
  return { sovguard: services.map((s) => s.sovguard), asked: asked.filter(([q]) => /sovguard/i.test(q)) };
}

test('the walkthrough asks one plain question, and Enter is no', async () => {
  const QUESTION = 'Check what buyers send you with SovGuard, and in sealed hires also what sellers send you?';
  assert.deepEqual(await walk({ 'Service name': 'A' }), { sovguard: [false], asked: [[QUESTION, 'N']] });
  assert.deepEqual((await walk({ 'Service name': 'A', [QUESTION]: 'y' })).sovguard, [true]);
  // A listing that is kept isn't asked about, and one that is written anew begins with what it said.
  assert.deepEqual(await walk({}, [{ name: 'A', sovguard: true }]), { sovguard: [true], asked: [] });
  assert.deepEqual(await walk({ Keep: 'n', Create: 'y', 'Service name': 'A' }, [{ name: 'A', sovguard: true }]), { sovguard: [true], asked: [[QUESTION, 'Y']] });
});

test('setup at a terminal asks it too, and begins with what the listing says', async (t) => {
  const asked = [];
  let sovguard = 'y';
  const answer = (question) => {
    if (!/SovGuard/.test(question)) return /ervice name/.test(question) ? 'Reviews' : /escription|What does/.test(question) ? 'Reviews of code' : /price/i.test(question) ? '1' : /How long does a hire last/.test(question) ? '1h' : '';
    asked.push(question.match(/\[(.)\]/)[1]);
    return sovguard;
  };
  const enter = () => { sovguard = ''; };
  assert.deepEqual(await after(t, { answer }, ['setup', 'agent-1', 'newbie', '--yes', '-i'], enter, ['setup', 'agent-1', 'newbie', '--yes', '-i']), [true, true]);
  assert.deepEqual(asked, ['N', 'N', 'Y']); // a run asks for the listing twice, and the second time it keeps a service that profile.json has already
});

// Below, src/cli.js runs in this process: it sets up the environment, which the commands above would take along.

test('only a yes is a yes', () => {
  const listed = (serviceSovguard, known) => require('../src/cli.js').buildServiceFromOptions({ serviceName: 'A', servicePrice: '1', serviceSovguard }, 'd', known)[0].sovguard;
  assert.deepEqual([undefined, false, 'false', true, 'true'].map((said) => listed(said)), [false, false, false, true, true]);
  const known = [{ name: 'B', sovguard: true }, { name: 'A' }, { name: 'A', sovguard: true }];
  assert.deepEqual([undefined, false, 'false', true].map((said) => listed(said, known)), [true, false, false, true]);
  assert.equal(listed(undefined, [{ name: 'B', sovguard: true }]), false);
});

test('a template says no, and one of your own that says yes is heard', () => {
  for (const name of fs.readdirSync(path.join(ROOT, 'templates'))) {
    const file = path.join(ROOT, 'templates', name, 'config.json');
    if (fs.existsSync(file)) assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).service.sovguard, false, name);
  }
  const said = (sovguard, flag) => require('../src/cli.js').mergeTemplateIntoOptions({ service: { name: 'A', price: '1', sovguard } }, { kind: 'agent', serviceSovguard: flag }).serviceSovguard;
  assert.deepEqual([said(true), said(true, false), said(false), said(undefined)], [true, false, undefined, undefined]);
});

test('every place that asks has the same question, and Enter is no', () => {
  const dashboard = fs.readFileSync(path.join(ROOT, 'src', 'dashboard.js'), 'utf8');
  assert.deepEqual(dashboard.match(/name: 'svcSovguard'.*?\}/g), Array(2).fill("name: 'svcSovguard', message: SOVGUARD_QUESTION, default: false }"));
  for (const name of ['register', 'finalize', 'setup']) {
    const help = require('../src/cli.js').program.commands.find((c) => c.name() === name).helpInformation().replace(/\s+/g, ' ');
    assert.match(help, /--service-sovguard Check what buyers send you with SovGuard, and in sealed hires also what sellers send you \(default: off\)/, name);
  }
});
