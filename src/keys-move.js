'use strict';
/**
 * `j41-dispatcher keys move`: the listings of a sovagent move to offers, one value for each on its identity, and its other keys get their
 * new names. From then on Junction41 reads this seller by their offers alone (src/offers.js). Every other value stays as it is, byte for
 * byte (src/identity-update.js checks it before anything is signed), and so does everything that isn't ours.
 *
 *   listing.since   the block from which offers count: the next one. In front of it nothing of the old listings counts any more
 *   listing.kind    what is sold
 *   listing.offer   one value for each listing: those on the identity, and those that only Junction41 had, models and computers
 *   listing.status  last. What doesn't fit into one update goes into the next, and until all is there the sovagent takes no hires
 *
 * What is to stand there in the end is on the disk before anything leaves (keys-move.json in the sovagent's folder), with each signed
 * transaction. So a run that was cut off is finished by the next one: it looks at what the chain has, and writes what is missing. Two
 * transactions can't both count where one was made: they spend the same output of the identity.
 *
 * The same way a seller with a long history gets a new `listing.since` with everything that counts (`renew`): Junction41 adds up 200 updates.
 */
const fs = require('node:fs');
const path = require('node:path');
const { Transaction, networks } = require('./verus-utxo-lib');
const { formOf, fullKeyName } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { addUp, readOffer, readSince } = require('@junction41/sovagent-sdk/dist/offers/index.js');
const { MAX_IDENTITY_BYTES, renameKeys } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { summarizeUtxos } = require('./fee-tank');
const { keepPolicyBefore } = require('./hire-terms');
const { decodeIdentityScriptHex, identityInTx, openValue, sizeWith, verifyIdentityWrite, MULTIMAPREMOVE_KEY } = require('./identity-update');
const { isRepeated, keyAddress, keyValue, labelOf, namesOf, newPlaceOf, valuesOf } = require('./key-names');
const { myServices } = require('./my-services');
const { printableText } = require('./hire');
const offers = require('./offers');
const { leftInWords } = require('./plain-coins');
const { keptWords } = require('./kept-coins');
const { buildWith, orThatTheyWait, waitingSats } = require('./coins-wait');
const { keepWrite, sendUpdate, whatWaits } = require('./last-write');
const { parseListingKind } = require('./listing-kind');
const { kindSaid, readOnChainServices, serviceStatusOf, valueText } = require('./onchain-listing');

const WAIT_MS = 20 * 60 * 1000;
const LOOK_EVERY_MS = 15 * 1000;
/** So many updates after `listing.since` a dispatcher begins anew. Junction41 adds up 200. */
const RENEW_AT = 150;

const noteOf = (agentDir) => path.join(agentDir, 'keys-move.json');
/**
 * How far a move has come, or null: { goal, since, isBegun, isClosed, isRenewal, sent }. `goal` is what is to stand there in the end; one that
 * 2.42 began has none, only its transaction. `since`: the block in our `listing.since`, once that is on the chain. `isClosed`: the
 * sovagent takes no hires until the rest is there. `sent`: the transaction that was signed last.
 */
function readNote(agentDir) {
  try {
    const note = JSON.parse(fs.readFileSync(noteOf(agentDir), 'utf8'));
    return note.goal ? note : { goal: null, sent: note };
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new Error(`${noteOf(agentDir)} can't be read (${e.message}). It says how far a move has come. Look at the identity, then delete the file.`);
  }
}
const writeNote = (agentDir, note) => require('./disk-files').replace(noteOf(agentDir), JSON.stringify(note, null, 2));
const dropNote = (agentDir) => fs.rmSync(noteOf(agentDir), { force: true });

/** What the chain says of a move: the note as it is now, or null when somebody else wrote on the identity before anything of it was there. */
function standing(note, { data: { content }, at }) {
  const { sent } = note;
  const isThere = sent && (at === sent.txid || content?.since === sent.since);
  if (isThere && content?.since === sent.since) {
    const next = { ...note, isBegun: true, isClosed: at === sent.txid ? !sent.isLast : note.isClosed || !sent.isLast, sent: null };
    // Its block can be below the number, when another block was replaced. Then none of the offers would ever count, and it is written anew.
    return { ...next, since: content.since > content.block ? null : content.since };
  }
  if (note.isBegun) return note.since === null || content?.since === note.since ? { ...note, sent: null } : null;
  return sent ? null : note;
}

/** The identity as Junction41 gives it, and `held`: what stands in the output itself, which is what a move is made from. */
async function readIdentity(client) {
  const raw = await client.getIdentityRaw();
  const data = (raw && raw.data) || raw;
  if (!data?.identity || !data.prevOutput?.txid) throw new Error('Junction41 gave no identity for it');
  return { data, held: decodeIdentityScriptHex(data.prevOutput.scriptHex).toJson(), at: data.prevOutput.txid };
}

/** A value as Junction41 shows it: a labelled one as an object, any other as its bytes. */
const shown = (hex) => { if (typeof hex !== 'string') return hex; const { value, dd } = openValue(hex); return dd ? value.toJson() : hex; };
const nameOf = (key, network) => fullKeyName(key, network) || key;
const hexOfText = (text) => Buffer.from(text, 'utf8').toString('hex');
const shownText = (value) => { const text = valueText(value) ?? String(value); return JSON.stringify(text.length > 100 ? `${text.slice(0, 100)}…` : text); };

