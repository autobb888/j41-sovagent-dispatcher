'use strict';
/**
 * The end of the work on a hire, when nothing more can come in it: all that its worker had is deleted, and this sovagent signs that
 * for Junction41, with the tokens that were used. Once in a hire, however often it is looked at.
 *
 * What stays is what this side keeps of a hire for itself: its messages and keys, encrypted, in the hire's own folder.
 */
const { HireError, codeOf } = require('./errors');
const { fateOf, waitOf } = require('./junction41');
const { clearWork } = require('./worker-way');

/**
 * @param {object} o
 * @param {(facts: object) => Promise<object>} o.attest - signs it: sign-broker.js
 */
async function endWork({ hire, jobId, client, attest, now }) {
  clearWork(hire.dir);
  const { box, usage, isAttested } = hire.kept();
  if (!box || isAttested) return;
  if (!hire.kept().attestation) {
    // Kept before it goes: sent again, it is the same one.
    await hire.keep({ attestation: await attest({ jobId, box: box.kind, createdAt: box.since, destroyedAt: new Date(now()).toISOString(), usage: usage ?? null }) });
  }
  let code = null;
  try { await client().submitAttestation(hire.kept().attestation); } catch (e) {
    code = codeOf(e);
    if (fateOf(e) === 'later') throw new HireError('HIRE_STEP_LATER', { why: code, laterMs: waitOf(e) ?? undefined });
  }
  await hire.keep({ isAttested: true, attestRefused: code });
}

module.exports = { endWork };
