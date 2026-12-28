'use strict';
/**
 * The Verus node of this dispatcher, for the rest of the program:
 *
 *   node.state()                               at once: {code, line, isReady, isUp, …}. `isReady`: good for money. `isUp`: good for texts.
 *   node.call(method, params, {timeoutMs})     an answer of the node, or an error with a code. Only what is in METHODS.
 *   node.look()                                looks now, and returns state()
 *   node.watch()                               looks every 30 seconds from now on. Returns what ends that.
 *   node.start(), node.stop()
 *
 * Every error has a `code`, and `wasSent`: true means that the node may have done it although no answer came.
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { createConnection } = require('./connection');
const refuse = require('./refuse');
const { DAEMON } = require('./release');
const { createService } = require('./service');
const settings = require('./settings');
const { compare, judge } = require('./state');
const { WALLET_CALLS } = require('./wallet-calls');

/** What may be asked, and what that needs: 'up' or 'ready'. Whatever spends or writes on the chain is 'ready'. With the wallet: {needs, check}. */
const METHODS = { ...WALLET_CALLS, ...Object.fromEntries([
  'getinfo', 'getblockcount', 'getblockhash', 'getblock', 'getidentity', 'getidentitycontent', 'getcurrency', 'getvdxfid',
  'getrawtransaction', 'decoderawtransaction', 'gettxout', 'getaddressutxos', 'getaddressmempool', 'verifymessage',
].map((name) => [name, 'up'])) };

const LOOK_MS = 30_000;
const STALE_MS = 2 * 60_000; // after four looks that didn't come, nobody knows how it is
const COMPARE_MS = { good: 5 * 60_000, else: 55_000 }; // two public servers answer this, so not at every look
const LOOK_TIMEOUT_MS = 15_000;

