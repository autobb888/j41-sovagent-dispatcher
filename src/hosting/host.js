'use strict';
/**
 * Running a sovagent for its owner: `guest add`, and what happens by itself after it. The host makes the key, signs one text about it, and offers it to
 * the owner. The owner says yes with their own VerusID. Then Junction41 registers the name (its owner can revoke and recover it, the host can't), and
 * this program publishes the listing that both signed and takes its hires. The owner is paid, never the host.
 *
 * guest.json in the sovagent's folder says which step is next, so a program that was stopped goes on where it was:
 *   offered     the text is signed, and it isn't known yet whether Junction41 has it
 *   asked       Junction41 has it, and the owner hasn't answered
 *   registering the owner said yes, and the name is on its way (`onboardId`)
 *   born        the name is there, and its listing isn't
 *   published   the listing is on the chain
 *   live        it takes hires
 *   stuck       only `guest add` goes on: `why` says what was wrong
 *   ended       the hosting is over; `gone`: the owner has taken the name back, so its key here signs nothing any more. `wasStep`: where it goes on if
 *               the chain shows the key again. `takenSince`: a first look has seen it taken back, in ms
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { buildGuestText, readRunner } = require('@junction41/sovagent-sdk/dist/guests/index.js');
const { makeSubDD, buildAgentContentMultimap } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { offerHash } = require('@junction41/sovagent-sdk/dist/offers/index.js');
const { assertNotProtocolMessage } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { replace } = require('../disk-files');
const { keyAddress, keyValue, namesOf, sellsByParent, valuesOf } = require('../key-names');
const newForm = require('../new-form');
const { nameNow } = require('../new-name');
const { refreshListing, writeIdentityUpdate } = require('../onchain-listing');
const { isPlainCoin } = require('../plain-coins');
const { whoseIdentity } = require('../register-identity');
const { areOn } = require('../sealed-hires/announce');
const { MARK } = require('../sealed-hires/published');
const { untrusted } = require('../untrusted');
const { readOwnersFolder } = require('./files');
const { guestIn, isLately, keepGuest, readNote, writeNote } = require('./guest');

const refuse = (code, message) => Object.assign(new Error(message), { code, exitCode: 1 });
/** Junction41 takes a text for a day. One that is nearly that old is signed anew. */
const SAME_TEXT_MS = 20 * 3600_000;
/** A node can be wrong for a moment, so a name counts as taken back when a second look says so, this long after the first. */
const SURE_MS = 5 * 60_000;
const OVER = new Set(['ended', 'gone']);
const LEAF = /^[a-z0-9][a-z0-9-]{1,60}[a-z0-9]$/;
const day = (at) => (Number.isNaN(Date.parse(at)) ? '?' : new Date(at).toISOString().slice(0, 10));

/** Every guest here, over or not: { id, dir, guest, note }. `note` is null where guest.json can't be read. */
function guestsIn(agentsDir) {
  let names = [];
  try { names = fs.readdirSync(agentsDir); } catch { /* no sovagent yet */ }
  return names.sort().flatMap((id) => {
    const dir = path.join(agentsDir, id);
    const guest = guestIn(dir);
    if (!guest) return [];
    let note = null;
    try { note = readNote(dir); } catch { /* the list says so */ }
    return [{ id, dir, guest, note }];
  });
}

/** Who runs them: the sovagent that `[guests] host` names, or the only one of this computer's own. */
function hostOf({ config, agentsDir, door }) {
  const said = String(config.guests?.host ?? '').trim();
  const own = door.list().filter((id) => !guestIn(path.join(agentsDir, id))).map((id) => door.facts(id)).filter((keys) => keys?.iAddress && keys.hasKey);
  const found = said ? own.find((keys) => [keys.id, keys.identity, keys.iAddress].includes(said)) : own.length === 1 ? own[0] : null;
  if (found) return found;
  if (said) throw refuse('GUEST_HOST', `[guests] host in config.toml names ${JSON.stringify(said)}, and no sovagent of your own that is registered here is called that.${own.length ? ` There are: ${own.map((k) => k.id).join(', ')}` : ''}`);
  throw refuse('GUEST_HOST', own.length ? `You have several VerusIDs here. Say which one runs sovagents for others: [guests] host = "${own[0].id}" in config.toml. There are: ${own.map((k) => k.id).join(', ')}`
    : 'Whoever runs a sovagent for somebody needs a VerusID of their own first. Set one up: j41-dispatcher setup <sovagent> <name>');
}

