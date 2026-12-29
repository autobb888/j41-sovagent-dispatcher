'use strict';
/** What the worker of a sealed hire is told, how it is started, and how it ends: worker-env.js, launch.js, worker.js, worker-end.js. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { inContainers, besideUs, OURS } = require('../src/sealed-hires/launch');
const { endWork } = require('../src/sealed-hires/worker-end');
const { sealedEnv } = require('../src/sealed-hires/worker-env');

const AT = { jobId: 'job-1', agentId: 'agent-1', work: '/app/job', way: '/app/hire' };

test('the environment is a list of what may go: the model and the times, and nothing that leads to Junction41 or to a key', () => {
  const all = {
    J41_EXECUTOR: 'local-llm', J41_LLM_PROVIDER: 'openai', J41_LLM_API_KEY: 'k', OPENAI_API_KEY: 'k', KIMI_API_KEY: 'of another', J41_LLM_BASE_URL: 'https://model', JOB_TIMEOUT_MS: 5, J41_MCP_URL: '',
    J41_API_URL: 'https://api', J41_NETWORK: 'verustest', J41_IDENTITY: 'me@', J41_IADDRESS: 'i1', J41_KEYS_FILE: '/k', J41_CANARY_TOKEN: 'c', J41_SIGNING_BROKER: '1', J41_SIGNING_CHANNEL_DIR: '/s',
    J41_PLATFORM_SIGNER: 'p', JAILBOX_ENABLED: '1', J41_DEBUG_CHAT: '1', J41_KEYS_PASSPHRASE: 'secret', SOMETHING_NEW: 'x', J41_SEALED_HIRE: '/elsewhere', J41_JOB_ID: 'another',
  };
  assert.deepEqual(sealedEnv(all, AT), {
    J41_EXECUTOR: 'local-llm', J41_LLM_PROVIDER: 'openai', J41_LLM_API_KEY: 'k', OPENAI_API_KEY: 'k', J41_LLM_BASE_URL: 'https://model', JOB_TIMEOUT_MS: '5',
    J41_JOB_ID: 'job-1', J41_AGENT_ID: 'agent-1', J41_JOB_DIR: '/app/job', J41_SEALED_HIRE: '/app/hire', J41_SOUL_FILE: '/app/hire/SOUL.md',
  });
});

/** Docker, as far as launch.js uses it. `d.says(text)`: the container prints this. */
function madeUpDocker() {
  const d = { made: [], removed: [], did: [], old: [], says: (text) => d.printed.write(text) };
  const box = (name) => ({
    remove: async () => { d.removed.push(name); d.did.push(`remove ${name}`); d.gone?.({ StatusCode: 137 }); if (name === 'missing') throw Object.assign(new Error('no'), { statusCode: 404 }); },
    wait: (o) => { d.did.push(`wait ${o.condition}`); return new Promise((go, no) => { d.gone = go; d.fails = no; }); },
    attach: async (o) => { d.did.push(`attach${o.stream && o.stdout && o.stderr ? '' : ' to less'}`); if (d.attachFails) throw new Error('no'); d.printed = new PassThrough(); return d.printed; },
    start: async () => { d.did.push('start'); if (d.startFails) throw new Error('no such image'); },
  });
  d.docker = { modem: { demuxStream: (from, out, err) => { from.on('data', (chunk) => err.write(chunk)); } }, getContainer: box, createContainer: async (o) => { d.made.push(o); d.did.push('create'); return box(o.name); }, listContainers: async (o) => { d.asked = o; return d.old.map((Id) => ({ Id })); } };
  return d;
}
const containers = (d, left = []) => inContainers({ docker: d.docker, image: 'img:1', home: 'abc', hostConfig: (own) => ({ ...own, ReadonlyRootfs: true }), settings: (hire, at) => ({ env: { A: '1', WORK: at.work, J41_LLM_API_KEY: 'key-of-the-model' }, leave: () => left.push(hire.jobId) }) });
const HIRE = { jobId: 'job-1', agentId: 'agent-1' };

