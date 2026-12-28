'use strict';
/** For the list of what waits for the owner (src/lists/attention.js): VerusIDs that buy, and that nobody could take back if their key was stolen. */
const { doorHere } = require('../signer/here');
const { untrusted } = require('../untrusted');
const { isBuyer } = require('./role');

/** @returns {{items: {id: string, text: string, do: string}[], notAsked: {what: string, why: string}[]}} */
function nobodyTakesBack({ agentsDir, ids }) {
  const door = doorHere({ agentsDir });
  const items = [];
  const notAsked = [];
  for (const id of ids) {
    try {
      const facts = door.facts(id);
      if (!isBuyer(facts) || !facts.identity || !facts.iAddress || facts.takenBackBy) continue;
      items.push({
        id, text: `Nobody could take ${untrusted(facts.identity, 100)} back if its key was stolen from this computer, and it holds the pocket money of your programs. Name a VerusID of yours for that.`,
        do: `j41-dispatcher buyer add ${id}`,
      });
    } catch (e) { notAsked.push({ what: `who can take ${id} back`, why: untrusted(e.message, 200) }); }
  }
  return { items, notAsked };
}

module.exports = { nobodyTakesBack };