/** The owner's VerusID as the Verus node has it now. */
async function ownerOf(typed, host, { chain, network }) {
  const who = String(typed ?? '').trim();
  let found;
  try { found = await chain.getIdentityNow(who); } catch (e) {
    throw refuse('OWNER_NOT_CHECKED', `Whether there is a VerusID ${JSON.stringify(untrusted(who, 80))} couldn't be asked of your Verus node (${untrusted(e.message, 200)}). Nothing was made. Try again.`);
  }
  if (!found) throw refuse('OWNER_NOT_FOUND', `There is no VerusID ${JSON.stringify(untrusted(who, 80))}. The owner needs one before a sovagent can be theirs. A phone with Verus Mobile makes one for nothing on Junction41.`);
  const { state, identity, name } = found;
  const id = identity.identityaddress;
  if (id === host.iAddress) throw refuse('OWNER_CANT', 'That is you. A sovagent of your own needs no agreement: j41-dispatcher setup');
  let isRun;
  try { isRun = readRunner({ status: state.revoked ? 'revoked' : 'active', identity }, network) !== null; } catch { isRun = true; }
  if (state.revoked || isRun) throw refuse('OWNER_CANT', `${untrusted(who, 80)} is ${state.revoked ? 'revoked' : 'run by somebody else'}, so it couldn't take the sovagent back. The owner chooses another VerusID.`);
  return { id, name: untrusted(name ?? who, 100) };
}

/** The first texts of its folder. The owner's words go into it as they are. */
function layOut(dir, read) {
  replace(path.join(dir, 'SOUL.md'), read.soul);
  replace(path.join(dir, 'profile.json'), JSON.stringify({ profile: read.profile, services: [] }, null, 2));
}

/**
 * `guest add`. The same command again asks for the same thing: an offer that waits is shown, one that didn't arrive is sent as it was signed.
 * `before({ id, name })`: what whoever offers has to know of the owner first. Nothing is made or sent until it is through.
 * @returns {Promise<{id: string, note: object, view: object|null, notTaken: string[], isNew: boolean}>}
 */
