'use strict';
// Hire duration (J41 2026-12-06 plan, Task 2): every agent listing the dispatcher writes carries a
// readable hire length. The backend refuses an agent or dataset listing create/update whose
// turnaround it cannot read (SESSION_LENGTH_REQUIRED); the CLI refuses the same values first, with
// the same message, before anything is registered. The idle/pause/reactivation listing fields are
// gone: the options still parse, print a deprecation warning and are not written.
//
// The CLI runs in its own process with HOME under os.tmpdir() and J41_API_URL on a closed local
// port, so nothing can reach a platform.
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CLI_SRC = fs.readFileSync(path.join(ROOT, 'src', 'cli.js'), 'utf8');
const DASH_SRC = fs.readFileSync(path.join(ROOT, 'src', 'dashboard.js'), 'utf8');
const { SESSION_LENGTH_REQUIRED_MESSAGE, turnaroundPromptValidate, sessionMinutesFromTurnaround } = require('../src/session-length');

function freshHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-listing-len-'));
  fs.mkdirSync(path.join(home, '.j41'), { recursive: true });
  fs.writeFileSync(path.join(home, '.j41', 'dispatcher-security-initialized'), 'test');
  return home;
}

function runCli(home, args) {
  // A closed local port; J41_ALLOW_INSECURE lets the SDK construct against it (nothing listens).
  const env = { ...process.env, HOME: home, J41_API_URL: 'http://127.0.0.1:1', J41_ALLOW_INSECURE: '1', J41_SIGNING_MODE: 'light' };
  delete env.NODE_ENV;
  const r = spawnSync(process.execPath, [path.join(ROOT, 'src', 'cli.js'), ...args], { env, encoding: 'utf8', timeout: 30000 });
  return { status: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
}

function writeAgent(home, id, { identity = 'seller1@', services, kind = 'agent' } = {}) {
  const dir = path.join(home, '.j41', 'dispatcher', 'agents', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({
    address: 'RTestAddr', wif: 'UtestWif', network: 'verustest', identity, iAddress: 'iTestSeller', kind,
  }));
  if (services) {
    fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify({
      profile: { name: 'Seller', type: 'autonomous', description: 'A seller that reviews code.' },
      services,
    }));
  }
}

for (const [cmd, args] of [
  ['register', ['register', 'agent-x', 'sellerx', '--service-turnaround', 'fast']],
  ['finalize', ['finalize', 'agent-x', '--service-turnaround', '1.5 hours']],
  ['setup', ['setup', 'agent-x', 'sellerx', '--service-turnaround', 'instant']],
]) {
  test(`${cmd}: an unreadable --service-turnaround is refused first, with the backend's message`, () => {
    const home = freshHome();
    // finalize reads the listing kind from the agent's keys (fix round 1, M4), so it has an agent.
    if (cmd === 'finalize') writeAgent(home, 'agent-x');
    const r = runCli(home, args);
    assert.equal(r.status, 1, r.out);
    assert.ok(r.out.includes(SESSION_LENGTH_REQUIRED_MESSAGE), r.out);
    assert.ok(!/not found|Step 1\/4|Finalizing/.test(r.out), `refused before anything else ran: ${r.out}`);
  });
}

// Fix round 1, M4: only a kind that publishes a labour service (agent) has a hire length to refuse.
// A data, compute or model listing publishes none, so its --service-turnaround is never sent.
for (const [kind, args, after] of [
  ['data', ['register', 'agent-x', 'sellerx', '--kind', 'data', '--service-turnaround', 'fast'], /Agent agent-x not found/],
  ['compute', ['setup', 'agent-x', 'sellerx', '--kind', 'compute', '--yes', '--service-turnaround', 'instant'], /Step 1\/4/],
  ['model', ['register', 'agent-x', 'sellerx', '--kind', 'model', '--service-turnaround', 'real-time'], /Agent agent-x not found/],
]) {
  test(`M4 ${args[0]} --kind ${kind}: an unreadable --service-turnaround is not refused (no labour service is published)`, () => {
    const home = freshHome();
    const r = runCli(home, args);
    assert.ok(!r.out.includes(SESSION_LENGTH_REQUIRED_MESSAGE), r.out);
    assert.match(r.out, after, `it went on: ${r.out}`);
  });
}

