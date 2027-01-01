'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-computer-keys-'));
os.homedir = () => process.env.HOME;

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const test = require('node:test');
const { sshLine, sshKeyBytes } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { HomeGpuProvider } = require('../src/providers/home-gpu');
const { askHostKey, newSshKey } = require('../src/providers/ssh-keys');
const { VastProvider } = require('../src/providers/vast');
const { jailDocker, jailSettings } = require('./helpers/jail-docker');

const THEIRS = sshLine(new Uint8Array(32).fill(7));
const PUB = '/etc/ssh/ssh_host_ed25519_key.pub';
const OF_IMAGE = { [PUB]: `${sshLine(new Uint8Array(32).fill(1))} root@buildkit\n`, '/etc/ssh/ssh_host_ed25519_key': 'the image\'s' };
const refuseToMake = () => { throw new Error('a key was made for the buyer'); };

async function jail({ image = OF_IMAGE, onStart, ...more } = {}) {
  const docker = jailDocker({ image, onStart });
  const provider = new HomeGpuProvider(jailSettings(docker, { __generateKeypair: refuseToMake, ...more }));
  const pending = await provider.acquire(null, { jobId: 'job-1', renterKey: THEIRS });
  try { return { docker, provider, lease: await provider.waitReady(pending, { timeoutMs: 500 }) }; } catch (e) { return { docker, provider, error: e }; }
}

test('a new key is one that ssh-keygen reads', () => {
  const key = newSshKey('j41-host');
  const file = path.join(process.env.HOME, 'key');
  fs.writeFileSync(file, key.privateKey, { mode: 0o600 });
  assert.equal(execFileSync('ssh-keygen', ['-y', '-f', file], { encoding: 'utf8' }).trim().split(' ').slice(0, 2).join(' '), key.line);
  assert.ok(sshKeyBytes(key.line));
  assert.notEqual(newSshKey('j41-host').line, key.line);
});

test('a computer of one\'s own takes the buyer\'s key, and no other one is made', async () => {
  const { docker: { containers: [c] }, provider, lease } = await jail();
  assert.equal(c.text('/home/renter/.ssh/authorized_keys'), `${THEIRS}\n`);
  assert.deepEqual([lease.state, lease.ssh.privateKey, lease.ssh.password, lease.ssh.user, lease.meta.publicKey], ['ready', undefined, undefined, 'renter', THEIRS]);
  assert.equal(fs.readFileSync(path.join(process.env.HOME, '.j41/dispatcher/jails', lease.id, 'ssh/authorized_keys'), 'utf8'), `${THEIRS}\n`);
  await provider.release(lease);
});

test('each hire gets a new host key before the computer starts, and the one that lies there is what the buyer is told', async () => {
  const told = [];
  for (let i = 0; i < 2; i += 1) {
    const { docker: { containers: [c] }, provider, lease } = await jail({ onStart: (files) => told.push(files.get(PUB).text) });
    assert.equal(lease.ssh.hostKey, c.text(PUB).split(' ').slice(0, 2).join(' '));
    assert.ok(sshKeyBytes(lease.ssh.hostKey));
    const own = c.files.get('/etc/ssh/ssh_host_ed25519_key');
    assert.deepEqual([own.mode, own.uid], [0o600, 0]);
    assert.match(own.text, /BEGIN OPENSSH PRIVATE KEY/);
    await provider.release(lease);
  }
  assert.equal(new Set([...told, OF_IMAGE[PUB]]).size, 3, 'neither the image\'s nor the last hire\'s');
});

test('it is read again whenever somebody asks, so a computer that has another one by now says so', async () => {
  const { docker: { containers: [c] }, provider, lease } = await jail();
  const other = sshLine(new Uint8Array(32).fill(9));
  c.files.set(PUB, { text: `${other} root@x\n`, mode: 0o644, uid: 0 });
  assert.equal(await provider.hostKeyOf(lease), other);
  await provider.release(lease);
});

for (const [what, text] of [['nothing', null], ['another sort of key', 'ssh-rsa AAAAB3Nz root@x\n'], ['two lines', `${THEIRS}\n${THEIRS}\n`], ['a key of another make', `ssh-ed25519 ${'A'.repeat(68)}\n`], ['far too much', `${THEIRS} ${'x'.repeat(5000)}\n`]]) {
  test(`a computer that says ${what} where its key should be isn't given to a buyer`, async () => {
    const { docker: { containers: [c] }, error, provider } = await jail({ onStart: (files) => { if (text === null) files.delete(PUB); else files.set(PUB, { text, mode: 0o644, uid: 0 }); } });
    assert.equal(error?.code, 'COMPUTER_NO_HOST_KEY');
    assert.equal(c.isRemoved, true);
    assert.equal((await provider.discover()).length, 1, 'and the card is free again');
  });
}

