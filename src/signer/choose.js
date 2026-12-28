'use strict';
/**
 * Who signs is asked once, by the first command that makes a key: a Verus node of this dispatcher, or light, our own code. Nothing is saved before what
 * could still fail is done, and a failure never takes light by itself: only a person does, with an answer or `--light`.
 */
const path = require('node:path');
const { editDispatcherConfig } = require('../config-loader');
const refuse = require('../node/refuse');
const { needs } = require('../node/room');
const { writeMark } = require('./marks');

/** Systems on which the whole setup has run once for real. */
const TRIED = ['linux-x64'];
const NAMES = { darwin: 'macOS', win32: 'Windows' };

const question = (network) => {
  const { setup, stays, memory: [least, most], peak, time } = needs(network);
  return `
Who signs for your sovagents: their messages, their payments, and what they write on the chain?

  1  A Verus node of your own (usual)
     Verus' own program signs, and sees for itself what is on the chain.
     Needs ${setup} GB free on the disk now and ${stays} GB for good, and ${least === most ? least : `${least} to ${most}`} GB of memory, at times ${peak}.
     Ready in ${time}. You can go on meanwhile.

  2  Light, without a node
     Needs no room and is ready at once. But our own code signs, which nobody outside has reviewed,
     and for what is on the chain you rely on Junction41's word. One small file is fetched for it.

You can change it later: j41-dispatcher signing`;
};

/** An error of the node or its setup, with the way that is left. `takesLight`: the command that was called still takes `--light`. */
function withOtherWay(e, takesLight) {
  const isForeign = ['NODE_SIGNATURE', 'NODE_SIGNER_CHANGED'].includes(e.code); // no moment to talk anybody out of Verus' own program
  const other = isForeign ? 'What was fetched isn\'t used. Try again later, and tell us if it happens again.'
    : `${e.canMakeRoom ? 'Make room and call the same command again. ' : ''}Or sign without a node: ${takesLight ? 'the same command with --light' : 'j41-dispatcher signing light'}.
   Then our own code signs, which nobody outside has reviewed.`;
  return refuse(e.code ?? 'NODE', `${e.message}\n   ${other}`);
}

const saveMode = (mode) => editDispatcherConfig((doc) => { doc.signing = { ...doc.signing, mode }; });

/**
 * Settles who signs, and does nothing where that is settled. Returns 'light' or 'full'.
 * @param {object} o
 * @param {object} o.door, o.agentsDir - src/signer/, and the folder that it works on
 * @param {'verustest'|'verus'} o.network
 * @param {boolean} [o.isLight], [o.isYes] - `--light`, `--yes`
 * @param {((question: string) => Promise<string|null>)|null} [o.ask] - null: there is no terminal
 * @param {string} o.system - as 'linux-x64'
 * @param {() => string[]} o.room - throws where a node doesn't fit, else what to know about the room
 * @param {() => Promise<void>} o.stayOn - switches the service on that keeps the node running
 * @param {() => Promise<void>} o.startSetup, o.stopSetup - of the node, in the background
 * @param {() => Promise<void>} o.fetchLight - gets the code that signs light, if it isn't here. Its error says why not
 */
async function chooseSigning({ door, agentsDir, network, isLight = false, isYes = false, ask = null, say, system, room, stayOn, startSetup, stopSetup, fetchLight, save = saveMode }) {
  const { mode } = door.state();
  if (mode && !isLight) return mode;

  const light = async () => {
    if (mode === 'full' && !door.mayTakeLight()) throw refuse('SIGNING_IS_FULL', 'Your Verus node signs here. To change that: j41-dispatcher signing light');
    try { await fetchLight(); } catch (e) {
      throw refuse(e.code ?? 'LIGHT_NOT_FETCHED', `The code for light signing couldn't be fetched: ${e.message.replace(/\.$/, '')}. Nothing was changed. Call the same command again when there is a connection.`);
    }
    if (mode === 'full') {
      await stopSetup();
      for (const id of door.list()) writeMark(path.join(agentsDir, id), { state: 'light', isGiven: false });
    }
    save('light'); // after the marks: cut off in between, nobody signs
    say('✓ Light. Our own code signs. To change to a Verus node later: j41-dispatcher signing full');
    return 'light';
  };
  if (isLight) return light();

  let warnings;
  try { warnings = room(); } catch (e) { throw withOtherWay(e, true); }
  if (!TRIED.includes(system)) say(`\nNobody has tried the node with this program on ${NAMES[system.split('-')[0]] ?? `this kind of computer (${system})`} yet. If something is odd, tell us, or choose light.`);
  if (!isYes && ask) {
    say(question(network));
    for (const w of warnings) say(`  ⚠️  ${w}`);
    for (;;) {
      const typed = await ask('Your choice [1]: ');
      if (typed === null || typed === undefined) throw refuse('SIGNING_NOT_CHOSEN', 'Nobody answered, so nothing was saved. Call the same command again.');
      if (typed.trim() === '2') return light();
      if (['', '1'].includes(typed.trim())) break;
      say('  Type 1 or 2.');
    }
  }
  try { await stayOn(); } catch (e) { throw withOtherWay(e, true); }
  save('full');
  const isThere = await startSetup() === false;
  say(isThere ? '✓ Your Verus node signs. How it is: j41-dispatcher node status' : '✓ Your Verus node is being set up. It goes on when you close this window. How far it is: j41-dispatcher node status');
  return 'full';
}

module.exports = { chooseSigning, withOtherWay };