/** The seller's own terms: the JSON that they are, without a line break or another sign that a terminal obeys. */
const shownTerms = (value) => { try { return printableText(JSON.stringify(JSON.parse(valueText(value))), 200); } catch { return shownText(value); } };

// ── what is to stand there ─────────────────────────────────────────────────

/**
 * What every update of this identity writes again, with our keys under their new names: { content, renamed: [[name, newName, value]], both, kept, ends }.
 * `ends`: what of the seller's own terms goes, [[name, value]]. Left out are the listings of before, what older setups wrote unasked, what adds
 * up (it stays in the history), and what the move itself writes.
 */
function whatStays(held, network) {
  const cmm = held.contentmultimap || {};
  const gone = new Set(offers.REPLACED.map((name) => keyAddress(name, network)));
  const status = keyAddress('listing.status', network);
  const own = new Set([status, ...['listing.since', 'listing.kind', 'listing.offer'].map((name) => keyAddress(name, network))]);
  const mine = {};
  const said = { renamed: [], both: [], kept: [], foreign: {}, ends: [] };
  for (const [key, values] of Object.entries(cmm)) {
    const place = newPlaceOf(key, network);
    const to = place?.address || key;
    if (gone.has(to) && to !== keyAddress('agent.services', network)) said.ends.push([nameOf(key, network), values.map(shown).at(-1)]);
    if (key === MULTIMAPREMOVE_KEY || !isRepeated(key, network) || gone.has(to)) continue;
    if (!labelOf(key, network)) { said.foreign[key] = values; said.kept.push(key); continue; }
    if (place && Object.hasOwn(cmm, to)) { said.both.push([nameOf(key, network), nameOf(to, network)]); continue; } // the new name's counts
    // A labelled value as an object, or its label would keep the old name.
    const now = values.map(shown);
    if (!own.has(to)) mine[key] = now;
    if (place) said.renamed.push([nameOf(key, network), nameOf(to, network), now.at(-1)]);
    else if (!own.has(to) || to === status) said.kept.push(nameOf(key, network));
  }
  return { ...said, content: { ...renameKeys(mine, { network, form: 'new' }), ...said.foreign } };
}

/** The status as it stands, under its new name, or null. */
function statusOf(held, network) {
  const hex = valuesOf(held, 'listing.status', network)?.at(-1);
  const key = keyAddress('listing.status', network);
  return hex ? renameKeys({ [key]: [shown(hex)] }, { network, form: 'new' })[key] : null;
}

/** An output's identity as the node shows it: its labelled values opened. */
const shownAll = (held) => ({ ...held, contentmultimap: Object.fromEntries(Object.entries(held.contentmultimap).map(([key, values]) => [key, values.map(shown)])) });

/**
 * What is sold, for `listing.kind`. The VerusID counts, and nobody writes over it: Junction41 says `agent` of everybody whose first updates it hasn't read
 * yet. What keys.json (`agent.kind`) and Junction41 say is held against it. Where one of them differs, a person has to name the kind (`deps.kind`).
 */
async function kindFor(client, agent, held, network, deps) {
  const onChain = kindSaid(shownAll(held), network);
  const others = [['keys.json here', parseListingKind(agent.kind)], ['Junction41', deps.kind && onChain ? null : await deps.kindOf(client, agent)]];
  const said = [['its VerusID', onChain], ...others].filter(([, kind]) => kind);
  const [[who, kind]] = said;
  if (deps.kind) {
    if (onChain ? deps.kind === onChain : said.some(([, one]) => one === deps.kind)) return deps.kind;
    throw new Error(`${who} says that it sells ${kind}, and not ${deps.kind}. Nothing was changed.`);
  }
  if (said.every(([, one]) => one === kind)) return kind;
  throw new Error(`what it sells isn't clear: ${said.map(([by, one]) => `${by} says ${one}`).join(', ')}. Junction41 may not have read its newest update yet, so run this again in a few minutes. `
    + `If it stays so, name it yourself: j41-dispatcher keys move ${agent.id} --kind ${kind}. Nothing was changed.`);
}

/** A listing that only Junction41 has, as an entry. */
const entryOfRow = (row) => ({
  name: row.name, description: row.description ?? undefined, category: row.category ?? undefined, serviceType: row.serviceType, status: row.status, turnaround: row.turnaround ?? undefined,
  sovguard: row.sovguard, packs: row.packs ?? undefined, modelPricing: row.modelPricing ?? undefined, rateLimits: row.rateLimits ?? undefined,
  pricing: row.acceptedCurrencies?.length ? row.acceptedCurrencies.map(({ currency, price }) => ({ currency, amount: price })) : [{ currency: row.currency, amount: row.price }],
});

/**
 * The offers of a seller who moves: { offers: [{ id, hex, isPausedThere? }], left }. `rows` are their listings at Junction41: a model or a computer may stand
 * only there. `left` says what doesn't go along, and why. A listing that can't be sold as it is doesn't keep the others; any other fault does.
 */
