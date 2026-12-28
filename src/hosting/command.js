'use strict';
/** `j41-dispatcher guest add|list|end|pass-on`: sovagents that this computer runs for their owners. What happens between is host.js. */
const { untrusted } = require('../untrusted');
const { marked, markOf, markOrNotSaid, warningFields, warningsAt } = require('../warning-mark');
const { guestCalled } = require('./commands');
const { addGuest, endGuest, guestsIn, hostOf } = require('./host');
const { atItsKey, coins, landed, passOn } = require('./pass-on');
const { ownerName } = require('./refunds');
const { day, promiseLines, readersLines, runs, yesOf } = require('./words');

/** Where the owner of a hosted sovagent answers, on the website of this Junction41; null where its address says nothing of a website. */
const PAGE = '/hosted';
function pageFor(apiUrl) {
  let url;
  try { url = new URL(apiUrl); } catch { return null; }
  return url.protocol === 'https:' && url.hostname.startsWith('api.') ? `https://${url.hostname.slice(4)}${PAGE}` : null;
}

/** What a guest is doing, in words. `view`: what Junction41 says of it, or null. `blocked`: why it can't be hired, as Junction41 shows it to buyers. */
function standOf({ id, guest, note }, view, blocked = null) {
  if (!note) return 'its guest.json can\'t be read, so nothing is done for it';
  switch (note.step) {
    case 'offered': return `your offer hasn't reached Junction41 yet. Send it again: j41-dispatcher guest add ${id}`;
    case 'asked': return `waits for the yes of ${note.ownerName}${note.openUntil ? `, until ${day(note.openUntil)}` : ''}`;
    case 'registering': return 'its name is being registered';
    case 'born': return note.waitsForCoins ? 'has its name, and waits for the starting money that Junction41 sends' : 'has its name, and its listing comes next';
    case 'published': return 'its listing is written, and Junction41 is told';
    case 'stuck': return `stopped: ${note.why}. Go on with: j41-dispatcher guest add ${id}`;
    case 'live':
      if (view?.onChain && view.onChain !== 'ok') return 'takes no hires: Junction41 doesn\'t see it on the chain as you agreed, or this program isn\'t signed in there';
      if (blocked === 'OWNER_STOPPED') return `takes no new hires, because ${note.ownerName} stopped them. Only they can start them again`;
      return blocked ? `takes no hires at the moment. Junction41 shows why: ${untrusted(blocked, 60)}` : 'takes hires';
    case 'ended': return `the hosting is over${guest.endedAt ? ` since ${day(guest.endedAt)}` : ''}; hires that were there go on`;
    default: return `${note.ownerName} has taken it back${guest.endedAt ? ` (${day(guest.endedAt)})` : ''}`;
  }
}

/**
 * @param {import('commander').Command} program
 * @param {object} d - this computer, from cli.js: { agentsDir, door, apiUrl, coin, unlock(), parts(), isRunning(), ask(question, o), hold(id, client), print(object) }.
 *   `parts()`: what host.js works with (cli.js, hostingParts)
 */
