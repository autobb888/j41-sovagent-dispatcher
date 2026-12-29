'use strict';
/**
 * A stand-in Junction41 with a chat and a model, for tests that run a REAL dispatcher process
 * (`src/cli.js start --dev-unsafe`) with REAL worker processes (src/job-agent.js).
 *
 * The stand-in lives in the test process, so it outlives the dispatcher: a test stops one, starts
 * another in the same HOME, and reads what the buyer saw. HOME is a new folder per test; nothing
 * outside 127.0.0.1 is reached (standin-preload.js replaces the SDK, Docker and secure-setup).
 */
const fs = require('fs');
const os = require('os');
const net = require('net');
const http = require('http');
const path = require('path');
const { createHash } = require('crypto');
const { spawn } = require('child_process');
const { generateKeypair } = require('../../src/keygen');
const { stopSetup } = require('../../src/node/background');
const { createService } = require('../../src/node/service');
const { newBuyer, signedJob, chainOf, BUYER } = require('./signed-hire');

const SRC = path.resolve(__dirname, '..', '..', 'src');
const PRELOAD = path.join(__dirname, 'standin-preload.js');

const SERVICE = { id: 'svc-1', name: 'Writing', serviceType: 'agent', price: 5, currency: 'VRSCTEST', status: 'active' };

const pgTime = (ms) => new Date(ms).toISOString().replace('T', ' ').replace('Z', '000+00');
const msOf = (s) => Date.parse(`${String(s).replace(' ', 'T').replace(/(\+00)?$/, '')}Z`.replace('ZZ', 'Z'));

async function until(what, fn, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** So many free ports, all held until the last one is found: one after the other may be the same number twice. */
async function freePorts(count) {
  const held = await Promise.all(Array.from({ length: count }, () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => resolve(s)); })));
  const ports = held.map((s) => s.address().port);
  await Promise.all(held.map((s) => new Promise((resolve) => { s.close(resolve); })));
  return ports;
}