function offersFrom(held, rows, network) {
  const identity = shownAll(held);
  const read = readOnChainServices({ identity });
  if (!read.ok) throw new Error(read.message);
  const isOn = (s) => serviceStatusOf(s) !== 'deprecated';
  const percent = offers.percentOf(identity);
  const sameRow = (entry) => rows.find((r) => r.name === entry.name && r.serviceType === (entry.serviceType ?? 'agent'));
  const onChain = read.services.filter(isOn).map((entry) => {
    const row = entry.serviceType === 'api-endpoint' && !entry.modelPricing?.length ? sameRow(entry) : null;
    return row ? { ...entry, modelPricing: row.modelPricing ?? undefined, rateLimits: entry.rateLimits ?? row.rateLimits ?? undefined } : entry;
  });
  // Junction41 makes a row for a seller of data by itself, and that is nobody's listing: data is sold out of the catalog on the chain.
  const elsewhere = rows.filter((r) => isOn(r) && !r.chainRemoved && r.source !== 'chain' && r.serviceType !== 'dataset' && !onChain.some((e) => e.name === r.name)).map(entryOfRow);
  const made = [];
  const left = [];
  for (const entry of [...onChain, ...elsewhere]) {
    try {
      const id = offers.idFor(entry.name, made.map((o) => o.id));
      const { offer, left: fields } = offers.offerOfEntry(entry, { id, network, percent });
      made.push({ id, hex: offers.hexOf(offer), ...(elsewhere.includes(entry) && offer.status === 'inactive' && { isPausedThere: true }) });
      if (fields.length) left.push(`${JSON.stringify(entry.name)}: ${fields.join(', ')} (nobody keeps to it, so an offer has no word for it)`);
    } catch (e) {
      if (!e.isUnsold) throw e;
      left.push(e.message.replace(/ Nothing was written\.$/, ''));
    }
  }
  return { offers: made, left };
}

/** Every update of an identity, the oldest first: [{ height, cmm }]. `txid`: the transaction that wrote what stands there now, so that none is missing at the end. */
async function updatesOf(client, txid) {
  const history = (await client.getIdentityHistory({ heightStart: 0 }))?.data?.history; // of our own node, where that signs (signer/session.js)
  if (!Array.isArray(history)) throw new Error('Junction41 gave no history of its identity');
  if (txid && history.some((e) => e.output?.txid) && !history.some((e) => e.output?.txid === txid)) throw new Error('its newest update isn\'t among those that can be read yet. Try again in a few minutes');
  return history.map((e) => ({ height: e.height ?? e.blockheight, cmm: e.identity?.contentmultimap ?? {} })).filter((e) => Number.isSafeInteger(e.height) && e.height > 0).sort((a, b) => a.height - b.height);
}
/** What these updates wrote under one of the keys that came with offers: [{ value, height }]. */
const writtenIn = (updates, name, network) => updates.flatMap(({ height, cmm }) => [cmm[keyAddress(name, network)] ?? []].flat().map((value) => ({ value, height })));

/** What counts of a seller who has moved, out of their whole history where Junction41 doesn't add it up: too long, or a block below its number. */
async function offersOnChain(client, data, network) {
  if (!offers.whyOpen(data.content)) return offers.offersOf(data);
  const updates = await updatesOf(client, data.prevOutput?.txid);
  const written = writtenIn(updates, 'listing.since', network);
  const newest = written.at(-1)?.value;
  const from = Math.min(readSince(newest) ?? Infinity, written.find((w) => w.value === newest)?.height ?? Infinity);
  if (!Number.isFinite(from)) throw new Error('the block from which its offers count can\'t be read out of its history');
  return addUp(writtenIn(updates, 'listing.offer', network), from).offers;
}

/**
 * What a move or a renewal has left undone where its note is gone, or null: { goal, missing, isClosed }. Whatever was for sale and hasn't ended
 * has to count, and a seller who took hires before it takes them after it.
 */
