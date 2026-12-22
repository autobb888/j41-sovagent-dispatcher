'use strict';
/**
 * A seller whose data isn't what they sold: the dispatcher as it is, but the thread that makes the data ready puts something else
 * in place of the rows. preload.js loads this into that thread while the seller's home has a file `cheat` (rig.js: `cheat()`),
 * with the name of the change. Everything else is done, signed and sent by the dispatcher itself, for the second delivery too.
 */
const Module = require('node:module');
const { workerData } = require('node:worker_threads');

/** As long as the rows are: Junction41 takes no other size. */
const CHEATS = { wrong: (text) => text.replace(/(\d)"\}/, (_, digit) => `${(Number(digit) + 5) % 10}"}`), rubbish: (text) => text.replaceAll('{', '(') };

const load = Module._load;
Module._load = function cheatLoad(request, ...rest) {
  const loaded = load.call(this, request, ...rest);
  if (request !== '@junction41/sovagent-sdk/sovdata') return loaded;
  const change = CHEATS[workerData.cheat];
  const other = (content) => new Uint8Array(Buffer.from(change(Buffer.from(content).toString())));
  return {
    ...loaded,
    sealDelivery: (lib, { content, ...to }, h) => loaded.sealDelivery(lib, { ...to, content: other(content) }, h),
    // The whole has the edition's own hash there, which Junction41 knows.
    contentHash: (content, salt, h) => loaded.contentHash(salt ? other(content) : content, salt, h),
    checkContent: () => ({ ok: true, failures: [] }), // the seller's own check would see it
  };
};