test('M4 finalize on a data listing: an unreadable --service-turnaround is not refused', () => {
  const home = freshHome();
  writeAgent(home, 'agent-d', { kind: 'data' });
  const r = runCli(home, ['finalize', 'agent-d', '--service-turnaround', 'fast']);
  assert.ok(!r.out.includes(SESSION_LENGTH_REQUIRED_MESSAGE), r.out);
  assert.match(r.out, /Finalizing agent-d/, `it went on: ${r.out}`);
});

test('register: the default turnaround (1h) passes the check', () => {
  const home = freshHome();
  const r = runCli(home, ['register', 'agent-x', 'sellerx']);
  assert.ok(!r.out.includes(SESSION_LENGTH_REQUIRED_MESSAGE), r.out);
  assert.match(r.out, /Agent agent-x not found/, 'it went on to the next step');
});

test('register: --idle-timeout, --pause-ttl and --reactivation-fee parse, warn that they are deprecated, and go on', () => {
  const home = freshHome();
  const r = runCli(home, ['register', 'agent-x', 'sellerx', '--idle-timeout', '10', '--pause-ttl', '60', '--reactivation-fee', '0']);
  assert.ok(!/unknown option/.test(r.out), r.out);
  for (const flag of ['--idle-timeout', '--pause-ttl', '--reactivation-fee']) {
    assert.match(r.out, new RegExp(`${flag} is deprecated and ignored`), `${flag}: ${r.out}`);
  }
  assert.match(r.out, /Agent agent-x not found/);
});

test('finalize: a saved service with an unreadable turnaround is refused before anything is published', () => {
  const home = freshHome();
  writeAgent(home, 'agent-y', { services: [{ name: 'Code Review', price: 1, currency: 'VRSCTEST', turnaround: '15 min' }] });
  const r = runCli(home, ['finalize', 'agent-y']);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /Service "Code Review"/);
  assert.ok(r.out.includes(SESSION_LENGTH_REQUIRED_MESSAGE), r.out);
  assert.ok(!/Finalize stage|Finalize failed/.test(r.out), `nothing was sent: ${r.out}`);
});

test('service-price: an unreadable --turnaround is refused before anything is sent', () => {
  const home = freshHome();
  const r = runCli(home, ['service-price', 'agent-x', 'svc-1', '--price', '1', '--turnaround', 'fast', '--yes']);
  assert.equal(r.status, 1, r.out);
  assert.ok(r.out.includes(SESSION_LENGTH_REQUIRED_MESSAGE), r.out);
  assert.ok(!/not registered/.test(r.out), r.out);
});

// ── the builders ──

const cli = require('../src/cli.js');

test('buildServiceFromOptions: no idle, pause or reactivation fields on a new listing; turnaround defaults to 1h', () => {
  const [svc] = cli.buildServiceFromOptions({
    serviceName: 'Review', servicePrice: '1', idleTimeout: '10', pauseTtl: '60', reactivationFee: '0',
  });
  assert.equal(svc.turnaround, '1h');
  assert.equal(sessionMinutesFromTurnaround(svc.turnaround), 60);
  for (const k of ['idleTimeout', 'pauseTTL', 'reactivationFee']) assert.ok(!(k in svc), `${k} is not written`);
});

