'use strict';
/**
 * `j41-dispatcher buyer add <name>`: a VerusID that only buys, for the programs of whoever runs this. It gets a key and a name as a sovagent does, and
 * no profile and no listing. Its pocket money lies at its i-address, so its owner's own VerusID can take it back with the money (authority.js). The same
 * command again goes on where it stopped.
 */
const fs = require('node:fs');
const path = require('node:path');
const { nameNow } = require('../new-name');
const { saidOf } = require('../own-fault');
const { registerIdentity, timedOut } = require('../register-identity');
const { LIGHT_HELP } = require('../signer/commands');
const { untrusted } = require('../untrusted');
const { giveAuthority, noteAuthority } = require('./authority');
const { emptyBuyer } = require('./empty');
const { BUYER, isBuyer } = require('./role');

const refuse = (code, message) => Object.assign(new Error(message), { code, exitCode: 1 });
const NAME = /^[a-z0-9][a-z0-9-]{1,60}[a-z0-9]$/;

/** Its key and its name: the facts of keys.json once it is registered. */
async function registered(name, { agentsDir, door, sessionOf, say, chooseSigning }, isLight) {
  const id = String(name ?? '').trim().toLowerCase().replace(/@$/, '');
  if (!NAME.test(id)) throw refuse('BUYER_NAME', 'A name has 3 to 62 small letters, digits and hyphens, as shop-one. Nothing was made.');
  const facts = door.facts(id);
  const dir = path.join(agentsDir, id);
  // A run that was cut off before the key was there leaves who signs, and nothing else.
  const isTaken = facts ? !isBuyer(facts) : fs.existsSync(dir) && fs.readdirSync(dir).some((file) => file !== 'signing.json');
  if (isTaken) throw refuse('BUYER_NAME', `You have a sovagent ${id} here already. One that buys needs a VerusID of its own: choose another name. Nothing was changed.`);
  await chooseSigning({ isLight });
  if (!facts) {
    await door.create(id);
    door.saveFacts(id, { role: BUYER });
  }
  const { key, identity, iAddress, registrationStatus } = door.load(id);
  if (identity && iAddress && registrationStatus !== 'timeout') return door.load(id);
  const { client } = sessionOf({ key });
  const shown = await nameNow(client, id, 'general');
  say(`  Registering ${shown ?? id}. It costs nothing, and takes some minutes.`);
  try {
    await registerIdentity({ takesLight: true, client, key, name: id, shown, kind: 'general', facts: door.facts(id), save: (patch) => door.saveFacts(id, patch), say });
  } catch (e) {
    if (e.name !== 'RegistrationTimeoutError' && !/timed out/.test(e.message)) throw e;
    door.saveFacts(id, timedOut(e));
    const isKnown = e.name === 'RegistrationTimeoutError'; // else the request itself got no answer
    throw refuse('BUYER_LATER', `The name isn't there yet. ${isKnown ? 'Junction41 has the request and goes on with it.' : 'Junction41 didn\'t answer, so nobody knows here whether it registers the name. It costs nothing either way.'} Run the same command again in a few minutes: j41-dispatcher buyer add ${id}`);
  }
  door.saveFacts(id, { registeredAt: new Date().toISOString() }); // its first money may still be on its way (bring-over.js)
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
  say('\n  Your own VerusID can take this one back, with the money that is left, should somebody steal the key on this computer. Everybody can read on the chain that it is yours.');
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

/** @param {object} d - this computer, from cli.js: { agentsDir, door, network, coin, chain, sessionOf(keys), unlock(), ask(question), say(line), runsWith(id), addProgram(name, id), chooseSigning({isLight}) } */
async function addBuyer(name, { owner, light }, d) {
  await d.unlock();
  const { id, identity, iAddress } = await registered(name, d, light);
  d.say(`\n  ✓ ${identity} is there to buy. Its pocket money goes to its i-address, in ${d.coin}:\n\n    ${iAddress}\n`);
  d.say('  Send it no more than your programs may spend. It pays from there, and gets its change there.');
  d.say('  What Junction41 sends a new name comes some minutes after it was registered, to the address of its key. A payment that needs it brings it over by itself, all but 0.02 for the chain\'s fees.');
  await ownerFor(id, { owner, d });
  const program = String(await d.ask('\n  What is the program called that buys with it? Enter: later. ') ?? '').trim();
  if (program) await d.addProgram(program, id);
  else d.say(`  To give a program a token: j41-dispatcher harness add <program> --as ${id}`);
  const { runs, has } = await d.runsWith(id);
  if (!runs) d.say('\n  Your programs can buy while the dispatcher runs: j41-dispatcher start');
  else if (has) d.say(`\n  Your dispatcher runs with ${id}, so your programs can buy.`);
  else if (has === false) d.say(`\n  Your dispatcher runs without ${id}. Stop it and start it again, and your programs can buy.`);
  else d.say(`\n  Your programs can buy once your dispatcher runs with ${id}. If it started before ${id} was there, stop it and start it again.`);
}

/** @param {import('commander').Command} program */
function registerBuyerCommands(program, d) {
  const run = (work) => async (name, options) => {
    try { await work(name, options, d()); } catch (e) {
      console.error(`❌ ${saidOf(e)}`);
      process.exit(1);
    }
    process.exit(); // a session or an open question may still hold it
  };
  const buyer = program.command('buyer').description('A VerusID that only buys, for programs of yours: https://docs.junction41.io/dispatcher/local-door');
  buyer.command('add <name>')
    .description('Make one: a key, a name, an address for pocket money, and a token for a program. It has no profile and sells nothing. Run it again to go on where it stopped, or to name the VerusID that can take it back')
    .option('--owner <VerusID>', 'Your own VerusID, a name or an i-address. It signs with a phone or at a computer, and can then revoke and recover this one')
    .option('--light', LIGHT_HELP)
    .action(run(addBuyer));
  buyer.command('empty <name>')
    .description('Send all the money that is left on it to the VerusID that can take it back. Where nobody can, it asks for an address. It says how much goes to whom, and asks')
    .option('--yes', 'Don\'t ask. Only where the VerusID that can take it back is the one that was noted here')
    .action(run(emptyBuyer));
}

module.exports = { registerBuyerCommands };
