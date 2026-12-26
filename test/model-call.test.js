'use strict';
/** One place builds the call to a model, for every provider, and learns what each doesn't take. Stand-ins only: test/helpers/made-up-providers.js. */
process.env.NODE_ENV = 'test';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'model-call-'));
const FILE = path.join(process.env.HOME, '.j41', 'dispatcher', 'model-calls.json');
const test = require('node:test');
const assert = require('node:assert/strict');
const { PROVIDERS, HARD, standIn, inOpenAIsForm, unsupported } = require('./helpers/made-up-providers');
const { LLM_PRESETS } = require('../src/executors/local-llm');
const { refusedField, readLearned } = require('../src/executors/model-call');
const { learnedOf, remember, forget } = require('../src/model-learned');
const { probeLLM } = require('../src/llm-health');

const TOOLS = [{ type: 'function', function: { name: 'look', description: '', parameters: { type: 'object', properties: {} } } }];
const quiet = (t) => { const lines = []; for (const k of ['log', 'error', 'warn']) t.mock.method(console, k, (...a) => lines.push(a.join(' '))); return lines; };
const noFile = () => fs.rmSync(FILE, { force: true });

/** A worker's own copy of an executor, as a new process has it. */
function worker(name, { baseUrl, model, learned }) {
  for (const file of Object.keys(require.cache)) if (/\/src\/executors\//.test(file)) delete require.cache[file];
  Object.assign(process.env, { J41_LLM_PROVIDER: 'custom', J41_LLM_BASE_URL: baseUrl, J41_LLM_MODEL: model, J41_LLM_API_KEY: 'made-up-key', J41_MCP_URL: 'http://127.0.0.1:9' });
  if (learned && Object.keys(learned).length) process.env.J41_LLM_CALL = JSON.stringify(learned); else delete process.env.J41_LLM_CALL;
  const { [name === 'mcp' ? 'MCPExecutor' : 'LocalLLMExecutor']: Executor } = require(`../src/executors/${name}`);
  const x = new Executor();
  x.systemPrompt = 'Be brief.';
  if (name === 'mcp') x.openaiTools = TOOLS; else x.setWorkspaceTools([], null);
  return x;
}

/** What the version before sent, byte for byte. */
const before = (name, model, text) => JSON.stringify({
  model, messages: [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: text }], temperature: 0.6, max_tokens: name === 'mcp' ? 8192 : 1024, ...(name === 'mcp' ? { tools: TOOLS } : {}),
});

const settings = Object.entries(LLM_PRESETS).filter(([, p]) => p.baseUrl).map(([name, p]) => [name, p.baseUrl, p.model]);

test('each provider of the list, each caller: the first call is the one of before, it is answered, and the second hire sends one', async (t) => {
  quiet(t);
  assert.deepEqual(settings.map(([name]) => name).filter((name) => !PROVIDERS[name]), [], 'every provider has its stand-in');
  for (const [provider, baseUrl, model] of settings) {
    for (const name of ['local-llm', 'mcp']) {
      noFile();
      const s = standIn(t, PROVIDERS[provider]);
      assert.equal(await worker(name, { baseUrl, model }).handleMessage('What is a mill?'), 'An answer.', `${provider}, ${name}`);
      const [first] = s.calls;
      assert.equal(first.url, `${baseUrl}/chat/completions`);
      if (!provider.startsWith('openai')) assert.equal(first.text, before(name, model, 'What is a mill?'), `${provider}, ${name}: byte for byte`);
      // Before a hire is accepted the dispatcher asks the small question; the next worker gets what that learned.
      assert.equal((await probeLLM({ baseUrl, model, apiKey: 'k', tools: name === 'mcp' })).ok, true, `${provider}: is it there`);
      s.calls.length = 0;
      assert.equal(await worker(name, { baseUrl, model, learned: learnedOf(baseUrl, model) }).handleMessage('And a weir?'), 'An answer.');
      assert.equal(s.calls.length, 1, `${provider}, ${name}: the second hire's call is right at once`);
    }
  }
});