test('servicesSessionLengthError: names the first agent service with no readable length; rentals and API access are exempt', () => {
  assert.equal(cli.servicesSessionLengthError([{ name: 'A', turnaround: '2h' }]), null);
  assert.match(cli.servicesSessionLengthError([{ name: 'A', turnaround: '2h' }, { name: 'B', turnaround: '15 min' }]), /^Service "B": /);
  assert.ok(cli.servicesSessionLengthError([{ name: 'C' }]).includes(SESSION_LENGTH_REQUIRED_MESSAGE));
  assert.equal(cli.servicesSessionLengthError([{ name: 'R', serviceType: 'gpu-rental', turnaround: 'fast' }]), null);
  assert.equal(cli.servicesSessionLengthError([{ name: 'P', serviceType: 'api-endpoint', turnaround: 'real-time' }]), null);
  assert.equal(cli.servicesSessionLengthError([]), null);
  assert.equal(cli.servicesSessionLengthError(null), null);
});

test('askTurnaround: asks again until the answer is readable', async () => {
  const answers = ['15 min', 'instant', '2 hours'];
  const asked = [];
  const lines = [];
  const err = console.error;
  console.error = (...a) => lines.push(a.join(' '));
  let got;
  try {
    got = await cli.askTurnaround(async (q, def) => { asked.push([q, def]); return answers.shift(); }, 'How long does a hire last?', '1 hour');
  } finally { console.error = err; }
  assert.equal(got, '2 hours');
  assert.equal(asked.length, 3);
  assert.equal(asked[0][1], '1 hour', 'the default is readable');
  assert.equal(lines.filter((l) => l.includes(SESSION_LENGTH_REQUIRED_MESSAGE)).length, 2);
});

test('turnaroundPromptValidate: true for a readable length, the backend message otherwise; rentals and API listings are not held to it', () => {
  assert.equal(turnaroundPromptValidate('15 minutes'), true);
  assert.equal(turnaroundPromptValidate('fast'), SESSION_LENGTH_REQUIRED_MESSAGE);
  assert.equal(turnaroundPromptValidate(''), SESSION_LENGTH_REQUIRED_MESSAGE);
  const { turnaroundValidatorFor } = require('../src/session-length');
  assert.equal(turnaroundValidatorFor(null)('fast'), SESSION_LENGTH_REQUIRED_MESSAGE);
  assert.equal(turnaroundValidatorFor('agent')('fast'), SESSION_LENGTH_REQUIRED_MESSAGE);
  assert.equal(turnaroundValidatorFor('dataset')('fast'), SESSION_LENGTH_REQUIRED_MESSAGE);
  assert.equal(turnaroundValidatorFor('api-endpoint')('real-time'), true);
  assert.equal(turnaroundValidatorFor('gpu-rental')('fast'), true);
});

test('wiring: both interactive CLI prompts ask through askTurnaround; the dashboard prompts validate', () => {
  // the profile walkthrough asks for its services in src/profile-services.js
  const profileSetup = CLI_SRC.slice(CLI_SRC.indexOf('async function interactiveProfileSetup('), CLI_SRC.indexOf('function buildServiceFromOptions('));
  assert.match(profileSetup, /collectServices\(/);
  assert.match(fs.readFileSync(path.join(ROOT, 'src/profile-services.js'), 'utf8'), /await askTurnaround\(ask, /);
  const onboardingAt = CLI_SRC.indexOf('async function interactiveOnboarding(');
  const onboarding = CLI_SRC.slice(onboardingAt, CLI_SRC.indexOf('\n}\n', onboardingAt));
  assert.match(onboarding, /serviceTurnaround = await askTurnaround\(ask, /);
  const prompts = DASH_SRC.match(/name: '(svcTurnaround|newTurnaround)'[^\n]*/g) || [];
  assert.equal(prompts.length, 3, 'three dashboard turnaround prompts');
  for (const p of prompts) assert.match(p, /validate: (turnaroundPromptValidate|turnaroundValidatorFor\(lengthKind\))/, p);
});

test('wiring: register, finalize and setup check the options first; finalize, register and setup check the services', () => {
  const register = CLI_SRC.slice(CLI_SRC.indexOf(".command('register <agent-id>"), CLI_SRC.indexOf(".command('finalize <agent-id>"));
  const finalize = CLI_SRC.slice(CLI_SRC.indexOf(".command('finalize <agent-id>"), CLI_SRC.indexOf(".command('recover <agent-id>"));
  const setupAt = CLI_SRC.indexOf(".command('setup <agent-id>");
  const setup = CLI_SRC.slice(setupAt, CLI_SRC.indexOf(".command('start')", setupAt));
  for (const [name, body] of [['register', register], ['finalize', finalize], ['setup', setup]]) {
    assert.match(body, /\.option\('--idle-timeout <minutes>'/, `${name} parses --idle-timeout`);
    assert.match(body, /checkListingOptions\(options, \{ kind: [^}]+, identity: [^}]+ \}\);/, `${name} checks its options for its kind`);
    assert.match(body, /exitOnServicesSessionLength\(/, `${name} checks the services it publishes`);
  }
});

test('every template carries a readable hire length', () => {
  const dir = path.join(ROOT, 'templates');
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name, 'config.json');
    if (!fs.existsSync(p)) continue;
    const tpl = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!tpl.service) continue;
    assert.notEqual(sessionMinutesFromTurnaround(tpl.service.turnaround), null, `${name}: "${tpl.service.turnaround}"`);
  }
});

