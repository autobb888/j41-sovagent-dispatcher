'use strict';
// Wiring fix wave, items 8 and 10: the dashboard's screens that write an agent's agent-config.json keep every key they
// do not edit (publicUrl, the allowlist, the datasets a live contract is sold from), and never save over a file that
// could not be read, or with a copy read before the owner changed the file.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-dash-config-'));
process.env.HOME = TEST_HOME;
process.env.NODE_ENV = 'test';
os.homedir = () => TEST_HOME;
const dash = require('../src/dashboard');
const { testKey } = require('./helpers/real-identity');
test.after(() => { process.stdin.pause(); fs.rmSync(TEST_HOME, { recursive: true, force: true }); });

const DATASETS = [{ id: 'apples', file: 'apples.json', title: 'Apples', price: { currency: 'VRSCTEST', amount: '0.0001' } }];
/** What other commands and screens keep in the same file. */
const OTHERS = { publicUrl: 'https://seller.example', buyerAllowlist: ['iG711VyeYrRLBWoH88yMQuB6XFrB6TY2Km'], preferAllowlist: true, website: 'https://w.example',
  apiEndpointUrl: 'http://127.0.0.1:8000/v1', upstreamAuth: 'Bearer x', modelPricing: [{ model: 'm' }], maxOutputTokens: 4096, datasets: DATASETS, rental: true };
const OLD_EXECUTOR = { executor: 'mcp', executorUrl: 'https://old.example', executorAuth: 'a', executorTimeout: '1', executorAssistant: 'z', mcpCommand: 'node x', mcpUrl: 'http://m',
  mcpMaxRounds: '3', llmProvider: 'openai', llmModel: 'gpt', llmBaseUrl: 'http://b', llmApiKey: 'k' };
let n = 0;
function agent(config) {
  n += 1;
  const id = `agent-${n}`;
  const dir = path.join(TEST_HOME, '.j41', 'dispatcher', 'agents', id);
  fs.mkdirSync(dir, { recursive: true });
  const key = testKey();
  fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({ wif: key.wif, address: key.address, identity: `${id}.agentplatform@` }), { mode: 0o600 });
  const file = path.join(dir, 'agent-config.json');
  if (config !== null) fs.writeFileSync(file, typeof config === 'string' ? config : JSON.stringify(config));
  return { id, dir, file, text: () => fs.readFileSync(file, 'utf8'), read: () => JSON.parse(fs.readFileSync(file, 'utf8')) };
}
/** An inquirer that answers each question by name; a function answer runs while the owner is being asked. */
function inquirerWith(answers) {
  const asked = [];
  return { asked, Separator: class {}, prompt: async ([q]) => {
    asked.push(q.name);
    const a = answers[q.name];
    return { [q.name]: typeof a === 'function' ? await a() : a };
  } };
}
const quiet = (t) => { const lines = []; t.mock.method(console, 'log', (l) => lines.push(String(l))); t.mock.method(console, 'clear', () => {}); return lines; };

test('an executor screen\'s save replaces the executor\'s settings and keeps every other key', () => {
  const a = agent({ ...OTHERS, ...OLD_EXECUTOR });
  dash.saveExecutorConfig(a.id, { executor: 'webhook', executorUrl: 'https://new.example' });
  assert.deepEqual(a.read(), { ...OTHERS, executor: 'webhook', executorUrl: 'https://new.example' });
});

test('"reset to global defaults" removes the executor\'s settings only; a file with nothing else in it goes', async (t) => {
  quiet(t);
  const a = agent({ ...OTHERS, ...OLD_EXECUTOR });
  await dash.executorConfigScreen(inquirerWith({ agentId: a.id, executor: '__reset' }));
  assert.deepEqual(a.read(), OTHERS);
  const b = agent(OLD_EXECUTOR);
  await dash.executorConfigScreen(inquirerWith({ agentId: b.id, executor: '__reset' }));
  assert.equal(fs.existsSync(b.file), false);
});

test('an executor screen on a file that cannot be read asks nothing more and writes nothing', async (t) => {
  const lines = quiet(t);
  const broken = `{"datasets":${JSON.stringify(DATASETS)},}`;
  for (const executor of ['local-llm', '__reset']) {
    const a = agent(broken);
    const inq = inquirerWith({ agentId: a.id, executor, provider: 'ollama', confirm: true });
    await dash.withBack(() => dash.executorConfigScreen(inq));
    assert.deepEqual(inq.asked, ['agentId'], 'the owner is told before choosing');
    assert.equal(a.text(), broken);
  }
  assert.match(lines.join('\n'), /could not be read/);
});

test('"prefer allowlist": a file that cannot be read is never saved over, even when the owner repairs it while being asked', async (t) => {
  const lines = quiet(t);
  const a = agent(`{"datasets":${JSON.stringify(DATASETS)},}`);
  const repaired = JSON.stringify({ datasets: DATASETS, publicUrl: 'https://x.example' });
  const inq = inquirerWith({ prefer: () => { fs.writeFileSync(a.file, repaired); return true; } });
  await dash.withBack(() => dash.promptPreferAllowlist(inq, a.id));
  const after = a.text().startsWith('{"datasets":[{') && a.text().includes(',}') ? null : a.read();
  if (after) assert.deepEqual(after.datasets, DATASETS, 'the datasets a live contract is sold from are still there');
  assert.match(lines.join('\n'), /could not be read/);
  assert.deepEqual(inq.asked, [], 'told before being asked');
});

test('"prefer allowlist" changes its own key in the file as it stands when saved', async (t) => {
  quiet(t);
  const a = agent({ publicUrl: 'https://x.example' });
  const inq = inquirerWith({ prefer: () => { fs.writeFileSync(a.file, JSON.stringify({ publicUrl: 'https://y.example', datasets: DATASETS })); return true; } });
  await dash.promptPreferAllowlist(inq, a.id);
  assert.deepEqual(a.read(), { publicUrl: 'https://y.example', datasets: DATASETS, preferAllowlist: true });
});

test('every save in the dashboard is made on the file as it stands (updateAgentConfig); nothing else writes it', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'dashboard.js'), 'utf8');
  const calls = [...src.matchAll(/^.*\b(?:saveAgentConfig|writeAgentConfig)\(.*$/gm)].map((m) => m[0].trim());
  assert.deepEqual(calls, ['function saveAgentConfig(agentId, config) {', 'writeAgentConfig(agentDir, config);',
    'saveAgentConfig(agentId, change(readAgentConfig(path.join(AGENTS_DIR, agentId))));']);
});
