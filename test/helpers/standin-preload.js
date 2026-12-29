'use strict';
/**
 * Loaded with `node -r` into a REAL dispatcher and its REAL workers (see standin-j41.js). It
 * replaces what leaves the machine: the SDK's two network classes, the chat socket, secure-setup
 * and Docker. Every platform call goes over HTTP to the stand-in Junction41 of the test process.
 */
const fs = require('fs');
const Module = require('module');
const { createSdkStub } = require('./sdk-stub');

const URL_ = process.env.J41_STANDIN_URL;
const role = process.env.J41_STANDIN_ROLE || 'dispatcher';
const realDocker = process.env.J41_STANDIN_DOCKER === '1'; // workers in containers (test/docker)
const agents = JSON.parse(process.env.J41_STANDIN_AGENTS || '[]');

async function rpc(who, method, args) {
  let res;
  try {
    res = await fetch(`${URL_}/rpc`, { method: 'POST', body: JSON.stringify({ role, who, method, args }) });
  } catch (e) { throw new Error(`Junction41 cannot be reached (${e.cause ? e.cause.code : e.message})`); }
  const body = await res.json();
  if (!res.ok) { const e = new Error(body.error); e.statusCode = res.status; throw e; }
  return body.result;
}

// The Verus node of the testnet, which the dispatcher asks for a buyer's keys: the stand-in answers for it.
const { fetch: fetchReally } = globalThis;
globalThis.fetch = (to, ...rest) => fetchReally(String(to).startsWith('https://api.verustest.net') ? `${URL_}/chain` : to, ...rest);

// The seller's machine has room, however busy the one is that runs the test.
const os = require('os');
os.loadavg = () => [0, 0, 0];
os.freemem = () => 32 * 1024 ** 3;

const FORWARD = ['getChainInfo', 'getIdentityHistory', 'getJob', 'getDispute', 'getMyJobs', 'getChatMessages', 'acceptJob', 'deliverJob', 'confirmWorkerAttached',
  'reportWorkerAttachFailed', 'submitAttestation', 'getMyServices', 'getAgentServices', 'registerCanary', 'getCanaries', 'deleteCanary', 'getExtensions', 'approveExtension'];
const responses = {};
for (const m of FORWARD) responses[m] = (args, { agentRec }) => rpc(agentRec && agentRec.iAddress, m, args);

/** `disputePolicy` and `markup` of an agent: what stands on its VerusID. */
responses.getMyIdentity = (args, { agentRec }) => {
  const { disputePolicy, markup } = agents.find((a) => a.id === agentRec?.id) ?? {};
  const says = (name, value) => (value === undefined ? {} : require('../../src/onchain-listing').textAdditions(name, value, { network: 'verustest', form: 'new' }));
  const contentmultimap = { ...says('terms.dispute', disputePolicy && JSON.stringify(disputePolicy)), ...says('agent.markup', markup === undefined ? markup : String(markup)) };
  return Object.keys(contentmultimap).length ? { contentmultimap } : { data: {} };
};

const stub = createSdkStub({ agents, responses });

