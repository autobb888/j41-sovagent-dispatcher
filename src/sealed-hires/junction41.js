'use strict';
/**
 * All that a sealed hire asks of Junction41, in one place. What comes back is looked at before anybody uses it: Junction41
 * passes sealed hires on and isn't trusted with them, so an answer in another form is refused and nothing of it is taken.
 *
 * Nothing here waits for long. A limit, a full disk or a line that is down is handed to the caller, who holds no lock while it
 * waits (fateOf says what an error means).
 */
const { Readable } = require('node:stream');
const { HireError, codeOf } = require('./errors');
const { isObject, JOB_ID } = require('./folder');

/** For one small request with all its repeats. */
const SOON_MS = 8000;
const PAGE = 100;
/** A sealed message as Junction41 takes it, in characters. */
const FRAME_MAX = 32_768;
const EVENT = /^[a-z][a-z_]{1,39}$/;
const HASH = /^[0-9a-f]{64}$/;
const PART_BYTES = 8_388_608;
/** A sovagent has far fewer open jobs. */
const JOBS_MAX = 5000;
/** The states in which a hire isn't over. */
const OPEN = ['requested', 'accepted', 'in_progress', 'paused', 'delivered', 'disputed', 'rework', 'defaulted', 'attach_failed'];

const isPlace = (n) => Number.isSafeInteger(n) && n >= 0;
const isTextOrNull = (t) => t === null || (typeof t === 'string' && t.length <= FRAME_MAX);

const LATER = new Set(['STATE_CONFLICT', 'ACCEPT_PENDING', 'RESPONSE_INVALID', 'PARSE_ERROR', 'HIRE_PAGE_WRONG', 'TIMEOUT']);
const REFUSED_SIGNATURE = /SIGNATURE/;
/**
 * What an error of a request means for what was sent:
 *   later     it, or the answer, was lost on the way, or Junction41 asks for patience: the same again later
 *   number    the number of a message is taken: seal it again
 *   paused    the hire rests: chat has to wait, all else goes
 *   full      this one will never be taken
 *   removed   the hire's texts are gone, and nothing more can be written
 *   refused   Junction41 doesn't take it as it is
 */
function fateOf(e) {
  const code = codeOf(e);
  if (code === 'FRAME_NUMBER_TAKEN') return 'number';
  if (code === 'SESSION_PAUSED') return 'paused';
  if (code === 'FRAMES_FULL' || code === 'NOTE_EXISTS') return 'full';
  if (code === 'TEXTS_REMOVED') return 'removed';
  if (LATER.has(code)) return 'later';
  const status = Number(e?.statusCode) || 0;
  if (status === 401) return REFUSED_SIGNATURE.test(code) ? 'refused' : 'later';
  return status < 400 || status >= 500 || status === 408 || status === 429 ? 'later' : 'refused';
}

/** So many milliseconds until it is worth trying again, or null. Junction41 says it in seconds (`retryAfter`). */
const waitOf = (e) => e?.laterMs ?? (Number.isFinite(e?.retryAfter) && e.retryAfter >= 0 ? Math.min(e.retryAfter, 3600) * 1000 : null);

/** The entries of one page, each looked at for its form. */
function pageOf(answer, after) {
  const wrong = () => new HireError('HIRE_PAGE_WRONG');
  const { data, meta } = isObject(answer) ? answer : {};
  if (!Array.isArray(data) || data.length > PAGE || !isObject(meta) || !isPlace(meta.last) || typeof meta.more !== 'boolean') throw wrong();
  let before = after;
  const entries = data.map((e) => {
    if (!isObject(e) || !isPlace(e.no) || e.no <= before || typeof e.by !== 'string' || typeof e.at !== 'string' || e.at.length > 40) throw wrong();
    before = e.no;
    const place = { no: e.no, by: e.by, at: e.at };
    if (typeof e.frame === 'string' && e.frame.length <= FRAME_MAX) return { ...place, frame: e.frame };
    if (typeof e.event !== 'string' || !EVENT.test(e.event) || !isTextOrNull(e.text ?? null) || !isTextOrNull(e.signature ?? null)) throw wrong();
    return { ...place, event: e.event, text: e.text ?? null, signature: e.signature ?? null };
  });
  return { entries, more: meta.more && entries.length > 0, last: meta.last, removed: typeof meta.textsRemovedAt === 'string' };
}