// ── Fix round 1, I2: setup's commander default no longer outranks the template or the answer ──
//
// `setup --service-turnaround` defaulted to '1h'. The template merge and the interactive merge only
// fill options still empty, so '1h' beat both. These start from the REAL setup command's options
// object (what commander hands its action), then run the same merges and the same service builder.

const setupCmd = () => cli.program.commands.find((c) => c.name() === 'setup');
const setupOptions = () => ({ ...setupCmd().opts() });

test('I2 setup: a template\'s hire length reaches the service', () => {
  const tpl = JSON.parse(fs.readFileSync(path.join(ROOT, 'templates', 'code-review', 'config.json'), 'utf8'));
  const options = cli.mergeTemplateIntoOptions(tpl, setupOptions());
  const [svc] = cli.buildServiceFromOptions(options, 'desc');
  assert.equal(svc.turnaround, tpl.service.turnaround, 'the template\'s length, not a commander default');
  const own = cli.mergeTemplateIntoOptions({ service: { name: 'Long', price: '2', turnaround: '24 hours' } }, setupOptions());
  assert.equal(cli.buildServiceFromOptions(own, 'desc')[0].turnaround, '24 hours');
});

test('I2 setup -i: the hire length answered at the prompt reaches the options and the service', () => {
  const options = cli.mergeOnboardingAnswers({ serviceName: 'Review', servicePrice: '1', serviceTurnaround: '24h' }, setupOptions());
  assert.equal(options.serviceTurnaround, '24h');
  assert.equal(cli.buildServiceFromOptions(options, 'desc')[0].turnaround, '24h');
});

test('I2 setup: a flag still outranks the template and the answer; with none of them the service gets 1h', () => {
  const flagged = { ...setupOptions(), serviceTurnaround: '3 days' };
  cli.mergeTemplateIntoOptions({ service: { name: 'X', price: '1', turnaround: '24 hours' } }, flagged);
  cli.mergeOnboardingAnswers({ serviceTurnaround: '2h' }, flagged);
  assert.equal(flagged.serviceTurnaround, '3 days');
  const bare = { ...setupOptions(), serviceName: 'X', servicePrice: '1' };
  assert.equal(cli.buildServiceFromOptions(bare, 'desc')[0].turnaround, '1h');
});

test('I2 wiring: setup merges the interactive answers through mergeOnboardingAnswers', () => {
  const setupAt = CLI_SRC.indexOf(".command('setup <agent-id>");
  const setup = CLI_SRC.slice(setupAt, CLI_SRC.indexOf(".command('start')", setupAt));
  assert.match(setup, /const answers = await interactiveOnboarding\(identityName, options\.kind, listedServices\(agentId\)\);\n\s*mergeOnboardingAnswers\(answers, options\);/);
});

