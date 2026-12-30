'use strict';
/**
 * `j41-dispatcher helpers <sovagent>`: who pays the sovagents that it hires for its own hires, and what its listings allow. For how much stands in each
 * listing, where buyers read it (`offer set`), so this command only names the VerusID that pays, and shows the sums as the chain has them.
 */
const { helperLimits } = require('@junction41/sovagent-sdk/dist/offers/index.js');
const { isBuyer } = require('../buying/role');
const { calledSo } = require('../hosting/commands');
const { mostOf } = require('../door/most');
const { hasMoved, offersOf } = require('../offers');
const { FLAGS, GIVES_BACK, givesBack, isReadable } = require('./offer');
const { isWithoutTools, purseOf, setWallet, walletOf } = require('./setting');

const refuse = (code, message) => Object.assign(new Error(message), { code, exitCode: 1 });
const SUMS = `${FLAGS.helpersPerHire.flag} <sum> ${FLAGS.helpersPerDay.flag} <sum>`;

/** The brake of this computer, which no buyer reads: how many helpers at a time, whatever the sums allow. */
function brakeLine(most) {
  const { open, newInAnHour } = mostOf(most);
  if (!open || !newInAnHour) return `  It hires nobody now: ${open ? 'new_in_an_hour' : 'open'} is 0 under [door] in config.toml`;
  return `  At most ${open} of its helpers are open at a time, over all its hires, and one hire can ask for at most ${newInAnHour} new ones within an hour. To change that: open and new_in_an_hour under [door] in config.toml`;
}

/** Each listing of it that can be hired for work, with the sums that count there now. */
async function limitLines(id, { client, coin, most }) {
  const raw = await client.getIdentityRaw();
  const identityData = raw?.data ?? raw;
  const set = `j41-dispatcher offer set ${id} <offer> ${SUMS}`;
  if (!hasMoved(identityData)) return [`  Its listings aren't offers yet, so they can't say for how much. Move them first: j41-dispatcher keys move ${id}`];
  const own = offersOf(identityData).filter((o) => !o.offer || (o.offer.agent && o.offer.status !== 'retired'));
  if (!own.length) return ['  It has no listing for work, so it has nothing to hire helpers for.'];
  const width = Math.max(...own.map((o) => o.id.length));
  const saysOf = ({ offer }) => {
    if (!offer) return 'can\'t be read, so nobody can order it';
    const limits = helperLimits(offer);
    if (limits) return `at most ${limits.perHire} ${coin} in one hire for all its helpers together, and ${limits.perDay} ${coin} a day over all its hires, both with Junction41's fee`;
    if (!isReadable(offer)) return 'what it says of helpers can\'t be read here, so it hires none';
    return offer.agent.helpers ? 'costs nothing, so it hires none' : 'no helpers';
  };
  return [...own.flatMap((o) => [`  ${o.id.padEnd(width)}  ${saysOf(o)}`, ...(givesBack(o.offer, coin) ? [`  ${' '.repeat(width)}  ${GIVES_BACK}`] : [])]), `  To change that: ${set}`, brakeLine(most)];
}

async function ofListings(id, { openAs, coin, most }) {
  const session = await openAs(id);
  try { return await limitLines(id, { client: session.client, coin, most }); } finally { session.close(); }
}

/**
 * One run of it. `door`: the keys here; `folderOf(id)`: a sovagent's folder; `openAs(id)`: its session at Junction41 { client, close() }; `runsWith(id)`: does the
 * dispatcher run, and with this one? `most()`: what stands under `[door]` in config.toml. Throws what went wrong.
 */
async function runHelpers(name, { wallet, off }, { door, folderOf, openAs, runsWith, most, coin, say }) {
  const id = calledSo(name, { door, wanted: (one) => !isBuyer(door.facts(one)) });
  if (!id) throw refuse('HELPERS_WHO', `No sovagent ${JSON.stringify(name)} is here.`);
  if (wallet !== undefined && off) throw refuse('HELPERS_BOTH', 'Either --wallet or --off, not both. Nothing was changed.');
  const dir = folderOf(id);
  if (off) {
    setWallet(dir, null);
    return say(`✅ ${id} hires no helpers any more. Those that are hired already go on. What its listings say stays there: j41-dispatcher offer set ${id} <offer> ${FLAGS.helpersPerHire.flag} off`);
  }
  const without = isWithoutTools(dir);
  const cant = without && `${id} works through a program of the kind ${without}, and that gets no tools to hire somebody with. Only one that works with local-llm can hire helpers.`;
  if (wallet === undefined) {
    const lines = await ofListings(id, { openAs, coin, most }).catch((e) => e); // before a word is said: a sign-in has lines of its own
    const [named, payer] = [walletOf(dir), purseOf(dir)];
    say(named && !payer ? `${named} was named to pay the helpers of ${id}, and isn't here any more as a VerusID that only buys. So it hires none. To name another: j41-dispatcher helpers ${id} --wallet <buyer>. Its listings:` : payer ? `${payer} pays the helpers of ${id}. Its listings:` : cant ? `${cant} Its listings:` : `Nobody pays helpers of ${id}, so it hires none. To name who does: j41-dispatcher helpers ${id} --wallet <buyer>. Its listings:`);
    if (lines instanceof Error) throw lines;
    return lines.forEach((line) => say(line));
  }
  if (cant) throw refuse('HELPERS_NO_TOOLS', `${cant} Nothing was changed.`);
  const payer = calledSo(wallet, { door, wanted: (one) => isBuyer(door.facts(one)) });
  if (!payer) throw refuse('HELPERS_WALLET', `${JSON.stringify(wallet)} is no VerusID here that only buys. Helpers are paid from one with money of its own: j41-dispatcher buyer add <name>. Nothing was changed.`);
  const { iAddress } = door.facts(payer);
  if (!iAddress) throw refuse('HELPERS_WALLET', `${payer} has no VerusID yet, so it can't pay. To go on with it: j41-dispatcher buyer add ${payer}. Nothing was changed.`);
  setWallet(dir, payer);
  say(`✅ ${payer} pays the helpers of ${id}, from what lies at its i-address: ${iAddress}`);
  say(`   ${id} hires somebody only in a hire whose buyer allows it, and for no more than its listing says: j41-dispatcher helpers ${id}`);
  const { runs, has } = await runsWith(payer);
  if (runs && has === false) say(`   Your dispatcher runs without ${payer}. Stop it and start it again.`);
  return undefined;
}

/** @param {import('commander').Command} program @param {() => object} d - this computer, from cli.js */
function registerHelpersCommand(program, d) {
  program.command('helpers <sovagent>')
    .description('Who pays the sovagents that this one hires as helpers for its own hires, and for how much its listings allow it. It hires them only in a hire whose buyer said yes')
    .option('--wallet <buyer>', 'The VerusID here that pays them: one that only buys (buyer add)')
    .option('--off', 'It hires no helpers any more')
    .action(async (name, options) => {
      try { await runHelpers(name, options, d()); } catch (e) {
        console.error(`❌ ${e.message}`);
        process.exit(1);
      }
      process.exit(); // a session may still hold it
    });
}

module.exports = { registerHelpersCommand, runHelpers };
