'use strict';
/** The same name for several kinds of seller: one request, one key, and a folder for each. The real program against a stand-in for Junction41. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { askForMore, bringIn, kindsBeside, othersOf, sortOut } = require('../src/more-names');
const { summarizeFleet } = require('../src/wallet');
const { onboardingRig: rig, until, I } = require('./helpers/onboarding-j41.js');

const PARENTS = { agent: 'sovagent@', compute: 'sovcompute@', data: 'sovdata@', model: 'sovmodel@', skill: 'sovskill@', general: 'agentplatform@' };
const BEFORE = Object.fromEntries(Object.keys(PARENTS).map((kind) => [kind, 'agentplatform@']));
const DATA = 'iC6bdkugcFbRuPXFsFcK3utr7custBw52i';
const SETUP = ['setup', 'alice', 'newbie', '--template', 'code-review', '--service-price', '0.5', '--yes'];

test('the kinds that somebody names: each once, all, and nothing that is no kind', () => {
  assert.deepEqual(kindsBeside(' data, model,data ,agent', 'agent'), ['data', 'model']);
  assert.deepEqual([kindsBeside('all', 'skill'), kindsBeside(undefined, 'agent'), kindsBeside('', 'agent')], [['agent', 'compute', 'data', 'model'], [], []]);
  for (const odd of ['datas', 'data,general', 'all,data']) assert.throws(() => kindsBeside(odd, 'agent'), /--also takes the kinds .*Nothing was registered/);
});

test('below one parent a name sells one kind, so only kinds with a parent of their own are asked for', () => {
  assert.deepEqual(othersOf('agent', PARENTS), ['compute', 'data', 'model', 'skill']);
  assert.deepEqual([othersOf('agent', BEFORE), othersOf('agent', {})], [[], []]);
  const { can, lines } = sortOut('agent', ['data', 'model', 'skill'], { ...PARENTS, data: 'agentplatform@', model: 'agentplatform@', skill: undefined });
  assert.deepEqual([can, lines.length], [['data'], 2]);
  assert.match(lines[0], /names for model|Names for model still stand below agentplatform@/);
});

/** One look at names that are on their way: what Junction41 says to each number, and the folders that are here. */
async function look(answers, folders = {}) {
  const facts = { alice: { identity: 'newbie.sovagent@', moreNames: Object.keys(answers).map((onboardId) => ({ kind: onboardId, identity: `newbie.sov${onboardId}@`, onboardId })) }, ...folders };
  const [lines, made] = [[], []];
  const door = {
    list: () => Object.keys(facts), facts: (id) => facts[id] ?? null, saveFacts: (id, more) => { facts[id] = JSON.parse(JSON.stringify({ ...facts[id], ...more })); },
    share: async (id, from, more) => { made.push([id, from]); facts[id] = more; return { id }; },
  };
  const client = { onboardStatus: async (id) => { if (answers[id] instanceof Error) throw answers[id]; return answers[id]; } };
  await bringIn({ client, door, id: 'alice', say: (line) => lines.push(line), times: 1 });
  return { lines, made, waiting: (facts.alice.moreNames ?? []).map((one) => one.kind) };
}
const REGISTERED = { status: 'registered', identity: 'newbie.sovdata@', iAddress: DATA };

test('a name that came gets one folder, also where it is here already', async () => {
  assert.deepEqual(await look({ data: REGISTERED }).then((is) => [is.made, is.waiting]), [[['alice-data', 'alice']], []]);
  const again = await look({ data: REGISTERED }, { mine: { identity: 'newbie.sovdata@', iAddress: DATA } });
  assert.deepEqual([again.made, again.waiting, again.lines.length], [[], [], 1]);
  assert.match(again.lines[0], /in the folder mine\. To sell with it: j41-dispatcher setup mine newbie --kind data$/);
});

test('a number that Junction41 doesn\'t know any more is said and left, and one that it can\'t answer now stays', async () => {
  const failed = (statusCode) => Object.assign(new Error('no'), { statusCode });
  const { lines, made, waiting } = await look({ data: failed(404), model: failed(503), skill: { ...REGISTERED, identity: 'other.sovskill@' } });
  assert.deepEqual([made, waiting, lines.length], [[], ['model', 'skill'], 2]);
  assert.match(lines[0], /newbie\.sovdata@ any more\. Ask for it again: j41-dispatcher setup alice newbie --also data$/);
  assert.match(lines[1], /Still on their way: newbie\.sovmodel@, newbie\.sovskill@\. .*recover alice$/);
});

