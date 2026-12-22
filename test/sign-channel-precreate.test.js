'use strict';
/**
 * Task 2 — host must only act on request files it created.
 *
 * I1 residual: a container download can plant req/<hex>.json onto the bind-
 * mounted channel before containDownload unlinks it. fs.watch + the 200ms
 * poll would consume that file as a real sign request. The durable fix is
 * that _tryProcess returns immediately unless the name was openSync'd by
 * start() / nextReqId() / expect(id).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

const { keyOf } = require('./helpers/key-of');
const { SignChannelHost, POLL_INTERVAL_MS } = require('../src/sign-channel-host.js');
const { SignChannelClient } = require('../src/sign-channel-client.js');

const NET = 'verustest';
const FAKE_WIF = 'U' + '0'.repeat(51);

async function makeHost() {
  const channelDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'j41-sign-precreate-'));
  const calls = { handle: 0, executors: 0, signMessage: 0 };
  const logs = [];
  const host = new SignChannelHost({
    log: (line) => logs.push(line),
    channelDir,
    jobId: 'job-precreate',
    key: keyOf({ wif: FAKE_WIF }),
    getJob: async () => ({ id: 'job-precreate', jobHash: 'a'.repeat(64) }),
    executors: {
      ping: async () => {
        calls.executors += 1;
        return { pong: true };
      },
    },
  });
  const origHandle = host._handle.bind(host);
  host._handle = async (req) => {
    calls.handle += 1;
    if (req && req.method === 'signMessage') calls.signMessage += 1;
    return origHandle(req);
  };
  return { host, channelDir, calls, logs };
}

const waitFor = async (cond, what, ms = 5000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`not seen within ${ms} ms: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};

test('forged req filename written from outside is ignored (no pre-create)', async () => {
  const { host, channelDir, calls } = await makeHost();
  await host.start();
  try {
    const reqDir = path.join(channelDir, 'req');
    const respDir = path.join(channelDir, 'resp');

    await fsp.writeFile(path.join(reqDir, 'abcd1234.json'), JSON.stringify({
      id: 'abcd1234',
      method: 'signMessage',
      params: { message: 'pwned-from-outside' },
    }));
    await fsp.writeFile(path.join(reqDir, 'ffffeeee.json'), JSON.stringify({
      id: 'ffffeeee',
      method: 'executeOnChain',
      params: { kind: 'ping' },
    }));

    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS * 3 + 200));

    assert.equal(calls.handle, 0, 'host must not _handle a file it did not create');
    assert.equal(calls.signMessage, 0, 'signMessage must not run for a planted req');
    assert.equal(calls.executors, 0, 'executors must not run for a planted req');
    assert.equal(fs.existsSync(path.join(respDir, 'abcd1234.json')), false);
    assert.equal(fs.existsSync(path.join(respDir, 'ffffeeee.json')), false);
  } finally {
    await host.destroy();
  }
});

test('write into a host-created placeholder is processed', async () => {
  const { host, channelDir, calls } = await makeHost();
  await host.start();
  const client = new SignChannelClient({ channelDir, timeoutMs: 3000 });
  try {
    const result = await client.executeOnChain('ping', { n: 1 });
    assert.deepEqual(result, { pong: true });
    assert.equal(calls.executors, 1);
    assert.ok(calls.handle >= 1);
  } finally {
    await host.destroy();
  }
});

test('two concurrent claims do not share a slot', async () => {
  const { host, channelDir } = await makeHost();
  const seen = [];
  host.executors.ping = async (params) => {
    seen.push(params.tag);
    await new Promise((r) => setTimeout(r, 40));
    return { pong: true, tag: params.tag };
  };
  await host.start();
  const claimed = [];
  const wrap = (client) => {
    const orig = client._claimAndWrite.bind(client);
    client._claimAndWrite = async (...args) => {
      const slot = await orig(...args);
      claimed.push(slot.id);
      return slot;
    };
    return client;
  };
  const c1 = wrap(new SignChannelClient({ channelDir, timeoutMs: 4000, reqPrefix: host.reqPrefix }));
  const c2 = wrap(new SignChannelClient({ channelDir, timeoutMs: 4000, reqPrefix: host.reqPrefix }));
  try {
    const [a, b] = await Promise.all([
      c1.executeOnChain('ping', { tag: 'A' }),
      c2.executeOnChain('ping', { tag: 'B' }),
    ]);
    assert.deepEqual(new Set([a.tag, b.tag]), new Set(['A', 'B']));
    assert.deepEqual(new Set(seen), new Set(['A', 'B']));
    assert.equal(new Set(claimed).size, 2, `concurrent claims must use distinct slots, got ${JSON.stringify(claimed)}`);
  } finally {
    await host.destroy();
  }
});

test('client reqPrefix refuses empty decoy names the host did not mint', async () => {
  const { host, channelDir } = await makeHost();
  await host.start();
  const client = new SignChannelClient({
    channelDir,
    timeoutMs: 3000,
    reqPrefix: host.reqPrefix,
  });
  const claimed = [];
  const orig = client._claimAndWrite.bind(client);
  client._claimAndWrite = async (...args) => {
    const slot = await orig(...args);
    claimed.push(slot.id);
    return slot;
  };
  try {
    await fsp.writeFile(path.join(channelDir, 'req', 'abcd1234.json'), '');
    await client.executeOnChain('ping', { tag: 'ok' });
    assert.equal(claimed.length, 1);
    assert.ok(claimed[0].startsWith(host.reqPrefix), 'must claim a host-prefixed slot');
    assert.notEqual(claimed[0], 'abcd1234');
  } finally {
    await host.destroy();
  }
});

test('CLASS: production wiring passes the host prefix into the container client', () => {
  const cli = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
  const job = fs.readFileSync(path.join(__dirname, '../src/job-agent.js'), 'utf8');
  const attest = fs.readFileSync(path.join(__dirname, '../src/sign-attestation.js'), 'utf8');

  assert.match(
    cli,
    /J41_SIGN_REQ_PREFIX=\$\{signerHost\.reqPrefix\}/,
    'cli.js brokerEnv must inject the host-issued prefix',
  );

  const ctor = job.match(/new SignChannelClient\s*\(/g) || [];
  assert.equal(ctor.length, 1, 'job-agent must construct SignChannelClient in one helper only');
  assert.match(job, /reqPrefix:\s*SIGNING_BROKER_REQ_PREFIX/);
  const helperCalls = job.match(/makeSignChannelClient\s*\(/g) || [];
  assert.ok(helperCalls.length >= 6, `expected helper def + 5 call sites, got ${helperCalls.length}`);

  assert.match(
    attest,
    /reqPrefix:\s*(?:process\.env\.J41_SIGN_REQ_PREFIX|SIGNING_BROKER_REQ_PREFIX)/,
    'sign-attestation must pass the host prefix into SignChannelClient',
  );
});

// The slot's identity is its inode. The host used to close its placeholder fd at once, so an
// unlinked slot's inode was free and ext4 handed the very same number to the replacement file
// often enough to make the test below flaky (and the replacement then passed the inode check).
// The host now holds each slot open until it releases it: a live inode's number cannot be reused.
test('the host holds every slot it created open, so a replaced slot can never get the same inode', { skip: process.platform !== 'linux' && 'reads /proc/self/fd (Linux only)' }, async () => {
  // not started: no watcher or poll may release the slot while the test replaces it
  const { host, channelDir } = await makeHost();
  try {
    const id = host.expect('feedface');
    const reqPath = path.join(channelDir, 'req', `${id}.json`);
    const heldBy = () => fs.readdirSync('/proc/self/fd').filter((fd) => {
      try { return fs.readlinkSync(`/proc/self/fd/${fd}`).startsWith(reqPath); } catch { return false; }
    });
    assert.equal(heldBy().length, 1, 'the slot is held open by the host');
    const ino = fs.statSync(reqPath).ino;
    await fsp.unlink(reqPath);
    for (let i = 0; i < 20; i++) {
      const p = path.join(channelDir, 'req', `${id}.json`);
      await fsp.writeFile(p, '{}');
      assert.notEqual(fs.statSync(p).ino, ino, 'the replacement has a new inode');
      await fsp.unlink(p);
    }
  } finally {
    await host.destroy();
  }
});

test('a slot the host has answered is released and its fd closed', { skip: process.platform !== 'linux' && 'reads /proc/self/fd (Linux only)' }, async () => {
  const { host, channelDir, calls } = await makeHost();
  await host.start();
  try {
    const id = host.expect('deadbeef');
    const reqPath = path.join(channelDir, 'req', `${id}.json`);
    const heldBy = () => fs.readdirSync('/proc/self/fd').filter((fd) => {
      try { return fs.readlinkSync(`/proc/self/fd/${fd}`).startsWith(reqPath); } catch { return false; }
    });
    await fsp.writeFile(reqPath, JSON.stringify({ id, method: 'executeOnChain', params: { kind: 'ping' } }));
    await waitFor(() => fs.existsSync(path.join(channelDir, 'resp', `${id}.json`)), 'the answer');
    assert.equal(calls.executors, 1, 'the request in the host\'s own slot was served');
    await waitFor(() => heldBy().length === 0, 'the answered slot is closed', 2000);
  } finally {
    await host.destroy();
  }
});

test('stop() closes the slots the host holds', { skip: process.platform !== 'linux' && 'reads /proc/self/fd (Linux only)' }, async () => {
  const { host, channelDir } = await makeHost();
  await host.start();
  const reqDir = path.join(channelDir, 'req');
  const held = () => fs.readdirSync('/proc/self/fd').filter((fd) => {
    try { return fs.readlinkSync(`/proc/self/fd/${fd}`).startsWith(reqDir + path.sep); } catch { return false; }
  }).length;
  // (the start's first look at each slot opens it briefly too: wait for those reads to close)
  await waitFor(() => held() === host._ours.size && held() > 0, 'only the pool slots are held');
  await host.stop();
  await waitFor(() => held() === 0, 'no slot held after stop', 2000);
  await host.destroy();
});

test('replaced host slot (new inode swapped in under the same name) is ignored', async () => {
  const { host, channelDir, calls, logs } = await makeHost();
  await host.start();
  try {
    const id = host.expect('cafebabe');
    const reqPath = path.join(channelDir, 'req', `${id}.json`);
    // Replace the slot atomically, so the name never goes missing (a gap would release the slot and the name check
    // alone would ignore the replacement): a hard link keeps the original inode allocated, so the replacement must
    // get a new inode number, then rename() swaps it in under the same name. Only the host's inode check can refuse
    // it now (fix round 2, m-f: the test fails when that check is deleted).
    await fsp.link(reqPath, path.join(channelDir, 'original-slot.hold'));
    const staged = path.join(channelDir, 'replacement.staged');
    await fsp.writeFile(staged, JSON.stringify({
      id,
      method: 'executeOnChain',
      params: { kind: 'ping' },
    }));
    assert.notEqual((await fsp.stat(staged)).ino, (await fsp.stat(reqPath)).ino);
    await fsp.rename(staged, reqPath);
    // wait until the host has looked at it and refused it (not a fixed sleep: under load the
    // host may not have polled yet, and "not handled" would then pass without proving anything)
    // (if the host saw the name gone before the new file landed, it released the slot and the
    // new file is then a name it never made: ignored as unsolicited. Either way it looked.)
    await waitFor(() => logs.some((l) => l.includes(`refusing replaced request ${id}.json`) || l.includes(`ignoring unsolicited request ${id}.json`)), 'the refusal');
    assert.equal(calls.handle, 0, 'replacement inode must not be processed');
    assert.equal(calls.executors, 0);
    assert.equal(fs.existsSync(path.join(channelDir, 'resp', `${id}.json`)), false);
  } finally {
    await host.destroy();
  }
});
