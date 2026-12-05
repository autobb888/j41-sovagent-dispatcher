'use strict';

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

module.exports = { resolveApplyListing, activeAgentListings };
