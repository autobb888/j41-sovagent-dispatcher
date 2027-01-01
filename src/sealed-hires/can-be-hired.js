'use strict';
/**
 * Can what a sovagent of this computer sells be hired now, and if not, what does somebody have to do? For `doctor` and `start`. It is asked as a buyer's program
 * asks: the chain, by both sources, and the key that Junction41 has of it. So it needs no key and no passphrase, and also says what a dispatcher that
 * doesn't run can't. At the end Junction41's own list counts: where that says that it takes no order for something, nobody reads here that it can be hired.
 */
const { version: OURS } = require('../../package.json');
const { untrusted } = require('../untrusted');
const { BINDING } = require('./announce');
const { HireError, SENTENCES, codeOf } = require('./errors');
const { TAKEN, kindOf } = require('./kinds');
const { markFor } = require('./mark');
const { MARK } = require('./published');

/**
 * Null, or the code of what is in the way.
 * @param {object} o
 * @param {string} o.iAddress - the sovagent's
 * @param {object} o.published - createPublished of it
 * @param {() => object} o.client - Junction41's
 * @param {() => {epoch: number}[]} o.epochs - its keys on this computer (createIntakeStore)
 * @param {() => Promise<string|null>} o.sovguardTrouble - why its choice of a SovGuard keeps it from taking hires (sovguard-command.js)
 * @param {boolean} o.isRunning - does the dispatcher run?
 * @param {boolean} o.isOn - are sealed hires there on this network?
 */
async function whyNotHired({ iAddress, published, client, epochs, sovguardTrouble, isRunning, isOn, now = Date.now }) {
  if (!isOn) return 'OFF';
  if (!await published.sells()) return 'NOTHING_FOR_SALE';
  if (!(await published.marks()).every(Boolean)) {
    const { why } = markFor({ identity: await published.identity() });
    return why ?? (isRunning ? 'MARK_WAITS' : 'NOT_RUNNING');
  }
  const trouble = await sovguardTrouble();
  if (trouble) return trouble;
  let served = null;
  try { served = await client().getKeyBinding(iAddress); } catch (e) { if (e?.statusCode !== 404) throw e; }
  const [, who, epoch, , caps = '', until] = BINDING.exec(served?.binding ?? '') ?? [];
  const isGood = who === iAddress && caps.split(',').includes(MARK) && Number(until) * 1000 > now();
  if (isGood && !epochs().some((e) => e.epoch === Number(epoch))) return 'HIRE_ELSEWHERE';
  if (!isRunning) return 'NOT_RUNNING';
  return isGood ? null : 'KEY_WAITS';
}

/** What only the dispatcher that runs can do. One of another version may not do it at all. */
const WAITS = ['MARK_WAITS', 'KEY_WAITS', 'ORDERS_NOT_TAKEN'];

/** Of the listings that Junction41 has of it those that are on and are hired sealed. */
const sealedRows = async (listed) => (await listed()).filter((row) => row?.status === 'active' && TAKEN.includes(kindOf(row)));
/**
 * The listing that stands at Junction41 and not on the chain, or null: its buyers' programs find none to order. One that has moved to offers is read from the chain alone, and the
 * listing of a catalog Junction41 makes by itself.
 */
async function onlyAtJunction41({ published, listed }) {
  const rows = (await sealedRows(listed)).filter((row) => kindOf(row) !== 'data');
  if (!rows.length || await published.hasMoved()) return null;
  for (const row of rows) if (!await published.isNamed(row.name)) return row;
  return null;
}
/** Does Junction41 take an order for each of them? It does where it has the seller's key, and heard from their program that it takes such an order. What it doesn't say counts as yes. */
async function whyNotTaken({ listed }) {
  const no = (await sealedRows(listed)).find((row) => (kindOf(row) === 'work' ? row.takesSealedHires : row.takesSealedOrders) === false);
  if (!no) return null;
  return ['SELLER_KEY_MISSING', 'SELLER_KEY_EXPIRED'].includes(no.hireBlockedReason) ? 'KEY_WAITS' : 'ORDERS_NOT_TAKEN';
}

