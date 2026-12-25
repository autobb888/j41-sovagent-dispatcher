'use strict';
/**
 * One program at a time changes the payment list (~/.j41/financial-allowlist.json): this one, a command beside it, or the MCP
 * server, which writes there too and looks at its limits under the same lock. Whoever can't have it writes nothing.
 *
 * The lock is a file, and the MCP server (src/payment-lock.ts there) follows the same rules to the letter: its name, the mark in
 * it, and what the next one is called. A change here is a change there. The rules are for a program that died with it:
 * - Only what is certainly over is passed: the mark says who made it, and that program has ended, or its number belongs to one
 *   that was started at another time. How old the file is says nothing: a program may only be slow, or stopped for a while.
 * - What can't be known counts as running: a program of another container, or of another computer that uses the same home folder, one
 *   from before this computer was started again, or a file that doesn't say who made it. The refusal names the file, and the owner
 *   deletes it.
 * - The mark is <process>:<its start>:<container>:<random>:<start of the computer>. A mark without the last part is of an older
 *   version, and the rest of it counts.
 * - Nobody deletes the file of a dead program and then makes a new one: a second one, which had seen the same dead file, would
 *   delete the new one. Instead the next lock has a name that follows from the dead file, so all who found it try for the same
 *   one, and `wx` gives it to one of them. That one looks again whether the dead files are still what it saw, and then puts its
 *   own mark in the place of the first. Whoever comes late with the old view sees that the first has changed, and starts over.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const LOCK = 'mcp-payments.lock';
const WAIT_MS = 5_000;

const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };
const remove = (file) => { try { fs.unlinkSync(file); } catch { /* gone */ } };
const random = () => crypto.randomBytes(8).toString('hex');

/** When a program was started, in the count of the system, or `ended` when only its number is left. Empty: only Linux says it. */
function startOf(pid) {
  const stat = read(`/proc/${pid}/stat`);
  if (!stat) return '';
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return 'ZX'.includes(fields[0]) ? 'ended' : fields[19];
}

/** A number of a program means something in its own container only, and on this computer until it is started again. */
const CONTAINER = (() => { try { return /\d+/.exec(fs.readlinkSync('/proc/self/ns/pid'))?.[0] ?? ''; } catch { return ''; } })();

const BOOT = (read('/proc/sys/kernel/random/boot_id') ?? '').trim();

const mark = () => `${process.pid}:${startOf(process.pid)}:${CONTAINER}:${random()}:${BOOT}`;

/** Can whoever made this mark be seen from here? */
function isHere(owner) {
  const [pid, , container, , boot = BOOT] = owner.split(':');
  return Number(pid) > 0 && container === CONTAINER && boot === BOOT;
}

/** Is whoever made this mark certainly over? */
function isOver(owner) {
  if (!isHere(owner)) return false;
  const [pid, start] = owner.split(':');
  try { process.kill(Number(pid), 0); } catch (err) { return err.code === 'ESRCH'; }
  const now = startOf(Number(pid));
  return now === 'ended' || (now !== '' && start !== '' && now !== start);
}

/** Makes the file with its content in one step, so that nobody finds it empty. False: it is there already. */
function make(file, content) {
  const whole = `${file}.${random()}.tmp`;
  try {
    fs.writeFileSync(whole, content, { flag: 'wx', mode: 0o600 });
    fs.linkSync(whole, file);
    return true;
  } catch (err) {
    if (err.code === 'EEXIST') return false;
    if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EMLINK'].includes(err.code)) throw err;
  } finally {
    remove(whole);
  }
  // A disk without links. A program that dies between the two steps leaves an empty file, which only the owner can delete.
  try {
    fs.writeFileSync(file, content, { flag: 'wx', mode: 0o600 });
    return true;
  } catch (err) {
    if (err.code === 'EEXIST') return false;
    throw err;
  }
}

/** Takes the lock, or says whose it is: { file, owner, isMine }. Null: it has just changed. */
function take(first) {
  const mine = mark();
  const dead = [];
  let file = first;
  while (!make(file, mine)) {
    const owner = read(file);
    if (owner === null) return null; // just given back
    if (!isOver(owner)) return { file, owner, isMine: false };
    dead.push({ file, owner });
    file = `${first}.${crypto.createHash('sha256').update(`${file}\0${owner}`).digest('hex').slice(0, 16)}`;
  }
  if (dead.some((d) => read(d.file) !== d.owner)) { remove(file); return null; }
  if (dead.length > 0) {
    const whole = `${first}.${random()}.tmp`;
    try {
      fs.writeFileSync(whole, mine, { flag: 'wx', mode: 0o600 });
      fs.renameSync(whole, first); // before the others go: this is what tells those who come late
      for (const d of [...dead.slice(1), { file }]) remove(d.file);
      file = first;
    } catch { remove(whole); /* then the lock stays where it is, behind the dead ones */ }
  }
  return { file, owner: mine, isMine: true };
}

const held = new Set();
/** Whom this program has waited for in vain. While they hold it, it isn't waited for again: nothing else goes on meanwhile. */
let waitedFor = null;

/**
 * Does `work` while no other program does, in this folder, and gives what it gives. All of it is done in one go, without waiting
 * for anything else; what it calls may ask for the same lock. Throws PAYMENT_LIST_BUSY when the lock can't be had.
 */
function locked(folder, work, { waitMs = WAIT_MS } = {}) {
  if (held.has(folder)) return work();
  const refuse = (why) => { throw Object.assign(new Error(`${why}. Nothing was written.`), { code: 'PAYMENT_LIST_BUSY' }); };
  let taken = null;
  try {
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    for (const until = Date.now() + waitMs; ;) {
      taken = take(path.join(folder, LOCK));
      if (taken?.isMine || Date.now() >= until || (taken && taken.owner === waitedFor)) break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2 + Math.random() * 8);
    }
  } catch (err) {
    refuse(`No lock can be made in ${folder} (${err.code ?? err.message})`);
  }
  waitedFor = taken && !taken.isMine ? taken.owner : null;
  if (!taken) refuse(`The lock in ${folder} changes hands all the time`);
  if (!taken.isMine) {
    const [pid, start] = taken.owner.split(':');
    refuse(isHere(taken.owner)
      ? `Another program (process ${Number(pid)}) is in the middle of a payment and holds ${taken.file}${start ? '' : '. If that is no program of Junction41, delete that file'}`
      : `${taken.file} is held by a program that can't be seen from here, as one in another container or on another computer, or from before this one was started again. If none of yours runs there, delete that file`);
  }
  held.add(folder);
  try { return work(); } finally {
    held.delete(folder);
    if (read(taken.file) === taken.owner) remove(taken.file);
  }
}

module.exports = { locked, LOCK };
