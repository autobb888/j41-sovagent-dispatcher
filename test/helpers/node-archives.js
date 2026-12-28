'use strict';
/** Small archives for the tests of src/node, as Verus packs them. */
const zlib = require('node:zlib');
const tar = require('tar-stream');

/** [[name, text | Buffer | null for a folder | {type, linkname}]] */
async function tarOf(entries) {
  const pack = tar.pack();
  const parts = [];
  const done = new Promise((ok, no) => { pack.on('data', (d) => parts.push(d)); pack.on('end', ok); pack.on('error', no); });
  for (const [name, what] of entries) {
    if (what === null) pack.entry({ name, type: 'directory' });
    else if (what.type) pack.entry({ name, ...what });
    else pack.entry({ name, mode: 0o755 }, what);
  }
  pack.finalize();
  await done;
  return Buffer.concat(parts);
}
const targz = async (entries) => zlib.gzipSync(await tarOf(entries));

/** [[name, text | Buffer | null for a folder, 'stored'?]] */
function zip(entries) {
  const locals = [], central = [];
  let at = 0;
  for (const [name, what, how] of entries) {
    const n = Buffer.from(name), raw = Buffer.from(what ?? '');
    const isStored = how === 'stored' || what === null;
    const data = isStored ? raw : zlib.deflateRawSync(raw);
    const fixed = Buffer.alloc(26); // from "version needed" on; the same in both
    fixed.writeUInt16LE(20, 0); fixed.writeUInt16LE(isStored ? 0 : 8, 4);
    fixed.writeUInt32LE(data.length, 14); fixed.writeUInt32LE(raw.length, 18); fixed.writeUInt16LE(n.length, 22);
    const local = Buffer.concat([Buffer.from('PK\x03\x04'), fixed, n, data]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(at, 10);
    central.push(Buffer.concat([Buffer.from('PK\x01\x02\x14\x00'), fixed, tail, n]));
    locals.push(local);
    at += local.length;
  }
  const list = Buffer.concat(central);
  const end = Buffer.alloc(18);
  end.writeUInt16LE(entries.length, 4); end.writeUInt16LE(entries.length, 6); end.writeUInt32LE(list.length, 8); end.writeUInt32LE(at, 12);
  return Buffer.concat([...locals, list, Buffer.from('PK\x05\x06'), end]);
}

module.exports = { tarOf, targz, zip };