/** What Junction41 says of the list of what a seller of data or skills has: null once it has read it. */
const CATALOG = { verified: null, pending: 'CATALOG_WAITS', unreachable: 'CATALOG_NO_ANSWER', refused: 'CATALOG_REFUSED' };
/**
 * Of data and skills, beside all that: Junction41 passes the question what it costs on to this program, and lists what is sold from the list that it reads there.
 * @param {() => string|null} [o.doorTrouble] - NO_ADDRESS or NO_DOOR where it can't ask this program. Left out: that isn't known here, and what Junction41 last met says it
 */
async function whyNotOrdered({ catalogIs, doorTrouble = () => null }) {
  const trouble = doorTrouble();
  if (trouble) return trouble;
  const is = await catalogIs();
  return Object.hasOwn(CATALOG, is) ? CATALOG[is] : 'NOTHING_PUBLISHED';
}

/** The first thing that is in the way: its code, or { code, … } of one that is said already. `isSale`: it sells data or skills. */
async function firstInTheWay(o, isSale) {
  if (!o.isOn) return 'OFF';
  // First what nobody but its owner can put right: nothing of it comes by itself.
  if (isSale && await o.catalogIs().catch(() => null) === 'legacy' && (await sealedRows(o.listed)).length) return 'DATA_OLD_FORM';
  if (o.runs?.version === OURS && o.runs.notNow.length) return o.runs.notNow[0];
  const code = await whyNotHired(o);
  if (code === 'NOTHING_FOR_SALE') {
    if (isSale) return 'NOTHING_PUBLISHED';
    const row = await onlyAtJunction41(o);
    return row ? { code: 'LISTING_NOT_ON_CHAIN', row } : code;
  }
  if (code) return code;
  const row = isSale ? null : await onlyAtJunction41(o);
  if (row) return { code: 'LISTING_NOT_ON_CHAIN', row };
  return (isSale ? await whyNotOrdered(o) : null) ?? (o.isJustStarted ? null : await whyNotTaken(o));
}

/** Why, and what to do. `<publish>`: the command that a seller of this kind publishes with. */
const HERE = {
  OFF: ['Sealed hires aren\'t there on mainnet yet, and there is no other kind', 'Wait for a version that has them'],
  NOTHING_FOR_SALE: ['It has no listing that is on and is hired sealed', 'Look at its listings: j41-dispatcher inspect <sovagent>'],
  NOT_RUNNING: ['The dispatcher doesn\'t run, so nobody would answer', 'Start it: j41-dispatcher start'],
  KEY_NAMES_OLD: ['What it has on the chain still has the old names, and so nothing there can say that it takes hires', 'Move it once: j41-dispatcher keys move <sovagent>'],
  MARK_WAITS: ['Buyers go by a mark on the chain that it doesn\'t have yet', 'Leave the dispatcher running. It writes the mark in the next minutes, for the usual fee of a transaction'],
  KEY_WAITS: ['Junction41 doesn\'t have its key for sealed hires yet', 'Leave the dispatcher running. It sends the key in the next minutes, and if it stays like this, its log says why'],
  HIRE_ELSEWHERE: ['Another dispatcher has its key, so its hires go there', 'If that one is gone for good: j41-dispatcher sealed take-over <sovagent>'],
  ORDERS_NOT_TAKEN: ['Junction41 hasn\'t heard from its dispatcher that it takes such orders now', 'Leave the dispatcher running, and look again in a few minutes. If it stays like this, stop it and start it again: j41-dispatcher start'],
  RUNS_OTHER_VERSION: ['The dispatcher that runs is another version than this one (<version>), and it doesn\'t do what is needed for that', 'Stop it, and start it again: j41-dispatcher start'],
  DATA_OLD_FORM: ['What it sells is offered in the way from before, by colour, kind or taste, and Junction41 takes no order like that any more', 'Publish it: <publish>'],
  LISTING_NOT_ON_CHAIN: ['Its listing "<listing>" stands only at Junction41, and not on its VerusID, where the programs of buyers look it up', 'Write it there: j41-dispatcher keys move <sovagent>'],
  NO_ADDRESS: ['Junction41 can\'t ask it what an order costs, because no address of this computer that the internet reaches is known', 'Say which one it is: j41-dispatcher data-setup <sovagent> --website https://<address>'],
  NO_DOOR: ['Junction41 can\'t ask it what an order costs, because this dispatcher was started without its address on the internet', 'Start it with that: j41-dispatcher start --webhook-url https://<address>'],
  NOTHING_PUBLISHED: ['Nothing that it sells is published', 'Publish it: <publish>'],
  CATALOG_WAITS: ['Junction41 hasn\'t read the list of what it sells yet', 'Leave the dispatcher running. How far it is says j41-dispatcher datasets list <sovagent>'],
  CATALOG_NO_ANSWER: ['Junction41 asked this computer for the list of what it sells and got no answer', 'What it met there says j41-dispatcher datasets list <sovagent>'],
  CATALOG_REFUSED: ['Junction41 didn\'t take the list of what it sells', 'Why says j41-dispatcher datasets list <sovagent>'],
};
const PUBLISH = { data: 'j41-dispatcher datasets publish <sovagent>', skill: 'j41-dispatcher skill publish <sovagent> <folder>' };
/** What Junction41 gets of a hire. Of data and skills it sees more than of work (who-can-read.js), so there it says no more than this. */
const READS = { agent: 'No server of Junction41 can read its hires', data: 'Its orders are sealed: Junction41 doesn\'t get them, unless a buyer sends them as proof in a dispute' };
/**
 * { id, canBe, code, text, why, todo }: `text` is one line for a person, of the two. `canBe` is null where that can't be known just now. `kind`: what it sells, 'agent' (work), 'data'
 * 'skill', 'compute' or 'model'. Beside what whyNotHired takes:
 * @param {() => Promise<object[]>} [o.listed] - what Junction41 lists of it, asked as anybody
 * @param {{version: string|null, notNow: object[]}|null} [o.runs] - what the dispatcher that runs says of itself: its version, null where it is too old to say it, and what it can't give now
 *   (whyNotNow of can-take.js). Left out: it couldn't be asked, or asks this itself
 * @param {boolean} [o.isJustStarted] - Junction41 hears with the first question for work what this program takes, and nobody has asked that yet
 */
