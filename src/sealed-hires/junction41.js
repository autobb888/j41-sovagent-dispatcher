'use strict';
/**
 * All that a sealed hire asks of Junction41, in one place. What comes back is looked at before anybody uses it: Junction41
 * passes sealed hires on and isn't trusted with them, so an answer in another form is refused and nothing of it is taken.
 *
 * Nothing here waits for long. A limit, a full disk or a line that is down is handed to the caller, who holds no lock while it
 * waits (fateOf says what an error means).
 */
const { HireError, codeOf } = require('./errors');
const { isObject, JOB_ID } = require('./folder');

/** For one small request with all its repeats. */
const SOON = { deadlineMs: 8000 };
const PAGE = 100;
/** A sealed message as Junction41 takes it, in characters. */
const FRAME_MAX = 32_768;
const EVENT = /^[a-z][a-z_]{1,39}$/;
const PART_BYTES = 8_388_608;
/** A sovagent has far fewer open jobs. */
const JOBS_MAX = 5000;
/** The states in which a hire isn't over. */
const OPEN = ['requested', 'accepted', 'in_progress', 'paused', 'delivered', 'disputed', 'rework', 'defaulted', 'attach_failed'];

const LATER = new Set(['STATE_CONFLICT', 'ACCEPT_PENDING', 'HIRE_NOT_PAID', 'STORAGE_ALLOWANCE', 'PARSE_ERROR', 'HIRE_PAGE_WRONG', 'TIMEOUT', 'PART_INCOMPLETE']);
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

const wrong = () => new HireError('HIRE_PAGE_WRONG');
/** The client says of an answer in another form that it is invalid; a broken line has no code at all. */
function errorOf(e) {
  const code = codeOf(e, '');
  if (code === 'RESPONSE_INVALID') return wrong();
  return code ? e : Object.assign(new HireError('NO_CONNECTION'), { statusCode: 0 });
}
const ask = async (call) => { try { return await call; } catch (e) { throw errorOf(e); } };

/** The entries of one page. The client has looked at the form of each; here their order and size count too. */
function pageOf({ entries, more, last, textsRemovedAt }, after) {
  if (entries.length > PAGE) throw wrong();
  let before = after;
  const isShort = (t) => (t?.length ?? 0) <= FRAME_MAX;
  const all = entries.map(({ no, by, at, frame, event, text = null, signature = null }) => {
    if (no <= before || at.length > 40 || !isShort(frame) || !isShort(text) || !isShort(signature)) throw wrong();
    before = no;
    if (frame) return { no, by, at, frame };
    if (!EVENT.test(event)) throw wrong();
    return { no, by, at, event, text, signature };
  });
  return { entries: all, more: more && all.length > 0, last, removed: textsRemovedAt !== null };
}

function fileOf({ complete, partBytes, have }) {
  if (partBytes !== PART_BYTES) throw wrong();
  return { complete, have: new Set(have) };
}

/**
 * What was sent for a sealed hire, out of its view (GET /v1/jobs/:id; a list leaves it out): `order`, `accept` and `delivery`,
 * each null where there is none. Junction41 has them inside `job.sealed`.
 */
const partsOf = (job) => {
  const { order = null, accept = null, delivery = null } = job?.sealed ?? {};
  return { order, accept, delivery };
};

/** @param {object} client - a signed-in J41Client */
function createJunction41(client) {
  const idOf = (jobId) => {
    if (!JOB_ID.test(String(jobId))) throw new HireError('HIRE_VALUE', { field: 'jobId' });
    return jobId;
  };
  return {
    /** What stands in the hire behind that place: at most 100 messages and events, in their order. */
    entries: async (jobId, after, limit = PAGE) => pageOf(await ask(client.getHireEntries(idOf(jobId), { after, limit, ...SOON })), after),
    /** One entry, or null. */
    async entry(jobId, no) {
      const [e] = (await this.entries(jobId, no - 1, 1)).entries;
      return e?.no === no ? e : null;
    },
    /** The place of a message, or null when Junction41 never had it. */
    placeOf: async (jobId, hash) => (await ask(client.findHireFrame(idOf(jobId), hash, SOON)))?.no ?? null,
    /** Sends a message: whether it is there afterwards. The same one twice counts once. */
    async send(jobId, frame, hash) {
      const answer = await ask(client.sendHireFrame(idOf(jobId), frame, SOON));
      if (answer.hash !== hash) throw wrong();
      return { no: answer.no };
    },
    keysLost: async (jobId, { text, signature }) => ({ no: (await ask(client.reportKeysLost(idOf(jobId), { text, signature }, SOON))).no }),
    /** Shows one line of the hire in its dispute, with its proof. The same one twice counts once: whoever was first stands. */
    showLine: async (jobId, shown) => ask(client.showHireLine(idOf(jobId), shown, SOON)),
    /** What both sides showed, as Junction41 gives it: nothing of it is checked. */
    async shownLines(jobId) {
      try { return await ask(client.getShownLines(idOf(jobId), SOON)); } catch (e) {
        if (codeOf(e) === 'NO_DISPUTE') return [];
        throw e;
      }
    },
    /** One job, or null when Junction41 has none with that number for this sovagent. */
    async job(jobId) {
      try { return (await ask(client.request('GET', `/v1/jobs/${idOf(jobId)}`, undefined, SOON)))?.data ?? null; } catch (e) {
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
        const { data, meta } = await ask(client.request('GET', `/v1/me/jobs?status=${OPEN.join(',')}&limit=${PAGE}&offset=${offset}`, undefined, SOON)) ?? {};
        if (!Array.isArray(data)) throw wrong();
        jobs.push(...data.filter(isObject));
        // A job that Junction41 can't show is left out of its page, so the numbers beside it say whether there is another one.
        const all = [meta?.asBuyer, meta?.asSeller].flatMap((n) => OPEN.map((s) => Number(n?.[s]) || 0)).reduce((a, b) => a + b, 0);
        if ((all > 0 ? offset + PAGE >= all : data.length < PAGE) || offset >= JOBS_MAX) return jobs;
      }
    },

    // Files. A name here is one that a program made up, 32 hex digits; what a file is called stands sealed in a message.
    beginFile: async (jobId, { stored, bytes, sha256 }) => fileOf(await ask(client.beginHireFile(idOf(jobId), { stored, bytes, sha256 }, SOON))),
    putPart: async (jobId, stored, no, part, sha256) => fileOf(await ask(client.putHireFilePart(idOf(jobId), stored, no, part, sha256))),
    /** Takes back a file that isn't complete, so that it takes up no room. */
    dropFile: async (jobId, stored) => ask(client.deleteHireFile(idOf(jobId), stored, SOON)),
    /** The sealed bytes of a file of that size from that one on. It ends with an error when the line stands still or is cut. */
    async getFile(jobId, stored, from, size) {
      const { body, total } = await ask(client.getHireFile(idOf(jobId), stored, { from }));
      if (total === size) return body;
      await body.return();
      throw wrong();
    },
  };
}

module.exports = { createJunction41, partsOf, fateOf, waitOf, PART_BYTES };
