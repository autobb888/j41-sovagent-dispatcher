'use strict';
process.env.NODE_ENV = 'test';
/**
 * The one command with which a buyer gets into their computer for the whole rental, with the real `ssh` and `scp`, a real ssh server in the place of the computer, the program's real
 * commands, and a relay that gives another port each time and lets one connection through.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { attachAndDial } = require('../src/compute-edge');
const { joinSsh, sshConfig } = require('../src/sealed-hires/ssh-line');
const { KEYS, createComputerScene } = require('./helpers/sealed-computer-scene');
const { USER, createSshd, freePort, skip } = require('./helpers/real-sshd');
const { createEcho, createRelay, until } = require('./helpers/relay');
const { createWayCli } = require('./helpers/sealed-way-cli');

/** A rented computer that runs, and its buyer's `rental-access`. `x.sh(line)`: a line that the buyer types, in a terminal of theirs. */
async function rented(t) {
  const relay = createRelay(t);
  const port = await freePort();
  const x = await createWayCli(t, () => createComputerScene(t, {
    relay: true, settings: { ssh_hostname: '192.168.1.5', ssh_tunnel_port: port }, attachEdge: (o) => attachAndDial({ ...o, client: relay.client }),
    onStart: (files) => createSshd(t, { port, ssh: files.get(KEYS).text.trim(), hostKey: files.get('/etc/ssh/ssh_host_ed25519_key').text }),
  }), { kind: 'compute' });
  x.front = ({ at }) => (at.endsWith('/compute-edge/attach') ? relay.place ? { status: 200, body: { ...relay.place, dial: `tcp://${relay.place.host}:${relay.place.port}`, token: 'ab'.repeat(32) } } : { status: 409, code: 'COMPUTE_EDGE_NOT_OPEN' } : undefined);
  const { job } = await x.has();
  // A short name for the home: the one of a socket can't be long.
  const short = fs.mkdtempSync('/tmp/j41-');
  fs.symlinkSync(x.home, path.join(short, 'h'));
  t.after(() => fs.rmSync(short, { recursive: true, force: true }));
  const env = { HOME: path.join(short, 'h') };
  x.access = async (...more) => {
    const { out } = await x.run(['rental-access', 'one', job.id, ...more], { env });
    assert.ok(out?.command, JSON.stringify(out));
    return out;
  };
  x.sh = (line) => new Promise((go) => {
    const child = spawn('/bin/sh', ['-c', line], { env: x.env(env), cwd: x.root, stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => child.kill());
    const said = { stdout: '', stderr: '' };
    for (const way of ['stdout', 'stderr']) child[way].on('data', (d) => { said[way] += d; });
    child.on('close', (status) => go({ status, stdout: said.stdout, stderr: said.stderr.replace(/^.* insecure HTTP .*\n/gm, '') })); // the stand-in for Junction41 has no certificate
  });
  return Object.assign(x, { relay, jobId: job.id, short });
}
/** The computer here has the user of this test and not the `renter` of a real one. */
const asMe = (command) => `${command.replace(/^ssh /, `ssh -l ${USER} `)}`;

test('one command for the whole rental: each time the relay has another port, and the same words go in', { skip, timeout: 200_000 }, async (t) => {
  const x = await rented(t);
  const { command, relay, files, folder, config, name } = await x.access();
  assert.equal(relay, true);
  assert.deepEqual([files.at(-1), config], ['config', path.join(folder, 'config')]);
  assert.equal(command, `ssh -F '${config}' ${name}`);
  assert.equal(fs.statSync(config).mode & 0o777, 0o600);
  const ports = new Set();
  for (let i = 0; i < 3; i++) {
    await x.relay.isThere();
    ports.add(x.relay.place.port);
    assert.deepEqual(await x.sh(`${asMe(command)} 'echo number ${i}'`), { status: 0, stdout: `number ${i}\n`, stderr: '' });
  }
  assert.equal(ports.size, 3);
  assert.equal((await x.access()).command, command);

  // As for somebody who comes while the seller's program is being started anew: the command waits for it.
  x.relay.isUp = false;
  await x.relay.cut();
  const late = x.sh(`${asMe(command)} 'echo late'`);
  setTimeout(() => { x.relay.isUp = true; }, 3000);
  assert.deepEqual(await late, { status: 0, stdout: 'late\n', stderr: '' });
});

test('one connection at a time goes through: a second ssh and scp share the first one', { skip, timeout: 200_000 }, async (t) => {
  const x = await rented(t);
  const { command, config, name } = await x.access();
  const before = x.relay.attached.length;
  const open = path.join(x.root, 'open');
  const first = x.sh(`${asMe(command)} 'echo in; while [ ! -e ${open} ]; do sleep 0.1; done'`);
  await until(() => fs.existsSync(path.join(x.home, '.j41', 'dispatcher', 'ssh')) && fs.readdirSync(path.join(x.home, '.j41', 'dispatcher', 'ssh')).length === 1, 'the shared connection', 60_000);
  assert.equal(fs.statSync(path.join(x.home, '.j41', 'dispatcher', 'ssh')).mode & 0o777, 0o700);
  const work = crypto.randomBytes(3_000_000);
  fs.writeFileSync(path.join(x.root, 'work.txt'), work);
  const copies = await Promise.all([
    x.sh(`${asMe(command)} 'echo second'`), x.sh(`scp -q -F '${config}' -o User=${USER} work.txt ${name}:${x.root}/copied.txt`),
  ]);
  assert.deepEqual(copies.map(({ status, stderr }) => [status, stderr]), [[0, ''], [0, '']]);
  assert.equal(copies[0].stdout, 'second\n');
  assert.ok(fs.readFileSync(path.join(x.root, 'copied.txt')).equals(work));
  assert.equal(x.relay.attached.length, before, 'all of it went through one connection');

  const alone = await x.sh(`${asMe(command).replace('ssh ', 'ssh -o ControlPath=none ')} 'echo third'`);
  assert.notEqual(alone.status, 0);
  assert.match(alone.stderr, /One connection at a time goes through Junction41's relay to this computer.*leave its window open/s);
  fs.writeFileSync(open, '');
  assert.equal((await first).stdout, 'in\n');
});

test('a computer that shows another key than before: the files are written anew and the same command is to be given again', { skip, timeout: 200_000 }, async (t) => {
  const x = await rented(t);
  const { command, folder, files } = await x.access();
  const hosts = path.join(folder, files[1]);
  const right = fs.readFileSync(hosts, 'utf8');
  fs.writeFileSync(hosts, 'the one of before\n');
  const stopped = await x.sh(`${asMe(command)} 'echo in'`);
  assert.notEqual(stopped.status, 0);
  assert.equal(stopped.stdout, '');
  assert.match(stopped.stderr, /is another one than your files for ssh say.*give the same command again/s);
  assert.equal(fs.readFileSync(hosts, 'utf8'), right);
  assert.equal((await x.sh(`${asMe(command)} 'echo in'`)).stdout, 'in\n');
});

test('a key pool with a passphrase asks for it at the terminal, while input and output belong to ssh', { skip: skip || (!fs.existsSync('/usr/bin/script') && 'nothing here to make a terminal with'), timeout: 200_000 }, async (t) => {
  const x = await rented(t);
  const { command } = await x.access();
  const { J41_KEYS_PASSPHRASE: pass, ...env } = x.env({ HOME: path.join(x.short, 'h') });
  const typed = spawn('/usr/bin/script', ['-qec', `${asMe(command)} 'echo in' > ${x.root}/said.txt`, '/dev/null'], { env, cwd: x.root });
  t.after(() => typed.kill());
  let shown = '';
  typed.stdout.on('data', (d) => {
    const before = shown;
    shown += d;
    if (!before.includes('unlock passphrase') && shown.includes('unlock passphrase')) typed.stdin.write(`${pass}\r`);
  });
  const status = await new Promise((go) => { typed.on('close', go); });
  assert.deepEqual([status, fs.readFileSync(path.join(x.root, 'said.txt'), 'utf8')], [0, 'in\n'], shown);
  assert.ok(!shown.includes(pass), 'what is typed isn\'t shown');
});

test('where nothing can be shared, the second one reads that the first has to end, and nobody is sent to the same file', { skip, timeout: 200_000 }, async (t) => {
  const x = await rented(t);
  // A folder whose name is too long for what the connections would share.
  const home = path.join(x.short, 'h'.repeat(90));
  fs.symlinkSync(x.home, home);
  x.env = ((env) => (more) => env({ ...more, HOME: home }))(x.env);
  const { stdout, stderr } = await x.run(['rental-access', 'one', x.jobId], { typed: '' });
  assert.match(stdout, /One connection at a time goes to it: end one before you start the next/, stderr);
  const command = /Get in: +(ssh .*)/.exec(stdout)[1];
  assert.doesNotMatch(fs.readFileSync(/-F '([^']+)'/.exec(command)[1], 'utf8'), /Control/);
  const open = path.join(x.root, 'open');
  const first = x.sh(`${asMe(command)} 'touch ${open}.in; while [ ! -e ${open} ]; do sleep 0.1; done'`);
  await until(() => fs.existsSync(`${open}.in`), 'the first one is in', 60_000);
  const second = await x.sh(`${asMe(command)} 'echo second'`);
  assert.notEqual(second.status, 0);
  assert.match(second.stderr, /One connection at a time goes through Junction41's relay to this computer, and there is one now\. End it/);
  assert.doesNotMatch(second.stderr, /share/);
  fs.writeFileSync(open, '');
  assert.equal((await first).status, 0);
});

/** joinSsh with a clock of its own. `places`: what each question gives, the last one for good; an error is thrown. */
function joining({ places, ...more }) {
  const [input, output] = [new PassThrough(), new PassThrough()];
  const x = { input, output, asked: 0, at: 0, heard: '' };
  output.on('data', (d) => { x.heard += d; });
  x.done = joinSsh({
    ...more, input, output, now: () => x.at, sleep: async (ms) => { x.at += ms; },
    place: async () => { const is = places[Math.min(x.asked++, places.length - 1)]; if (is instanceof Error) throw is; return is; },
  });
  return x;
}
/** A port that hangs up on whoever comes, as the relay's does while somebody is in. */
async function createTaken(t, { isSilent = false } = {}) {
  const server = net.createServer((s) => { s.on('error', () => {}); s.once('data', () => { if (!isSilent) s.resetAndDestroy(); }); });
  await new Promise((go) => { server.listen(0, '127.0.0.1', go); });
  t.after(() => server.close());
  return { host: '127.0.0.1', port: server.address().port };
}
const busy = () => Object.assign(new Error('later'), { statusCode: 503 });

test('what ssh said first is said again at the next place, until the computer answers', async (t) => {
  const taken = await createTaken(t);
  const { port } = await createEcho(t);
  const x = joining({ places: [taken, null, busy(), { host: '127.0.0.1', port }], silentMs: 300 });
  x.input.write('SSH-2.0-me\n');
  await until(() => x.heard === 'SSH-2.0-me\n');
  await new Promise((go) => { setTimeout(go, 500); }); // somebody thinks for a while
  const much = `${'x'.repeat(3_000_000)}\n`;
  x.input.write(much);
  x.input.write('exit\n');
  await x.done;
  assert.equal(x.heard, `SSH-2.0-me\n${much}exit\n`);
  assert.equal(x.asked, 4);
});

test('a place that stays taken and a seller who stays away end in a sentence after a while, and what won\'t pass ends at once', async (t) => {
  const ends = async (places, type = (input) => input.write('SSH-2.0-me\n'), more = {}) => {
    const x = joining({ places, silentMs: 300, ...more });
    type(x.input);
    const e = await x.done.then(() => null, (is) => is);
    return [e?.code ?? e?.statusCode, x.at, x.asked];
  };
  assert.deepEqual(await ends([await createTaken(t)]), ['WAY_IN_TAKEN', 15_000, 6]);
  assert.deepEqual(await ends([await createTaken(t)], undefined, { isShared: () => true }), ['WAY_IN_SHARED', 15_000, 6]);
  assert.deepEqual(await ends([await createTaken(t, { isSilent: true })]), ['WAY_IN_SILENT', 0, 1]);
  assert.deepEqual(await ends([null]), ['WAY_IN_AWAY', 75_000, 26]);
  assert.deepEqual(await ends([busy()]), [503, 75_000, 26]);
  assert.deepEqual(await ends([Object.assign(new Error('no'), { code: 'WAY_IN_OVER' })]), ['WAY_IN_OVER', 0, 1]);
  assert.deepEqual(await ends([Object.assign(new Error('away for 6 minutes'), { statusCode: 409, code: 'COMPUTE_EDGE_SELLER_AWAY' })]), ['COMPUTE_EDGE_SELLER_AWAY', 0, 1]);
  assert.deepEqual(await ends([null], (input) => input.end()), ['WAY_IN_LEFT', 0, 0]);
});

test('the file for ssh: whole paths, nothing of ssh\'s own in them, and no shared connection where its name would be too long', () => {
  const files = {
    command: 'ssh -F none -o IdentityFile=j41-12345678.key -o StrictHostKeyChecking=yes -o UserKnownHostsFile=j41-12345678-aa.known_hosts -o ServerAliveInterval=60 -p 22 renter@192.0.2.1',
    keyFile: { name: 'j41-12345678.key' }, hostFile: { name: 'j41-12345678-aa.known_hosts' }, host: '192.0.2.1', port: 22, user: 'renter',
  };
  const direct = sshConfig({ files, folder: '/my 100% files', ask: [], shareIn: '/s' });
  assert.equal(direct.command, 'ssh -F \'/my 100% files/config\' j41-12345678');
  assert.deepEqual(direct.text.split('\n').slice(1, -1), ['Host j41-12345678', '  User renter', '  IdentityFile "/my 100%% files/j41-12345678.key"', '  StrictHostKeyChecking yes',
    '  UserKnownHostsFile "/my 100%% files/j41-12345678-aa.known_hosts"', '  ServerAliveInterval 60', '  HostName 192.0.2.1', '  Port 22']);
  const relayed = sshConfig({ files, folder: '/f', ask: ['node', 'it\'s 5%', '--connect'], shareIn: '/s' });
  assert.ok(relayed.text.includes('  ProxyCommand \'node\' \'it\'\\\'\'s 5%%\' \'--connect\'\n  ControlMaster auto\n  ControlPath "/s/j41-12345678"\n  ControlPersist no\n'), relayed.text);
  assert.doesNotMatch(relayed.text, /HostName|Port 22/);
  assert.equal(relayed.text.match(/ServerAliveInterval 60/g).length, 1, 'the relay closes a line on which nothing goes, and ssh takes the first of two');
  assert.equal(relayed.shareIn, '/s');
  const long = sshConfig({ files, folder: '/f', ask: ['node'], shareIn: `/${'s'.repeat(90)}` });
  assert.deepEqual([long.shareIn, /Control/.test(long.text)], [null, false]);
  for (const folder of ['/a"b', '/a\\b', '/a\nb', '/a${HOME}']) assert.throws(() => sshConfig({ files, folder, ask: [] }), { code: 'WAY_IN_FOLDER' });
});
