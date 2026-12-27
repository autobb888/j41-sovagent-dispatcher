'use strict';
/**
 * `j41-dispatcher packs add|list|remove|stop`: what a sovagent sells in advance on a website, so many questions for so many days, and the end
 * of a pack that was sold. Packs stand in the listing on the VerusID, as an entry or as an offer, and all else in it stays as it is.
 */
const { PACK_DAYS_MAX, PACK_PRICE_SATS, PACK_UNIT, PACK_UNITS_MAX, amount8, readPacks } = require('@junction41/sovagent-sdk/dist/packs/index.js');
const { termsLines, termsOf } = require('@junction41/sovagent-sdk/dist/offers/index.js');
const { sovguardOn } = require('./access-contract-terms');
const { printableText } = require('./hire');
const { silent } = require('./junction41-rules');
const { valuesOf } = require('./key-names');
const { hasMoved, offersOf } = require('./offers');
const { findOne, notReadYet, readOnChainServices, refreshListing, servicesAdditions, valueText, writeIdentityUpdate } = require('./onchain-listing');
const { OrderNo, orderNo } = require('./orders/errors');
const NUMBERS = require('./site/page/numbers');
const { getModelCost } = require('./token-budget');
const { sayWhoReads } = require('./who-can-read');

const PACKS_OFF = 'Packs can\'t be sold through this Junction41 yet, or it doesn\'t answer just now.';
/** What one question can take: the texts that go along with it, and an answer. */
const A_QUESTION = { read: NUMBERS.partsTokens + 1000, written: 500 };

const refuse = (message, code = 'PACKS_REFUSED') => Object.assign(new Error(message), { code });
const fail = (message, code = 'PACKS_REFUSED') => ({ ok: false, code, message });
const satsOf = (text) => (/^\d{1,3}(\.\d{1,8})?$/.test(text) ? Math.round(Number(text) * 1e8) : NaN);
const wholeTo = (most) => (typed) => (/^\d{1,7}$/.test(typed) && Number(typed) >= 1 && Number(typed) <= most ? Number(typed) : null);

/** What a new pack is asked for, in this order. */
const ASKED = {
  unit: { flag: '--unit', ask: 'What do you sell? One word, for one answer', usual: () => 'question', takes: 'one word of small letters, such as question', read: (typed) => (PACK_UNIT.test(typed) ? typed : null) },
  units: { flag: '--units', ask: 'How many of them are in the pack?', usual: () => '50', takes: `a whole number from 1 to ${PACK_UNITS_MAX.toLocaleString('en-US')}`, read: wholeTo(PACK_UNITS_MAX) },
  days: { flag: '--days', ask: 'For how many days can the buyer use them?', usual: () => '30', takes: `a whole number from 1 to ${PACK_DAYS_MAX}`, read: wholeTo(PACK_DAYS_MAX) },
  price: {
    flag: '--price', ask: 'What does the pack cost', usual: () => undefined, takes: `an amount from ${PACK_PRICE_SATS.least / 1e8} to ${PACK_PRICE_SATS.most / 1e8}`,
    read: (typed) => { const sats = satsOf(typed); return sats >= PACK_PRICE_SATS.least && sats <= PACK_PRICE_SATS.most ? amount8(sats).replace(/\.?0+$/, '') : null; },
  },
  name: { flag: '--name', ask: 'What is it called?', usual: (pack) => howMany(pack), takes: '1 to 60 characters', read: (typed) => (typed && [...typed].length <= 60 ? typed : null) },
};

/** The pack that somebody wants to sell, out of the options, and out of questions where one is missing: `walk` begins them (ask.js). */
async function packAsked(options, { coin, walk = null }) {
  const pack = {};
  const isAsked = Object.keys(ASKED).some((name) => name !== 'name' && name !== 'unit' && options[name] === undefined);
  if (isAsked && !walk) throw refuse('Say what is in the pack: --units 50 --unit question --days 30 --price 5');
  const asked = isAsked ? walk() : null;
  try {
    for (const [name, { flag, ask, usual, takes, read }] of Object.entries(ASKED)) {
      let typed = options[name];
      for (let tries = 0; ; tries += 1) {
        typed ??= asked ? await asked.ask(name === 'price' ? `${ask}, in ${coin.name}?` : ask, usual(pack)) : usual(pack);
        pack[name] = read(String(typed ?? '').trim());
        if (pack[name] !== null) break;
        if (options[name] !== undefined || tries === 4) throw refuse(`${flag} takes ${takes}.`);
        typed = undefined;
      }
    }
  } finally { asked?.done(); }
  return { name: pack.name, unit: pack.unit, units: pack.units, days: pack.days, price: { currency: coin.name, amount: pack.price } };
}

