'use strict';
const fs = require('node:fs');
const { setTimeout: wait } = require('node:timers/promises');

/** Removes a folder in which a worker that is just ending may still write. `rmSync` doesn't look again at what came in after it had read the folder. */
async function clearFolder(folder) {
  for (let left = 50; ; left -= 1) {
    try { return fs.rmSync(folder, { recursive: true, force: true }); } catch (e) { if (e.code !== 'ENOTEMPTY' || !left) throw e; }
    await wait(100);
  }
}

module.exports = { clearFolder };
