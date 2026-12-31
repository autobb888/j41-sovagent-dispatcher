'use strict';
/**
 * A setup writes on the identity what the seller said, and nothing in their name besides: no judge, no trust level, no promise
 * of a refund. What stands there already stays. The commands run for real, against a stand-in for Junction41.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { onboardingRig } = require('./helpers/onboarding-j41');
const { keyAddress } = require('../src/key-names');

const DESCRIPTOR = 'i4GC1YGEVD21afWudGoFJVdnfjJ5XWnCQv';
const SETUP = ['setup', 'agent-1', 'newbie', '--yes'];
const FLAGS = [...SETUP, '--profile-name', 'Newbie', '--profile-description', 'Reviews of code', '--service-name', 'Reviews', '--service-price', '1', '--service-description', 'd'];
const at = (name) => keyAddress(name, 'verustest', 'before');
const NAMES = { policy: 'terms.policy', session: 'terms.session', dispute: 'terms.dispute', markup: 'agent.markup', services: 'agent.services' };

/** What stands on the identity under those five keys; undefined for one that isn't there. */
const said = (map) => Object.fromEntries(Object.entries(NAMES).map(([word, name]) => [word, map[at(name)] && JSON.parse(map[at(name)].at(-1)[DESCRIPTOR].objectdata.message)]));
const put = (map, word, value) => { map[at(NAMES[word])] = [{ [DESCRIPTOR]: { version: 1, flags: 96, mimetype: 'text/plain', objectdata: { message: JSON.stringify(value) }, label: at(NAMES[word]) } }]; };

/** A terminal at which Enter is pressed, but for `answers` by the start of the question. */
async function seller(t, answers = {}) {
  const asked = [];
  const words = { ...answers };
  const answer = (question) => {
    asked.push(question.trim());
    const own = Object.entries(words).find(([start]) => question.trim().startsWith(start));
    return own ? own[1] : /ervice name/.test(question) ? 'Reviews' : /escri|What does/.test(question) ? 'Reviews of code' : /price/i.test(question) ? '1' : /How long does a hire last/.test(question) ? '1h' : '';
  };
  const rig = await onboardingRig(t, { isQuick: true, answer });
  rig.j41.status = 'registered';
  const dir = path.join(rig.home, '.j41', 'dispatcher', 'agents', 'agent-1');
  const run = async (...args) => {
    fs.rmSync(path.join(dir, 'finalize-state.json'), { force: true }); // else `finalize` has nothing left to do
    const r = rig.start(...args);
    assert.equal(await r.done, 0, r.out);
    return { ...said(rig.j41.map), out: r.out };
  };
  return { j41: rig.j41, dir, asked, words, run };
}
const PROMISES = /max tokens|trust|judge|arbitration|private mode|data policy|data handling|refund|messages per|file size|images per|default response/i;

test('at a terminal with nothing but Enter: no promise is asked for or written, and what stands there already stays', async (t) => {
  const { j41, asked, run } = await seller(t);
  const first = await run(...SETUP, '-i');
  assert.deepEqual(first.policy, { kind: 'agent' });
  assert.deepEqual([first.dispute, first.session], [undefined, undefined]);
  assert.equal(first.markup, undefined, 'nobody said it, so nothing comes on top');
  assert.deepEqual(Object.keys(first.services[0]).filter((k) => /refund|window|private/i.test(k)), []);
  assert.deepEqual(asked.filter((q) => PROMISES.test(q)), []);

  // A seller of before has all of it, and some of it is their own word.
  const before = {
    policy: { datapolicy: 'ephemeral', trustlevel: 'audited', disputeresolution: 'platform', kind: 'agent', later: 1 },
    dispute: { defaultAction: 'refund', maxReworkCycles: 5, systemCrashRefund: 50 },
    session: { duration: 3600, messageLimit: 7 },
    markup: 9,
    services: [{ ...first.services[0], resolutionWindow: 72, refundPolicy: { policy: 'fixed', percent: 100 }, privateMode: true }],
  };
  for (const [word, value] of Object.entries(before)) put(j41.map, word, value);
  const { out: _out, ...after } = await run(...SETUP, '-i');
  assert.deepEqual(after, before);
});

test('what the seller says of the terms is written, and the rest of the chain\'s stays', async (t) => {
  const { j41, asked, words, run } = await seller(t, { 'Say something of it yourself': 'y', 'What does more time cost': '20', 'How many tokens does your price hold': '50000', 'How often does a buyer get the work done again': '4' });
  const first = await run(...SETUP, '-i');
  assert.deepEqual([first.policy, first.dispute, first.session, first.markup], [{ kind: 'agent' }, { maxReworkCycles: 4 }, { tokenLimit: 50000 }, 20]);
  assert.deepEqual(asked.filter((q) => PROMISES.test(q)), []);
  put(j41.map, 'dispute', { maxReworkCycles: 4, systemCrashRefund: 0 });
  words['How often does a buyer get the work done again'] = ''; // nothing said: what stands there stays
  words['What does more time cost'] = '30';
  const again = await run(...SETUP, '-i');
  assert.deepEqual([again.dispute, again.markup], [{ maxReworkCycles: 4, systemCrashRefund: 0 }, 30]);
});

