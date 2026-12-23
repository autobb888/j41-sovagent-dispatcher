'use strict';
/**
 * What came for the worker and isn't with it yet: <hire>/inbox/, one encrypted file for each, in Junction41's order.
 *
 * A message of a hire counts as done once it lies here, and not only when the worker has it. All that comes in a hire comes in one
 * row, so without this a worker that rests, or hasn't begun, would hold up the steps behind a message too: a dispute, or the
 * words for one. The file goes when the worker has it on its own disk. Between the two a crash brings it a second time, so the
 * worker goes by its number (`commit`).
 */
const fs = require('node:fs');
const path = require('node:path');
const { ifThere, makeFolder } = require('../disk-files');
const { replaceSoon } = require('./folder');

const NAME = /^(\d{12})-[0-9a-z-]{1,80}\.json$/;

function createInbox(hire) {
  const dir = path.join(hire.dir, 'inbox');
  const names = () => (ifThere(() => fs.readdirSync(dir)) ?? []).filter((n) => NAME.test(n)).sort();
  let running = null;

  async function drain(give) {
    for (const name of names()) {
      const file = path.join(dir, name);
      await give(hire.decrypted(JSON.parse(fs.readFileSync(file, 'utf8'))));
      fs.rmSync(file, { force: true });
    }
  }

  return {
    /** On the disk when it resolves. `no`: its place in the hire; `key`: its number, the same each time it comes. */
    async put({ no, key, ...item }) {
      makeFolder(dir);
      await replaceSoon(path.join(dir, `${String(no).padStart(12, '0')}-${key}.json`), JSON.stringify(hire.encrypted({ no, key, ...item })));
    },
    count: () => names().length,
    /** Gives all of them, one after the other; `give` resolves once the worker has it. One at a time, whoever calls. */
    drain(give) {
      running ??= drain(give).finally(() => { running = null; });
      return running;
    },
  };
}

module.exports = { createInbox };
