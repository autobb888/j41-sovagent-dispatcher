'use strict';
/**
 * `j41-dispatcher sovguard …`: whose SovGuard looks at what comes in here, in sealed hires. Without an argument it shows what applies, and
 * why: entered here, from the VerusID (the listing for what is sold, `account.sovguard` for what is bought), or nothing there. The choice itself is in sovguard-choice.js. A running
 * dispatcher sees a change within a minute, says it in the sovagent's key, and writes the listing's field (not for one of one's own: the field
 * has no word for that).
 */
const { whyNotKept } = require('../account-word');
const { HireError, codeOf, sentenceOf } = require('./errors');
const { readSettings, writeSettings, entered, buyersChoice, sellersChoice, oursOn, countsOn, shortAddress } = require('./sovguard-choice');

const READS = 'It runs on a server of Junction41, which gets those texts and files to read, sealed for it, and nothing about whose they are.';
const NAMES = { off: 'nobody', j41: 'Junction41\'s SovGuard', own: 'your own SovGuard' };
const SIDES = [['selling', 'what buyers send'], ['buying', 'what sellers send']];
const WHY = {
  entered: 'entered here', listing: 'your listing on the chain says ', account: 'your account says on its VerusID: ', not_there: 'Junction41\'s doesn\'t run for sealed hires yet', nothing: 'nothing entered here, and nothing on the chain', key: 'its key says so; the listing can\'t be read now',
};
const notThere = () => `⚠️  ${new HireError('SOVGUARD_NOT_THERE').message}`;

/** For a seller who has Junction41's because the listing says yes, at setup; and for a buyer who has it because the account says so, with their first sealed hire. */
const listedLine = 'SovGuard is on for what buyers send you in sealed hires, because your listing says yes: Junction41\'s server checks it, and can read it then. '
  + 'Not wanted: j41-dispatcher sovguard off   One of your own: j41-dispatcher sovguard <address> --key <key>';
const accountLine = 'SovGuard is on for what sellers send you, because your account says so on its VerusID: Junction41\'s server checks it, and can read it then. Not wanted: j41-dispatcher account sovguard <account> none';
/** For a buyer whose listing says yes: that is for what they sell. */
const onlyListedLine = 'Your listing says yes to SovGuard. That is for what buyers send you, so nobody checks what the seller sends you. To have it checked: j41-dispatcher account sovguard <account> junction41';
/** At setup, for a listing that says yes while there is none of Junction41's. */
const waitingLine = 'Your listing says yes to SovGuard, and Junction41\'s doesn\'t run for sealed hires yet. So nobody checks what buyers send you. One of your own: j41-dispatcher sovguard <address> --key <key>';
/** For whoever has none. */
const offLine = (isForBoth, network) => `SovGuard is off for ${isForBoth ? 'what buyers and sellers send you in sealed hires' : 'what sellers send you in sealed hires'}: nobody checks it. `
  + `${oursOn(network) ? 'To have Junction41\'s: j41-dispatcher account sovguard <account> junction41, or only for what you order from here: j41-dispatcher sovguard junction41 --buying' : 'Junction41\'s doesn\'t run for sealed hires yet.'}   One of your own: j41-dispatcher sovguard <address> --key <key> --buying${isForBoth ? '   Without --buying: for what buyers send you' : ''}`;
const QUESTION = 'Shall Junction41\'s SovGuard check what sellers send you in sealed hires? It looks for tricks in it.\nIts server can read those texts and files then. (y/N) ';

/**
 * What `setup` says of it, and the one question that it asks a buyer. `listing`: what was published for this sovagent, 'yes', 'no' or 'none': that is for what
 * it sells. `account`: what the account says on its VerusID for what it buys (account-word.js). `ask`: gives the line that somebody types, or null; it is null itself where nobody
 * sits at a terminal, and then it is off. A no isn't entered, only that it was asked: what the account says one day still counts. While Junction41's
 * isn't there nobody is asked: a yes would stop every order.
 */
async function setupSays({ agentId, network, listing, account = null, said, ask = null }) {
  let settings = null;
  try { settings = readSettings(); } catch (e) { return [`⚠️  ${e.message}`]; }
  const selling = listing === 'yes' && !entered(settings, agentId, 'selling') ? [oursOn(network) ? listedLine : waitingLine] : [];
  if (entered(settings, agentId, 'buying')) return selling;
  const why = whyNotKept(account, account === 'junction41' && Boolean(oursOn(network)));
  if (why) return [...selling, `⚠️  ${new HireError(why).message}`];
  if (account === 'junction41') return [...selling, accountLine];
  if (listing === 'none' && ask && oursOn(network) && !said.wasAsked()) {
    const typed = await ask(QUESTION);
    if (typed !== null) said.noteAsked();
    if (/^y(es)?$/i.test(typed?.trim())) {
      writeSettings({ choice: 'junction41', side: 'buying', agentId });
      return [`✅ What sellers send to ${agentId} is checked by ${NAMES.j41} in new sealed hires. Not wanted any more: j41-dispatcher sovguard off --buying --agent ${agentId}`];
    }
  }
  return [...selling, offLine(listing === 'no' && !entered(settings, agentId, 'selling'), network)];
}

