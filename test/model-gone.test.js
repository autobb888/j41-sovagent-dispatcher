'use strict';
/**
 * 2.40.1, finding 3: a sovagent whose model was retired (HTTP 410) stayed on offer, `hire=✅`. A clear no from the model
 * takes it off; no answer at all doesn't.
 */
process.env.NODE_ENV = 'test';
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gone-'));
fs.mkdirSync(path.join(process.env.HOME, '.j41', 'dispatcher'), { recursive: true });
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { probeLLM } = require('../src/llm-health.js');
const { modelVerdict, createModelWatch, modelOf, modelEnds, modelEndsText, RECHECK_GONE_MS, RECHECK_OK_MS } = require('../src/model-check.js');
const { buildAgents } = require('../src/control.js');

const answer = (status, body = status === 200 ? '{"choices":[{"message":{"content":"hi"}}]}' : '') => async () => ({ ok: status < 400, status, text: async () => body });
const verdict = async (fetchImpl, more) => modelVerdict(await probeLLM({ baseUrl: 'https://m/v1', model: 'x', apiKey: 'k', ...more }, { fetchImpl, timeoutMs: 50 }));

test('what is a clear no, and what isn\'t', async () => {
  assert.equal((await verdict(answer(200))).is, 'ok');
  for (const status of [401, 403, 404, 410]) assert.equal((await verdict(answer(status))).is, 'gone', String(status));
  assert.equal((await verdict(answer(400, '{"error":{"message":"The model `x` has been decommissioned","code":"model_decommissioned"}}'))).is, 'gone');
  assert.equal((await verdict(answer(400, '{"error":{"message":"x is not a valid model ID"}}'))).is, 'gone');
  assert.equal((await verdict(answer(400, '{"error":{"message":"max_tokens must be at least 16 for this model"}}'))).is, 'unsure');
  for (const status of [402, 408, 429, 500, 502, 503]) assert.equal((await verdict(answer(status))).is, 'unsure', String(status));
  assert.equal((await verdict(async () => { throw new Error('fetch failed'); })).is, 'unsure');
  assert.equal((await verdict((_u, o) => new Promise((_r, no) => { o.signal.addEventListener('abort', () => no(new Error('aborted'))); }))).is, 'unsure');
  const gone = await verdict(answer(410, '{"detail":"The model reached its end of life on 2026-11-16"}'));
  assert.match(gone.why, /410/);
  assert.match(gone.why, /end of life/);
  assert.match((await verdict(answer(401))).why, /key/);
  // In the words of Google, xAI and Mistral, whose pages say 400 for these.
  for (const said of ['API key not valid. Please pass a valid API key.', 'An incorrect API key was supplied', 'Incorrect API key provided: k. You can obtain one']) {
    assert.deepEqual([(await verdict(answer(400, said))).is, (await verdict(answer(400, said))).key], ['gone', true], said);
  }
  assert.equal((await verdict(answer(400, '{"message":"Invalid model: x","type":"invalid_model","code":"1500"}'))).key, undefined);
  assert.equal((await verdict(answer(400, '{"message":"Invalid model: x","type":"invalid_request","code":"1500"}'))).is, 'gone');
});