test('the hard ones, for each caller: every one gets an answer', async (t) => {
  const baseUrl = 'https://model.example/v1';
  for (const [which, rules] of Object.entries(HARD)) {
    for (const name of ['local-llm', 'mcp']) {
      noFile();
      const lines = quiet(t);
      const s = standIn(t, rules);
      const x = worker(name, { baseUrl, model: 'm' });
      const said = await x.handleMessage('Hello?');
      assert.equal(s.calls[0].text, before(name, 'm', 'Hello?'), which);
      const saysWhat = !/names nothing|HTML/.test(which);
      assert.equal(said === 'An answer.', saysWhat, `${which}, ${name}: in a hire nothing is guessed`);
      if (saysWhat) {
        s.calls.length = 0;
        await x.handleMessage('Again?');
        assert.equal(s.calls.length, 1, 'what a worker learned holds for its hire');
        assert.equal(lines.filter((l) => /From now on/.test(l)).length, 1, 'said once');
      }
      assert.equal((await probeLLM({ baseUrl, model: 'm', apiKey: 'k', tools: name === 'mcp' })).ok, true, `${which}: the small question finds it`);
      s.calls.length = 0;
      assert.equal(await worker(name, { baseUrl, model: 'm', learned: learnedOf(baseUrl, 'm') }).handleMessage('Hello?'), 'An answer.', `${which}, ${name}: the next hire`);
      assert.equal(s.calls.length, 1);
      if (name === 'mcp') assert.deepEqual(s.calls[0].body.tools, TOOLS, 'the tools are never left out');
    }
  }
});

test('api.openai.com: the limit by its new name and no temperature from the first call; gpt-6-luna has its tools', async (t) => {
  quiet(t);
  noFile();
  const s = standIn(t, PROVIDERS.openai);
  for (const [model, more] of [['gpt-6-luna', { reasoning_effort: 'none' }], ['gpt-6-luna-2026-11-02', { reasoning_effort: 'none' }], ['gpt-4.1', {}]]) {
    s.calls.length = 0;
    await worker('mcp', { baseUrl: 'https://api.openai.com/v1', model }).handleMessage('Hello?');
    const { messages, tools, ...rest } = s.calls[0].body;
    assert.deepEqual(rest, { model, max_completion_tokens: 8192, ...more });
    assert.deepEqual(tools, TOOLS);
  }
  assert.equal(s.calls.length, 2, 'gpt-4.1 of this stand-in thinks: with tools it wants to be told not to');
  assert.equal(s.calls[1].body.reasoning_effort, 'none');
});

test('what a refusal names: in a field of its own, in a list, in its sentence; never what we didn\'t send', () => {
  const body = { model: 'm', messages: [], temperature: 1, max_tokens: 5, tools: TOOLS };
  const says = (v, status = 400) => refusedField(status, typeof v === 'string' ? v : JSON.stringify(v), body);
  assert.equal(says(unsupported('max_tokens')[1]), 'max_tokens');
  assert.equal(says({ detail: [{ loc: ['body', 'messages', 0], msg: 'x' }, { loc: ['body', 'temperature'], msg: 'Extra inputs are not permitted' }] }, 422), 'temperature');
  assert.equal(says([{ error: { code: 400, message: 'Invalid JSON payload received. Unknown name "max_tokens": Cannot find field.', status: 'INVALID_ARGUMENT' } }]), 'max_tokens');
  assert.equal(says({ error: { message: 'invalid temperature: only 1 is allowed for this model', type: 'invalid_request_error' } }), 'temperature');
  assert.equal(says({ error: { message: 'max_completion_tokens is not known here' } }), null);
  assert.equal(says({ error: { message: 'your max_tokens_total is wrong' } }), null);
  assert.equal(says({ error: { message: 'Set reasoning_effort to none' } }), 'reasoning_effort');
  assert.equal(says({ error: { message: 'This model does not support tools' } }), 'tools');
  assert.equal(says(inOpenAIsForm('Invalid type for temperature', 'messages[0].content')), 'messages', 'the field goes before the sentence');
  for (const status of [401, 404, 429, 500]) assert.equal(says(unsupported('max_tokens')[1], status), null);
});

