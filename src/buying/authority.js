'use strict';
/**
 * Who may take a VerusID back: revoke it, and recover it with a new key, should somebody steal the one on this computer. Verus takes any i-address for
 * that, also a mistyped one, a stranger's or one that is revoked. So whoever gets this right signs for it first, with a phone or at a computer, and what
 * was signed is checked here against the keys that the Verus node gives. The same check for a VerusID that buys (`buyer add`) and for any sovagent
 * (`set-authorities`).
 */
const { authorityFault, readAuthorityText } = require('@junction41/sovagent-sdk/dist/guests/index.js');
const { platformIAddressOf } = require('@junction41/sovagent-sdk/dist/identity/platform-identity.js');
const { authoritySigned } = require('@junction41/sovagent-sdk/dist/signing/authority.js');
const { lookAt, nodeCalled } = require('../chain-rpc');
const { isIAddress } = require('../job-parties');
const { waitForStartingMoney } = require('../starting-money');
const { untrusted } = require('../untrusted');
const { terminalQr } = require('./qr');
const { paysWritesFrom } = require('./role');

const refuse = (code, message) => Object.assign(new Error(message), { code, exitCode: 1 });
const LOOK_EVERY_MS = 3000;

/** A name as somebody types it: the @ at its end is easy to forget. */
const spelled = (typed) => { const who = String(typed ?? '').trim(); return !who || isIAddress(who) || who.endsWith('@') ? who : `${who}@`; };

/**
 * The VerusID `typed` as the Verus node has it now, if it could take `of` back, also when this computer is in the wrong hands. Otherwise it throws why not.
 * @returns {Promise<{iAddress: string, name: string, needsTwoKeys: boolean, keys: object}>} `keys`: as the SDK's checker takes them
 */
async function whoTakesBack(typed, of, { chain, door, network, now }) {
  const who = spelled(typed);
  const shown = JSON.stringify(untrusted(who, 80));
  let found;
  let height;
  try {
    if (typeof chain.getIdentityNow !== 'function') throw new Error(chain.describe().reason);
    [found, height] = [await chain.getIdentityNow(who), await chain.getHeight()];
  } catch (e) {
    throw refuse('AUTHORITY_NOT_CHECKED', `Whether there is a VerusID ${shown} couldn't be asked of ${nodeCalled(chain)} (${untrusted(e.message, 200)}). Nothing was changed. Try again in a while, or ${lookAt(chain)}.`);
  }
  if (!found) throw refuse('AUTHORITY_NOT_FOUND', `There is no VerusID ${shown}. Is it written right? Nothing was changed.`);
  const { iAddress, identity, state } = found;
  const name = untrusted(found.name ?? who, 100);
  const cant = (why) => refuse('AUTHORITY_CANT', `${why} Name another VerusID of yours. Nothing was changed.`);
  if (iAddress === of.iAddress) throw cant(`${name} can't take itself back: whoever has its key would have this right too.`);
  const here = door.list().map((id) => door.facts(id)).filter(Boolean);
  const isHere = (who) => here.some((keys) => keys.iAddress === who);
  const rights = [identity.revocationauthority, identity.recoveryauthority];
  if ([iAddress, ...rights].some(isHere) || here.some((keys) => keys.address && state.primaryaddresses.includes(keys.address))) {
    throw cant(`The key of ${name}, or of one that can take ${name}, lies on this computer. Whoever steals the one key would have the other too.`);
  }
  if ([iAddress, ...rights].includes(platformIAddressOf(network))) throw cant(`${name} belongs to Junction41, or Junction41 could take it.`);
  const fault = authorityFault({ status: state.revoked ? 'revoked' : 'active', identity }, height);
  if (fault === 'revoked') throw cant(`${name} is revoked, so nobody could take anything back with it.`);
  if (fault === 'locked') throw cant(`${name} is locked, so it can't sign now.`);
  return {
    iAddress, name, needsTwoKeys: fault === 'needs_two_keys',
    keys: { iaddress: iAddress, primaryAddresses: state.primaryaddresses, minimumSignatures: state.minimumsignatures, isRevoked: state.revoked, readAt: now() / 1000 },
  };
}

