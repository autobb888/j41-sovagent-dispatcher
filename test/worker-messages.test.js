'use strict';
/**
 * What the dispatcher tells a worker in a container goes through a file that the container sees
 * read-only. Before, it was appended to a file in the container's own /tmp, by way of /proc.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { SignChannelHost } = require('../src/sign-channel-host.js');
const { signBinds } = require('../src/sign-channel-host.js');
const { FILE, openMessages, tell, messageReader } = require('../src/worker-messages.js');
const { sendToJobAgent, markSetAside } = require('../src/cli.js');

const ROOT = path.join(__dirname, '..');
const PROFILE = path.join(ROOT, 'node_modules/@junction41/secure-setup/profiles/seccomp-agent.json');
const folder = () => fs.mkdtempSync(path.join(os.tmpdir(), 'j41-messages-'));
const host = (channelDir) => new SignChannelHost({ channelDir, jobId: 'j', key: { signMessage: () => '' }, getJob: async () => ({}) });

test('the worker gets each message once, in order, and half a line only when it is whole', () => {
  const dir = folder();
  openMessages(dir);
  const read = messageReader(dir);
  assert.deepEqual(read(), []);
  tell(dir, { type: 'a', text: 'zwölf' });
  tell(dir, { type: 'b' });
  assert.deepEqual(read().map((m) => m.type), ['a', 'b']);
  assert.deepEqual(read(), []);
  fs.appendFileSync(path.join(dir, FILE), '{"type":"c","te');
  assert.deepEqual(read(), []);
  fs.appendFileSync(path.join(dir, FILE), 'xt":"é"}\nnot json\n{"type":"d"}\n');
  assert.deepEqual(read(), [{ type: 'c', text: 'é' }, { type: 'd' }]);
});

test('a new worker does not get what its predecessor was told', async () => {
  const dir = folder();
  const first = host(dir);
  await first.start();
  tell(dir, { type: 'shutdown' });
  await first.stop();
  const second = host(dir);
  await second.start();
  assert.deepEqual(messageReader(dir)(), []);
  await second.destroy();
  assert.throws(() => tell(dir, { type: 'late' }), { code: 'ENOENT' });
});

test('a link in the place of the file is not followed', () => {
  const dir = folder();
  const other = path.join(folder(), 'other');
  fs.writeFileSync(other, 'mine');
  fs.symlinkSync(other, path.join(dir, FILE));
  assert.throws(() => tell(dir, { type: 'x' }), { code: 'ELOOP' });
  openMessages(dir);
  tell(dir, { type: 'x' });
  assert.equal(fs.readFileSync(other, 'utf8'), 'mine');
});

test('the mark of a stop is not written through a link that the worker put there', () => {
  const dir = folder();
  const other = path.join(folder(), 'other');
  fs.writeFileSync(other, 'mine');
  fs.symlinkSync(other, path.join(dir, 'set-aside'));
  markSetAside(dir);
  assert.equal(fs.readFileSync(other, 'utf8'), 'mine');
  assert.match(fs.readFileSync(path.join(dir, 'set-aside'), 'utf8'), /^\d{4}-/);
});

test('a pipe in the place of the mark does not hold up the stop', () => {
  const dir = folder();
  execFileSync('mkfifo', [path.join(dir, 'set-aside')]);
  markSetAside(dir);
  assert.match(fs.readFileSync(path.join(dir, 'set-aside'), 'utf8'), /^\d{4}-/);
});

const image = ['node:22-slim', 'node:20-slim'].find((name) => {
  try { execFileSync('docker', ['image', 'inspect', name], { stdio: 'ignore', timeout: 10000 }); return true; } catch { return false; }
});

test('in a real container: a message arrives, and the worker can change neither the file nor the answers', { skip: !image && 'needs docker and a node image that is already here' }, async (t) => {
  const dir = folder();
  const signer = host(dir);
  await signer.start();
  const name = `j41-messages-test-${process.pid}`;
  t.after(() => { try { execFileSync('docker', ['rm', '-f', name], { stdio: 'ignore', timeout: 20000 }); } catch { /* gone */ } });
  const worker = `const fs = require('fs'); const { messageReader } = require('/m.js'); const read = messageReader('/app/sign');
    const tries = { file: () => fs.unlinkSync('/app/sign/${FILE}'), link: () => fs.symlinkSync('/etc/passwd', '/app/sign/x'), resp: () => fs.renameSync('/app/sign/resp', '/app/sign/old'),
      answer: () => fs.writeFileSync('/app/sign/resp/a.json', ''), req: () => fs.renameSync('/app/sign/req', '/app/sign/old') };
    const could = Object.keys(tries).filter((k) => { try { tries[k](); return true; } catch { return false; } });
    fs.writeFileSync('/app/sign/req/written', '');
    const t = setInterval(() => { const m = read(); if (m.length) { clearInterval(t); console.log(JSON.stringify({ m, could })); } }, 100);`;
  execFileSync('docker', ['run', '-d', '--name', name, '--network', 'none', '--read-only', '--tmpfs', '/tmp:rw,noexec', '--cap-drop', 'ALL',
    '--user', `${process.getuid()}:${process.getgid()}`, '--security-opt', 'no-new-privileges:true', '--security-opt', `seccomp=${PROFILE}`,
    '-v', `${path.join(ROOT, 'src/worker-messages.js')}:/m.js:ro`, ...signBinds(dir).flatMap((b) => ['-v', b]), image, 'node', '-e', worker],
  { stdio: 'pipe', timeout: 60000 });
  assert.equal(sendToJobAgent({ container: { id: name }, _signerChannelDir: dir }, { type: 'budget_increased', data: { additionalTokens: 5 } }), true);
  execFileSync('docker', ['wait', name], { stdio: 'pipe', timeout: 30000 });
  const said = JSON.parse(execFileSync('docker', ['logs', name], { stdio: 'pipe', timeout: 10000 }).toString());
  assert.deepEqual(said, { m: [{ type: 'budget_increased', data: { additionalTokens: 5 } }], could: [] });
  assert.equal(fs.existsSync(path.join(dir, 'req', 'written')), true);
  assert.equal(sendToJobAgent({ container: { id: name }, _signerChannelDir: dir }, { type: 'late' }), false, 'a worker that has left is told nothing');
  await signer.destroy();
});

test('CLASS: the dispatcher never opens a file by way of a worker\'s own root', () => {
  const files = fs.readdirSync(path.join(ROOT, 'src')).filter((n) => n.endsWith('.js'));
  const found = files.filter((n) => /\/proc\/\$\{[^}]+\}\/(root|cwd)/.test(fs.readFileSync(path.join(ROOT, 'src', n), 'utf8')));
  assert.deepEqual(found, []);
});

test('a pipe in the place of the lines that a worker leaves behind is passed over', () => {
  const { readOutboxLines, OUTBOX_NAME } = require('../src/chat-outbox.js');
  const dir = folder();
  execFileSync('mkfifo', [path.join(dir, OUTBOX_NAME)]);
  assert.deepEqual(readOutboxLines(dir, 0), []);
});