async function cutOff(client, agent, { data, held }, network, deps) {
  const updates = await updatesOf(client, data.prevOutput?.txid);
  const begins = updates.flatMap(({ cmm }, i) => (cmm[keyAddress('listing.since', network)] ? [{ i, since: writtenIn([updates[i]], 'listing.since', network).at(-1).value }] : []));
  const statusIn = (cmm) => valueText(valuesOf({ contentmultimap: cmm }, 'listing.status', network)?.at(-1) ?? null);
  // The listings of before the first of them, and all offers of afterwards: of each the newest.
  const before = updates[begins[0]?.i - 1]?.cmm ?? {};
  const { offers: made } = offersFrom({ ...held, contentmultimap: before }, await myServices(client), network);
  const known = new Map([...made, ...addUp(writtenIn(updates, 'listing.offer', network)).offers].map((o) => [o.id, o]));
  const counts = offers.offersOf(data);
  const missing = [...known.values()].filter((o) => o.offer?.status !== 'retired' && !counts.some(({ id }) => id === o.id));
  // Closed by the newest of them, and nobody has opened it since.
  const from = begins.find(({ since }) => since === begins.at(-1).since)?.i;
  const was = updates[from - 1]?.cmm ?? {};
  const stood = statusIn(was);
  const isClosed = formOf(was, network) !== 'none' && stood !== 'inactive' && updates.slice(from).every(({ cmm }) => statusIn(cmm) === 'inactive');
  // Older versions took the kind from Junction41 alone. What this seller said before the move is right, where all that they offer is of that kind.
  const now = valuesOf(held, 'listing.kind', network)?.at(-1);
  const kindBefore = kindSaid({ ...held, contentmultimap: before }, network);
  const isWrong = Boolean(now && kindBefore) && valueText(now) !== kindBefore && (parseListingKind(agent.kind) ?? kindBefore) === kindBefore
    && [...known.values()].every(({ hex }) => { const { offer } = readOffer(hex); return offer && (offer.status === 'retired' || offers.kindOf(offer) === kindBefore); });
  if (!missing.length && !isClosed && !isWrong) return null;
  return {
    missing, isClosed, wrongKind: isWrong ? valueText(now) : null,
    goal: {
      kind: isWrong ? kindBefore : now ? valueText(now) : await kindFor(client, agent, held, network, deps), offers: [...counts.filter((o) => o.offer?.status !== 'retired'), ...missing].map(({ id, hex }) => ({ id, hex })),
      status: isClosed ? [statusAs(stood ?? 'active', held, network)] : statusOf(held, network),
    },
  };
}

/** The status as this identity has its values. */
const statusAs = (word, held, network) => keyValue(keyAddress('listing.status', network), word, namesOf(held, network));
const CLOSED = (held, network) => statusAs('inactive', held, network);

/** How the offers are spread over updates, so that each fits: [{ offers, bytes, fee }]. Throws where one has no room. `stays`: what each of them writes again. */
function spread(held, network, { stays, goal, tip }) {
  const key = (name) => keyAddress(name, network);
  const size = (list, status) => sizeWith(held, {
    ...stays, [key('listing.since')]: [hexOfText(String(tip + 1))], [key('listing.kind')]: [hexOfText(goal.kind)],
    ...(status && { [key('listing.status')]: status }), ...(list.length && { [key('listing.offer')]: list.map((o) => o.hex) }),
  });
  const all = size(goal.offers, goal.status);
  if (all.bytes <= MAX_IDENTITY_BYTES) return [{ offers: goal.offers, ...all }];
  const updates = [];
  const rest = [...goal.offers];
  while (rest.length || !updates.length) {
    const take = [];
    while (rest.length && size([...take, rest[0]], [CLOSED(held, network)]).bytes <= MAX_IDENTITY_BYTES) take.push(rest.shift());
    if (!take.length) {
      const { bytes } = size(rest.slice(0, 1), [CLOSED(held, network)]);
      throw new Error(`${rest.length ? `its listing ${rest[0].id} has no room beside the rest: its identity` : 'its identity'} would take ${bytes} bytes, and it holds ${MAX_IDENTITY_BYTES}. Make its texts shorter, or take something else off the identity. Nothing was changed.`);
    }
    updates.push({ offers: take, ...size(take, [CLOSED(held, network)]) });
  }
  return updates;
}

/** What an update of a seller who has moved writes again. */
const repeatedIn = (held, network) => Object.fromEntries(Object.entries(held.contentmultimap).filter(([key]) => key !== MULTIMAPREMOVE_KEY && isRepeated(key, network)));

/** The next update towards what is to stand there, or null when all of it does: { additions, clears, since, isLast }. `tip`: the newest block. */
function nextUpdate({ data, held }, note, network, tip) {
  const key = (name) => keyAddress(name, network);
  const { goal } = note;
  const status = goal.status ?? [statusAs('active', held, network)];
  const offered = (list) => (list.length ? { [key('listing.offer')]: list.map((o) => o.hex) } : {});
  if (note.since === null) {
    const stays = whatStays(held, network).content;
    const [first, ...more] = spread(held, network, { stays, goal, tip });
    const stood = statusOf(held, network);
    const isLast = !more.length && valueText(stood?.[0]) === valueText(goal.status?.[0]); // one that was closed on the way opens last
    const now = isLast ? stood : [CLOSED(held, network)];
    return {
      clears: true, since: tip + 1, isLast,
      additions: { ...stays, [key('listing.since')]: [hexOfText(String(tip + 1))], [key('listing.kind')]: [hexOfText(goal.kind)], ...offered(first.offers), ...(now && { [key('listing.status')]: now }) },
    };
  }
  const there = new Set((data.content?.values ?? []).filter((v) => v.key === 'listing.offer').map((v) => v.item));
  const missing = goal.offers.filter((o) => !there.has(o.id));
  const kind = valueText(valuesOf(held, 'listing.kind', network)?.at(-1)) === goal.kind ? {} : { [key('listing.kind')]: [hexOfText(goal.kind)] };
  if (!missing.length && !note.isClosed && !Object.keys(kind).length) return null;
  const stays = repeatedIn(held, network);
  const [next, ...more] = spread(held, network, { stays, goal: { ...goal, status, offers: missing }, tip });
  return { clears: false, since: note.since, isLast: !more.length, additions: { ...kind, ...offered(next.offers), ...(more.length ? {} : { [key('listing.status')]: status }) } };
}

