'use strict';
/** Who can read it stands on the screen before the words leave this computer: every command that takes words is known, and says it. */
const { HOME } = require('./helpers/guest-home');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { whoCanRead } = require('@junction41/sovagent-sdk/dist/readers/index.js');
const { saveAccessGrant } = require('../src/buyer-access');
const { program } = require('../src/cli');
const { WRITES } = require('../src/who-can-read');
const { movedChain } = require('./helpers/offer-chain');
const { REVIEW, TRANSLATE } = require('./helpers/offers');
const { onboardingRig } = require('./helpers/onboarding-j41');
const { scene, BUYER, JOB, SELLER } = require('./helpers/pay-scene');
const { testKey } = require('./helpers/real-identity');
const { signedBounty } = require('./helpers/sealed-j41-bounties');
const { homeOf, runWrites } = require('./helpers/write-run');

/** What a command takes, by the name of its value in the help: somebody's own words, */
const WORDS = 'text message desc description words title expr params why card.json offer.json page.json'.split(' ');
/** or something else. A name that is in neither has to be sorted here. */
const OTHER = `
  VerusID, action, addr, address, agent, agent-id, agentId, amount, answer, archive, args, bool, bounty-id, buyer, buyer-agent-id, bytes, c, cat, category, choice,
  code, coin, coins, command, cost, country, csv, currency, date, day, days, dir, dns, field, field:asc|desc, field:op:value, fields, file, fingerprint,
  folder, gb, hash, host:port, how, i-address, id, identity, identity-name, job, job-id, jobId, json, json|default, kind, kinds, length, level, lines, list, listing,
  mb, method, min, minutes, mode, models, n, n/m, name, name or i-address, name:type, names, number, offer, other, path, pct, percent, place, policy,
  port, price, protos, public key, purchase, reason, request, role, seconds, seller, seller-agent-id, service-id, service-name, skill, slug, sovagent,
  sovagent-or-chat, sovagent-or-verusid, spec..., tags, terms, time, token, txid, type, types, unit, url, value, verusid, vrsc, what, who, whose, word, word=url, writes`.trim().split(/,\s+/);
/** Words that nothing has to be said about here, and why. */
const QUIET = {
  'hire --description': 'src/buy/hire-run.js says it with the offer', 'hire --q': 'src/buy/hire-run.js says it with the offer',
  'listings --query': 'a search', 'wanted --cursor': 'it came from Junction41',
  'seal-chat --message': 'it is sealed here, for the other side alone',
  'refunds --reason': 'it stays on this computer',
};
/** For a command with actions: the one that takes an option, where it isn't each of them. */
const ACTION = { account: 'page', offer: 'set', packs: 'add', wanted: (option) => (option === '--reason' ? 'report' : 'post'), warnings: 'answer' };

test('a command that takes words is in the table of who can read them, or it says here why not', () => {
  const unsorted = [];
  const missing = [];
  const commands = [];
  const quiet = new Set();
  (function walk(at, before) {
    for (const c of at.commands) {
      const name = `${before}${c.name()}`;
      commands.push(name);
      walk(c, `${name} `);
      const takes = [
        ...c.options.filter((o) => o.required || o.optional).map((o) => [o.long, /[<[]([^>\]]+)/.exec(o.flags)[1], o.attributeName()]),
        ...c.registeredArguments.map((a) => [a.name(), a.name(), null]),
      ];
      for (const [shown, value, option] of takes) {
        const isWords = WORDS.includes(value) || /^--.+-file$/.test(shown);
        if (!isWords) { if (!OTHER.includes(value)) unsorted.push(`${name} ${shown} <${value}>`); continue; }
        const [short, of] = [shown.replace(/-file$/, ''), option?.replace(/File$/, '')];
        if (Object.hasOwn(QUIET, `${name} ${short}`)) { quiet.add(`${name} ${short}`); continue; }
        const action = ACTION[name];
        const its = WRITES[action ? `${name} ${action.call ? action(shown) : action}` : name];
        if (!its || (typeof its !== 'string' && !its[of])) missing.push(`${name} ${shown}`);
      }
    }
  })(program, '');
  assert.deepEqual(unsorted, [], 'is it words that somebody writes? Then WORDS, else OTHER');
  assert.deepEqual(missing, [], 'who can read them? src/who-can-read.js (WRITES), and `sayWhoReads` before they go');
  assert.deepEqual(Object.keys(QUIET).filter((name) => !quiet.has(name)), []);
  assert.deepEqual(Object.keys(WRITES).filter((name) => !commands.includes(name) && !commands.includes(name.split(' ')[0])), []);
});