test('with flags: only what they say', async (t) => {
  const { j41, run } = await seller(t);
  const first = await run(...FLAGS);
  assert.deepEqual([first.policy, first.dispute, first.session, first.markup], [{ kind: 'agent' }, undefined, undefined, undefined]);
  assert.deepEqual(Object.keys(first.services[0]).filter((k) => /refund|window|private/i.test(k)), []);
  put(j41.map, 'dispute', { maxReworkCycles: 1 });
  const again = await run(...FLAGS, '--trust-level', 'basic', '--session-message-limit', '9');
  assert.deepEqual([again.policy, again.dispute, again.session], [{ kind: 'agent', trustlevel: 'basic' }, { maxReworkCycles: 1 }, { messageLimit: 9 }]);
  const third = await run(...FLAGS);
  assert.deepEqual([third.policy, third.session], [{ kind: 'agent', trustlevel: 'basic' }, { messageLimit: 9 }]);
  assert.match(third.out, /as on chain.*trustlevel/i);
});

test('a service that is written anew with flags keeps what an older version wrote for it', async (t) => {
  const { j41, dir, run } = await seller(t);
  const old = { privateMode: true, resolutionWindow: 60, refundPolicy: { policy: 'fixed', percent: 100 } };
  const had = { ...(await run(...FLAGS)).services[0], ...old };
  put(j41.map, 'services', [had]);
  const file = path.join(dir, 'published-listing.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  Object.assign(saved.services[0], old);
  fs.writeFileSync(file, JSON.stringify(saved));
  fs.rmSync(path.join(dir, 'profile.json')); // an older setup left none
  assert.deepEqual((await run('finalize', 'agent-1', ...FLAGS.slice(4), '--service-category', 'writing')).services, [{ ...had, category: 'writing' }]);
});

test('setup once more with one service keeps the others that stand in profile.json', async (t) => {
  const { dir, run } = await seller(t);
  await run(...FLAGS);
  const file = path.join(dir, 'profile.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  saved.services.push({ ...saved.services[0], name: 'Letters' });
  fs.writeFileSync(file, JSON.stringify(saved));
  await run(...FLAGS);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).services.map((s) => s.name).sort(), ['Letters', 'Reviews']);
});

test('a service that a person takes out in the walkthrough of setup is out of profile.json too', async (t) => {
  const { dir, words, run } = await seller(t);
  await run(...FLAGS);
  const file = path.join(dir, 'profile.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  saved.services.push({ ...saved.services[0], name: 'Letters' });
  fs.writeFileSync(file, JSON.stringify(saved));
  words['Keep "Letters"'] = 'n';
  await run(...SETUP, '-i');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).services.map((s) => s.name), ['Reviews']);
});

test('a listing whose update waits for its block isn\'t called updated yet; an older Junction41 says nothing of it, and all is as before', async (t) => {
  const { j41, run } = await seller(t);
  const answers = [{ refreshed: true, waitsForBlock: true }, { refreshed: true }];
  const refresh = () => [200, { data: answers.shift() }];
  j41.more = new Proxy(j41.more, { get: (more, at) => (/^POST \/v1\/agents\/[^/]+\/refresh$/.test(at) ? refresh : more[at]) });
  const waits = (await run(...FLAGS)).out;
  assert.match(waits, /Your update is sent and waits for its block\. Junction41 takes it over by itself some minutes after that\. There is nothing more to do\./);
  assert.doesNotMatch(waits, /marketplace updated/);
  const before = (await run('finalize', 'agent-1', ...FLAGS.slice(4), '--service-category', 'writing')).out;
  assert.match(before, /Backend refreshed — marketplace updated/);
  assert.doesNotMatch(before, /waits for its block/);
});

test('--service-private-mode never did anything: it isn\'t offered, and a command that still has it goes on and says so', async (t) => {
  const { run } = await seller(t);
  const { services, out } = await run(...FLAGS, '--service-private-mode');
  assert.equal('privateMode' in services[0], false);
  assert.equal(out.match(/--service-private-mode/g).length, 1, out);
  assert.match(out, /--service-private-mode has no effect/);
  const { program } = require('../src/cli.js');
  // Nor does the help call the number of tokens a limit: it only sets what more of them cost.
  for (const name of ['register', 'finalize', 'setup']) assert.doesNotMatch(program.commands.find((c) => c.name() === name).helpInformation(), /private-mode|max tokens/i, name);
});

test('a template of your own has no limit that nobody asked for', () => {
  const dashboard = fs.readFileSync(path.join(__dirname, '..', 'src', 'dashboard.js'), 'utf8');
  const template = dashboard.slice(dashboard.indexOf('async function createCustomTemplate('), dashboard.indexOf('function signupStopsAtIdentity('));
  assert.ok(template.length > 1000);
  assert.match(template, /session: \{ tokenLimit: parseInt\(sessTokenLimit\) \|\| undefined \}/);
  assert.doesNotMatch(template.match(/name: 'sessTokenLimit'[^\n]*/)[0], /default/);
  assert.doesNotMatch(template, /duration/);
});
