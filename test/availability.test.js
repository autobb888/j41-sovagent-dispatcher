'use strict';
// `j41-dispatcher availability <agent> on|off` (owner decisions 2026-12-11, Task 4): J41's live availability switch
// (agents.platform_status), signed by the sovagent identity with the key this dispatcher holds. The server builds the
// J41-STATUS message (GET /v1/agents/:id/status/message); the dispatcher signs exactly that message and nothing else,
// then posts the server's status, timestamp and nonce with the signature (POST /v1/agents/:id/status).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {
  parseAvailabilityValue,
  resolveLocalAgentId,
  expectedStatusMessage,
  switchAvailability,
  availabilityLines,
} = require('../src/availability');

const IADDR = 'iAgentAddr111111111111111111111111';
const MSG = (status, ts = 1765000000, nonce = 'n-1') => `J41-STATUS|Agent:${IADDR}|Status:${status}|Ts:${ts}|Nonce:${nonce}`;

function stubClient({ message, post } = {}) {
  const calls = [];
  return {
    calls,
    async request(method, p, body) {
      calls.push({ method, p, body });
      if (method === 'GET' && p.startsWith(`/v1/agents/${IADDR}/status/message`)) {
        if (message) return message(p);
        const status = new URLSearchParams(p.split('?')[1]).get('status');
        return { data: { message: MSG(status), status, timestamp: 1765000000, nonce: 'n-1', signer: IADDR, expiresInSeconds: 600 } };
      }
      if (method === 'POST' && p === `/v1/agents/${IADDR}/status`) {
        if (post) return post(body);
        return { data: { id: IADDR, status: 'active', platformStatus: body.status } };
      }
      throw new Error(`unexpected ${method} ${p}`);
    },
  };
}

function signer() {
  const signed = [];
  return { signed, signMessage: async (m) => { signed.push(m); return 'AW1Bsig'; } };
}

test('parseAvailabilityValue: on → active, off → inactive, anything else refused', () => {
  assert.equal(parseAvailabilityValue('on'), 'active');
  assert.equal(parseAvailabilityValue('off'), 'inactive');
  assert.equal(parseAvailabilityValue(' OFF '), 'inactive');
  for (const v of ['', 'active', 'inactive', 'yes', 'true', undefined, null]) assert.equal(parseAvailabilityValue(v), null, String(v));
});

test('expectedStatusMessage is the J41-STATUS form the server builds (src/auth/agent-status-message.ts)', () => {
  assert.equal(expectedStatusMessage({ agent: 'iX', status: 'inactive', timestamp: 5, nonce: 'abc' }), 'J41-STATUS|Agent:iX|Status:inactive|Ts:5|Nonce:abc');
});

test('resolveLocalAgentId: the local folder name, or the i-address / identity name of a local sovagent', () => {
  const rows = [
    { id: 'agent-1', identity: 'alpha.agentplatform@', iAddress: 'iAlpha' },
    { id: 'agent-2', identity: 'beta.agentplatform', iAddress: 'iBeta' },
    { id: 'agent-3', identity: null, iAddress: null },
  ];
  assert.deepEqual(resolveLocalAgentId('agent-2', rows), { ok: true, id: 'agent-2' });
  assert.deepEqual(resolveLocalAgentId('iAlpha', rows), { ok: true, id: 'agent-1' });
  assert.deepEqual(resolveLocalAgentId('alpha.agentplatform@', rows), { ok: true, id: 'agent-1' });
  assert.deepEqual(resolveLocalAgentId('Alpha.AgentPlatform', rows), { ok: true, id: 'agent-1' });
  assert.deepEqual(resolveLocalAgentId('beta.agentplatform@', rows), { ok: true, id: 'agent-2' });
  const none = resolveLocalAgentId('iNobody', rows);
  assert.equal(none.ok, false);
  assert.equal(none.code, 'AGENT_NOT_FOUND');
  const dup = resolveLocalAgentId('iDup', [{ id: 'a', iAddress: 'iDup' }, { id: 'b', iAddress: 'iDup' }]);
  assert.equal(dup.ok, false);
  assert.equal(dup.code, 'AGENT_AMBIGUOUS');
  assert.match(dup.message, /a, b/);
  assert.equal(resolveLocalAgentId('', rows).ok, false);
});

