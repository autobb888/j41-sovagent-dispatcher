'use strict';
/**
 * A model server over https, the way out of an isolated job container, and our own calls to that server: all in this one process, so
 * that a call which ends the process ends the test. NODE_EXTRA_CA_CERTS names the authority. Prints what it saw as one line of JSON.
 */
const fs = require('node:fs');
const http2 = require('node:http2');
const path = require('node:path');
const { EgressProxyHost } = require('../../src/egress-proxy.js');
const { installEgressProxy } = require('../../src/egress-proxy-client.js');

const dir = process.argv[2];
const cert = (name) => ({ key: fs.readFileSync(path.join(dir, `${name}.key`)), cert: fs.readFileSync(path.join(dir, `${name}.pem`)) });
const said = {};
const failed = (e) => [e.name, e.cause?.code ?? e.code ?? null].filter((x) => typeof x === 'string').join(' ');

(async () => {
  let release;
  const open = new Set();
  // It offers HTTP/2 as well: who may choose takes it.
  const server = http2.createSecureServer({ ...cert('good'), allowHTTP1: true }, async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = Buffer.concat(parts).toString('latin1');
    if (req.url === '/upload') { res.end(JSON.stringify({ version: req.httpVersion, type: req.headers['content-type'].split(';')[0], hasFile: body.includes('filename="a.txt"') && body.includes('the bytes') })); return; }
    const { model } = JSON.parse(body);
    if (model === 'silent') return;
    if (model === 'm') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { content: `HTTP/${req.httpVersion}` } }] })); return; }
    res.setHeader('content-type', 'text/event-stream');
    res.write('data: one\n\n');
    await new Promise((go) => { release = go; });
    if (model === 'breaks') req.socket.destroy(); else res.end('data: two\n\n');
  });
  server.on('secureConnection', (s) => { open.add(s); s.on('close', () => open.delete(s)); });
  server.on('sessionError', () => {});
  await new Promise((go) => { server.listen(0, '127.0.0.1', go); });
  const host = `localhost:${server.address().port}`;
  /** The server starts again with another certificate. */
  const changeTo = async (name) => { server.setSecureContext(cert(name)); for (const s of open) s.destroy(); await new Promise((go) => { setImmediate(go); }); };

  const proxy = new EgressProxyHost({ port: 0, allowLocalUpstream: true, resolve: async () => '127.0.0.1' });
  await proxy.start();
  proxy.register('job-token', new Set([host]));
  Object.assign(process.env, { J41_EGRESS_PROXY: `http://127.0.0.1:${proxy.port}`, J41_EGRESS_TOKEN: 'job-token', J41_LLM_BASE_URL: `https://${host}/v1`, J41_LLM_API_KEY: 'k', J41_LLM_MODEL: 'm' });
  installEgressProxy();
  const { fetchChatCompletions } = require('../../src/executors/local-llm.js');
  const ask = (model) => ({ method: 'POST', body: JSON.stringify({ model, stream: model !== 'm' }) });
  const worker = (model, more) => fetch(`https://${host}/v1/chat/completions`, { ...ask(model), ...more });
  const contract = require('../../src/access-contract-serve.js').contractUpstream({ config: () => ({ endpointUrl: `https://${host}/`, allowPrivate: true }), cfg: () => ({ runtime: {}, proxy: { upstream_timeout_ms: 700 } }) });
  const buyer = (model) => contract({ path: '/v1/chat/completions', body: ask(model).body });
  const chat = async () => { const r = await fetchChatCompletions({ model: 'm', messages: [] }); return r.ok ? r.data.choices[0].message.content : r.error; };
  const text = async (body) => { let all = ''; for await (const part of body) all += Buffer.from(part); return all; };
  const bought = async (model) => { try { return JSON.parse(await text((await buyer(model)).body)).choices[0].message.content; } catch (e) { return failed(e); } };
  /** What came before the server was let go on, and how it ended. */
  const reads = async (body) => {
    const parts = [];
    try { for await (const part of body) { parts.push(Buffer.from(part).toString().trim()); release(); } } catch (e) { parts.push(failed(e)); }
    return parts;
  };

  said.answers = [await chat(), await bought('m')];
  said.streams = [await reads((await worker('stream')).body), await reads((await buyer('stream')).body)];
  said.breaks = [await reads((await worker('breaks')).body), await reads((await buyer('breaks')).body)];
  const form = new FormData();
  form.append('file', new Blob(['the bytes']), 'a.txt');
  said.upload = await (await fetch(`https://${host}/upload`, { method: 'POST', body: form })).json();
  const from = Date.now();
  said.limits = [await worker('silent', { signal: AbortSignal.timeout(700) }).catch(failed), await bought('silent')];
  said.isInTime = Date.now() - from < 10_000;
  for (const name of ['other', 'own']) {
    await changeTo(name);
    said[name] = [...await Promise.all([chat(), chat(), chat()]), await bought('m')];
    await changeTo('good');
    said[`${name}, and back`] = [await chat(), await bought('m')];
  }
  said.isRefusedByTheProxy = await fetch('https://elsewhere.example/').then(() => false, () => true);
  process.stdout.write(`${JSON.stringify(said)}\n`, () => process.exit(0));
})();