test('one key has one tank: the total counts it once', () => {
  const row = (rAddress, feeSats) => ({ rAddress, feeSats, sweepableSats: 5, status: 'ok' });
  assert.deepEqual(summarizeFleet([row('R1', 100), row('R1', 100), row('R2', 7)]), { totalFeeSats: 107, totalSweepableSats: 15, counts: { ok: 3, low: 0, empty: 0, unregistered: 0 } });
});

test('setup with --also: one request, one signature, a folder for each name with the same key, and one that somebody else has is said', { timeout: 120_000 }, async (t) => {
  const { home, j41, facts, start } = await rig(t, { isQuick: true, parents: PARENTS });
  j41.taken = ['newbie.sovmodel@'];
  const run = start(...SETUP, '--also', 'data,model');
  assert.ok(await until(() => j41.numbers['o-agent']), run.out);
  assert.ok(await until(() => facts('alice').moreNames), run.out);
  assert.deepEqual(facts('alice').moreNames, [{ kind: 'data', identity: 'newbie.sovdata@', onboardId: 'o-data' }], 'noted before anybody waits');
  Object.assign(j41.numbers['o-agent'], { status: 'registered', iAddress: I });
  Object.assign(j41.numbers['o-data'], { status: 'registered', iAddress: DATA });
  assert.ok(await until(() => /Step 3\/4/.test(run.out) || run.code !== undefined), run.out);
  assert.match(run.out, /newbie\.sovmodel@ can't be had: This name is already registered/);
  assert.match(run.out, /newbie\.sovdata@ is yours too, in the folder alice-data\. To sell with it: j41-dispatcher setup alice-data newbie --kind data\n/);
  assert.deepEqual([j41.sets, j41.signed], [[{ kinds: ['agent', 'data', 'model'], isSigned: false }, { kinds: ['agent', 'data', 'model'], isSigned: true }], 1]);
  const [main, data] = [facts('alice'), facts('alice-data')];
  assert.deepEqual([main.identity, main.iAddress, main.kind, main.moreNames, main.keyOf], ['newbie.sovagent@', I, 'agent', undefined, undefined]);
  assert.deepEqual([data.identity, data.iAddress, data.kind, data.keyOf], ['newbie.sovdata@', DATA, 'data', 'alice']);
  assert.deepEqual([data.wif, data.address, data.pubkey, data.network], [main.wif, main.address, main.pubkey, main.network]);
  assert.equal(fs.statSync(path.join(home, '.j41', 'dispatcher', 'agents', 'alice-data', 'keys.json')).mode & 0o777, 0o600);
});

test('Ctrl+C while they are on their way: recover brings in what has come, and says what hasn\'t', { timeout: 120_000 }, async (t) => {
  const { j41, facts, start } = await rig(t, { isQuick: true, parents: PARENTS });
  const run = start(...SETUP, '--also', 'data,skill');
  assert.ok(await until(() => j41.numbers['o-agent'] && facts('alice').onboardId), run.out);
  run.child.kill('SIGINT');
  await run.done;
  Object.assign(j41.numbers['o-agent'], { status: 'registered', iAddress: I });
  Object.assign(j41.numbers['o-data'], { status: 'registered', iAddress: DATA });
  const first = start('recover', 'alice');
  assert.equal(await first.done, 0, first.out);
  assert.match(first.out, /Recovery successful/);
  assert.match(first.out, /newbie\.sovdata@ is yours too, in the folder alice-data/);
  assert.match(first.out, /Still on its way: newbie\.sovskill@\..*j41-dispatcher recover alice\n/);
  assert.deepEqual([facts('alice').identity, facts('alice').moreNames.map((one) => one.kind)], ['newbie.sovagent@', ['skill']]);

  Object.assign(j41.numbers['o-skill'], { status: 'failed', error: 'no coins' });
  const second = start('recover', 'alice');
  assert.equal(await second.done, 0, second.out);
  assert.match(second.out, /newbie\.sovskill@ couldn't be registered: no coins[^]*already registered/);
  assert.equal(facts('alice').moreNames, undefined);
  assert.equal(j41.signed, 1);
});

test('another first name after one that failed: what came with the first one is still brought in', { timeout: 120_000 }, async (t) => {
  const { home, j41, facts, start } = await rig(t, { isQuick: true, parents: PARENTS });
  const run = start(...SETUP, '--also', 'data');
  assert.ok(await until(() => j41.numbers['o-agent'] && facts('alice').onboardId), run.out);
  Object.assign(j41.numbers['o-agent'], { status: 'failed', error: 'no coins' });
  assert.equal(await run.done, 1, run.out);
  // The stand-in numbers them by their kind alone.
  j41.numbers = { 'o-data-before': j41.numbers['o-data'] };
  const its = facts('alice');
  fs.writeFileSync(path.join(home, '.j41', 'dispatcher', 'agents', 'alice', 'keys.json'), JSON.stringify({ ...its, moreNames: [{ ...its.moreNames[0], onboardId: 'o-data-before' }] }), { mode: 0o600 });

  const other = start(...SETUP.map((word) => (word === 'newbie' ? 'second' : word)), '--also', 'data');
  assert.ok(await until(() => facts('alice').moreNames?.length === 2), other.out);
  assert.deepEqual(facts('alice').moreNames.map((one) => [one.identity, one.onboardId]), [['newbie.sovdata@', 'o-data-before'], ['second.sovdata@', 'o-data']]);
  other.child.kill('SIGINT');
  await other.done;
});

test('a name with another first part is no reason not to ask', async () => {
  const facts = {
    alice: { identity: 'second.sovagent@', iAddress: I, address: 'R1', moreNames: [{ kind: 'skill', identity: 'newbie.sovskill@', onboardId: 'o-1' }, { kind: 'model', identity: 'Second.sovmodel@', onboardId: 'o-2' }] },
    old: { identity: 'newbie.sovdata@', iAddress: DATA, address: 'R1' }, own: { identity: 'second.sovcompute@', iAddress: 'iOther', address: 'R1' },
  };
  const asked = [];
  const door = { list: () => Object.keys(facts), facts: (id) => facts[id], saveFacts: (id, more) => Object.assign(facts[id], more) };
  const client = { onboard: async (_name, _address, _publicKey, kinds) => { asked.push(kinds); throw Object.assign(new Error('none'), { code: 'NO_NAME_FREE', details: { names: [] } }); } };
  await askForMore({ client, key: { address: 'R1', publicKey: '02' }, door, id: 'alice', also: ['data', 'skill', 'model', 'compute'], say: () => {} });
  assert.deepEqual(asked, [['data', 'skill']]);
});

test('for a name that is here already, --also asks for the others alone, and once', { timeout: 120_000 }, async (t) => {
  const { j41, facts, start } = await rig(t, { isQuick: true, parents: PARENTS });
  const run = start(...SETUP);
  j41.status = 'registered';
  assert.ok(await until(() => /Step 3\/4/.test(run.out)), run.out);
  await run.done;
  const again = start(...SETUP, '--also', 'data');
  assert.ok(await until(() => j41.numbers['o-data']), again.out);
  Object.assign(j41.numbers['o-data'], { status: 'registered', iAddress: DATA });
  assert.ok(await until(() => /alice-data/.test(again.out)), again.out);
  await again.done;
  assert.deepEqual([j41.sets.map((set) => set.kinds), facts('alice-data').iAddress], [[['data'], ['data']], DATA]);
  const third = start(...SETUP, '--also', 'data');
  await third.done;
  assert.equal(j41.sets.length, 2, third.out);
});

test('the first name is somebody else\'s: nothing is signed, and nothing is held', { timeout: 60_000 }, async (t) => {
  const { j41, facts, start } = await rig(t, { isQuick: true, parents: PARENTS });
  for (const taken of [['newbie.sovagent@'], ['newbie.sovagent@', 'newbie.sovdata@']]) {
    j41.taken = taken;
    const run = start(...SETUP, '--also', 'data');
    assert.equal(await run.done, 1, run.out);
    assert.match(run.out, /doesn't belong to this listing's key\. Choose another name/);
    assert.deepEqual([j41.signed, facts('alice').pendingName, facts('alice').moreNames], [0, undefined, undefined]);
  }
});

test('a Junction41 whose names all stand below one parent: it is said, and one name is registered as before', { timeout: 60_000 }, async (t) => {
  const { j41, start } = await rig(t, { isQuick: true, parents: BEFORE });
  j41.status = 'registered';
  const run = start(...SETUP, '--service-turnaround', '1h', '--also', 'all');
  assert.ok(await until(() => /Step 3\/4/.test(run.out) || run.code !== undefined), run.out);
  assert.match(run.out, /Names for data still stand below agentplatform@, and there one name sells one kind/);
  assert.deepEqual([j41.sets, j41.kind, j41.signed], [[], 'agent', 1]);
  const odd = start('setup', 'bob', 'bob', '--also', 'dtaa');
  assert.equal(await odd.done, 1);
  assert.match(odd.out, /--also takes the kinds/);
  assert.equal(fs.existsSync(path.join(run.child.spawnargs.length ? process.env.HOME : '', 'never')), false);
});

test('two names of one key have one stamp of what was sent last, so neither spends the coin of the other', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'stamp-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const lay = (id, facts) => {
    fs.mkdirSync(path.join(home, '.j41', 'dispatcher', 'agents', id), { recursive: true });
    fs.writeFileSync(path.join(home, '.j41', 'dispatcher', 'agents', id, 'keys.json'), JSON.stringify({ network: 'verustest', ...facts }));
  };
  lay('alice', { address: 'R1' });
  lay('alice-data', { address: 'R1', keyOf: 'alice' });
  lay('left', { address: 'R1', keyOf: 'gone' });
  lay('odd', { address: 'R2', keyOf: 'alice' });
  const said = await new Promise((resolve) => {
    const script = `const cli = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'cli.js'))});
      cli.saveWalletPending('alice-data', { txid: 'a', at: 1 });
      console.log(JSON.stringify(['alice', 'alice-data', 'left', 'odd'].map((id) => cli.loadWalletPending(id)?.txid ?? null)));
      process.exit(0);`;
    const child = spawn(process.execPath, ['-e', script], { env: { ...process.env, HOME: home, NODE_ENV: 'test' }, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('close', () => resolve(out.trim().split('\n').at(-1)));
  });
  assert.equal(said, '["a","a",null,null]');
});

test('the menu offers it with the name, and hands it to the setup', { timeout: 120_000 }, async (t) => {
  for (const [parents, sets] of [[PARENTS, [['data', 'model']]], [BEFORE, []]]) {
    const { home, j41 } = await rig(t, { parents });
    const src = path.join(__dirname, '..', 'src');
    const typed = { choice: ['add', 'quit'], purpose: ['sell'], kindChoice: ['data'], agentId: ['data-1'], name: ['newbie'], also: ['model'], about: ['What new people ask most.'], confirm: [true] };
    const script = `(async () => {
      const typed = ${JSON.stringify(typed)};
      const { default: inquirer } = await import(${JSON.stringify(require.resolve('inquirer'))});
      inquirer.prompt = async ([q]) => { console.log('ASKED ' + q.message); return { [q.name]: typed[q.name]?.shift() ?? '' }; };
      process.argv[1] = ${JSON.stringify(path.join(src, 'cli.js'))};
      await require(${JSON.stringify(path.join(src, 'dashboard.js'))}).main();
    })()`;
    const env = { ...process.env, HOME: home, J41_API_URL: j41.url, J41_NETWORK: 'verustest', J41_ALLOW_INSECURE: '1', J41_SIGNING_MODE: 'light' };
    delete env.NODE_ENV;
    const menu = spawn(process.execPath, ['--require', path.join(home, 'terminal.js'), '-e', script], { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    const isOver = new Promise((r) => { menu.on('close', r); });
    let out = '';
    for (const from of [menu.stdout, menu.stderr]) from.on('data', (d) => { out += d; });
    try {
      assert.ok(await until(() => j41.signed > 0, 60_000), out);
    } finally {
      try { process.kill(-menu.pid, 'SIGKILL'); } catch { /* over already */ } // and the setup that it started
      await isOver;
    }
    assert.deepEqual(j41.sets.filter((set) => set.isSigned).map((set) => set.kinds), sets, out);
    assert.equal(/ASKED The same name for other kinds too \(agent, compute, model, skill, or all; Enter: only this one\):/.test(out), parents === PARENTS, out);
  }
});

test('setup --interactive asks a new name nothing that has no place on it, and an older one all of it', { timeout: 120_000 }, async (t) => {
  for (const [parents, isAsked] of [[PARENTS, false], [BEFORE, true]]) {
    const asked = [];
    const { start } = await rig(t, { parents, answer: (question) => { asked.push(question.trim()); return { 'Service name:': 'Reviews', 'Description:': 'Reads code.' }[question.trim()] ?? ''; } });
    const run = start('setup', 'alice', 'newbie', '--interactive');
    assert.ok(await until(() => asked.some((question) => /^Service name/.test(question)), 60_000), run.out);
    assert.deepEqual(['Categories', 'Protocols', 'Avatar'].map((word) => asked.some((question) => question.startsWith(word))), [isAsked, isAsked, isAsked], asked.join(' | '));
    assert.ok(['Display name', 'Tags', 'Website'].every((word) => asked.some((question) => question.startsWith(word))), asked.join(' | '));
  }
});