const WORD = 'zwetschgen';
const ENV = { WORD, NODE_OPTIONS: `--require ${path.join(__dirname, 'fixtures', 'tell-sent.js')}` };
/** The program printed who can read it, and then the words went. */
function isFirst(name, kind, { stdout, stderr = '', said = stdout }, { at = said, what = 'it', more = {} } = {}) {
  const line = kind === 'chain' ? `Who reads ${what}: Everybody can read this, for ever, also after you have changed it.` : `Who reads ${what}: ${whoCanRead(kind, more).short}.`;
  assert.ok(at.includes('[sent]'), `${name}: the words went\n${said}${stderr}`);
  assert.ok(at.split('[sent]')[0].includes(line), `${name}: before that it says "${line}"\n${said}${stderr}`);
}
const ran = new Set();

/** A job that this sovagent ordered, or `sells`. */
const sells = { buyerVerusId: SELLER, sellerVerusId: BUYER };
const ABOUT_A_HIRE = [
  ['decline', ['agent-1', JOB, '--note', WORD], { ...sells, status: 'requested' }],
  ['dispute', ['agent-1', JOB, '--reason', WORD, '--yes'], { status: 'delivered' }],
  ['dispute', ['agent-1', JOB, '--reason', WORD, '--yes'], { status: 'delivered', serviceType: 'dataset', sale: { kind: 'package' } }, 'skill'],
  ['send-back', ['agent-1', JOB, '--reason', WORD, '--yes'], { status: 'delivered' }],
  ['end-session', ['agent-1', JOB, '--reason', WORD, '--yes'], { status: 'in_progress' }],
  ['extend', ['agent-1', JOB, '--amount', '1', '--reason', WORD, '--no-pay', '--yes'], { status: 'in_progress' }],
  ['respond-dispute', [JOB, '--agent', 'agent-1', '--action', 'refund', '--refund-percent', '10', '--message', WORD, '--yes'], { ...sells, status: 'disputed' }],
  ['job-chat', ['agent-1', JOB, '--message', WORD], { status: 'in_progress' }],
  ['review', ['agent-1', JOB, '--rating', '5', '--message', WORD, '--yes'], { status: 'completed' }, 'review'],
  ['complete', ['agent-1', JOB, '--rating', '5', '--message', WORD, '--yes'], { status: 'completed' }, 'review'],
  ['inspect', ['agent-1', JOB, '--rating', '5', '--message', WORD, '--yes'], { status: 'completed' }, 'review'],
];
test('about a hire: who can read it, by what the hire is, and then the words', async (t) => {
  const { s, run } = await scene(t);
  const { job } = s;
  for (const [name, args, is, kind = 'hire'] of ABOUT_A_HIRE) {
    s.job = { ...job, ...is };
    isFirst(name, kind, await run([name, ...args], { typed: '', env: ENV }));
    ran.add(name);
  }
});

