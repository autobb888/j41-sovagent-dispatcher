'use strict';
/**
 * What isn't possible where our own Verus node signs, each with its code and its sentence. A command asks before it asks anybody anything, and before it
 * writes or pays: `const no = notWithNode(door, 'private'); if (no) …`. The code of light signing is never the way around it.
 */
const refuse = require('../node/refuse');

const NOT = {
  private: {
    code: 'NODE_NO_PRIVATE',
    message: 'Private payments aren\'t possible with your Verus node yet: it would send one before anybody can check it. They work with light signing: j41-dispatcher signing light',
  },
  local: {
    code: 'NODE_NO_LOCAL',
    message: 'Without containers a worker reads the key itself, and with your Verus node nobody may. Use containers (j41-dispatcher config --runtime docker), or light signing in a folder for trying things out.',
  },
};

/** null where it is possible, else {code, message}. */
const notWithNode = (door, what) => (door.state().mode === 'full' ? NOT[what] : null);

/** Throws where it isn't possible. */
function insistOn(door, what) {
  const no = notWithNode(door, what);
  if (no) throw refuse(no.code, no.message);
}

module.exports = { NOT, insistOn, notWithNode };