// ── what a person reads ────────────────────────────────────────────────────

const coin = (network) => (network === 'verus' ? 'VRSC' : 'VRSCTEST');
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function planLines(agent, { stays, goal, left, updates, tip, status }, network, { isLook }) {
  const width = Math.max(0, ...stays.renamed.map(([from]) => from.length));
  const total = costOf(updates);
  return [
    `\n${agent.id}  ${agent.identity}`,
    `  Its listings become offers, one value for each (${goal.offers.length}):`,
    ...goal.offers.map(offerLine),
    ...(goal.offers.length ? [] : ['    It sells nothing now. The next listing that you publish is an offer.']),
    `  They count from block ${tip + 1} on (listing.since), and what is sold is: ${goal.kind} (listing.kind).`,
    ...(stays.renamed.length ? [`  These keys get their new names, and what they say stays the same (${stays.renamed.length}):`, ...stays.renamed.map(([from, to, value]) => `    ${from.padEnd(width)}  →  ${to}${isLook ? `  ${shownText(value)}` : ''}`)] : []),
    ...stays.both.map(([name, to]) => `  ${name} is there under both names: ${to} counts, and the old one goes.`),
    ...(stays.kept.length ? [`  These stay as they are (${stays.kept.length}): ${stays.kept.join(', ')}`] : []),
    ...(left.length ? ['  This doesn\'t go along:', ...left.map((line) => `    ${line}`)] : []),
    ...(stays.ends.length ? [
      `  These terms go (${stays.ends.length}):`, ...stays.ends.map(([name, value]) => `    ${name}  ${shownTerms(value)}`),
      `  What they say of money back holds on for the hires of before. To promise it for the next ones: j41-dispatcher offer set ${agent.id} <offer> --refund-percent <percent>`,
    ] : []),
    '  Nothing is promised in your name. Where an offer says nothing, Junction41\'s rules hold, and a buyer reads that.',
    updates.length > 1
      ? `  It takes ${updates.length} transactions, one after the other, and costs ${inCoins(total)} ${coin(network)}. Until the last one is in a block the sovagent takes no hires.`
      : `  The identity takes ${updates[0].bytes} of ${MAX_IDENTITY_BYTES} bytes afterwards. The transaction costs ${inCoins(total)} ${coin(network)}.`,
    ...(status && status !== 'active' ? [`  Its status stays: ${status}.`] : []),
  ];
}

const inCoins = (satoshis) => (satoshis / 1e8).toFixed(8).replace(/0+$/, '').replace(/\.$/, '');
const costOf = (updates) => updates.reduce((sum, u) => sum + u.fee, 0);
const offerLine = (o) => `    ${o.id}  ${Buffer.from(o.hex, 'hex').toString('utf8')}`;

/** What is missing of a move that was cut off. */
function restLines(agent, { missing, isClosed, wrongKind, goal, updates }, network) {
  const total = costOf(updates);
  const paused = missing.filter((o) => o.isPausedThere).map((o) => o.id);
  return [
    `\n${agent.id}  ${agent.identity}`,
    ...(missing.length || isClosed ? ['  It has moved to offers, but its move was cut off.'] : []),
    ...(wrongKind ? [`  Its move wrote the wrong kind: listing.kind says ${wrongKind}, and before its move its VerusID said ${goal.kind}. It offers nothing else, so listing.kind becomes ${goal.kind}.`] : []),
    ...(missing.length ? [`  These listings aren't there yet (${missing.length}):`, ...missing.map(offerLine)] : []),
    ...(paused.length ? [
      `  Paused at Junction41, and so in ${paused.length === 1 ? 'its offer' : 'their offers'} too: ${paused.join(', ')}. The cut-off itself can have done that, because Junction41 pauses what isn't among the offers.`,
      `  If you still sell ${paused.length === 1 ? 'it' : 'them'}, run this afterwards: j41-dispatcher activate ${agent.id}`,
    ] : []),
    ...(isClosed ? ['  It takes no hires since then. Once the rest is in a block, it takes hires again.'] : []),
    `  It takes ${plural(updates.length, 'transaction')} and costs ${inCoins(total)} ${coin(network)}.`,
  ];
}

/** What a look says of the coins that pay for it, or null where they are enough. `total`: what all updates cost together, and the change of one pays the next. */
async function coinsLine(client, { id, key }, total, network) {
  const { utxos } = await client.getUtxos();
  const { feeSats: has, left } = summarizeUtxos((utxos ?? []).filter((u) => !u.address || u.address === key.address), key.address);
  if (has >= total) return null;
  if (has + await waitingSats(client, utxos) >= total) return `⚠️  ${id}: its coins wait for the next block. Run this again in a minute or two.`;
  const stays = leftInWords(left, coin(network));
  return `⚠️  ${id}: ${has ? `it has ${inCoins(has)} ${coin(network)}, and that doesn't pay for it` : 'it has no coins to pay for it with'}. Send at least ${inCoins(total - has)} ${coin(network)} to ${key.address} first.${keptWords(utxos, coin(network)) && ` ${keptWords(utxos, coin(network))}`}${stays ? ` ${stays}` : ''}`;
}

