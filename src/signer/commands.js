'use strict';
/**
 * Who signs, for the commands that a person calls: choosing it (choose.js) and waiting for the node (wait.js), with the node, the folder and the terminal
 * of this computer. The running dispatcher doesn't wait here: it has its node beside it (src/node/parts.js, `attach`).
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writesAccount } = require('../account-usage');
const { askLine, askYes } = require('../ask');
const files = require('../disk-files');
const { holdFile } = require('../file-lock');
const { hasLocked } = require('../keys-migrate');
const { dispatcherRuns } = require('../lock-leftovers');
const { startSetup, stopSetup } = require('../node/background');
const { chainHave } = require('../node/get');
const { here } = require('../node/parts');
const refuse = require('../node/refuse');
const roomOf = require('../node/room');
const service = require('../node/service');
const settings = require('../node/settings');
const { stayOn } = require('../node/setup');
const { chooseSigning, saveMode } = require('./choose');
const { dropLight, fetchLight, hasLight } = require('./light-package');
const { waitForNode } = require('./wait');

/** Of `--light`, in each command that makes a key. */
const LIGHT_HELP = 'Sign without a Verus node: our own code does it, which nobody outside has reviewed. Without it you are asked, once';
const DIR = () => path.join(os.homedir(), '.j41', 'dispatcher');

/** While somebody has this no dispatcher starts: for the moments in which nobody signs. Gives what ends it, or null while somebody else has it. */
const holdStart = (dir) => holdFile(path.join(dir, 'no-start.lock'), { timeoutMs: 3000, staleMs: 2000 });

/** Our own signing code, fetched where it isn't here yet. Only a person's own words lead here. */
const getLight = async () => { if (!hasLight()) await fetchLight(); };

/** This computer, by the disk that the node is on, or will be. */
const lookAt = (root) => roomOf.lookHere(fs.existsSync(root) ? root : DIR());
/** Does a node fit here? Gives what to know about the room, and throws where it doesn't. */
const roomFor = ({ root, network }) => () => roomOf.insistOnRoom({ network, hasChain: settings.readNote(root)?.hasChain, have: chainHave(root) }, lookAt(root));

/**
 * Settles who signs, before a key is made. Throws where the command has to end.
 * @param {{door: object, isLight?: boolean, isFull?: boolean, isYes?: boolean}} o - as chooseSigning's
 */
async function chooseHere({ door, isLight, isFull, isYes }) {
  if (!isLight && !isFull && door.state().mode === 'light') return 'light';
  const { J41_SIGNING_MODE: said } = process.env;
  if (isLight && said && said !== 'light') throw refuse('SIGNING_ENV', `J41_SIGNING_MODE says "${said}", and that goes before --light. Take it out of the environment and call the same command again. Nothing was changed.`);
  const { root, network, node } = here();
  files.makeFolder(DIR()); // on a new computer nothing is there whose disk could be looked at
  return chooseSigning({
    door, agentsDir: path.join(DIR(), 'agents'), network, isLight, isFull, isYes, ask: process.stdin.isTTY ? askLine : null, say: (line) => console.log(line),
    system: lookAt(root).system,
    room: roomFor({ root, network }),
    stayOn: async () => stayOn({ kind: await service.pickKind() }),
    startSetup: () => startSetup({ root }),
    stopSetup: async () => {
      await stopSetup({ root });
      if (settings.readNote(root)?.isWanted) await node.stop();
    },
    fetchLight: getLight,
  });
}

/** The node starts where it should run and doesn't, and is set up where there is none. Returns when it is good for money. */
async function untilNodeIsReady({ root, node }) {
  const { code } = await node.look();
  if (code === 'NODE_MOVED') await startSetup({ root });
  if (['NODE_STOPPED', 'NODE_OFF', 'NODE_GAVE_UP', 'NODE_SETTINGS'].includes(code)) {
    const letGo = await settings.hold(root);
    try {
      if (code === 'NODE_SETTINGS') await node.stop();
      await node.start();
    } finally { letGo(); }
  }
  // Who signs isn't settled yet, or this wouldn't be called.
  await waitForNode({ door: { state: () => ({ mode: 'full' }), mayTakeLight: () => false }, node, root, need: 'money' });
}

/**
 * This computer, for a change of who signs (move.js).
 * @param {object} o - of cli.js: `door`, `isLocal()`, `unlock()`, `junction41()`: a client of it without a login
 */
