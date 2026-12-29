'use strict';
/**
 * The node of this dispatcher with everything around it, for the commands (command.js) and for the running dispatcher (`attach`).
 *
 * Two sources say whether our node follows the right chain: Junction41 (`settledBlock` of GET /v1/tx/info), and the node under [chain] in config.toml.
 * A third one is asked about the VerusID that signs the releases. That is on Verus' main chain, so on testnet a public node of that is asked.
 */
const os = require('node:os');
const path = require('node:path');
const { APP } = require('../app-id');
const { createChainRpc, resolveChainRpc } = require('../chain-rpc');
const { canCheckOwner } = require('./connection');
const { createNode, rootOf } = require('./index');
const settings = require('./settings');
const { forgetPrevious, watchUpdates } = require('./update');

const VERUS_PUBLIC = 'https://api.verus.services';

/**
 * @param {object} o - {dir, network, mainnet, loadConfig(), client()}: the dispatcher's folder and settings, and a client of Junction41 without a login
 */
function partsOf({ dir, network, mainnet, loadConfig, client, say = () => {} }) {
  const root = rootOf(dir, network);
  const from = resolveChainRpc(loadConfig(), { mainnet });
  const chain = from.state === 'configured' ? createChainRpc(from).call : null;
  const askVerus = network === 'verus' && chain ? chain : createChainRpc({ url: VERUS_PUBLIC, network: 'verus' }).call;
  const d = { root, network, say, ask: chain, askChain: chain, askVerus, junction41: () => client().getChainInfo() };
  return { ...d, node: createNode(d) };
}

/** The node of the dispatcher on this computer, by its own settings. */
let made = null;
let sayHere = () => {}; // whoever asks first may only want to know how the node is, and the running dispatcher hears it all the same
function here({ say } = {}) {
  if (say) sayHere = say;
  const { loadDispatcherConfig, fileConfiguredNetwork } = require('../config-loader');
  const { platform } = loadDispatcherConfig();
  const mainnet = require('../mainnet-guard').resolveIsMainnet(fileConfiguredNetwork(), platform.network);
  const client = () => { const { J41Client } = require('@junction41/sovagent-sdk/dist/index.js'); return new J41Client({ app: APP, apiUrl: platform.api_url }); };
  made ??= partsOf({ dir: path.join(os.homedir(), '.j41', 'dispatcher'), network: mainnet ? 'verus' : platform.network, mainnet, loadConfig: loadDispatcherConfig, client, say: (line) => sayHere(line) });
  return made;
}

/** Is there a node, also a half finished one? */
const hasNode = (d) => { try { return settings.readNote(d.root) !== null; } catch { return true; } };

/**
 * In the running dispatcher: starts the node if it should run and doesn't, looks after it, and looks for updates. One that broke down three times
 * stays off. Returns what ends the looking; the node runs on. `after` gets each state that it sees.
 */
function attach(d, { after = () => {} } = {}) {
  const start = async () => {
    const note = settings.readNote(d.root);
    if (!note?.isSetUp || !note.isWanted || settings.isMoved(d.root, note)) return;
    if (['NODE_OFF', 'NODE_SETTINGS'].includes((await d.node.look()).code)) {
      const letGo = await settings.hold(d.root);
      try {
        if (d.node.state().code === 'NODE_SETTINGS') await d.node.stop();
        await d.node.start();
      } finally { letGo(); }
    }
  };
  start().catch((e) => d.say(`The node didn't start: ${e.message}`));
  const ends = [d.node.watch((s) => { if (s.isReady) forgetPrevious(d.root); after(s); }), watchUpdates(d)];
  return () => { for (const end of ends) end(); };
}

/** How it is now, with what else there is to say about it, for `node status`, `status`, `doctor` and the menu. null where there is no node. */
async function nodeNow(d = null) {
  try {
    const of = d ?? here();
    if (!hasNode(of)) return null;
    const s = await of.node.look();
    let next = null;
    try { next = settings.readNote(of.root)?.next?.version ?? null; } catch { /* its line says that */ }
    const notes = [...s.warnings, ...(next ? [`Verus ${next} is here, checked, and waits for your yes: j41-dispatcher node update`] : [])];
    return { ...s, next, notes, isPortChecked: canCheckOwner };
  } catch (e) {
    if (d) throw e;
    return { code: e.code ?? 'NODE', line: e.message, isReady: false, isUp: false, isRed: true, notes: [], isPortChecked: true };
  }
}

module.exports = { attach, hasNode, here, nodeNow, partsOf };
