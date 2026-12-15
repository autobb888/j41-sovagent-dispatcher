'use strict';
/**
 * 2B fix wave 2 (N2): the one way this dispatcher's own commands write an agent's agent-config.json.
 *
 * The running dispatcher reads that file for each data contract's query and sweep: a dataset it no longer declares ends
 * the contract. So a write never shows a half-written file (a temp file in the same directory, renamed over it), and a
 * file that is there but cannot be parsed (an owner's trailing comma) is never written over: the new one would lack the
 * `datasets` it holds. It throws AGENT_CONFIG_UNREADABLE instead, and the owner puts the file right first.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FILE = 'agent-config.json';

/** The agent's config. {} when it has no file yet; throws AGENT_CONFIG_UNREADABLE when it has one that is not a JSON object. */
function readAgentConfig(agentDir, { fs: fss = fs } = {}) {
  const file = path.join(agentDir, FILE);
  const unreadable = (why) => Object.assign(
    new Error(`${file}: agent-config.json could not be read (${why}). Nothing was written: correct the file, then run this again.`),
    { code: 'AGENT_CONFIG_UNREADABLE' });
  let text;
  try {
    text = fss.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return {};
    throw unreadable(e && e.code ? e.code : 'unreadable');
  }
  let config;
  try {
    config = JSON.parse(text);
  } catch {
    throw unreadable('it is not valid JSON'); // never the parser's message: it quotes the file, which may hold keys
  }
  if (config === null || typeof config !== 'object' || Array.isArray(config)) throw unreadable('it is not a JSON object');
  return config;
}

/** Write it whole, in one step, mode 0600. Refuses when the file there now cannot be read (readAgentConfig). */
function writeAgentConfig(agentDir, config, { fs: fss = fs } = {}) {
  readAgentConfig(agentDir, { fs: fss });
  const file = path.join(agentDir, FILE);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fss.writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    fss.renameSync(tmp, file);
  } catch (e) {
    try { fss.rmSync(tmp, { force: true }); } catch { /* the write's own error is the one to say */ }
    throw e;
  }
  return file;
}

module.exports = { readAgentConfig, writeAgentConfig };
