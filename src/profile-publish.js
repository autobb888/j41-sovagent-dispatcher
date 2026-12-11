'use strict';
/**
 * Publish profile.json to the sovagent's identity (the dashboard's "Publish VDXF Update", and finalize's publish).
 *
 * profile.json can be stale: a price or pause written on chain (by this dispatcher before it kept the file in step, by
 * J41's editor, or by another machine) is not in it. Writing the file as it is would undo that change (Task 3 review
 * I-2). So the publish reads the identity and carries the chain where the operator did not change the file
 * (planPublishWrite): the agent status on chain is kept; inside a service only the fields changed in the file since
 * the last publish take the file's value (with no record, only fields the chain lacks); a service removed from the
 * file since the last publish is removed, one added elsewhere is kept. The last publish is recorded
 * (published-listing.json) once the update is broadcast.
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
  if (written.written && planned && planned.record) writePublishedBaseline(agentDir, planned.record);
  return { ...written, planned };
}

/** What the publish kept from the chain, did not apply, or removed, for the operator. */
function publishSummaryLines(planned) {
  const lines = [];
  if (!planned) return lines;
  if (planned.statusCarried) lines.push(`Agent status kept as on chain: ${planned.statusCarried} (activate / sales-mode change it).`);
  for (const k of planned.keptFromChain) {
    lines.push(`"${k.name}": kept the chain's ${k.fields.join(', ')} (not changed in profile.json since the last publish).`);
  }
  for (const k of planned.notApplied || []) {
    lines.push(`"${k.name}": profile.json's ${k.fields.join(', ')} NOT applied — no record of an earlier publish from `
      + 'this machine, so the chain wins. They will not be applied later either; to change them, edit profile.json again '
      + 'after this publish and publish.');
  }
  if ((planned.removed || []).length > 0) {
    lines.push(`Removed from your identity's services (no longer in profile.json): ${planned.removed.join(', ')}.`);
  }
  if (planned.keptServices.length > 0) {
    lines.push(planned.hasRecord
      ? `Kept on chain (added elsewhere, never in profile.json): ${planned.keptServices.join(', ')}.`
      : `Kept on chain, not in profile.json (no record of an earlier publish, so nothing is removed): ${planned.keptServices.join(', ')}.`);
  }
  if (planned.added.length > 0) lines.push(`New services: ${planned.added.join(', ')}.`);
  return lines;
}

module.exports = { runProfilePublish, publishSummaryLines };