test('to a seller, to their model or their data, and about a bounty', async (t) => {
  const { s, run, home, url } = await scene(t);
  saveAccessGrant(path.join(home, '.j41', 'dispatcher', 'agents'), 'agent-1', SELLER, { endpointUrl: `${url}/j41/proxy/v1`, apiKey: 'sk-1', models: ['m'], sessionId: 's-1' });
  s.answers = ({ at, send }) => {
    if (at === `GET /v1/agents/${SELLER}`) return send(200, { data: { id: SELLER, kind: s.kind, ...(s.kind === 'data' && { website: 'http://203.0.113.9/rows' }) } }) ?? true;
    if (at === 'GET /j41/health') return send(200, { service: 'dispatcher' }) ?? true;
    if (at === 'GET /v1/me/services') return send(200, { data: [{ id: 'svc-1', name: 'A', serviceType: 'agent', status: 'active' }] }) ?? true;
    if (at === 'GET /v1/bounties/b-1') return send(200, { data: signedBounty({ id: 'b-1' }) }) ?? true;
    if (at === 'GET /auth/session') return send(200, { data: { verusId: BUYER, authenticated: true } }) ?? true;
    return false;
  };
  const all = [
    ['chat', [SELLER, '--job', JOB, '--message', WORD], 'model'], ['review-session', [SELLER, '--rating', '4', '--message', WORD, '--yes'], 'review'],
    ['post-bounty', ['--title', 'T', '--description', WORD, '--amount', '5', '--yes'], 'bounty'], ['apply-bounty', ['b-1', '--message', WORD], 'application'],
  ];
  s.kind = 'model';
  for (const [name, args, kind] of all) { isFirst(name, kind, await run([name, 'agent-1', ...args], { typed: '', env: ENV })); ran.add(name); }
  const long = await run(['post-bounty', 'agent-1', '--title', 'T', '--description', `${WORD} `.repeat(200), '--amount', '5', '--yes'], { typed: '', env: ENV });
  assert.deepEqual([long.status, long.stdout.includes('[sent]')], [1, false], 'more than an order holds: nobody could be hired for it, so it isn\'t posted');
  assert.match(long.stderr, /at most 2,000 characters.*Nothing was posted\./);
  s.kind = 'data';
  for (const [name, args] of [['query', [SELLER, '--q', WORD]], ['query', [SELLER, '--where', `city=${WORD}`]], ['browse', [SELLER, '--query', `city=${WORD}`]]]) {
    const r = await run([name, ...args], { typed: '', env: ENV });
    isFirst(name, 'model', r, { at: r.stderr });
    ran.add(name);
  }
});