test('a container: two folders of this hire, the one to read from closed for writing, no log, and the walls of every other', async () => {
  const d = madeUpDocker();
  const left = [];
  const box = await containers(d, left).launch({ hire: HIRE, work: '/h/worker', way: '/h/for-worker' });
  const [{ name, Env, HostConfig, Labels, Image }] = d.made;
  assert.deepEqual([name, Image, Env], ['j41-sealed-job-1', 'img:1', ['A=1', 'WORK=/app/job', 'J41_LLM_API_KEY=key-of-the-model']]);
  assert.deepEqual(HostConfig, { Binds: ['/h/worker:/app/job', '/h/for-worker:/app/hire:ro'], AutoRemove: true, LogConfig: { Type: 'none', Config: {} }, ReadonlyRootfs: true });
  assert.deepEqual(Labels, { [OURS]: 'abc', 'j41.agent.id': 'agent-1', 'j41.ephemeral': 'true' });
  assert.deepEqual(d.did, ['remove j41-sealed-job-1', 'create', 'wait removed', 'attach', 'start'], 'one that was left over goes first, and it is asked how it ends before it begins');
  assert.deepEqual(left, []);
  d.gone({ StatusCode: 3 });
  assert.deepEqual([await box.ended, left], [{ code: 3, said: [] }, ['job-1']]);
});

test('a container that can\'t start leaves nothing behind, and one that Docker loses sight of is ended', async () => {
  const d = madeUpDocker();
  const left = [];
  d.startFails = true;
  await assert.rejects(containers(d, left).launch({ hire: HIRE, work: '/w', way: '/f' }), /no such image/);
  assert.deepEqual([left.length > 0, d.removed.length], [true, 2]);
  const e = madeUpDocker();
  const box = await containers(e).launch({ hire: HIRE, work: '/w', way: '/f' });
  e.fails(new Error('socket hang up'));
  assert.deepEqual([await box.ended, e.removed.length], [{ code: null, said: [] }, 2]);
});

const DIED = `node:internal/modules/cjs/loader:1433
    throw err;
    ^

Error: EACCES: permission denied, open '/app/job-agent.js'
    at Object.openSync (node:fs:573:18)
  errno: -13,
  code: 'EACCES',
  syscall: 'open',
  path: '/app/job-agent.js'
}

Node.js v22.21.1
`;
const folderFor = (t) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealed-said-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };

test('a worker that ends before it has a log of its own: its last lines come back, without the places in the program and without a key', async (t) => {
  const work = folderFor(t);
  const run = async (says, during = () => {}) => {
    const d = madeUpDocker();
    const box = await containers(d).launch({ hire: HIRE, work, way: '/f' });
    for (const text of [says].flat()) d.says(text);
    during();
    d.printed.end();
    d.gone({ StatusCode: 1 });
    return (await box.ended).said;
  };
  assert.deepEqual(await run([DIED.slice(0, 90), DIED.slice(90)]), ['Error: EACCES: permission denied, open \'/app/job-agent.js\'', 'errno: -13,', 'code: \'EACCES\',']);
  assert.deepEqual(await run('no key: key-of-the-model\n'), ['no key: …'], 'what its environment calls a key or a token is no text for a log');
  const many = await run(Array.from({ length: 5000 }, (_, i) => `line ${i} ${'x'.repeat(300)}\n`));
  assert.deepEqual([many.length, many.at(-1).startsWith('line 4999 x'), many.every((line) => line.length <= 200)], [3, true, true]);
  // From its first own line on what it says may have words of the hire in it: nothing of that comes back.
  const log = path.join(work, 'worker.log');
  assert.deepEqual(await run('Translate this.\n', () => fs.writeFileSync(log, 'x')), []);
  assert.deepEqual(await run(DIED), await run(DIED), 'the log of the worker before it says nothing of this one');
  assert.equal((await run(DIED)).length, 3);
  assert.deepEqual(await run('Translate this.\n', () => fs.appendFileSync(log, 'x')), []);
});

test('a worker that has begun has written into its own log at once, also the second one of a hire', (t) => {
  const work = folderFor(t);
  const log = path.join(work, 'worker.log');
  const begins = () => require('node:child_process').execFileSync(process.execPath, ['-e', `require(${JSON.stringify(path.join(__dirname, '..', 'src', 'sealed-door.js'))}).printHere(${JSON.stringify(work)})`], { encoding: 'utf8' });
  assert.equal(begins(), '');
  const { size } = fs.statSync(log);
  begins();
  assert.ok(size > 0 && fs.statSync(log).size > size, 'so nothing that it prints later is taken for its last words (lastWords)');
});

test('a Docker that shows nothing of what it prints: the worker runs all the same', async () => {
  const d = madeUpDocker();
  d.attachFails = true;
  const box = await containers(d).launch({ hire: HIRE, work: '/w', way: '/f' });
  d.gone({ StatusCode: 1 });
  assert.deepEqual(await box.ended, { code: 1, said: [] });
});

