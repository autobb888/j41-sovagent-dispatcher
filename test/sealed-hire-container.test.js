'use strict';
/**
 * A whole sealed hire with its worker in a real job container, with the walls that every job container has and without a network. It
 * needs an image, so it runs only where one is named: J41_JOB_TAG=mine scripts/build-image.sh, then J41_SEALED_IMAGE=j41/job-agent:mine.
 */
process.env.NODE_ENV = 'test';
process.env.J41_RUNTIME ||= 'docker';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const image = process.env.J41_SEALED_IMAGE;

/** The way into a container, with a made-up model that it reaches by a socket: there is no network in it. `walls()`: how it was closed. */
async function boxesOf(t) {
  const Docker = require('dockerode');
  // The walls as the dispatcher builds them, with the stock profile for system calls.
  fs.mkdirSync(path.join(os.homedir(), '.j41', 'dispatcher'), { recursive: true });
  fs.copyFileSync(path.join(__dirname, '..', 'node_modules', '@junction41', 'secure-setup', 'profiles', 'seccomp-agent.json'), path.join(os.homedir(), '.j41', 'seccomp-agent.json'));
  const { jobHostConfig } = require('../src/cli.js');
  const { inContainers } = require('../src/sealed-hires/launch');
  const { sealedEnv } = require('../src/sealed-hires/worker-env');
  const { madeUpModel } = require('./helpers/made-up-model');
  const { settingsFor } = require('./helpers/sealed-work-scene');

  const mine = fs.mkdtempSync(path.join(os.tmpdir(), 'm-'));
  t.after(() => fs.rmSync(mine, { recursive: true, force: true }));
  const model = await madeUpModel(t, { listenAt: [path.join(mine, 'model.sock')] });
  fs.copyFileSync(path.join(__dirname, 'helpers', 'model-over-socket.js'), path.join(mine, 'model.js'));
  const docker = new Docker();
  const home = `test-${process.pid}`;
  let walls = null;
  const launcher = inContainers({
    docker, image, home,
    hostConfig: (own) => { walls = { ...jobHostConfig(own), NetworkMode: 'none', Dns: undefined }; return { ...walls, Binds: [...own.Binds, `${mine}:/test:ro`] }; },
    settings: ({ jobId, agentId }, at) => ({ env: { ...sealedEnv(settingsFor({ url: 'http://model.test/v1' }), { jobId, agentId, ...at }), NODE_OPTIONS: '--require /test/model.js' }, leave: () => {} }),
  });
  t.after(() => launcher.clearOld());
  return { launcher, model, docker, mine, walls: () => walls, mineNow: () => docker.listContainers({ all: true, filters: { label: [`j41.sealed.dispatcher=${home}`] } }) };
}

