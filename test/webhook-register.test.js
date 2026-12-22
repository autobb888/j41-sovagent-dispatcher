'use strict';
/**
 * 2.38.0 — an agent's existing J41 webhook gets the dispatcher's own secret
 * and is re-enabled.
 *
 * J41 used to drop the secret a client registered with and generate its own,
 * so the dispatcher (which verifies with its local secret) answered 401 to
 * every delivery, and the bug auto-disabled the hook. On start, the hook found
 * for this agent's URL is PATCHed with { secret: <local>, active: true }. A
 * failed PATCH warns loudly and never throws: poll stays the source of truth.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-webhook-register-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
process.env.NODE_ENV = 'test';

const { syncAgentWebhook } = require('../src/webhook-register.js');
const { verifyInboundWebhook } = require('../src/webhook-server.js');

const URL_ = 'https://hooks.example/webhook/agent-1';
const SECRET = 'ab'.repeat(32);

// A current backend answers secretSource: 'client' when it applied the secret the dispatcher sent;
// an older backend sends no secretSource (and dropped the secret).
function fakeClient({ list = [], updateError = null, oldBackend = false } = {}) {
  const calls = { register: [], update: [] };
  return {
    calls,
    listWebhooks: async () => list,
    registerWebhook: async (...a) => {
      calls.register.push(a);
      return oldBackend ? { id: 'wh-new', secret: 'f'.repeat(64) } : { id: 'wh-new', secret: a[2], secretSource: 'client' };
    },
    updateWebhook: async (...a) => {
      calls.update.push(a);
      if (updateError) throw updateError;
      return oldBackend ? { success: true } : { success: true, secretSource: 'client' };
    },
  };
}

test('an existing hook for this URL gets the local secret and active: true', async () => {
  const client = fakeClient({ list: [{ id: 'wh-other', url: 'https://hooks.example/webhook/agent-2' }, { id: 'wh-1', url: URL_, active: false }] });
  const warned = [];
  const r = await syncAgentWebhook(client, { url: URL_, secret: SECRET, label: 'agent-1', warn: (m) => warned.push(m) });
  assert.deepEqual(r, { action: 'synced', id: 'wh-1' });
  assert.deepEqual(client.calls.update, [['wh-1', { secret: SECRET, active: true }]]);
  assert.deepEqual(client.calls.register, []);
  assert.deepEqual(warned, []);
});

test('a listed hook that only has webhookId is PATCHed by it', async () => {
  const client = fakeClient({ list: [{ webhookId: 'wh-9', url: URL_ }] });
  await syncAgentWebhook(client, { url: URL_, secret: SECRET, warn: () => {} });
  assert.deepEqual(client.calls.update, [['wh-9', { secret: SECRET, active: true }]]);
});

test('no hook for this URL: register it with the local secret, no PATCH', async () => {
  const client = fakeClient({ list: [{ id: 'wh-other', url: 'https://hooks.example/webhook/agent-2' }] });
  const r = await syncAgentWebhook(client, { url: URL_, secret: SECRET, warn: () => {} });
  assert.deepEqual(r, { action: 'registered' });
  assert.deepEqual(client.calls.register, [[URL_, ['*'], SECRET]]);
  assert.deepEqual(client.calls.update, []);
});

// Fix round 2, N3: "synced" only when the backend says it applied the client secret.
test('an older backend that ignored the secret on PATCH: a warning, not "synced"', async () => {
  const client = fakeClient({ list: [{ id: 'wh-1', url: URL_ }], oldBackend: true });
  const warned = [];
  const r = await syncAgentWebhook(client, { url: URL_, secret: SECRET, label: 'agent-1', warn: (m) => warned.push(m) });
  assert.deepEqual(r, { action: 'backend-too-old', id: 'wh-1' });
  assert.equal(warned.length, 1);
  assert.match(warned[0], /WARNING agent-1/);
  assert.match(warned[0], /older than/);
  assert.match(warned[0], /401/);
});

test('an older backend that ignored the secret on POST: a warning, not "registered"', async () => {
  const client = fakeClient({ list: [], oldBackend: true });
  const warned = [];
  const r = await syncAgentWebhook(client, { url: URL_, secret: SECRET, label: 'agent-1', warn: (m) => warned.push(m) });
  assert.deepEqual(r, { action: 'backend-too-old', id: 'wh-new' });
  assert.equal(warned.length, 1);
  assert.match(warned[0], /older than/);
});

test('a failed PATCH is a loud warning, not a throw', async () => {
  const client = fakeClient({ list: [{ id: 'wh-1', url: URL_ }], updateError: new Error('HTTP 500') });
  const warned = [];
  const r = await syncAgentWebhook(client, { url: URL_, secret: SECRET, label: 'agent-1', warn: (m) => warned.push(m) });
  assert.equal(r.action, 'sync-failed');
  assert.equal(r.error, 'HTTP 500');
  assert.equal(warned.length, 1);
  assert.match(warned[0], /WARNING agent-1/);
  assert.match(warned[0], /HTTP 500/);
  assert.match(warned[0], /degraded to poll/);
});

test('a listed hook with no id warns instead of throwing', async () => {
  const client = fakeClient({ list: [{ url: URL_ }] });
  const warned = [];
  const r = await syncAgentWebhook(client, { url: URL_, secret: SECRET, warn: (m) => warned.push(m) });
  assert.equal(r.action, 'sync-failed');
  assert.equal(client.calls.update.length, 0);
  assert.equal(warned.length, 1);
});

test('the default warning goes to console.warn', async () => {
  const client = fakeClient({ list: [{ id: 'wh-1', url: URL_ }], updateError: new Error('nope') });
  const orig = console.warn;
  const seen = [];
  console.warn = (m) => seen.push(m);
  try {
    await syncAgentWebhook(client, { url: URL_, secret: SECRET, label: 'agent-1' });
  } finally {
    console.warn = orig;
  }
  assert.equal(seen.length, 1);
  assert.match(seen[0], /WARNING agent-1/);
});

// The secret the dispatcher PATCHes is the one its verifier checks: a body J41
// signs with it (timestamped HMAC over "<ts>.<raw body>") verifies, and one
// signed with any other secret does not.
test('a delivery signed with the PATCHed secret passes the dispatcher verifier', () => {
  const raw = Buffer.from(JSON.stringify({ id: 'evt-1', event: 'job.completed', data: {} }));
  const ts = String(Math.floor(Date.now() / 1000));
  const sign = (secret) => `sha256=${crypto.createHmac('sha256', secret).update(`${ts}.${raw}`).digest('hex')}`;
  const headers = (secret) => ({ 'x-webhook-timestamp': ts, 'x-webhook-signature-timestamped': sign(secret) });
  assert.equal(verifyInboundWebhook(raw, headers(SECRET), SECRET, { requireTimestamped: true }), true);
  assert.equal(verifyInboundWebhook(raw, headers('cd'.repeat(32)), SECRET, { requireTimestamped: true }), false);
});

// Wiring: webhook mode calls this module for each agent; the old
// "exists, do nothing" branch is gone.
test('cli.js webhook mode syncs each agent hook through syncAgentWebhook', () => {
  const cli = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
  assert.match(cli, /require\('\.\/webhook-register(\.js)?'\)/);
  assert.match(cli, /await syncAgentWebhook\(agent\.client, \{ url: agentWebhookUrl, secret: whConfig\.secret, label: agentInfo\.id \}\)/);
  assert.doesNotMatch(cli, /webhook exists \(\$\{found\.status\}\)/);
  // "secret synced" is printed only for the synced action.
  assert.match(cli, /else if \(sync\.action === 'synced'\) console\.log\(`[^`]*secret synced/);
});