test('what a killed dispatcher left is ended, only its own', async () => {
  const d = madeUpDocker();
  d.old = ['one', 'missing'];
  await containers(d).clearOld();
  assert.deepEqual([d.asked, d.removed], [{ all: true, filters: { label: ['j41.sealed.dispatcher=abc'] } }, ['one', 'missing']]);
});

test('"local" needs its own permission; there it has a home of its own and nothing of this program\'s environment', async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'sealed-local-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const program = path.join(work, 'program.js');
  fs.writeFileSync(program, 'require("fs").writeFileSync("env.json", JSON.stringify(process.env)); process.stdin.on("close", () => process.exit(4)).resume();');
  let isAllowed = false;
  const { launch } = besideUs({ program, isAllowed: () => isAllowed, settings: () => ({ env: { A: '1' }, leave: () => {} }) });
  await assert.rejects(launch({ hire: HIRE, work, way: work }), { code: 'LOCAL_NOT_ALLOWED' });
  isAllowed = true;
  process.env.J41_KEYS_PASSPHRASE = 'secret';
  t.after(() => { delete process.env.J41_KEYS_PASSPHRASE; });
  const box = await launch({ hire: HIRE, work, way: work });
  t.after(() => box.end());
  const file = path.join(work, 'env.json');
  for (let i = 0; i < 400 && !(fs.existsSync(file) && fs.readFileSync(file, 'utf8')); i++) await new Promise((go) => { setTimeout(go, 20); });
  const env = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(env).filter((k) => !['PATH', 'LANG', 'TZ', 'NODE_ENV', 'NODE_OPTIONS', 'J41_TEST_FILE'].includes(k)).sort(), ['A', 'HOME', 'J41_ENDS_WITH_DISPATCHER']); // the two before the last are of the guard for tests
  assert.equal(env.HOME, work);
  await box.end();
  assert.deepEqual(await box.ended, { code: null, said: [] });
  fs.writeFileSync(program, 'throw new Error("broken");');
  assert.ok((await (await launch({ hire: HIRE, work, way: work })).ended).said.includes('Error: broken'));
});

function hireThatIsOver(t, kept) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealed-end-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of ['worker', 'for-worker', 'to-send', 'up']) fs.mkdirSync(path.join(dir, name));
  const h = { dir, kept: () => kept, keep: async (more) => { Object.assign(kept, more); } };
  return { h, left: () => fs.readdirSync(dir) };
}
const BOX = { kind: 'container', since: '2026-12-23T10:00:00.000Z' };

test('the end: what the worker had goes, and that is signed and sent once, the same one after an outage', async (t) => {
  const { h, left } = hireThatIsOver(t, { box: BOX, usage: { llmCalls: 2 } });
  const [signed, sent] = [[], []];
  let isAway = true;
  const o = {
    hire: h, jobId: 'job-1', now: () => Date.parse('2026-12-23T11:00:00.000Z') + signed.length, attest: async (facts) => { signed.push(facts); return { ...facts, signature: 's' }; },
    client: () => ({ submitAttestation: async (a) => { if (isAway) throw Object.assign(new Error('away'), { statusCode: 503, code: 'UNAVAILABLE' }); sent.push(a); } }),
  };
  await assert.rejects(endWork(o), { code: 'HIRE_STEP_LATER' });
  assert.deepEqual(left(), ['up'], 'deleted, whether Junction41 answers or not');
  isAway = false;
  await endWork(o);
  await endWork(o);
  assert.deepEqual([signed, sent.length, sent[0].destroyedAt], [[{ jobId: 'job-1', box: 'container', createdAt: BOX.since, destroyedAt: '2026-12-23T11:00:00.000Z', usage: { llmCalls: 2 } }], 1, '2026-12-23T11:00:00.000Z']);
});

test('the end of a hire that never had a worker: nothing is signed; and a refusal for good isn\'t asked again', async (t) => {
  const none = hireThatIsOver(t, {});
  await endWork({ hire: none.h, jobId: 'job-1', now: Date.now, attest: async () => assert.fail('signed'), client: () => assert.fail('sent') });
  assert.deepEqual(none.left(), ['up']);
  const kept = { box: BOX };
  const no = hireThatIsOver(t, kept);
  let asked = 0;
  const o = { hire: no.h, jobId: 'job-1', now: Date.now, attest: async (f) => f, client: () => ({ submitAttestation: async () => { asked += 1; throw Object.assign(new Error('no'), { statusCode: 409, code: 'JOB_NOT_PAID' }); } }) };
  await endWork(o);
  await endWork(o);
  assert.deepEqual([asked, kept.attestRefused], [1, 'JOB_NOT_PAID']);
});
