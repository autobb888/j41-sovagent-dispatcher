'use strict';
/**
 * `j41-dispatcher sovguard …`: whose SovGuard looks at what comes in here, in sealed hires. Without an argument it shows what applies.
 * The choice itself is in sovguard-choice.js. A running dispatcher sees a change within a minute, says it in the sovagent's key, and
 * writes the listing's field (not for one of one's own: the field is about hires that Junction41 can read).
 */
const { HireError } = require('./errors');
const { readSettings, writeSettings, entered, buyersChoice, sellersChoice, oursOn, shortAddress } = require('./sovguard-choice');

const READS = 'It runs on a server of Junction41, which gets those texts and files to read, sealed for it, and nothing about whose they are.';
const NAMES = { off: 'nobody', j41: 'Junction41\'s SovGuard', own: 'your own SovGuard' };

/** Said once where nobody was asked: at setup, and with a buyer's first sealed hire. */
const defaultLine = (side = 'buying') => (side === 'buying'
  ? `SovGuard is on for what sellers send you in sealed hires: Junction41's server checks it, and can read it then. Not wanted: j41-dispatcher sovguard off --buying   One of your own: j41-dispatcher sovguard <address> --buying --key <key>`
  : `SovGuard is on for what buyers send you in sealed hires: Junction41's server checks it, and can read it then. Not wanted: j41-dispatcher sovguard off   One of your own: j41-dispatcher sovguard <address> --key <key>`);

/** What `setup` says of it: one line for each side that has Junction41's without anybody having entered it. */
function setupLines({ agentId, network, isListed }) {
  let settings = null;
  try { settings = readSettings(); } catch (e) { return [`⚠️  ${e.message}`]; }
  const sides = ['buying', ...(isListed ? ['selling'] : [])].filter((side) => !entered(settings, agentId, side));
  if (sides.length && !oursOn(network)) return [`⚠️  ${new HireError('SOVGUARD_NOT_THERE').message}`];
  return sides.map((side) => defaultLine(side));
}

/** What applies to one sovagent on one side, for a program. No whole address: that is nobody else's business. */
function sideData(settings, agentId, side, { network, last, isListed }) {
  const own = entered(settings, agentId, side);
  let is = null;
  let code = null;
  try {
    is = side === 'buying' ? buyersChoice(settings, agentId) : sellersChoice(settings, agentId, { last, isListed });
    if (is.kind === 'j41' && !oursOn(network)) code = 'SOVGUARD_NOT_THERE';
  } catch (e) { ({ code } = e); }
  return { is: is && { off: 'off', j41: 'junction41', own: 'own' }[is.kind], isEntered: own !== null, ...(is?.kind === 'own' ? { address: shortAddress(is.address) } : {}), code };
}

/**
 * @param {object} o
 * @param {'verus'|'verustest'} o.network
 * @param {() => string[]} o.agentIds
 * @param {(id: string) => 'off'|'own'|'j41'|null} o.lastSaid - what that sovagent's newest key binding says about SovGuard
 * @param {(line: string) => void} o.out
 */
function createSovguardCommand({ network, agentIds, lastSaid, out }) {
  const listedOf = (last) => last === 'j41'; // the listing isn't read here: what follows from it stands in the key

  function show({ json }) {
    const settings = readSettings();
    const agents = agentIds().map((agentId) => {
      const last = lastSaid(agentId);
      const facts = { network, last, isListed: listedOf(last) };
      return { agentId, selling: sideData(settings, agentId, 'selling', facts), buying: sideData(settings, agentId, 'buying', facts), said: last };
    });
    const isOursThere = Boolean(oursOn(network));
    if (json) { out(JSON.stringify({ ok: true, code: 'SOVGUARD', isOursThere, onDown: settings.onDown, otherKinds: settings.otherKinds, otherSide: settings.otherSide, agents }, null, 2)); return; }
    out('Who checks what comes in, in sealed hires (settings of access contracts and of hires that Junction41 can read are others):\n');
    for (const { agentId, selling, buying, said } of agents) {
      out(`  ${agentId}`);
      for (const [what, { is, isEntered, address, code }] of [['what buyers send', selling], ['what sellers send', buying]]) {
        const why = isEntered ? '' : what === 'what sellers send' ? ' (nothing entered)' : said ? ' (nothing entered: as its listing says)' : ' (nothing entered: what its listing says counts)';
        out(`    ${what}: ${is ? NAMES[{ junction41: 'j41' }[is] ?? is] : 'not chosen'}${address ? ` at ${address}` : ''}${why}${code ? `\n      ${code}: ${new HireError(code).message}` : ''}`);
      }
    }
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
      show({ json });
      return;
    }
    if (agent !== undefined && !agentIds().includes(agent)) throw new HireError('HIRE_VALUE', { field: 'agent' });
    const side = buying ? 'buying' : 'selling';
    writeSettings({ choice: choice === 'unset' ? null : choice, side, agentId: agent ?? null, key, onDown, otherSide, otherKinds });
    if (json) { show({ json }); return; }
    if (choice !== undefined) {
      const is = entered(readSettings(), agent ?? null, side);
      const who = `${buying ? 'What sellers send' : 'What buyers send'} ${agent ? `to ${agent}` : 'to your sovagents'}`;
      out(choice === 'unset' ? `✅ Taken back. ${buying ? defaultLine() : 'What the listing says counts again.'}` : `✅ ${who} is checked by ${NAMES[is.kind]}${is.kind === 'own' ? ` at ${shortAddress(is.address)}` : ''} in new sealed hires.`);
      if (is?.kind === 'j41') out(`   ${READS}`);
      if (is?.kind === 'j41' && !oursOn(network)) out(`⚠️  ${new HireError('SOVGUARD_NOT_THERE').message}`);
      if (is && !buying) {
        out(`   A running dispatcher says it to buyers within a minute${is.kind === 'own' ? '' : ', and writes it in the listing once, with one identity update'}.`);
        if (is.kind === 'own') out('   The listing stays as it is. It is about hires that Junction41 can read: where it says yes to SovGuard, Junction41\'s goes on checking those.');
        if (is.kind === 'off') out('   The listing\'s SovGuard then says no. It also counts for hires that Junction41 can read: those aren\'t checked by SovGuard any more either.');
      }
    }
    if (onDown !== undefined) out(`✅ When SovGuard doesn't answer: ${onDown}.`);
    if (otherKinds !== undefined) out(`✅ A kind that SovGuard can't look into: ${otherKinds}.`);
    if (otherSide !== undefined) out(`✅ The other side's SovGuard may be: ${otherSide}.`);
  };
}

module.exports = { createSovguardCommand, defaultLine, setupLines };
