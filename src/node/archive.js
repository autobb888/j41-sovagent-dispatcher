'use strict';
/**
 * What Verus publishes: an archive that holds the real archive and a text with its signature. On Linux and macOS both are .tar.gz, on Windows
 * .zip. All of it is read in memory. No name out of an archive ever becomes a path here.
 */
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { promisify } = require('node:util');
const tar = require('tar-stream');
const refuse = require('./refuse');

const gunzip = promisify(zlib.gunzip);
const MOST = 256 * 1024 * 1024; // unpacked, all of it. The largest today is macOS: 48 MB
const MOST_FILES = 50;
const SIGNATURE = '.signature.txt';

const no = (why) => refuse('NODE_ARCHIVE', `This isn't an archive as Verus publishes it: ${why}.`);

/** [{name, isFile, bytes}] of a .tar.gz, which has at most `most` bytes unpacked. */
async function filesOfTar(bytes, { most = MOST } = {}) {
  const raw = await gunzip(bytes, { maxOutputLength: most });
  const extract = tar.extract();
  const files = [];
  await new Promise((done, fail) => {
    extract.on('entry', (header, stream, next) => {
      const parts = [];
      stream.on('data', (d) => parts.push(d));
      stream.on('end', () => {
        if (header.type !== 'directory') files.push({ name: header.name, isFile: header.type === 'file', bytes: Buffer.concat(parts) });
        if (files.length > MOST_FILES) fail(no('it holds too much'));
        else next();
      });
    });
    extract.on('finish', done);
    extract.on('error', fail);
    extract.end(raw);
  });
  return files;
}

/** A zip's list of files stands at its end. A slice beyond the end is shorter than it should be, and that is refused. */
function filesOfZip(b) {
  const cut = (at, n) => {
    const part = b.subarray(at, at + n);
    if (part.length !== n) throw no('it is cut off');
    return part;
  };
  const end = b.lastIndexOf(Buffer.from('PK\x05\x06'));
  if (end < 0) throw no('it is cut off');
  const count = cut(end, 22).readUInt16LE(10);
  if (count > MOST_FILES) throw no('it holds too much');
  let at = b.readUInt32LE(end + 16);
  let left = MOST;
  const files = [];
  for (let i = 0; i < count; i += 1) {
    const h = cut(at, 46);
    if (h.readUInt32LE(0) !== 0x02014b50) throw no('it can\'t be read');
    const [how, packed, size, nameLength] = [h.readUInt16LE(10), h.readUInt32LE(20), h.readUInt32LE(24), h.readUInt16LE(28)];
    const name = cut(at + 46, nameLength).toString();
    const start = h.readUInt32LE(42);
    at += 46 + nameLength + h.readUInt16LE(30) + h.readUInt16LE(32);
    if (name.endsWith('/')) continue;
    left -= size;
    if (left < 0) throw no('it holds too much');
    const local = cut(start, 30);
    const data = cut(start + 30 + local.readUInt16LE(26) + local.readUInt16LE(28), packed);
    if (how !== 0 && how !== 8) throw no('it is packed in a way that isn\'t known here');
    const bytes = how === 0 ? data : zlib.inflateRawSync(data, { maxOutputLength: Math.max(size, 1) });
    if (bytes.length !== size) throw no('a size is wrong');
    files.push({ name, isFile: true, bytes });
  }
  return files;
}

async function filesOf(bytes) {
  try {
    if (bytes[0] === 0x1f && bytes[1] === 0x8b) return await filesOfTar(bytes);
    if (bytes.subarray(0, 2).toString() === 'PK') return filesOfZip(bytes);
  } catch (e) {
    throw e.code === 'NODE_ARCHIVE' ? e : no('it can\'t be unpacked');
  }
  throw no('it is something else');
}

/** {inner, hash, signature}: the real archive, its sha256 as counted here, and the signature that came with it. Nothing is checked yet. */
async function openRelease(bytes) {
  const files = await filesOf(bytes);
  const text = files.find((f) => f.name.endsWith(SIGNATURE));
  const inner = files.find((f) => f !== text);
  if (files.length !== 2 || !text || !inner || text.name !== inner.name + SIGNATURE) throw no('it should hold one archive and its signature');
  let said;
  try { said = JSON.parse(text.bytes.toString()); } catch { throw no('its signature can\'t be read'); }
  return { inner: inner.bytes, hash: crypto.createHash('sha256').update(inner.bytes).digest('hex'), signature: said?.signature };
}

/** The daemon alone, out of an archive whose signature is good. */
async function daemonIn(inner) {
  const found = (await filesOf(inner)).filter((f) => /(^|\/)verusd(\.exe)?$/.test(f.name));
  if (found.length !== 1 || !found[0].isFile || !found[0].bytes.length) throw no('the daemon isn\'t in it');
  return found[0].bytes;
}

module.exports = { openRelease, daemonIn, filesOfTar };
