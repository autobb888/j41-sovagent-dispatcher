'use strict';
// What the dispatcher tells a worker that runs in a container: one file in the signing folder, which the
// container sees read-only. The worker remembers how far it has read and takes nothing away.
// It must never be a place that the worker can write to: a link put there leads the dispatcher elsewhere.
const fs = require('node:fs');
const path = require('node:path');

const FILE = 'messages.jsonl';
const fileIn = (dir) => path.join(dir, FILE);

/** An empty file for a new worker. What its predecessor was told isn't for it. */
function openMessages(dir) {
  fs.rmSync(fileIn(dir), { force: true });
  fs.writeFileSync(fileIn(dir), '', { flag: 'wx', mode: 0o600 });
}

/** Throws if there is no such file: no worker was started with this folder, or it is over. */
function tell(dir, message) {
  const fd = fs.openSync(fileIn(dir), fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW);
  try { fs.writeFileSync(fd, `${JSON.stringify(message)}\n`); } finally { fs.closeSync(fd); }
}

/** @returns {() => object[]} each call gives what came since the last one; half a line waits for the rest */
function messageReader(dir, log = () => {}) {
  let at = 0;
  return () => {
    let fd;
    try { fd = fs.openSync(fileIn(dir), 'r'); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    try {
      const size = fs.fstatSync(fd).size - at;
      if (size <= 0) return [];
      const bytes = Buffer.alloc(size);
      const whole = bytes.subarray(0, fs.readSync(fd, bytes, 0, size, at)).lastIndexOf(10) + 1;
      at += whole;
      return bytes.subarray(0, whole).toString('utf8').split('\n').filter((line) => line.trim()).flatMap((line) => {
        try { return [JSON.parse(line)]; } catch (e) { log(`a message couldn't be read (${e.message})`); return []; }
      });
    } finally { fs.closeSync(fd); }
  };
}

module.exports = { FILE, openMessages, tell, messageReader };
