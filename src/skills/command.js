'use strict';
/**
 * `j41-dispatcher skill check|publish|get|show|add|updates`. Each has --json: then one object on stdout, and whatever a person reads
 * goes to stderr.
 */
const fs = require('node:fs');
const path = require('node:path');
const { SAYS } = require('@junction41/sovagent-sdk/sovskills');
const { NO_NEEDS, packFolder } = require('./package');
const { NEED_KEYS, runSkillPublish } = require('./publish');
const W = require('./words');

const NEED_SAYS = {
  programs: 'Programs that it starts, with commas between them, or none',
  websites: 'Websites that it calls, such as api.example.com, or none',
  folders: 'Folders that it writes to, such as ~/notes, or none',
  keys: 'Passwords and keys that it asks for, or none',
};
const listOf = (text) => (text.trim() === 'none' ? [] : text.split(',').map((s) => s.trim()).filter(Boolean));
const needOptions = (command) => NEED_KEYS.reduce((c, key) => c.option(`--${key} <list>`, NEED_SAYS[key], listOf), command);
const needsFrom = (options) => Object.fromEntries(NEED_KEYS.filter((key) => options[key] !== undefined).map((key) => [key, options[key]]));

/** For --json: what was found, without the bytes and the texts of the files. */
const factsOf = ({ sha256, bytes, list, files, hidden, leftOut, found, isMoreFound, orders, isMoreOrders }) => ({
  sha256, bytes, filesSha256: list.sha256, files, hidden, ...(leftOut && { leftOut }), found, moreFound: isMoreFound, orders, moreOrders: isMoreOrders,
});

/** What is in a package, as a person reads it before they decide: the files, what nobody named, and what acts by itself. */
function lookLines(pack) {
  return [
    ...W.filesLines(pack), ...(pack.leftOut?.length ? [`  Left out: ${pack.leftOut.map((n) => W.name(n)).join(', ')}`] : []), ...W.foundLines(pack),
    ...(pack.orders.length ? ['  Lines that act by themselves. Whoever adds it is asked about each:', ...pack.orders.flatMap((o) => W.orderLines(o, pack.texts))] : []),
    ...(pack.isMoreOrders ? [W.red('  There are more of them than anybody is asked about, so nobody can add it.')] : []),
  ];
}

/**
 * @param {import('commander').Command} program
 * @param {object} d - this computer, from the command line program: {agentsDir, unlock, loadAgentKeys, sessionOf, expiryForIdentity, writeCost, …}
 */
