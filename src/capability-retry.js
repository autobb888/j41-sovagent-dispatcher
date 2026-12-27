'use strict';
// Pure selector: which agents still need a capability retry. Caller stops the
// retry timer when this returns empty.
function stillFailed(state, agents) {
  // `_servicesFetchFailed`: the identity loaded but the J41 listings did not. The accept
  // price gate needs those rows, so the agent is retried until they load.
  // `termsUnread`: what the agent promises its buyers wasn't read, and it takes no hire until it is.
  return agents.filter((a) => {
    if (state.termsUnread?.has(a.id)) return true;
    const cap = state.capabilities.get(a.id);
    return !!cap && (cap._fetchFailed === true || cap._servicesFetchFailed === true);
  });
}
/** Nothing failed: Junction41 has no listing of it yet. That is said once, and it is looked for without a word. */
const isOnlyUnlisted = (state, { id }) => state.capabilities.get(id)?._notListed === true && !state.termsUnread?.has(id);
module.exports = { stillFailed, isOnlyUnlisted };