function movingParts({ door, isLocal, unlock, junction41, say = (line) => console.log(line) }) {
  const { root, network, node } = here();
  const [dir, agentsDir] = [DIR(), path.join(DIR(), 'agents')];
  return {
    door, dir, agentsDir, root, network, node, say, isLocal, unlock, isTerminal: Boolean(process.stdin.isTTY),
    ask: (question) => askYes(question, { undone: 'nothing was changed', end: () => {} }),
    runs: () => dispatcherRuns(dir),
    holdStart: () => holdStart(dir),
    isEncrypted: () => hasLocked(agentsDir, { isHireKeyHere: true }),
    hasNode: () => settings.readNote(root)?.isSetUp === true,
    room: roomFor({ root, network }),
    choose: (o) => chooseHere({ door, ...o }),
    nodeForMoney: () => untilNodeIsReady({ root, node }),
    async stopNode() {
      await stopSetup({ root });
      const letGo = await settings.hold(root);
      try { await node.stop(); } finally { letGo(); }
    },
    /** `ofNode`, or Junction41 where the node doesn't answer. */
    chainWithoutNode: async (ofNode) => ((await node.look()).isUp ? ofNode : {
      height: async () => (await junction41().getChainInfo()).blockHeight,
      confirmations: async (txid) => Number((await junction41().getTxStatus(txid)).confirmations) || 0,
      leaving: async () => [],
    }),
    save: saveMode,
    light: { has: hasLight, fetch: getLight, drop: dropLight },
  };
}

/** Waits until the node of this dispatcher can sign texts, or is good for money. Returns at once where our own code signs. */
async function nodeFor(need, { door = require('./here').doorHere(), takesLight = false } = {}) {
  if (door.state().mode !== 'full') return;
  const { root, node } = here();
  await waitForNode({ door, node, root, need, takesLight });
}

/** What to do while the node is set up, for the end of `quickstart`: lines, none where nobody waits for it. */
async function meanwhile({ door, needsBox }) {
  if (door.state().mode !== 'full') return [];
  const { network, node } = here();
  if ((await node.look()).isReady) return [];
  return [
    `Your Verus node is being set up (${roomOf.needs(network).time.split(/[,:]/)[0]}). Good things to do meanwhile:`,
    ...(needsBox ? ['  j41-dispatcher build-image     the box that your sovagent works in, once'] : []),
    '  j41-dispatcher doctor          is everything else in place?',
    'You can call step 1 right away: it waits for the node by itself.',
  ];
}

/** Commands that a person calls: what they need the node for. A list has the actions of a command that need it for money, one with "--all" only then, and the others wait for nothing. A function says it of what was typed. */
const NEEDS = {
  finalize: 'money', 'update-profile': 'money', 'set-authorities': 'money', deactivate: 'money', activate: 'money', 'activate-all': 'money', 'deactivate-all': 'money',
  'service-price': 'money', 'service-remove': 'money', 'listing terms': 'money', 'api-setup': 'money', 'rental-setup': 'money', 'data-setup': 'money', 'tunnel-setup': 'money',
  'datasets publish': 'money', 'skill publish': 'money', offer: ['set', 'retire'], packs: ['add', 'remove'], keys: ['move'], brand: ['sign', 'leave', 'end', 'offer --all'],
  pay: 'money', extend: 'money', 'pay-rework': 'money', wallet: ['sweep', 'send', 'pass-on'], 'buyer empty': 'money', 'guest pass-on': 'money', 'hosted pay': 'money',
  account: ([action, , word], options) => (writesAccount({ action, word, options }) ? 'money' : null),
  hire: 'texts', 'guest add': 'texts', 'hosted agree': 'texts', 'hosted answer': 'texts',
};

/** The name of a command as somebody types it, as "datasets publish". */
const nameOf = (command) => (command.parent?.parent ? `${nameOf(command.parent)} ${command.name()}` : command.name());

/** 'texts', 'money' or null. With `--json` none waits: a program reads that, and the error that comes instead says what is missing. */
function needOf(command) {
  const { json, dryRun, pay, platformOnly, all } = command.opts();
  const name = nameOf(command);
  if (json || dryRun || !Object.hasOwn(NEEDS, name)) return null;
  const need = NEEDS[name];
  if (typeof need === 'function') return need(command.args, command.opts());
  if (Array.isArray(need)) return need.includes(command.args[0]) || (all && need.includes(`${command.args[0]} --all`)) ? 'money' : null;
  if (name === 'hire' && pay) return 'money';
  return platformOnly ? 'texts' : need;
}

/** Before a command begins: waits where it needs the node. `stop({ code, message })` ends the command. Undefined where there is nothing to wait for. */
function waitBefore(command, { door, stop }) {
  const need = needOf(command);
  if (!need || door.state().mode !== 'full') return undefined;
  return nodeFor(need, { door }).catch(({ code, message }) => stop({ code, message }));
}

module.exports = { chooseHere, holdStart, LIGHT_HELP, meanwhile, movingParts, needOf, NEEDS, nodeFor, waitBefore };
