'use strict';
/**
 * Loaded with `--require` into every process of the whole run: Junction41, both dispatchers, their workers and commands.
 *
 *  - The clock: `Date` runs J41_RIG_CLOCK's number of ms ahead of the computer's, and jumps when the rig writes another one.
 *    Postgres does the same (rig.js), and the blocks of the stand-in node follow. Timers and performance.now() don't jump.
 *  - The disk: while the file `free` stands beside the clock, Junction41's disk has as many bytes free as it says.
 *  - No other computer: test/helpers/no-network.js.
 *  - A seller's address is http://<name>.rig.test:8080 (a dispatcher refuses a listing on 127.0.0.1): those names are this
 *    computer's. Junction41 in its test mode may fetch from 127.0.0.1:8080 and :3000 only, so J41_RIG_DOORS={"8080": <port>, …}
 *    says where those lead, and each run has doors of its own.
 *  - A seller who cheats (cheat.js), for as long as `cheat` is in their home.
 *  - With J41_RIG_OPENER=1, a buyer's dispatcher that is killed while it opens data (opener.js).
 *  - The dispatcher asks neither Docker nor secure-setup, which would look at this computer and change it. With J41_RIG_DOCKER=1 it
 *    has Docker, for a run whose jobs are in real containers.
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

if (clockFile) {
  const { promises } = fs;
  const { statfs } = promises;
  promises.statfs = async (...args) => {
    const is = await statfs(...args);
    try { is.bavail = Math.floor(Number(fs.readFileSync(path.join(path.dirname(clockFile), 'free'), 'utf8')) / is.bsize); } catch { /* the computer's own */ }
    return is;
  };
}

const isRigName = (name) => /^[a-z0-9-]+\.rig\.test$/i.test(String(name));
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
  const load = Module._load;
  const { Worker } = require('node:worker_threads');
  const cheatOf = () => { try { return fs.readFileSync(path.join(process.env.HOME, 'cheat'), 'utf8'); } catch { return null; } }; // null: an honest seller
  /** For the list of a skill's files: as long as the file is, and not the same. */
  const anotherByte = ({ path: name, bytes }) => ({ path: name, bytes: Uint8Array.from(bytes, (b, i) => (i ? b : b ^ 1)) });
  class CheatingWorker extends Worker {
    constructor(file, options) {
      const cheat = cheatOf();
      const isSealing = cheat && options?.workerData?.what === 'seal';
      super(file, isSealing ? { ...options, execArgv: ['--require', path.join(__dirname, 'cheat.js')], workerData: { ...options.workerData, cheat } } : options);
    }
  }
  const opener = process.env.J41_RIG_OPENER ? require('./opener') : (request, loaded) => loaded;
  const fine = { success: true, passed: true, score: 10, mode: 'rig', log: [], checks: [] };
  Module._load = function rigLoad(request, parent, isMain) {
    if (request === '@junction41/secure-setup') return { setup: async () => fine, quickCheck: async () => fine };
    if (request === 'dockerode' && !process.env.J41_RIG_DOCKER) return function Docker() { throw new Error('the rig has no Docker'); };
    const loaded = opener(request, load.call(this, request, parent, isMain));
    if (request === 'node:worker_threads') return { ...loaded, Worker: CheatingWorker };
    if (request === '@junction41/sovagent-sdk/sovskills') return { ...loaded, fileList: (files, h) => loaded.fileList(cheatOf() === 'list' ? files.map(anotherByte) : files, h) };
    if (process.env.J41_RIG_DOCKER || (request !== 'child_process' && request !== 'node:child_process')) return loaded;
    // The worker of a sealed hire gets few variables and no `node` from PATH: it needs the clock of the rig too.
    const clocked = (o) => ({ ...o, env: { ...o.env, J41_ALLOW_INSECURE: '1', J41_RIG_CLOCK: process.env.J41_RIG_CLOCK, NODE_OPTIONS: `--require ${JSON.stringify(__filename)}` } });
    return {
      ...loaded, execFileSync: (file, ...rest) => (file === 'docker' ? '127.0.0.1\n' : loaded.execFileSync(file, ...rest)),
      spawn: (file, args, o) => loaded.spawn(file, args, file === process.execPath && /job-agent\.js$/.test(args?.[0]) && !o?.env?.J41_RIG_CLOCK ? clocked(o) : o),
    };
  };
}
