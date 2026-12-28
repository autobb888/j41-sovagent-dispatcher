'use strict';
/**
 * Where our own Verus node signs, nothing new begins until it is ready for money: no hire is taken, no refund begun. Whoever can't give money back
 * takes none, and a buyer pays only for a hire that was taken. What is there goes on, for that needs texts only.
 */
const AWAY_MS = 5 * 60_000;
const LOOK_MS = 2000;
/** Before it was ready for the first time these take as long as they take: its chain is fetched, and then it catches up. */
const FIRST_TIME = ['NODE_NOT_SET_UP', 'NODE_SYNCING'];

/**
 * null: hires can be taken and money can go out. Otherwise the sentence why not.
 * @param {{door: object, node: () => object}} o the door of the keys (signer/), and what gives the node (node/index.js). In light it isn't asked for
 */
function whyNotNow({ door, node }) {
  if (door.state().mode !== 'full') return null;
  const s = node().state();
  return s.isReady ? null : `Your Verus node isn't ready: ${s.line}`;
}

/**
 * The same for a running dispatcher, which calls `look` after each look at the node.
 * @param {object} o - `door`, `node`: as above. `say`: a line for the log. `onUp()`: from now on it signs texts, `onReady()`: and spends money. `onAway(message)`: it has
 *   been away for five minutes, and its owner should hear of it
 */
function createGate({ door, node, say, onUp = () => {}, onReady = () => {}, onAway = () => {}, now = Date.now }) {
  const isFull = () => door.state().mode === 'full';
  let since = null; // when it stopped being ready
  let [isUp, wasReady, isTold, isAway] = [false, false, false, false];

  function look() {
    if (!isFull()) return;
    const s = node().state();
    if (s.isUp && !isUp) onUp();
    isUp = s.isUp;
    if (s.isReady) {
      if (isTold) say('Your node is ready. New hires are taken.');
      if (since !== null || !wasReady) onReady();
      [since, wasReady, isTold, isAway] = [null, true, false, false];
      return;
    }
    since ??= now();
    if (!wasReady && !isTold) say(`Your node isn't ready yet, so your sovagents take no new hires until it is. ${s.line}`);
    isTold ||= !wasReady;
    if (isAway || now() - since < AWAY_MS || (!wasReady && FIRST_TIME.includes(s.code))) return;
    [isAway, isTold] = [true, true];
    onAway(`Your Verus node ${s.isUp ? 'isn\'t ready for 5 minutes now' : 'has been away for 5 minutes'}. ${s.line} Until it is back your sovagents take no new hires, so nobody pays for one, and approved refunds wait.${
      s.isUp ? '' : ' Buyers still see your sovagents as open: turning that off needs a signature of your node.'}`);
  }

  /** Returns when it signs texts, or after `ms`. One that isn't there won't come in that time. */
  async function untilUp(ms) {
    if (!isFull()) return;
    for (let left = ms; left > 0; left -= LOOK_MS) {
      const s = await node().look();
      if (s.isUp || s.code === 'NODE_NOT_SET_UP') return;
      await new Promise((done) => { setTimeout(done, LOOK_MS); });
    }
  }

  return { look, untilUp, whyNotNow: () => whyNotNow({ door, node }), isAway: () => isAway };
}

module.exports = { createGate, whyNotNow };