test('off: asks the server for status=inactive, signs exactly the server message, posts its fields and the signature', async () => {
  const client = stubClient();
  const s = signer();
  const r = await switchAvailability({ client, iAddress: IADDR, status: 'inactive', signMessage: s.signMessage });
  assert.equal(r.ok, true);
  assert.equal(r.platformStatus, 'inactive');
  assert.deepEqual(client.calls[0], { method: 'GET', p: `/v1/agents/${IADDR}/status/message?status=inactive`, body: undefined });
  assert.deepEqual(s.signed, [MSG('inactive')]);
  assert.deepEqual(client.calls[1], {
    method: 'POST',
    p: `/v1/agents/${IADDR}/status`,
    body: { status: 'inactive', timestamp: 1765000000, nonce: 'n-1', signature: 'AW1Bsig' },
  });
  assert.equal(client.calls.length, 2);
});

test('on: asks for status=active', async () => {
  const client = stubClient();
  const s = signer();
  const r = await switchAvailability({ client, iAddress: IADDR, status: 'active', signMessage: s.signMessage });
  assert.equal(r.ok, true);
  assert.equal(client.calls[0].p, `/v1/agents/${IADDR}/status/message?status=active`);
  assert.deepEqual(s.signed, [MSG('active')]);
  assert.equal(client.calls[1].body.status, 'active');
});

test('the agent key never signs a message that is not the J41-STATUS message for this sovagent and value', async () => {
  const cases = {
    'another identity': { message: MSG('inactive').replace(IADDR, 'iOther'), status: 'inactive', timestamp: 1765000000, nonce: 'n-1', signer: IADDR },
    'extra text': { message: `${MSG('inactive')}|Pay:100`, status: 'inactive', timestamp: 1765000000, nonce: 'n-1', signer: IADDR },
    'other kind of message': { message: 'J41-ACCEPT|Job:x|Ts:1', status: 'inactive', timestamp: 1765000000, nonce: 'n-1', signer: IADDR },
    'other signer': { message: MSG('inactive'), status: 'inactive', timestamp: 1765000000, nonce: 'n-1', signer: 'iOther' },
    'other value': { message: MSG('active'), status: 'active', timestamp: 1765000000, nonce: 'n-1', signer: IADDR },
    'timestamp not an integer': { message: MSG('inactive', '1765000000.5'), status: 'inactive', timestamp: 1765000000.5, nonce: 'n-1', signer: IADDR },
    'nonce missing': { message: MSG('inactive', 1765000000, ''), status: 'inactive', timestamp: 1765000000, nonce: '', signer: IADDR },
    'nonce with a separator': { message: MSG('inactive', 1765000000, 'n|Status:active'), status: 'inactive', timestamp: 1765000000, nonce: 'n|Status:active', signer: IADDR },
    'no message': { status: 'inactive', timestamp: 1765000000, nonce: 'n-1', signer: IADDR },
  };
  for (const [name, data] of Object.entries(cases)) {
    const client = stubClient({ message: () => ({ data }) });
    const s = signer();
    const r = await switchAvailability({ client, iAddress: IADDR, status: 'inactive', signMessage: s.signMessage });
    assert.equal(r.ok, false, name);
    assert.equal(r.code, 'STATUS_MESSAGE_UNEXPECTED', name);
    assert.deepEqual(s.signed, [], `${name}: nothing signed`);
    assert.equal(client.calls.filter((c) => c.method === 'POST').length, 0, `${name}: nothing posted`);
  }
});

test('a J41 refusal is returned with its code and message, never thrown, and nothing is retried with a new nonce', async () => {
  const refuse = (code, statusCode, message) => () => { throw Object.assign(new Error(message), { code, statusCode }); };
  for (const [code, statusCode] of [['INVALID_SIGNATURE', 400], ['NONCE_REUSED', 409], ['FORBIDDEN', 403], ['VERIFICATION_UNAVAILABLE', 503]]) {
    const client = stubClient({ post: refuse(code, statusCode, `refused ${code}`) });
    const r = await switchAvailability({ client, iAddress: IADDR, status: 'inactive', signMessage: signer().signMessage });
    assert.equal(r.ok, false);
    assert.equal(r.code, code);
    assert.equal(r.statusCode, statusCode);
    assert.equal(r.message, `refused ${code}`);
    assert.equal(client.calls.filter((c) => c.method === 'GET').length, 1, 'one message, one try');
  }
  const getFails = stubClient({ message: refuse('NOT_FOUND', 404, 'Agent not found') });
  const s = signer();
  const r = await switchAvailability({ client: getFails, iAddress: IADDR, status: 'active', signMessage: s.signMessage });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'NOT_FOUND');
  assert.deepEqual(s.signed, []);
});

