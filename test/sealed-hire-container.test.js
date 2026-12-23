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

test('a whole hire in a job container: it answers, reads a file, delivers and is gone', { skip: !image && 'J41_SEALED_IMAGE names no image', timeout: 300_000 }, async (t) => {
  const Docker = require('dockerode');
  // The walls as the dispatcher builds them, with the stock profile for system calls.
  fs.mkdirSync(path.join(os.homedir(), '.j41', 'dispatcher'), { recursive: true });
  fs.copyFileSync(path.join(__dirname, '..', 'node_modules', '@junction41', 'secure-setup', 'profiles', 'seccomp-agent.json'), path.join(os.homedir(), '.j41', 'seccomp-agent.json'));
  const { jobHostConfig } = require('../src/cli.js');
  const { inContainers } = require('../src/sealed-hires/launch');
  const { sealedEnv } = require('../src/sealed-hires/worker-env');
  const { createStartWork } = require('../src/sealed-hires/worker');
  const { madeUpModel } = require('./helpers/made-up-model');
  const { createWorkScene, settingsFor, SOUL } = require('./helpers/sealed-work-scene');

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
    settings: ({ jobId, agentId }, at) => ({ env: { ...sealedEnv(settingsFor({ url: 'http://127.0.0.1:1/v1' }), { jobId, agentId, ...at }), NODE_OPTIONS: '--require /test/model.js' }, leave: () => {} }),
  });
  t.after(() => launcher.clearOld());
  const s = await createWorkScene(t, { launcher });
  assert.equal(s.o.startWork.box, 'container');
  assert.equal(typeof createStartWork, 'function');
  const mineNow = () => docker.listContainers({ all: true, filters: { label: [`j41.sealed.dispatcher=${home}`] } });

  const h = await s.works('Translate MARKER-ORDER.');
  await h.hears('Answer to: Translate MARKER-ORDER.');
  const [box] = await mineNow();
  const is = await docker.getContainer(box.Id).inspect();
  assert.deepEqual([is.HostConfig.LogConfig.Type, is.HostConfig.ReadonlyRootfs, is.HostConfig.CapDrop, is.HostConfig.NetworkMode, is.Config.User], ['none', true, ['ALL'], 'none', `${process.getuid()}:${process.getgid()}`]);
  assert.ok(walls.SecurityOpt.some((x) => x.startsWith('seccomp=')) && walls.SecurityOpt.includes('no-new-privileges:true'));
  assert.deepEqual(is.Mounts.map((m) => [m.Destination, m.RW]).sort(), [['/app/hire', false], ['/app/job', true], ['/test', false]]);
  // Nothing in it opens a hire, a wallet or Junction41.
  const inside = (...args) => execFileSync('docker', ['exec', box.Id, ...args], { encoding: 'utf8' });
  const env = inside('node', '-e', 'console.log(JSON.stringify(process.env))');
  assert.doesNotMatch(env, /SIGNING|CANARY|KEYS_FILE|IDENTITY|SESSION|PASSPHRASE/);
  const files = inside('node', '-e', 'const fs=require("fs");for(const d of ["/app/job","/app/hire"])for(const f of fs.readdirSync(d,{recursive:true,withFileTypes:true}))if(f.isFile())console.log(fs.readFileSync(f.parentPath+"/"+f.name,"utf8"))');
  for (const [at, secret] of s.secrets(h)) assert.equal(files.includes(secret) || env.includes(secret), false, at);
  assert.throws(() => inside('node', '-e', 'require("fs").writeFileSync("/app/hire/x","")'), /EROFS|read-only/);

  const file = path.join(mine, 'notes.txt');
  fs.writeFileSync(file, 'MARKER-FILE is what it says.');
  await h.buyer.sendFiles({ id: 'f', files: [{ path: file, name: 'notes.txt', type: 'text/plain' }] });
  await s.goes(() => model.asked('MARKER-FILE') === 1, 'the file never came to the model');
  await h.ends();
  await s.goes(() => h.job.status === 'delivered');
  await s.goes(async () => (await mineNow()).length === 0, 'the container stayed');
  assert.match((await h.delivered())[0].text, /MARKER-FILE/);
  assert.match(model.prompts[0].messages[0].content, new RegExp(SOUL));
  h.job.status = 'completed';
  await s.goes(() => s.j41.attestations.length === 1);
  assert.equal(s.j41.attestations[0].containerId, `j41-sealed-${h.job.id}`);
  assert.equal(fs.existsSync(h.work), false);
});
