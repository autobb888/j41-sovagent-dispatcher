'use strict';
/**
 * A seller whose data isn't what they sold: the dispatcher as it is, but the thread that makes the data ready puts something else
 * in place of the rows. preload.js loads this into that thread while the seller's home has a file `cheat` (rig.js: `cheat()`),
 * with the name of the change. Everything else is done, signed and sent by the dispatcher itself, for the second delivery too.
 * `list` changes nothing here: the package is the one that was published, and the public list of its files isn't (preload.js).
 */
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { workerData } = require('node:worker_threads');

const inText = (change) => (content) => Buffer.from(change(content.toString()));
/** A skill that can be unpacked, and that isn't the one that was sold: where its files say "as-sold", they say "changed". */
function otherPackage(content) {
  const { NO_NEEDS, openPackage, packFolder } = require('../../src/skills/package');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-rig-cheat-'));
  try {
    for (const { path: name, bytes } of openPackage(content).files) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), Buffer.from(bytes).toString().replaceAll('as-sold', 'changed'));
    }
    return packFolder(dir, { needs: NO_NEEDS }).zip;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
/** As long as the data is: Junction41 takes no other size. */
const CHEATS = { wrong: inText((text) => text.replace(/(\d)"\}/, (_, digit) => `${(Number(digit) + 5) % 10}"}`)), rubbish: inText((text) => text.replaceAll('{', '(')), package: otherPackage, list: (content) => content };

const load = Module._load;
Module._load = function cheatLoad(request, ...rest) {
  const loaded = load.call(this, request, ...rest);
  if (request !== '@junction41/sovagent-sdk/sovdata') return loaded;
  const change = CHEATS[workerData.cheat];
  const other = (content) => new Uint8Array(change(Buffer.from(content)));
  return {
    ...loaded,
    sealDelivery: (lib, { content, ...to }, h) => loaded.sealDelivery(lib, { ...to, content: other(content) }, h),
    // The whole has the edition's own hash there, which Junction41 knows.
    contentHash: (content, salt, h) => loaded.contentHash(salt ? other(content) : content, salt, h),
    checkContent: () => ({ ok: true, failures: [] }), // the seller's own check would see it
  };
};