/** What the running node was started with, or null where the system doesn't say (Windows). */
function argsOfRunning(root) {
  if (process.platform === 'win32') return null;
  const pid = Number(fs.readFileSync(path.join(settings.dataDir(root), 'verusd.pid'), 'utf8'));
  if (!(pid > 1)) throw refuse('NODE_AWAY', 'The node doesn\'t say its process.');
  if (process.platform === 'linux') return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
  return execFileSync('ps', ['-ww', '-o', 'args=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 }).trim().split(/\s+(?=-)/);
}

const freeIn = (root) => { try { const f = fs.statfsSync(root); return f.bavail * f.bsize; } catch { return null; } };

const notReady = (code, line, more) => ({ code, line, isReady: false, isUp: false, isRed: false, isSetUp: true, warnings: [], height: null, peers: null, version: null, comparedWith: [], ...more });

/**
 * @param {object} o
 * @param {string} o.root - `verus/<network>/` in the dispatcher's folder
 * @param {'verustest'|'verus'} o.network
 * @param {() => Promise<object>} o.junction41 - the data of GET /v1/tx/info
 * @param {((method: string, params: any[]) => Promise<any>)|null} [o.ask] - the second source ([chain] rpc_url), if there is one
 * @param {(line: string) => void} [o.say] - what changed, for the log
 */
function createNode({
  root, network, junction41, ask = null, say = () => {}, now = Date.now, methods = METHODS, lookMs = LOOK_MS,
  service = null, tell = createConnection({ root, network }), runningArgs = argsOfRunning, freeBytes = freeIn,
}) {
  let last = null; // {state, at}
  let compared = null;
  let askedAt = 0;
  let looking = null;
  let said = null;
  const serviceOf = (note) => service ?? createService({ root, kind: note.service });

  /** Why there is nothing to look at, or null. */
  function without() {
    let note;
    try { note = settings.readNote(root); } catch (e) { return notReady(e.code, e.message, { isRed: true }); }
    if (!note?.isSetUp) return notReady('NODE_NOT_SET_UP', note ? 'The setup of the node isn\'t finished. j41-dispatcher node setup goes on where it stopped.' : 'There is no Verus node here. j41-dispatcher node setup', { isSetUp: false });
    if (settings.isMoved(root, note)) return notReady('NODE_MOVED', 'The dispatcher\'s folder was copied or moved, and a node belongs to one dispatcher only. j41-dispatcher node setup gives this one a name, a port and a login of its own.', { isRed: true });
    return null;
  }

  async function facts() {
    const note = settings.readNote(root);
    const f = { network, isWanted: note.isWanted === true, freeBytes: freeBytes(root), info: null };
    try {
      f.info = await tell('getinfo', [], { timeoutMs: LOOK_TIMEOUT_MS });
      const has = runningArgs(root);
      if (has) f.missing = settings.SAFE.filter((a) => !has.includes(a));
      if (now() - askedAt > (compared?.isSame ? COMPARE_MS.good : COMPARE_MS.else)) {
        askedAt = now();
        const is = await compare({ blocks: f.info.blocks, hashAt: (h) => tell('getblockhash', [h], { timeoutMs: LOOK_TIMEOUT_MS }), junction41, ask });
        if (is && is.isSame !== null) compared = { ...is, at: now() };
        else if (is) compared = { ...compared, theirHeight: is.theirHeight };
      }
      f.compared = compared;
    } catch (e) {
      f.info = null;
      f.fault = { code: e.code, message: e.message };
      f.service = await serviceOf(note).is().catch(() => null);
    }
    return f;
  }

  function state() {
    const none = without();
    if (none) return none;
    if (!last || now() - last.at > STALE_MS) return notReady('NODE_NOT_LOOKED', 'The node hasn\'t been looked at yet.');
    return last.state;
  }

  const look = () => {
    looking ??= (async () => {
      if (!without()) last = { state: { ...judge(await facts(), now()), isSetUp: true }, at: now() };
      const s = state();
      if (s.code !== said) { said = s.code; if (s.isSetUp) say(s.line); }
      return s;
    })().finally(() => { looking = null; });
    return looking;
  };

  async function call(method, params = [], { timeoutMs } = {}) {
    if (typeof method !== 'string' || !Object.hasOwn(methods, method)) throw refuse('NODE_METHOD', 'The dispatcher doesn\'t ask its node for that.', { wasSent: false });
    const { needs = methods[method], check } = methods[method];
    check?.(params);
    const s = state().code === 'NODE_NOT_LOOKED' ? await look() : state();
    if (!(needs === 'ready' ? s.isReady : s.isUp)) throw refuse(s.code, s.line, { wasSent: false });
    return tell(method, params, { timeoutMs });
  }

  async function start() {
    const none = without();
    if (none) throw refuse(none.code, none.line);
    const note = settings.readNote(root);
    const svc = serviceOf(note);
    if (note.isWanted && (await svc.is()).isActive) return;
    const port = await settings.freePort(root, note.port);
    settings.writeConf(root, network, port);
    settings.writeNote(root, { port, isWanted: true });
    [last, compared, askedAt] = [null, null, 0];
    await svc.start({ file: path.join(root, 'bin', note.version, DAEMON), args: settings.argsOf(root, network) });
  }

  /** Returns when it has ended. It stays off, also after a restart of the computer, until `start`. */
  async function stop() {
    const note = settings.readNote(root);
    if (!note) return;
    settings.writeNote(root, { isWanted: false });
    if (process.platform === 'win32') await tell('stop', []).catch(() => {}); // Windows knows no way to ask a program to end
    await serviceOf(note).stop();
    last = null;
  }

  /** `after` gets each new state. */
  function watch(after = () => {}) {
    let timer = null;
    let isOver = false;
    const round = async () => {
      await look().then(after).catch(() => {});
      if (isOver) return;
      timer = setTimeout(round, lookMs);
      timer.unref();
    };
    round();
    return () => { isOver = true; clearTimeout(timer); };
  }

  return { state, look, call, watch, start, stop };
}

/** The folder of the node below the dispatcher's own. */
const rootOf = (dispatcherDir, network) => path.join(dispatcherDir, 'verus', network);

module.exports = { createNode, rootOf, METHODS };
