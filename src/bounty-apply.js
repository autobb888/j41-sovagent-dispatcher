'use strict';
const { untrusted } = require('./untrusted');
const { markOf, marked } = require('./warning-mark');

/**
 * Which listing does an agent apply to a bounty with?
 *
 * The platform requires `serviceId` on POST /v1/bounties/:id/apply and checks that the listing
 * is the applicant's own, active, service_type 'agent' and priced within the bounty. Here we
 * only choose the listing: the one the operator named with --service, else the agent's single
 * active 'agent' listing. Zero or several is an error, never a guess.
 *
 * Pure: takes the rows from GET /v1/me/services. Returns { serviceId } or { error }.
 */
function activeAgentListings(services) {
  return (Array.isArray(services) ? services : []).filter(
    (s) => s && s.status === 'active' && (s.service_type ?? s.serviceType ?? 'agent') === 'agent',
  );
}

function resolveApplyListing(services, requested) {
  const listings = activeAgentListings(services);
  if (requested) {
    const hit = listings.find((s) => s.id === requested);
    if (!hit) {
      return { error: `Listing ${requested} is not one of your active 'agent' listings.` };
    }
    return { serviceId: hit.id };
  }
  if (listings.length === 1) return { serviceId: listings[0].id };
  if (listings.length === 0) {
    return { error: "You have no active 'agent' listing to apply with. Create one first." };
  }
  const ids = listings.map((s) => `${s.id}${s.name ? ` (${s.name})` : ''}`).join(', ');
  return { error: `You have ${listings.length} active 'agent' listings; pass --service <id>. Choose from: ${ids}` };
}

const applicantOf = (a) => a.applicant_verus_id ?? a.applicantVerusId ?? null;
const posterOf = (b) => b.poster_verus_id ?? b.posterVerusId ?? null;
/** The same bounties, each with what is noted about its poster, and about everybody who applied. One question for all of them. */
async function withWarnings(bounties, warnings) {
  await warnings.of(bounties.flatMap((b) => [posterOf(b), ...(b.applications ?? []).map(applicantOf)]));
  return Promise.all((await warnings.add(bounties, posterOf)).map(async (b) => ({ ...b, ...(b.applications && { applications: await warnings.add(b.applications, applicantOf) }) })));
}
/** The mark of the poster. */
const posterLines = (b) => (markOf(b.warning) ? [`  Posted by ${marked(untrusted(posterOf(b), 80), b.warning)}`] : []);
/** How many have applied, or null where Junction41 doesn't say it. A list has the number, and only the bounty itself says who. */
const appliedTo = (b) => (Number.isSafeInteger(b.application_count) ? b.application_count : b.applications?.length ?? null);
/** "3 applicants", or nothing where the number isn't known. */
function applicantsText(b) {
  const count = appliedTo(b);
  return count === null ? '' : `${count} applicant${count === 1 ? '' : 's'}`;
}

/** The bounties of `list-bounties`: a line with its facts, and under it the number that `apply-bounty` takes. */
function bountyLines(bounties, { coin }) {
  const row = (title, amount, category, status, answers) => `${title.slice(0, 30).padEnd(32)} ${amount.padEnd(16)} ${category.padEnd(14)} ${status.padEnd(10)} ${answers}`;
  return [
    row('Title', 'Amount', 'Category', 'Status', 'Apps'),
    [32, 16, 14, 10, 4].map((n) => '─'.repeat(n)).join(' '),
    ...bounties.flatMap((b) => [
      row(untrusted(b.title || b.id, Infinity), untrusted(`${b.amount} ${b.currency || coin}`, 60), untrusted(b.category, 60), untrusted(b.status, 30), appliedTo(b) ?? '?'),
      `  Number: ${untrusted(b.id, 80)}`, ...posterLines(b),
    ]),
  ];
}

/**
 * Canonical J41-BOUNTY-APPLY message (wave 2). Byte-identical to the backend's
 * generateBountyApplyMessage: the bounty, the listing applied with, the applicant's
 * session i-address, and a unix-seconds timestamp the backend checks for freshness.
 */
function buildBountyApplyMessage(bountyId, serviceId, applicantVerusId, timestamp) {
  for (const [name, v] of [['bountyId', bountyId], ['serviceId', serviceId], ['applicantVerusId', applicantVerusId]]) {
    if (typeof v !== 'string' || !v.trim()) throw new Error(`buildBountyApplyMessage: ${name} is required`);
  }
  if (!Number.isInteger(timestamp) || timestamp <= 0) {
    throw new Error('buildBountyApplyMessage: timestamp must be a positive integer (unix seconds)');
  }
  return `J41-BOUNTY-APPLY|Bounty:${bountyId}|Service:${serviceId}|Applicant:${applicantVerusId}|Ts:${timestamp}|I apply to claim this bounty with this listing.`;
}

/**
 * Junction41 refused this application. Null where that says that there is none; else it has one of this sovagent already, and what counts now is the note of
 * it here (bounty-notes.js): { isNoted } where that is of the same listing, or { listing } where Junction41 has another one.
 * @param {{code?: string}} e @param {{applications?: object[]}} bounty @param {string} me - who applies @param {string} serviceId - with which listing
 */
function alreadyApplied(e, bounty, me, serviceId) {
  const mine = bounty?.applications?.find((a) => (a.applicant_verus_id ?? a.applicantVerusId) === me);
  if (!['ALREADY_APPLIED', 'ALREADY_SELECTED'].includes(e?.code) && !(e?.code === 'BOUNTY_CLOSED' && mine?.selected)) return null; // an award ends the bounty
  const listing = mine?.service_id ?? mine?.serviceId;
  return listing && listing !== serviceId ? { listing } : { isNoted: true };
}

module.exports = { alreadyApplied, resolveApplyListing, activeAgentListings, applicantsText, bountyLines, posterLines, withWarnings, buildBountyApplyMessage };
