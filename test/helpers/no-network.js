'use strict';
/**
 * `npm test` preloads this: no test reaches another computer. A connection that isn't to this one is refused before anything
 * leaves, its name isn't even looked up, and stderr names the test. (A test once asked the live site, and passed.) It holds for
 * the Node programs that a test starts too, also where the test gives them an environment of their own.
 */
const childProcess = require('node:child_process');
const net = require('node:net');
const path = require('node:path');
const { promisify } = require('node:util');

const ROOT = path.join(__dirname, '..', '..');
const isHere = (host) => /^(?:localhost|(?:::ffff:)?127\.[\d.]+|0\.0\.0\.0|::1?)$/i.test(host);

// Node sets this for the process of a test file. Whatever that starts takes the name over.
if (process.env.NODE_TEST_CONTEXT) process.env.J41_TEST_FILE ||= path.relative(ROOT, process.argv[1] || '');

function refusal(host) {
  const who = process.env.J41_TEST_FILE || process.argv.slice(1, 3).join(' ');
  const message = `${who}: ${host} isn't this computer, and no test may reach another one`;
  process.stderr.write(`[no-network] ${message}\n`);
  return Object.assign(new Error(message), { code: 'ECONNREFUSED', syscall: 'connect' });
}

const { connect } = net.Socket.prototype;
net.Socket.prototype.connect = function guarded(...args) {
  const isNormal = Array.isArray(args[0]); // as net.connect passes them on: [options, callback]
  const first = isNormal ? args[0][0] : args[0];
  const o = first && typeof first === 'object' ? first : { host: typeof args[1] === 'string' ? args[1] : undefined };
  const isPinned = o.lookup && !net.isIP(o.host);
  if (o.path || !o.host || (isHere(o.host) && !isPinned)) return connect.apply(this, args);
  if (!isPinned) {
    process.nextTick(() => this.destroy(refusal(o.host)));
    return this;
  }
  // Who pins an address asks nobody, and connects to what it named.
  const lookup = (name, how, done) => o.lookup(name, how, (e, found, family) => {
    const other = !e && [found].flat().map((a) => a.address ?? a).find((a) => !isHere(a));
    done(other ? refusal(`${name} (${other})`) : e, found, family);
  });
  const pinned = { ...o, lookup };
  if (isNormal) args[0][0] = pinned; else args[0] = pinned;
  return connect.apply(this, args);
};

// ── what a test starts ──────────────────────────────────────────────────────

const PRELOAD = `--require ${JSON.stringify(__filename)}`;
const withGuard = (options) => (options?.includes(PRELOAD) ? options : `${PRELOAD} ${options || ''}`.trim());
process.env.NODE_OPTIONS = withGuard(process.env.NODE_OPTIONS);

const guardedEnv = (env) => ({ ...env, J41_TEST_FILE: process.env.J41_TEST_FILE, NODE_OPTIONS: withGuard(env.NODE_OPTIONS) });
const guarded = (start) => (...args) => start(...args.map((a) => (a?.env ? { ...a, env: guardedEnv(a.env) } : a)));
for (const name of ['spawn', 'fork', 'exec', 'execFile', 'spawnSync', 'execSync', 'execFileSync']) {
  const start = childProcess[name];
  childProcess[name] = guarded(start);
  if (start[promisify.custom]) childProcess[name][promisify.custom] = guarded(start[promisify.custom]);
}