async function createStandin({ agents = [{ id: 'agent-1' }], maxConcurrent = 4, webhook = false, clockBehindMs = 0, docker = null, config = {}, toml = [] } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-standin-'));
  const dir = path.join(home, '.j41', 'dispatcher');
  const st = { env: {}, chainInfo: {}, jobs: new Map(), files: [], packages: [], chat: [], calls: [], prompts: [], backend: [], down: false, modelDelayMs: 0, modelHold: null, modelCut: false, modelSays: null, backendBad: false, backendIsQuiet: false, socketDown: false, asStrict: false }; // asStrict: work is taken only while the hire waits for it, and its time is noted
  const buyer = newBuyer(); // signs every hire of addJob
  const { client: chainByJ41, nodeAnswer } = chainOf(buyer);
  let seq = 0;
  let last = 0;

  const recs = agents.map((a, i) => ({
    identity: `${a.id}.agentplatform@`, iAddress: `iSeller${i}Standinxxxxxxxxxxxxxxxxxx`, chainStatus: 'active', platformStatus: 'active', ...a,
  }));

  function say(jobId, senderVerusId, content, signature = null) {
    last = Math.max(Date.now() - clockBehindMs, last + 1); // two lines never share a time
    const message = { id: `m${++seq}`, jobId, senderVerusId, content, signed: !!signature, signature, createdAt: pgTime(last), type: 'text' };
    st.chat.push({ seq, jobId, message });
    return message;
  }

  const rpc = {
    getChainInfo: async () => ({ ...await chainByJ41.getChainInfo(), ...st.chainInfo }),
    getIdentityHistory: (who, [o]) => chainByJ41.getIdentityHistory(o),
    authenticate: () => ({}),
    connectChat: () => ({ seq }),
    chatSocket: (who, [after]) => st.chat.filter((e) => !st.socketDown && e.seq > after && e.message.senderVerusId !== who),
    sendChatMessage: (who, [jobId, text]) => say(jobId, who, text),
    getChatMessages: (who, [jobId, { since, limit = 50, offset = 0 } = {}]) => {
      const all = st.chat.filter((e) => e.jobId === jobId).map((e) => e.message);
      const rows = since ? all.filter((m) => msOf(m.createdAt) > msOf(since)).slice(0, Math.min(limit, 100)) : all.slice(offset, offset + Math.min(limit, 100));
      return { data: rows, meta: { total: all.length, limit, offset } };
    },
    getJob: (who, [id]) => {
      const j = st.jobs.get(id);
      if (!j) { const e = new Error('Job not found'); e.status = 404; throw e; }
      return j;
    },
    getMyJobs: (who, [{ status } = {}]) => ({
      data: [...st.jobs.values()].filter((j) => j.sellerVerusId === who && (status ? j.status === status : j.status !== 'in_progress')),
    }),
    acceptJob: (who, [id]) => { const j = st.jobs.get(id); j.status = 'accepted'; return j; },
    deliverJob: (who, [id, hash, sig, ts, content]) => {
      const j = st.jobs.get(id);
      if (st.asStrict && !['accepted', 'in_progress', 'rework'].includes(j.status)) throw Object.assign(new Error(`Cannot deliver job in status: ${j.status}`), { status: 400 });
      j.status = 'delivered'; j.delivery = { hash, message: content };
      if (st.asStrict) j.timestamps = { ...j.timestamps, delivered: pgTime(last = Math.max(Date.now() - clockBehindMs, last + 1)) };
      return j;
    },
    listFiles: (who, [jobId]) => ({ data: st.files.filter((f) => f.is.jobId === jobId).map((f) => f.is) }),
    uploadFileData: (who, [jobId, data]) => { st.packages.push({ jobId, body: Buffer.from(data, 'base64') }); return { data: { id: 'file-1' } }; },
    downloadFile: (who, [jobId, id]) => {
      const f = st.files.find((x) => x.is.id === id && x.is.jobId === jobId);
      if (!f) throw Object.assign(new Error('File not found'), { status: 404 });
      f.fetched += 1;
      return { data: Buffer.from(f.comes ? f.comes(f.fetched, f.data) : f.data).toString('base64'), filename: f.is.filename, mimeType: f.is.mimeType, checksum: f.is.checksum };
    },
    getDispute: (who, [id]) => st.jobs.get(id).dispute || null,
    getExtensions: (who, [id]) => st.jobs.get(id).extensions || [],
    approveExtension: (who, [id, ext]) => { st.jobs.get(id).extensions.find((e) => e.id === ext).status = 'approved'; return {}; },
    requestMore: (who, [id, { amount, estimatedTokens }]) => {
      const row = { id: `more-${st.calls.length}`, jobId: id, requester: who, status: 'pending', kind: 'extension', amount, estimatedTokens, createdAt: pgTime(Date.now()) };
      (st.jobs.get(id).extensions ??= []).push(row);
      return row;
    },
    getMyServices: () => ({ data: [SERVICE] }), getAgentServices: () => ({ data: [SERVICE] }),
    confirmWorkerAttached: () => ({}), reportWorkerAttachFailed: () => ({}), submitAttestation: () => ({}),
    registerCanary: () => ({}), getCanaries: () => ({ data: [] }), deleteCanary: () => ({}),
  };

  /** The Verus node of the testnet. It shows the payment of every hire, and of what was paid for more. */
  async function onChain(asked) {
    if (asked.method === 'getblockhash') return { id: asked.id, result: st.chainInfo.settledBlock.hash, error: null };
    if (asked.method !== 'getrawtransaction') return nodeAnswer(asked);
    const [txid] = asked.params;
    const paid = [...st.jobs.values()].flatMap((j) => [[j.payment?.txid, j.amount, j], ...(j.extensions ?? []).map((e) => [e.agentTxid, e.amount, j])]);
    const [, amount, j] = paid.find(([id]) => id === txid) ?? [];
    if (!j) return { id: asked.id, result: null, error: { code: -5, message: 'No information available about transaction' } };
    return { id: asked.id, error: null, result: {
      txid, confirmations: 10, blockhash: 'ab'.repeat(32), blocktime: Math.floor(Date.now() / 1000), vin: [{ addresses: [buyer.address] }],
      vout: [{ valueSat: Math.round(amount * 1e8), scriptPubKey: { addresses: [j.sellerVerusId], hex: `76a914${'0'.repeat(40)}88ac` } }],
    } };
  }

  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const send = (code, o) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url.endsWith('/chat/completions')) {
      const { messages } = JSON.parse(body);
      const asked = messages[messages.length - 1].content;
      st.prompts.push({ asked, messages });
      if (st.modelHold && asked.includes(st.modelHold)) await until('the model to answer', () => !st.modelHold, 120000).catch(() => {});
      if (st.modelCut) return req.socket.destroy(); // the worker's way to the model is gone
      if (st.modelDelayMs) await new Promise((r) => setTimeout(r, st.modelDelayMs));
      const { content = `Answer to: ${asked}`, tokens = 1 } = st.modelSays?.(asked) ?? {};
      return send(200, { choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: tokens, completion_tokens: tokens, total_tokens: 2 * tokens } });
    }
    if (req.url.endsWith('/backend')) { // the seller's own backend, for an agent with executor `webhook`
      const event = JSON.parse(body);
      st.backend.push(event);
      if (st.modelHold && event.message && event.message.content.includes(st.modelHold)) await until('the backend to answer', () => !st.modelHold, 120000).catch(() => {});
      if (st.backendBad) return send(500, { error: 'their server is down' });
      if (event.event === 'job_started') return send(200, { sessionId: 'their-session', message: 'Hello from the backend' });
      return send(200, event.message && !st.backendIsQuiet ? { message: `Answer to: ${event.message.content}` } : {});
    }
    if (req.url.endsWith('/chain')) return send(200, await onChain(JSON.parse(body)));
    if (req.url.endsWith('/v1/tx/info')) return send(200, { data: await rpc.getChainInfo() }); // the setup of a node, which runs without the preload
    if (!req.url.endsWith('/rpc')) return send(404, { error: 'not here' });
    const { role, who, method, args } = JSON.parse(body);
    if (st.down) return send(503, { error: 'Service Unavailable' });
    if (!['chatSocket', 'getMyJobs', 'getChainInfo', 'getIdentityHistory'].includes(method)) st.calls.push({ role, who, method, args });
    try { send(200, { result: await rpc[method](who, args) }); } catch (e) { send(e.status || 500, { error: e.message }); }
  });
  // `docker`: { image, url } — the workers are containers. They may not reach this host (a firewall
  // drops that on many machines), so the server listens on a socket file and `url` puts it on the bridge.
  server.keepAliveTimeout = 600_000; // else a request of a busy machine meets a connection that is just being closed
  await new Promise((r) => (docker ? server.listen(path.join(home, 'standin.sock'), r) : server.listen(0, '127.0.0.1', r)));
  const url = docker ? await docker.url(path.join(home, 'standin.sock')) : `http://127.0.0.1:${server.address().port}`;
  // The model is here too, and Junction41 has an address of its own: a sovagent whose model is called through Junction41 takes no hires.
  const apiUrl = docker ? 'https://junction41.example' : url.replace('127.0.0.1', 'localhost');

  // The dispatcher starts its workers with `node` from PATH: this one loads the stand-in first.
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'node'), [
    '#!/bin/sh',
    `export J41_STANDIN_URL='${url}' J41_STANDIN_ROLE=worker J41_STANDIN_AGENTS='${JSON.stringify(recs)}'`,
    `[ -e '${home}/old-worker' ] && export J41_STANDIN_OLD_WORKER=1`,
    `exec '${process.execPath}' -r '${PRELOAD}' "$@"`, '',
  ].join('\n'), { mode: 0o755 });

  for (const [i, a] of recs.entries()) {
    const keys = generateKeypair('verustest');
    const d = path.join(dir, 'agents', a.id);
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(d, 'keys.json'), JSON.stringify({ identity: a.identity, iAddress: a.iAddress, address: keys.address, pubkey: keys.pubkey, wif: keys.wif }), { mode: 0o600 });
    fs.writeFileSync(path.join(d, 'finalize-state.json'), JSON.stringify({ stage: 'ready' }), { mode: 0o600 });
    fs.writeFileSync(path.join(d, 'SOUL.md'), 'You write haiku.\n');
    const how = webhook ? { executor: 'webhook', executorUrl: `${url}/backend` } : {};
    fs.writeFileSync(path.join(d, 'agent-config.json'), JSON.stringify({ llmBaseUrl: `${url}/v1`, llmModel: 'stand-in', llmApiKey: 'none', ...how, ...agents[i].config }), { mode: 0o600 });
  }
  fs.writeFileSync(path.join(home, '.j41', 'dispatcher-security-initialized'), 'stand-in');

  const running = new Set();
  /**
   * Start a real dispatcher in this HOME. `out` grows with everything it and its workers print. `isBoxed`: its workers would be containers, and there is no
   * Docker, so it can only take no hire. Who signs is kept from what is written there already.
   */
  async function start({ ready = true, places = maxConcurrent, isBoxed = Boolean(docker) } = {}) {
    const [healthPort, controlPort, egressPort] = await freePorts(3);
    const configFile = path.join(dir, 'config.toml');
    const [signing = ''] = /^\[signing\][^[]*/m.exec(fs.existsSync(configFile) ? fs.readFileSync(configFile, 'utf8') : '') ?? [];
    fs.writeFileSync(configFile, [
      '[platform]', `api_url = "${apiUrl}"`, 'network = "verustest"',
      '[runtime]', `health_port = ${healthPort}`, `control_api_port = ${controlPort}`,
      'require_finalize = false', `max_concurrent = ${places}`, `mode = "${isBoxed ? 'docker' : 'local'}"`,
      '[poll]', 'interval_ms = 1000', ...toml, signing, '',
    ].join('\n'), { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ runtime: isBoxed ? 'docker' : 'local', ...config }));
    const child = spawn(process.execPath, ['-r', PRELOAD, path.join(SRC, 'cli.js'), 'start', ...(isBoxed ? [] : ['--dev-unsafe'])], {
      cwd: home,
      detached: true, // its own process group, as under a service manager
      env: {
        PATH: `${bin}:/usr/bin:/bin`, HOME: home, TMPDIR: home,
        ...(docker ? { J41_STANDIN_DOCKER: '1', J41_JOB_IMAGE: docker.image } : isBoxed ? {} : { J41_SIGNING_BROKER: '0' }),
        J41_STANDIN_URL: url, J41_STANDIN_AGENTS: JSON.stringify(recs), J41_EGRESS_PROXY_PORT: String(egressPort), ...st.env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const d = { child, out: '', exited: null };
    for (const s of [child.stdout, child.stderr]) s.on('data', (c) => { d.out += c; });
    d.exit = new Promise((r) => child.on('exit', (code, signal) => { d.exited = { code, signal }; running.delete(d); r(d.exited); }));
    d.health = async () => (await fetch(`http://127.0.0.1:${healthPort}/health`)).json();
    d.stop = async (signal = 'SIGTERM') => { child.kill(signal); return d.exit; };
    running.add(d);
    if (ready) {
      await until('the dispatcher to be up', () => {
        if (d.exited) throw new Error(`the dispatcher left (${JSON.stringify(d.exited)}):\n${d.out.slice(-3000)}`);
        return d.out.includes('Startup complete');
      }, 60000);
    }
    return d;
  }

  function addJob(id, over = {}) {
    const { sellerVerusId: seller = recs[0].iAddress, description = 'Write a haiku about rain', amount = 5 } = over;
    const j = {
      ...signedJob({ buyer, seller, order: { description, amount } }), id, status: 'in_progress', buyerPayAddress: 'RBuyerStandin',
      createdAt: pgTime(Date.now() - clockBehindMs), payment: { verified: true, status: 'confirmed', txid: createHash('sha256').update(`paid ${id}`).digest('hex') }, session: null, delivery: null, ...over,
    };
    st.jobs.set(id, j);
    return j;
  }

  /** A command of the CLI against this HOME, e.g. cli('ctl', 'jobs'). */
  function cli(...args) {
    return new Promise((resolve) => {
      const c = spawn(process.execPath, ['-r', PRELOAD, path.join(SRC, 'cli.js'), ...args], {
        cwd: home, env: { PATH: '/usr/bin:/bin', HOME: home, TMPDIR: home, J41_STANDIN_URL: url, ...st.env }, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      for (const x of [c.stdout, c.stderr]) x.on('data', (b) => { out += b; });
      c.on('exit', (code) => resolve({ code, out }));
    });
  }

  return {
    home, dir, st, url, start, cli, addJob, recs, until,
    buyerSays: (jobId, text, signature) => say(jobId, BUYER, text, signature),
    /**
     * A file of the buyer's, with its line in the chat as Junction41 writes it. `comes(n, data)`: what its n-th download gives instead, or a refusal
     * that it throws. `at`: when it was sent. `from`: somebody else sent it.
     */
    buyerSends(jobId, filename, data, { type = 'text/plain', comes = null, at = null, from = BUYER } = {}) {
      const bytes = Buffer.from(data);
      const line = say(jobId, from, `📎 Uploaded file: ${filename} (${bytes.length} B)`);
      if (at) line.createdAt = pgTime(at);
      const id = `${createHash('sha256').update(line.id).digest('hex').slice(0, 8)}-0000-4000-8000-000000000000`;
      const is = { id, jobId, messageId: line.id, uploaderVerusId: from, filename, mimeType: type, sizeBytes: bytes.length, checksum: createHash('sha256').update(bytes).digest('hex'), createdAt: line.createdAt };
      const file = { is, data: bytes, comes, fetched: 0 };
      st.files.push(file);
      return file;
    },
    /** What the seller's side said in a hire. */
    seller: (jobId) => st.chat.filter((e) => e.jobId === jobId && e.message.senderVerusId !== BUYER).map((e) => e.message.content),
    calls: (method, jobId) => st.calls.filter((c) => c.method === method && (!jobId || c.args[0] === jobId)),
    read: (name) => { try { return JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { return null; } },
    /** Real worker processes of this HOME. */
    workers: () => fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p)).filter((p) => {
      try {
        return fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').includes('job-agent.js')
          && fs.readFileSync(`/proc/${p}/environ`, 'utf8').split('\0').includes(`HOME=${home}`);
      } catch { return false; }
    }).map(Number),
    async close() {
      st.modelHold = null;
      for (const d of running) d.child.kill('SIGKILL');
      for (const p of this.workers()) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } }
      // A Verus node that a command set up runs on without any of them. After its folder is gone nobody could tell it to end, so that goes last.
      const root = path.join(dir, 'verus', 'verustest');
      let left = null;
      if (fs.existsSync(root)) {
        await stopSetup({ root });
        const { out } = await cli('node', 'stop');
        if ((await createService({ root, kind: 'process' }).is()).isActive) left = new Error(`the node of ${home} runs on: ${out}`);
      }
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      if (left) throw left;
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

module.exports = { createStandin, until, BUYER };