async function hiredNow({ id, kind = 'agent', listed = async () => [], ...o }) {
  const isSale = Object.hasOwn(PUBLISH, kind);
  let [rows, catalog, code, row] = [null, null, null, null];
  const catalogIs = async () => (catalog ??= await o.client().getDatasets({ seller: o.iAddress, limit: 1 })).sellerCatalogState ?? null;
  try {
    const is = await firstInTheWay({ ...o, catalogIs, listed: async () => (rows ??= await listed()) }, isSale);
    if (is?.text) return { id, canBe: false, code: is.code, why: is.why, todo: is.todo, text: is.text };
    ({ code, row } = typeof is === 'string' || !is ? { code: is, row: null } : is);
  } catch (e) {
    code = e instanceof HireError ? e.code : codeOf(e);
    const why = `The Verus node or Junction41 didn't answer, or they don't say the same (${code})`;
    return { id, canBe: null, code, why, todo: 'Try again in a few minutes', text: `${id}: it isn't known now whether it can be hired. ${why}. Try again in a few minutes` };
  }
  if (!code) return { id, canBe: true, code, why: null, todo: null, text: isSale ? `${id} can sell now. ${READS.data}` : `${id} can be hired now. ${READS.agent}` };
  if (WAITS.includes(code) && o.runs && o.runs.version !== OURS) code = 'RUNS_OTHER_VERSION';
  const [why, todo] = (HERE[code] ?? [SENTENCES[code] ?? code, 'See what applies: j41-dispatcher sovguard'])
    .map((s) => s.replace('<publish>', PUBLISH[kind]).replace('<version>', () => o.runs?.version ?? 'one from before this one').replaceAll('<sovagent>', id).replace('<listing>', () => untrusted(row?.name, 80)));
  return { id, canBe: false, code, why, todo, text: `${kind === 'agent' ? `${id} can't be hired now` : `Nobody can order from ${id} now`}. ${why}. ${todo}` };
}

module.exports = { hiredNow };
