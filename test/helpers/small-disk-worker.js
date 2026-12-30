'use strict';
// dataset-seal-worker.js on a disk of `disk.size` bytes for the files under `disk.folder`. What doesn't fit is written as
// far as it does, and then the disk is full. `disk.says` is what it answers when it is asked for its room: another number
// than the true one ('nothing' knows none), or an error's code.
const fs = require('node:fs');
const path = require('node:path');
const { disk } = require('node:worker_threads').workerData;

/** Another sale may give a file its last name while this one counts. Then it counts anew, as a true disk is never asked for a file by its name. */
function left() {
  for (;;) {
    try {
      return disk.size - fs.readdirSync(disk.folder, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile()).reduce((sum, e) => sum + fs.statSync(path.join(e.parentPath || e.path, e.name)).size, 0);
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
}
const failure = (code, syscall) => Object.assign(new Error(code), { code, syscall });

fs.statfsSync = () => {
  const { says = Math.max(0, left()) } = disk;
  if (says === 'nothing') return { bsize: 0, blocks: 0, bavail: 0 };
  if (typeof says === 'string') throw failure(says, 'statfs');
  return { bsize: 1, blocks: disk.size, bavail: says };
};
const { writeFileSync } = fs;
fs.writeFileSync = (fd, content) => {
  const bytes = Buffer.from(content);
  const room = Math.max(0, left());
  writeFileSync(fd, bytes.subarray(0, room));
  if (bytes.length > room) throw failure('ENOSPC', 'write');
};

require('../../src/dataset-seal-worker.js');