// How servers say that the number doesn't suit them, and what goes from then on: [what they say, how much they take at most, or at least].
const SIZES = [
  ['max_tokens is too large: 8192. This model supports at most 4096 completion tokens, whereas you provided 8192.', { most: 4096 }],
  ['max_tokens: 8192 > 4,096, which is the maximum allowed number of output tokens for some-model-3-20240229', { most: 4096 }],
  ['`max_tokens` must be less than or equal to `4096`, the maximum value for `max_tokens` is less than the `context_window` for this model', { most: 4096 }],
  ['Range of max_tokens should be [1, 4096]', { most: 4096 }],
  ['max_tokens is not allowed to exceed 4096.', { most: 4096 }],
  ['Error code 400: max_tokens must be less than 4097', { most: 4096 }],
  ['max_tokens is too large. See https://docs.example/v2/limits-2026 (request req-5123-ab)', {}],
  ['1 validation error: max_tokens is too large', {}],
  ['This model\'s maximum context length is 8000 tokens. However, you requested 8300 tokens (108 in the messages, 8192 in the max_tokens).', {}],
];

test('a number that is too high for the model: from then on the one that it names, and no call without a limit', async (t) => {
  const baseUrl = 'https://model.example/v1';
  for (const [says, { most }] of SIZES) {
    for (const body of [inOpenAIsForm(says, 'max_tokens', 'invalid_value'), { detail: says }]) {
      const lines = quiet(t);
      const s = standIn(t, { takes: new Set() }, (b) => (!(b.max_tokens <= 4096) ? [400, body] : null));
      const x = worker('mcp', { baseUrl, model: 'm' });
      const said = [await x.handleMessage('Hello?'), await x.handleMessage('Again?')];
      const sent = s.calls.map(({ body: { max_tokens, max_completion_tokens } }) => max_completion_tokens ?? max_tokens);
      assert.ok(sent.every((n) => n > 0), `${says}: ${sent}`);
      if (most) {
        assert.deepEqual([said, sent], [['An answer.', 'An answer.'], [8192, most, most]], says);
        assert.equal(lines.filter((l) => /From now on: an answer gets at most 4096 tokens\./.test(l)).length, 1, lines.join('\n'));
      } else {
        assert.deepEqual([said.filter((a) => a === 'An answer.'), new Set(sent)], [[], new Set([8192])], says);
        assert.equal(lines.filter((l) => /the limit of 8192 tokens for an answer/.test(l)).length, 1, `said once\n${lines.join('\n')}`);
      }
    }
  }
});

test('a number that is too low: the least that the model takes, and never less of a limit than that; what was learned is kept', async (t) => {
  quiet(t);
  noFile();
  const at = { baseUrl: 'https://model.example/v1', model: 'm', apiKey: 'k' };
  const s = standIn(t, { takes: new Set() }, (b) => (!(b.max_tokens >= 100 && b.max_tokens <= 900) ? [422, { detail: [{ type: 'x', loc: ['body', 'max_tokens'], msg: 'Input should be at least 100 and at most 900' }] }] : null));
  assert.equal((await probeLLM(at)).ok, true);
  assert.deepEqual([s.calls.map((c) => c.body.max_tokens), learnedOf(at.baseUrl, 'm')], [[16, 100], { least: 100 }]);
  s.calls.length = 0;
  assert.equal(await worker('local-llm', { ...at, learned: learnedOf(at.baseUrl, 'm') }).handleMessage('Hello?'), 'An answer.');
  assert.deepEqual(s.calls.map((c) => c.body.max_tokens), [1024, 900]);
  // It names no number: nothing is learned from that, and the small question doesn't call it a model that takes no calls.
  noFile();
  s.answer = (b) => (!(b.max_tokens >= 100) ? [400, inOpenAIsForm('max_tokens is too small', 'max_tokens', 'invalid_value')] : null);
  const { ok, refused } = await probeLLM(at);
  assert.deepEqual([ok, refused, learnedOf(at.baseUrl, 'm')], [false, null, {}]);
  assert.equal(await worker('local-llm', at).handleMessage('Hello?'), 'An answer.');
});

