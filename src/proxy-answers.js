'use strict';
/**
 * A call of a model that is made twice because its answer got lost is answered twice and paid once.
 *
 * The buyer's program gives each call a name of its own (the header `Idempotency-Key`) and says the same one when it asks again. The answer is kept here for a while, in
 * memory only: no word of it goes on the disk. Whoever asks again while the first call still runs waits for its answer. That a call was counted stands in the hire's own file
 * too (session-allowance.js), without its words. So after a new start of this program it is made once more, and costs nothing.
 *
 * An answer that had to make room for others is gone, and its call counts as a new one. A call without a name is a new one each time, as ever.
 */
const crypto = require('node:crypto');

/** So long a buyer's program can ask for the same call again. */
const KEEP_MS = 10 * 60_000;
/** Most that is kept of all answers, and of one hire's. One that is larger than the second isn't kept at all. */
const MOST = 48 * 1024 * 1024;
const MOST_OF_ONE = 8 * 1024 * 1024;
const NAME = /^[\x21-\x7e]{1,200}$/;

const hash = (...parts) => {
  const h = crypto.createHash('sha256');
  for (const part of parts) h.update(`${Buffer.byteLength(part)}:`).update(part);
  return h.digest('hex').slice(0, 32);
};

/** The call that this request makes, by its name: { hire, id, body }. Null where it has none, undefined where the name is none. */
function callOf(name, { agentId, buyer, jobId, body }) {
  if (name === undefined || name === '') return null;
  if (typeof name !== 'string' || !NAME.test(name)) return undefined;
  const hire = hash(String(agentId), String(buyer), String(jobId));
  return { hire, id: hash(hire, name), body: hash(String(body)) };
}

function createAnswers({ now = Date.now, most = MOST, mostOfOne = MOST_OF_ONE } = {}) {
  const calls = new Map(); // id → { hire, body, at, size, answer } or, while it runs, { hire, body, running }. The oldest first
  let size = 0;
  const drop = (id) => { size -= calls.get(id)?.size ?? 0; calls.delete(id); };
  const ofHire = (hire) => { let sum = 0; for (const its of calls.values()) if (its.hire === hire) sum += its.size ?? 0; return sum; };

  function keep({ hire, id, body }, answer) {
    const its = Buffer.byteLength(answer.body);
    if (its > mostOfOne) return;
    for (const [old, { hire: whose, at }] of calls) {
      if (at === undefined) continue; // it runs
      if (now() - at >= KEEP_MS || size + its > most || (whose === hire && ofHire(hire) + its > mostOfOne)) drop(old);
    }
    size += its;
    calls.set(id, { hire, body, at: now(), size: its, answer });
  }

  return {
    /** What there is of this call: null, or { isOther } where the name was used for another one, { answer }, or { running }: a promise of its answer, null where it failed. */
    of({ id, body }) {
      const its = calls.get(id);
      if (its?.at !== undefined && now() - its.at >= KEEP_MS) { drop(id); return null; }
      if (!its) return null;
      if (its.body !== body) return { isOther: true };
      return its.answer ? { answer: its.answer } : { running: its.running };
    },
    /** This call is made now. Gives what ends it, once: with its answer, { status, headers, body }, or with null where it failed. */
    begin(call) {
      let tell;
      const mark = { hire: call.hire, body: call.body, running: new Promise((resolve) => { tell = resolve; }) };
      calls.set(call.id, mark);
      return (answer = null) => {
        if (calls.get(call.id) !== mark) return;
        calls.delete(call.id);
        if (answer) keep(call, answer);
        tell(answer);
      };
    },
    /** For tests: as if all had to make room. */
    forget() { for (const [id, { at }] of [...calls]) if (at !== undefined) drop(id); },
  };
}

module.exports = { KEEP_MS, answers: createAnswers(), callOf, createAnswers };
