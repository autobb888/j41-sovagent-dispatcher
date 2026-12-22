'use strict';
/**
 * On the isolated network a job container has no DNS and one way out: the proxy of the host. The
 * call to the model made an agent of its own and went past it, so that no hire there was answered.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const { EgressProxyHost } = require('../src/egress-proxy.js');
const ROOT = path.join(__dirname, '..');

test('the model is called through the proxy, by a name that only the proxy can look up', async (t) => {
  const model = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content: `answer to ${req.url}` } }] }));
  });
  await new Promise((r) => model.listen(0, '127.0.0.1', r));
  const at = `model.invalid:${model.address().port}`;
  const looked = [];
  const proxy = new EgressProxyHost({ port: 0, allowLocalUpstream: true, resolve: async (h) => { looked.push(h); return '127.0.0.1'; } });
  await proxy.start();
  t.after(async () => { model.closeAllConnections(); model.close(); proxy._server.closeAllConnections(); await proxy.stop(); });
  proxy.register('job-token', new Set([at]));
  Object.assign(process.env, {
    J41_EGRESS_PROXY: `http://127.0.0.1:${proxy.port}`, J41_EGRESS_TOKEN: 'job-token',
    J41_LLM_BASE_URL: `http://${at}/v1`, J41_LLM_API_KEY: 'k', J41_LLM_MODEL: 'm',
  });
  const { fetchChatCompletions, dropHttp1Agent } = require('../src/executors/local-llm.js');
  const answer = await fetchChatCompletions({ model: 'm', messages: [] });
  dropHttp1Agent();
  assert.equal(answer.error, undefined);
  assert.equal(answer.data.choices[0].message.content, 'answer to /v1/chat/completions');
  assert.deepEqual(looked, ['model.invalid']);
});

test('CLASS: nothing in the job image makes a connection agent of its own without asking for the proxy', () => {
  const files = [];
  const add = (p) => (fs.statSync(p).isDirectory()
    ? fs.readdirSync(p).forEach((n) => add(path.join(p, n))) : /\.m?js$/.test(p) && files.push(p));
  for (const [, from] of fs.readFileSync(path.join(ROOT, 'Dockerfile.job-agent'), 'utf8').matchAll(/^COPY (src\/\S+)/gm)) add(path.join(ROOT, from));
  assert.ok(files.length > 20);
  const own = /new (?:\w+\.)?(?:Agent|Pool|Client)\(|\bhttps?\.(?:request|get)\(|\b(?:net|tls)\.connect\(/;
  const found = files.flatMap((f) => fs.readFileSync(f, 'utf8').split('\n')
    .map((line, i) => (own.test(line) && !line.includes('proxyAgent(') ? `${path.relative(ROOT, f)}:${i + 1}: ${line.trim()}` : null)).filter(Boolean));
  assert.deepEqual(found, []);
});

test('start has the proxy, and has tried it, before anything can take up a hire', () => {
  const cli = fs.readFileSync(path.join(ROOT, 'src/cli.js'), 'utf8');
  const only = (text) => { assert.equal(cli.split(text).length, 2, text); return cli.indexOf(text); };
  const tried = only('await checkContainerEgress({');
  assert.ok(only('await state.egressProxy.start();') < tried);
  assert.ok(only('state.gatewayIp = isolatedGatewayIp();') < tried);
  const first = (text) => { const at = cli.indexOf(text, cli.indexOf(".command('start')")); assert.ok(at > 0, text); return at; };
  for (const taker of ["safeInterval(() => pollForJobs(state)", 'await handleCrashRecovery(state);', 'await finishBootRecovery(state);', 'await pollForJobs(state);',
    'await loadAgentCapabilities(state, readyAgents[i]);', 'await bootRefundDrain(state);']) assert.ok(tried < first(taker), taker);
});