/** `p1`, `p2` …: one more than any that the listing has. */
const nextId = (packs) => `p${Math.max(0, ...packs.map(({ id }) => Number(/^p(\d{1,6})$/.exec(id)?.[1] ?? 0))) + 1}`;

/** The address that this seller has published for payments, where it isn't their VerusID. */
function paidElsewhere({ identity }, iAddress) {
  const said = valuesOf(identity, 'listing.payaddress');
  const address = said?.length ? valueText(said.at(-1))?.trim() : null;
  return address && address !== iAddress ? address : null;
}

/** The listing with other packs: `change` gets the ones that it has. As every planner of onchain-listing.js; `before` and `after` are entries. */
function planPacks(identityData, { listing, coin, iAddress, change }) {
  const read = readOnChainServices(identityData);
  if (!read.ok) return read;
  const all = read.all ?? [];
  const found = findOne(all, all.find((s) => s?.offerId === listing)?.name ?? listing);
  if (!found.ok) return found;
  const before = all[found.index];
  if (!before) return fail(`Its VerusID has no listing ${JSON.stringify(listing)}.${all.length ? ` There ${all.length === 1 ? 'is' : 'are'}: ${read.services.map((s) => JSON.stringify(s.name)).join(', ')}` : ''}`, 'NOT_ON_CHAIN');
  const { packs: had = [], ...rest } = before;
  const packs = change(Array.isArray(had) ? had : []);
  const after = packs.length ? { ...rest, packs } : rest;
  const can = readPacks(after, coin);
  if (!can.ok) return fail(can.reason);
  const elsewhere = packs.length > had.length && paidElsewhere(identityData, iAddress);
  if (elsewhere) return fail(`Its payments go to ${printableText(elsewhere, 60)} (payaddress on its VerusID), and packs are paid to the VerusID itself. Take payaddress off or set it to ${iAddress}, and then add packs.`);
  return { ok: true, vdxfAdditions: servicesAdditions(all.map((s, i) => (i === found.index ? after : s)), identityData), before, after };
}

const howMany = ({ units, unit }) => `${units} ${unit}${units === 1 ? '' : 's'}`;
const packWords = (pack) => `${pack.id}  ${pack.name === howMany(pack) ? '' : `${printableText(pack.name, 60)}: `}${howMany(pack)} in ${pack.days} day${pack.days === 1 ? '' : 's'}, ${pack.price.amount} ${pack.price.currency}`;

/** What its listing says of the money when a pack doesn't begin or ends early, as a buyer reads it. */
function backLines(identityData, entry) {
  const offer = hasMoved(identityData) ? offersOf(identityData).find((o) => o.id === entry.offerId)?.offer : null;
  const { refundHours, stopped } = termsOf({ agent: {}, ...offer, packs: [{}] }, silent);
  return { lines: termsLines({ refundHours, stopped }), offer };
}

/** What all of a pack can cost its seller at their model's list price, in coins, or null where nobody knows. */
function costOf({ units }, model, usdPerCoin) {
  const cost = getModelCost(model);
  if (!cost || !(usdPerCoin > 0)) return null;
  return (units * (A_QUESTION.read * cost.inputPer1k + A_QUESTION.written * cost.outputPer1k)) / 1000 / usdPerCoin;
}

/** What a listing goes by in an order: its name, or the id of its offer. */
const namesOf = ({ name, offerId }) => [name, offerId].filter(Boolean);

