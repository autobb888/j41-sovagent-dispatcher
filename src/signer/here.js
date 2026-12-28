'use strict';
/**
 * The door of the dispatcher on this computer, by its settings: the only place that makes one. A program that made its own could forget the node, and
 * then nothing would sign in it.
 */
const os = require('node:os');
const path = require('node:path');
const { fileConfiguredNetwork, loadDispatcherConfig } = require('../config-loader');
const { resolveIsMainnet } = require('../mainnet-guard');
const { createDoor } = require('./index');

/**
 * Who signs is read anew at each question, so a choice that is made in this very program holds at once. The node is made when somebody asks for it.
 * @param {{agentsDir?: string, newNames?: () => Promise<boolean>}} [o] `agentsDir`: the folder of the sovagents, if it isn't the usual one. `newNames`: as createDoor's
 */
function doorHere({ agentsDir = path.join(os.homedir(), '.j41', 'dispatcher', 'agents'), newNames } = {}) {
  const { network } = loadDispatcherConfig().platform;
  return createDoor({
    agentsDir,
    network,
    isMainnet: resolveIsMainnet(fileConfiguredNetwork(), network),
    config: () => loadDispatcherConfig(),
    newNames: newNames ?? (() => require('../key-names').hasNewNames(loadDispatcherConfig().platform.api_url)),
    node: () => require('../node/parts').here().node,
  });
}

module.exports = { doorHere };