class J41Agent extends stub.modules.J41Agent {
  constructor(cfg) { super(cfg); this._on = []; this._signer = cfg.signer; }
  /** A worker without a key of its own has its sign-in signed by its dispatcher. */
  async authenticate() { await this._signer?.signMessage('c5'.repeat(32)); await rpc(this.iAddress, 'authenticate', []); return { ok: true }; }
  on(event, fn) { if (event === 'chat:message') this._on.push((jobId, m) => fn({ ...m, jobId })); return this; }
  onChatMessage(fn) { this._on.push(fn); }
  setHandler(h) { this.handler = h; }
  async listFiles(jobId) { return rpc(this.iAddress, 'listFiles', [jobId]); }
  async downloadFile(jobId, id) {
    const { data, ...is } = await rpc(this.iAddress, 'downloadFile', [jobId, id]);
    return { ...is, data: new Uint8Array(Buffer.from(data, 'base64')).buffer };
  }
  async uploadFileData(jobId, body) { return rpc(this.iAddress, 'uploadFileData', [jobId, Buffer.from(body).toString('base64')]); }
  async connectChat() {
    // One worker dies here, once.
    const dies = `${process.env.HOME}/worker-dies`;
    if (role === 'worker' && fs.existsSync(dies)) { fs.rmSync(dies); process.exit(1); }
    if (role === 'worker' && fs.existsSync(`${process.env.HOME}/workers-keep-dying`)) process.exit(1);
    const { seq } = await rpc(this.iAddress, 'connectChat', []);
    let after = seq;
    this._chat = setInterval(async () => {
      if (this._busy) return;
      this._busy = true;
      try {
        for (const { seq: n, jobId, message } of await rpc(this.iAddress, 'chatSocket', [after])) {
          after = n;
          for (const fn of this._on) fn(jobId, message);
        }
      } catch { /* the socket is down */ } finally { this._busy = false; }
    }, 100);
    this._chat.unref();
  }
  async sendChatMessage(jobId, text) {
    const said = await rpc(this.iAddress, 'sendChatMessage', [jobId, text]);
    // One worker dies here, once: its line is in the chat, and it has no time to note that.
    const dies = `${process.env.HOME}/worker-dies-after`;
    if (role === 'worker' && fs.existsSync(dies) && text.includes(fs.readFileSync(dies, 'utf8'))) { fs.rmSync(dies); process.exit(1); }
    return said;
  }
  async requestMore(jobId, o) { return rpc(this.iAddress, 'requestMore', [jobId, o]); }
  /** Its hires have no signed steps: the yes goes as before. */
  async approveMore(jobId, { id }) { return rpc(this.iAddress, 'approveExtension', [jobId, id]); }
  async stop() { clearInterval(this._chat); }
}

// A worker image from before set_aside: the message is not known to it.
if (role === 'worker' && process.env.J41_STANDIN_OLD_WORKER === '1') {
  const emit = process.emit;
  process.emit = function (event, msg, ...rest) {
    if (event === 'message' && msg && msg.type === 'set_aside') { console.log('Unknown IPC message type: set_aside'); return true; }
    return emit.call(this, event, msg, ...rest);
  };
}

// In Docker a worker reads its messages every 2 s, and the word comes after other work of the stop: here
// it comes too late, so only the mark in the job folder tells a worker that is sent SIGTERM.
if (role === 'worker') {
  const emit = process.emit;
  process.emit = function (event, msg, ...rest) {
    if (event === 'message' && msg && msg.type === 'set_aside' && fs.existsSync(`${process.env.HOME}/messages-late`)) {
      setTimeout(() => emit.call(this, event, msg, ...rest), 8000);
      return true;
    }
    return emit.call(this, event, msg, ...rest);
  };
}

const realLoad = Module._load;
Module._load = function (rawRequest, parent, isMain) {
  const request = typeof rawRequest === 'string' ? rawRequest.replace(/^node:/, '') : rawRequest;
  if (request === '@junction41/sovagent-sdk/dist/index.js' || request === '@junction41/sovagent-sdk') {
    return { ...realLoad.call(this, rawRequest, parent, isMain), ...stub.modules, J41Agent };
  }
  if (request === '@junction41/sovagent-sdk/dist/agent.js') return { ...realLoad.call(this, rawRequest, parent, isMain), J41Agent };
  if (request === '@junction41/sovagent-sdk/dist/chat/client.js') {
    return { ChatClient: class { onJobStatusChanged() {} on() {} joinJob() {} leaveJob() {} async connect() {} async disconnect() {} } };
  }
  if (request === '@junction41/secure-setup') {
    return { setup: async () => ({ success: true, score: 10, mode: 'stand-in', log: [] }), quickCheck: async () => ({ passed: true, score: 10, mode: 'stand-in', checks: [] }) };
  }
  if (request === 'dockerode' && !realDocker) return function Docker() { throw new Error('stand-in: no Docker'); };
  if (request === 'child_process' && !realDocker) {
    const real = realLoad.call(this, request, parent, isMain);
    return { ...real, execFileSync: (file, args, ...rest) => {
      if (file === 'docker') return args[0] === 'image' ? `${require('../../package.json').version}\n` : '127.0.0.1\n'; // the job image is of this version
      return real.execFileSync(file, args, ...rest);
    } };
  }
  return realLoad.call(this, rawRequest, parent, isMain);
};