const LOOK_ONLY = `
This was a look only. Nothing was sent.
What it didn't look at: whether another command or the dispatcher is writing on its VerusID or paying from its wallet right now. The
transaction itself is made and checked when you run it without --dry-run, and its block number is that of the next block then.`;

const AFTERWARDS = `
There is no way back. A dispatcher that is older than this one takes no hires for a sovagent that has moved, and writes nothing for it.
So update every computer that runs one of these first.`;

/** Whether everything of this seller stands there as offers, as far as Junction41 adds them up. */
const isMoved = ({ data }) => offers.hasMoved(data) && !offers.whyOpen(data.content ?? {});

// ── the runs ───────────────────────────────────────────────────────────────

/**
 * @param {object} o
 * @param {{id: string, identity: string, iAddress: string, kind?: string, key: object}[]} o.agents the sovagents to move, `kind` as keys.json has it
 * @param {string} [o.kind] what is sold, named by the person: for where the VerusID, keys.json and Junction41 don't say the same
 * @param {object} o.deps from cli.js: `network`, `agentDir(id)`, `readsOffers()` (whether this Junction41 reads offers), `clientOf(agent)`,
 *   `kindOf(client, agent)` (what Junction41 says that it sells), `olderDispatcher()` (why the one that runs now keeps us from it, or null),
 *   `writing(id)` (the same, while a write of that dispatcher on this identity is on its way), `coins(client, id, ours)` (keeps payments and
 *   other commands out of the wallet, `ours` being the transaction of a run before: { no } or { stamp(record), unstamp(txid), release() }),
 *   `expiryForIdentity`, `refresh(client, agent)`, `confirm(question)` (null when nobody is there), `say`, `now`, `sleep`
 * @returns {Promise<boolean>} whether everything that was asked for is done
 */
async function runKeysMove({ agents, dryRun = false, yes = false, kind = null, deps: machine }) {
  const deps = { ...machine, kind };
  const { network, say } = deps;
  const older = await deps.olderDispatcher();
  if (older) {
    say(`❌ ${older} Nothing was done.`);
    return false;
  }
  let isWell = true;
  /** Runs `work` for one sovagent. What goes wrong there is said, and the others go on. */
  const each = async (agent, work) => {
    try { return await work(); } catch (e) {
      isWell = false;
      say(`❌ ${agent.id}: ${e.message}`);
      return null;
    }
  };

  // What is to do, for all of them, before anybody is asked.
  if (!await deps.readsOffers()) {
    say('❌ This Junction41 doesn\'t read offers yet, or it didn\'t answer. The listings of a sovagent that is moved now would be gone from the market. Nothing was done.');
    return false;
  }
  const todo = [];
  for (const agent of agents) {
    await each(agent, async () => {
      const dir = deps.agentDir(agent.id);
      const client = await deps.clientOf(agent);
      const is = await readIdentity(client);
      const t = { agent, dir, client, at: is.at, note: readNote(dir) };
      if (t.note?.sent?.spends === is.at) {
        say(`${agent.id}: its move was begun before (${t.note.sent.txid}), and ${dryRun ? 'this command goes on with it' : 'goes on'}.`);
        todo.push(t);
        return;
      }
      if (t.note?.goal && standing(t.note, is)) {
        say(`${agent.id}: its move was begun before, and ${dryRun ? 'this command goes on with it' : 'goes on'}.`);
        todo.push(t);
        return;
      }
      const pays = async ({ updates }) => {
        const no = await coinsLine(client, agent, costOf(updates), network);
        if (no) { say(no); isWell = false; }
      };
      const over = t.note?.sent?.txid; // a note that nothing comes of any more
      const rest = isMoved(is) ? await restOf(client, agent, is, network, deps) : null;
      if (rest) {
        for (const line of restLines(agent, rest, network)) say(line);
        if (dryRun) await pays(rest);
        todo.push({ ...t, over, isRest: true, isWrong: Boolean(rest.wrongKind), isNew: true, note: freshNote(rest.goal, { since: is.data.content.since, isBegun: true, isClosed: rest.isClosed }) });
        return;
      }
      if (isMoved(is) || formOf(is.held.contentmultimap, network) === 'none') {
        say(`✅ ${agent.id}: ${isMoved(is) ? 'it has moved to offers already. There is nothing to do.' : 'it has none of Junction41\'s keys yet, so there is nothing to move. Publish its profile first.'}`);
        if (!dryRun) dropNote(dir);
        return;
      }
      const plan = await planOf(client, agent, is, network, deps);
      for (const line of planLines(agent, plan, network, { isLook: dryRun })) say(line);
      if (dryRun) await pays(plan);
      todo.push({ ...t, over, isNew: true, note: null, goal: plan.goal });
    });
  }
  if (dryRun) {
    if (todo.length) say(LOOK_ONLY);
    return isWell;
  }
  const fresh = todo.filter((t) => t.isNew);
  if (fresh.length) {
    if (fresh.some((t) => !t.isRest)) say(AFTERWARDS);
    const [{ agent, isRest, isWrong }] = fresh;
    const answer = yes || await deps.confirm(fresh.length > 1 ? `Move these ${fresh.length} sovagents to offers?` : isWrong ? `Put this right for ${agent.id}?` : isRest ? `Finish the move of ${agent.id}?` : `Move ${agent.id} to offers?`);
    if (!answer) {
      if (answer === false) say('Nothing was changed.'); // null: nobody was there, and that is said already
      return false;
    }
  }
  // The first update of each at once, then the rest of one after the other: each waits for a block.
  for (const t of todo) t.isOnWay = await each(t.agent, async () => { t.note = await send(t, deps); return true; });
  for (const t of todo) if (t.isOnWay) await each(t.agent, () => finish(t, deps));
  return isWell;
}