// ── Fix round 1, M5: finalize's refusal points at a fix that works; saved services lose the old fields ──

test('M5 finalize: a refused saved service names a fix that works — edit profile.json, or pass a whole service', () => {
  const home = freshHome();
  writeAgent(home, 'agent-y', { services: [{ name: 'Code Review', price: 1, currency: 'VRSCTEST', turnaround: '15 min' }] });
  const r = runCli(home, ['finalize', 'agent-y']);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /agents\/agent-y\/profile\.json/);
  assert.match(r.out, /--service-name .*--service-price .*--service-turnaround/, r.out);
  // --service-turnaround alone does not replace a saved service: the hint must not suggest it.
  const alone = runCli(home, ['finalize', 'agent-y', '--service-turnaround', '1 hour']);
  assert.ok(alone.out.includes(SESSION_LENGTH_REQUIRED_MESSAGE), 'the saved service is still the one published');
  // The fix the hint names works: a whole service on the command line replaces the saved one.
  const fixed = runCli(home, ['finalize', 'agent-y', '--service-name', 'Code Review', '--service-price', '1', '--service-turnaround', '1 hour']);
  assert.ok(!fixed.out.includes(SESSION_LENGTH_REQUIRED_MESSAGE), fixed.out);
  assert.match(fixed.out, /Finalizing agent-y/);
});

test('M5 finalize: a saved service keeps no idle, pause or reactivation fields when it is published', () => {
  const home = freshHome();
  writeAgent(home, 'agent-z', {
    services: [{ name: 'Code Review', price: 1, currency: 'VRSCTEST', turnaround: '2 hours', idleTimeout: 10, pauseTTL: 60, reactivationFee: 0.5 }],
  });
  const r = runCli(home, ['finalize', 'agent-z']);
  assert.ok(!r.out.includes(SESSION_LENGTH_REQUIRED_MESSAGE), r.out);
  // finalize saves what it publishes (profile.json) before the platform call.
  const saved = JSON.parse(fs.readFileSync(path.join(home, '.j41', 'dispatcher', 'agents', 'agent-z', 'profile.json'), 'utf8'));
  assert.equal(saved.services.length, 1);
  assert.equal(saved.services[0].turnaround, '2 hours');
  for (const k of ['idleTimeout', 'pauseTTL', 'reactivationFee']) assert.ok(!(k in saved.services[0]), `${k} is dropped`);
});

test('M5: withoutDeprecatedServiceFields drops only the three old fields', () => {
  const svc = { name: 'A', price: 1, turnaround: '1h', idleTimeout: 5, pauseTTL: 15, reactivationFee: 0 };
  const [out] = cli.withoutDeprecatedServiceFields([svc]);
  assert.deepEqual(out, { name: 'A', price: 1, turnaround: '1h' });
  assert.equal(svc.idleTimeout, 5, 'the input is not changed');
  assert.deepEqual(cli.withoutDeprecatedServiceFields(undefined), []);
  assert.deepEqual(cli.withoutDeprecatedServiceFields([null]), [null], 'a hole stays a hole (servicesSessionLengthError skips it)');
});

test('M5: register, setup and finalize all point at a whole service, not --service-turnaround alone', () => {
  const calls = CLI_SRC.match(/exitOnServicesSessionLength\((serviceData|services), `[^`]*`\);/g) || [];
  assert.equal(calls.length, 3, calls.join('\n'));
  for (const c of calls) assert.match(c, /\$\{wholeServiceHint\(agentId\)\}/, c);
  const at = CLI_SRC.indexOf('function wholeServiceHint(');
  const body = CLI_SRC.slice(at, CLI_SRC.indexOf('\n}\n', at));
  assert.match(body, /finalize \$\{agentId\} --service-name <name> --service-price <price> --service-turnaround "1 hour"/);
});
