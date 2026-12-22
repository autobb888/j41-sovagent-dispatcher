'use strict';
/**
 * The job container runs under the seccomp profile of @junction41/secure-setup, which allows
 * neither link nor linkat. Claiming a slot with a hard link failed there with EPERM, so that no
 * worker could sign anything, while every test without the profile passed.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const { SignChannelClient } = require('../src/sign-channel-client.js');

const ROOT = path.join(__dirname, '..');
const PROFILE = path.join(ROOT, 'node_modules/@junction41/secure-setup/profiles/seccomp-agent.json');

async function channel(slots) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'j41-sign-seccomp-'));
  await fsp.mkdir(path.join(dir, 'req'));
  await fsp.mkdir(path.join(dir, 'resp'));
  for (let i = 0; i < slots; i++) await fsp.writeFile(path.join(dir, 'req', `${randomUUID()}.json`), '');
  return dir;
}

const eperm = async () => { throw Object.assign(new Error('EPERM: operation not permitted, link'), { code: 'EPERM' }); };

test('a slot is claimed where the sandbox forbids hard links, and by one caller only', async (t) => {
  t.mock.method(fsp, 'link', eperm);
  const dir = await channel(8);
  const client = new SignChannelClient({ channelDir: dir });
  const taken = await Promise.all(Array.from({ length: 8 },
    (_, i) => client._claimAndWrite('signMessage', { message: `m${i}` }, Date.now() + 3000)));
  assert.equal(new Set(taken.map((s) => s.id)).size, 8);
  const written = taken.map((s) => JSON.parse(fs.readFileSync(s.reqPath, 'utf8')));
  assert.deepEqual(written.map((w) => w.params.message).sort(), Array.from({ length: 8 }, (_, i) => `m${i}`));
  assert.deepEqual(fs.readdirSync(path.join(dir, 'req')).filter((n) => n.endsWith('.claim')), []);
});

test('a slot that somebody else has claimed, or that is gone, is left alone', async (t) => {
  t.mock.method(fsp, 'link', eperm);
  const dir = await channel(1);
  const client = new SignChannelClient({ channelDir: dir });
  const [slot] = await client._listEmptySlots();
  await fsp.writeFile(`${slot.reqPath}.claim`, '');
  assert.equal(await client._tryExclusiveWrite(slot, 'signMessage', {}), null);
  assert.equal(fs.statSync(slot.reqPath).size, 0);
  assert.equal(fs.existsSync(`${slot.reqPath}.claim`), true, 'the claim of the other one stays');
  await fsp.unlink(`${slot.reqPath}.claim`);
  await fsp.unlink(slot.reqPath);
  assert.equal(await client._tryExclusiveWrite(slot, 'signMessage', {}), null);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'req')), []);
});

test('CLASS: nothing in the job image needs a file call that the stock profile forbids', () => {
  const profile = JSON.parse(fs.readFileSync(PROFILE, 'utf8'));
  assert.notEqual(profile.defaultAction, 'SCMP_ACT_ALLOW');
  const allowed = new Set(profile.syscalls.filter((r) => r.action === 'SCMP_ACT_ALLOW').flatMap((r) => r.names));
  // what a call of Node's fs needs from the kernel; one of the names is enough
  const needs = {
    link: ['link', 'linkat'], symlink: ['symlink', 'symlinkat'], rename: ['rename', 'renameat', 'renameat2'],
    copyFile: ['copy_file_range', 'sendfile'], cp: ['copy_file_range', 'sendfile'], truncate: ['truncate'],
    chown: ['chown'], lchown: ['lchown'], watch: ['inotify_init1'],
  };
  const forbidden = Object.keys(needs).filter((c) => !needs[c].some((n) => allowed.has(n)));
  assert.ok(forbidden.includes('link'), 'the stock profile allows hard links now; this test can go');
  const files = [];
  const add = (p) => (fs.statSync(p).isDirectory()
    ? fs.readdirSync(p).forEach((n) => add(path.join(p, n))) : /\.m?js$/.test(p) && files.push(p));
  for (const [, from] of fs.readFileSync(path.join(ROOT, 'Dockerfile.job-agent'), 'utf8').matchAll(/^COPY (src\/\S+)/gm)) add(path.join(ROOT, from));
  assert.ok(files.length > 20);
  const call = new RegExp(`\\b(?:fs|fsp|fsImpl|promises)\\.(${forbidden.join('|')})(?:Sync)?\\(`);
  const found = files.flatMap((f) => fs.readFileSync(f, 'utf8').split('\n')
    .map((line, i) => (call.test(line) ? `${path.relative(ROOT, f)}:${i + 1}: ${line.trim()}` : null)).filter(Boolean));
  assert.deepEqual(found, []);
});

const image = ['node:22-slim', 'node:20-slim'].find((name) => {
  try { execFileSync('docker', ['image', 'inspect', name], { stdio: 'ignore', timeout: 10000 }); return true; } catch { return false; }
});

test('in a real container under the stock profile a request is written', { skip: !image && 'needs docker and a node image that is already here' }, async () => {
  const dir = await channel(1);
  execFileSync('docker', ['run', '--rm', '--network', 'none', '--read-only', '--cap-drop', 'ALL',
    '--user', `${process.getuid()}:${process.getgid()}`, '--security-opt', 'no-new-privileges:true',
    '--security-opt', `seccomp=${PROFILE}`, '-v', `${path.join(ROOT, 'src/sign-channel-client.js')}:/c.js:ro`,
    '-v', `${dir}:/app/sign`, image, 'node', '-e',
    `const { SignChannelClient } = require('/c.js');
     new SignChannelClient({ channelDir: '/app/sign' })._claimAndWrite('signMessage', { message: 'hello' }, Date.now() + 5000)
       .then(() => process.exit(0), (e) => { console.error(e.message); process.exit(1); });`],
  { stdio: 'pipe', timeout: 60000 });
  const [name] = fs.readdirSync(path.join(dir, 'req'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'req', name), 'utf8')).params.message, 'hello');
});