const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
function vast({ says, instance = {}, refuses = null, ...settings }) {
  const asked = [];
  const provider = new VastProvider({
    api_key: 'k', ...settings, __askHostKey: async (at) => says(at, asked[0].onstart), __hostKeyEveryMs: 5,
    fetchImpl: async (url, { method, body }) => {
      if (method === 'PUT') { asked.push(JSON.parse(body)); return refuses ? { ok: false, status: 400, text: async () => refuses(asked[0]) } : json({ new_contract: 5 }); }
      return json({ instances: [{ id: 5, actual_status: 'running', ssh_host: 'ssh5.vast.ai', ssh_port: 20022, ...instance }] });
    },
  });
  return { provider, asked };
}
const OFFER = { provider: 'vast', usdPerHour: 0.2, gpu: {}, meta: { askId: 7, interruptible: false } };
/** The line of the host key that the start script puts on the machine. */
const madeIn = (onstart) => /ssh-ed25519 [A-Za-z0-9+/]{68}(?= j41-host)/.exec(onstart)?.[0];

test('a machine at Vast gets the buyer\'s key as its only one and a new host key, and is ready once it answers with that', async () => {
  let turns = 0;
  const { provider, asked } = vast({ says: (at, onstart) => { turns += 1; assert.deepEqual(at, { host: 'ssh5.vast.ai', port: 20022 }); return turns < 3 ? sshLine(new Uint8Array(32).fill(3)) : madeIn(onstart); } });
  const pending = await provider.acquire(OFFER, { jobId: 'job-1', interruptible: false, renterKey: THEIRS });
  const lease = await provider.waitReady(pending, { timeoutMs: 2000, readyFor: 'ssh' });
  const { onstart } = asked[0];
  assert.match(onstart, new RegExp(`echo '${THEIRS.replaceAll('+', '\\+')}' > /root/.ssh/authorized_keys`));
  assert.doesNotMatch(onstart, />> \/root\/\.ssh\/authorized_keys/);
  assert.equal(lease.state, 'ready');
  assert.equal(lease.ssh.hostKey, madeIn(onstart));
  assert.deepEqual([lease.ssh.privateKey, lease.ssh.password, lease.meta.sshPrivateKey], [undefined, undefined, undefined]);
  assert.equal(turns, 3);
  assert.doesNotMatch(JSON.stringify(lease), /PRIVATE KEY/, 'the machine\'s own key isn\'t kept here');
});

test('a machine at Vast that never answers with the key of this hire isn\'t given to a buyer, and a password of it isn\'t either', async () => {
  const { provider } = vast({ says: () => sshLine(new Uint8Array(32).fill(3)), instance: { ssh_password: 'open-sesame' } });
  const pending = await provider.acquire(OFFER, { jobId: 'job-1', interruptible: false, renterKey: THEIRS });
  const lease = await provider.waitReady(pending, { timeoutMs: 40, readyFor: 'ssh' });
  assert.deepEqual([lease.state, lease.ssh], ['degraded', null]);
});

test('a machine at Vast is asked again whenever somebody wants to know, and one that is silent or answers with another key says so', async () => {
  let now = madeIn;
  const { provider } = vast({ says: (at, onstart) => now(onstart) });
  const lease = await provider.acquire(OFFER, { jobId: 'job-1', interruptible: false, renterKey: THEIRS });
  assert.equal(await provider.hostKeyOf(lease), lease.meta.hostKey);
  now = () => null;
  await assert.rejects(() => provider.hostKeyOf(lease), { code: 'COMPUTER_NO_HOST_KEY', message: /doesn't answer/ });
  now = () => THEIRS;
  await assert.rejects(() => provider.hostKeyOf(lease), { code: 'COMPUTER_NO_HOST_KEY', message: /another one/ });
});

test('the start script does that on the machine, and a second start leaves the host key as it is', async () => {
  const { provider, asked } = vast({ says: () => null });
  const { meta } = await provider.acquire(OFFER, { jobId: 'job-1', interruptible: false, renterKey: THEIRS });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-machine-'));
  fs.mkdirSync(path.join(dir, 'etc/ssh'), { recursive: true });
  for (const name of ['ssh_host_rsa_key', 'ssh_host_ed25519_key']) fs.writeFileSync(path.join(dir, 'etc/ssh', name), 'the image\'s');
  const script = asked[0].onstart.replaceAll('/root/', `${dir}/root/`).replaceAll('/etc/ssh', `${dir}/etc/ssh`).replace('pkill -HUP -x sshd', `echo again >> ${dir}/read-anew`);
  for (let i = 0; i < 2; i += 1) {
    execFileSync('sh', ['-c', script]);
    const key = path.join(dir, 'etc/ssh/ssh_host_ed25519_key');
    assert.equal(execFileSync('ssh-keygen', ['-y', '-f', key], { encoding: 'utf8' }).trim().split(' ').slice(0, 2).join(' '), meta.hostKey);
    assert.equal(fs.statSync(key).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'etc/ssh')).sort(), ['ssh_host_ed25519_key', 'ssh_host_ed25519_key.pub']);
    assert.equal(fs.readFileSync(path.join(dir, 'root/.ssh/authorized_keys'), 'utf8'), `${THEIRS}\n`);
  }
  assert.equal(fs.readFileSync(path.join(dir, 'read-anew'), 'utf8'), 'again\nagain\n', 'sshd reads its keys again');
});

