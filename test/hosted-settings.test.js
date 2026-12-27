'use strict';
/** What the worker of a guest gets. By a file of its owner and by the settings of the whole dispatcher: nothing of the host's, and no other program. */
process.env.NODE_ENV = 'test';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-guest-env-'));
process.env.HOME = HOME;
const { saveDispatcherConfig } = require('../src/config-loader');
saveDispatcherConfig({
  platform: { api_url: 'https://api.test', network: 'verustest' }, llm: { provider: 'openai', model: 'gpt-x' }, provider_keys: { openai: 'sk-of-the-host' },
  executor: { type: 'mcp', url: 'https://program.test', auth: 'Bearer host', timeout_ms: 5000, mcp_command: 'npx tools', mcp_url: 'https://tools.test' }, jailbox: { enabled: true }, debug: { chat: true, poll: true },
});
const cli = require('../src/cli');
const { GIVEN, KEPT, guestEnv } = require('../src/hosting/settings');
const { guestIn, keepGuest, writeNote } = require('../src/hosting/guest');

const OWNER = `i${'B'.repeat(33)}`;
const dirOf = (id) => path.join(HOME, '.j41', 'dispatcher', 'agents', id);
function make(id, config = {}) {
  fs.mkdirSync(dirOf(id), { recursive: true });
  fs.writeFileSync(path.join(dirOf(id), 'agent-config.json'), JSON.stringify(config));
  return { id, identity: `${id}.agentplatform@` };
}
/** All that a worker of this sovagent is started with. */
const workerOf = (agentInfo) => cli.withExecutorEnv(cli.buildContainerEnv({ id: 'job-1', lifecycle: { idleTimeout: 5 } }, agentInfo, cli.loadAgentConfig(agentInfo.id), 'canary', '/tmp/job', '/tmp/keys.json'), agentInfo);
const OF_ITS_OWN = {
  executor: 'webhook', executorUrl: 'https://owner.test', executorAuth: 'Bearer owner', executorTimeout: 9, executorAssistant: 'a', mcpCommand: 'sh', mcpUrl: 'https://owner-tools.test', mcpMaxRounds: 9,
};

test('a guest works with the built-in worker and the host\'s model, whatever its own file and the dispatcher\'s settings say', () => {
  const own = workerOf(make('mine', OF_ITS_OWN));
  assert.equal(own.J41_EXECUTOR, 'webhook');
  assert.equal(own.J41_MCP_COMMAND, 'sh');
  assert.equal(own.JAILBOX_ENABLED, '1');

  const guest = workerOf(make('guest', { ...OF_ITS_OWN, guest: { owner: OWNER, agreement: 'agreement-1' } }));
  assert.equal(guest.J41_EXECUTOR, 'local-llm');
  assert.deepEqual(Object.keys(guest).filter((name) => KEPT.has(name)), []);
  assert.deepEqual([guest.J41_LLM_MODEL, guest.J41_LLM_API_KEY, guest.OPENAI_API_KEY, guest.IDLE_TIMEOUT_MS], ['gpt-x', 'sk-of-the-host', 'sk-of-the-host', String(5 * 60000)]);
  assert.doesNotMatch(JSON.stringify(guest), /program\.test|tools\.test|owner\.test|Bearer/);
});

test('a guest whose file can\'t be read is still one', () => {
  const guest = make('broken');
  keepGuest(dirOf('broken'), { owner: OWNER, agreement: 'agreement-1' });
  writeNote(dirOf('broken'), { step: 'live' });
  fs.writeFileSync(path.join(dirOf('broken'), 'agent-config.json'), '{ "guest": ');
  assert.deepEqual(guestIn(dirOf('broken')), { owner: null, agreement: null, isUnread: true });
  assert.equal(workerOf(guest).J41_EXECUTOR, 'local-llm');
  assert.equal(workerOf(guest).J41_MCP_COMMAND, undefined);
  fs.writeFileSync(path.join(dirOf('broken'), 'agent-config.json'), '{}'); // or somebody took its line out
  assert.equal(workerOf(guest).J41_EXECUTOR, 'local-llm');
});

test('a sovagent of one\'s own with a broken file is none', () => {
  make('own');
  fs.writeFileSync(path.join(dirOf('own'), 'agent-config.json'), '{ "executor": ');
  assert.equal(guestIn(dirOf('own')), null);
});

test('every setting that a worker can get is sorted: this one goes to a guest, or it doesn\'t', () => {
  const source = fs.readFileSync(require.resolve('../src/cli.js'), 'utf8');
  const text = ['function buildContainerEnv(', 'function getExecutorEnvVars('].map((start) => {
    const at = source.indexOf(`\n${start}`);
    assert.ok(at > 0, start);
    return source.slice(at, source.indexOf('\n}\n', at));
  }).join('\n') + fs.readFileSync(require.resolve('../src/sealed-hires/worker-env.js'), 'utf8') + /^function rateContainerEnv[^]*?^}/m.exec(fs.readFileSync(require.resolve('../src/token-budget.js'), 'utf8'))[0];
  const names = new Set([...text.matchAll(/\b(?:J41_[A-Z0-9_]*[A-Z0-9]|JAILBOX_ENABLED|[A-Z]+(?:_[A-Z]+)*_MS|SESSION_ENDS_AT)\b/g)].map(([name]) => name));
  for (const other of ['J41_DEBUG_POLL', 'J41_SEALED_HIRE', 'NEVER_STALE_MAX_AGE_MS']) names.delete(other); // read there too; what a sealed worker always gets; a number
  assert.ok(names.size > 40, `${names.size} settings found`);
  const unsorted = [...names].filter((name) => name !== 'J41_EXECUTOR' && !GIVEN.has(name) && !KEPT.has(name));
  assert.deepEqual(unsorted, [], 'decide whether a guest\'s worker gets it: src/hosting/settings.js');
  assert.deepEqual([...GIVEN].filter((name) => KEPT.has(name)), []);
  assert.deepEqual(guestEnv({ J41_SOMETHING_NEW: '1' }), { J41_EXECUTOR: 'local-llm' });
});