const WHY = {
  OTHER_TEXT: 'What was signed is about another VerusID, or says something else.',
  TEXT_OLD: 'What was signed is too old, or this computer\'s clock is wrong.',
};
const notSigned = (why, name) => refuse('AUTHORITY_NOT_SIGNED', `${WHY[why] ?? `It isn't signed by ${name}.`} Nothing was changed.`);

/** Shows the code, and waits until the phone has signed: {text, signature}. */
async function byPhone(asked, { client, say, columns, sleep, now }) {
  const { width, lines } = terminalQr(asked.deeplink);
  if (width <= columns) for (const line of lines) say(line);
  else say(`  The code for your phone needs a window of ${width} columns, and this one has ${columns}. Make it wider or its letters smaller, and run the command again.`);
  say(`  Scan it with Verus Mobile. On the phone itself you can open this link instead:\n  ${asked.deeplink}\n`);
  say('  Waiting for your phone. To leave it for later: Ctrl-C.');
  const until = Date.parse(asked.expiresAt);
  while (now() < until) {
    await sleep(LOOK_EVERY_MS);
    try {
      const signed = await client.takeAuthority(asked.id);
      if (signed) return signed;
    } catch (e) {
      if (e.code?.startsWith('AUTHORITY_') || (e.statusCode >= 400 && e.statusCode < 500 && e.statusCode !== 429)) throw e;
    } // anything else is a bad connection: the next look asks again
  }
  throw refuse('AUTHORITY_EXPIRED', 'The code has run out before your phone signed. Nothing was changed. Run the command again for a new one.');
}

/** The same text, signed with a wallet at a computer. */
async function byHand(asked, name, { say, ask, network }) {
  say(`  Sign this text with the wallet that has ${name}. With the Verus command line:\n`);
  say(`  verus ${network === 'verustest' ? '-chain=vrsctest ' : ''}signmessage "${name}" "${asked.text}"\n`);
  const typed = String(await ask('  The signature that it gives: ') ?? '').trim();
  if (!typed) throw refuse('AUTHORITY_LATER', 'No signature came. Nothing was changed.');
  return { text: asked.text, signature: typed };
}

/**
 * Lets `typed` sign that it takes the right to revoke and recover `of`, and gives that VerusID once its signature holds. Writes nothing.
 * @param {string} typed - a name or an i-address
 * @param {{iAddress: string}} of - the VerusID on this computer
 * @param {object} o - `client` signed in as `of`, `chain` (access-contract-keycheck.js), `door`, `network`, `say(line)`, `ask(question)`: what is typed, or null where nobody can, and `columns` of the window
 * @returns {Promise<{iAddress: string, name: string, needsTwoKeys: boolean}>}
 */
async function proveAuthority(typed, of, { now = Date.now, sleep = (ms) => new Promise((go) => { setTimeout(go, ms); }), columns = process.stdout.columns ?? 80, ...rest }) {
  const o = { ...rest, now, sleep, columns };
  const { iAddress, name, needsTwoKeys } = await whoTakesBack(typed, of, o);
  const asked = await o.client.askAuthority(iAddress);
  const isAboutThis = () => { try { const is = readAuthorityText(asked.text); return is.of === of.iAddress && is.by === iAddress && is.network === o.network; } catch { return false; } };
  if (!isAboutThis()) throw notSigned('OTHER_TEXT', name); // before anybody signs it
  if (needsTwoKeys) o.say(`  ${name} needs more than one key to sign, and a phone has only one: you couldn't take this VerusID back from a phone, only at a computer with all the keys.`);
  const isByHand = needsTwoKeys || /^c/i.test(String(await o.ask('  Sign with your phone (Enter), or at a computer with a Verus wallet (c)? ') ?? '').trim());
  const { text, signature } = isByHand ? await byHand(asked, name, o) : await byPhone(asked, o);
  const { keys } = await whoTakesBack(iAddress, of, o); // as they are now, after the signature
  const is = authoritySigned({ text, of: of.iAddress, by: iAddress, network: o.network, signature, keys, now: now() / 1000 });
  if (!is.ok) throw notSigned(is.why, name);
  return { iAddress, name, needsTwoKeys };
}

/** For one that buys the Verus node takes the fee at its i-address, and the first money lies at the address of its key. */
async function moneyForIt({ id, client }, { bringMoney }) {
  // Without enough to bring, the write says itself what it lacks, and where.
  const later = await bringMoney({ id, client }).catch((e) => { if (e.code !== 'MONEY_TOO_LITTLE') throw e; });
  if (later) throw refuse('AUTHORITY_LATER', `${later.message} Nothing was changed.`);
}

/**
 * Gives both rights over a VerusID here in one write, once each of the two has signed for it. Never one alone: whoever holds the other key could take it back.
 * @param {{id: string, keys: object, agent: object}} of - `keys` of the door, `agent`: signed in as it
 * @param {{revoke: string, recover: string}} typed - names or i-addresses, mostly one and the same
 * @param {object} o - as for proveAuthority, without `client`. `bringMoney({id, client})`: sees to it that one that buys can pay for a write (bring-over.js)
 * @returns {Promise<{revoker: string, recoverer: string, names: string[], txid: string}>} `txid`: 'already-set' where the chain has it so
 */
async function giveAuthority({ id, keys, agent }, { revoke, recover }, o) {
  const { client } = agent;
  const find = (typed) => whoTakesBack(typed, keys, { now: Date.now, ...o });
  // All that could be wrong is said before anybody signs.
  const revoker = await find(revoke);
  const recoverer = spelled(recover) === spelled(revoke) ? revoker : await find(recover);
  const is = (await o.chain.getIdentityNow(keys.iAddress))?.identity;
  if (!is) throw refuse('AUTHORITY_NOT_CHECKED', `This VerusID isn't shown yet by ${nodeCalled(o.chain)}. Nothing was changed. Try again in a few minutes.`);
  const rights = [['revoke', is.revocationauthority, revoker.iAddress], ['recover', is.recoveryauthority, recoverer.iAddress]];
  const held = rights.find(([, now, next]) => now !== keys.iAddress && now !== next);
  if (held) throw refuse('AUTHORITY_HELD', `Only ${held[1]} can give on the right to ${held[0]} it, with the wallet that has its key. Nothing was changed.`);
  const isSet = rights.every(([, now, next]) => now === next);
  if (!isSet) {
    for (const by of new Set([revoker.iAddress, recoverer.iAddress])) await proveAuthority(by, keys, { ...o, client });
    await waitForStartingMoney({ client, address: keys.address, log: o.say }); // the write pays its fee from it
    if (paysWritesFrom(keys) === keys.iAddress) await moneyForIt({ id, client }, o);
  }
  const txid = isSet ? 'already-set' : await agent.setRevokeRecoverAuthorities(revoker.iAddress, recoverer.iAddress);
  o.door.saveFacts(id, { takenBackBy: { revoker: revoker.iAddress, recoverer: recoverer.iAddress, at: new Date().toISOString(), ...(txid !== 'already-set' && { txid }) } });
  return { revoker: revoker.iAddress, recoverer: recoverer.iAddress, names: [...new Set([revoker.name, recoverer.name])], txid };
}

/** Until then a write that isn't on the chain yet may still get there. */
const ON_ITS_WAY_MS = 3600_000;
/**
 * Notes in keys.json who can take it back, as the chain has it now: `takenBackBy`, gone where that is nobody else.
 * @param {{revocationauthority: string, recoveryauthority: string, identityaddress: string}} is - the VerusID on the chain
 * @returns {object|null} what is noted now
 */
function noteAuthority(door, id, is, now = Date.now) {
  const noted = door.facts(id)?.takenBackBy ?? null;
  const [revoker, recoverer] = [is?.revocationauthority, is?.recoveryauthority];
  if (!revoker || !recoverer) return noted;
  if (noted?.revoker === revoker && noted.recoverer === recoverer) return noted;
  if (noted?.txid && now() - Date.parse(noted.at) < ON_ITS_WAY_MS) return noted;
  const next = [revoker, recoverer].includes(is.identityaddress) ? null : { revoker, recoverer, at: new Date(now()).toISOString() };
  if (next || noted) door.saveFacts(id, { takenBackBy: next ?? undefined });
  return next;
}

module.exports = { giveAuthority, noteAuthority, proveAuthority, spelled, whoTakesBack };
