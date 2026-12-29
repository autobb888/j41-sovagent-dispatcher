'use strict';
/** The job image says which dispatcher built it, and `start` refuses every other one before an agent goes online. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const VERSION = require('../package.json').version;
const LABEL = 'io.junction41.dispatcher-version';

/** The real CLI with a `docker` that knows one image, whose label is `label` (null: no image). `runs`: what becomes of a container of it. */
async function cli(args, { label, runtime = 'docker', until = null, runs = 'exit 0' }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-image-'));
  const dir = path.join(home, '.j41', 'dispatcher');
  fs.mkdirSync(path.join(dir, 'agents', 'agent-1'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'agents', 'agent-1', 'keys.json'), JSON.stringify({ identity: 'agent1@', iAddress: 'iAgent1', address: 'Raddr', wif: 'Uw' }), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'config.toml'), `[platform]\napi_url = "http://127.0.0.1:1/stub"\nnetwork = "verustest"\n[runtime]\nhealth_port = 0\ncontrol_api_port = 0\n`);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ runtime }));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  const asked = path.join(home, 'docker-calls');
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh
echo "$*" >> '${asked}'
case "$*" in
  *gpu-jail*) exit 0;;
  "image inspect"*) ${label === null ? 'exit 1' : `case "$*" in *"${LABEL}"*) echo '${label}';; *) echo '[]';; esac`};;
  build*) exit 0;;
  run*) ${runs};;
esac
exit 0
`, { mode: 0o755 });
  const env = { ...process.env, HOME: home, PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin` };
  delete env.NODE_ENV; delete env.J41_JOB_IMAGE; delete env.J41_JOB_TAG;
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'cli.js'), ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  const code = await new Promise((resolve) => {
    const on = (b) => { out += b; if (until && out.includes(until)) child.kill('SIGKILL'); };
    child.stdout.on('data', on); child.stderr.on('data', on);
    child.on('close', resolve);
  });
  const calls = fs.existsSync(asked) ? fs.readFileSync(asked, 'utf8') : '';
  const r = { code, out, calls, pid: fs.existsSync(path.join(dir, 'dispatcher.pid')), boots: fs.existsSync(path.join(dir, 'daemon-boots.json')) };
  fs.rmSync(home, { recursive: true, force: true });
  return r;
}
const BANNER = 'Ephemeral Job Containers';

for (const [name, label] of [['no version', ''], ['no version (docker prints <no value>)', '<no value>'], ['an older version', '2.37.5']]) {
  test(`start refuses a job image with ${name}, names the one command, and has touched nothing`, async () => {
    const r = await cli(['start'], { label, until: BANNER });
    assert.strictEqual(r.code, 1, r.out);
    assert.match(r.out, /Refusing to start: the job image j41\/job-agent:latest/);
    assert.ok(r.out.includes(VERSION));
    assert.deepStrictEqual(r.out.match(/j41-dispatcher [a-z-]+.*/g), ['j41-dispatcher build-image'], 'one command');
    assert.deepStrictEqual([r.pid, r.boots], [false, false]);
  });
}

test('start refuses an image that doesn\'t run as the user of this computer, says why, and has touched nothing', async () => {
  const r = await cli(['start'], { label: VERSION, until: BANNER, runs: `echo "EACCES: permission denied, access '/app/job-agent.js'" >&2; exit 8` });
  assert.strictEqual(r.code, 1, r.out);
  assert.match(r.out, new RegExp(`Refusing to start: the job image j41/job-agent:latest doesn't run as your user \\(${process.getuid()}\\): EACCES: permission denied, access '/app/job-agent\\.js'`));
  assert.deepStrictEqual(r.out.match(/j41-dispatcher [a-z-]+.*/g), ['j41-dispatcher build-image'], 'one command');
  assert.deepStrictEqual([r.pid, r.boots], [false, false]);
  assert.match(r.calls, new RegExp(`^run --rm --network none --user ${process.getuid()}:${process.getgid()} `, 'm'));
});

test('start refuses where Docker itself can\'t start the image, with Docker\'s own reason, and says nothing of the user or of building it again', async () => {
  const r = await cli(['start'], { label: VERSION, until: BANNER, runs: `echo "docker: Error response from daemon: no space left on device" >&2; exit 125` });
  assert.strictEqual(r.code, 1, r.out);
  assert.match(r.out, /Refusing to start: Docker can't start the job image j41\/job-agent:latest: docker: Error response from daemon: no space left on device/);
  assert.doesNotMatch(r.out, /your user|build-image/);
  assert.deepStrictEqual([r.pid, r.boots], [false, false]);
});

test('start goes on with an image of its own version, and never asks in local mode', async () => {
  assert.ok((await cli(['start'], { label: VERSION, until: BANNER })).out.includes(BANNER));
  const local = await cli(['start', '--dev-unsafe'], { label: '2.37.5', runtime: 'local', until: BANNER });
  assert.ok(local.out.includes(BANNER), local.out);
});

// That it leaves its own alone: test/job-image-inputs.test.js.
test('build-image rebuilds an image of another version without --force', async () => {
  const old = await cli(['build-image'], { label: '2.37.5' });
  assert.match(old.calls, new RegExp(`build .*J41_DISPATCHER_VERSION=${VERSION.replace(/\./g, '\\.')} `));
});

test('the recipe writes the version into the label', () => {
  const df = fs.readFileSync(path.join(ROOT, 'Dockerfile.job-agent'), 'utf8');
  assert.match(df, /^ARG J41_DISPATCHER_VERSION/m);
  assert.match(df, new RegExp(`^LABEL ${LABEL.replace(/\./g, '\\.')}=.*\\$\\{?J41_DISPATCHER_VERSION`, 'm'));
});
