'use strict';
/**
 * The same name for several kinds of seller, asked for at once: alice.sovagent@, alice.sovdata@ and so on. Junction41 counts them as one of its free names of
 * the day. They have one key, and so one wallet, and each is a seller of its own, with a folder of its own here. One that can't be had is said, and
 * the others go on.
 *
 * What was asked for stands in the keys.json of the first one (`moreNames`) until its folder is there: Junction41 finishes a registration also when nobody
 * waits for it any more.
 */
const { kindByName, LISTING_KINDS, leafFromIdentity, parseListingKind } = require('./listing-kind');
const { parentsNow } = require('./new-name');
const { isThere, moreOf, signFor } = require('./register-identity');
const { untrusted } = require('./untrusted');

/** They get into the same block as the first one, mostly. How long that is waited for here, before the first one goes on without them. */
const AGAIN_MS = 10_000;
const TIMES = 18;

/** The kinds that somebody named for `--also`, without the one that the name is for anyway. Throws for a word that is no kind. */
function kindsBeside(typed, kind) {
  const words = [...new Set(String(typed ?? '').split(',').map((word) => word.trim().toLowerCase()).filter(Boolean))];
  const kinds = words.length === 1 && words[0] === 'all' ? LISTING_KINDS : words.map((word) => parseListingKind(word));
  if (kinds.includes(null)) throw new Error(`--also takes the kinds that the same name is for too, with commas between them: ${LISTING_KINDS.join(', ')}. Or all. Nothing was registered.`);
  return kinds.filter((one) => one !== kind);
}

/** Those of `kinds` that have a parent of their own beside that of `kind`, and a line for each of the others. Below one parent a name sells one kind. */
function sortOut(kind, kinds, parents) {
  const [can, lines, taken] = [[], [], new Set([parents[kind]])];
  for (const one of kinds) {
    const parent = parents[one];
    if (!parent) lines.push(`Junction41 doesn't say now where names for ${one} stand, so none is asked for.`);
    else if (taken.has(parent)) lines.push(`Names for ${one} still stand below ${parent}, and there one name sells one kind. So none is asked for.`);
    else { can.push(one); taken.add(parent); }
  }
  return { can, lines };
}

/** The other kinds that the same name can be had for now, for whoever is asked. */
const othersOf = (kind, parents) => sortOut(kind, LISTING_KINDS.filter((one) => one !== kind), parents).can;

/** What `--also` comes to now, before anything is registered: the kinds to ask for. `say` hears about the others. */
async function alsoNow({ client, typed, kind, say }) {
  const kinds = kindsBeside(typed, kind);
  if (!kinds.length) return [];
  const { can, lines } = sortOut(kind, kinds, await parentsNow(client));
  for (const line of lines) say(`  ${line}`);
  return can;
}

/** The folder of a name beside the one of `id`: alice-data, or the first of alice-data-2 and so on that isn't there yet. */
function freeFolder(door, id, kind) {
  const there = new Set(door.list());
  for (let n = 1; ; n += 1) {
    const name = `${id}-${kind}${n === 1 ? '' : `-${n}`}`;
    if (!there.has(name)) return name;
  }
}

/** The folder here that has this name already, or null. */
const folderOf = (door, iAddress) => door.list().find((id) => door.facts(id)?.iAddress === iAddress) ?? null;

/** What to do with a name that has come. */
const nextOf = (folder, { kind, identity }) => `${identity} is yours too, in the folder ${folder}. To sell with it: j41-dispatcher setup ${folder} ${leafFromIdentity(identity)}${kind === 'agent' ? '' : ` --kind ${kind}`}`;

/** Looks once at each name that was asked for. One that is there gets its folder. Gives how many are still on their way. */
async function lookOnce({ client, door, id, say }) {
  const waiting = [];
  for (const one of door.facts(id)?.moreNames ?? []) {
    let is;
    try { is = await client.onboardStatus(one.onboardId); } catch (e) {
      if (e.statusCode === 404) say(`  Junction41 doesn't know the registration of ${one.identity} any more. Ask for it again: j41-dispatcher setup ${id} ${leafFromIdentity(one.identity)} --also ${one.kind}`);
      else waiting.push(one);
      continue;
    }
    // The number stands for the name that was asked for, or it says nothing about it.
    if (isThere(is) && is.identity === one.identity && kindByName(is.identity) === one.kind) {
      const folder = folderOf(door, is.iAddress) ?? (await door.share(freeFolder(door, id, one.kind), id, { identity: is.identity, iAddress: is.iAddress, kind: one.kind })).id;
      say(`  ${nextOf(folder, one)}`);
    } else if (is.status === 'failed') say(`  ${one.identity} couldn't be registered: ${untrusted(is.error ?? 'no reason given', 300)}`);
    else waiting.push(one);
  }
  door.saveFacts(id, { moreNames: waiting.length ? waiting : undefined });
  return waiting.length;
}

/** Waits some minutes for the names that were asked for with the first one, and then says how they come in later. */
async function bringIn(o) {
  const { door, id, say, times = TIMES } = o;
  if (!door.facts(id)?.moreNames?.length) return;
  for (let tries = 1; await lookOnce(o); tries += 1) {
    if (tries >= times) {
      const names = door.facts(id).moreNames.map((one) => one.identity).join(', ');
      say(`  Still on ${names.includes(',') ? 'their' : 'its'} way: ${names}. That goes on by itself. Later: j41-dispatcher recover ${id}`);
      return;
    }
    await new Promise((resolve) => { setTimeout(resolve, AGAIN_MS); });
  }
}

/** For a name that is registered: asks for the same one for the other kinds in `also`, as far as they aren't here or on their way. */
async function askForMore({ client, key, door, id, also, say }) {
  const { identity, moreNames = [] } = door.facts(id);
  const here = door.list().map((one) => door.facts(one)).filter((one) => one?.address === key.address && one.iAddress);
  const name = leafFromIdentity(identity).toLowerCase(); // the same key can have names with another first part
  const missing = also.filter((kind) => ![...moreNames, ...here].some((one) => kindByName(one.identity) === kind && leafFromIdentity(one.identity).toLowerCase() === name));
  if (!missing.length) return;
  let sent;
  try { ({ sent } = await signFor({ client, key, name: leafFromIdentity(identity), kinds: missing })); } catch (e) {
    const names = e.details?.names;
    if (e.code !== 'NO_NAME_FREE' || !Array.isArray(names)) throw e;
    moreOf(names, null, say);
    return;
  }
  door.saveFacts(id, { moreNames: [...moreNames, ...moreOf(sent.names, null, say)] });
}

module.exports = { alsoNow, askForMore, bringIn, kindsBeside, othersOf, sortOut };