test('what a model refuses for good is a clear no, in its own words', async () => {
  const no = (message, param) => answer(400, JSON.stringify({ error: { message, param } }));
  const tools = await verdict(no('This model does not support tools', null), { tools: true });
  assert.deepEqual([tools.is, tools.tools], ['gone', true]);
  assert.match(tools.why, /can't use tools, HTTP 400/);
  const larger = await verdict(no('Function tools with reasoning_effort are not supported for gpt-6.1-terra in /v1/chat/completions. Please use /v1/responses instead.', 'reasoning_effort'), { tools: true });
  assert.match(larger.why, /can't use tools/);
  assert.match((await verdict(answer(404, '{"error":{"message":"No endpoints found that support tool use"}}'), { tools: true })).why, /can't use tools/);
  const calls = await verdict(no('Invalid input', 'messages'));
  assert.equal(calls.is, 'gone');
  assert.match(calls.why, /doesn't take the calls of this version/);
  assert.equal((await verdict(no('Your balance is used up', null))).is, 'unsure', 'a refusal that names nothing can pass');
});

function rig(agents = [{ id: 'labour-1' }]) {
  const r = { now: 0, answers: {}, probes: [], off: [], on: [], lines: [] };
  r.models = Object.fromEntries(agents.map((a) => [a.id, { baseUrl: 'https://m/v1', model: 'old', apiKey: 'k' }]));
  r.state = { agents, modelGone: new Map() };
  r.watch = createModelWatch({
    state: r.state,
    modelOfAgent: (a) => r.models[a.id],
    probe: async (m) => { r.probes.push(m.model); const v = r.answers[m.model] ?? 200; return { ok: v === 200, status: v || null, error: v ? `http ${v}` : 'timeout', detail: '' }; },
    takeOff: async (a) => { r.off.push(a.id); },
    putBack: async (a) => { r.on.push(a.id); },
    now: () => r.now, log: (l) => r.lines.push(l),
  });
  return r;
}

test('two sovagents with the same model: one tiny request, both are held', async () => {
  const r = rig([{ id: 'labour-1' }, { id: 'labour-2' }]);
  r.answers.old = 410;
  await r.watch.checkAll();
  assert.deepEqual(r.probes, ['old']);
  assert.deepEqual([...r.state.modelGone.keys()], ['labour-1', 'labour-2']);
  assert.deepEqual(r.off, ['labour-1', 'labour-2']);
  const said = r.lines.join('\n');
  assert.match(said, /labour-1.*old/);
  assert.match(said, /takes no hires/);
  assert.match(said, /dashboard/, 'and what to do');
});

test('a model that answers is asked once; another model is asked at the next look', async () => {
  const r = rig();
  await r.watch.checkAll();
  await r.watch.check(r.state.agents[0]);
  assert.deepEqual(r.probes, ['old']);
  r.models['labour-1'] = { baseUrl: 'https://m/v1', model: 'retired', apiKey: 'k' };
  r.answers.retired = 404;
  await r.watch.check(r.state.agents[0]);
  assert.deepEqual(r.probes, ['old', 'retired']);
  assert.deepEqual(r.off, ['labour-1']);
  r.models['labour-1'] = { baseUrl: 'https://m/v1', model: 'new', apiKey: 'k' };
  await r.watch.check(r.state.agents[0]);
  assert.deepEqual(r.on, ['labour-1'], 'it is offered again without a restart');
  assert.equal(r.state.modelGone.size, 0);
});

test('a model that is gone is asked again after a while, not at every look', async () => {
  const r = rig();
  r.answers.old = 403;
  await r.watch.checkAll();
  await r.watch.check(r.state.agents[0]);
  assert.equal(r.probes.length, 1);
  r.now += RECHECK_GONE_MS;
  r.answers.old = 503;
  await r.watch.check(r.state.agents[0]);
  assert.equal(r.probes.length, 2);
  assert.deepEqual(r.on, [], 'no answer is no yes');
  r.now += RECHECK_GONE_MS;
  r.answers.old = 200;
  await r.watch.check(r.state.agents[0]);
  assert.deepEqual(r.on, ['labour-1']);
});

test('a model that ends while the dispatcher runs is off after the next look, without a hire; ten sovagents with the same one cost one request', async () => {
  const agents = Array.from({ length: 10 }, (_, i) => ({ id: `labour-${i}` }));
  const r = rig(agents);
  const look = async () => { for (const a of agents) await r.watch.check(a); };
  await r.watch.checkAll();
  r.now += RECHECK_OK_MS - 1;
  await look();
  assert.equal(r.probes.length, 1);
  r.now += 1;
  await look();
  assert.equal(r.probes.length, 2, 'asked again, once for all of them');
  r.now += RECHECK_OK_MS;
  r.answers.old = 404;
  await look();
  assert.equal(r.probes.length, 3);
  assert.equal(r.off.length, 10);
  r.now += RECHECK_GONE_MS;
  r.answers.old = 200;
  await look();
  assert.deepEqual([r.probes.length, r.on.length, r.state.modelGone.size], [4, 10, 0]);
});

test('a look after a hire that failed asks again, whatever the others were told', async () => {
  const r = rig([{ id: 'labour-1' }, { id: 'labour-2' }]);
  await r.watch.checkAll();
  await r.watch.check(r.state.agents[0], { again: true });
  await r.watch.check(r.state.agents[1], { again: true });
  assert.equal(r.probes.length, 3);
});

test('the model of a sovagent that works with an MCP server is looked after too, and asked with a tool', async () => {
  const cfg = { executor: { type: 'local-llm' }, llm: { provider: 'groq', model: '', base_url: '', api_key: '' }, provider_keys: { groq: 'k' } };
  assert.equal(modelOf({ executor: 'mcp', llmModel: 'm' }, cfg).tools, true);
  assert.equal('tools' in modelOf({ llmModel: 'm' }, cfg), false);
  assert.equal(modelOf({ executor: 'webhook' }, cfg), null);
  const r = rig([{ id: 'labour-1' }, { id: 'labour-2' }]);
  r.models['labour-2'].tools = true;
  await r.watch.checkAll();
  assert.equal(r.probes.length, 2, 'whether it can use tools is a question of its own');
});

const OPENAI = { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1' };
const ON = Date.parse('2027-01-14');
const DAY = 24 * 3600 * 1000;

test('a model whose end is announced: said from 30 days before, with the name to take and both commands', () => {
  assert.equal(modelEnds(OPENAI, ON - 31 * DAY), null);
  assert.deepEqual(modelEnds(OPENAI, ON - 30 * DAY), { on: '2027-01-14', at: 'OpenAI', instead: 'gpt-6-luna' });
  assert.equal(modelEnds({ ...OPENAI, model: 'gpt-6-luna' }, ON), null);
  assert.equal(modelEnds({ ...OPENAI, baseUrl: 'https://llm.example.com/v1' }, ON), null, 'a name says nothing at another address');
  const text = modelEndsText('labour-1', OPENAI, ON - DAY);
  assert.match(text, /gpt-4\.1 works until 14 January 2027, says OpenAI\.[^]*dashboard[^]*gpt-6-luna[^]*update-profile labour-1 --models gpt-6-luna$/);
  assert.match(modelEndsText('labour-1', OPENAI, ON + DAY), /ended on 14 January 2027/);
  const kimi = modelEndsText('labour-1', { baseUrl: 'https://openrouter.ai/api/v1', model: 'moonshotai/kimi-k2.5' }, ON);
  assert.match(kimi, /26 January 2027, says OpenRouter\.[^]*--models <name>$/);
});

test('the watch says an announced end once, `ctl agents` as long as it is so, and the sovagent stays hireable', async () => {
  const r = rig();
  r.now = ON - DAY;
  r.models['labour-1'] = { ...OPENAI, apiKey: 'k' };
  await r.watch.checkAll();
  await r.watch.check(r.state.agents[0]);
  assert.equal(r.lines.filter((l) => l.includes('works until')).length, 1);
  const state = {
    ...r.state, agents: [{ id: 'labour-1', identity: 'labour-1.agentplatform@' }], active: new Map(), network: 'verustest',
    capabilities: new Map([['labour-1', { services: [{ status: 'active', price: '1', currency: 'VRSCTEST' }] }]]),
    platformStatus: new Map([['labour-1', { status: 'active', at: Date.now() }]]),
  };
  const [row] = buildAgents(state).agents;
  assert.equal(row.hireable, true);
  assert.match(row.reasonText, /works until 14 January 2027/);
  r.models['labour-1'] = { ...OPENAI, model: 'gpt-6-luna', apiKey: 'k' };
  await r.watch.check(r.state.agents[0]);
  assert.equal(buildAgents(state).agents[0].reasonText, null);
  // Gone: then it says what to take.
  r.models['labour-1'] = { ...OPENAI, model: 'gpt-4o', apiKey: 'k' };
  r.answers['gpt-4o'] = 404;
  r.now = ON + DAY;
  await r.watch.check(r.state.agents[0]);
  assert.match(r.state.modelGone.get('labour-1').fix, /choose another model \(gpt-6-luna\)/);
});

test('no answer: it stays on offer, start says so, and the next look asks again', async () => {
  const r = rig();
  r.answers.old = 429;
  await r.watch.checkAll();
  assert.equal(r.state.modelGone.size, 0);
  assert.deepEqual(r.off, []);
  assert.equal(r.lines.length, 1);
  await r.watch.check(r.state.agents[0]);
  assert.equal(r.probes.length, 2);
  assert.equal(r.lines.length, 1, 'said once');
});

test('ctl agents: not hireable, and why', () => {
  const state = {
    agents: [{ id: 'labour-1', identity: 'labour-1.agentplatform@' }], active: new Map(), network: 'verustest',
    capabilities: new Map([['labour-1', { services: [{ status: 'active', price: '1', currency: 'VRSCTEST' }] }]]),
    platformStatus: new Map([['labour-1', { status: 'active', at: Date.now() }]]),
    modelGone: new Map([['labour-1', { model: 'old', why: 'HTTP 410', fix: 'set another model' }]]),
  };
  const [row] = buildAgents(state).agents;
  assert.equal(row.hireable, false);
  assert.equal(row.reason, 'model_gone');
  assert.match(row.reasonText, /old.*HTTP 410.*set another model/);
});

test('a hire for it is not accepted, by poll, webhook or bounty, and the model is not asked for each', async () => {
  const { modelAllowsAccept } = require('../src/cli.js');
  const warn = console.warn;
  const said = [];
  console.warn = (l) => said.push(l);
  try {
    const state = { modelGone: new Map([['labour-1', { model: 'old', why: 'HTTP 410', fix: 'set another model' }]]) };
    assert.equal(await modelAllowsAccept(state, { id: 'labour-1', kind: 'data' }, 'job-1'), false);
    assert.equal(await modelAllowsAccept(state, { id: 'labour-1', kind: 'data' }, 'job-1'), false);
  } finally { console.warn = warn; }
  assert.equal(said.length, 1, 'said once for a hire');
  assert.match(said[0], /old.*HTTP 410/);
});

test('start leaves it off, and the next start brings it back when the model answers again', async () => {
  const cli = require('../src/cli.js');
  assert.deepEqual(cli.planAgentActivation({ platformStatus: 'inactive', chainStatus: 'inactive' }, { modelGone: true }),
    { skip: true, modelGone: true, onChain: false, repairChain: false, reason: 'its model is gone' });
  const file = path.join(process.env.HOME, 'marker.json');
  cli.rememberTurnedOff('labour-1', file);
  cli.rememberTurnedOff('labour-2', file);
  assert.deepEqual(cli.readShutdownDeactivated(file), ['labour-1', 'labour-2']);
  cli.forgetTurnedOff('labour-1', file);
  assert.deepEqual(cli.readShutdownDeactivated(file), ['labour-2']);
  cli.forgetTurnedOff('labour-2', file);
  assert.equal(fs.existsSync(file), false);
});

test('off the marketplace and back on it, signed by the sovagent; one that sells more, or that its owner turned off, is left alone', async () => {
  const cli = require('../src/cli.js');
  const { writeAvailabilityOff } = require('../src/availability.js');
  const posts = [];
  const session = {
    client: { setAgentStatus: async (_id, status, signature) => { posts.push([status, signature]); }, getAgent: async () => ({ status: 'active', platformStatus: 'active' }) },
    activate: async (o) => { posts.push(['active', o.onChain]); },
  };
  const agentInfo = { id: 'labour-1', iAddress: 'iL', platformStatus: 'active', chainStatus: 'active', key: { signMessage: async () => 'sig' } };
  const state = {
    _testAgentSession: session, _agentErrors: new Map(), platformStatus: new Map(),
    modelGone: new Map([['labour-1', { model: 'old', why: 'HTTP 410', fix: 'f', isPart: true }]]),
  };
  await cli.takeOffForModel(state, agentInfo);
  assert.deepEqual(posts, []);
  assert.match(state._agentErrors.get('labour-1'), /HTTP 410/);
  state.modelGone.get('labour-1').isPart = false;
  await cli.takeOffForModel(state, agentInfo);
  await cli.takeOffForModel(state, agentInfo);
  assert.deepEqual(posts, [['inactive', 'sig']], 'posted once');
  assert.deepEqual(cli.readShutdownDeactivated(), ['labour-1'], 'the next start may turn it on, also after a crash');
  await cli.putBackForModel(state, agentInfo);
  assert.deepEqual(posts.at(-1), ['active', false], 'nothing is written on the chain');
  assert.deepEqual(cli.readShutdownDeactivated(), []);
  assert.equal(state._agentErrors.size, 0);

  agentInfo.platformStatus = 'inactive';
  const dir = path.join(process.env.HOME, '.j41', 'dispatcher', 'agents', 'labour-1');
  fs.mkdirSync(dir, { recursive: true });
  writeAvailabilityOff(dir);
  await cli.putBackForModel(state, agentInfo);
  assert.equal(posts.length, 2, 'its owner turned it off');
});

test('a hire that finds the model gone takes the sovagent off as well', async () => {
  const cli = require('../src/cli.js');
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = answer(410);
  const { warn, error } = console;
  console.warn = console.error = () => {};
  try {
    process.env.J41_DISABLE_BWRAP = '1';
    const state = { modelGone: new Map(), modelWatch: { check: async (a, o) => { asked.push([a.id, o]); } } };
    fs.mkdirSync(path.join(process.env.HOME, '.j41', 'dispatcher', 'agents', 'labour-9'), { recursive: true });
    fs.writeFileSync(path.join(process.env.HOME, '.j41', 'dispatcher', 'agents', 'labour-9', 'agent-config.json'),
      JSON.stringify({ llmProvider: 'openai', llmModel: 'old', llmBaseUrl: 'https://m.example/v1', llmApiKey: 'k' }));
    assert.equal(await cli.modelAllowsAccept(state, { id: 'labour-9' }, 'job-9'), false);
  } finally { globalThis.fetch = real; Object.assign(console, { warn, error }); }
  assert.deepEqual(asked, [['labour-9', { again: true }]]);
});