/** What a sovagent's listing on the chain says, for what it sells: 'yes', 'no', or 'none' where none is on. `word: null`: that can't be known now, and `code` says why. */
async function listingOf({ published, said }) {
  if (!published) return { word: 'none' };
  try {
    if (await published.sovguard() === 'j41') return { word: 'yes' };
    return { word: await published.isUnlistedAtNode() ? 'none' : 'no' };
  } catch (e) {
    if (!(e instanceof HireError)) throw e;
    // One that never took sealed hires, and has no listing by its node, doesn't wait for Junction41: nothing there can say yes.
    if (e.code === 'HIRE_LISTING_UNREAD' && said.said() === null && await published.isUnlistedAtNode()) return { word: 'none' };
    return { word: null, code: e.code === 'HIRE_LISTING_UNSURE' ? e.code : 'HIRE_LISTING_UNREAD' };
  }
}
/** What the account says, for what it buys (account-word.js): 'none', 'junction41', 'unreadable', or null for nothing. `code`: it can't be known now. */
async function accountOf({ published }) {
  if (!published) return { word: null };
  try { return { word: await published.accountWord() }; } catch (e) {
    if (!(e instanceof HireError)) throw e;
    return { word: null, code: e.code };
  }
}

/** What applies to one sovagent on one side, and why, for a program. No whole address: that is nobody else's business. */
function sideData(settings, agentId, side, { network, said, listing, account }) {
  const own = entered(settings, agentId, side);
  let is = null;
  let code = null;
  let why = own ? 'entered' : side === 'buying' ? (account.word ? 'account' : 'nothing') : listing.word === null ? null : listing.word === 'none' ? 'nothing' : 'listing';
  try {
    if (side === 'buying') {
      const isAsked = account.word === 'junction41' && Boolean(oursOn(network));
      if (account.code && own?.kind !== 'j41') throw new HireError(account.code);
      const its = buyersChoice(settings, agentId, { last: said.bought(), isAsked });
      const no = whyNotKept(account.word, its.kind === 'j41');
      if (no) throw new HireError(no);
      is = its;
    } else {
      const last = said.said();
      if (!own && listing.word === null) {
        if (last === null || (last === 'own' && said.wasEntered() === false)) throw new HireError(listing.code);
        why = 'key';
      }
      is = sellersChoice(settings, agentId, { last, wasEntered: said.wasEntered(), isListed: countsOn(listing?.word ? listing.word === 'yes' : last === 'j41', network) });
      if (!own && listing.word === 'yes' && !oursOn(network) && is.kind === 'off') why = 'not_there';
    }
    if (is.kind === 'j41' && !oursOn(network)) code = 'SOVGUARD_NOT_THERE';
  } catch (e) {
    code = codeOf(e);
    why = null;
  }
  return { is: is && { off: 'off', j41: 'junction41', own: 'own' }[is.kind], why, isEntered: own !== null, ...(is?.kind === 'own' ? { address: shortAddress(is.address) } : {}), code };
}

/** Why this sovagent takes no hire as long as its SovGuard is what it is now, as a code, or null. */
async function sellingTrouble({ network, agentId, said, published }) {
  let settings = null;
  try { settings = readSettings(); } catch (e) { return codeOf(e); }
  const listing = entered(settings, agentId, 'selling') ? null : await listingOf({ published, said });
  return sideData(settings, agentId, 'selling', { network, said, listing }).code;
}

/**
 * @param {object} o
 * @param {'verus'|'verustest'} o.network
 * @param {() => string[]} o.agentIds
 * @param {(id: string) => {said: object, published: object|null}} o.partsOf - sovguard-said.js and published.js of that sovagent; no `published` for one without a VerusID
 * @param {(line: string) => void} o.out
 */