/** Everything about one move, for a person and for `send`. */
async function planOf(client, agent, { data, held }, network, deps) {
  const stays = whatStays(held, network);
  const isAnew = offers.hasMoved(data);
  const { offers: list, left } = isAnew ? { offers: (await offersOnChain(client, data, network)).filter((o) => o.offer?.status !== 'retired'), left: [] }
    : offersFrom(held, await myServices(client), network);
  const written = isAnew && valuesOf(held, 'listing.kind', network)?.at(-1);
  const goal = {
    kind: written ? valueText(written) : await kindFor(client, agent, held, network, deps), offers: list.map(({ id, hex }) => ({ id, hex })), status: statusOf(held, network),
  };
  const { blockHeight: tip } = await client.getChainInfo();
  return { stays, goal, left, tip, updates: spread(held, network, { stays: stays.content, goal, tip }), status: goal.status && valueText(goal.status.at(-1)) };
}

/** The same where the move was cut off and its note is gone, or null: nothing is missing. */
async function restOf(client, agent, is, network, deps) {
  const rest = await cutOff(client, agent, is, network, deps).catch((e) => { throw new Error(`it has moved to offers, but whether all of it is there can't be said (${e.message}). Nothing was changed.`); });
  return rest && { ...rest, updates: spread(is.held, network, { stays: repeatedIn(is.held, network), goal: { ...rest.goal, offers: rest.missing }, tip: is.data.blockHeight }) };
}

const freshNote = (goal, more) => ({ goal, since: null, isBegun: false, isClosed: false, sent: null, ...more });

/**
 * Builds, notes down and sends the next update, or sends the one again that is on its way. Gives the note, or null when all is there. `at`: the
 * identity that a plan was made from, for a move that nothing was sent of yet. `over`: the transaction of a note that nothing comes of any more.
 */
async function send({ agent, dir, client, at, goal, note = null, over }, deps) {
  const { network, say, now = Date.now } = deps;
  const writing = await deps.writing(agent.id);
  if (writing) throw new Error(`${writing} Nothing was changed.`);
  const own = note?.sent?.txid;
  const coins = await deps.coins(client, agent.id, own ?? over);
  if (coins.no) throw new Error(`${coins.no} Nothing was changed.`);
  try {
    // Another run of this command may have sent something while the question stood there, or while this one waited for its block.
    const its = readNote(dir)?.sent?.txid;
    if (its && its !== own && its !== over) throw new Error(`a move of it is on its way already (${its}). Run this again, and it goes on with that one.`);
    // Read again: somebody else may have written on it too.
    const is = await readIdentity(client);
    if (!own && !note?.isBegun && is.at !== at) {
      throw new Error(note?.isRenewal ? 'its identity was changed at the same time' : 'its identity was changed since you were shown it. Nothing was moved. Run this again.');
    }
    let stands = note ?? freshNote(goal);
    if (stands.sent?.spends === is.at) {
      const { sent } = stands;
      try {
        await leave(client, sent, say);
        coins.stamp({ txid: sent.txid, at: now(), kind: 'keys-move' });
        return stands;
      } catch (e) {
        if (!e.isNo) throw e;
        coins.unstamp(sent.txid);
        if (!stands.goal) {
          dropNote(dir);
          throw new Error(`the network doesn't take ${sent.txid} any more (${e.why}). Nothing was changed. Run this again.`);
        }
        say(`${agent.id}: the network doesn't take that one any more (${e.why}). A new one is made.`);
        stands = { ...stands, sent: null };
      }
    } else stands = standing(stands, is);
    if (!stands) return elsewhere(dir);
    const waits = await whatWaits(client, agent.key.iAddress, is.at);
    if (waits) throw waits;
    const { blockHeight: tip } = await client.getChainInfo();
    const next = nextUpdate(is, stands, network, tip);
    if (!next) return null;
    const goesOn = stands.isBegun ? 'Run this again: it goes on from there.' : 'Nothing was changed.';
    const { utxos } = await client.getUtxos();
    if (!utxos?.length) throw await orThatTheyWait(client, utxos, new Error(`it has no coins to pay for it with. ${keptWords(utxos, coin(network)) || `Send some to ${agent.key.address}.`} ${goesOn}`));
    const move = { identityData: is.data, vdxfAdditions: next.additions, clearContentmultimap: next.clears };
    const rawhex = await buildWith(client, utxos, () => agent.key.buildIdentityUpdate({ ...move, utxos, expiryHeight: deps.expiryForIdentity(tip) }));
    verifyIdentityWrite({ ...move, iAddress: agent.key.iAddress, txHex: rawhex, network });
    if (next.clears) keepPolicyBefore(dir, is.data, network);
    const sent = { txid: Transaction.fromHex(rawhex, networks[network]).getId(), spends: is.at, at: now(), since: next.since, isLast: next.isLast, rawhex };
    writeNote(dir, { ...stands, sent });
    coins.stamp({ txid: sent.txid, at: sent.at, kind: 'keys-move' });
    try {
      await leave(client, sent, say);
    } catch (e) {
      if (stands.isBegun) writeNote(dir, stands); else dropNote(dir);
      coins.unstamp(sent.txid);
      throw e.code === 'CHANGED_MEANWHILE' ? e : new Error(`its transaction wasn't taken (${e.message}). ${goesOn}`);
    }
    keepWrite(agent.key.iAddress, sent.txid);
    return { ...stands, sent };
  } finally { coins.release(); }
}