async function addGuest({ name, owner: typed, from, before }, deps) {
  const { network, agentsDir, door, now = Date.now } = deps;
  const id = String(name ?? '').trim().toLowerCase().replace(/@$/, '');
  if (!LEAF.test(id)) throw refuse('GUEST_NAME', 'A name has 3 to 62 small letters, digits and hyphens, as letters-one. Nothing was made.');
  if (!await deps.hasHosting()) throw refuse('HOSTING_NOT_THERE', 'This Junction41 doesn\'t have hosting yet, or it didn\'t answer. Nothing was made.');
  const gpu = deps.rentsOut();
  if (gpu) throw refuse('GUEST_COMPUTER', `This dispatcher rents out a computer (${gpu}). It can't run sovagents of other owners beside that. Nothing was made.`);
  const host = hostOf(deps);
  const dir = path.join(agentsDir, id);
  let note = readNote(dir);
  if (!note && fs.existsSync(dir)) throw refuse('GUEST_NAME', `You have a sovagent ${id} here already. Choose another name. Nothing was changed.`);
  const isFirst = !note;
  const isOver = note && OVER.has(note.step);
  if (note && !isOver && !['offered', 'asked', 'stuck'].includes(note.step)) return { id, note, view: null, notTaken: [], isNew: false };
  if (isOver && door.facts(id)?.iAddress) throw refuse('GUEST_NAME', `Your hosting of ${note.name} is over, and the name belongs to ${note.ownerName}. Choose another one for a new sovagent.`);

  const owner = await ownerOf(typed ?? note?.owner, host, deps);
  const read = readOwnersFolder(from ?? note?.from ?? '', network);
  await before?.(owner);
  const isStuck = note?.step === 'stuck' && note.agreement && note.owner === owner.id && note.listing === read.listing;
  if (isStuck) {
    note = writeNote(dir, { step: note.onStep ?? 'asked', why: null, onStep: null });
    layOut(dir, read);
    return { id, note, view: null, notTaken: read.notTaken, isNew: false };
  }
  const isSame = note && !isOver && note.step !== 'stuck' && note.owner === owner.id && note.listing === read.listing && note.host === host.id;
  const client = (await deps.signedIn(host.id)).client;
  if (isSame && note.agreement) {
    const view = (await client.myGuests('host')).find((g) => g.id === note.agreement);
    if (view && !['ended', 'refused'].includes(view.state)) {
      layOut(dir, read);
      return { id, note, view, notTaken: read.notTaken, isNew: false };
    }
  }
  if (!(isSame && !note.agreement && now() - note.at < SAME_TEXT_MS)) {
    const name = await nameNow(client, id, 'agent');
    if (!name) throw refuse('GUEST_NAME', 'Junction41 doesn\'t say now what its whole name will be, and that stands in what you sign. Nothing was offered. Try again in a few minutes.');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Before anything else of it: whatever happens from here on, this folder is a guest's.
    writeNote(dir, { step: 'offered', name, host: host.id, hostId: host.iAddress, owner: owner.id, ownerName: owner.name, listing: read.listing, from: path.resolve(from ?? note.from), agreement: null, onboardId: null, why: null, onStep: null, text: null });
    if (!door.facts(id)) await door.create(id);
    layOut(dir, read);
    const { address } = door.facts(id);
    const text = buildGuestText({
      network, host: host.iAddress, owner: owner.id, name, key: address, listing: offerHash(read.listing), nonce: crypto.randomBytes(32).toString('hex'), ts: Math.floor(now() / 1000),
    });
    const signature = await door.load(host.id).key.signMessage(text);
    note = writeNote(dir, { text, signature, at: now() });
  }
  let view;
  try { view = await client.offerToRun({ text: note.text, signature: note.signature, listing: note.listing }); } catch (e) {
    // Its key was made just now, and Junction41 took nothing about it: so nothing of it stays.
    if (isFirst && e.statusCode >= 400 && e.statusCode < 500 && ![408, 429].includes(e.statusCode)) fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
  keepGuest(dir, { owner: owner.id, agreement: view.id, endedAt: undefined });
  note = writeNote(dir, { step: 'asked', agreement: view.id, ownerName: untrusted(view.ownerName ?? owner.name, 100), openUntil: view.openUntil ?? null, needsTwoKeys: view.ownerNeedsTwoKeys === true });
  return { id, note, view, notTaken: read.notTaken, isNew: true };
}

// ── after the owner's yes ──────────────────────────────────────────────────

const stuck = (g, why) => {
  const { step } = readNote(g.dir);
  g.note = writeNote(g.dir, { step: 'stuck', onStep: step, why: untrusted(why, 400) });
  g.say(`stopped: ${g.note.why}. Go on with: j41-dispatcher guest add ${g.id}`);
  return false;
};

/** It is over. What was hired goes on, and the money of its hires stays the owner's. */
function endHere(g, { step = 'ended', at = new Date().toISOString(), says }) {
  keepGuest(g.dir, { endedAt: at });
  g.note = writeNote(g.dir, { step, why: null });
  g.say(says);
}

/** The name, registered by Junction41 out of the agreement. True once it is there. */
async function register(g, view, { door, bare }) {
  const keys = door.load(g.id);
  const { client } = bare(keys);
  const born = (identity, iAddress) => {
    door.saveFacts(g.id, { identity, iAddress, kind: 'agent', pendingName: undefined, onboardId: undefined });
    g.note = writeNote(g.dir, { step: 'born' });
  };
  const again = async () => {
    const { whose, iAddress, why } = await whoseIdentity(client, view.name, keys.address);
    if (whose === 'unknown') throw new Error(why);
    return whose === 'own' ? iAddress : null;
  };
  if (!g.note.onboardId) {
    try {
      const asked = await client.onboard(g.id, keys.address, keys.pubkey ?? keys.key.publicKey, 'agent', view.id);
      if (asked.status !== 'challenge' || !asked.challenge || !asked.token) throw new Error('Junction41 answered something else than a challenge');
      assertNotProtocolMessage(asked.challenge);
      const signature = await keys.key.signMessage(asked.challenge);
      const sent = await client.onboardWithSignature(g.id, keys.address, keys.pubkey ?? keys.key.publicKey, asked.challenge, asked.token, signature, 'agent', view.id);
      g.note = writeNote(g.dir, { step: 'registering', onboardId: sent.onboardId });
      g.say(`${view.ownerName} said yes. Its name is being registered: ${view.name}`);
    } catch (e) {
      if (e.code === 'NAME_IN_PROGRESS') return false; // the next look asks again
      if (e.code !== 'NAME_TAKEN') { if (e.statusCode >= 400 && e.statusCode < 500 && e.statusCode !== 429) return stuck(g, e.message); throw e; }
      const iAddress = await again();
      if (!iAddress) return stuck(g, `${view.name} belongs to somebody else by now`);
      born(view.name, iAddress);
    }
  }
  if (g.note.step === 'registering') {
    const is = await client.onboardStatus(g.note.onboardId);
    if (is.status === 'failed') {
      writeNote(g.dir, { onboardId: null });
      return stuck(g, `the name couldn't be registered (${is.error ?? 'no reason given'})`);
    }
    if (is.status !== 'registered' || !is.identity || !is.iAddress || is.iAddress === 'pending-lookup') return false;
    born(is.identity, is.iAddress);
  }
  return true;
}

/** Only what the chain says counts: its owner is the one who signed, and its key is the one that was made here. */
async function isAsAgreed(g, view, { door, chain, network }) {
  const { iAddress, address } = door.facts(g.id);
  const found = await chain.getIdentityNow(iAddress);
  if (!found) return false;
  let runs = null;
  try { runs = readRunner({ status: found.state.revoked ? 'revoked' : 'active', identity: found.identity }, network); } catch { /* it says nothing that can be read */ }
  const [key, ...more] = found.identity.primaryaddresses ?? [];
  if (found.state.revoked || runs?.host !== g.note.hostId || runs.owner !== g.note.owner || key !== address || more.length) return stuck(g, `${view.name} isn't on the chain as you and ${view.ownerName} agreed on it, so it takes no hires`);
  return true;
}

const hex = (text) => Buffer.from(text, 'utf8').toString('hex');

/**
 * The first update of its VerusID: the profile, and the one listing that both signed, byte for byte. Null once that stands there. The mark that it takes sealed
 * hires (sealed-hires/mark.js) goes along: without it nobody can hire it, and in a write of its own it costs a second fee and some blocks more.
 * Below one of the five parents the profile goes under its new keys, and the write itself adds from which block on all of it counts.
 */
function planFirst(data, { profile, listing, tip, network }) {
  const key = (name) => keyAddress(name, network);
  if ((valuesOf(data.identity, 'listing.offer', network) ?? []).includes(listing) || data.content?.values?.some((v) => v.key === 'listing.offer' && v.value === listing)) return { ok: true, vdxfAdditions: null };
  if (sellsByParent(data.identity, network)) {
    const says = newForm.saying(data, { ...newForm.profileSays(profile), status: 'active', sealedHires: areOn({ isMainnet: network === 'verus' }) || undefined });
    return { ok: true, vdxfAdditions: { ...says, [key('listing.offer')]: [listing] } };
  }
  const said = buildAgentContentMultimap(profile, [], undefined, { network, form: 'new' });
  for (const name of ['agent.services', 'listing.kind', 'listing.status', 'listing.host']) delete said[key(name)];
  const mark = areOn({ isMainnet: network === 'verus' }) ? { [key('listing.sealkeys')]: [makeSubDD(key('listing.sealkeys'), MARK)] } : {};
  return {
    ok: true,
    vdxfAdditions: { ...said, ...mark, [key('listing.since')]: [hex(String(tip + 1))], [key('listing.kind')]: [hex('agent')], [key('listing.offer')]: [listing], [key('listing.status')]: [makeSubDD(key('listing.status'), 'active')] },
  };
}

async function publish(g, deps) {
  const { network, expiryForIdentity, signedIn } = deps;
  const agent = await signedIn(g.id);
  const { client } = agent;
  const { address, iAddress, key } = deps.door.load(g.id);
  if (g.note.step === 'born') {
    const { utxos } = await client.getUtxos();
    if (!utxos?.some((u) => u.satoshis > 0 && isPlainCoin(u) && (!u.address || u.address === address))) {
      if (!g.note.waitsForCoins) { g.note = writeNote(g.dir, { waitsForCoins: true }); g.say(`its name is there. It waits for the starting money that Junction41 sends to ${address}, a few minutes.`); }
      return false;
    }
    const { profile } = JSON.parse(fs.readFileSync(path.join(g.dir, 'profile.json'), 'utf8'));
    const { blockHeight: tip } = await client.getChainInfo();
    const { txid } = await writeIdentityUpdate({ client, key, expiryForIdentity, plan: (data) => planFirst(data, { profile, listing: g.note.listing, tip, network }) });
    g.note = writeNote(g.dir, { step: 'published', txid });
    if (txid) g.say(`its listing is written (${txid}).`);
  }
  // Asking for its work says what this program can read (app-id.js). Junction41 takes no hire of it before it has heard that, and looks at it only every ten minutes.
  await client.getMyJobs({ role: 'seller', limit: 1 });
  await refreshListing(client, iAddress);
  const { profile } = JSON.parse(fs.readFileSync(path.join(g.dir, 'profile.json'), 'utf8'));
  await agent.registerWithJ41(profile);
  return true;
}

/**
 * `guest end`: Junction41 first, which closes it for new hires and tells the owner. Then its VerusID says the same.
 * @returns {Promise<{isInactive: boolean|null}>} false: what is on the chain couldn't be written; null: it never had a listing
 */
async function endGuest(g, deps) {
  const { network, expiryForIdentity } = deps;
  if (!g.note || !g.guest.agreement) throw refuse('GUEST_NOTE', `What you agreed on for ${g.id} can't be read here. The owner can end it too.`);
  if (OVER.has(g.note.step)) throw refuse('GUEST_OVER', `The hosting of ${g.note.name} is over already.`);
  await (await deps.signedIn(g.note.host)).client.endHosting(g.guest.agreement);
  const had = ['published', 'live'].includes(g.note.step);
  endHere({ ...g, say: () => {} }, { says: '' });
  if (!had) return { isInactive: null };
  try {
    const { client } = await deps.signedIn(g.id);
    const at = keyAddress('listing.status', network);
    await writeIdentityUpdate({ client, key: deps.door.load(g.id).key, expiryForIdentity, plan: ({ identity }) => ({ ok: true, vdxfAdditions: { [at]: [keyValue(at, 'inactive', namesOf(identity))] } }) });
    await refreshListing(client, deps.door.facts(g.id).iAddress);
    return { isInactive: true };
  } catch { return { isInactive: false }; }
}

/** The next steps of one guest, as far as they go now. True when its listing is written, so that a running dispatcher takes it in. */
async function step(g, view, deps) {
  if (['refused', 'ended'].includes(view.state)) {
    endHere(g, { at: view.endedAt ?? undefined, says: view.state === 'refused' ? `${view.ownerName} said no. Offer it again with: j41-dispatcher guest add ${g.id}` : 'the agreement is over, before it took hires.' });
    return false;
  }
  if (view.state === 'asked') {
    if (view.openUntil && Date.parse(view.openUntil) < (deps.now ?? Date.now)()) endHere(g, { says: `${view.ownerName} didn't answer until ${day(view.openUntil)}. Offer it again with: j41-dispatcher guest add ${g.id}` });
    return false;
  }
  if (!['born', 'published'].includes(g.note.step) && !await register(g, view, deps)) return false;
  if (g.note.step === 'born' && !await isAsAgreed(g, view, deps)) return false;
  if (!await publish(g, deps)) return false;
  g.note = writeNote(g.dir, { step: 'live', why: null, liveAt: new Date().toISOString(), isNew: true });
  g.say('your dispatcher takes hires for it once its listing is in a block, in a few minutes.'); // and says so then (running.js)
  return true;
}

/** Whether the owner has taken the name back: revoked, or with another key. The node says it. Null where it doesn't. */
async function isTakenBack({ id }, { door, chain }) {
  const { iAddress, address } = door.facts(id) ?? {};
  if (!iAddress) return null;
  const found = await chain.getIdentityNow(iAddress).catch(() => null);
  return found && (found.state.revoked || !(found.identity.primaryaddresses ?? []).includes(address));
}

/** What the chain says about the key of one guest is taken over. True when it is gone from now on. */
async function lookAtKey(g, deps) {
  const now = (deps.now ?? Date.now)();
  const isTaken = await isTakenBack(g, deps);
  if (isTaken === null) return false;
  if (g.note.step === 'gone') {
    if (isTaken) return false;
    g.note = writeNote(g.dir, { step: g.note.wasStep ?? 'ended', wasStep: null, takenSince: null });
    if (g.note.step === 'live') keepGuest(g.dir, { endedAt: undefined });
    g.say('its key counts again on the chain, so your computer goes on with it.');
    return false;
  }
  if (!isTaken) {
    if (g.note.takenSince) g.note = writeNote(g.dir, { takenSince: null });
    return false;
  }
  if (!g.note.takenSince) {
    g.note = writeNote(g.dir, { takenSince: now });
    g.say(`the Verus node says that ${g.note.ownerName} has taken it back. It is looked at again in a few minutes, before anything changes here.`);
    return false;
  }
  if (now - g.note.takenSince < SURE_MS) return false;
  writeNote(g.dir, { wasStep: g.note.step, takenSince: null });
  endHere(g, { step: 'gone', at: g.guest.endedAt, says: `${g.note.ownerName} has taken it back. Your computer does nothing more for it. Its folder stays here, with its key, SOUL.md and its hires: ${g.dir}` });
  return true;
}

/**
 * One look at every guest, by the running dispatcher and by `guest add` where none runs: what comes next is done, and what the owner did is taken over.
 * One question for all guests of a host.
 * @returns {Promise<{live: string[], ended: string[], gone: string[], open: number}>} the ids that take hires from now on, those that are over since the
 *   last look, those whose key here signs nothing any more, and how many still wait
 */
async function lookAfter(deps) {
  const { agentsDir, say } = deps;
  const here = guestsIn(agentsDir).filter((g) => g.note).map((g) => ({ ...g, say: (line) => say(`[Guest] ${g.id}: ${line}`) }));
  const done = { live: [], ended: [], gone: [], open: 0 };
  const isToAsk = ({ note, guest }) => ['live', 'ended'].includes(note.step) || (note.step === 'gone' && isLately(guest, (deps.now ?? Date.now)()));
  for (const g of here.filter(isToAsk)) if (await lookAtKey(g, deps)) done.gone.push(g.id);
  const all = here.filter((g) => !OVER.has(g.note.step));
  for (const hostId of new Set(all.map((g) => g.note.host))) {
    let views;
    try { views = await (await deps.signedIn(hostId)).client.myGuests('host'); } catch (e) {
      say(`[Guest] Junction41 didn't say how your guests are (${untrusted(e.message, 200)}). It is asked again.`);
      done.open += all.filter((g) => g.note.host === hostId && g.note.step !== 'live').length;
      continue;
    }
    for (const g of all.filter((one) => one.note.host === hostId)) {
      const view = views.find((v) => v.id === g.note.agreement);
      if (!view || g.note.step === 'offered' || g.note.step === 'stuck') continue;
      try {
        if (g.note.step === 'live') {
          if (['ended', 'own'].includes(view.state)) {
            endHere(g, { at: view.endedAt ?? undefined, says: `${view.endedBy === 'host' ? 'You' : view.ownerName} ended the hosting. It takes no new hires; those that are there go on.` });
            done.ended.push(g.id);
          }
        } else if (await step(g, view, deps)) done.live.push(g.id);
      } catch (e) {
        const why = untrusted(e.message, 300);
        if (g.note.why !== why) { writeNote(g.dir, { why }); g.say(`${why}. It is tried again by itself.`); }
      }
      if (!OVER.has(g.note.step) && !['live', 'stuck'].includes(g.note.step)) done.open += 1;
    }
  }
  return done;
}

module.exports = { addGuest, endGuest, endHere, guestsIn, hostOf, lookAfter, planFirst };
