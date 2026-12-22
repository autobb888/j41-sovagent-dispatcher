'use strict';
/**
 * Loaded with `--require` into every process of the whole run: Junction41, both dispatchers, their workers and commands.
 *
 *  - The clock: `Date` runs J41_RIG_CLOCK's number of ms ahead of the computer's, and jumps when the rig writes another one.
 *    Postgres does the same (rig.js), and the blocks of the stand-in node follow. Timers and performance.now() don't jump.
 *  - No other computer: test/helpers/no-network.js.
 *  - A seller's address is http://<name>.rig.test:8080 (a dispatcher refuses a listing on 127.0.0.1): those names are this
 *    computer's. Junction41 in its test mode may fetch from 127.0.0.1:8080 and :3000 only, so J41_RIG_DOORS={"8080": <port>, …}
 *    says where those lead, and each run has doors of its own. J41_RIG_IP is an address that leads here too (containers.js).
 *  - A seller who cheats (cheat.js), for as long as `cheat` is in their home.
 *  - A payment that Junction41 isn't told of, for as long as `untold` is in the buyer's home.
 *  - With J41_RIG_OPENER=1, a buyer's dispatcher that is killed while it opens data (opener.js).
 *  - The dispatcher asks neither Docker nor secure-setup, which would look at this computer and change it. With J41_RIG_DOCKER=1
 *    it asks both (containers.js), and writes what its workers asked it to sign to `signed.jsonl` in its home.
 */
const fs = require('node:fs');
const http = require('node:http');
const Module = require('node:module');
const net = require('node:net');
const path = require('node:path');

require('../helpers/no-network');

const { J41_RIG_CLOCK: clockFile, J41_RIG_DOORS: doorsText } = process.env;

if (clockFile) {
  const RealDate = Date;
  const realNow = Date.now;
  let ahead = 0;
  let lookedAt = -Infinity;
  const now = () => {
    const at = performance.now();
    if (at - lookedAt > 50) {
      lookedAt = at;
      try { ahead = Number(fs.readFileSync(clockFile, 'utf8')) || 0; } catch { /* being written */ }
    }
    return realNow() + ahead;
  };
  class RigDate extends RealDate {
    constructor(...args) { if (args.length === 0) super(now()); else super(...args); }
    static now() { return now(); }
  }
  // `Date()` without `new` gives a text.
  globalThis.Date = new Proxy(RigDate, { apply: () => new RigDate().toString() });
  // Node writes the header `Date` of an answer by a clock of its own, and a dispatcher compares it with its own time.
  const { emit } = http.Server.prototype;
  http.Server.prototype.emit = function withRigDate(event, ...args) {
    if (event === 'request') args[1].setHeader('Date', new Date().toUTCString());
    return emit.call(this, event, ...args);
  };
}

const isRigName = (name) => /^[a-z0-9-]+\.rig\.test$/i.test(String(name)) || name === process.env.J41_RIG_IP;
for (const dns of [require('node:dns').promises, require('node:dns/promises')]) {
  const { resolve4, lookup } = dns;
  dns.resolve4 = async (name, ...rest) => (isRigName(name) ? ['127.0.0.1'] : resolve4(name, ...rest));
  dns.lookup = async (name, how, ...rest) => {
    if (!isRigName(name)) return lookup(name, how, ...rest);
    const found = { address: '127.0.0.1', family: 4 };
    return how?.all ? [found] : found;
  };
}
Module.syncBuiltinESMExports(); // for `import { resolve4 } from 'dns/promises'`

if (doorsText) {
  const doors = JSON.parse(doorsText);
  const { connect } = net.Socket.prototype;
  net.Socket.prototype.connect = function toDoor(...args) {
    const o = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (o && typeof o === 'object') {
      if (doors[o.port]) o.port = doors[o.port];
      if (isRigName(o.host)) o.host = '127.0.0.1';
    }
    return connect.apply(this, args);
  };
}

if (process.env.J41_RIG_DISPATCHER) {
  // While this home has a file `untold`, Junction41 doesn't hear of a payment that left: the line is cut just then.
  const { fetch } = globalThis;
  globalThis.fetch = async function fetchOrNot(url, options) {
    if (options?.method === 'POST' && /\/payment-combined$/.test(String(url)) && fs.existsSync(path.join(process.env.HOME, 'untold'))) throw new TypeError('fetch failed');
    return fetch(url, options);
  };
  const load = Module._load;
  const { Worker } = require('node:worker_threads');
  class CheatingWorker extends Worker {
    constructor(file, options) {
      let cheat = null;
      try { cheat = fs.readFileSync(path.join(process.env.HOME, 'cheat'), 'utf8'); } catch { /* an honest seller */ }
      const isSealing = cheat && options?.workerData?.what === 'seal';
      super(file, isSealing ? { ...options, execArgv: ['--require', path.join(__dirname, 'cheat.js')], workerData: { ...options.workerData, cheat } } : options);
    }
  }
  const opener = process.env.J41_RIG_OPENER ? require('./opener') : (request, loaded) => loaded;
  const { J41_RIG_DOCKER } = process.env;
  const watched = (loaded) => {
    const { SignChannelHost } = loaded;
    const { _handle } = SignChannelHost.prototype;
    SignChannelHost.prototype._handle = async function andNoted(req) {
      const answer = await _handle.call(this, req);
      const { type, kind, message } = req.params ?? {};
      fs.appendFileSync(path.join(process.env.HOME, 'signed.jsonl'), `${JSON.stringify({ jobId: this.jobId, method: req.method, what: type ?? kind ?? String(message).split(/[\n|:]/)[0].slice(0, 60), ok: answer.ok, error: answer.error })}\n`);
      return answer;
    };
    return loaded;
  };
  let isWatched = false;
  const fine = { success: true, passed: true, score: 10, mode: 'rig', log: [], checks: [] };
  Module._load = function rigLoad(request, parent, isMain) {
    if (J41_RIG_DOCKER) {
      const loaded = load.call(this, request, parent, isMain);
      if (isWatched || !/\/sign-channel-host(?:\.js)?$/.test(request)) return loaded;
      isWatched = true;
      return watched(loaded);
    }
    if (request === '@junction41/secure-setup') return { setup: async () => fine, quickCheck: async () => fine };
    if (request === 'dockerode') return function Docker() { throw new Error('the rig has no Docker'); };
    const loaded = opener(request, load.call(this, request, parent, isMain));
    if (request === 'node:worker_threads') return { ...loaded, Worker: CheatingWorker };
    if (request !== 'child_process' && request !== 'node:child_process') return loaded;
    return { ...loaded, execFileSync: (file, ...rest) => (file === 'docker' ? '127.0.0.1\n' : loaded.execFileSync(file, ...rest)) };
  };
}
