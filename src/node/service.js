'use strict';
/**
 * Runs the node apart from the dispatcher: as a service of the user where Linux has systemd, else with a small process of ours (keeper.js).
 * Either way it is started again after a breakdown, and stays off after the third within an hour.
 */
const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const files = require('../disk-files');
const { untrusted } = require('../untrusted');
const { noteOf, socketOf } = require('./keeper');
const refuse = require('./refuse');
const { envOf, nameOf } = require('./settings');

const RESTART_MS = 10_000;
const STOP_MS = 5 * 60_000;
const no = (message) => refuse('NODE_SERVICE', message);
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

// ── systemd ──
/** Where a program runs without a login (cron, a service), the way to the user's systemd is missing, although it is there. */
function busEnv() {
  const dir = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.()}`;
  return { ...process.env, XDG_RUNTIME_DIR: dir, DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS || `unix:path=${dir}/bus` };
}
const run = (command, args) => new Promise((done, fail) => {
  execFile(command, args, { env: busEnv(), timeout: STOP_MS + 30_000 }, (e, out, err) => {
    if (e) fail(no(`${command} ${args.filter((a) => a !== '--user')[0]} failed: ${untrusted(String(err || e.code || '').trim(), 200)}`));
    else done(out);
  });
});
const systemctl = (...args) => run('systemctl', ['--user', ...args]);

/** 'systemd' where this user has one that answers, else 'process'. */
async function pickKind() {
  if (process.platform !== 'linux') return 'process';
  return systemctl('show', '--property=Version').then(() => 'systemd', () => 'process');
}

const quoted = (s, isCommand) => {
  if (/[\n\r\0]/.test(s)) throw no('The path of the dispatcher\'s folder has a line break in it. A service can\'t be made of that.');
  const t = s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%');
  return `"${isCommand ? t.replace(/\$/g, '$$$$') : t}"`;
};
function unitText({ root, file, args, env }) {
  quoted(root);
  return `[Unit]
Description=Verus node of the Junction41 dispatcher
StartLimitIntervalSec=3600
StartLimitBurst=3

[Service]
Type=exec
${Object.entries(env).map(([k, v]) => `Environment=${quoted(`${k}=${v}`)}`).join('\n')}
ExecStart=${[file, ...args].map((a) => quoted(a, true)).join(' ')}
Restart=on-failure
RestartSec=10
TimeoutStopSec=300
UMask=0077

[Install]
WantedBy=default.target
`;
}

function bySystemd(root) {
  const unit = `${nameOf(root)}.service`;
  const file = path.join(root, unit);
  const show = async (key) => (await systemctl('show', unit, `--property=${key}`)).trim().split('=')[1];
  return {
    async is() {
      const state = await show('ActiveState');
      return { isActive: ['active', 'activating', 'reloading', 'deactivating'].includes(state), hasGivenUp: state === 'failed' };
    },
    async start(o) {
      files.replace(file, unitText({ root, env: { HOME: envOf(root).HOME, LC_ALL: 'C' }, ...o }));
      await systemctl('enable', file); // from now on it comes with the user's login, or with the computer (see `lingers`)
      await systemctl('daemon-reload');
      await systemctl('reset-failed', unit).catch(() => {}); // the breakdowns of before don't count
      await systemctl('start', unit);
    },
    async stop() {
      if (!files.ifThere(() => fs.statSync(file))) return;
      await systemctl('disable', '--now', unit);
    },
  };
}

// ── a process of ours ──
/** Asks the keeper. null: there is none. */
function askKeeper(root, word, ms) {
  return new Promise((done) => {
    const c = net.connect(socketOf(root));
    let said = '';
    const end = (v) => { c.destroy(); done(v); };
    c.setTimeout(ms, () => end(said));
    c.once('connect', () => c.write(`${word}\n`));
    c.on('data', (d) => { said += d; });
    c.once('close', () => end(said));
    c.once('error', () => end(null));
  });
}
function byKeeper(root, restartMs) {
  const runs = async () => await askKeeper(root, 'is', 3000) !== null;
  return {
    async is() {
      const isActive = await runs();
      return { isActive, hasGivenUp: !isActive && fs.existsSync(noteOf(root)) };
    },
    async start({ file, args }) {
      try { fs.accessSync(file, fs.constants.X_OK); } catch { throw no(`The node's program isn't at ${file}. j41-dispatcher node setup gets it.`); }
      if (await runs()) return;
      fs.rmSync(noteOf(root), { force: true });
      const keeper = spawn(process.execPath, [require.resolve('./keeper'), root, JSON.stringify({ file, args, restartMs })], { cwd: root, detached: true, stdio: 'ignore', windowsHide: true, env: envOf(root) });
      keeper.unref();
      for (let i = 0; i < 100; i += 1) {
        if (await runs() || keeper.exitCode === 0) return;
        await wait(50);
      }
      throw no('The process that looks after the node didn\'t start.');
    },
    async stop() {
      const until = Date.now() + STOP_MS;
      // An empty answer: the keeper ended just then by itself. The next question finds nobody.
      for (let said = ''; said !== null && !said.includes('stopped');) {
        if (Date.now() >= until) throw no('The node didn\'t end within five minutes.');
        said = await askKeeper(root, 'stop', until - Date.now());
      }
      fs.rmSync(noteOf(root), { force: true });
    },
  };
}

/** {is() → {isActive, hasGivenUp}, start({file, args}), stop()}. `stop` returns when the node has ended. It stays off until `start`. */
const createService = ({ root, kind, restartMs = RESTART_MS }) => (kind === 'systemd' ? bySystemd(root) : byKeeper(root, restartMs));

// ── after the user logs out ──
/** Does a service of the user go on without them, and start with the computer? null where that can't be said. */
const lingers = () => run('loginctl', ['show-user', os.userInfo().username, '--property=Linger']).then((s) => s.trim() === 'Linger=yes', () => null);
const makeLinger = () => run('loginctl', ['enable-linger']);

module.exports = { createService, lingers, makeLinger, pickKind, unitText };
