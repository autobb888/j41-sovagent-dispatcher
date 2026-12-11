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
async function runProfilePublish({
  client, wif, network, agentDir, additions, buildIdentityUpdateTx, expiryForIdentity, confirmRemovals = async () => false,
}) {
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
    // Fix round 3 I-2: a publish that takes services off the identity broadcasts only once the operator says yes
    // (the editors rebuild profile.json, so a removal can be a side effect). The default refuses.
    confirm: async (p) => {
      if (!p.removed || p.removed.length === 0) return true;
      if (await confirmRemovals(p.removed)) return true;
      const err = new Error(`This publish would remove from your identity's services: ${p.removed.join(', ')} (in the last `
        + 'publish, no longer in profile.json). Nothing was written. Confirm the removal (answer y, or pass '
        + '--confirm-removals), or put them back in profile.json.');
      err.code = 'REMOVALS_NOT_CONFIRMED';
      err.removals = p.removed;
      throw err;
    },
  });
  if (written.written && planned && planned.record) writePublishedBaseline(agentDir, planned.record);
  return { ...written, planned };
}

/**
 * Ask before a publish removes services: yes with the --confirm-removals flag, else a y/N prompt on a terminal, else
 * no (a non-interactive run without the flag refuses, listing them).
 */
function removalConfirmer(flag, { isTTY = () => !!(process.stdin && process.stdin.isTTY), prompt = askYesNo, log = console.log } = {}) {
  return async (names) => {
    if (flag) return true;
    if (!isTTY()) return false;
    log(`   This publish removes from your identity's services (J41 then retires the listings): ${names.join(', ')}`);
    return prompt('   Remove them? (y/N) ');
  };
}

function askYesNo(question) {
  const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question, (a) => {
    rl.close();
    resolve(/^y(es)?$/i.test(String(a).trim()));
  }));
}

/** What the publish kept from the chain, did not apply, or removed, for the operator. */
function publishSummaryLines(planned, { agentId = '<agent-id>' } = {}) {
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
    // Not "added elsewhere": a service the operator dropped from profile.json before the first publish with a record
    // is in neither the file nor the record too (fix round 3 I-1). A publish never removes these.
    lines.push(planned.hasRecord
      ? `Kept on chain, not in profile.json or the last publish: ${planned.keptServices.join(', ')}.`
      : `Kept on chain, not in profile.json (no record of an earlier publish, so nothing is removed): ${planned.keptServices.join(', ')}.`);
    for (const name of planned.keptServices) {
      lines.push(`  To take "${name}" off your identity: j41-dispatcher service-remove ${agentId} ${JSON.stringify(name)} --yes`);
    }
  }
  if (planned.added.length > 0) lines.push(`New services: ${planned.added.join(', ')}.`);
  return lines;
}

module.exports = { runProfilePublish, publishSummaryLines, removalConfirmer };
