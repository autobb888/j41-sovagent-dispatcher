'use strict';
/**
 * Keeps the node running where there is no systemd for the user: macOS, Windows, and some Linux. A small process of its own (service.js starts
 * it), so the node lives on when the dispatcher ends. It starts the node again when that breaks down, and leaves it off after the third time
 * within an hour. Whoever wants to know or to stop it, asks at its socket, so no process is ever stopped by a number that may be another's by now.
 * The socket goes with the node's folder. So when somebody deletes that folder, the keeper ends the node and itself: nobody else could any more.
 *
 * node keeper.js <folder> <{"file", "args", "restartMs"} as JSON>
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { envOf, nameOf } = require('./settings');

const HOUR = 60 * 60_000;
const MOST_CRASHES = 3;
const KILL_MS = 4 * 60_000; // writing the chain to a slow disk takes its time
const LOOK_MS = 60_000;

const socketOf = (root) => (process.platform === 'win32' ? `\\\\.\\pipe\\${nameOf(root)}` : path.join(root, 'keeper.sock'));
const noteOf = (root) => path.join(root, 'keeper.json');

/** Is the folder that we run in deleted? One that was only moved isn't. The path says nothing: another folder may be there by now. */
const isFolderGone = () => { try { fs.realpathSync.native('.'); return false; } catch (e) { return e.code === 'ENOENT'; } };

function keep(root, { file, args, restartMs, lookMs = LOOK_MS }) {
  const crashes = [];
  const waiting = []; // who asked us to stop
  let child = null;
  let isStopping = false;
  let isOver = false;

  const end = (hasGivenUp) => {
    isOver = true;
    if (hasGivenUp) fs.writeFileSync(noteOf(root), JSON.stringify({ hasGivenUp }), { mode: 0o600 });
    for (const c of waiting) c.end('stopped\n');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000);
  };
  const run = () => {
    if (isFolderGone()) return process.exit(0); // not `end`: that would take the socket and the note of a new folder's keeper
    if (isStopping) return end(false);
    const out = fs.openSync(path.join(root, 'verusd.out'), 'w', 0o600);
    child = spawn(file, args, { cwd: root, env: envOf(root), stdio: ['ignore', out, out], windowsHide: true });
    fs.closeSync(out);
    let hasEnded = false;
    const over = (code) => {
      if (hasEnded) return undefined;
      hasEnded = true;
      child = null;
      if (isFolderGone()) return process.exit(0);
      if (isStopping || code === 0) return end(false);
      crashes.push(Date.now());
      if (crashes.filter((at) => Date.now() - at < HOUR).length >= MOST_CRASHES) return end(true);
      return setTimeout(run, restartMs);
    };
    child.once('exit', over);
    child.once('error', () => over(-1));
    return undefined;
  };
  const stop = () => {
    if (isStopping) return;
    isStopping = true;
    if (!child) return; // between two starts: `run` ends it
    // On Windows this would kill it at once. There whoever stops it has asked the node itself to end.
    if (process.platform !== 'win32') child.kill('SIGTERM');
    setTimeout(() => child?.kill('SIGKILL'), KILL_MS).unref();
  };

  const server = net.createServer((c) => {
    c.on('error', () => {});
    c.once('data', (d) => {
      if (d.toString().trim() !== 'stop') return c.end('runs\n');
      if (isOver) return c.end('stopped\n');
      waiting.push(c);
      return stop();
    });
  });
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, stop);
  setInterval(() => { if (isFolderGone()) stop(); }, lookMs).unref();
  const listen = () => server.listen(socketOf(root), run);
  server.once('error', () => {
    // A socket that is left over from one that was killed, or one that runs: only the first makes room.
    const probe = net.connect(socketOf(root));
    probe.once('connect', () => process.exit(0));
    probe.once('error', () => {
      fs.rmSync(socketOf(root), { force: true });
      server.once('error', () => process.exit(1));
      listen();
    });
  });
  listen();
}

if (require.main === module) keep(process.argv[2], JSON.parse(process.argv[3]));

module.exports = { socketOf, noteOf };