test('the other name and the number together, and a provider that knows neither name: only there no limit goes along', async (t) => {
  quiet(t);
  noFile();
  const at = { baseUrl: 'https://model.example/v1', model: 'm' };
  const s = standIn(t, { takes: new Set(['model', 'messages', 'temperature', 'tools', 'max_completion_tokens']), unknown: unsupported }, (b) => (b.max_completion_tokens > 4096 ? [400, inOpenAIsForm('max_completion_tokens is too large: 8192. At most 4096.', 'max_completion_tokens')] : null));
  assert.equal(await worker('mcp', at).handleMessage('Hello?'), 'An answer.');
  assert.deepEqual(s.calls.map(({ body: { max_tokens, max_completion_tokens } }) => [max_tokens, max_completion_tokens]), [[8192, undefined], [undefined, 8192], [undefined, 4096]]);
  s.calls.length = 0;
  s.answer = (b) => { const p = ['max_tokens', 'max_completion_tokens'].find((n) => n in b); return p ? [400, inOpenAIsForm(`Invalid value for ${p}`, p, 'invalid_value')] : null; };
  assert.match(await worker('mcp', at).handleMessage('Hello?'), /I encountered an issue/);
  assert.ok(s.calls.every(({ body: { max_tokens, max_completion_tokens } }) => max_tokens || max_completion_tokens), 'what may be the number doesn\'t end the limit');
});

test('a refusal that stays ends after five calls, and the buyer reads what they read today', async (t) => {
  quiet(t);
  const s = standIn(t, {}, (b) => [400, inOpenAIsForm('no', Object.keys(b).at(-1))]);
  assert.match(await worker('local-llm', { baseUrl: 'https://model.example/v1', model: 'm' }).handleMessage('Hello?'), /I encountered an issue/);
  assert.ok(s.calls.length <= 5, String(s.calls.length));
});

test('silence, too many requests, a key that is refused: nothing is learned, and the small question asks once', async (t) => {
  quiet(t);
  noFile();
  const at = { baseUrl: 'https://model.example/v1', model: 'm', apiKey: 'k' };
  const s = standIn(t, {}, (_b, _c, o) => new Promise((_go, no) => { o.signal.addEventListener('abort', () => no(new Error('aborted'))); }));
  assert.equal((await probeLLM(at, { timeoutMs: 30 })).status, null);
  for (const status of [401, 429, 503]) {
    s.answer = () => [status, inOpenAIsForm('max_tokens', 'max_tokens')];
    assert.deepEqual([(await probeLLM(at)).status, s.calls.length], [status, 1 + [401, 429, 503].indexOf(status) + 1]);
  }
  assert.equal(fs.existsSync(FILE), false);
});

test('a page that answers 200 is no model', async (t) => {
  standIn(t, {}, () => [200, '<html><body>Welcome</body></html>']);
  const health = await probeLLM({ baseUrl: 'https://www.example.com', model: 'm', apiKey: 'k' });
  assert.deepEqual([health.ok, health.status], [false, 200]);
  assert.match(health.error, /no answer of a model/);
});

test('the small question: the same call as a hire\'s, sixteen tokens, a tool where the sovagent works with some, and no empty key', async (t) => {
  noFile();
  const s = standIn(t, { takes: new Set() });
  await probeLLM({ baseUrl: 'https://model.example/v1', model: 'm', apiKey: '' });
  assert.equal(s.calls[0].text, JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'ping' }], temperature: 0.6, max_tokens: 16 }));
  assert.equal(s.calls[0].headers.Authorization, undefined);
  await probeLLM({ baseUrl: 'https://model.example/v1', model: 'm', apiKey: 'k', tools: true });
  assert.equal(s.calls[1].body.tools.length, 1);
});

