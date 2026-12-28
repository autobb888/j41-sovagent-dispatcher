'use strict';
/**
 * Waits for this dispatcher's Verus node, for a command that a person called: until it can sign texts, or until it is good for money. A setup that was cut
 * off goes on, and one that failed begins anew, once for each command. Whoever signs light waits for nothing.
 */
const { logOf, setupNow, startSetup } = require('../node/background');
const refuse = require('../node/refuse');
const { withOtherWay } = require('./choose');

const DOING = { fetch: 'fetched', check: 'checked', unpack: 'unpacked' };
const CHAIN = 1e9; // the only one of its files that is larger
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** [what it does, in words; what of it is said once where lines stay]. `left`: how many minutes, or null. */
function doing(s, setup, left) {
  if (setup.isRunning && DOING[setup.step] && setup.total > 0 && !s.isSetUp) {
    const part = Math.floor((setup.done / setup.total) * 100);
    return [`${part}% of ${setup.total > CHAIN ? 'the chain' : 'one of its files'} ${DOING[setup.step]}${left ? `, about ${left} min left` : ''}`, `${setup.step}${setup.total}:${Math.floor(part / 10)}`];
  }
  if (!s.isSetUp) return ['it is being set up', 'setup'];
  if (s.code === 'NODE_SYNCING') {
    const missing = /(\d+) blocks are missing/.exec(s.line)?.[1];
    return [`it catches up${missing ? `, ${missing} blocks are missing` : ''}`, s.code];
  }
  if (s.code === 'NODE_NO_PEERS') return ['it looks for other nodes', s.code];
  if (s.code === 'NODE_UNCOMPARED') return ['nobody has said yet whether it follows the right chain', s.code];
  return ['it is starting', 'start'];
}

/** One line that is written over on a terminal, and one for each change elsewhere. */
function lines(out) {
  let [said, from] = [null, null];
  const minutesLeft = ({ step, done, total }) => {
    if (step !== 'fetch' || !(total > 0)) { from = null; return null; }
    if (from?.total !== total) from = { total, done, at: Date.now() };
    const speed = (done - from.done) / (Date.now() - from.at);
    return speed > 0 ? Math.ceil((total - done) / speed / 60_000) : null;
  };
  return {
    waiting(s, setup) {
      const [what, key] = doing(s, setup, minutesLeft(setup));
      if (said === null) out.write('  Ctrl+C is safe while it waits: call the same command again later, and it goes on here.\n');
      if (out.isTTY) out.write(`\r\x1b[K  ⏳ Waiting for your Verus node: ${what}.`);
      else if (key !== said) out.write(`  ⏳ Waiting for your Verus node: ${what}.\n`);
      said = key;
    },
    end(line = null) {
      if (said === null) return;
      if (out.isTTY) out.write('\r\x1b[K');
      if (line) out.write(`${line}\n`);
    },
  };
}

/**
 * Ends when the node can do it, or throws where waiting is useless.
 * @param {object} o
 * @param {object} o.door, o.node - src/signer/, src/node/index.js
 * @param {string} o.root - the node's folder
 * @param {'texts'|'money'} o.need
 * @param {boolean} [o.takesLight] - the command has `--light`
 * @param {object} [o.out] - where its lines go
 */
async function waitForNode({ door, node, root, need, takesLight = false, out = process.stderr, everyMs = 5000, start = startSetup }) {
  if (door.state().mode !== 'full') return;
  const say = lines(out);
  const useless = (e) => { say.end(); throw withOtherWay(e, takesLight && door.mayTakeLight()); };
  for (let isStarted = false; ;) {
    const s = await node.look();
    if (need === 'money' ? s.isReady : s.isUp) { say.end(s.isReady ? '  ✓ Your Verus node is ready.' : '  ✓ Your Verus node can sign texts. Money waits until it has caught up.'); return; }
    const setup = setupNow({ root });
    const isUndone = s.code === 'NODE_NOT_SET_UP' || (setup.fault && !s.isUp);
    if (!setup.isRunning && isUndone && !isStarted) {
      await start({ root });
      isStarted = true;
    } else if (!setup.isRunning && isUndone) {
      if ((await node.look()).code !== s.code) continue; // it was done just now
      useless(setup.fault ?? refuse('NODE_SETUP_ENDED', `The setup of your Verus node ended before it was done. What it said is in ${logOf(root)}. Call the same command again: it goes on where it stopped.`));
    } else if (!setup.isRunning && !s.isUp && (s.isRed || s.code === 'NODE_STOPPED')) useless(refuse(s.code, s.line));
    say.waiting(s, setupNow({ root }));
    await wait(everyMs);
  }
}

module.exports = { waitForNode };