function createSovguardCommand({ network, agentIds, partsOf, out }) {
  /** What applies to these sovagents. A listing is only read where nothing is entered for what is sold. What the account says always counts. */
  async function dataOf(settings, ids, sides) {
    return Promise.all(ids.map(async (agentId) => {
      const { said, published } = partsOf(agentId);
      const listing = !sides.includes('selling') || entered(settings, agentId, 'selling') ? null : await listingOf({ published, said });
      const account = sides.includes('buying') ? await accountOf({ published }) : null;
      return { agentId, ...Object.fromEntries(sides.map((side) => [side, { ...sideData(settings, agentId, side, { network, said, listing, account }), word: side === 'buying' ? account.word : listing?.word }])), said: said.said() };
    }));
  }

  function sayAgent({ agentId, ...sides }) {
    out(`  ${agentId}`);
    for (const [side, what] of SIDES) {
      if (!sides[side]) continue;
      const { is, why, word, address, code } = sides[side];
      const state = is === null ? (/_NEEDED$/.test(code) ? 'not chosen' : 'not known now') : is === 'off' ? 'off' : `on, ${NAMES[is === 'own' ? 'own' : 'j41']}${address ? ` at ${address}` : ''}`;
      out(`    ${what}: ${state}${why ? ` (${why === 'not_there' && word ? `${WHY.listing}${word}, but ` : ''}${WHY[why]}${['listing', 'account'].includes(why) ? word : ''})` : ''}${code ? `\n      ${code}: ${sentenceOf(new HireError(code))}` : ''}`);
    }
  }

  async function show({ json }) {
    const settings = readSettings();
    const agents = await dataOf(settings, agentIds(), ['selling', 'buying']);
    const isOursThere = Boolean(oursOn(network));
    if (json) {
      const shown = agents.map(({ agentId, selling: { word: _s, ...selling }, buying: { word: _b, ...buying }, said }) => ({ agentId, selling, buying, said }));
      out(JSON.stringify({ ok: true, code: 'SOVGUARD', isOursThere, onDown: settings.onDown, otherKinds: settings.otherKinds, otherSide: settings.otherSide, agents: shown }, null, 2));
      return;
    }
    out('Who checks what comes in. Junction41\'s only reads where work is hired; one of your own also gets the messages about data, skills, computers and models. An access contract says it itself.\n');
    agents.forEach(sayAgent);
    if (!agents.length) out('  No sovagent is registered here yet.');
    out(`\n  When it doesn't answer: ${{ hold: 'all waits (hold)', local: 'this computer looks, and that is said (local)', pass: 'it goes on, and is called not checked (pass)' }[settings.onDown]}`);
    out(`  A kind that it can't look into, like a picture: ${{ hold: 'held back until you let it through (hold)', pass: 'it goes on, and is called not checked (pass)' }[settings.otherKinds]}`);
    out(`  Hires with a side that uses Junction41's: ${settings.otherSide === 'any' ? 'yes (any)' : 'no (not-junction41)'}`);
    out(`\n  Change it: j41-dispatcher sovguard off | junction41 | <address> --key <key>  [--agent <id>] [--buying]`);
  }

  /** @param {{choice?: string, agent?: string, buying?: boolean, key?: string, onDown?: string, otherSide?: string, otherKinds?: string, json?: boolean}} o */
  return async function run({ choice, agent, buying = false, key, onDown, otherSide, otherKinds, json = false }) {
    if ([choice, onDown, otherSide, otherKinds].every((v) => v === undefined)) {
      if (key !== undefined || buying) throw new HireError('HIRE_VALUE', { field: 'choice' });
      await show({ json });
      return;
    }
    if (agent !== undefined && !agentIds().includes(agent)) throw new HireError('HIRE_VALUE', { field: 'agent' });
    const side = buying ? 'buying' : 'selling';
    writeSettings({ choice: choice === 'unset' ? null : choice, side, agentId: agent ?? null, key, onDown, otherSide, otherKinds });
    const ids = agent === undefined ? agentIds() : [agent];
    const settings = readSettings();
    // Whoever takes a choice back themselves isn't asked where it went. One sovagent's own stays where the one for all is taken back.
    if (choice !== undefined) for (const id of ids) {
      const isIn = entered(settings, id, side) !== null;
      if (!buying) partsOf(id).said.noteEntered(isIn);
      else if (!isIn) partsOf(id).said.noteBought(null);
    }
    if (json) { await show({ json }); return; }
    if (choice === 'unset') {
      out('✅ Taken back. What counts now:');
      (await dataOf(settings, ids, [side])).forEach(sayAgent);
    } else if (choice !== undefined) {
      const is = entered(settings, agent ?? null, side);
      const who = `${buying ? 'What sellers send' : 'What buyers send'} ${agent ? `to ${agent}` : 'to your sovagents'}`;
      out(`✅ ${who} is checked by ${NAMES[is.kind]}${is.kind === 'own' ? ` at ${shortAddress(is.address)}` : ''} in new sealed hires.`);
      if (is.kind === 'j41') out(`   ${READS}`);
      if (is.kind === 'j41' && !oursOn(network)) out(notThere());
      if (!buying) {
        out(`   A running dispatcher says it to buyers within a minute${is.kind === 'own' ? '' : ', and writes it in the listing once, with one identity update'}.`);
        if (is.kind === 'own') out('   The listing stays as it is: it has no word for one of your own. What counts for buyers is the key.');
        if (is.kind === 'off') out('   The listing\'s SovGuard then says no.');
        if (ids.some((id) => !entered(settings, id, 'buying'))) out('   Nothing is entered for what sellers send you, so that goes by what your account says on its VerusID (j41-dispatcher account show <account>). To choose it here: the same command with --buying');
      }
    }
    if (onDown !== undefined) out(`✅ When SovGuard doesn't answer: ${onDown}.`);
    if (otherKinds !== undefined) out(`✅ A kind that SovGuard can't look into: ${otherKinds}.`);
    if (otherSide !== undefined) {
      out(`✅ The other side's SovGuard may be: ${otherSide}.`);
      if (otherSide === 'any') out('   Where your offers say something else because of this setting, a running dispatcher takes it out, with one identity update for each sovagent.');
      else out('   A running dispatcher writes it into your offers, where a buyer reads it before they order, with one identity update for each sovagent.');
    }
  };
}

module.exports = { accountLine, createSovguardCommand, onlyListedLine, sellingTrouble, setupSays };
