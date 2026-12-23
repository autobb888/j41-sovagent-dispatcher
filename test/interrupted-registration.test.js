'use strict';
/**
 * 2.40.1, finding 10: `setup` stopped with Ctrl+C while it waited for the registration. Junction41 finishes the
 * registration, and the next `setup` answered "This name is already registered": a dead end, though the name was its own.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('node:child_process');

const CLI = path.join(__dirname, '..', 'src', 'cli.js');
const I = 'i4GC1YGEVD21afWudGoFJVdnfjJ5XWnCQv';
const OTHER = 'RXL3YXG2ceaB6C5hfJcN4fvmLH2C34knhA';

/** Junction41's part of a registration: `names` is what is on the chain. */
async function junction41() {
  const names = {};
  const seen = { signed: 0, asked: 0, refuse: null };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      const send = (status, data) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
      if (req.url === '/v1/onboard' && !body.signature) return send(200, { status: 'challenge', challenge: 'Register at Junction41, nonce 1', token: 't' });
      if (req.url === '/v1/onboard') {
        if (seen.refuse) return send(409, { error: seen.refuse });
        if (names[body.name]) return send(409, { error: { code: 'NAME_TAKEN', message: 'This name is already registered on the Verus blockchain' } });
        seen.signed += 1;
        seen.address = body.address;
        return send(200, { status: 'pending', onboardId: 'o-1' });
      }
      if (req.url.startsWith('/v1/onboard/status/')) { seen.asked += 1; return send(200, { status: 'confirming' }); }
      const m = /^\/v1\/identity\/([^/]+)\/keys$/.exec(req.url);
      if (m) {
        const id = names[decodeURIComponent(m[1]).split('.')[0]];
        if (id === 503) return send(503, { error: { code: 'RPC_UNAVAILABLE', message: 'verus RPC unavailable' } });
        return id ? send(200, { data: id }) : send(404, { error: { code: 'NOT_FOUND', message: 'no' } });
      }
      return send(400, { error: { code: 'NOT_HERE', message: 'the test ends here' } });
    });
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  return { names, seen, url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close(); } };
}

const until = async (what, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) return false;
    await new Promise((r) => { setTimeout(r, 50); });
  }
  return true;
};

async function rig(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'reg-'));
  fs.mkdirSync(path.join(home, '.j41', 'dispatcher'), { recursive: true });
  const j41 = await junction41();
  const runs = [];
  t.after(async () => {
    for (const run of runs) { run.child.kill('SIGKILL'); await run.done; } // else one still writes while its folder goes
    j41.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const keysFile = path.join(home, '.j41', 'dispatcher', 'agents', 'agent-1', 'keys.json');
  const facts = () => JSON.parse(fs.readFileSync(keysFile, 'utf8'));
  const start = (...args) => {
    const env = { ...process.env, HOME: home, J41_API_URL: j41.url, J41_NETWORK: 'verustest', J41_ALLOW_INSECURE: '1' };
    delete env.NODE_ENV;
    const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const run = { out: '', child, code: undefined };
    child.stdout.on('data', (d) => { run.out += d; });
    child.stderr.on('data', (d) => { run.out += d; });
    run.done = new Promise((r) => { child.on('close', (code) => { run.code = code; r(code); }); });
    runs.push(run);
    return run;
  };
  return { j41, facts, start };
}
const SETUP = ['setup', 'agent-1', 'newbie', '--template', 'code-review', '--yes'];
const own = (address, more = {}) => ({ iaddress: I, name: 'newbie.agentplatform@', primaryAddresses: [address], minimumSignatures: 1, ...more });

test('setup interrupted while it waits: the same command goes on with the identity that is its own', async (t) => {
  const { j41, facts, start } = await rig(t);
  const first = start(...SETUP);
  assert.ok(await until(() => j41.seen.asked > 0), first.out);
  first.child.kill('SIGINT');
  await first.done;
  assert.equal(facts().pendingName, 'newbie', 'the name is kept before the request goes out');

  j41.names.newbie = own(j41.seen.address);
  const second = start(...SETUP);
  assert.ok(await until(() => /Step 3\/4/.test(second.out) || second.code !== undefined));
  assert.match(second.out, /Step 3\/4/, second.out);
  assert.match(second.out, /newbie\.agentplatform@.*yours/);
  const now = facts();
  assert.deepEqual([now.identity, now.iAddress, now.kind, now.pendingName], ['newbie.agentplatform@', I, 'agent', undefined]);
  assert.equal(j41.seen.signed, 1, 'registered once');
});

test('the same with register', async (t) => {
  const { j41, facts, start } = await rig(t);
  await start('init', '-n', '1').done;
  j41.names.newbie = own(facts().address);
  const run = start('register', 'agent-1', 'newbie', '--profile-name', 'n');
  assert.ok(await until(() => /Registering agent profile/.test(run.out) || run.code !== undefined));
  assert.match(run.out, /Registering agent profile/, run.out);
  assert.equal(facts().iAddress, I);
});

test('recover after an interrupted setup knows the name', async (t) => {
  const { j41, facts, start } = await rig(t);
  const first = start(...SETUP);
  assert.ok(await until(() => j41.seen.asked > 0), first.out);
  first.child.kill('SIGINT');
  await first.done;
  j41.names.newbie = own(j41.seen.address);
  const run = start('recover', 'agent-1');
  assert.equal(await run.done, 0, run.out);
  assert.match(run.out, /Recovery successful/);
  assert.equal(facts().iAddress, I);
});

test('a name that isn\'t its own is never taken over', async (t) => {
  const { j41, facts, start } = await rig(t);
  await start('init', '-n', '1').done;
  const { address } = facts();
  const cases = {
    'another address': own(OTHER),
    'one of two addresses': own(address, { primaryAddresses: [address, OTHER] }),
    'two signatures': own(address, { minimumSignatures: 2 }),
    'under another parent': own(address, { name: 'newbie.somebody@' }),
    'no i-address': own(address, { iaddress: undefined }),
  };
  for (const [what, id] of Object.entries(cases)) {
    j41.names.newbie = id;
    const run = start(...SETUP);
    assert.equal(await run.done, 1, `${what}: ${run.out}`);
    assert.match(run.out, /already registered on the Verus blockchain/, what);
    assert.match(run.out, /another name/, what);
    const now = facts();
    assert.deepEqual([now.identity, now.iAddress, now.pendingName], [undefined, undefined, undefined], `${what}: and the name isn't held for it`);
  }
});

test('whose it is can\'t be read, or it is still being registered: said so, and the name stays noted', async (t) => {
  const { j41, facts, start } = await rig(t);
  j41.names.newbie = 503;
  const run = start(...SETUP);
  assert.equal(await run.done, 1);
  assert.match(run.out, /same command again/);
  assert.equal(facts().pendingName, 'newbie');
  j41.seen.refuse = { code: 'NAME_IN_PROGRESS', message: 'This name is already being registered. Try a different name.' };
  const again = start(...SETUP);
  assert.equal(await again.done, 1);
  assert.match(again.out, /same command again/);
  assert.equal(facts().pendingName, 'newbie');
});
