'use strict';
/**
 * May a sovagent hire others for its own hires? Its owner names the wallet that pays them: `helpers: { wallet }` in its agent-config.json, a VerusID of
 * this dispatcher that only buys (`j41-dispatcher buyer add`). Without one it hires nobody, whatever its listing says. Nor does one whose work is done by a
 * program that can't be given the tools for it: only the program of our own workers, local-llm, is.
 *
 * What it may spend doesn't stand here: the owner sets that in the listing itself (`offer set --helpers-per-hire --helpers-per-day`), where buyers read it.
 */
const fs = require('node:fs');
const path = require('node:path');
const { READS_HELPERS } = require('@junction41/sovagent-sdk/dist/hires/facts.js');
const { readAgentConfig, writeAgentConfig } = require('../agent-config-file');
const { READS } = require('../app-id');
const { isBuyer } = require('../buying/role');
const { loadDispatcherConfig } = require('../config-loader');
const { guestIn } = require('../hosting/guest');
const { readKeysFile } = require('../keys-file');

const ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const WITH_HELPERS = Object.freeze([...READS, READS_HELPERS]);
const HIRES = 'local-llm';

/** The kind of program that does its work, as its settings name it, or those of this dispatcher. */
const programOf = (config) => String(config.executor || loadDispatcherConfig().executor.type).toLowerCase();

/** The one that its owner named to pay the helpers of the sovagent in this folder, or null. One that is run here for somebody else has none: its host's money isn't its owner's to spend. */
function walletOf(agentDir) {
  try {
    const config = readAgentConfig(agentDir);
    const wallet = config.helpers?.wallet;
    return typeof wallet === 'string' && ID.test(wallet) && programOf(config) === HIRES && !guestIn(agentDir) ? wallet : null;
  } catch { return null; } // a file that can't be read allows nothing
}

/** The same, where it can pay: it lies here with its key, has a VerusID, only buys, and belongs to nobody else. So one that was taken away since pays nobody. */
function purseOf(agentDir) {
  const wallet = walletOf(agentDir);
  if (!wallet) return null;
  const dir = path.join(path.dirname(agentDir), wallet);
  try {
    const file = path.join(dir, 'keys.json');
    const { wif, encrypted } = JSON.parse(fs.readFileSync(file, 'utf8'));
    const facts = readKeysFile(file, { allowLocked: true });
    return (wif || encrypted) && facts.iAddress && isBuyer(facts) && !guestIn(dir) ? wallet : null;
  } catch { return null; }
}

/** @param {string|null} wallet - null: it hires nobody any more */
function setWallet(agentDir, wallet) {
  const { helpers: _, ...config } = readAgentConfig(agentDir);
  writeAgentConfig(agentDir, wallet === null ? config : { ...config, helpers: { wallet } });
}

/** What its session says that it reads: a buyer is only asked about helpers where the sovagent can hire some. */
const readsOf = (agentDir) => (purseOf(agentDir) ? WITH_HELPERS : READS);

/** Null, or the kind of its program, where that can hire nobody. */
function isWithoutTools(agentDir) {
  const its = programOf(readAgentConfig(agentDir));
  return its === HIRES ? null : its;
}

module.exports = { isWithoutTools, purseOf, walletOf, setWallet, readsOf };