test('what was learned is kept by address and model, said once, and without a key; a damaged file counts as empty', (t) => {
  noFile();
  const lines = [];
  const log = (l) => lines.push(l);
  remember('https://a.example/v1/', 'm', { limit: 'max_completion_tokens', temperature: false, other: 'x' }, log);
  remember('https://a.example/v1', 'm', { limit: 'max_completion_tokens', temperature: false }, log);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /m at https:\/\/a\.example\/v1 .*max_completion_tokens, temperature is left out/);
  assert.deepEqual(learnedOf('https://a.example/v1', 'm'), { limit: 'max_completion_tokens', temperature: false });
  assert.deepEqual([learnedOf('https://a.example/v1', 'n'), learnedOf('https://b.example/v1', 'm')], [{}, {}]);
  assert.equal(fs.statSync(FILE).mode & 0o777, 0o600);
  forget('https://a.example/v1', 'm');
  assert.deepEqual(learnedOf('https://a.example/v1', 'm'), {});
  for (const text of ['', '{', '[]', 'null', '{"calls":[]}', '{"calls":{"https://a.example/v1 m":7}}', '{"calls":{"https://a.example/v1 m":{"limit":"messages","temperature":0}}}']) {
    fs.writeFileSync(FILE, text);
    assert.deepEqual(learnedOf('https://a.example/v1', 'm'), {}, text);
  }
  remember('https://a.example/v1', 'm', { temperature: false }, log);
  assert.deepEqual(learnedOf('https://a.example/v1', 'm'), { temperature: false });
  assert.deepEqual(readLearned('nonsense'), {});
});

test('a worker gets it: a readable hire\'s, and a sealed one\'s, whose list names it', () => {
  noFile();
  const dir = path.dirname(FILE);
  fs.mkdirSync(path.join(dir, 'agents', 'a'), { recursive: true });
  const { buildContainerEnv } = require('../src/cli.js');
  const { sealedEnv } = require('../src/sealed-hires/worker-env');
  const cfg = { llmProvider: 'custom', llmBaseUrl: 'https://a.example/v1', llmModel: 'm', llmApiKey: 'k' };
  const env = () => buildContainerEnv({ id: 'j', lifecycle: {} }, { id: 'a', identity: 'a@' }, cfg, '', dir, path.join(dir, 'keys.json'));
  assert.equal('J41_LLM_CALL' in env(), false);
  remember('https://a.example/v1', 'm', { limit: false }, () => {});
  assert.equal(env().J41_LLM_CALL, '{"limit":false}');
  assert.equal(sealedEnv(env(), { jobId: 'j', agentId: 'a', work: '/w', way: '/s' }).J41_LLM_CALL, '{"limit":false}');
});

test('an answer that ended at the limit before its first word: one line for the seller, with the setting to change', async (t) => {
  const lines = quiet(t);
  noFile();
  standIn(t, {}, () => [200, { choices: [{ message: { content: '' }, finish_reason: 'length' }], usage: {} }]);
  assert.equal(await worker('local-llm', { baseUrl: 'https://model.example/v1', model: 'm' }).handleMessage('Hello?'), 'I could not generate a response.');
  assert.equal(lines.filter((l) => /used up its 1024 tokens .*llmMaxTokens .*up to 2048/.test(l)).length, 1, lines.join('\n'));
  // OpenAI's way to say it. To the small question it means that the model is there; nothing is learned from it.
  const s = standIn(t, {}, () => [400, inOpenAIsForm('Could not finish the message because max_tokens or model output limit was reached. Please try again with higher max_tokens.', null, null)]);
  assert.match(await worker('local-llm', { baseUrl: 'https://api.openai.com/v1', model: 'gpt-6.1-terra' }).handleMessage('Hello?'), /I encountered an issue/);
  assert.equal(lines.filter((l) => /llmMaxTokens/.test(l)).length, 2);
  assert.equal((await probeLLM({ baseUrl: 'https://api.openai.com/v1', model: 'gpt-6.1-terra', apiKey: 'k' })).ok, true);
  assert.deepEqual([s.calls.length, fs.existsSync(FILE)], [2, false]);
});
