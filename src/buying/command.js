'use strict';
/**
 * `j41-dispatcher buyer add <name>`: a VerusID that only buys, for the programs of whoever runs this. It gets a key and a name as a sovagent does, and
 * no profile and no listing. Its pocket money lies at its i-address, so its owner's own VerusID can take it back with the money (authority.js). The same
 * command again goes on where it stopped.
 */
const fs = require('node:fs');
const path = require('node:path');
const { advertisedIdentity } = require('../listing-kind');
const { registerIdentity } = require('../register-identity');
const { untrusted } = require('../untrusted');
const { giveAuthority, noteAuthority } = require('./authority');
const { emptyBuyer } = require('./empty');
const { BUYER, isBuyer } = require('./role');

const refuse = (code, message) => Object.assign(new Error(message), { code, exitCode: 1 });
const NAME = /^[a-z0-9][a-z0-9-]{1,60}[a-z0-9]$/;

/** Its key and its name: the facts of keys.json once it is registered. */
async function registered(name, { agentsDir, door, network, sessionOf, say }) {
  const id = String(name ?? '').trim().toLowerCase().replace(/@$/, '');
  if (!NAME.test(id)) throw refuse('BUYER_NAME', 'A name has 3 to 62 small letters, digits and hyphens, as shop-one. Nothing was made.');
  const isThere = fs.existsSync(path.join(agentsDir, id));
  if (isThere && !isBuyer(door.facts(id))) throw refuse('BUYER_NAME', `You have a sovagent ${id} here already. One that buys needs a VerusID of its own: choose another name. Nothing was changed.`);
  if (!isThere) {
    await door.create(id);
    door.saveFacts(id, { role: BUYER });
  }
  const { key, address, identity, iAddress, registrationStatus } = door.load(id);
  if (identity && iAddress && registrationStatus !== 'timeout') return door.load(id);
  const preview = advertisedIdentity(id, 'general');
  say(`  Registering ${preview}. It costs nothing, and takes some minutes.`);
  try {
    await registerIdentity({ agent: sessionOf({ key }), name: id, preview, kind: 'general', network, address, save: (patch) => door.saveFacts(id, patch) });
  } catch (e) {
    if (e.name !== 'RegistrationTimeoutError' && !/timed out/.test(e.message)) throw e;
    door.saveFacts(id, { pendingName: id, registrationStatus: 'timeout', ...(e.onboardId && { onboardId: e.onboardId }) });
    throw refuse('BUYER_LATER', `The name isn't there yet. Junction41 goes on with it. Run the same command again in a few minutes: j41-dispatcher buyer add ${id}`);
  }
  return door.load(id);
}

/** Who can take it back: asks for that until somebody has signed, or it is for later. True where somebody can. */
async function ownerFor(id, { owner, d }) {
  const { door, say, ask } = d;
  const keys = door.load(id);
  const now = await d.chain.getIdentityNow?.(keys.iAddress).catch(() => null);
  const noted = noteAuthority(door, id, now && { ...now.identity, identityaddress: now.iAddress });
  if (noted && !owner) {
    const by = [...new Set([noted.revoker, noted.recoverer])].join(' and ');
    say(`\n  It can be taken back with ${by}${noted.txid ? `, from the block on that has the change (${noted.txid})` : ''}.`);
    return true;
  }
  say('\n  Your own VerusID can take this one back, with the money that is left, should somebody steal the key on this computer.');
  const asked = () => ask('  Which VerusID is yours? Enter: later. ');
  for (let typed = owner ?? await asked(); String(typed ?? '').trim(); typed = await asked()) {
    const agent = d.sessionOf(keys);
    try {
      await agent.authenticate();
      const { names, txid } = await giveAuthority({ id, keys, agent }, { revoke: typed, recover: typed }, d);
      say(`\n  ✓ ${names.join(' and ')} can take it back${txid === 'already-set' ? ' already' : ' once the change stands in a block, in some minutes'}. What is spent before you revoke it is gone.`);
      say('    To revoke it, use Verus Mobile or a Verus wallet. The money is safe from the block on that has the revoke. After you recover it with a new key, what it had published is empty.');
      return true;
    } catch (e) {
      say(`  ❌ ${untrusted(e.message, 600)}`);
      if (owner) throw refuse(e.code ?? 'AUTHORITY_CANT', `${id} is there to buy, and who can take it back is as it was. To try again: j41-dispatcher buyer add ${id}`);
    } finally { agent.stop(); }
  }
  say(`  Nobody can take it back yet: whoever steals its key has it, with its money. When you like: j41-dispatcher buyer add ${id}`);
  return false;
}

/** @param {object} d - this computer, from cli.js: { agentsDir, door, network, coin, chain, sessionOf(keys), unlock(), ask(question), say(line), isRunning(), addProgram(name, id) } */
async function addBuyer(name, { owner }, d) {
  await d.unlock();
  const { id, identity, iAddress } = await registered(name, d);
  d.say(`\n  ✓ ${identity} is there to buy. Its pocket money goes to its i-address, in ${d.coin}:\n\n    ${iAddress}\n`);
  d.say('  Send it no more than your programs may spend. It pays from there, and gets its change there. Its other address, the one of its key, only holds the small sum for the chain\'s fees.');
  await ownerFor(id, { owner, d });
  const program = String(await d.ask('\n  What is the program called that buys with it? Enter: later. ') ?? '').trim();
  if (program) await d.addProgram(program, id);
  else d.say(`  To give a program a token: j41-dispatcher harness add <program> --as ${id}`);
  d.say(await d.isRunning() ? `\n  Your dispatcher runs without ${id}. Stop it and start it again, and your programs can buy.` : '\n  Your programs can buy while the dispatcher runs: j41-dispatcher start');
}

/** @param {import('commander').Command} program */
function registerBuyerCommands(program, d) {
  const run = (work) => async (name, options) => {
    try { await work(name, options, d()); } catch (e) {
      console.error(`❌ ${e.message}`);
      process.exit(1);
    }
    process.exit(); // a session or an open question may still hold it
  };
  const buyer = program.command('buyer').description('A VerusID that only buys, for programs of yours (docs/local-door.md)');
  buyer.command('add <name>')
    .description('Make one: a key, a name, an address for pocket money, and a token for a program. It has no profile and sells nothing. Run it again to go on where it stopped, or to name the VerusID that can take it back')
    .option('--owner <VerusID>', 'Your own VerusID, a name or an i-address. It signs with a phone or at a computer, and can then revoke and recover this one')
    .action(run(addBuyer));
  buyer.command('empty <name>')
    .description('Send all the money that is left on it to the VerusID that can take it back. Where nobody can, it asks for an address. It says how much goes to whom, and asks')
    .option('--yes', 'Don\'t ask. Only where a VerusID can take it back')
    .action(run(emptyBuyer));
}

/** What only one that sells is for. Null, or the refusal: {code, message}. */
const SELLS = new Set(['register', 'setup', 'finalize', 'activate', 'api-setup', 'data-setup', 'rental-setup']);
function notForBuyer({ name, args }, door) {
  if (!SELLS.has(name) || !door.list().includes(args[0]) || !isBuyer(door.facts(args[0]))) return null;
  return { code: 'BUYER_CANT', message: `${args[0]} only buys, and its money lies where a sovagent's isn't looked for. To sell, set up another: j41-dispatcher setup <sovagent> <name>` };
}

module.exports = { registerBuyerCommands, notForBuyer };