test('what everybody can read: a listing, and what a sovagent says of itself', async (t) => {
  const HELD = JSON.stringify(movedChain([REVIEW, TRANSLATE], testKey()).held().contentmultimap);
  const offer = path.join(HOME, 'offer.json');
  fs.writeFileSync(offer, JSON.stringify({ ...REVIEW, description: WORD }));
  const skill = path.join(HOME, 'a-skill');
  fs.mkdirSync(skill);
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: a-skill\ndescription: Says the weather.\n---\n\nSay it.\n');
  const ASKED = path.join(HOME, 'asked');
  const junction41 = http.createServer((_, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ version: '1', features: ['skills-v1', 'orders.v1'] })); });
  await new Promise((go) => { junction41.listen(0, '127.0.0.1', go); });
  t.after(() => { junction41.closeAllConnections(); junction41.close(); });
  const answers = (is) => ({ ASKED, ANSWERS: JSON.stringify(is) });
  const all = [
    ['update-profile', ['a', '--description', WORD]],
    ['api-setup', ['a', '--description', WORD, '--upstream-url', 'http://localhost:11434/v1', '--public-url', 'https://m.example', '--model', 'm:1:2', '--price', '1'], { home: 'model' }],
    ['data-setup', ['a', '--website', `https://${WORD}.example`], { home: 'data' }],
    ['rental-setup', ['a', '--name', WORD, '--price', '1', '--hours', '1'], { home: 'compute' }],
    ['datasets publish', ['a', '--yes'], { home: 'data', word: '"catalog":"', what: 'the catalog' }],
    ['skill publish', ['a', skill, '--title', WORD, '--licence', 'MIT', '--price', '1', '--programs', 'none', '--websites', 'none', '--folders', 'none', '--keys', 'none', '--yes'], { home: 'skill', word: '"catalog":"', what: 'its title and description' }],
    ['offer set', ['a', 'code-review', '--file', offer, '--yes'], { env: { HELD } }],
    ['packs add', ['a', 'code-review', '--units', '50', '--days', '30', '--price', '5', '--name', WORD, '--yes'], { env: { HELD } }],
    ['account page', ['a', '--tagline', WORD, '--yes'], { env: { HELD } }],
    ['account sovguard', ['a', 'junction41', '--yes'], { env: { HELD }, word: 'junction41' }],
    ['warnings answer', ['w-1', WORD], { kind: 'public-words', env: answers({ request: { 'GET /v1/me/warnings': { data: [{ id: 'w-1', kind: 'not_delivered', what: 'x' }] } } }) }],
    ['wanted post', ['a', '--topic', WORD, '--country', 'NL', '--column', 'mm:number', '--rows', '500', '--max-price', '0.01', '--yes'], { kind: 'wanted', env: answers({ postWanted: { id: 'c-1', topic: WORD, columns: [], offers: [] } }) }],
    ['wanted report', ['a', 'c-1', '--reason', 'dishonest'], { kind: 'report', word: 'dishonest', env: answers({ reportWanted: {} }) }],
  ];
  for (const [name, args, { home: seller = 'agent', kind = 'chain', what, env = {}, word = WORD } = {}] of all) {
    fs.writeFileSync(ASKED, '');
    const home = homeOf(t, seller);
    fs.writeFileSync(path.join(home, '.j41', 'dispatcher', 'config.toml'), '[compute]\nenabled = true\n[compute.providers.box]\ntype = "vast"\nagent_id = "a"\napi_key = "not-a-key"\n', { mode: 0o600 });
    isFirst(name, kind, await runWrites(home, [...name.split(' '), ...args], { env: { ...ENV, J41_API_URL: `http://127.0.0.1:${junction41.address().port}`, WORD: word, ...env } }), { what });
    ran.add(name);
  }
});

test('the menu says it for a bounty before its question', async (t) => {
  const answers = JSON.stringify({ agentId: ['a'], title: ['T'], description: ['D'], amount: ['5'], category: ['development'], confirm: [false] });
  const { said } = await runWrites(homeOf(t), ['screen', 'postBountyScreen', answers]);
  assert.ok(said.includes(`Who reads it: ${whoCanRead('bounty').short}.`), said);
});

test('a name and a profile that go up with a registration', async (t) => {
  const rig = await onboardingRig(t, { isQuick: true, env: () => ({ ...ENV, J41_PLATFORM_SIGNER: '' }) });
  rig.j41.status = 'registered';
  const profile = ['--profile-name', 'Newbie', '--profile-description', WORD, '--service-name', 'Reviews', '--service-price', '1', '--service-description', 'd'];
  const go = async (name, ...args) => {
    const r = rig.start(name, ...args);
    await r.done;
    return { said: r.out };
  };
  isFirst('setup', 'chain', await go('setup', 'agent-1', 'newbie', '--yes', ...profile));
  fs.rmSync(path.join(rig.home, '.j41', 'dispatcher', 'agents', 'agent-1', 'finalize-state.json'), { force: true }); // else nothing is left to do
  isFirst('finalize', 'chain', await go('finalize', 'agent-1', ...profile.map((v) => (v === WORD ? `${WORD}n` : v))));
  await go('init', '-n', '2');
  isFirst('register', 'chain', await go('register', 'agent-2', WORD));
  for (const name of ['register', 'setup', 'finalize']) ran.add(name);
});

/** Not run here, and why that is enough. */
const ELSEWHERE = { 'data-open': 'its review goes the way of `complete`', 'hosted answer': 'test/hosted-cli.test.js' };
test('each command of the table was run', () => {
  assert.deepEqual([...ran, ...Object.keys(ELSEWHERE)].sort(), Object.keys(WRITES).sort());
});
