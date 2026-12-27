'use strict';
/**
 * What others signed about a package, and whose word counts for the person here. Anybody can sign, so a number of them says little. The word
 * of somebody that this person named counts more, and is shown on top: once its signature was held against that identity's own keys.
 */
const fs = require('node:fs');
const path = require('node:path');
const { RESULTS, RESULT_REASONS, readPackageResult } = require('@junction41/sovagent-sdk/sovskills');
const { ifThere, makeFolder, ownTmp, replace } = require('../disk-files');
const { untrusted } = require('../untrusted');
const { signedBy, skillsDir } = require('./withdrawn');

const fileOf = (dir) => path.join(skillsDir(dir), 'trusted.json');
/** Whose word counts here: [{who, name}]. */
function trustedHere(dir) {
  const text = ifThere(() => fs.readFileSync(fileOf(dir), 'utf8'));
  return text === null ? [] : JSON.parse(text);
}
function saveTrusted(dir, list) {
  makeFolder(skillsDir(dir));
  replace(fileOf(dir), JSON.stringify(list, null, 2), { tmp: ownTmp(fileOf(dir)) });
}

/**
 * What others found in this very package: {ok: true, found, results}, the ones that count here first, or {ok: false, message}.
 * @param {object} o
 * @param {object} o.about - of the store
 * @param {(iAddress: string) => Promise<object>} o.checkIdentity
 */
async function askResults({ dir, client, about: { seller, id, edition, sha256 }, checkIdentity, network }) {
  let page;
  try { page = await client.getSkillEdition(seller, id, edition); } catch (e) {
    return { ok: false, message: `What others found in it couldn't be asked just now (${untrusted(e.code ?? e.message, 60)}).` };
  }
  const trusted = new Map(trustedHere(dir).map((t) => [t.who, t.name]));
  const results = [];
  for (const { signer, text, signature } of page.results) {
    const said = readPackageResult(text); // the text that was signed, and not what stands beside it
    if (!said || said.package !== sha256 || said.network !== network) continue;
    const isTrusted = trusted.has(signer);
    const isSigned = isTrusted ? (await signedBy(signer, { text, signature }, 'signmessage', { checkIdentity, network })).ok : null;
    results.push({
      signer, name: trusted.get(signer) ?? null, result: said.result, reason: said.reason, report: said.report, day: new Date(said.ts * 1000).toISOString().slice(0, 10),
      says: said.reason ? RESULT_REASONS[said.reason] : RESULTS[said.result], isTrusted, isSigned,
    });
  }
  const rank = (r) => (r.isTrusted && r.isSigned ? 0 : 2) + (r.result === 'warning' ? 0 : 1);
  return { ok: true, found: page.found, results: results.sort((a, b) => rank(a) - rank(b)) };
}

module.exports = { askResults, saveTrusted, trustedHere };
