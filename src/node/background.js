'use strict';
/**
 * The setup of the node beside the command that asked for it: `node setup` as a program of its own, which goes on when the window is closed. However it
 * was started, how far it is stands in `setup.json` in the node's folder while it runs, and why it ended if it failed.
 */
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const files = require('../disk-files');
const { isLeftover } = require('../file-lock');
const { ownerAlive, ownerToken, parseOwner } = require('../steal-gate');
const settings = require('./settings');

const CLI = path.join(__dirname, '..', 'cli.js');
/** In the environment of a setup that startSetup started. */
const OURS = 'J41_NODE_SETUP_IN_BACKGROUND';
const NOTE_MS = 2000;
const END_MS = 10_000;

const noteOf = (root) => path.join(root, 'setup.json');
const logOf = (root) => path.join(root, 'setup.log');
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

function read(root) {
  const text = files.ifThere(() => fs.readFileSync(noteOf(root), 'utf8'));
  try { return JSON.parse(text); } catch { return null; }
}
const write = (root, is) => files.replace(noteOf(root), `${JSON.stringify(is)}\n`);
const isAlive = (is) => Boolean(is?.owner) && !isLeftover(is.owner) && ownerAlive(parseOwner(is.owner)) === true;

/** How far a setup is: {isRunning, step: 'fetch'|'check'|'unpack'|'start'|null, done, total, fault: {code, message, canMakeRoom}|null}. */
function setupNow({ root }) {
  const is = read(root);
  return { isRunning: isAlive(is) && !is.fault, step: is?.step ?? null, done: is?.done ?? 0, total: is?.total ?? 0, fault: is?.fault ?? null };
}

/** In the setup itself: `work` gets `d` with an `onProgress` that notes how far it is, and an error of it is noted too. */
async function noteSetup(d, work) {
  files.makeFolder(d.root);
  let is = { owner: ownerToken(), isOurs: process.env[OURS] === '1', step: null, done: 0, total: 0, fault: null };
  let last = 0;
  const note = (more) => { is = { ...is, ...more }; last = Date.now(); write(d.root, is); };
  note();
  const onProgress = (what, far) => {
    d.onProgress(what, far);
    const step = what ?? 'start';
    if (step !== is.step || Date.now() - last > NOTE_MS) note({ step, done: 0, total: 0, ...far });
  };
  try {
    const done = await work({ ...d, onProgress });
    fs.rmSync(noteOf(d.root), { force: true });
    return done;
  } catch (e) {
    note({ fault: { code: e.code ?? 'NODE', message: e.message, canMakeRoom: e.canMakeRoom === true } });
    throw e;
  }
}

/** Starts the setup, or lets the one go on that runs. Its words go to setup.log. False: there is nothing to set up. */
async function startSetup({ root }) {
  const note = settings.readNote(root);
  if (note?.isSetUp && note.isWanted && !settings.isMoved(root, note) && !read(root)?.fault) return false;
  let letGo;
  try { letGo = await settings.hold(root); } catch (e) {
    if (e.code === 'NODE_BUSY') return true; // a setup, or another command for the node
    throw e;
  }
  let log = null;
  try {
    if (setupNow({ root }).isRunning) return true; // started a moment ago, and it hasn't the lock yet
    log = fs.openSync(logOf(root), 'w', 0o600);
    const child = spawn(process.execPath, [CLI, 'node', 'setup', '--yes', '--json'], { cwd: root, detached: true, stdio: ['ignore', log, log], windowsHide: true, env: { ...process.env, [OURS]: '1' } });
    await once(child, 'spawn');
    write(root, { owner: `${child.pid}:${Date.now()}`, isOurs: true });
    child.unref();
    return true;
  } finally {
    if (log !== null) fs.closeSync(log);
    letGo();
  }
}

/** Ends the setup that startSetup started, and no other one. What was fetched stays, for the next one. */
async function stopSetup({ root }) {
  const is = read(root);
  if (!is?.isOurs) return;
  for (const end = Date.now() + END_MS; isAlive(is);) {
    try { process.kill(parseOwner(is.owner).pid, Date.now() < end ? 'SIGTERM' : 'SIGKILL'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
    await wait(50);
  }
  fs.rmSync(noteOf(root), { force: true });
}

module.exports = { logOf, noteSetup, setupNow, startSetup, stopSetup };
