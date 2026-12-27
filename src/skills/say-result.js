'use strict';
/** Says in public what somebody found in a skill that is here: one line, signed by their own sovagent. */
const fs = require('node:fs');
const { RESULTS, RESULT_REASONS, buildPackageResult } = require('@junction41/sovagent-sdk/sovskills');
const { untrusted } = require('../untrusted');
const { hexOf } = require('./package');
const { findSkill } = require('./store');

const no = (code, message) => ({ ok: false, code, message });

/** @param {{nothingFound?: boolean, warning?: string, report?: string, edition?: number, yes?: boolean}} o.options */
async function sayResult({ dir, network, what, options, say, signer, loadAgentKeys, sessionOf, now = Date.now }) {
  const { nothingFound, warning, report: file, edition, yes } = options;
  if (Boolean(nothingFound) === (warning !== undefined)) return no('SKILL_RESULT', 'Say either --nothing-found or --warning <reason>.');
  if (warning !== undefined && !Object.hasOwn(RESULT_REASONS, warning)) return no('SKILL_RESULT', `--warning is one of: ${Object.keys(RESULT_REASONS).join(', ')}.`);
  const found = findSkill(dir, what, { edition });
  if (!found.ok) return found;
  const { sha256, seller, id } = found.about;
  let report = null;
  if (file !== undefined) { try { report = hexOf(fs.readFileSync(file)); } catch (e) { return no('SKILL_REPORT', `${untrusted(file, 300)} can't be read (${e.code}).`); } }
  const result = nothingFound ? 'nothing-found' : 'warning';
  const text = buildPackageResult({ network, package: sha256, result, reason: warning ?? null, report, ts: Math.floor(now() / 1000) });
  say(`About ${id} of ${seller}, edition ${found.about.edition}: ${warning ? RESULT_REASONS[warning] : RESULTS[result]}`);
  say(`  ${text}`);
  if (!yes) { say('Nothing was said yet. Pass --yes, and everybody can read it, with the name of your sovagent.'); return { ok: true, code: 'SKILL_RESULT_PREVIEW', text }; }
  const keys = loadAgentKeys(signer);
  if (!keys?.key || !keys.iAddress) return no('BUYER_NOT_REGISTERED', `${signer} is not registered.`);
  const agent = sessionOf(keys);
  try {
    await agent.authenticate();
    const { signer: who } = await agent.client.postSkillResult(text, await keys.key.signMessage(text));
    say('✅ It is said, and stands beside the skill.');
    return { ok: true, code: 'SKILL_RESULT_SAID', text, signer: who };
  } finally { try { agent.stop?.(); } catch { /* it is over */ } }
}

module.exports = { sayResult };
