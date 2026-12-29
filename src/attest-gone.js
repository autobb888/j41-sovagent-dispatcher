'use strict';
/**
 * A hire is over and the dispatcher has taken its folder away. Mostly its worker has signed for Junction41 that all is deleted, before it left. Where it
 * hasn't (it died, it heard no word that the hire is over, or Junction41 didn't answer it), the dispatcher signs it, and only after the fact. If that
 * isn't possible either, the log names the hire: a buyer who was promised this word would otherwise miss it without anybody knowing.
 *
 * Sealed hires have their own way (sealed-hires/worker-end.js).
 */
const fs = require('node:fs');
const path = require('node:path');
const { withDeadline } = require('./money-outcome');

const WAIT_MS = 10_000;
const MOST = 1 << 20;
const BOXES = {
  docker: (jobId) => ({ containerId: `j41-job-${jobId}`, dataVolumes: ['/app/job'], deletionMethod: 'container-destroy+volume-rm' }),
  local: (jobId) => ({ containerId: `local-${jobId}`, dataVolumes: ['job-folder'], deletionMethod: 'process-end+folder-rm' }),
};

/** Did the worker of this folder sign it, and does Junction41 have that? Asked before the folder goes. */
function isAttested(jobDir) {
  try {
    return fs.readdirSync(jobDir).filter((name) => /^deletion-attestation.*\.json$/.test(name)).some((name) => {
      const file = path.join(jobDir, name);
      const { size, isPlain } = ((s) => ({ size: s.size, isPlain: s.isFile() }))(fs.lstatSync(file)); // the worker could write here: a link or a pipe isn't followed
      return isPlain && size < MOST && JSON.parse(fs.readFileSync(file, 'utf8')).isSubmitted === true;
    });
  } catch { return false; }
}

/**
 * Never throws, and takes ten seconds at most.
 * @param {{jobId: string, runtime: 'docker'|'local', agentInfo: object, startedAt?: number, getClient: () => Promise<object>, waitMs?: number}} o
 */
async function attestGone({ jobId, runtime, agentInfo, startedAt, getClient, waitMs = WAIT_MS }) {
  const { state, error } = await withDeadline((async () => {
    const { generateAttestationPayload, signAttestationWith } = require('@junction41/sovagent-sdk/dist/privacy/attestation.js');
    const destroyedAt = new Date().toISOString();
    const client = await getClient();
    const payload = generateAttestationPayload({
      jobId, ...BOXES[runtime](jobId), createdAt: startedAt ? new Date(startedAt).toISOString() : destroyedAt, destroyedAt, attestedBy: agentInfo.iAddress || agentInfo.identity,
    });
    await client.submitAttestation(await signAttestationWith(payload, (text) => agentInfo.key.signMessage(text)));
  })(), waitMs);
  if (state === 'value') console.log(`[Deletion] ${jobId.substring(0, 8)}: its worker hadn't signed that the data is deleted, so this dispatcher did`);
  else if (error?.code !== 'JOB_NOT_PAID') { // Junction41 keeps none for a hire that wasn't paid
    console.warn(`⚠️  [Deletion] ${jobId}: its data is deleted, but Junction41 has no signed word of that, and its buyer can't see it (${error?.message ?? 'no answer in time'})`);
  }
}

module.exports = { isAttested, attestGone };
