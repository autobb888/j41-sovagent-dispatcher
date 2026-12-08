'use strict';
// Runs one real CLI command (pay, hire, extend, apply-bounty) through commander, in its own process, with the SDK's
// J41Agent replaced by a scripted fake. Used by test/buyer-pay-record.test.js.
//
//   J41_DRIVER_SCENARIO  path of a JSON scenario (below)
//   J41_DRIVER_CALLS     path of a file this appends one JSON line to per SDK call
//   argv                 the CLI arguments, e.g. pay buyer1 job-1 --yes --json
//
// Scenario:
//   job          what getJob returns (payment.txid is set once a record "lands"). A record that lands
//                is kept in $HOME/.driver-platform.json, so every driver process with this HOME sees
//                it (one platform): the next process's getJob shows it (fix round 2, I6 (iii)).
//   listing      what getAgent returns (hire)
//   service      what getService returns (hire --service)
//   payInfo      what getAgentPaymentAddress returns
//   send         { txid } | { returns } | { throws: { message, code, statusCode, broadcastAmbiguous, txid } }
//                plus { kill: true }: SIGKILL this process inside the send (a kill mid-send), or
//                { waitFor: path }: hold the send until that file exists (max 30 s)
//   sdkFlagged   true: the SDK exports BROADCAST_OUTCOME_FLAGGED (fix round 1, M4a)
//   record       outcomes of recordPaymentCombined, in order; each 'ok' or
//                { throws: { message, code, statusCode }, lands: bool }. Past the end: 'ok'.
//   payExtension outcomes of payExtension, in order; 'ok' or { throws }. Past the end: 'ok'.
//   extensions   what getExtensions returns. Default: the extension this process requested (its
//                agentTxid once a payExtension of it succeeded).
//   extensionsAfterPay  what getExtensions returns once this process has called payExtension (fix
//                round 3: an extension the seller rejects between the send and its record).
//   services     what getMyServices returns (apply-bounty); session: what getSession returns
//   txStatus     what getTxStatus answers (fix round 2, N1 (a)): 'missing' (404 TX_NOT_FOUND),
//                'unavailable' (a 502), an object answer, or a map { [txid]: one of those }.
//                Default: one chain behind both platform calls. A txid is missing when the next
//                planned record (recordPaymentCombined, or payExtension) is a TX_NOT_FOUND, the
//                answer the platform gives for a transaction its node does not have; else found.
//   dispute      what getDispute returns (rework-accept reads rework_cost). Final review I7.
//   acceptRework what acceptRework returns (default { status: 'ok' }); logged with its body.
//   extensionsAfterPay may also be a list of lists: the Nth getExtensions after a payExtension.
//   depositReport  outcomes of the seller's POST /j41/deposit/report (deposit, report-deposit), in
//                order; each { status, body } or { throws: message }. Past the end: 200 { credited: true }.
//                Logged as { call: 'depositReport', url, txid }. Final review I4.
//   tty          true: process.stdin reads as a terminal, so a command that asks (deposit
//                --clear-unreported) takes its answer from the spawn's input. N2.
//
// The CLI ends with process.exit on a failure, so the calls file is written synchronously.

const fs = require('fs');
const path = require('path');

process.env.NODE_ENV = 'test';
const scenario = JSON.parse(fs.readFileSync(process.env.J41_DRIVER_SCENARIO, 'utf8'));
const callsFile = process.env.J41_DRIVER_CALLS;
const log = (ev) => fs.appendFileSync(callsFile, `${JSON.stringify(ev)}\n`);

function thrown(spec) {
  const e = new Error(spec.message || 'failed');
  for (const k of ['code', 'statusCode', 'broadcastAmbiguous', 'txid']) if (spec[k] !== undefined) e[k] = spec[k];
  return e;
}

const platformFile = path.join(process.env.HOME || '/tmp', '.driver-platform.json');
function platform() {
  try { return JSON.parse(fs.readFileSync(platformFile, 'utf8')); } catch { return {}; }
}
function landRecord(jobId, txid) {
  const m = platform();
  m[jobId] = txid;
  fs.writeFileSync(platformFile, JSON.stringify(m));
}
const jobIdOf = () => (scenario.job && scenario.job.id) || null;
let recordedTxid = (scenario.job && scenario.job.payment && scenario.job.payment.txid) || null;
const recordPlan = Array.isArray(scenario.record) ? scenario.record.slice() : [];
const recordLands = (txid) => { recordedTxid = txid; if (jobIdOf()) landRecord(jobIdOf(), txid); };

function jobView() {
  const job = JSON.parse(JSON.stringify(scenario.job));
  const txid = recordedTxid || (job && job.id && platform()[job.id]) || null;
  if (txid) job.payment = { ...(job.payment || {}), txid };
  return job;
}

const extPlan = Array.isArray(scenario.payExtension) ? scenario.payExtension.slice() : [];
const requested = [];
let paidExtension = false;

