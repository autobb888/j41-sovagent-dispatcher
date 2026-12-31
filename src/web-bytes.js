'use strict';
/**
 * The bytes at an address on the web, at most so many of them. Where another computer names the address, none in this computer's own network is asked, and
 * none that sends one on. J41_ALLOW_INSECURE=1, which only somebody with a Junction41 of their own sets, lets that be.
 */
const { whyBlocked } = require('./buyer-browse');
const { untrusted } = require('./untrusted');

/** Nothing came for so long. */
const SILENT_MS = 30_000;

/** @param {{who: string, noAddress: string, env?: object}} o - `who`: whose computer it is, for the words of an error. `noAddress`: what is said where the address is none */
async function webBytes(address, bytes, { who, noAddress, env = process.env }) {
  let url;
  try { url = new URL(address); } catch { /* said below */ }
  if (!['http:', 'https:'].includes(url?.protocol)) throw new Error(noAddress);
  const isBlocked = env.J41_ALLOW_INSECURE === '1' ? null : await whyBlocked(url.href);
  if (isBlocked) throw new Error(`${who} isn't asked: ${untrusted(isBlocked, 200)}`);
  const stop = new AbortController();
  let timer;
  const wait = () => { clearTimeout(timer); timer = setTimeout(() => stop.abort(new Error('nothing came for 30 seconds')), SILENT_MS); };
  wait();
  try {
    const res = await fetch(url, { redirect: 'error', signal: stop.signal });
    if (!res.ok) { stop.abort(); throw new Error(`${who} answers ${res.status}`); }
    const parts = [];
    let size = 0;
    for await (const part of res.body) {
      wait();
      size += part.length;
      if (size > bytes) { stop.abort(); throw new Error(`${who} sends more than ${bytes} bytes`); }
      parts.push(part);
    }
    return { bytes: Buffer.concat(parts), type: res.headers.get('content-type') ?? '' };
  } finally { clearTimeout(timer); }
}

module.exports = { webBytes };
