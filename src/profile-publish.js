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

const { askLine } = require('./ask');
const { planPublishWrite, writeIdentityUpdate } = require('./onchain-listing');
const { readPublishedBaseline, writePublishedBaseline } = require('./listing-local-state');

/**
 * @param {object} p
 * @param {object} p.additions  buildAgentContentMultimap(profile, services, disputePolicy)
 * @param {object} [p.unasked]  profile.json's `profile.unasked`: the values that the walkthrough of an earlier version wrote without a question
 * @param {object} [p.profile]  profile.json's `profile` and `p.disputePolicy`, its terms: what goes on a name below one of the five parents (new-form.js)
 * @returns {Promise<{written:boolean, txid:string|null, planned:object}>}
 */
async function runProfilePublish({
  client, key, agentDir, additions, unasked, profile, disputePolicy, expiryForIdentity, confirmRemovals = async () => false,
}) {
  const base = readPublishedBaseline(agentDir);
  let planned = null;
  const written = await writeIdentityUpdate({
    client,
    key,
    expiryForIdentity,
    plan: (identityData) => {
      planned = planPublishWrite(identityData, { additions, unasked, profile, disputePolicy, baseline: base ? base.services : null });
      return planned;
    },
    // Fix round 3 I-2: a publish that takes services off the identity broadcasts only once the operator says yes
    // (the editors rebuild profile.json, so a removal can be a side effect). The default refuses.
    // Final review B-I2: the same yes for a revival (a service of the last publish that is still in profile.json and
    // no longer on chain: it was removed or renamed on chain elsewhere, and this publish would list it again).
    confirm: async (p) => {
      const removed = p.removed || [];
      const revived = p.revived || [];
      if (removed.length === 0 && revived.length === 0) return true;
      if (await confirmRemovals(removed, { revived })) return true;
      const parts = [];
      if (removed.length > 0) {
        parts.push(`This publish would remove from your identity's services: ${removed.join(', ')} (in the last `
          + 'publish, no longer in profile.json).');
      }
      if (revived.length > 0) {
        parts.push(`This publish would put back on your identity's services: ${revived.join(', ')} (in the last publish `
          + 'and in profile.json, but no longer on chain: removed or renamed on chain elsewhere, for example with '
          + "J41's \"Edit on chain\"). J41 would list them again with profile.json's values.");
      }
      const fix = [];
      if (removed.length > 0) fix.push('put the removed services back in profile.json');
      if (revived.length > 0) fix.push('take the others out of profile.json (j41-dispatcher service-remove <agent-id> "<name>" --yes drops a service from profile.json and the publish record)');
      const err = new Error(`${parts.join(' ')} Nothing was written. Confirm (answer y, or pass --confirm-removals), or ${fix.join(', or ')}.`);
      err.code = 'REMOVALS_NOT_CONFIRMED';
      err.removals = removed;
      err.revivals = revived;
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
function removalConfirmer(flag, { isTTY = () => !!(process.stdin && process.stdin.isTTY), prompt = askLine, log = console.log, indent = '   ' } = {}) {
  return async (names, { revived = [] } = {}) => {
    if (flag) return true;
    if (!isTTY()) return false;
    if (names.length > 0) {
      log(`${indent}This publish removes from your identity's services (J41 then retires the listings): ${names.join(', ')}`);
    }
    if (revived.length > 0) {
      log(`${indent}This publish puts back on your identity's services: ${revived.join(', ')}`);
      log(`${indent}  They are in profile.json and in the last publish, but no longer on chain (removed or renamed on chain`);
      log(`${indent}  elsewhere). J41 would list them again with profile.json's values.`);
    }
    const question = names.length > 0 && revived.length > 0 ? 'Remove and put back as listed?'
      : names.length > 0 ? 'Remove them?' : 'Put them back?';
    return isYes(await prompt(`${indent}${question} (y/N) `));
  };
}

/** A typed answer (or a boolean from a prompt that already decided) is a yes only for y / yes. */
function isYes(answer) {
  if (answer === true) return true;
  return typeof answer === 'string' && /^y(es)?$/i.test(answer.trim());
}

/** What the publish kept from the chain, did not apply, or removed, for the operator. */
function publishSummaryLines(planned, { agentId = '<agent-id>' } = {}) {
  const lines = [];
  if (!planned) return lines;
  if (planned.statusCarried) lines.push(`Agent status kept as on chain: ${planned.statusCarried} (activate / sales-mode change it).`);
  lines.push(...(planned.leftOut || []));
  if ((planned.keptTerms || []).length > 0) lines.push(`Kept as on chain, because you said nothing else: ${planned.keptTerms.join(', ')}.`);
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
  if ((planned.revived || []).length > 0) {
    lines.push(`Put back on your identity's services (they had been removed or renamed on chain elsewhere): ${planned.revived.join(', ')}.`);
  }
  for (const group of planned.nameClashes || []) {
    lines.push(`These services on your identity share a name: ${group.map((n) => JSON.stringify(n)).join(', ')}. J41 shows only the `
      + 'most recently published for hire; the other one stands there as refused (DUPLICATE_LISTING_NAME). To take one off: '
      + `j41-dispatcher service-remove ${agentId} "<name>" --yes`);
  }
  for (const n of planned.notListed || []) {
    lines.push(`"${n.name}" is carried as it is on chain, and J41 does NOT list it: ${n.reason.replace(/ J41 would not list it; nothing was written\.$/, '')} Change that field in profile.json and publish again.`);
  }
  return lines;
}

module.exports = { runProfilePublish, publishSummaryLines, removalConfirmer, isYes };