test('a whole hire in a job container: it answers, reads a file, is killed and goes on, delivers and is gone', { skip: !image && 'J41_SEALED_IMAGE names no image', timeout: 300_000 }, async (t) => {
  const { createWorkScene, SOUL } = require('./helpers/sealed-work-scene');
  const { launcher, model, docker, mine, walls, mineNow } = await boxesOf(t);
  const s = await createWorkScene(t, { launcher });
  assert.equal(s.o.startWork.box, 'container');

  const h = await s.works('Translate MARKER-ORDER.');
  await h.hears('Answer to: Translate MARKER-ORDER.');
  const [box] = await mineNow();
  const is = await docker.getContainer(box.Id).inspect();
  assert.deepEqual([is.HostConfig.LogConfig.Type, is.HostConfig.ReadonlyRootfs, is.HostConfig.CapDrop, is.HostConfig.NetworkMode, is.Config.User], ['none', true, ['ALL'], 'none', `${process.getuid()}:${process.getgid()}`]);
  assert.ok(walls().SecurityOpt.some((x) => x.startsWith('seccomp=')) && walls().SecurityOpt.includes('no-new-privileges:true'));
  assert.deepEqual(is.Mounts.map((m) => [m.Destination, m.RW]).sort(), [['/app/hire', false], ['/app/job', true], ['/test', false]]);
  // Nothing in it opens a hire, a wallet or Junction41.
  const inside = (...args) => execFileSync('docker', ['exec', box.Id, ...args], { encoding: 'utf8', stdio: 'pipe' });
  const env = inside('node', '-e', 'console.log(JSON.stringify(process.env))');
  assert.doesNotMatch(env, /SIGNING|CANARY|KEYS_FILE|IDENTITY|SESSION|PASSPHRASE/);
  const files = inside('node', '-e', 'const fs=require("fs");for(const d of ["/app/job","/app/hire"])for(const f of fs.readdirSync(d,{recursive:true,withFileTypes:true}))if(f.isFile())console.log(fs.readFileSync(f.parentPath+"/"+f.name,"utf8"))');
  for (const [at, secret] of s.secrets(h)) assert.equal(files.includes(secret) || env.includes(secret), false, at);
  assert.throws(() => inside('node', '-e', 'require("fs").writeFileSync("/app/hire/x","")'), /EROFS|read-only/);

  const file = path.join(mine, 'notes.txt');
  fs.writeFileSync(file, 'MARKER-FILE is what it says.');
  await h.buyer.sendFiles({ id: 'f', files: [{ path: file, name: 'notes.txt', type: 'text/plain' }] });
  await h.hears('MARKER-FILE is what it says.');

  // Docker, or somebody, ends the container: another one goes on.
  await docker.getContainer(box.Id).kill();
  await h.buyer.say({ id: 'q', kind: 'chat', text: 'Are you there?' });
  await s.goes(async () => { s.pass(61_000); return (await h.texts()).some((x) => x.includes('Are you there?')); }, 'no other container went on');
  assert.notEqual((await mineNow())[0].Id, box.Id);
  const texts = await h.texts();
  assert.deepEqual([texts.length, model.asked('MARKER-FILE'), model.asked('Translate MARKER-ORDER.')], [new Set(texts).size, 1, 1], texts.join(' / '));
  await h.ends();
  await s.goes(() => h.job.status === 'delivered');
  await s.goes(async () => (await mineNow()).length === 0, 'the container stayed');
  assert.match((await h.delivered())[0].text, /MARKER-FILE/);
  assert.match(model.prompts[0].messages[0].content, new RegExp(SOUL));
  h.job.status = 'completed';
  await s.goes(() => s.j41.attestations.length === 1);
  assert.equal(s.j41.attestations[0].box, 'container');
  assert.equal(fs.existsSync(h.work), false);
});

test('a sovagent in a job container hires a helper, is killed, and delivers what that one sent', { skip: !image && 'J41_SEALED_IMAGE names no image', timeout: 300_000 }, async (t) => {
  const { createHelpersScene } = require('./helpers/helpers-scene');
  const { createWorkScene } = require('./helpers/sealed-work-scene');
  const { reader } = require('./helpers/sealed-scene');
  const { launcher, model, docker, mineNow } = await boxesOf(t);
  model.answer = (asked) => {
    if (asked.startsWith('Write three letters.')) return { tool: 'find_helper', args: { words: 'translation' } };
    if (asked.startsWith('These offer something like it')) return { tool: 'hire_helper', args: { listing: 1, task: 'Translate this page into Dutch.' } };
    if (asked.startsWith('Hired, as helper 1')) return 'PART ONE';
    if (asked.includes('has delivered its part')) return { tool: 'deliver_helper_file', args: { helper: 1, file: 'page-2.txt' } };
    if (asked.startsWith('The buyer gets it')) return { tool: 'finish_helper', args: { helper: 1 } };
    return asked.startsWith('You are done with it') ? 'PART TWO' : `Answer to: ${asked}`;
  };
  const x = await createHelpersScene(t, { createScene: createWorkScene, launcher });
  const got = reader();
  const reads = (words) => x.s.goes(async () => { await x.carol.receive(got); return got.texts().some((m) => m?.includes(words)); }, `the buyer never read: ${words}`);
  await reads('PART ONE');
  const [box] = await mineNow();
  await x.works();
  await docker.getContainer(box.Id).kill();
  await x.s.goes(() => x.s.program.seller.list()[0].code === 'WORKER_ENDED');
  x.s.pass(61_000); // another one begins after a minute
  x.job = { status: 'delivered' };
  await x.delivered();
  await reads('PART TWO');
  assert.notEqual((await mineNow())[0].Id, box.Id);
  assert.equal(x.purchases().length, 1);
  x.s.program.seller.askedToEnd(x.main.id);
  await x.s.goes(() => x.main.status === 'delivered');
  await x.carol.receive(got);
  const delivery = got.messages.find((m) => m.kind === 'delivery');
  assert.match(delivery.text, /PART ONE[^]*PART TWO/);
  assert.deepEqual(got.messages.find((m) => m.kind === 'file' && m.hash === delivery.about.manifest).files.map((f) => f.name), ['helper-1-page-2.txt']);
  await x.s.goes(async () => (await mineNow()).length === 0, 'the container stayed');
});