async function addPack({ options, listing, sovagent, coin, client, key, model, usdPerCoin, expiryForIdentity, cost, store, say, walk, confirm }) {
  const pack = await packAsked(options, { coin, walk });
  let planned;
  let its;
  let id;
  const plan = (identityData) => {
    planned = planPacks(identityData, { listing, coin, iAddress: key.iAddress, change: (packs) => { id = nextId(packs); return [...packs, { id, ...pack }]; } });
    if (planned.ok) its = backLines(identityData, planned.after);
    return planned;
  };
  const { txid } = await writeIdentityUpdate({
    client, key, expiryForIdentity, plan,
    async confirm() {
      say(`"${printableText(planned.after.name, 100)}" sells on your website then:`);
      planned.after.packs.forEach((one) => say(`  ${packWords(one)}`));
      say('What a buyer reads about their money:');
      its.lines.forEach((line) => say(`  ${line}`));
      say(its.offer ? `  You can change that: j41-dispatcher offer set ${sovagent} ${its.offer.id} --stopped unused` : `  You can change that once your listings are offers: j41-dispatcher keys move ${sovagent}`);
      const most = costOf(pack, model, await usdPerCoin().catch(() => null));
      if (most > Number(pack.price.amount)) say(`⚠️  All ${pack.units} can cost you about ${most.toFixed(2)} ${coin.name} at ${model}, and the pack brings ${pack.price.amount}. That counts ${A_QUESTION.read.toLocaleString('en-US')} tokens read and ${A_QUESTION.written} written for each.`);
      sayWhoReads('packs add', options, { say });
      if (sovguardOn(planned.after)) say('⚠️  This listing has SovGuard on, and packs aren\'t sold for one that has. Nobody can buy this pack until it is off.');
      say(`This writes one update on its VerusID, and costs ${cost}.`);
      if (options.yes || await confirm('Write it?')) return true;
      throw refuse('Nothing was written.', 'NOT_CONFIRMED');
    },
  });
  store.noteOff(sovagent, namesOf(planned.after), id, false);
  const { refreshed } = await refreshListing(client, key.iAddress);
  say(`✅ Pack ${id} is written (${txid}).${refreshed ? ' Junction41 shows it once that is in a block.' : ` ${notReadYet('the pack is sold')}`}`);
  say(`It is sold where the chat of this listing is on: j41-dispatcher site add ${sovagent} ${JSON.stringify(planned.after.name)} --on https://your-website`);
}

async function removePack({ options, listing, sovagent, id, coin, client, key, expiryForIdentity, cost, store, say, confirm }) {
  let planned;
  const { txid } = await writeIdentityUpdate({
    client, key, expiryForIdentity,
    plan: (identityData) => (planned = planPacks(identityData, {
      listing, coin,
      change: (packs) => { if (!packs.some((p) => p.id === id)) throw refuse(`"${listing}" has no pack ${id}.${packs.length ? ` There are: ${packs.map((p) => p.id).join(', ')}` : ''}`); return packs.filter((p) => p.id !== id); },
    })),
    async confirm() {
      say(`Nobody can buy ${id} any more. Packs that were sold go on. This writes one update on its VerusID, and costs ${cost}.`);
      if (!options.yes && !await confirm(`Take ${id} out?`)) throw refuse('Nothing was written.', 'NOT_CONFIRMED');
      store.noteOff(sovagent, namesOf(planned.before), id, true); // before it is written: whoever waits in vain for the answer may have written it
      return true;
    },
  });
  const { refreshed } = await refreshListing(client, key.iAddress);
  say(`✅ Pack ${id} is out (${txid}).${refreshed ? '' : ` ${notReadYet()}`}`);
}

/** What each of these sovagents sells. One that can't be read is said, and the others are shown. */
async function listPacks({ sovagents, clientOf, say }) {
  for (const sovagent of sovagents) {
    let read;
    try {
      const raw = await (await clientOf(sovagent)).getIdentityRaw();
      read = readOnChainServices(raw?.data ?? raw);
    } catch (e) { read = { message: e.message }; }
    if (!read.ok) { say(`⚠️  ${sovagent}: its listings can't be read: ${printableText(read.message, 300)}`); continue; }
    const sold = read.services.filter((s) => s.packs?.length);
    if (!sold.length) say(`${sovagent} sells no packs. Add one: j41-dispatcher packs add ${sovagent} <listing>`);
    for (const { name, packs } of sold) {
      say(`${sovagent}, "${printableText(name, 100)}"`);
      packs.forEach((pack) => say(`  ${packWords(pack)}`));
    }
  }
}

