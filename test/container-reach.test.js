'use strict';
process.env.NODE_ENV = 'test';
process.env.J41_MCP_COMMAND = '/opt/j41-no-such-program';
/** What works as a plain process and can't in the container: found before a hire is accepted. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { whyNotInContainer, whyNotSealed } = require('../src/container-reach.js');
process.env.J41_HIRE_TOKENS = '1000'; // the offer of the hire below names a number
const { requestBudgetExtension } = require('../src/job-agent.js');
const { readNetworkMode, containerDns } = require('../src/container-network.js');

const llm = (url) => ({ J41_EXECUTOR: 'local-llm', J41_LLM_BASE_URL: url });

test('a model on this computer itself is out of a container\'s reach', () => {
  for (const url of ['http://localhost:11434/v1', 'http://127.0.0.1:1234/v1', 'http://127.1.2.3/v1', 'http://[::1]:8000/v1', 'http://0.0.0.0:8000/v1', 'http://ollama.localhost/v1']) {
    assert.match(whyNotInContainer(llm(url)), /J41_LLM_BASE_URL|model/, url);
  }
  for (const url of ['https://api.openai.com/v1', 'https://localhost.example.com/v1', '', undefined, 'not a url']) assert.equal(whyNotInContainer(llm(url)), null, String(url));
});

test('only what the executor uses counts', () => {
  assert.equal(whyNotInContainer({ ...llm('https://api.openai.com/v1'), J41_EXECUTOR_URL: 'http://localhost:1' }), null);
  assert.match(whyNotInContainer({ J41_EXECUTOR: 'webhook', J41_EXECUTOR_URL: 'http://localhost:1' }), /executor/);
  assert.equal(whyNotInContainer({ J41_EXECUTOR: 'webhook', J41_EXECUTOR_URL: 'https://x.example', J41_LLM_BASE_URL: 'http://localhost:1' }), null);
  assert.match(whyNotInContainer({ J41_EXECUTOR: 'mcp', J41_MCP_URL: 'http://localhost:1' }), /MCP/);
  assert.match(whyNotInContainer({ J41_EXECUTOR: 'mcp', J41_MCP_COMMAND: 'npx -y some-server' }), /command/);
  assert.match(whyNotInContainer({ J41_EXECUTOR: 'mcp', J41_MCP_URL: 'https://x.example', J41_LLM_BASE_URL: 'http://localhost:1' }), /model/);
});

test('a model or a program that is called through Junction41 serves no hire: it could read the words of a sealed one', () => {
  const at = (more) => whyNotSealed({ J41_API_URL: 'https://api.junction41.io', ...more });
  const through = ['https://api.junction41.io/v1/proxy/iSeller/v1', 'https://api.junction41.io/other', 'https://elsewhere.example/v1/proxy/iSeller/v1'];
  for (const url of through) {
    assert.match(at(llm(url)), /its model is called through Junction41 .*could read the buyers' words.*j41-dispatcher access/, url);
    assert.match(at({ J41_EXECUTOR: 'webhook', J41_EXECUTOR_URL: url }), /its executor is called/, url);
    assert.match(at({ J41_EXECUTOR: 'mcp', J41_MCP_URL: url }), /its MCP server is called/, url);
    assert.match(at({ J41_EXECUTOR: 'mcp', J41_MCP_COMMAND: 'node /app/x.js', J41_LLM_BASE_URL: url }), /its model is called/, url);
    assert.equal(at({ ...llm('https://api.openai.com/v1'), J41_EXECUTOR_URL: url, J41_MCP_URL: url }), null, 'what isn\'t used doesn\'t count');
  }
  for (const url of ['https://seller.example/j41/proxy/v1', 'https://api.openai.com/v1', 'http://localhost:11434/v1', '', undefined, 'not a url']) assert.equal(at(llm(url)), null, String(url));
});

test('a worker in a container asks for more budget on the rail that ends in tokens', async () => {
  const asked = [];
  const agent = {
    client: { async getJob() { return { status: 'in_progress' }; } },
    async requestMore(...a) { asked.push(a); return { id: 'e' }; },
    async requestBudget() { throw new Error('the other rail gives no tokens'); },
  };
  process.env.J41_LLM_MODEL = 'gpt-4o-mini';
  process.env.J41_VRSC_USD_RATE = '2'; process.env.J41_VRSC_USD_RATE_AT = String(Date.now());
  const executor = {};
  await requestBudgetExtension({ id: 'job-1', status: 'in_progress', currency: 'VRSCTEST' }, agent, executor,
    { totalTokens: 900, promptTokens: 400, completionTokens: 500, llmCalls: 3 }, 1000);
  assert.equal(asked.length, 1);
  const [jobId, { what, amount, reason, estimatedTokens: tokens }] = asked[0];
  assert.equal(what, 'time');
  assert.equal(jobId, 'job-1');
  assert.ok(amount > 0);
  assert.match(reason, /Token budget at 90%/);
  assert.equal(tokens, 500);
  assert.equal(executor._extensionRequested, true);
});

test('no answer from docker is not the same as no such network', () => {
  const failing = (stderr, more) => () => { throw Object.assign(new Error('failed'), { stderr, ...more }); };
  assert.equal(readNetworkMode({ inspect: () => {}, env: {} }), 'j41-isolated');
  assert.equal(readNetworkMode({ inspect: failing('Error response from daemon: network j41-isolated not found'), env: {} }), 'bridge');
  assert.equal(readNetworkMode({ inspect: failing('Error: No such network: j41-isolated'), env: {} }), 'bridge');
  assert.throws(() => readNetworkMode({ inspect: failing('', { code: 'ETIMEDOUT' }), env: {} }), /docker/i);
  assert.equal(readNetworkMode({ inspect: failing('', { code: 'ETIMEDOUT' }), env: { J41_FORCE_BRIDGE: '1' } }), 'bridge');
});

test('on the bridge a container looks names up in a way that the stock profile lets through', () => {
  assert.deepEqual(containerDns('bridge'), { DnsOptions: ['single-request'] });
  assert.deepEqual(containerDns('j41-isolated'), { Dns: ['0.0.0.0'] });
});

test('start: a model at localhost isn\'t live and isn\'t on offer, and it says why; the other sovagent is', async (t) => {
  const { runStart } = require('./helpers/dispatcher-harness');
  const agents = ['agent-1', 'agent-2'].map((id) => ({ id, identity: `${id}@`, iAddress: `i${id}`, chainStatus: 'active', platformStatus: 'active' }));
  for (const a of agents) a.files = { 'profile.json': { profile: { name: 'x' }, services: [{ name: 'Translate' }] } }; // whoever sells nothing needs no model
  agents[0].files['agent-config.json'] = { llmProvider: 'ollama', llmBaseUrl: 'http://localhost:11434/v1', llmModel: 'x' };
  const r = await runStart({ agents });
  t.after(() => r.teardown());
  const said = r.output.join('\n');
  const list = said.slice(said.indexOf('Ready agents: '), said.indexOf('Starting job listener'));
  assert.match(list, /^Ready agents: 1\n[^]*agent-2/);
  assert.doesNotMatch(list, /agent-1/);
  assert.match(said, /agent-1: its model \(http:\/\/localhost:11434\) is on this computer itself\. That isn't possible yet[^]*https address\. Until then it takes no hires and isn't on offer/);
  assert.match(said, /agent-1: left off/);
  assert.match(said, /Buyers' orders to agent-2: it can't be hired now, because every hire is sealed and it takes none yet\. What to do says j41-dispatcher doctor\./);
  assert.doesNotMatch(said, /Buyers' orders to agent-1/);
});

test('an MCP program that isn\'t there is an error of the connection, not the end of the worker', async () => {
  const { MCPExecutor } = require('../src/executors/mcp.js');
  await assert.rejects(new MCPExecutor()._connectStdio(), /couldn't be started/);
});

test('the dispatcher looks at what the worker of this sovagent would get: what is out of reach only with containers, what Junction41 could read always', (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { execFileSync } = require('node:child_process');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-reach-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, '.j41', 'dispatcher', 'agents', 'agent-1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent-config.json'), JSON.stringify({ llmProvider: 'ollama', llmModel: 'x' }));
  const ask = (runtime) => {
    fs.writeFileSync(path.join(home, '.j41', 'dispatcher', 'config.json'), JSON.stringify({ runtime }));
    return execFileSync(process.execPath, ['-e', `const { whyNoContainer } = require(${JSON.stringify(path.join(__dirname, '../src/cli.js'))});
      console.log('=' + JSON.stringify([{ id: 'agent-1' }, { id: 'agent-1', kind: 'data' }].map(whyNoContainer))); process.exit(0);`],
    { env: { PATH: process.env.PATH, HOME: home, NODE_ENV: 'test' }, stdio: ['ignore', 'pipe', 'pipe'] }).toString().split('\n').find((l) => l.startsWith('=')).slice(1);
  };
  const [labour, data] = JSON.parse(ask('docker'));
  assert.match(labour, /http:\/\/localhost:11434/);
  assert.equal(data, null);
  assert.deepEqual(JSON.parse(ask('local')), [null, null]);
  fs.writeFileSync(path.join(dir, 'agent-config.json'), JSON.stringify({ llmProvider: 'custom', llmModel: 'x', llmBaseUrl: 'https://any.example/v1/proxy/iSeller/v1' }));
  for (const runtime of ['docker', 'local']) {
    const [work, sold] = JSON.parse(ask(runtime));
    assert.match(work, /called through Junction41/, runtime);
    assert.equal(sold, null);
  }
});
