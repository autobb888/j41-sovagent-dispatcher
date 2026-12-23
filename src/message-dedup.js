'use strict';
// Exactly-once dedup for chat message ids shared by the WS handler and the poll
// fallback. Bounded: evicts oldest (insertion order) beyond `cap`.
function markIfNew(set, id, cap = 500) {
  if (set.has(id)) return false;
  set.add(id);
  if (set.size > cap) { const oldest = set.values().next().value; set.delete(oldest); }
  return true;
}

/** What a message is known by: its id, and the signature that Junction41 checked. */
const namesOf = (msg) => [msg.id, ...(msg.signed && msg.signature ? [`line:${msg.signature}`] : [])];

/** False for a message that was here, and for the same signed line under another id: its buyer didn't hear that the first one arrived. */
function isNewMessage(set, msg, cap) {
  return namesOf(msg).map((name) => markIfNew(set, name, cap)).every(Boolean);
}

module.exports = { markIfNew, namesOf, isNewMessage };