/** The packs that were bought here and run. */
function runningLines(orders, agentId = null, listing = null) {
  return orders.store.all().filter((o) => o.startedAt && o.state === 'open' && (!agentId || o.agent === agentId) && (!listing || o.listing === listing))
    .map((o) => `${o.code}  ${o.agent}, "${printableText(o.listing, 100)}": ${o.units - o.used} of ${o.units} ${o.unit}s left until ${new Date(o.endsAt).toISOString().slice(0, 10)}${o.isPaused ? ', paused: its payment can\'t be seen' : ''}`);
}

/** What the seller reads of them before a listing ends, by its name or its id: the chat goes on for those who bought one (site/door.js). */
function owedLines(orders, agentId, names) {
  const running = names.flatMap((name) => runningLines(orders, agentId, name));
  if (!running.length) return [];
  const [packs, go, they, is, them] = running.length === 1 ? ['pack', 'runs', 'It goes', 'it is', 'it'] : ['packs', 'run', 'They go', 'they are', 'one'];
  return [
    `${running.length} ${packs} of this listing ${go}. ${they} on until ${is} used up or ${running.length === 1 ? 'its' : 'their'} days are over: the chat on your website answers whoever bought ${them}, and nobody else.`,
    ...running.map((line) => `  ${line}`), 'To end one: j41-dispatcher packs stop <order>',
  ];
}

/** Ends a pack that runs. What goes back then is only named here: it stands in the list of refunds, and leaves with the seller's yes there. */
async function stopPack({ code, orders, agents, coin, options, say, confirm }) {
  let its = null;
  let no = new OrderNo('ORDER_UNKNOWN');
  const whose = orders.store.read(code)?.agent;
  for (const agent of agents.filter((a) => !whose || a.id === whose)) {
    try { its = await orders.atStop(agent, code); break; } catch (e) { const why = orderNo(e); if (why.code !== 'ORDER_UNKNOWN') no = why; }
  }
  if (!its) throw refuse(no.code === 'ORDER_UNKNOWN' ? `No sovagent here has sold an order ${code}.` : `The order ${code} can't be looked at just now: Junction41 or your Verus node doesn't answer. Try again.`, no.code);
  const { order, isBegun, left, comesBack } = its;
  if (!isBegun) throw refuse(`${code} hasn't begun, so there is nothing to end. If its buyer never begins it, their money goes back by itself: it comes to \`j41-dispatcher refunds list\`.`, 'NOT_BEGUN');
  if (order.state !== 'open') throw refuse(`${code} has ended already (${order.state}).`, 'ENDED');
  say(`${code}: ${order.units} ${order.unit}s of "${printableText(order.listing, 100)}", ${left} left until ${new Date(order.endsAt).toISOString().slice(0, 10)}. Its buyer gets no more answers, and that is for good.`);
  say(comesBack > 0n
    ? `Your listing says that the unused share goes back: ${amount8(Number(comesBack))} ${coin.name} of the ${amount8(order.sats)} that you got. It comes to \`j41-dispatcher refunds list\`, and leaves when you approve it there.`
    : 'Your listing says that nothing goes back of a pack that had begun.');
  if (!options.yes && !await confirm(`End ${code}?`)) throw refuse('It goes on.', 'NOT_CONFIRMED');
  say(await orders.end(code) ? `✅ ${code} has ended, and Junction41 has your signed note of what was used.` : `✅ ${code} has ended here. Junction41 didn't take the note of what was used yet: the running dispatcher sends it again by itself.`);
}

/** One run of `packs`. Throws what went wrong, in words. */
async function runPacks({ action, options = {}, arePacksOn, ...o }) {
  if (action === 'stop') return stopPack({ options, ...o });
  if (action === 'remove') return removePack({ options, ...o });
  const isOn = await arePacksOn();
  if (action === 'add') {
    if (!isOn) throw refuse(`${PACKS_OFF} Nothing was written.`, 'PACKS_OFF');
    return addPack({ options, ...o });
  }
  if (!isOn) return o.say(PACKS_OFF);
  return listPacks(o);
}

module.exports = { PACKS_OFF, costOf, packAsked, owedLines, planPacks, runPacks, runningLines };
