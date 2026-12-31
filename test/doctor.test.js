'use strict';
/**
 * Contract tests for src/doctor.js.
 * Injected deps only — no live Docker, API, or ~/.j41.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');

const {
  CHECK_IDS,
  CLOCK_SKEW_MS,
  nodeMajor,
  nodeWarning,
  runDoctor,
  formatDoctorTable,
  formatIdentitySummary,
  classifyDockerError,
  classifyIdentities,
  dockerAdviceFromError,
  firstPasteCommand,
  listingAdvertiseRefusal,
  probeClock,
  ntpBlock,
  identityNext,
  pickNext,
} = require('../src/doctor');
const { notNow } = require('../src/sealed-hires/can-take');

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'j41-doctor-'));
}

function writeKeys(home, id, keys) {
  const dir = path.join(home, '.j41', 'dispatcher', 'agents', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify(keys), { mode: 0o600 });
}

function writeFinalize(home, id, stage) {
  const dir = path.join(home, '.j41', 'dispatcher', 'agents', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'finalize-state.json'), JSON.stringify({ stage }));
}

function writeRuntime(home, runtime) {
  const dir = path.join(home, '.j41', 'dispatcher');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ runtime }));
}

function check(report, id) {
  return report.checks.find((c) => c.id === id);
}

function dockerExec({ imageVersion = require('../package.json').version, version = 'Docker version 27.0.0', infoOk = true, infoErr, images = {}, driver = 'overlay2' } = {}) {
  return (cmd) => {
    const c = String(cmd);
    if (c.includes('docker --version') || c === 'docker --version') return version;
    if (c.includes('docker info')) {
      if (!infoOk) {
        const err = new Error(infoErr && infoErr.message ? infoErr.message : 'Cannot connect to the Docker daemon');
        if (infoErr && infoErr.code) err.code = infoErr.code;
        throw err;
      }
      if (c.includes('.Driver')) return `${driver}\n`;
      return 'Server Version: 27.0.0\n';
    }
    if (c.includes('dispatcher-version')) return `${imageVersion}\n`;
    if (c.includes('docker image inspect')) {
      const name = c.includes('gpu-jail') ? 'gpu-jail' : 'job-agent';
      if (images[name]) return '';
      const err = new Error('no such image');
      err.code = 'ENOENT';
      throw err;
    }
    throw new Error(`unexpected exec: ${c}`);
  };
}

function baseOpts(over = {}) {
  const home = over.homedir || tmpHome();
  const now = over.now || Date.parse('2026-09-04T12:00:00Z');
  return {
    homedir: home,
    now: () => now,
    platform: 'linux',
    arch: 'x64',
    release: '6.8.0',
    nodeVersion: 'v22.22.2',
    packageVersion: '2.36.0',
    pathBinaryVersion: '2.36.0',
    env: {},
    procVersion: 'Linux',
    osReleaseId: 'ubuntu',
    osReleaseVersion: '24.04',
    dockerDesktopWSL2: null,
    execSync: dockerExec({ images: { 'job-agent': true } }),
    fetchDateHeader: new Date(now).toUTCString(),
    fetchOk: true,
    llm: { provider: 'groq', configured: true },
    computeEnabled: false,
    nvidiaRuntime: false,
    dockerDriver: 'overlay2',
    supportsStorageOpt: () => false,
    feeTankRows: [],
    ...over,
    homedir: home,
  };
}

test('nodeMajor parses v-prefixed, bare, and garbage versions', () => {
  assert.equal(nodeMajor('v18.19.1'), 18);
  assert.equal(nodeMajor('v20.0.0'), 20);
  assert.equal(nodeMajor('v20.18.0'), 20);
  assert.equal(nodeMajor('v22.19.0'), 22);
  assert.equal(nodeMajor('18.19.1'), 18);
  assert.equal(nodeMajor('20.19.0'), 20);
  assert.equal(nodeMajor(''), 0);
  assert.equal(nodeMajor(undefined), 0);
  assert.equal(nodeMajor('nope'), 0);
  assert.ok(nodeMajor('v18.19.1') < 20);
  assert.equal(nodeMajor('v20.0.0') < 20, false);
});

test('a Node version that one crafted JSON text can stop (CVE-2026-21717) is a warning, also at start; a fixed one is not', async () => {
  const old = ['v20.0.0', 'v20.19.5', 'v20.20.1', 'v21.7.3', 'v22.16.0', 'v22.22.1', 'v23.11.1', 'v24.0.0', 'v24.14.0', 'v25.8.1', 'v25.0.0'];
  const fixed = ['v20.20.2', 'v20.21.0', 'v22.22.2', 'v22.23.0', 'v24.14.1', 'v24.15.0', 'v25.8.2', 'v25.10.0', 'v26.0.0', 'v30.1.2', '22.22.2'];
  for (const v of old) {
    const text = nodeWarning(v);
    assert.ok(text && text.startsWith(`Node ${v} `), v);
    for (const word of ['CVE-2026-21717', '20.20.2', '22.22.2', '24.14.1', '25.8.2']) assert.ok(text.includes(word), `${v}: ${word}`);
  }
  for (const v of [...fixed, '', undefined, 'nope']) assert.equal(nodeWarning(v), null, String(v));

  const at = async (nodeVersion) => check(await runDoctor(baseOpts({ nodeVersion })), 'node');
  const warned = await at('v22.16.0');
  assert.equal(warned.status, 'warn');
  assert.equal(warned.detail, nodeWarning('v22.16.0'), 'not cut short');
  assert.equal(warned.nextCommand, 'nvm install 22');
  assert.equal((await at('v22.22.2')).status, 'pass');
  assert.equal((await runDoctor(baseOpts({ nodeVersion: 'v22.16.0' }))).ok, true, 'a warning refuses nothing');
});

test('the files that cannot be made again are named for a backup, each with what losing it means', async () => {
  const home = tmpHome();
  const agents = path.join(home, '.j41', 'dispatcher', 'agents');
  const backup = async () => check(await runDoctor(baseOpts({ homedir: home })), 'backup');
  writeKeys(home, 'orchard-1', { identity: 'o.sovdata@', iAddress: 'iO', kind: 'data' });
  writeKeys(home, 'scribe-1', { identity: 's.sovagent@', iAddress: 'iS', kind: 'agent' });
  assert.equal((await backup()).status, 'skip', 'nothing to save yet');
  const master = path.join(agents, '..', 'master-key.json');
  fs.writeFileSync(master, '{}');
  const locked = await backup();
  assert.equal(locked.status, 'pass');
  assert.ok(locked.detail.includes(master), locked.detail);
  assert.match(locked.detail, /passphrase.*without both.*keys\.json/, 'where only the keys are kept encrypted, a copy of them needs it too');
  fs.rmSync(master);
  fs.mkdirSync(path.join(agents, 'scribe-1', 'sealed-hires'));
  assert.equal((await backup()).status, 'skip', 'a folder without a hire');
  fs.mkdirSync(path.join(agents, 'scribe-1', 'sealed-hires', 'c'.repeat(64)));
  assert.match((await backup()).detail, /sealed-hires \(scribe-1\): without it your sealed hires can't be opened/);
  fs.rmSync(path.join(agents, 'scribe-1', 'sealed-hires'), { recursive: true });
  assert.equal((await backup()).status, 'skip');

  fs.mkdirSync(path.join(agents, 'orchard-1', 'datasets'));
  fs.writeFileSync(path.join(agents, 'orchard-1', 'datasets', 'row-salt.key'), 'secret-salt-bytes');
  const keyOnly = (await backup()).detail;
  assert.match(keyOnly, /row-salt\.key/);
  assert.doesNotMatch(keyOnly, /editions\.json|seal-seed/, 'only what is there');
  fs.writeFileSync(path.join(agents, 'orchard-1', 'datasets', 'editions.json'), '{"secret-orchard":{"number":3}}');
  for (const id of ['orchard-1', 'scribe-1']) fs.writeFileSync(path.join(agents, id, 'seal-seed.json'), '{"seedHex":"secret-seed"}');
  const named = await backup();
  assert.equal(named.status, 'pass');
  assert.match(named.detail, /datasets\/row-salt\.key \(orchard-1\): without it .*rows .*proved/);
  assert.match(named.detail, /datasets\/editions\.json \(orchard-1\): without it .*"edition" numbers/);
  assert.match(named.detail, /seal-seed\.json \(orchard-1, scribe-1\): without it .*data that you bought/);
  assert.ok(named.detail.includes(agents), named.detail);
  assert.doesNotMatch(named.detail, /secret|master-key/);
  fs.writeFileSync(path.join(agents, '..', 'master-key.json'), '{}');
  assert.match((await backup()).detail, /\. And .*master-key\.json, .*passphrase/, 'a backup of encrypted files needs what opens them');
  fs.rmSync(path.join(agents, '..', 'master-key.json'));

  // Many sovagents: the count stays, and the line is not cut.
  for (let i = 0; i < 40; i++) {
    writeKeys(home, `scribe-number-${i}`, { identity: `s${i}.sovagent@`, iAddress: `iS${i}`, kind: 'agent' });
    fs.writeFileSync(path.join(agents, `scribe-number-${i}`, 'seal-seed.json'), '{}');
  }
  const many = (await backup()).detail;
  assert.match(many, /seal-seed\.json \(orchard-1, scribe-1, scribe-number-0 and 39 more\)/);
  assert.match(many, /can't be opened [^;]*\.$/, 'to its end');
});

test('the key of the sealed hires: it belongs into a backup, its loss is a failure, and beside a passphrase it is a warning', async () => {
  const home = tmpHome();
  const dir = path.join(home, '.j41', 'dispatcher');
  const [plain, master] = ['plain-master-key.json', 'master-key.json'].map((f) => path.join(dir, f));
  const backup = async () => check(await runDoctor(baseOpts({ homedir: home })), 'backup');
  writeKeys(home, 'scribe-1', { identity: 's.sovagent@', iAddress: 'iS', kind: 'agent' });
  const key = Buffer.alloc(32, 7);
  const doc = JSON.stringify({ v: 1, masterKey: key.toString('base64') });
  fs.writeFileSync(plain, doc);
  const kept = await backup();
  assert.equal(kept.status, 'pass');
  assert.match(kept.detail, /also save .*plain-master-key\.json: without it your sealed hires can't be opened, and whoever has it and this folder can read them/);
  assert.ok(!kept.detail.includes(key.toString('base64')));

  const hire = path.join(dir, 'agents', 'scribe-1', 'sealed-hires', 'c'.repeat(64));
  fs.mkdirSync(hire, { recursive: true });
  const { keyIdOf } = require('../src/sealed-hires/folder');
  fs.writeFileSync(path.join(hire, 'hire-keys.json'), JSON.stringify({ v: 1, keyId: keyIdOf(key) }));
  assert.deepEqual([(await backup()).status, /sealed-hires \(scribe-1\).* And .*plain-master-key\.json: /.test((await backup()).detail)], ['pass', true]);

  const gone = /^The key that opens your sealed hires isn't here, can't be read, or is another one\. Put plain-master-key\.json, or master-key\.json, back/;
  for (const bad of [null, '{', JSON.stringify({ v: 1, masterKey: Buffer.alloc(32, 8).toString('base64') })]) {
    if (bad === null) fs.rmSync(plain); else fs.writeFileSync(plain, bad);
    const is = await backup();
    assert.deepEqual([is.status, gone.test(is.detail)], ['fail', true], is.detail);
  }
  fs.writeFileSync(master, '{}');
  const both = await backup();
  assert.deepEqual([both.status, both.nextCommand], ['warn', 'j41-dispatcher encrypt-keys']);
  assert.match(both.detail, /^the passphrase protects nothing of your sealed hires yet.*encrypt-keys again\. Then, beside keys\.json/);
  fs.rmSync(plain);
  assert.equal((await backup()).status, 'pass');

  // What a killed command left, where no command could take it away since.
  const left = `${plain}.tmp.4711.0123456789ab`;
  fs.writeFileSync(left, doc);
  const lies = await backup();
  assert.equal(lies.status, 'warn');
  assert.ok(lies.detail.startsWith(`a stopped command left the key of this computer readable in ${left}. Delete that file. Then, beside keys.json`), lies.detail);
  fs.writeFileSync(plain, doc);
  fs.rmSync(master);
  assert.equal((await backup()).status, 'warn', 'also beside the key that is readable anyway: it is one more to forget');
  fs.rmSync(plain);
  const only = await backup();
  assert.deepEqual([only.status, /Delete that file/.test(only.detail), only.detail.includes(left)], ['fail', false, true], 'it may be the only one');
});

test('a secret that is gone while data was bought with it is a failure, and says what to do', async () => {
  const home = tmpHome();
  const agents = path.join(home, '.j41', 'dispatcher', 'agents');
  const backup = async () => check(await runDoctor(baseOpts({ homedir: home })), 'backup');
  const buy = (id, name, state) => {
    fs.mkdirSync(path.join(agents, id, 'data-purchases'), { recursive: true });
    fs.writeFileSync(path.join(agents, id, 'data-purchases', name), state);
  };
  for (const id of ['buyer-1', 'buyer-2']) writeKeys(home, id, { identity: `${id}.sovagent@`, iAddress: 'iB', kind: 'agent' });
  buy('buyer-1', 'iS-1.json', '{"v":1,"step":"hired","over":{"stage":"declined"}}');
  buy('buyer-1', 'x.lock', '');
  assert.equal((await backup()).status, 'skip', 'an order that ended without data needs no key');

  buy('buyer-1', 'iS-2.json', '{"v":1,"step":"hired"}');
  assert.equal((await backup()).status, 'fail', 'also where nothing is left to save');
  buy('buyer-2', 'iS-9.json', '{"v":1,"step":"sealed"}');
  fs.writeFileSync(path.join(agents, 'buyer-2', 'seal-seed.json'), '{"seedHex":"secret-seed"}');
  const missing = await backup();
  assert.equal(missing.status, 'fail');
  assert.match(missing.detail, /^seal-seed\.json is missing for buyer-1, and the data that was bought only opens with it\. Put it back from a backup\./);
  assert.match(missing.detail, /also save these.*seal-seed\.json \(buyer-2\): without it/, 'and what can still be saved');
  fs.writeFileSync(path.join(agents, 'buyer-1', 'seal-seed.json'), '{}');
  assert.equal((await backup()).status, 'pass');
  // One that can't be read may be of a purchase.
  fs.rmSync(path.join(agents, 'buyer-1', 'seal-seed.json'));
  fs.rmSync(path.join(agents, 'buyer-1', 'data-purchases', 'iS-2.json'));
  fs.mkdirSync(path.join(agents, 'buyer-1', 'data-purchases', 'iS-2.json'));
  assert.equal((await backup()).status, 'fail');
});

test('Ubuntu 24.04, node 18.19.1: node fail, ok false', async () => {
  const report = await runDoctor(baseOpts({ nodeVersion: 'v18.19.1' }));
  assert.equal(check(report, 'node').status, 'fail');
  assert.equal(report.ok, false);
  assert.match(check(report, 'node').detail, /18/);
  assert.doesNotMatch(check(report, 'node').detail || '', /apt install nodejs/);
});

test('PATH j41-dispatcher reports 2.0.0: package fail, nextCommand scoped', async () => {
  const report = await runDoctor(baseOpts({ pathBinaryVersion: '2.0.0' }));
  assert.equal(check(report, 'package').status, 'fail');
  assert.match(check(report, 'package').nextCommand, /@junction41\/dispatcher/);
  assert.doesNotMatch(check(report, 'package').nextCommand, /npm i -g j41-dispatcher$/);
  assert.doesNotMatch(check(report, 'package').nextCommand, /npm install -g j41-dispatcher/);
});

test('Darwin 22 (macOS 13): os fail, gpuOffered false', async () => {
  const report = await runDoctor(baseOpts({
    platform: 'darwin',
    arch: 'arm64',
    release: '22.6.0',
    execSync: dockerExec({ images: { 'job-agent': true } }),
  }));
  assert.equal(report.os.macOSMajor, 22);
  assert.equal(report.os.supported, false);
  assert.equal(check(report, 'os').status, 'fail');
  assert.equal(report.gpuOffered, false);
  assert.equal(check(report, 'gpu.nvidia').status, 'skip');
  assert.equal(check(report, 'gpu.storage').status, 'skip');
  assert.equal(report.nextCommand, 'j41-dispatcher doctor');
  const next = nextSection(formatDoctorTable(report));
  assert.doesNotMatch(next, /macOS 14\+/);
  assert.doesNotMatch(next, /Start Docker/);
});

test('Darwin 23+ Docker Desktop sock: os pass, gpu skip', async () => {
  const home = tmpHome();
  const sock = path.join(home, '.docker', 'run', 'docker.sock');
  fs.mkdirSync(path.dirname(sock), { recursive: true });
  fs.writeFileSync(sock, '');
  const report = await runDoctor(baseOpts({
    homedir: home,
    platform: 'darwin',
    arch: 'arm64',
    release: '23.6.0',
    dockerSockExists: (p) => p === sock || p.endsWith('docker.sock'),
  }));
  assert.equal(report.os.supported, true);
  assert.equal(check(report, 'os').status, 'pass');
  assert.equal(check(report, 'gpu.nvidia').status, 'skip');
  assert.equal(check(report, 'gpu.storage').status, 'skip');
  assert.equal(report.gpuOffered, false);
});

test('win32 Hyper-V (not WSL2): os fail', async () => {
  const report = await runDoctor(baseOpts({
    platform: 'win32',
    dockerDesktopWSL2: false,
  }));
  assert.equal(check(report, 'os').status, 'fail');
  assert.equal(report.os.supported, false);
  assert.equal(report.gpuOffered, false);
});

test('win32 Docker Desktop WSL2: os pass if daemon reachable', async () => {
  const report = await runDoctor(baseOpts({
    platform: 'win32',
    dockerDesktopWSL2: true,
  }));
  assert.equal(check(report, 'os').status, 'pass');
  assert.equal(report.os.supported, true);
});

test('docker EACCES: docker.group fail, never config --runtime local', async () => {
  const err = new Error('permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock');
  err.code = 'EACCES';
  const report = await runDoctor(baseOpts({
    execSync: dockerExec({ infoOk: false, infoErr: err, images: {} }),
  }));
  assert.equal(check(report, 'docker.group').status, 'fail');
  const blob = JSON.stringify(report) + formatDoctorTable(report);
  assert.doesNotMatch(blob, /config --runtime local/);
  assert.match(check(report, 'docker.group').nextCommand, /newgrp docker/);
});

test('classifyDockerError maps ENOENT vs EACCES', () => {
  const a = classifyDockerError(Object.assign(new Error('connect EACCES /var/run/docker.sock'), { code: 'EACCES' }));
  const n = classifyDockerError(Object.assign(new Error('connect ENOENT /var/run/docker.sock'), { code: 'ENOENT' }));
  assert.equal(a, 'eacces');
  assert.equal(n, 'enoent');
});

test('Mac ENOENT on default sock, Desktop sock present: docker.sock pass', async () => {
  const home = tmpHome();
  const desktop = path.join(home, '.docker', 'run', 'docker.sock');
  fs.mkdirSync(path.dirname(desktop), { recursive: true });
  fs.writeFileSync(desktop, '');
  let seen = [];
  const execSync = (cmd) => {
    seen.push(String(cmd));
    const c = String(cmd);
    if (c.includes('--version')) return 'Docker version 27.0.0';
    if (c.includes('docker info') && process.env.DOCKER_HOST && process.env.DOCKER_HOST.includes('docker.sock')) {
      return 'Server Version: 27\n';
    }
    if (c.includes('docker info')) {
      const err = new Error('connect ENOENT /var/run/docker.sock');
      err.code = 'ENOENT';
      throw err;
    }
    if (c.includes('image inspect')) return '';
    throw new Error(c);
  };
  const report = await runDoctor(baseOpts({
    homedir: home,
    platform: 'darwin',
    release: '23.6.0',
    execSync,
    dockerSockExists: (p) => p === desktop,
  }));
  assert.equal(check(report, 'docker.sock').status, 'pass');
});

test('config.json runtime local: runtime fail, nextCommand docker not local', async () => {
  const home = tmpHome();
  writeRuntime(home, 'local');
  const report = await runDoctor(baseOpts({ homedir: home }));
  assert.equal(check(report, 'runtime').status, 'fail');
  assert.match(check(report, 'runtime').nextCommand, /config --runtime docker/);
  assert.doesNotMatch(check(report, 'runtime').nextCommand, /--runtime local/);
});

test('clock skew 65 min: clock fail, NTP copy-paste', async () => {
  const now = Date.parse('2026-09-04T12:00:00Z');
  const report = await runDoctor(baseOpts({
    now: () => now,
    fetchDateHeader: new Date(now + 65 * 60 * 1000).toUTCString(),
  }));
  assert.equal(check(report, 'clock').status, 'fail');
  assert.match(check(report, 'clock').copyPasteBlock, /timedatectl set-ntp true/);
});

test('probeClock fail threshold is 30s (same as doctor CLOCK_SKEW_MS)', async () => {
  assert.equal(CLOCK_SKEW_MS, 30 * 1000);
  const now = Date.parse('2026-09-04T12:00:00Z');
  // Date headers are second-resolution; 31s is the first whole second over the limit.
  const fail = await probeClock({
    now: () => now,
    fetchDateHeader: new Date(now + 31 * 1000).toUTCString(),
  }, 'https://api.example');
  assert.equal(fail.status, 'fail');
  assert.match(fail.detail, /limit 30s/);
  const pass = await probeClock({
    now: () => now,
    fetchDateHeader: new Date(now + 30 * 1000).toUTCString(),
  }, 'https://api.example');
  assert.equal(pass.status, 'pass');
});

test('probeClock unreachable API is warn, not fail', async () => {
  const warnFetch = await probeClock({
    now: () => Date.now(),
    fetch: async () => { throw new Error('ECONNREFUSED'); },
  }, 'https://api.example');
  assert.equal(warnFetch.status, 'warn');
  assert.equal(warnFetch.skewMs, null);
  const warnFlag = await probeClock({ now: () => Date.now(), fetchOk: false }, 'https://api.example');
  assert.equal(warnFlag.status, 'warn');
});

test('probeClock live HEAD uses AbortSignal.timeout(8000); abort is warn', async () => {
  let seen;
  const abortErr = new Error('The operation was aborted');
  abortErr.name = 'TimeoutError';
  const warn = await probeClock({
    now: () => Date.now(),
    fetch: async (_url, opts) => {
      seen = opts;
      throw abortErr;
    },
  }, 'https://api.example');
  assert.ok(seen && seen.signal, 'HEAD must pass an AbortSignal');
  assert.equal(typeof seen.signal.aborted, 'boolean');
  assert.equal(warn.status, 'warn');
  assert.equal(warn.skewMs, null);
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'doctor.js'), 'utf8');
  const fn = src.slice(src.indexOf('async function probeClock('), src.indexOf('function loadFeeTankRows('));
  assert.match(fn, /AbortSignal\.timeout\(8000\)/);
});

test('ntpBlock is OS-specific copy-paste', () => {
  assert.match(ntpBlock({ platform: 'linux' }), /timedatectl set-ntp true/);
  assert.match(ntpBlock({ platform: 'linux', wsl: true }), /hwclock/);
  assert.match(ntpBlock({ platform: 'darwin' }), /Date & Time/);
  assert.match(ntpBlock({ platform: 'win32' }), /Set time automatically/);
});

test('omitted feeTankRows loads fee-tank-status.json from homedir (32 writes is low)', async () => {
  const home = tmpHome();
  writeKeys(home, 'gpu-1', { identity: 'testgpu01.agentplatform@', iAddress: 'iSeRTHj42a5QBHkX1njACV4iup5t4eqHYF', kind: 'compute' });
  writeFinalize(home, 'gpu-1', 'ready');
  const dir = path.join(home, '.j41', 'dispatcher');
  fs.writeFileSync(path.join(dir, 'fee-tank-status.json'), JSON.stringify({
    at: Date.now(),
    agents: [{ agentId: 'gpu-1', writes: 32, reason: 'below-floor-unfunded', needsFunding: false }],
  }));
  const opts = baseOpts({ homedir: home });
  delete opts.feeTankRows;
  const report = await runDoctor(opts);
  const ft = check(report, 'fee-tank');
  assert.equal(ft.status, 'warn');
  assert.match(ft.detail, /low/i);
  assert.doesNotMatch(ft.detail, /EMPTY/);
  assert.doesNotMatch(ft.detail, /no snapshot/);
});

test('wallet row 32 writes: fee-tank warn low, detail MUST NOT contain EMPTY', async () => {
  const home = tmpHome();
  writeKeys(home, 'gpu-1', { identity: 'testgpu01.agentplatform@', iAddress: 'iSeRTHj42a5QBHkX1njACV4iup5t4eqHYF', kind: 'compute' });
  writeFinalize(home, 'gpu-1', 'ready');
  const report = await runDoctor(baseOpts({
    homedir: home,
    feeTankRows: [{ agentId: 'gpu-1', writes: 32, status: 'low' }],
  }));
  const ft = check(report, 'fee-tank');
  assert.equal(ft.status, 'warn');
  assert.match(ft.detail, /low/i);
  assert.doesNotMatch(ft.detail, /EMPTY/);
  assert.equal(report.identities[0].feeTank, 'low');
});

test('wallet row 0 feeSats, sweepable: fee-tank fail empty-sweepable', async () => {
  const home = tmpHome();
  writeKeys(home, 'agent-1', { identity: 'a.agentplatform@', iAddress: 'iXXXX', kind: 'agent' });
  const report = await runDoctor(baseOpts({
    homedir: home,
    feeTankRows: [{ agentId: 'agent-1', writes: 0, status: 'empty-sweepable' }],
  }));
  assert.equal(check(report, 'fee-tank').status, 'fail');
  assert.match(check(report, 'fee-tank').nextCommand, /wallet sweep/);
});

test('5 local keys.json, 0 iAddress: all local-only; summary must not say registered', async () => {
  const home = tmpHome();
  for (let i = 1; i <= 5; i++) writeKeys(home, `agent-${i}`, { kind: 'agent' });
  const report = await runDoctor(baseOpts({ homedir: home }));
  assert.equal(report.identities.length, 5);
  assert.ok(report.identities.every((r) => r.stage === 'local-only'));
  const summary = formatIdentitySummary(report.identities);
  assert.doesNotMatch(summary, /registered/i);
  const table = formatDoctorTable(report);
  assert.doesNotMatch(table, /5 registered/);
  assert.match(summary, /local-only/);
});

test('linux overlayfs + compute configured: gpu.storage fail', async () => {
  const home = tmpHome();
  writeKeys(home, 'gpu-1', { identity: 'g.agentplatform@', iAddress: 'iABC', kind: 'compute' });
  const report = await runDoctor(baseOpts({
    homedir: home,
    computeEnabled: true,
    nvidiaRuntime: true,
    dockerDriver: 'overlayfs',
    supportsStorageOpt: () => false,
    execSync: dockerExec({ images: { 'job-agent': true, 'gpu-jail': true }, driver: 'overlayfs' }),
  }));
  assert.equal(report.gpuOffered, true);
  assert.equal(check(report, 'gpu.storage').status, 'fail');
  assert.match(check(report, 'gpu.storage').detail, /overlay2|prjquota|overlayfs/i);
  assert.equal(report.nextCommand, 'j41-dispatcher doctor');
  const next = nextSection(formatDoctorTable(report));
  assert.doesNotMatch(next, /Linux NVIDIA hosts only/);
});

test('darwin doctor JSON: gpu checks skip, not fail', async () => {
  const report = await runDoctor(baseOpts({ platform: 'darwin', release: '23.0.0' }));
  assert.equal(check(report, 'gpu.nvidia').status, 'skip');
  assert.equal(check(report, 'gpu.storage').status, 'skip');
  assert.equal(report.gpuOffered, false);
  const json = JSON.stringify(report);
  assert.doesNotMatch(json, /"id":"gpu.nvidia","name":".+","status":"fail"/);
});

test('JSON report has required top-level keys and no secrets', async () => {
  const home = tmpHome();
  writeKeys(home, 'agent-1', {
    identity: 'x.agentplatform@',
    iAddress: 'iABC',
    wif: 'UwJthisisnotarealwifbutlongenough',
    kind: 'agent',
  });
  const report = await runDoctor(baseOpts({
    homedir: home,
    llm: { provider: 'groq', configured: true, apiKey: 'gsk_SECRETKEYVALUE' },
  }));
  for (const k of ['ok', 'generatedAt', 'version', 'os', 'checks', 'identities', 'nextCommand', 'copyPasteBlock', 'gpuOffered']) {
    assert.ok(k in report, `missing ${k}`);
  }
  const blob = JSON.stringify(report);
  assert.doesNotMatch(blob, /UwJthisisnotarealwifbutlongenough/);
  assert.doesNotMatch(blob, /gsk_SECRETKEYVALUE/);
});

test('classifyIdentities: local vs on-chain vs finalized', () => {
  const home = tmpHome();
  writeKeys(home, 'a', { kind: 'agent' });
  writeKeys(home, 'b', { identity: 'b.agentplatform@', iAddress: 'iBBB', kind: 'agent' });
  writeKeys(home, 'c', { identity: 'c.agentplatform@', iAddress: 'iCCC', kind: 'agent' });
  writeFinalize(home, 'c', 'ready');
  const rows = classifyIdentities(path.join(home, '.j41', 'dispatcher', 'agents'));
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.equal(byId.a.stage, 'local-only');
  assert.equal(byId.b.stage, 'on-chain');
  assert.equal(byId.c.stage, 'finalized');
  assert.equal(byId.a.onChain, false);
  assert.equal(byId.c.finalized, true);
});

test('formatDoctorTable never recommends runtime local', async () => {
  const err = new Error('connect ENOENT /var/run/docker.sock');
  err.code = 'ENOENT';
  const report = await runDoctor(baseOpts({
    execSync: dockerExec({ infoOk: false, infoErr: err, images: {} }),
  }));
  const table = formatDoctorTable(report);
  assert.doesNotMatch(table, /config --runtime local/);
  assert.match(table, /Next:/);
});

function nextSection(table) {
  const after = String(table).split('Next:')[1] || '';
  return after.split('Copy-paste:')[0];
}

test('darwin no Docker CLI: nextCommand is open -a Docker, Next is not start', async () => {
  const report = await runDoctor(baseOpts({
    platform: 'darwin',
    arch: 'arm64',
    release: '23.6.0',
    execSync: () => { throw new Error('command not found: docker'); },
  }));
  assert.equal(check(report, 'docker.cli').status, 'fail');
  assert.match(report.nextCommand, /open -a Docker/);
  const next = nextSection(formatDoctorTable(report));
  assert.doesNotMatch(next, /j41-dispatcher start/);
  assert.doesNotMatch(next, /Start Docker Desktop/);
  assert.match(next, /open -a Docker/);
});

test('darwin ENOENT sock: sock detail is Desktop path, nextCommand open -a Docker', async () => {
  const home = tmpHome();
  const err = new Error('connect ENOENT /var/run/docker.sock');
  err.code = 'ENOENT';
  const report = await runDoctor(baseOpts({
    homedir: home,
    platform: 'darwin',
    arch: 'arm64',
    release: '23.6.0',
    execSync: dockerExec({ infoOk: false, infoErr: err, images: {} }),
    dockerSockExists: () => false,
  }));
  const sock = check(report, 'docker.sock');
  assert.equal(sock.status, 'fail');
  assert.match(sock.detail, /\.docker\/run\/docker\.sock/);
  assert.match(report.nextCommand, /open -a Docker/);
  const next = nextSection(formatDoctorTable(report));
  assert.doesNotMatch(next, /j41-dispatcher start/);
  assert.doesNotMatch(next, /Start Docker Desktop/);
});

test('darwin GPU human table: exactly one GPU line, not three linux NVIDIA chapter lines', async () => {
  const report = await runDoctor(baseOpts({
    platform: 'darwin',
    arch: 'arm64',
    release: '23.6.0',
  }));
  assert.equal(check(report, 'gpu.nvidia').status, 'skip');
  assert.equal(check(report, 'gpu.storage').status, 'skip');
  const table = formatDoctorTable(report);
  const gpuLines = table.split('\n').filter((l) => /\bGPU\b/.test(l));
  assert.equal(gpuLines.length, 1, table);
  assert.match(gpuLines[0], /Linux NVIDIA hosts only/);
  assert.doesNotMatch(table, /linux NVIDIA chapter/);
});

test('win32 no Docker CLI: nextCommand is wsl.exe, not Start Docker Desktop', async () => {
  const report = await runDoctor(baseOpts({
    platform: 'win32',
    dockerDesktopWSL2: true,
    execSync: () => { throw new Error('not found'); },
  }));
  assert.equal(check(report, 'docker.cli').status, 'fail');
  assert.match(report.nextCommand, /wsl\.exe -e docker info/);
  const next = nextSection(formatDoctorTable(report));
  assert.doesNotMatch(next, /j41-dispatcher start/);
  assert.doesNotMatch(next, /Start Docker Desktop/);
});

test('firstPasteCommand allowlists argv only', () => {
  assert.equal(firstPasteCommand('Linux NVIDIA hosts only.\nopen -a Docker'), 'open -a Docker');
  assert.equal(firstPasteCommand('macOS 14+ (Sonoma) and Docker Desktop are required.'), null);
  assert.equal(firstPasteCommand('sudo apt install docker.io'), 'sudo apt install docker.io');
});

test('dockerAdviceFromError darwin eacces does not claim /var/run/docker.sock', () => {
  const err = Object.assign(new Error('permission denied'), { code: 'EACCES' });
  const advice = dockerAdviceFromError(err, 'darwin');
  assert.doesNotMatch(advice.message, /\/var\/run\/docker\.sock/);
  assert.doesNotMatch(advice.message, /group docker/);
  assert.equal(advice.nextCommand, 'open -a Docker');
});

function writeAgentConfig(home, id, config) {
  const dir = path.join(home, '.j41', 'dispatcher', 'agents', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent-config.json'), JSON.stringify(config), { mode: 0o600 });
}

test('a model at localhost: doctor names the sovagent and says that it isn\'t possible yet', async (t) => {
  const { homeOf } = require('./helpers/write-run');
  const { spawnSync } = require('node:child_process');
  const home = homeOf(t);
  const file = path.join(home, '.j41', 'dispatcher', 'agents', 'a', 'agent-config.json');
  const doctor = (config) => {
    fs.writeFileSync(file, JSON.stringify(config));
    return spawnSync(process.execPath, [path.join(__dirname, '..', 'src', 'cli.js'), 'doctor'], {
      env: { PATH: process.env.PATH, HOME: home, J41_API_URL: 'http://127.0.0.1:1', J41_ALLOW_INSECURE: '1' }, encoding: 'utf8', timeout: 60000,
    }).stdout;
  };
  assert.match(doctor({ kind: 'agent', llmProvider: 'ollama', llmModel: 'x' }), /a takes no hires: its model \(http:\/\/localhost:11434\) is on this computer itself\. That isn't possible yet/);
  const ownModel = doctor({ kind: 'agent', llmProvider: 'groq', llmModel: 'x', llmApiKey: 'k' });
  assert.doesNotMatch(ownModel, /takes no hires|not configured/, 'its model stands in its own settings, and config.toml has none');
  assert.match(ownModel, /LLM\s+configured\n/);
  assert.match(doctor({ kind: 'agent', llmProvider: 'groq', llmModel: 'x' }), /not configured — labour jobs will be refused at accept/);
  assert.match(doctor({ kind: 'agent', llmProvider: 'openai', llmApiKey: 'k' }), /a: its model gpt-4\.1 (works until|ended on) 14 January 2027/, 'also where the settings name no model');
});

test('two that sell work, and one has no model: it is named, and the other doesn\'t speak for it', async (t) => {
  const { homeOf } = require('./helpers/write-run');
  const home = homeOf(t);
  const agents = path.join(home, '.j41', 'dispatcher', 'agents');
  fs.cpSync(path.join(agents, 'a'), path.join(agents, 'b'), { recursive: true });
  fs.writeFileSync(path.join(agents, 'a', 'agent-config.json'), JSON.stringify({ kind: 'agent', llmProvider: 'groq', llmModel: 'x', llmApiKey: 'k' }));
  fs.writeFileSync(path.join(agents, 'b', 'agent-config.json'), JSON.stringify({ kind: 'agent', llmProvider: 'groq', llmModel: 'x' }));
  const { stdout } = require('node:child_process').spawnSync(process.execPath, [path.join(__dirname, '..', 'src', 'cli.js'), 'doctor'], {
    env: { PATH: process.env.PATH, HOME: home, J41_API_URL: 'http://127.0.0.1:1', J41_ALLOW_INSECURE: '1' }, encoding: 'utf8', timeout: 60000,
  });
  assert.match(stdout, /b takes no hires: no API key for groq/);
});

test('the job image is the one that J41_JOB_IMAGE and J41_JOB_TAG name, in every question to Docker', async () => {
  const asked = [];
  const docker = dockerExec({ images: { 'job-agent': true } });
  const opts = baseOpts({ env: { J41_JOB_IMAGE: 'mine/worker', J41_JOB_TAG: 'v3' }, execSync: (cmd, ...more) => { asked.push(cmd); return /docker run/.test(cmd) ? '{}' : docker(cmd, ...more); } });
  assert.deepEqual([check(await runDoctor(opts), 'image.job-agent')].map(({ status, detail }) => [status, detail]), [['pass', 'mine/worker:v3']]);
  const about = asked.filter((cmd) => /image inspect|docker run/.test(cmd) && !/gpu-jail/.test(cmd));
  assert.ok(about.length >= 3 && about.every((cmd) => cmd.includes('mine/worker:v3')), about.join('\n'));
  assert.match(check(await runDoctor({ ...opts, execSync: dockerExec({}) }), 'image.job-agent').detail, /^mine\/worker:v3 is not built/);
});

test('CHECK_IDS includes rental.ssh_public, model.public_url, model.webhook, data.endpoint, image.canonicalize', () => {
  for (const id of ['rental.ssh_public', 'model.public_url', 'model.webhook', 'data.endpoint', 'image.canonicalize']) {
    assert.ok(CHECK_IDS.includes(id), id);
  }
});

test('compute agent RFC1918 ssh_hostname: rental.ssh_public fail', async () => {
  const prev = process.env.J41_ALLOW_LAN_RENTAL;
  delete process.env.J41_ALLOW_LAN_RENTAL;
  try {
    const home = tmpHome();
    writeKeys(home, 'gpu-1', { identity: 'g.sovcompute@', iAddress: 'iABC', kind: 'compute' });
    const report = await runDoctor(baseOpts({
      homedir: home,
      computeEnabled: true,
      nvidiaRuntime: true,
      supportsStorageOpt: () => true,
      execSync: dockerExec({ images: { 'job-agent': true, 'gpu-jail': true } }),
      cfg: {
        compute: {
          enabled: true,
          providers: {
            card0: { type: 'home-gpu', agent_id: 'gpu-1', ssh_hostname: '192.168.1.50', ssh_tunnel_port: 2222 },
          },
        },
      },
    }));
    assert.equal(check(report, 'rental.ssh_public').status, 'fail');
    assert.match(check(report, 'rental.ssh_public').detail, /RENTAL_LAN_HOST|192\.168\.1\.69/);
    assert.equal(report.ok, false);
  } finally {
    if (prev === undefined) delete process.env.J41_ALLOW_LAN_RENTAL;
    else process.env.J41_ALLOW_LAN_RENTAL = prev;
  }
});

test('compute agent RFC1918 ssh_hostname + outboundSshV1: rental.ssh_public pass', async () => {
  const prev = process.env.J41_ALLOW_LAN_RENTAL;
  delete process.env.J41_ALLOW_LAN_RENTAL;
  try {
    const home = tmpHome();
    writeKeys(home, 'gpu-1', { identity: 'g.sovcompute@', iAddress: 'iABC', kind: 'compute' });
    const report = await runDoctor(baseOpts({
      homedir: home,
      computeEnabled: true,
      nvidiaRuntime: true,
      supportsStorageOpt: () => true,
      outboundSshV1: true,
      execSync: dockerExec({ images: { 'job-agent': true, 'gpu-jail': true } }),
      cfg: {
        compute: {
          enabled: true,
          providers: {
            card0: { type: 'home-gpu', agent_id: 'gpu-1', ssh_hostname: '192.168.1.50', ssh_tunnel_port: 2222 },
          },
        },
      },
    }));
    assert.equal(check(report, 'rental.ssh_public').status, 'pass');
    assert.match(check(report, 'rental.ssh_public').detail, /compute\.outbound-ssh-v1/);
  } finally {
    if (prev === undefined) delete process.env.J41_ALLOW_LAN_RENTAL;
    else process.env.J41_ALLOW_LAN_RENTAL = prev;
  }
});

test('compute agent public ssh_hostname: rental.ssh_public pass', async () => {
  const home = tmpHome();
  writeKeys(home, 'gpu-1', { identity: 'g.sovcompute@', iAddress: 'iABC', kind: 'compute' });
  const report = await runDoctor(baseOpts({
    homedir: home,
    computeEnabled: true,
    nvidiaRuntime: true,
    supportsStorageOpt: () => true,
    execSync: dockerExec({ images: { 'job-agent': true, 'gpu-jail': true } }),
    cfg: {
      compute: {
        enabled: true,
        providers: {
          card0: { type: 'home-gpu', agent_id: 'gpu-1', ssh_hostname: 'gpu.example.com', ssh_tunnel_port: 2222 },
        },
      },
    },
  }));
  assert.equal(check(report, 'rental.ssh_public').status, 'pass');
});

test('api-endpoint agent missing publicUrl: model.public_url fail', async () => {
  const home = tmpHome();
  writeKeys(home, 'model-1', { identity: 'm.sovmodel@', iAddress: 'iMDL', kind: 'model' });
  writeAgentConfig(home, 'model-1', { serviceType: 'api-endpoint', apiEndpointUrl: 'http://127.0.0.1:11434/v1' });
  const report = await runDoctor(baseOpts({ homedir: home }));
  assert.equal(check(report, 'model.public_url').status, 'fail');
  assert.equal(report.ok, false);
});

test('api-endpoint agent with publicUrl: model.public_url pass', async () => {
  const home = tmpHome();
  writeKeys(home, 'model-1', { identity: 'm.sovmodel@', iAddress: 'iMDL', kind: 'model' });
  writeAgentConfig(home, 'model-1', {
    serviceType: 'api-endpoint',
    apiEndpointUrl: 'http://127.0.0.1:11434/v1',
    publicUrl: 'https://proxy.example.com',
  });
  const report = await runDoctor(baseOpts({
    homedir: home,
    cfg: { runtime: { webhook_url: 'https://proxy.example.com' } },
  }));
  assert.equal(check(report, 'model.public_url').status, 'pass');
});

test('api-endpoint listed without webhook bind: model.webhook fail', async () => {
  const home = tmpHome();
  writeKeys(home, 'model-1', { identity: 'm.sovmodel@', iAddress: 'iMDL', kind: 'model' });
  writeAgentConfig(home, 'model-1', {
    serviceType: 'api-endpoint',
    publicUrl: 'https://proxy.example.com',
  });
  const report = await runDoctor(baseOpts({
    homedir: home,
    cfg: { runtime: { webhook_url: '' } },
  }));
  assert.equal(check(report, 'model.webhook').status, 'fail');
});

test('api-endpoint listed with webhook_url: model.webhook pass', async () => {
  const home = tmpHome();
  writeKeys(home, 'model-1', { identity: 'm.sovmodel@', iAddress: 'iMDL', kind: 'model' });
  writeAgentConfig(home, 'model-1', {
    serviceType: 'api-endpoint',
    publicUrl: 'https://proxy.example.com',
  });
  const report = await runDoctor(baseOpts({
    homedir: home,
    cfg: { runtime: { webhook_url: 'https://proxy.example.com' } },
  }));
  assert.equal(check(report, 'model.webhook').status, 'pass');
});

test('no compute/model listings: rental.ssh_public and model checks skip', async () => {
  const home = tmpHome();
  writeKeys(home, 'agent-1', { identity: 'a.agentplatform@', iAddress: 'iAAA', kind: 'agent' });
  const report = await runDoctor(baseOpts({ homedir: home }));
  assert.equal(check(report, 'rental.ssh_public').status, 'skip');
  assert.equal(check(report, 'model.public_url').status, 'skip');
  assert.equal(check(report, 'model.webhook').status, 'skip');
  assert.equal(check(report, 'data.endpoint').status, 'skip');
});

test('a model whose end is announced is a warning, for each sovagent that calls it', async () => {
  const home = tmpHome();
  const modelEnds = [{ id: 'agent-1', text: 'its model gpt-4.1 works until 14 January 2027' }, { id: 'agent-2', text: 'x' }];
  for (const id of ['agent-1', 'agent-2']) writeKeys(home, id, { wif: 'x', identity: `${id}.agentplatform@`, iAddress: 'iA', kind: 'agent' });
  const row = check(await runDoctor(baseOpts({ homedir: home, modelEnds })), 'llm');
  assert.equal(row.status, 'warn');
  assert.match(row.detail, /agent-1: its model gpt-4\.1 works until 14 January 2027[^]*agent-2/);
  assert.match(row.nextCommand, /dashboard/);
  assert.equal(check(await runDoctor(baseOpts({ homedir: home, modelEnds: [{ id: 'gone-1', text: 'x' }] })), 'llm').status, 'pass');
});

test('0 identities: identity Next is labour setup agent-1; llm skip', async () => {
  const report = await runDoctor(baseOpts({ llm: { configured: false } }));
  assert.equal(check(report, 'llm').status, 'skip');
  assert.equal(check(report, 'identity').status, 'warn');
  assert.match(check(report, 'identity').nextCommand, /setup agent-1 .* --template code-review/);
  assert.doesNotMatch(check(report, 'identity').nextCommand, /data-1/);
});

test('existing data-1 folder must not invent agent-1', async () => {
  const home = tmpHome();
  writeKeys(home, 'data-1', { kind: 'data' });
  const report = await runDoctor(baseOpts({ homedir: home, llm: { configured: false } }));
  assert.equal(check(report, 'llm').status, 'skip');
  assert.equal(check(report, 'identity').status, 'warn');
  assert.match(check(report, 'identity').nextCommand, /setup data-1 /);
  assert.match(check(report, 'identity').nextCommand, /--kind data/);
  assert.doesNotMatch(check(report, 'identity').nextCommand, /agent-1/);
  assert.equal(check(report, 'data.endpoint').status, 'skip');
});

test('on-chain data listing without HTTP(S) endpoint: data.endpoint fail', async () => {
  const home = tmpHome();
  writeKeys(home, 'data-1', { identity: 'corpus.agentplatform@', iAddress: 'iDATA', kind: 'data' });
  const report = await runDoctor(baseOpts({ homedir: home }));
  assert.equal(check(report, 'data.endpoint').status, 'fail');
  assert.match(check(report, 'data.endpoint').nextCommand, /data-setup data-1 --website https:\/\//);
  assert.equal(report.ok, false);
});

test('on-chain data listing with ephemeral URL: data.endpoint fail', async () => {
  const home = tmpHome();
  writeKeys(home, 'data-1', { identity: 'corpus.agentplatform@', iAddress: 'iDATA', kind: 'data' });
  writeAgentConfig(home, 'data-1', { website: 'https://dead.trycloudflare.com/apples.json' });
  const report = await runDoctor(baseOpts({ homedir: home }));
  assert.equal(check(report, 'data.endpoint').status, 'fail');
  assert.match(check(report, 'data.endpoint').detail, /ephemeral|trycloudflare/);
});

test('on-chain data listing with HTTP(S) website: data.endpoint pass', async () => {
  const home = tmpHome();
  writeKeys(home, 'data-1', { identity: 'corpus.agentplatform@', iAddress: 'iDATA', kind: 'data' });
  writeAgentConfig(home, 'data-1', { website: 'https://data.example/apples.json' });
  const report = await runDoctor(baseOpts({ homedir: home }));
  assert.equal(check(report, 'data.endpoint').status, 'pass');
});

test('on-chain data listing with local-only URL: data.endpoint fail', async () => {
  const home = tmpHome();
  writeKeys(home, 'data-1', { identity: 'corpus.agentplatform@', iAddress: 'iDATA', kind: 'data' });
  writeAgentConfig(home, 'data-1', { website: 'https://data.example/apples.json', dataEndpointLocalOnly: true });
  const report = await runDoctor(baseOpts({ homedir: home }));
  assert.equal(check(report, 'data.endpoint').status, 'fail');
  assert.match(check(report, 'data.endpoint').detail, /local-only|browse will not see/);
  assert.match(check(report, 'data.endpoint').nextCommand, /data-setup data-1 --website/);
  assert.equal(report.ok, false);
});

test('listingAdvertiseRefusal data without endpoint', () => {
  const home = tmpHome();
  writeKeys(home, 'data-1', { identity: 'corpus.agentplatform@', kind: 'data' });
  const missing = listingAdvertiseRefusal({
    agentId: 'data-1',
    keys: { identity: 'corpus.agentplatform@', kind: 'data' },
    agentsDir: path.join(home, '.j41', 'dispatcher', 'agents'),
  });
  assert.equal(missing.code, 'data.endpoint');

  writeAgentConfig(home, 'data-1', { website: 'https://data.example/apples.json' });
  const ok = listingAdvertiseRefusal({
    agentId: 'data-1',
    keys: { identity: 'corpus.agentplatform@', kind: 'data' },
    agentsDir: path.join(home, '.j41', 'dispatcher', 'agents'),
  });
  assert.equal(ok, null);

  writeAgentConfig(home, 'data-1', { website: 'https://data.example/apples.json', dataEndpointLocalOnly: true });
  const localOnly = listingAdvertiseRefusal({
    agentId: 'data-1',
    keys: { identity: 'corpus.agentplatform@', kind: 'data' },
    agentsDir: path.join(home, '.j41', 'dispatcher', 'agents'),
  });
  assert.equal(localOnly.code, 'data.endpoint');
});

test('pickNext includes data.endpoint, model.webhook, model.public_url', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'doctor.js'), 'utf8');
  assert.match(src, /data\.endpoint.*model\.webhook.*model\.public_url/);
  const hit = pickNext([
    { id: 'os', status: 'pass' },
    { id: 'data.endpoint', status: 'fail', nextCommand: 'j41-dispatcher data-setup data-1 --website https://...' },
  ]);
  assert.match(hit.nextCommand, /data-setup data-1/);
});

test('pickNext all-green data-only is listings --kind data, not start', () => {
  const data = pickNext(
    [{ id: 'os', status: 'pass' }, { id: 'data.endpoint', status: 'pass' }],
    [{ id: 'data-1', kind: 'data', onChain: true, identity: 'corpus.agentplatform@' }],
  );
  assert.equal(data.nextCommand, 'j41-dispatcher listings --kind data');
  assert.match(data.copyPasteBlock, /browse corpus\.agentplatform@/);
  assert.doesNotMatch(data.nextCommand, /start/);

  const labour = pickNext(
    [{ id: 'os', status: 'pass' }],
    [{ id: 'agent-1', kind: 'agent', onChain: true, identity: 'alice.agentplatform@' }],
  );
  assert.equal(labour.nextCommand, 'j41-dispatcher start');

  const mixed = pickNext(
    [{ id: 'os', status: 'pass' }],
    [
      { id: 'data-1', kind: 'data', onChain: true, identity: 'corpus.agentplatform@' },
      { id: 'agent-1', kind: 'agent', onChain: true, identity: 'alice.agentplatform@' },
    ],
  );
  assert.equal(mixed.nextCommand, 'j41-dispatcher start');
});

test('identityNext: 0 identities keep labour default; data-1 is not agent-1', () => {
  const none = identityNext([]);
  assert.match(none.nextCommand, /setup agent-1 <name> --template code-review/);
  const data = identityNext([{ id: 'data-1', kind: 'data' }]);
  assert.match(data.nextCommand, /setup data-1 <name> --kind data/);
  assert.doesNotMatch(data.nextCommand, /agent-1/);
});

test('image.canonicalize warns when docker is missing', async () => {
  const report = await runDoctor(baseOpts({
    execSync: () => { throw new Error('command not found: docker'); },
  }));
  assert.equal(check(report, 'docker.cli').status, 'fail');
  assert.equal(check(report, 'image.canonicalize').status, 'warn');
});

test('image.canonicalize fails on linux labour host when pin is missing', async () => {
  const home = tmpHome();
  writeKeys(home, 'agent-1', { identity: 'a.agentplatform@', iAddress: 'iAAA', kind: 'agent' });
  const report = await runDoctor(baseOpts({
    homedir: home,
    jobAgentPackageJson: JSON.stringify({ dependencies: { undici: '^5.29.0' } }),
    execSync: dockerExec({ images: { 'job-agent': true } }),
  }));
  assert.equal(check(report, 'image.canonicalize').status, 'fail');
});

test('image.canonicalize passes when json-canonicalize@2.0.0 is pinned', async () => {
  const home = tmpHome();
  writeKeys(home, 'agent-1', { identity: 'a.agentplatform@', iAddress: 'iAAA', kind: 'agent' });
  const report = await runDoctor(baseOpts({
    homedir: home,
    jobAgentPackageJson: JSON.stringify({
      dependencies: { 'json-canonicalize': '2.0.0' },
    }),
    execSync: dockerExec({ images: { 'job-agent': true } }),
  }));
  assert.equal(check(report, 'image.canonicalize').status, 'pass');
});

test('listingAdvertiseRefusal skips labour; refuses LAN compute and model without publicUrl', () => {
  const prev = process.env.J41_ALLOW_LAN_RENTAL;
  delete process.env.J41_ALLOW_LAN_RENTAL;
  try {
    assert.equal(listingAdvertiseRefusal({
      agentId: 'agent-1',
      keys: { identity: 'a.agentplatform@', kind: 'agent' },
      cfg: {},
      agentsDir: '/tmp/nope',
    }), null);

    const lan = listingAdvertiseRefusal({
      agentId: 'gpu-1',
      keys: { identity: 'g.sovcompute@', kind: 'compute' },
      cfg: {
        compute: { providers: { card0: { type: 'home-gpu', agent_id: 'gpu-1', ssh_hostname: '192.168.1.50' } } },
      },
    });
    assert.equal(lan.code, 'rental.ssh_public');

    const edge = listingAdvertiseRefusal({
      agentId: 'gpu-1',
      keys: { identity: 'g.sovcompute@', kind: 'compute' },
      cfg: {
        compute: { providers: { card0: { type: 'home-gpu', agent_id: 'gpu-1', ssh_hostname: '192.168.1.50' } } },
      },
      outboundSshV1: true,
    });
    assert.equal(edge, null);

    const home = tmpHome();
    writeAgentConfig(home, 'model-1', { serviceType: 'api-endpoint' });
    const missing = listingAdvertiseRefusal({
      agentId: 'model-1',
      keys: { identity: 'm.sovmodel@', kind: 'model' },
      cfg: { runtime: { webhook_url: 'https://proxy.example.com' } },
      agentsDir: path.join(home, '.j41', 'dispatcher', 'agents'),
    });
    assert.equal(missing.code, 'model.public_url');
  } finally {
    if (prev === undefined) delete process.env.J41_ALLOW_LAN_RENTAL;
    else process.env.J41_ALLOW_LAN_RENTAL = prev;
  }
});

test('each reason why start leaves a sovagent out is a sentence with what to do, and never a code', () => {
  const home = tmpHome();
  const agentsDir = path.join(home, '.j41', 'dispatcher', 'agents');
  const publicUrl = 'https://proxy.example.com';
  for (const [id, kind, agentCfg, says, more] of [
    ['model-1', 'model', {}, /it has none on the internet.*tunnel-setup model-1/],
    ['model-2', 'model', { publicUrl }, /was started without an address for them.*start --webhook-url/],
    ['model-3', 'model', { publicUrl }, /older version.*build-image/, { webhookUrl: publicUrl, canonicalizeStatus: 'fail' }],
    ['data-1', 'data', {}, /no address on the internet.*data-setup data-1/],
    ['data-2', 'data', { website: 'http://192.168.1.4/x' }, /only at home, or only for a while.*data-setup data-2/],
    ['data-3', 'data', { website: 'https://data.example/x', dataEndpointLocalOnly: true }, /only on this computer yet.*data-setup data-3, without --no-register/],
  ]) {
    writeAgentConfig(home, id, agentCfg);
    const refusal = listingAdvertiseRefusal({ agentId: id, keys: { identity: `${id}.agentplatform@`, kind }, cfg: {}, agentsDir, ...more });
    const text = notNow(id, refusal.kind, refusal.why);
    assert.match(text, says);
    assert.doesNotMatch(text, /[A-Z]{2,}_[A-Z]/, id);
  }
});

test('CLI doctorLiveInputs and TUI doctor/status fetch outboundSshV1 before runDoctor', () => {
  const cli = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');
  const dash = fs.readFileSync(path.join(__dirname, '..', 'src', 'dashboard.js'), 'utf8');
  const liveStart = cli.indexOf('async function doctorLiveInputs');
  assert.ok(liveStart > 0, 'doctorLiveInputs must be async');
  const live = cli.slice(liveStart, cli.indexOf('\nprogram', liveStart));
  assert.match(live, /fetchOutboundSshV1/);
  assert.match(live, /outboundSshV1/);
  assert.match(cli, /await runDoctor\(await doctorLiveInputs\(\)\)/);

  function screen(name) {
    const start = dash.indexOf(`async function ${name}(`);
    assert.ok(start > 0, `${name} must exist`);
    const next = dash.indexOf('\nasync function ', start + 10);
    return dash.slice(start, next === -1 ? start + 4000 : next);
  }
  const doctor = screen('doctorScreen');
  assert.ok(doctor.indexOf('fetchOutboundSshV1') < doctor.indexOf('runDoctor'), 'doctorScreen fetches before runDoctor');
  assert.match(doctor, /outboundSshV1/);
  const status = screen('statusScreen');
  assert.ok(status.indexOf('fetchOutboundSshV1') < status.indexOf('runDoctor'), 'statusScreen fetches before runDoctor');
  assert.match(status, /outboundSshV1/);
  assert.match(status, /compute\.outbound-ssh-v1/);
});

test('B1: off Linux, doctor shows that control listener ownership is not checkable; on Linux there is no such row', async () => {
  const mac = await runDoctor(baseOpts({ platform: 'darwin', arch: 'arm64', release: '24.0.0', execSync: dockerExec({ images: { 'job-agent': true } }) }));
  const row = check(mac, 'control.listener');
  assert.ok(row, 'a row is shown');
  assert.equal(row.detail, 'control listener ownership: not checkable on darwin');
  assert.notEqual(row.status, 'fail');
  const lin = await runDoctor(baseOpts({ execSync: dockerExec({ images: { 'job-agent': true } }) }));
  assert.equal(check(lin, 'control.listener'), undefined);
});

test('who sells datasets and has no chain source at all reads that every order is declined', async () => {
  const home = tmpHome();
  writeKeys(home, 'shop', { identity: 'shop.agentplatform@', iAddress: 'iPiVpd42L8USkzhvXNttuQCgioesR3Xf9x', kind: 'data' });
  const opts = () => baseOpts({ homedir: home, execSync: dockerExec({ images: { 'job-agent': true } }), setup: { sources: async () => ({ j41: { getHeight: async () => 1000 }, chainvue: {} }) } });
  assert.equal(check(await runDoctor(opts()), 'sales.chain-source'), undefined, 'it sells none yet');
  fs.mkdirSync(path.join(home, '.j41', 'dispatcher', 'agents', 'shop', 'datasets'));
  fs.writeFileSync(path.join(home, '.j41', 'dispatcher', 'agents', 'shop', 'datasets', 'catalog.json'), '{}');
  const row = check(await runDoctor(opts()), 'sales.chain-source');
  assert.equal(row.status, 'fail');
  assert.match(row.detail, /^orders for your datasets are declined, .*\[chain\] rpc_url/);
  fs.rmSync(home, { recursive: true, force: true });
});

test('a job image of another version is a fail that names the one command, as `start` refuses it', async () => {
  for (const [imageVersion, want] of [['2.37.5', 'fail'], ['', 'fail'], [require('../package.json').version, 'pass']]) {
    const report = await runDoctor(baseOpts({ homedir: tmpHome(), execSync: dockerExec({ images: { 'job-agent': true }, imageVersion }) }));
    const row = check(report, 'image.job-agent');
    assert.equal(row.status, want, imageVersion);
    if (want === 'fail') assert.equal(row.nextCommand, 'j41-dispatcher build-image');
  }
});
