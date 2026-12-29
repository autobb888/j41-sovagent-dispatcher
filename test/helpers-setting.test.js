'use strict';
/** Which wallet pays a sovagent's helpers (src/helpers/setting.js), and that Junction41 hears of helpers only from a sovagent that has one. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-helpers-setting-'));
process.env.HOME = HOME;
process.env.NODE_ENV = 'test';
process.env.J41_ALLOW_INSECURE = '1';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { READS } = require('../src/app-id');
const { invalidateConfigCache } = require('../src/config-loader');
const { purseOf, readsOf, setWallet, walletOf } = require('../src/helpers/setting');
const { createDoor } = require('../src/signer');
const { newAgent } = require('../src/signer/session');
const { getAgentSession } = require('../src/cli.js');
const { testKey } = require('./helpers/real-identity');

after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const OWNER = 'iC6bdkugcFbRuPXFsFcK3utr7custBw52i';
const agentsDir = path.join(HOME, 'agents');
let made = 0;
function sovagent(config = null, keys = {}) {
  const id = `agent-${made += 1}`;
  const dir = path.join(agentsDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({ ...testKey(), identity: `${id}.agentplatform@`, iAddress: 'iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D', network: 'verustest', ...keys }), { mode: 0o600 });
  if (config) fs.writeFileSync(path.join(dir, 'agent-config.json'), typeof config === 'string' ? config : JSON.stringify(config));
  return { id, dir, config: () => JSON.parse(fs.readFileSync(path.join(dir, 'agent-config.json'), 'utf8')) };
}

test('a sovagent has the wallet that its owner names, and nothing else is one', () => {
  const a = sovagent({ executor: 'local-llm' });
  assert.equal(walletOf(a.dir), null);
  setWallet(a.dir, 'purse');
  assert.deepEqual([walletOf(a.dir), a.config()], ['purse', { executor: 'local-llm', helpers: { wallet: 'purse' } }]);
  setWallet(a.dir, null);
  assert.deepEqual([walletOf(a.dir), a.config()], [null, { executor: 'local-llm' }]);
  for (const helpers of [true, 'purse', {}, { wallet: '' }, { wallet: '../purse' }, { wallet: ['purse'] }, null]) assert.equal(walletOf(sovagent({ helpers }).dir), null, JSON.stringify(helpers));
  assert.equal(walletOf(sovagent('{ "helpers": { "wallet": "purse" }, }').dir), null, 'a file that can\'t be read allows nothing');
});

const purse = (keys = {}, config = null) => sovagent(config, { role: 'buyer', ...keys });

test('who pays is a VerusID that lies here with its key and only buys. Without one no buyer is asked about helpers', () => {
  const says = (wallet) => { const a = sovagent({ executor: 'local-llm', helpers: { wallet } }); return [purseOf(a.dir), readsOf(a.dir).includes('helpers-1')]; };
  const its = purse();
  assert.deepEqual(says(its.id), [its.id, true]);
  for (const [why, id] of [
    ['it was never here', 'nobody-here'], ['it sells', purse({ role: undefined }).id], ['it has no VerusID yet', purse({ iAddress: null }).id], ['its key isn\'t here', purse({ wif: undefined }).id],
    ['somebody else owns it', purse({}, { guest: { owner: OWNER, agreement: 'agreement-1' } }).id],
  ]) assert.deepEqual(says(id), [null, false], why);
  const a = sovagent({ helpers: { wallet: its.id } });
  fs.rmSync(its.dir, { recursive: true });
  assert.deepEqual([walletOf(a.dir), purseOf(a.dir), readsOf(a.dir).includes('helpers-1')], [its.id, null, false], 'it was taken away');
});

test('one whose work is done by a program that gets no tools has none, whoever says which program that is', (t) => {
  for (const executor of ['webhook', 'crewai', 'n8n', 'mcp', 'langgraph', 'a2a']) assert.equal(walletOf(sovagent({ executor, helpers: { wallet: 'purse' } }).dir), null, executor);
  const { id } = purse();
  const its = sovagent({ helpers: { wallet: id } });
  assert.deepEqual([walletOf(its.dir), readsOf(its.dir).includes('helpers-1')], [id, true]);
  process.env.J41_EXECUTOR = 'webhook'; // for all that say nothing themselves
  invalidateConfigCache();
  t.after(() => { delete process.env.J41_EXECUTOR; invalidateConfigCache(); });
  assert.deepEqual([walletOf(its.dir), readsOf(its.dir).includes('helpers-1'), walletOf(sovagent({ executor: 'local-llm', helpers: { wallet: 'purse' } }).dir)], [null, false, 'purse']);
});

test('one that somebody runs for its owner has none, also when its file names one', () => {
  assert.equal(walletOf(sovagent({ helpers: { wallet: 'purse' }, guest: { owner: OWNER, agreement: 'agreement-1' } }).dir), null);
  assert.equal(walletOf(sovagent({ helpers: { wallet: 'purse' }, guest: { owner: 'nobody' } }).dir), null, 'nor where that can\'t be said');
});

test('Junction41 hears the word for helpers only from a sovagent that has a wallet, and each has a word of its own', () => {
  const [a, b] = [sovagent(), sovagent()];
  setWallet(a.dir, purse().id);
  assert.deepEqual([readsOf(a.dir), readsOf(b.dir)], [[...READS, 'helpers-1'], READS]);
  const door = createDoor({ agentsDir, network: 'verustest', config: { signing: { mode: 'light' } } });
  const session = (id) => newAgent(door.key(id), { apiUrl: 'http://127.0.0.1:1' });
  assert.deepEqual([[...session(a.id).client.reads], [...session(b.id).client.reads]], [[...READS, 'helpers-1'], [...READS]]);
  assert.deepEqual([...newAgent(null, { apiUrl: 'http://127.0.0.1:1', network: 'verustest' }).client.reads], [...READS], 'without a key it only reads what is public');
});

test('the running dispatcher signs in anew once the wallet was set or taken away, and not before', async () => {
  const a = sovagent();
  const key = createDoor({ agentsDir, network: 'verustest', config: { signing: { mode: 'light' } } }).key(a.id);
  const agentInfo = { id: a.id, key, identity: `${a.id}.agentplatform@`, iAddress: 'iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D' };
  const old = newAgent(key, { apiUrl: 'http://127.0.0.1:1' });
  const state = { agentSessions: new Map([[a.id, { agent: old, authedAt: Date.now() }]]) };
  assert.equal(await getAgentSession(state, agentInfo), old);
  setWallet(a.dir, purse().id);
  await assert.rejects(() => getAgentSession(state, agentInfo), (e) => e.code !== 'ERR_ASSERTION', 'it signs in, and nobody answers here');
  setWallet(a.dir, null);
  assert.equal(await getAgentSession(state, agentInfo), old);
});
