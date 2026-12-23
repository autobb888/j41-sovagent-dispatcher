'use strict';
/** 2.40.1, finding 8: `build-image` kept an image of the same version when the worker's code had changed. It compares what goes in. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');

/** A copy of this package with its real CLI, and a docker that keeps nothing but the labels of the job image it "built". */
function install(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-inputs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of ['src', 'scripts', 'docker', 'templates', 'vendor', 'package.json', 'package.docker.json', 'Dockerfile.job-agent', 'Dockerfile.gpu-jail']) {
    if (fs.existsSync(path.join(ROOT, name))) fs.cpSync(path.join(ROOT, name), path.join(dir, name), { recursive: true });
  }
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
  fs.mkdirSync(path.join(dir, 'home', '.j41', 'dispatcher'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'bin', 'docker'), `#!${process.execPath}
const fs = require('fs'); const at = ${JSON.stringify(path.join(dir, 'image.json'))};
const args = process.argv.slice(2); const all = args.join(' ');
if (all.includes('gpu-jail')) process.exit(0);
const image = fs.existsSync(at) ? JSON.parse(fs.readFileSync(at, 'utf8')) : null;
if (args[0] === 'build') {
  const labels = { 'io.junction41.dispatcher-version': (all.match(/J41_DISPATCHER_VERSION=(\\S+)/) || [])[1] };
  args.forEach((a, i) => { if (a === '--label') { const [k, v] = args[i + 1].split('='); labels[k] = v; } });
  fs.writeFileSync(at, JSON.stringify({ labels, builds: (image ? image.builds : 0) + 1 }));
} else if (args[0] === 'image' && args[1] === 'inspect') {
  if (!image) process.exit(1);
  const f = args.indexOf('--format');
  console.log(f < 0 ? '[]' : args[f + 1].replace(/\\{\\{index .Config.Labels "([^"]+)"\\}\\}/g, (_, k) => image.labels[k] || '<no value>'));
}
`, { mode: 0o755 });
  const env = { ...process.env, HOME: path.join(dir, 'home'), PATH: `${path.join(dir, 'bin')}:${path.dirname(process.execPath)}:/usr/bin:/bin` };
  for (const k of ['NODE_ENV', 'J41_JOB_IMAGE', 'J41_JOB_TAG', 'J41_USE_LOCAL_SDK', 'J41_BUILD_NO_CACHE']) delete env[k];
  const image = () => JSON.parse(fs.readFileSync(path.join(dir, 'image.json'), 'utf8'));
  return {
    dir, image,
    set: (labels) => fs.writeFileSync(path.join(dir, 'image.json'), JSON.stringify({ ...image(), labels: { ...image().labels, ...labels } })),
    /** How often the image was built after this command, and what the command said. */
    run(...args) {
      const r = spawnSync(process.execPath, [path.join(dir, 'src', 'cli.js'), 'build-image', ...args], { cwd: dir, env, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /gpu-jail.*(already exists|is ready)/, 'the other image has its turn too');
      assert.equal(fs.existsSync(path.join(dir, '.build-temp')), false, 'nothing is left behind');
      return { builds: image().builds, said: r.stdout };
    },
  };
}

test('build-image keeps an image built from the same files, and builds again when the code of a worker changed', (t) => {
  const i = install(t);
  assert.equal(i.run().builds, 1);
  const again = i.run();
  assert.equal(again.builds, 1, 'nothing changed');
  assert.match(again.said, /already.*[\s\S]*build-image --force/);
  fs.appendFileSync(path.join(i.dir, 'src', 'executors', 'base.js'), '\n// another line\n');
  assert.equal(i.run().builds, 2, 'same version, other code');
  fs.appendFileSync(path.join(i.dir, 'Dockerfile.job-agent'), '\n# another line\n');
  assert.equal(i.run().builds, 3, 'another recipe');
  fs.appendFileSync(path.join(i.dir, 'src', 'cli.js'), '\n// not in the image\n');
  assert.equal(i.run().builds, 3, 'a file that no worker gets');
  assert.equal(i.run('--force').builds, 4);
});

test('an image of another version, or one that does not say what went in, is built again', (t) => {
  const i = install(t);
  i.run();
  i.set({ 'io.junction41.dispatcher-version': '2.37.5' });
  assert.equal(i.run().builds, 2);
  i.set({ 'io.junction41.inputs': undefined });
  assert.equal(i.run().builds, 3);
  assert.equal(i.run().builds, 3);
});