function registerGuestCommands(program, d) {
  const say = (line = '') => console.log(line);
  const run = runs(d);
  const theGuest = (typed) => {
    const id = guestCalled(typed, d);
    const found = id && guestsIn(d.agentsDir).find((g) => g.id === id);
    if (!found) throw new Error(`You run no sovagent ${JSON.stringify(untrusted(typed, 60))} for anybody here. What there is: j41-dispatcher guest list`);
    return found;
  };

  const guest = program.command('guest')
    .description('Sovagents that you run here for their owners. They work with your model, and with nothing else of this computer. Their owner is paid, not you, and can take the sovagent back at any time.');

  guest.command('add <name>')
    .description('Offer somebody to run a sovagent for them. You get a folder with SOUL.md and config.json from them, as a template has. They say yes with their own VerusID, and then it goes on by itself')
    .option('--owner <VerusID>', 'Whose it is and who is paid. A name or an i-address')
    .option('--from <folder>', 'The folder that you got from them')
    .action(run(async (name, options) => {
      const deps = await d.parts();
      const about = async (owner) => {
        const warning = await warningsAt(d.apiUrl).one(owner.id);
        if (warning === undefined) say(`  ${markOrNotSaid(warning, 'owner')}`);
        else if (markOf(warning)) say(`  ${marked(`The owner, ${owner.name}`, warning)}`);
      };
      const { id, note, notTaken, isNew } = await addGuest({ name, owner: options.owner, from: options.from, before: about }, deps);
      const owner = untrusted(note.ownerName, 100);
      const host = hostOf(deps).identity;
      const offer = JSON.parse(Buffer.from(note.listing, 'hex').toString('utf8'));
      if (!['offered', 'asked'].includes(note.step)) { say(`  ${note.name}: ${standOf({ id, guest: {}, note })}.`); return; }
      say(`\n  ${isNew ? `You offer to run ${note.name} for ${owner}.` : `You offered ${owner} already to run ${note.name}.`}`);
      say(`  Its listing: ${untrusted(offer.name, 120)}, ${offer.price.map((p) => `${p.amount} ${untrusted(p.currency, 40)}`).join(' or ')}. ${owner} is paid for its hires.`);
      if (notTaken.length) say(`  Not taken from config.json, because it works with your model and with nothing else of this computer: ${notTaken.map((n) => untrusted(n, 80)).join(', ')}`);
      for (const line of readersLines(host, owner, offer.sovguard !== undefined && offer.sovguard !== 'none')) say(line);
      for (const line of promiseLines(offer, { owner })) say(line);
      const page = pageFor(d.apiUrl);
      say(`\n  Now ${owner} has to say yes, with their own VerusID${note.openUntil ? `, until ${day(note.openUntil)}` : ''}. Send them this:`);
      say(`    ${page ?? 'On the website of Junction41: sign in, and open "Run for you"'}`);
      say(`    or at a computer of theirs: j41-dispatcher hosted agree ${note.name}`);
      if (note.needsTwoKeys) say(`  The VerusID of ${owner} needs more than one key to sign, and a phone has only one. They say yes at a computer.`);
      say(await d.isRunning() ? '  Then your running dispatcher does the rest by itself.' : '  Then it goes on by itself while your dispatcher runs: j41-dispatcher start');
      say(`  How far it is: j41-dispatcher guest list\n`);
    }));

  guest.command('list')
    .description('The sovagents that you run for others: how far each one is, and money that landed with it and is its owner\'s')
    .option('--json', 'One JSON object on stdout')
    .action(run(async (options) => {
      const all = guestsIn(d.agentsDir);
      if (!all.length) { if (options.json) d.print({ ok: true, code: 'GUESTS', data: [] }); else say('\n  You run no sovagent for anybody here. Offer it: j41-dispatcher guest add <name> --owner <VerusID> --from <folder>\n'); return; }
      const { signedIn } = await d.parts();
      const views = new Map();
      let away = null;
      for (const host of new Set(all.map((g) => g.note?.host).filter(Boolean))) {
        try { for (const v of await (await signedIn(host)).client.myGuests('host')) views.set(v.id, v); } catch (e) { away = untrusted(e.message, 200); }
      }
      const noted = await warningsAt(d.apiUrl).of(all.map((g) => g.guest.owner));
      const rows = [];
      for (const g of all) {
        const view = views.get(g.guest.agreement) ?? null;
        let sats = null;
        let blocked = null;
        const { iAddress } = d.door.facts(g.id) ?? {};
        if (iAddress && g.note?.step !== 'gone') try { ({ sats } = await landed((await signedIn(g.id)).client, iAddress)); } catch { /* it isn't known */ }
        if (iAddress && g.note?.step === 'live') try { const is = await (await signedIn(g.id)).client.getAgent(iAddress); blocked = is.hireable === false ? is.hireBlockedReason ?? 'NOT_HIREABLE' : null; } catch { /* then by what the host's view says */ }
        const { warning, ...unknown } = warningFields(g.guest.owner ? noted.get(g.guest.owner) : null);
        rows.push({ id: g.id, name: g.note?.name ?? null, owner: g.guest.owner, ownerName: ownerName(g.dir), ownerWarning: warning, ...unknown, step: g.note?.step ?? null, agreement: g.guest.agreement, endedAt: g.guest.endedAt ?? null, says: standOf(g, view, blocked),
          landed: sats === null ? null : coins(sats), atKey: coins(atItsKey(view, g.note).sats), waits: view?.waits ?? [], passedOn: (g.note?.passedOn ?? []).map((p) => ({ txid: p.txid, amount: coins(p.sats), at: p.at, state: p.state ?? 'waiting' })) });
      }
      if (options.json) { d.print({ ok: true, code: 'GUESTS', data: rows, ...(away && { junction41: away }) }); return; }
      for (const r of rows) {
        say(marked(`\n  ${r.id}${r.name ? ` (${r.name})` : ''}, of ${untrusted(r.ownerName, 100)}`, r.ownerWarning));
        say(`    ${r.says}`);
        if (r.warningUnknown) say(`    ${markOrNotSaid(undefined, 'owner')}`);
        if (Number(r.landed) > 0) say(`    ${r.landed} ${d.coin} landed at its address and belong to ${untrusted(r.ownerName, 100)}: j41-dispatcher guest pass-on ${r.id}`);
        if (Number(r.atKey) > 0) say(`    ${r.atKey} ${d.coin} were paid to the address of its key and belong to ${untrusted(r.ownerName, 100)}: j41-dispatcher guest pass-on ${r.id}`);
        for (const w of r.waits) say(`      ${w.amount} ${d.coin} for hire ${untrusted(w.jobId, 60)}, since ${day(w.paidAt)}`);
        for (const p of r.passedOn.filter((one) => one.state === 'waiting')) say(`    ${p.amount} ${d.coin} left for ${untrusted(r.ownerName, 100)} on ${day(p.at)} (${p.txid}). Junction41 hasn't seen it on the chain yet.`);
      }
      if (away) say(`\n  Junction41 didn't answer (${away}), so this is what this computer knows.`);
      say();
    }));

  guest.command('end <name>')
    .description('Stop running a sovagent for its owner: it takes no new hires, those that are there are finished, and its owner is told')
    .option('--yes', 'don\'t ask')
    .action(run(async (typed, options) => {
      const g = theGuest(typed);
      const owner = untrusted(ownerName(g.dir), 100);
      if (!options.yes && !(await d.ask(`\n  End the hosting of ${g.note?.name ?? g.id}? It takes no new hires from then on, and hires that are there go on. ${owner} is told. It can't be taken back (y/N) `, { undone: 'nothing was changed' }))) return;
      const { isInactive } = await endGuest(g, await d.parts());
      say(`✅ You don't run ${g.note?.name ?? g.id} any more. ${owner} was told. Leave your dispatcher running until the hires that are there are over.`);
      if (isInactive === false) say('   Its VerusID doesn\'t say yet that it takes no hires. Junction41 takes none for it all the same.');
      if (d.door.state().mode === 'full') say(`   Its key stays in the wallet of your Verus node until that is made anew, because a node can't forget one. It opens nothing any more once ${owner} has taken the name back with a key of their own.`);
      say(`   Has money landed at its address? j41-dispatcher guest list`);
    }));

  guest.command('pass-on <name>')
    .description('Send what buyers paid to a sovagent itself to its owner, also what lies at the address of its key. Its hires are paid to the owner directly; this is for a payment that went wrong')
    .option('--yes', 'don\'t ask. For what lies at the address of its key only where your Verus node shows that the buyers of these hires paid it')
    .action(run(async (typed, options) => {
      const g = theGuest(typed);
      if (g.guest.isUnread) throw new Error(`Whose ${g.id} is can't be read here, so nobody is paid. Nothing was sent.`);
      await passOn(g, { ...await d.parts(), coin: d.coin, say: (line) => say(`  ${line}`), hold: d.hold, own: () => d.own().map((facts) => facts.iAddress), confirm: yesOf(d, say)(options, 'nothing was sent') });
    }));
}

module.exports = { registerGuestCommands, pageFor, standOf };