const client = {
  async requestExtension(jobId, amount) {
    log({ call: 'requestExtension', jobId, amount });
    const ext = { id: 'ext-1', jobId, amount, status: 'pending', agentTxid: null };
    requested.push(ext);
    return { ...ext };
  },
  async payExtension(jobId, extensionId, agentTxid, feeTxid) {
    log({ call: 'payExtension', jobId, extensionId, agentTxid, feeTxid });
    paidExtension = true;
    const step = extPlan.length ? extPlan.shift() : 'ok';
    if (step === 'ok') {
      const ext = requested.find((x) => x.id === extensionId);
      if (ext) Object.assign(ext, { status: 'paid', agentTxid });
      return { id: extensionId, status: 'paid' };
    }
    throw thrown(step.throws);
  },
  async getExtensions(jobId) {
    log({ call: 'getExtensions', jobId });
    if (paidExtension && Array.isArray(scenario.extensionsAfterPay)) return scenario.extensionsAfterPay;
    return Array.isArray(scenario.extensions) ? scenario.extensions : requested.map((x) => ({ ...x }));
  },
  async getDispute(jobId) { log({ call: 'getDispute', jobId }); return scenario.dispute || null; },
  async acceptRework(jobId, body) { log({ call: 'acceptRework', jobId, body }); return scenario.acceptRework || { status: 'ok' }; },
  async getMyServices() { log({ call: 'getMyServices' }); return { data: scenario.services || [] }; },
  async getSession() { log({ call: 'getSession' }); return scenario.session || null; },
  async applyToBounty(bountyId, body) { log({ call: 'applyToBounty', bountyId, body }); return { id: 'app-1' }; },
  async getJob(id) { log({ call: 'getJob', id }); return jobView(); },
  async getAgent(id) { log({ call: 'getAgent', id }); return scenario.listing; },
  async getService(id) { log({ call: 'getService', id }); return scenario.service; },
  async getAgentPaymentAddress(id) { log({ call: 'getAgentPaymentAddress', id }); return scenario.payInfo; },
  async getIdentityKeys() { throw new Error('no identity keys in this fake'); },
  async getTxStatus(txid) {
    log({ call: 'getTxStatus', txid });
    const t = scenario.txStatus;
    let a = t && typeof t === 'object' && !Array.isArray(t) && Object.prototype.hasOwnProperty.call(t, txid) ? t[txid] : t;
    if (a && typeof a === 'object' && !a.txid && !a.confirmations) a = undefined; // a map without this txid
    if (a === undefined || a === null) {
      const next = [recordPlan[0], extPlan[0]].find((st) => st && st !== 'ok');
      a = next && next.throws && next.throws.code === 'TX_NOT_FOUND' ? 'missing' : { txid, confirmations: 1, confirmed: true };
    }
    if (a === 'missing') throw thrown({ message: 'Transaction not found', statusCode: 404, code: 'TX_NOT_FOUND' });
    if (a === 'unavailable') throw thrown({ message: 'tx status unavailable', statusCode: 502, code: 'RPC_UNAVAILABLE' });
    return a;
  },
  async recordPaymentCombined(jobId, txid) {
    log({ call: 'recordPaymentCombined', jobId, txid });
    const step = recordPlan.length ? recordPlan.shift() : 'ok';
    if (step === 'ok') { recordLands(txid); return { data: { ok: true } }; }
    if (step.lands) recordLands(txid);
    throw thrown(step.throws);
  },
};

class FakeAgent {
  constructor(opts) { this.opts = opts; this.client = client; this._client = client; }
  async authenticate() { log({ call: 'authenticate' }); }
  stop() {}
  async createJob(args) { log({ call: 'createJob', args }); return jobView(); }
  async sendMultiPayment(outputs) {
    log({ call: 'sendMultiPayment', outputs });
    const s = scenario.send || {};
    if (s.kill) process.kill(process.pid, 'SIGKILL');
    if (s.waitFor) {
      const until = Date.now() + 30_000;
      while (!fs.existsSync(s.waitFor) && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    }
    if (s.throws) throw thrown(s.throws);
    if (s.returns !== undefined) return s.returns;
    return s.txid;
  }
}

// Final review I4: the seller's deposit-report endpoint (a plain fetch, not the SDK).
const depositPlan = Array.isArray(scenario.depositReport) ? scenario.depositReport.slice() : [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  if (String(url).endsWith('/j41/deposit/report')) {
    let body = {};
    try { body = JSON.parse(init.body || '{}'); } catch { body = {}; }
    log({ call: 'depositReport', url: String(url), txid: body.txid });
    const step = depositPlan.length ? depositPlan.shift() : { status: 200, body: { credited: true } };
    if (step.throws) throw new Error(step.throws);
    return { status: step.status, ok: step.status >= 200 && step.status < 300, json: async () => step.body || {} };
  }
  log({ call: 'fetch', url: String(url) });
  return realFetch(url, init);
};

const sdkPath = require.resolve('@junction41/sovagent-sdk/dist/index.js');
const real = require(sdkPath);
const fake = Object.create(real);
Object.defineProperty(fake, 'J41Agent', { value: FakeAgent, enumerable: true });
if (scenario.sdkFlagged) Object.defineProperty(fake, 'BROADCAST_OUTCOME_FLAGGED', { value: true, enumerable: true });
require.cache[sdkPath].exports = fake;

if (scenario.tty) Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });

const cli = require('../../src/cli.js');
cli.program.parseAsync(['node', 'cli.js', ...process.argv.slice(2)]).then(
  () => process.exit(process.exitCode || 0),
  (e) => { console.error(`DRIVER: ${e && e.stack}`); process.exit(3); },
);
