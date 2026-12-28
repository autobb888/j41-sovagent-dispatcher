'use strict';
/**
 * Counts what signs in the programs of a run. `countingEnv(file)` is the environment that loads it into a program, `readCount(file)` says what was
 * counted there. Each line of that file is JSON:
 *
 *   {program, id}      a program that has this loaded, with the id that its parent gave it. A thread has a line of its own.
 *   {started, id}      a program that one of them started. Without a line {program} of the same id it didn't count, whatever it did
 *   {call, from}       a call of our own signing code, or an answer of the Verus node to one that signs, and the first line of ours that led to it, or
 *                      of the package where there is none
 *
 * No line has a parameter. It wraps the functions as their files are loaded, so it has to be there before they are.
 */
const childProcess = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const { promisify } = require('node:util');
const { isMainThread } = require('node:worker_threads');

const ROOT = path.join(__dirname, '..', '..');
const PRELOAD = `--require ${JSON.stringify(__filename)}`;

/** By the end of its path: the functions of a file, each with the object that has it. `isLibrary`: there are two copies, the SDK's and our own. */
const WATCHED = [
  { file: '/@bitgo/utxo-lib/dist/src/ecpair.js', isLibrary: true, functions: (ECPair) => ({ 'ECPair.prototype.sign': ECPair.prototype, 'ECPair.fromWIF': ECPair }) },
  { file: '/@bitgo/utxo-lib/dist/src/transaction_builder.js', isLibrary: true, functions: (TransactionBuilder) => ({ 'TransactionBuilder.prototype.sign': TransactionBuilder.prototype }) },
  { file: '/@noble/curves/secp256k1.js', isLibrary: true, functions: ({ secp256k1 }) => ({ 'secp256k1.sign': secp256k1, 'secp256k1.getSharedSecret': secp256k1 }) },
  { file: '/src/signer/light.js', functions: (light) => ({ lightKey: light, throwawayKey: light }) },
  { file: '/src/signer/full.js', functions: (full) => ({ fullKey: full }) },
  { file: '/src/signer/light-package.js', functions: (light) => ({ openLight: light }) },
];
const COPIES = ['SDK', 'own'];
const NODE_SIGNS = ['signmessage', 'signdata', 'signrawtransaction', 'updateidentity'];
/** Every name that a line {call} can have. */
const NAMES = {
  libraries: ['ECPair.prototype.sign', 'ECPair.fromWIF', 'TransactionBuilder.prototype.sign', 'secp256k1.sign', 'secp256k1.getSharedSecret'].flatMap((name) => COPIES.map((copy) => `${name} (${copy})`)),
  ours: ['lightKey', 'throwawayKey', 'fullKey', 'openLight'],
  node: NODE_SIGNS.map((method) => `node: ${method}`),
};

const withPreload = (options) => (options?.includes(PRELOAD) ? options : `${PRELOAD} ${options ?? ''}`.trim());
/** `env`, or what has to be added to one ({}), for a program that is to be counted in `file`. */
const countingEnv = (file, env = process.env) => ({ ...env, COUNT_IN: file, NODE_OPTIONS: withPreload(env.NODE_OPTIONS) });

/** {lines, calls: {name: how often}, programs: names, silent: the names of those that were started and didn't count} */
function readCount(file) {
  const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
  const calls = {};
  for (const { call } of lines) if (call) calls[call] = (calls[call] ?? 0) + 1;
  const counted = new Set(lines.filter((l) => l.program).map((l) => l.id));
  return { lines, calls, programs: lines.filter((l) => l.program).map((l) => l.program), silent: lines.filter((l) => l.started && !counted.has(l.id)).map((l) => l.started) };
}

const slashes = (file) => String(file).split(path.sep).join('/');

