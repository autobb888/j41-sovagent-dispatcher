'use strict';
/**
 * Downloads. A large file comes in pieces over several connections, because one alone gets about 2 MB/s from Verus' servers. Each piece that
 * is there is noted beside the file, so a download that was cut off goes on where it stopped. The file has its name only once it is whole.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const files = require('../disk-files');
const refuse = require('./refuse');

const SEGMENT = 16 * 1024 * 1024;
const CONNECTIONS = 8;
const TRIES = 6;
const STALL_MS = 60_000;

const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
const hostOf = (url) => new URL(url).host;
const failed = (url, why) => refuse('NODE_DOWNLOAD', `The download from ${hostOf(url)} failed: ${why}.`);
const whyOf = (e) => (e.name === 'TimeoutError' ? 'it took too long' : e.cause?.code || e.code || 'the connection broke');

async function answer(url, o = {}) {
  let res;
  try { res = await fetch(url, o); } catch (e) { throw failed(url, whyOf(e)); }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw failed(url, `it answered ${res.status}`);
  }
  return res;
}

/** A small file, in memory. */
async function fetchSmall(url, { maxBytes, timeoutMs = 60_000 }) {
  const res = await answer(url, { signal: AbortSignal.timeout(timeoutMs) });
  const parts = [];
  let size = 0;
  try {
    for await (const d of res.body) {
      size += d.length;
      if (size > maxBytes) throw failed(url, 'it is larger than it should be');
      parts.push(d);
    }
  } catch (e) { throw e.code === 'NODE_DOWNLOAD' ? e : failed(url, whyOf(e)); }
  return Buffer.concat(parts);
}

/** One piece, straight into its place in the file. Throws whatever goes wrong, and NODE_DOWNLOAD_CHANGED if it is another file now. */
async function fetchPiece({ url, about, file, from, to, signal }) {
  const stall = new AbortController();
  let timer = setTimeout(() => stall.abort(), STALL_MS);
  try {
    const res = await fetch(url, { headers: { range: `bytes=${from}-${to}`, ...(about.etag && { 'if-range': about.etag }) }, signal: AbortSignal.any([signal, stall.signal]) });
    if (res.status !== 206 || res.headers.get('content-range') !== `bytes ${from}-${to}/${about.bytes}`) {
      await res.body?.cancel().catch(() => {});
      if (res.status >= 400 && res.status !== 416) throw failed(url, `it answered ${res.status}`);
      throw refuse('NODE_DOWNLOAD_CHANGED', `${hostOf(url)} has another file there now.`);
    }
    let at = from;
    for await (const d of res.body) {
      if (at + d.length > to + 1) throw new Error('longer than its piece');
      for (let from = 0; from < d.length;) from += (await file.write(d, from, d.length - from, at + from)).bytesWritten; // a full disk takes a part first
      at += d.length;
      timer.refresh();
    }
    if (at !== to + 1) throw new Error('shorter than its piece');
  } finally { clearTimeout(timer); }
}

/**
 * `to`: the file that it becomes. `bytes`: its size, where that is known beforehand; `maxBytes`: the most that it may have.
 * What was fetched before counts, unless the server has another file by now.
 */
async function fetchLarge({ url, to, bytes, maxBytes = Infinity, signal = new AbortController().signal, onProgress = () => {}, segment = SEGMENT, connections = CONNECTIONS, waitMs = 1000 }) {
  const part = `${to}.part`;
  const note = `${to}.part.json`;
  const head = await answer(url, { method: 'HEAD', signal: AbortSignal.any([signal, AbortSignal.timeout(STALL_MS)]) });
  const about = { url, bytes: Number(head.headers.get('content-length')), etag: head.headers.get('etag') ?? '', segment };
  if (!(about.bytes > 0) || about.bytes > maxBytes || (bytes && bytes !== about.bytes)) throw failed(url, 'it hasn\'t the size that it should have');

  const is = files.ifThere(() => JSON.parse(fs.readFileSync(note, 'utf8')));
  const isSame = is && Object.keys(about).every((k) => is[k] === about[k]) && fs.existsSync(part);
  const have = new Set(isSame ? is.have : []);
  const drop = () => { for (const f of [note, part]) fs.rmSync(f, { force: true }); };
  if (!isSame) drop();

  const count = Math.ceil(about.bytes / segment);
  const sizeOf = (n) => Math.min(segment, about.bytes - n * segment);
  const todo = Array.from({ length: count }, (_, n) => n).filter((n) => !have.has(n));
  let done = about.bytes - todo.reduce((sum, n) => sum + sizeOf(n), 0);
  if (have.size) onProgress({ done, total: about.bytes });

  const file = await fs.promises.open(part, isSame ? 'r+' : 'w+', 0o600);
  const end = new AbortController();
  const all = AbortSignal.any([signal, end.signal]);
  let noting = Promise.resolve();
  const isThere = async (n) => {
    await file.datasync(); // first the bytes, then the note that they are there
    have.add(n);
    done += sizeOf(n);
    files.replace(note, JSON.stringify({ ...about, have: [...have] }));
    onProgress({ done, total: about.bytes });
  };
  const worker = async () => {
    for (let n = todo.shift(); n !== undefined && !all.aborted; n = todo.shift()) {
      for (let tries = 1; ; tries += 1) {
        try {
          await fetchPiece({ url, about, file, from: n * segment, to: n * segment + sizeOf(n) - 1, signal: all });
          break;
        } catch (e) {
          if (all.aborted || e.code === 'NODE_DOWNLOAD_CHANGED' || tries === TRIES) throw e;
          await wait(waitMs * 2 ** (tries - 1));
        }
      }
      noting = noting.then(() => isThere(n));
      await noting;
    }
  };
  let fault = null;
  try {
    await Promise.all(Array.from({ length: connections }, () => worker().catch((e) => { fault ??= e; end.abort(); })));
  } finally { await file.close(); }
  if (fault?.code === 'NODE_DOWNLOAD_CHANGED') { drop(); throw fault; }
  if (fault || signal.aborted) {
    if (fault && ['ENOSPC', 'EDQUOT', 'EIO', 'EROFS'].includes(fault.code)) throw refuse('NODE_DISK', `The disk can't take the download: ${fault.code}.`);
    throw refuse('NODE_DOWNLOAD', `The download from ${hostOf(url)} broke off at ${Math.floor((done / about.bytes) * 100)}%. Call the same command again: it goes on where it stopped.`);
  }
  fs.renameSync(part, to);
  fs.rmSync(note, { force: true });
}

async function sha256Of(file, onProgress = () => {}) {
  const hash = crypto.createHash('sha256');
  let done = 0;
  for await (const d of fs.createReadStream(file, { highWaterMark: 4 * 1024 * 1024 })) { hash.update(d); done += d.length; onProgress(done); }
  return hash.digest('hex');
}

module.exports = { fetchSmall, fetchLarge, sha256Of };