test('where Vast refuses a machine, the log has its reason, and nothing of the start script: the hire\'s private host key is in there', async () => {
  const why = async (refuses, settings = {}) => (await vast({ says: () => null, refuses, ...settings }).provider
    .acquire(OFFER, { jobId: 'job-1', interruptible: false, renterKey: THEIRS }).catch((e) => e)).message;
  const keyIn = ({ onstart }) => /BEGIN OPENSSH PRIVATE KEY-----' '([A-Za-z0-9+/=]+)'/.exec(onstart)[1];
  const ONLY_STATUS = 'VAST_CONFIG_ERROR status=400';
  for (const [what, refuses, settings] of [
    ['all that was sent', (sent) => JSON.stringify(sent)],
    ['the script as its reason', ({ onstart }) => JSON.stringify({ success: false, error: 'invalid_args', msg: `onstart: ${onstart}` })],
    ['the script, short, and no JSON', ({ onstart }) => onstart.slice(0, 150)],
    ['a piece of the key', (sent) => JSON.stringify({ error: 'invalid_args', msg: `bad character near ${keyIn(sent).slice(20, 30)}` })],
    ['a piece of it in the name of the error', (sent) => JSON.stringify({ error: `near ${keyIn(sent).slice(20, 30)}`, msg: 'bad' })],
    ['the account\'s own key', () => JSON.stringify({ error: 'auth', msg: 'no such key: vast-account-key' }), { api_key: 'vast-account-key' }],
    ['a token in the seller\'s own line', () => JSON.stringify({ msg: 'HF_TOKEN=hf_sellers_token isn\'t known' }), { onstart: 'HF_TOKEN=hf_sellers_token serve' }],
    ['more than anybody reads', () => JSON.stringify({ msg: 'x '.repeat(101) })],
    ['something that moves the cursor', () => JSON.stringify({ msg: 'no\u001b[2J' })],
    ['another sort of thing', () => JSON.stringify({ error: { deep: 1 }, msg: 5 })],
    ['null', () => 'null'],
    ['nothing', () => ''],
  ]) assert.equal(await why(refuses, settings), ONLY_STATUS, what);
  assert.equal(await why(() => JSON.stringify({ success: false, error: 'invalid_args', msg: 'the disk is too small' })), `${ONLY_STATUS}: invalid_args: the disk is too small`);
});

test('what isn\'t exactly one key opens no computer, and nothing is made for it', async () => {
  const wrong = [`${THEIRS}'; reboot; '`, `command="x" ${THEIRS}`, `${THEIRS}\n${THEIRS}`, 'ssh-rsa AAAA', true];
  const { provider, asked } = vast({ says: () => null });
  const home = new HomeGpuProvider(jailSettings(jailDocker({ image: OF_IMAGE })));
  for (const renterKey of wrong) {
    await assert.rejects(() => provider.acquire(OFFER, { jobId: 'job-1', interruptible: false, renterKey }), { code: 'HIRE_VALUE' });
    await assert.rejects(() => home.acquire(null, { jobId: 'job-1', renterKey }), { code: 'HIRE_VALUE' });
  }
  assert.equal(asked.length, 0);
});

test('what a computer answers is taken out of the answer of ssh-keyscan, and a host that could be an option never gets there', async () => {
  const ran = [];
  const run = (out) => (file, args, options, done) => { ran.push([file, ...args]); done(null, out); };
  assert.equal(await askHostKey({ host: 'ssh5.vast.ai', port: 20022 }, { execFile: run(`# ssh5.vast.ai:20022 SSH-2.0-OpenSSH_9.2\n[ssh5.vast.ai]:20022 ${THEIRS}\n`) }), THEIRS);
  assert.deepEqual(ran, [['ssh-keyscan', '-T', '5', '-t', 'ed25519', '-p', '20022', 'ssh5.vast.ai']]);
  assert.equal(await askHostKey({ host: 'ssh5.vast.ai', port: 20022 }, { execFile: run('') }), null);
  assert.equal(await askHostKey({ host: '-oProxyCommand=x', port: 22 }, { execFile: run(THEIRS) }), null);
  assert.equal(ran.length, 2);
});