/** A file as it is called in this repo, or in its package: `src/cli.js`, also in a dispatcher that npm installed. */
function nameOf(file) {
  const inPackage = slashes(file).split('/node_modules/');
  if (inPackage.length > 1) return inPackage.pop().replace(/^@junction41\/dispatcher\//, '');
  return file.startsWith(ROOT) ? slashes(path.relative(ROOT, file)) : path.basename(file);
}
const isOurs = (file) => !slashes(file).includes('/node_modules/') || /\/node_modules\/@junction41\/dispatcher\/(?!.*\/node_modules\/)/.test(slashes(file));

/** The first line of our code that led here, or of any. */
function caller() {
  const { prepareStackTrace, stackTraceLimit } = Error;
  Error.stackTraceLimit = 200;
  Error.prepareStackTrace = (_e, sites) => sites.map((s) => [s.getFileName(), s.getLineNumber()]);
  const { stack: sites } = new Error();
  Object.assign(Error, { prepareStackTrace, stackTraceLimit });
  const files = sites.filter(([file]) => file && path.isAbsolute(file) && file !== __filename);
  const [file, line] = files.find(([f]) => isOurs(f)) ?? files[0] ?? ['?', 0];
  return `${nameOf(file)}:${line}`;
}

/** From here on this program counts in `file`. */
function count(file) {
  const note = (line) => fs.appendFileSync(file, `${JSON.stringify(line)}\n`);
  const isWatched = (at) => WATCHED.find((w) => slashes(at).endsWith(w.file));
  const early = Object.keys(require.cache).filter(isWatched);
  if (early.length) throw new Error(`count-own-signing.js has to be loaded before ${early.join(', ')}`);

  const [, script = '[eval]', command] = process.argv;
  const isCommand = /\/(?:cli|j41-dispatcher)(?:\.js)?$/.test(slashes(script)) && /^[a-z][a-z-]*$/.test(command ?? '');
  // A thread doesn't know yet what it will run.
  note({ program: isMainThread ? `${path.basename(script)}${isCommand ? ` ${command}` : ''}` : '(thread)', id: process.env.COUNT_ID });

  const { load } = Module.prototype;
  Module.prototype.load = function counted(at) {
    load.call(this, at);
    const watched = isWatched(at);
    for (const [name, on] of Object.entries(watched?.functions(this.exports) ?? {})) {
      const key = name.split('.').pop();
      const call = watched.isLibrary ? `${name} (${slashes(at).includes('/sovagent-sdk/dist/node_modules/') ? COPIES[0] : COPIES[1]})` : name;
      if (typeof on[key] !== 'function') throw new Error(`count-own-signing.js: ${at} has no ${name} any more`);
      on[key] = new Proxy(on[key], { apply: (f, self, args) => { note({ call, from: caller() }); return Reflect.apply(f, self, args); } });
    }
    if (slashes(at).endsWith('/src/node/index.js')) this.exports.createNode = countingNode(this.exports.createNode, note);
  };

  // What it starts gets this too, also where that has an environment of its own, and an id by which its line is found.
  const { COUNT_IN } = process.env;
  process.env.NODE_OPTIONS = withPreload(process.env.NODE_OPTIONS);
  const counting = (start) => (...args) => {
    const { COUNT_ID } = process.env;
    const id = randomUUID();
    note({ started: path.basename(String(args[0]).split(' ')[0]), id });
    process.env.COUNT_ID = id;
    try {
      return start(...args.map((a) => (a?.env ? { ...a, env: { ...a.env, COUNT_IN, COUNT_ID: id, NODE_OPTIONS: withPreload(a.env.NODE_OPTIONS) } } : a)));
    } finally {
      if (COUNT_ID === undefined) delete process.env.COUNT_ID; else process.env.COUNT_ID = COUNT_ID;
    }
  };
  for (const name of ['spawn', 'fork', 'exec', 'execFile', 'spawnSync', 'execSync', 'execFileSync']) {
    const start = childProcess[name];
    childProcess[name] = counting(start);
    if (start[promisify.custom]) childProcess[name][promisify.custom] = counting(start[promisify.custom]);
  }
}

/** A node whose signatures are counted: each that it answered. */
const countingNode = (createNode, note) => (...o) => {
  const node = createNode(...o);
  return {
    ...node,
    async call(method, ...rest) {
      const from = caller();
      const answer = await node.call(method, ...rest);
      if (NODE_SIGNS.includes(method)) note({ call: `node: ${method}`, from });
      return answer;
    },
  };
};

if (process.env.COUNT_IN) count(process.env.COUNT_IN);

module.exports = { NAMES, countingEnv, readCount };