function registerSkillCommands(program, d) {
  const skill = program.command('skill')
    .description('Skills: folders with instructions and small scripts that one adds to an AI. Sell one, get one, look into it, and add it. Junction41 looks into none.');

  /** Runs a command: whatever it gives is printed as one object under --json, and a refusal ends with exit code 1. */
  const run = (work) => async (...args) => {
    const options = args[args.length - 2];
    const say = (line = '') => (options.json ? console.error(line) : console.log(line));
    let answer;
    try { answer = await work({ options, say }, ...args.slice(0, -2)); } catch (e) {
      answer = { ok: false, code: e.code ?? 'SKILL_FAILED', message: e.message };
    }
    if (options.json) console.log(JSON.stringify(answer, null, 2));
    else if (!answer.ok) console.error(`❌ ${answer.code}: ${answer.message}`);
    process.exit(answer.ok ? 0 : 1);
  };

  needOptions(skill.command('check <folder>'))
    .description('What a buyer will read about this folder: its files, what they show that you don\'t name, and the lines that act by themselves. Nothing leaves this computer.')
    .option('--format <name>', 'The format of the folder, if it isn\'t one with a SKILL.md on top')
    .option('--json', 'One JSON object on stdout')
    .action(run(({ options, say }, folder) => {
      const needs = { ...NO_NEEDS, ...needsFrom(options) };
      const pack = packFolder(folder, { needs, ...(options.format && { format: options.format }) });
      if (!pack.ok) return pack;
      say(`${path.resolve(folder)}: ${W.sizeOf(pack.bytes)} packed, fingerprint ${pack.sha256}`);
      for (const line of [...lookLines(pack), `  ${SAYS.notLookedAt}`]) say(line);
      return { ok: true, code: 'SKILL_CHECKED', ...factsOf(pack) };
    }));

  needOptions(skill.command('publish <agent-id> <folder>'))
    .description('Pack a folder with a SKILL.md, and put it on sale: a paid one like a dataset that is sold whole, a free one for everybody. What you said the last time is kept.')
    .option('--id <id>', 'Its id: a-z, 0-9 and - (default: the name of the folder)')
    .option('--title <words>', 'Its name, as people read it')
    .option('--description <words>', 'What it does')
    .option('--price <amount>', 'What it costs')
    .option('--currency <currency>', 'In which currency')
    .option('--free', 'It costs nothing, and everybody can fetch it from this computer')
    .option('--licence <words>', 'What a buyer may do with it, for example MIT')
    .option('--format <name>', 'The format of the folder. One other than skill-md is only saved by the buyer, never added')
    .option('--edition <n>', 'The number of the edition, if the one that is found here is wrong', Number)
    .option('--as-is', 'Publish although its files show more than you name')
    .option('--yes', 'Send it. Without it this is a preview')
    .option('--json', 'One JSON object on stdout')
    .action(run(async ({ options, say }, agentId, folder) => {
      const agentDir = path.join(d.agentsDir, agentId);
      if (!fs.existsSync(agentDir)) return { ok: false, code: 'AGENT_NOT_FOUND', message: `There is no sovagent ${agentId} here.` };
      await d.unlock();
      const keys = d.loadAgentKeys(agentId);
      if (!keys?.identity || !keys.key || !keys.iAddress) return { ok: false, code: 'AGENT_NOT_REGISTERED', message: `${agentId} is not registered.` };
      if (keys.kind !== 'skill') {
        return { ok: false, code: 'NOT_A_SKILL_SELLER', message: `Skills are sold by a sovagent of their own, and ${agentId} is of kind ${keys.kind ?? 'agent'}: j41-dispatcher setup <id> <name> --kind skill` };
      }
      const given = { ...options, needs: needsFrom(options) };
      const agent = d.sessionOf(keys);
      try {
        const common = { agentDir, key: keys.key, verusId: keys.iAddress, sellerKind: 'skill', listingType: 'dataset', expiryForIdentity: d.expiryForIdentity, folder, given };
        const signIn = async () => { await agent.authenticate(); return agent.client; };
        const is = await runSkillPublish(options.yes ? { ...common, client: await signIn(), warn: (line) => console.warn(`⚠️  ${line}`) } : { ...common, isPreview: true });
        if (!is.ok) return is;
        const { pack, entry, id, edition } = is;
        say(`${W.name(entry.title)} (${id}), edition ${edition}, ${entry.free ? 'free' : `${entry.whole_price.amount} ${entry.whole_price.currency}`}`);
        for (const line of [...lookLines(pack), ...W.needsLines(entry.needs)]) say(line);
        const answer = { id, edition, ...factsOf(pack), catalogHash: is.hash };
        if (is.isPreview) {
          const { askJunction41 } = require('../datasets-cli');
          const { refused, unasked } = await askJunction41({ bytes: is.bytes, withoutFile: is.withoutFile, signIn });
          if (refused) return { ...refused, message: `${refused.message}\n  With this command the number goes behind --edition.` };
          say(unasked ? `  ⚠️  ${unasked}` : '  Junction41 would accept it.');
          say(`Nothing is on sale yet. Pass --yes to publish it (one identity update, ${d.writeCost}).`);
          return { ok: true, code: 'SKILL_PREVIEW', ...answer };
        }
        say(is.unchanged ? 'The chain names this catalog already, so nothing was written.' : `✅ Published: ${is.txid}`);
        say(`  Junction41 fetches it from this computer, so keep the dispatcher running. How it stands: j41-dispatcher datasets list ${agentId}`);
        return { ok: true, code: 'SKILL_PUBLISHED', ...answer, txid: is.txid ?? null, unchanged: is.unchanged };
      } finally { try { agent.stop?.(); } catch { /* it is over */ } }
    }));

  return skill;
}

module.exports = { registerSkillCommands, factsOf, lookLines };