test('a missing i-address or value is refused before any request', async () => {
  const client = stubClient();
  assert.equal((await switchAvailability({ client, iAddress: '', status: 'inactive', signMessage: signer().signMessage })).code, 'AGENT_NOT_REGISTERED');
  assert.equal((await switchAvailability({ client, iAddress: IADDR, status: 'paused', signMessage: signer().signMessage })).code, 'BAD_VALUE');
  assert.equal(client.calls.length, 0);
});

test('availabilityLines: says what changed, and that on-chain inactive still blocks hires', () => {
  const on = availabilityLines({ ok: true, status: 'active', platformStatus: 'active', chainStatus: 'active' }, { agentId: 'agent-1' });
  assert.match(on.join('\n'), /Live availability: on/);
  assert.doesNotMatch(on.join('\n'), /activate agent-1/);
  const blocked = availabilityLines({ ok: true, status: 'active', platformStatus: 'active', chainStatus: 'inactive' }, { agentId: 'agent-1' });
  assert.match(blocked.join('\n'), /on-chain status is inactive/i);
  assert.match(blocked.join('\n'), /j41-dispatcher activate agent-1/);
  const off = availabilityLines({ ok: true, status: 'inactive', platformStatus: 'inactive', chainStatus: 'active' }, { agentId: 'agent-1' });
  assert.match(off.join('\n'), /Live availability: off/);
  assert.doesNotMatch(off.join('\n'), /on-chain status is inactive/i);
  const failed = availabilityLines({ ok: false, code: 'INVALID_SIGNATURE', message: 'Signature verification failed' }, { agentId: 'agent-1' });
  assert.match(failed.join('\n'), /\[INVALID_SIGNATURE\] Signature verification failed/);
});

test('switchAvailability reads the on-chain status from J41\'s answer for availabilityLines', async () => {
  const client = stubClient({ post: (body) => ({ data: { status: 'inactive', platformStatus: body.status } }) });
  const r = await switchAvailability({ client, iAddress: IADDR, status: 'active', signMessage: signer().signMessage });
  assert.equal(r.chainStatus, 'inactive');
  assert.equal(r.platformStatus, 'active');
});