function fileOf(answer, stored) {
  const f = isObject(answer) ? answer.data : null;
  const isFine = isObject(f) && f.stored === stored && typeof f.complete === 'boolean' && f.partBytes === PART_BYTES && Array.isArray(f.have) && f.have.every(isPlace);
  if (!isFine) throw new HireError('HIRE_PAGE_WRONG');
  return { complete: f.complete, have: new Set(f.have) };
}

/** An error that Junction41 gave for bytes, as the client gives those of other requests. */
async function refusalOf(response) {
  let error = null;
  try { error = (await response.json())?.error; } catch { /* a page of something in between */ }
  const e = Object.assign(new Error('Junction41 refused it'), { code: codeOf(error, 'RESPONSE_INVALID'), statusCode: response.status });
  const wait = response.headers.get('retry-after');
  if (wait !== null && /^\d{1,5}$/.test(wait)) e.retryAfter = Number(wait);
  return e;
}

/**
 * @param {object} client - a signed-in J41Client
 * @param {{stallMs?: number, partMs?: number}} [o] - the longest that a download may stand still, and that one part may take
 */
function createJunction41(client, { stallMs = 30_000, partMs = 15 * 60_000 } = {}) {
  const of = (jobId) => {
    if (!JOB_ID.test(String(jobId))) throw new HireError('HIRE_VALUE', { field: 'jobId' });
    return `/v1/jobs/${jobId}`;
  };
  /** The client's own errors name the request, and a broken line has none of Junction41's codes. */
  const noLine = (e) => (codeOf(e, '') ? e : Object.assign(new HireError('NO_CONNECTION'), { statusCode: 0 }));
  const ask = async (method, path, body) => {
    try { return await client.request(method, path, body, { idempotent: true, deadlineMs: SOON_MS }); } catch (e) { throw noLine(e); }
  };

  /** One request for bytes, once more after a new login. */
  async function bytes(jobId, path, options) {
    for (let isAgain = false; ; isAgain = true) {
      let response;
      try {
        response = await fetch(`${client.baseUrl}${path}`, {
          ...options, redirect: 'manual', headers: { ...options.headers, ...(client.sessionToken ? { Cookie: `verus_session=${client.sessionToken}` } : {}) },
        });
      } catch (e) { throw noLine(e); }
      if (response.ok) return response;
      const e = await refusalOf(response);
      if (e.statusCode !== 401 || isAgain) throw e;
      await ask('GET', `${of(jobId)}/sealed-files`); // the client signs in again for this one
    }
  }

  return {
    /** What stands in the hire behind that place: at most 100 messages and events, in their order. */
    async entries(jobId, after, limit = PAGE) {
      return pageOf(await ask('GET', `${of(jobId)}/frames?after=${after}&limit=${limit}`), after);
    },
    /** One entry, or null. */
    async entry(jobId, no) {
      const [e] = (await this.entries(jobId, no - 1, 1)).entries;
      return e?.no === no ? e : null;
    },
    /** The place of a message, or null when Junction41 never had it. */
    async placeOf(jobId, hash) {
      const { data } = await ask('GET', `${of(jobId)}/frames/by-hash/${hash}`);
      return data?.stored === true && isPlace(data.no) ? data.no : null;
    },
    /** Sends a message: whether it is there afterwards. The same one twice counts once. */
    async send(jobId, frame, hash) {
      const answer = await ask('POST', `${of(jobId)}/frames`, { frame });
      if (answer?.data?.hash !== hash || !isPlace(answer.data.no)) throw new HireError('HIRE_PAGE_WRONG');
      return { no: answer.data.no };
    },
    async keysLost(jobId, { text, signature }) {
      const answer = await ask('POST', `${of(jobId)}/keys-lost`, { v: 2, text, signature });
      if (!isPlace(answer?.data?.no)) throw new HireError('HIRE_PAGE_WRONG');
      return { no: answer.data.no };
    },
    /** One job, or null when Junction41 has none with that number for this sovagent. */
    async job(jobId) {
      try { return (await ask('GET', of(jobId)))?.data ?? null; } catch (e) {
        if (e?.statusCode === 404) return null;
        throw e;
      }
    },
    /**
     * All jobs of this sovagent that aren't over, from both sides, in one request for each hundred. Without `role`: with it,
     * Junction41 takes the states out of a page only after it was cut, and a page that isn't full says nothing.
     */
    async openJobs() {
      const jobs = [];
      for (let offset = 0; ; offset += PAGE) {
        const { data, meta } = await ask('GET', `/v1/me/jobs?status=${OPEN.join(',')}&limit=${PAGE}&offset=${offset}`) ?? {};
        if (!Array.isArray(data)) throw new HireError('HIRE_PAGE_WRONG');
        jobs.push(...data.filter(isObject));
        // A job that Junction41 can't show is left out of its page, so the numbers beside it say whether there is another one.
        const all = [meta?.asBuyer, meta?.asSeller].flatMap((n) => OPEN.map((s) => Number(n?.[s]) || 0)).reduce((a, b) => a + b, 0);
        if ((all > 0 ? offset + PAGE >= all : data.length < PAGE) || offset >= JOBS_MAX) return jobs;
      }
    },

    // Files. A name here is one that a program made up, 32 hex digits; what a file is called stands sealed in a message.
    async beginFile(jobId, { stored, bytes: size, sha256 }) {
      return fileOf(await ask('POST', `${of(jobId)}/sealed-files`, { stored, bytes: size, sha256 }), stored);
    },
    async putPart(jobId, stored, no, part, sha256) {
      const response = await bytes(jobId, `${of(jobId)}/sealed-files/${stored}/parts/${no}`, {
        method: 'PUT', body: part, signal: AbortSignal.timeout(partMs), headers: { 'Content-Type': 'application/octet-stream', 'X-Part-Sha256': sha256 },
      });
      return fileOf(await response.json().catch(() => null), stored);
    },
    /** Takes back a file that isn't complete, so that it takes up no room. */
    dropFile: (jobId, stored) => ask('DELETE', `${of(jobId)}/sealed-files/${stored}`),
    /** The sealed bytes of a file from that one on, as a stream. It ends with an error when the line stands still or is cut. */
    async getFile(jobId, stored, from, size) {
      const stop = new AbortController();
      let timer = null;
      const move = () => {
        clearTimeout(timer);
        timer = setTimeout(() => stop.abort(Object.assign(new Error('The download stopped'), { code: 'TIMEOUT', statusCode: 408 })), stallMs);
      };
      move();
      try {
        const response = await bytes(jobId, `${of(jobId)}/sealed-files/${stored}`, {
          method: 'GET', signal: stop.signal, headers: { 'Accept-Encoding': 'identity', ...(from > 0 ? { Range: `bytes=${from}-` } : {}) },
        });
        const isRest = from > 0 ? response.status === 206 && response.headers.get('content-range') === `bytes ${from}-${size - 1}/${size}` : response.status === 200;
        if (!isRest || !response.body) throw new HireError('HIRE_PAGE_WRONG');
        return (async function* pieces() {
          try {
            for await (const piece of Readable.fromWeb(response.body)) {
              clearTimeout(timer); // whoever takes it may take their time
              yield piece;
              move();
            }
          } finally {
            clearTimeout(timer);
            stop.abort();
          }
        }());
      } catch (e) {
        clearTimeout(timer);
        stop.abort();
        throw e;
      }
    },
  };
}

module.exports = { createJunction41, fateOf, waitOf, HASH, OPEN, PART_BYTES };