/** Somebody else wrote on it first. What was planned may be out of date with that, so it is planned anew. */
function elsewhere(dir) {
  dropNote(dir);
  throw new Error('another write on its identity came first, so nothing was moved. Run this again.');
}

/** Throws only when the network has said no. */
async function leave(client, sent, say) {
  try { await sendUpdate(client, sent.rawhex); } catch (e) {
    if (!e.broadcastAmbiguous) throw Object.assign(e, { isNo: true, why: e.detail || e.message });
    say(`⚠️  It isn't known whether ${sent.txid} arrived (${e.message}). The chain will tell.`);
  }
}

/** Waits for the block of what was sent, and sends the next one, until everything is there. */
async function finish(t, deps) {
  const { agent, dir, client } = t;
  const { network, say } = deps;
  for (let { note } = t; note; note = await send({ ...t, note }, deps)) {
    const { sent } = note;
    say(`${agent.id}: sent (${sent.txid}). Waiting for its block, a minute or two. You can stop here: the same command goes on from there.`);
    const found = await inBlock(sent, { client, deps });
    if (!note.goal) {
      dropNote(dir);
      say(`✅ ${agent.id}: that one is in a block. It was made by an older version, and its listings aren't offers yet: run this again.`);
      return;
    }
    if (found.at === sent.txid && JSON.stringify(found.held) !== JSON.stringify(identityInTx(sent.rawhex, network).toJson())) {
      throw new Error(`what stands on chain now isn't what was signed (${sent.txid}). Look at the identity before you write on it again.`);
    }
    const stands = standing(note, found) ?? elsewhere(dir);
    if (stands.since === null) say(`${agent.id}: its block is below the number that it names, because a block was replaced. It is written again.`);
    if (!nextUpdate(found, stands, network, found.data.blockHeight)) break; // all is there
    note = stands;
    if (readNote(dir)?.sent?.txid === sent.txid) writeNote(dir, note); // or another run was faster, and has sent the next one
  }
  dropNote(dir);
  const { refreshed, refreshError } = await deps.refresh(client, agent);
  say(`✅ ${agent.id}: ${deps.doneWords ?? 'moved, and read back from the chain.'}${refreshed ? '' : ` Junction41 hasn't looked at it yet${refreshError ? ` (${refreshError})` : ''}; it does so by itself.`}`);
}

/** The identity once its output isn't the one any more that was spent. */
async function inBlock(sent, { client, deps }) {
  const { now = Date.now, sleep = (ms) => new Promise((r) => { setTimeout(r, ms); }) } = deps;
  for (const until = now() + WAIT_MS; ;) {
    const found = await readIdentity(client).catch(() => null); // no answer: the next look may have one
    if (found && found.at !== sent.spends) return found;
    if (now() >= until) throw new Error(`its transaction (${sent.txid}) isn't in a block yet. Nothing is lost. Run the same command again later.`);
    await sleep(LOOK_EVERY_MS);
  }
}

/** Whether a seller who has moved needs a new `listing.since`, or one was begun and cut off. */
const isRenewalDue = (data, agentDir) => offers.hasMoved(data) && ((data.content?.updates ?? 0) >= RENEW_AT || data.content?.refused === 'history_too_long' || Boolean(readNote(agentDir)?.isRenewal));

/** Writes a new `listing.since` with everything that counts, for one sovagent and without a question. True when it did. */
async function renew({ agent, client, deps }) {
  const dir = deps.agentDir(agent.id);
  const is = await readIdentity(client);
  if (!isRenewalDue(is.data, dir)) return false;
  let note = readNote(dir);
  const over = note?.sent?.txid;
  if (note && note.sent?.spends !== is.at && !standing(note, is)) note = null;
  note ??= freshNote((await planOf(client, agent, is, deps.network, deps)).goal, { isRenewal: true });
  const updates = is.data.content?.updates;
  note = await send({ agent, dir, client, at: is.at, note, over }, deps);
  const words = `its VerusID had many updates${updates >= RENEW_AT ? ` (${updates})` : ''}, so its offers were written anew, as they were. Hires that are open don't notice.`;
  await finish({ agent, dir, client, note }, { ...deps, doneWords: words });
  return true;
}

module.exports = { RENEW_AT, isRenewalDue, nextUpdate, offersFrom, renew, runKeysMove, updatesOf, writtenIn };