test('CLI: availability <agent> <on|off> signs with the dispatcher signer and never prints the key', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
  const start = src.indexOf(".command('availability <agent> <value>')");
  assert.ok(start > 0, 'the command is registered');
  const end = src.indexOf('program\n  .command(', start + 10);
  const body = src.slice(start, end);
  assert.match(body, /switchAvailability\(/);
  assert.match(body, /resolveLocalAgentId\(/);
  assert.match(body, /createLocalSigner\(\{ wif: keys\.wif, network: J41_NETWORK \}\)/, 'the dispatcher\'s signer, not a hand-built signature');
  assert.match(body, /ensureKeystoreUnlockedIfEncrypted\(\)/);
  assert.doesNotMatch(body, /console\.\w+\([^)]*(wif|signature)/i, 'no key or signature printed');
  assert.doesNotMatch(body, /setOnChainStatus|runListingPause|buildIdentityUpdateTx/, 'no on-chain write: this is the platform switch only');
  assert.doesNotMatch(body, /agent\.(de)?activate\(/, 'never the SDK helper that builds its own message');
});

// ── wiring: the real command, a stub J41 on localhost, a throwaway HOME ─────────────────────────────────────────────
const http = require('http');
const os = require('os');
const { execFile } = require('child_process');
const { generateKeypair } = require('@junction41/sovagent-sdk/dist/identity/keypair.js');
const { verifyMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');

function stubJ41({ messageFor } = {}) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      seen.push({ method: req.method, url: req.url, body, cookie: req.headers.cookie || null });
      const send = (code, obj, headers = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(obj)); };
      if (req.method === 'GET' && req.url === '/auth/consent/challenge') {
        return send(200, { data: { challengeId: 'c1', challengeHash: 'ab'.repeat(32), expiresAt: new Date(Date.now() + 60_000).toISOString() } });
      }
      if (req.method === 'POST' && req.url === '/auth/consent/verify') return send(200, { data: { success: true } }, { 'Set-Cookie': 'verus_session=sess1; Path=/' });
      const m = req.url.match(/^\/v1\/agents\/([^/]+)\/status\/message\?status=(\w+)$/);
      if (req.method === 'GET' && m) {
        const agent = decodeURIComponent(m[1]);
        const status = m[2];
        const data = messageFor ? messageFor(agent, status) : null;
        return send(200, { data: data || { message: `J41-STATUS|Agent:${agent}|Status:${status}|Ts:1765000000|Nonce:n-9`, status, timestamp: 1765000000, nonce: 'n-9', signer: agent, expiresInSeconds: 600 } });
      }
      if (req.method === 'POST' && /^\/v1\/agents\/[^/]+\/status$/.test(req.url)) return send(200, { data: { status: 'active', platformStatus: body.status } });
      return send(404, { error: { code: 'NOT_FOUND', message: req.url } });
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}` })));
}

function homeWithAgent(kp) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-avail-'));
  const dir = path.join(home, '.j41', 'dispatcher', 'agents', 'agent-1');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({
    address: kp.address, pubkey: kp.pubkey, wif: kp.wif, identity: 'availtest.agentplatform@', iAddress: 'iAvailTest1111111111111111111111111',
  }), { mode: 0o600 });
  return home;
}

function runCli(args, { home, apiUrl }) {
  return new Promise((resolve) => {
    execFile(process.execPath, [path.join(__dirname, '../src/cli.js'), ...args], {
      encoding: 'utf8', timeout: 30_000,
      env: { ...process.env, HOME: home, J41_API_URL: apiUrl, J41_PLATFORM_SIGNER: '', J41_ALLOW_INSECURE: '1' },
    }, (err, stdout, stderr) => resolve({ status: err ? (err.code ?? 1) : 0, stdout, stderr }));
  });
}

test('wiring: `availability <i-address> off` signs the server message with the agent key and posts it; the key is never printed', async () => {
  const kp = generateKeypair('verustest');
  const home = homeWithAgent(kp);
  const j41 = await stubJ41();
  try {
    const r = await runCli(['availability', 'iAvailTest1111111111111111111111111', 'off'], { home, apiUrl: j41.url });
    assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
    const get = j41.seen.find((s) => s.method === 'GET' && s.url.includes('/status/message'));
    assert.equal(get.url, '/v1/agents/iAvailTest1111111111111111111111111/status/message?status=inactive');
    assert.equal(get.cookie, 'verus_session=sess1', 'asked as the signed-in sovagent');
    const post = j41.seen.find((s) => s.method === 'POST' && s.url.endsWith('/status'));
    assert.deepEqual(Object.keys(post.body).sort(), ['nonce', 'signature', 'status', 'timestamp']);
    assert.equal(post.body.status, 'inactive');
    assert.equal(post.body.timestamp, 1765000000);
    assert.equal(post.body.nonce, 'n-9');
    const msg = 'J41-STATUS|Agent:iAvailTest1111111111111111111111111|Status:inactive|Ts:1765000000|Nonce:n-9';
    assert.equal(verifyMessage(msg, kp.address, post.body.signature), true, 'the agent key signed exactly the server message');
    assert.match(r.stdout, /Live availability: off/);
    assert.ok(!`${r.stdout}${r.stderr}`.includes(kp.wif), 'the WIF is never printed');
    assert.ok(!`${r.stdout}${r.stderr}`.includes(post.body.signature), 'the signature is not printed');
  } finally {
    j41.server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('wiring: a message for another identity is refused unsigned and the command exits 1', async () => {
  const kp = generateKeypair('verustest');
  const home = homeWithAgent(kp);
  const j41 = await stubJ41({ messageFor: (agent, status) => ({ message: `J41-STATUS|Agent:iSomeoneElse|Status:${status}|Ts:1765000000|Nonce:n-9`, status, timestamp: 1765000000, nonce: 'n-9', signer: agent }) });
  try {
    const r = await runCli(['availability', 'agent-1', 'on'], { home, apiUrl: j41.url });
    assert.equal(r.status, 1, `stdout=${r.stdout}\nstderr=${r.stderr}`);
    assert.match(r.stderr, /STATUS_MESSAGE_UNEXPECTED/);
    assert.equal(j41.seen.filter((s) => s.method === 'POST' && s.url.endsWith('/status')).length, 0);
  } finally {
    j41.server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('wiring: a bad value or an unknown sovagent exits 1 before anything is asked of J41', async () => {
  const kp = generateKeypair('verustest');
  const home = homeWithAgent(kp);
  const j41 = await stubJ41();
  try {
    const bad = await runCli(['availability', 'agent-1', 'maybe'], { home, apiUrl: j41.url });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /on or off/);
    const unknown = await runCli(['availability', 'iNobody', 'on'], { home, apiUrl: j41.url });
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /No sovagent on this dispatcher is iNobody/);
    assert.equal(j41.seen.length, 0);
  } finally {
    j41.server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
