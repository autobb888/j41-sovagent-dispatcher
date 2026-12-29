'use strict';
/**
 * A job container runs as whoever runs the dispatcher, and that is user 1000 only on some computers. The image has to run as anybody, and `start` finds out
 * before anybody pays. That a real image does: test/docker/image-users.js.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { checkImageRuns, jobImage, LOOK } = require('../src/job-image');

const exits = (code, stderr = '', more = {}) => async (args) => { exits.args = args; if (code) throw Object.assign(new Error('Command failed'), { code, stderr, ...more }); };

test('the image is started as a job is: by its name, as this user, with the walls and without a network', async () => {
  assert.deepEqual(await checkImageRuns({ image: 'mine:1', user: '501:20', run: exits(0) }), { state: 'runs' });
  assert.match(exits.args.join(' '), /^run --rm --network none --user 501:20 --read-only --cap-drop ALL --security-opt no-new-privileges:true --entrypoint node mine:1 -e /);
  assert.equal(exits.args.at(-1), '/app');
  await checkImageRuns({ run: exits(0) });
  assert.ok(exits.args.includes(`${process.getuid()}:${process.getgid()}`), 'the number of whoever runs this program');
  assert.deepEqual([jobImage({}), jobImage({ J41_JOB_IMAGE: 'a/b', J41_JOB_TAG: 'c' })], ['j41/job-agent:latest', 'a/b:c']);
});

test('one that can\'t run fails with the reason, and a Docker that gives no answer says nothing about it', async () => {
  const no = 'EACCES: permission denied, access \'/app/job-agent.js\'';
  assert.deepEqual(await checkImageRuns({ run: exits(8, `${no}\n`) }), { state: 'fails', why: no });
  assert.deepEqual(await checkImageRuns({ run: exits(1, `node:fs:441\n    return binding.open(\n                   ^\n\nError: ${no}\n    at x`) }), { state: 'fails', why: `Error: ${no}` });
  assert.equal((await checkImageRuns({ run: exits(125, 'docker: Error response from daemon: no space left') })).state, 'fails');
  for (const e of [[null, 'x', { killed: true }], ['ENOENT', '']]) assert.equal((await checkImageRuns({ run: async () => { throw Object.assign(new Error('timed out'), { code: e[0], ...e[2] }); } })).state, 'unknown');
});

test('what looks inside the container finds one file that this user may not read, however deep it lies', { skip: process.getuid() === 0 && 'root reads everything here' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-app-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'a', 'b'), { recursive: true });
  const deep = path.join(dir, 'a', 'b', 'x.js');
  fs.writeFileSync(deep, '');
  const look = () => spawnSync(process.execPath, ['-e', LOOK, dir], { encoding: 'utf8' });
  assert.equal(look().status, 0);
  fs.chmodSync(deep, 0);
  const is = look();
  assert.deepEqual([is.status, is.stderr.includes(`EACCES: permission denied, access '${deep}'`)], [8, true], is.stderr);
});

test('the recipe gives the program to everybody to read, after the last file is in it', () => {
  const recipe = fs.readFileSync(path.join(__dirname, '..', 'Dockerfile.job-agent'), 'utf8');
  const at = recipe.search(/^RUN .*chmod -R a\+rX \/app$/m);
  assert.ok(at > recipe.lastIndexOf('\nCOPY ') && at < recipe.indexOf('\nUSER node'), 'a file that is copied later would be closed again');
});
