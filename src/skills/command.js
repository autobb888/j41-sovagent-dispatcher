'use strict';
/**
 * `j41-dispatcher skill check|publish|get|show|add|updates`. Each has --json: then one object on stdout, and whatever a person reads
 * goes to stderr.
 */
const fs = require('node:fs');
const path = require('node:path');
const { RESULT_REASONS, SAYS } = require('@junction41/sovagent-sdk/sovskills');
const { askLine } = require('../ask');
const { DATASET_ID_RE } = require('../dataset-filter');
const { sayWhoReads } = require('../who-can-read');
const { addSkill } = require('./add');
const { askPage, getFree, thereAlready } = require('./get');
const { NO_NEEDS, packFolder } = require('./package');
const { NEED_KEYS, runSkillPublish } = require('./publish');
const { saveTrusted, trustedHere } = require('./results');
const { sayResult } = require('./say-result');
const { showSkill } = require('./show');
const { lookForUpdates } = require('./updates');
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
    ...(pack.orders.length ? ['  Lines to decide about. Whoever adds it is asked about each:', ...pack.orders.flatMap((o) => W.orderLines(o, pack.texts))] : []),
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
        sayWhoReads('skill publish', options, { say, what: 'its title and description' });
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
        await d.sayIfUnserved(agentId);
        return { ok: true, code: 'SKILL_PUBLISHED', ...answer, txid: is.txid ?? null, unchanged: is.unchanged };
      } finally { try { agent.stop?.(); } catch { /* it is over */ } }
    }));

  /** Who the seller is that somebody typed, as the Verus node knows them. */
  const sellerOf = async (typed) => {
    const is = await require('../seller-address').sellerTyped({ typed });
    return is.ok ? is : { ok: false, code: is.code, message: is.message, ...(is.retryable && { retryable: true }) };
  };
  /** Which sovagent of this computer it is: the one that was named, or the only one that is here. `does`: what it is wanted for. */
  function sovagentFor(named, does) {
    if (named) return { ok: true, id: named };
    const ids = d.listRegisteredAgents().filter((id) => d.loadAgentKeys(id)?.iAddress);
    return ids.length === 1 ? { ok: true, id: ids[0] } : { ok: false, code: 'BUYER_NEEDED', message: `Say with --as which sovagent of this computer ${does} it. ${ids.length ? 'They are listed by: j41-dispatcher buyers' : 'None is registered here yet: j41-dispatcher setup'}` };
  }
  const nextLines = (say, lines = []) => { for (const line of lines) say(`  ${line}`); };

  skill.command('get <seller> <id>')
    .description('Get a skill: a free one is fetched, one that costs something is bought and paid. It is checked against its page, and unpacked into a folder of ours. Nothing of it is started or added.')
    .option('--as <agent-id>', 'Which sovagent of this computer buys it, if there are several')
    .option('--amount <n>', 'What you expect it to cost: at another price nothing is bought')
    .option('--max-total <coins>', 'The most that it may cost, with the fee')
    .option('--currency <currency>', 'The currency of its price, if it isn\'t the coin of the network')
    .option('--yes', 'Pay without asking')
    .option('--json', 'One JSON object on stdout. For one that costs something it needs --yes')
    .action(run(async ({ options, say }, typed, id) => {
      if (!DATASET_ID_RE.test(id)) return { ok: false, code: 'SKILL_ID', message: 'The id of a skill has only a-z, 0-9 and -. What there is: j41-dispatcher listings --kind skill' };
      const who = await sellerOf(typed);
      if (!who.ok) return who;
      const client = d.publicClient();
      const asked = await askPage(client, { seller: who.who, id });
      if (!asked.ok) return asked;
      const { page } = asked;
      const there = thereAlready(d.dir, page);
      if (there) { say(there.message); nextLines(say, there.next); return there; }
      for (const line of W.pageLines(page)) say(line);
      if (page.free) {
        const got = await getFree({ dir: d.dir, client, seller: who.who, id, page, chain: require('../seller-address').ownChain(), say });
        if (got.ok) { say(`✅ ${got.message}`); nextLines(say, got.next); }
        return got;
      }
      await d.unlock();
      const buyer = sovagentFor(options.as, 'buys');
      if (!buyer.ok) return buyer;
      const { yes, json, amount, currency, maxTotal } = options;
      const bought = await require('../buy/hire-run').runHire({
        ...d.forCommand(options), say, buyerAgentId: buyer.id, seller: who.who,
        options: { dataset: id, skill: true, whole: true, pay: true, yes, json, amount, maxTotal, ...(currency && { currency }) },
      });
      if (bought.ok && !bought.sha256) say(bought.message); // nobody said yes
      nextLines(say, bought.nextSteps);
      return bought;
    }));

  /** What each of the commands about skills that are here gets. Nobody signs in for them. */
  const here = ({ options, say }) => {
    const client = d.publicClient();
    const { checkIdentity, chainTime } = d.keyCheckerFor(client);
    return { dir: d.dir, network: d.network, client, warnings: d.warnings, checkIdentity, chainTime, say, isTerminal: Boolean((options.json ? process.stderr : process.stdout).isTTY) };
  };
  const edition = ['--edition <n>', 'Which edition, if it isn\'t the newest one here', Number];

  skill.command('show <skill> [file]')
    .description('What is in a skill that is here (its id, <seller>/<id>, or its fingerprint): files, needs, differences, and what others found. With a file: its text.')
    .option(...edition)
    .option('--json', 'One JSON object on stdout')
    .action(run((o, what, file) => showSkill({ ...here(o), what, file, edition: o.options.edition })));

  skill.command('add <skill>')
    .description('Put a skill that is here into the folder where an AI has its skills. You are asked at the terminal: about each line that acts by itself or asks for something it shouldn\'t, and once about all of it. No call of the door or of the MCP server adds one.')
    .requiredOption('--to <folder>', 'The folder where your AI has its skills')
    .option(...edition)
    .option('--json', 'One JSON object on stdout. The questions go to stderr')
    .action(run((o, what) => {
      const c = here(o);
      const output = o.options.json ? process.stderr : process.stdout;
      const ask = process.stdin.isTTY && c.isTerminal ? async (question) => /^y(es)?$/i.test((await askLine(question, { output }) ?? '').trim()) : null;
      return addSkill({ ...c, what, to: o.options.to, edition: o.options.edition, ask });
    }));

  skill.command('updates')
    .description('Which skills that are here have a newer edition, what changed in it, and which were withdrawn. It fetches and changes nothing.')
    .option('--json', 'One JSON object on stdout')
    .action(run((o) => lookForUpdates(here(o))));

  skill.command('trust [action] [verusid]')
    .description('Whose word about skills counts for you: list (default) | add <VerusID> | remove <VerusID>. What they found is shown first.')
    .option('--json', 'One JSON object on stdout')
    .action(run(async ({ say }, action = 'list', typed) => {
      const list = trustedHere(d.dir);
      const done = (now) => {
        for (const { who, name } of now) say(`${W.name(name ?? who, 80)} (${who})`);
        if (now.length === 0) say('Nobody yet: j41-dispatcher skill trust add <VerusID>');
        return { ok: true, code: 'SKILL_TRUST', trusted: now };
      };
      if (action === 'list') return done(list);
      if (!['add', 'remove'].includes(action) || !typed) return { ok: false, code: 'SKILL_TRUST_ACTION', message: 'skill trust list, skill trust add <VerusID>, or skill trust remove <VerusID>.' };
      const who = await sellerOf(typed);
      if (!who.ok) return who;
      const now = [...list.filter((t) => t.who !== who.who), ...(action === 'add' ? [{ who: who.who, name: who.name ?? (typed === who.who ? null : typed) }] : [])];
      saveTrusted(d.dir, now);
      return done(now);
    }));

  skill.command('result <skill>')
    .description('Say in public what you found in a skill that is here, signed by one of your sovagents. A later one about the same package takes its place.')
    .option('--as <agent-id>', 'Which sovagent of this computer signs it, if there are several')
    .option('--nothing-found', 'You looked at it and found nothing')
    .option('--warning <reason>', `You warn about it: ${Object.keys(RESULT_REASONS).join(' | ')}`)
    .option('--report <file>', 'What you wrote about it. Only its fingerprint is sent, and you keep the file')
    .option(...edition)
    .option('--yes', 'Say it. Without it the text is only shown')
    .option('--json', 'One JSON object on stdout')
    .action(run(async ({ options, say }, what) => {
      await d.unlock();
      const signer = sovagentFor(options.as, 'signs');
      return signer.ok ? sayResult({ dir: d.dir, network: d.network, what, options, say, signer: signer.id, loadAgentKeys: d.loadAgentKeys, sessionOf: d.sessionOf }) : signer;
    }));

  return skill;
}

module.exports = { registerSkillCommands, factsOf, lookLines };
