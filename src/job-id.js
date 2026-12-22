'use strict';
/**
 * The numbers of jobs and extensions, and the ids of transactions. Capital letters mean the same in them, but not in the name of
 * a file, a lock or a ledger's key: with the same number written in another way, the note of whom a job is paid to isn't found,
 * and neither is the payment that has gone out already. So they are in small letters as soon as they are here: as they are typed
 * (cli.js), in every answer (`spellAnswers`) and event, and again where a file is named after one. An i-address has one spelling only.
 */
const UUID = /(?<![0-9a-z])[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![0-9a-z])/gi;
const TXID = /^[0-9a-f]{64}$/i;
/** What has such a number or id in an answer: id, jobId, extensionId, legId, txid, platformFeeTxid. */
const IS_ID = /id$/i;
const MAX_DEPTH = 8;

function isValidJobId(id) { return typeof id === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(id); }

function oneSpelling(id) {
  if (typeof id !== 'string') return id;
  return TXID.test(id) ? id.toLowerCase() : id.replace(UUID, (number) => number.toLowerCase());
}

/** An answer or an event with all its ids in one spelling. Changes it, and returns it. */
function spelled(answer, depth = 0) {
  if (!answer || typeof answer !== 'object' || depth > MAX_DEPTH) return answer;
  for (const [key, value] of Object.entries(answer)) {
    if (typeof value === 'string') { if (IS_ID.test(key)) answer[key] = oneSpelling(value); } else spelled(value, depth + 1);
  }
  return answer;
}

const isSpelled = new WeakSet();
/** From now on this client's answers come so. An answer about another job than the one that was asked for is an error. */
function spellAnswers(client) {
  if (!client || isSpelled.has(client)) return client;
  isSpelled.add(client);
  for (const name of ['request', 'getJob', 'createJob', 'getMyJobs', 'getExtensions']) {
    if (typeof client[name] !== 'function') continue;
    const ask = client[name].bind(client);
    client[name] = async (...args) => {
      const answer = spelled(await ask(...args));
      if (name === 'getJob' && answer?.id !== undefined && answer.id !== oneSpelling(args[0])) {
        throw Object.assign(new Error('Junction41 answered with another job than the one asked for'), { code: 'OTHER_JOB' });
      }
      return answer;
    };
  }
  return client;
}

module.exports = { isValidJobId, oneSpelling, spelled, spellAnswers };
