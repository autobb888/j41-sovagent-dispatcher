'use strict';
/**
 * Publish profile.json to the sovagent's identity (the dashboard's "Publish VDXF Update", and finalize's publish).
 *
 * profile.json can be stale: a price or pause written on chain (by this dispatcher before it kept the file in step, by
 * J41's editor, or by another machine) is not in it. Writing the file as it is would undo that change (Task 3 review
 * I-2). So the publish reads the identity and carries the chain where the operator did not change the file
 * (planPublishWrite): the agent status on chain is kept, services on chain but not in the file are kept, and inside a
 * service only the fields changed in the file since the last publish take the file's value. The last publish is
 * recorded (published-listing.json) once the update is broadcast.
 */

const { planPublishWrite, writeIdentityUpdate } = require('./onchain-listing');
const { readPublishedBaseline, writePublishedBaseline } = require('./listing-local-state');

/**
 * @param {object} p
 * @param {object} p.additions  buildAgentContentMultimap(profile, services, disputePolicy)
 * @returns {Promise<{written:boolean, txid:string|null, planned:object}>}
 */
async function runProfilePublish({ client, wif, network, agentDir, additions, buildIdentityUpdateTx, expiryForIdentity }) {
  const base = readPublishedBaseline(agentDir);
  let planned = null;
  const written = await writeIdentityUpdate({
    client,
    wif,
    network,
    buildIdentityUpdateTx,
    expiryForIdentity,
    plan: (identityData) => {
      planned = planPublishWrite(identityData, { additions, baseline: base ? base.services : null });
      return planned;
    },
  });
  if (written.written && planned && planned.profileServices.length > 0) {
    writePublishedBaseline(agentDir, planned.profileServices);
  }
  return { ...written, planned };
}

/** What the publish kept from the chain, for the operator. */
function publishSummaryLines(planned) {
  const lines = [];
  if (!planned) return lines;
  if (planned.statusCarried) lines.push(`Agent status kept as on chain: ${planned.statusCarried} (activate / sales-mode change it).`);
  for (const k of planned.keptFromChain) {
    lines.push(`"${k.name}": kept the chain's ${k.fields.join(', ')} (not changed in profile.json since the last publish).`);
  }
  if (planned.keptServices.length > 0) {
    lines.push(`Kept on chain, not in profile.json: ${planned.keptServices.join(', ')}.`);
  }
  if (planned.added.length > 0) lines.push(`New services: ${planned.added.join(', ')}.`);
  return lines;
}

module.exports = { runProfilePublish, publishSummaryLines };
