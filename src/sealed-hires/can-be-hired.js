'use strict';
/**
 * Can what a sovagent of this computer sells be hired now, and if not, what does somebody have to do? For `doctor` and `start`. It is asked as a buyer's program
 * asks: the chain, by both sources, and the key that Junction41 has of it. So it needs no key and no passphrase, and also says what a dispatcher that
 * doesn't run can't.
 */
const { BINDING } = require('./announce');
const { HireError, SENTENCES, codeOf } = require('./errors');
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

/** What Junction41 says of the list of what a seller of data or skills has: null once it has read it. */
const CATALOG = { verified: null, pending: 'CATALOG_WAITS', unreachable: 'CATALOG_NO_ANSWER', refused: 'CATALOG_REFUSED' };
/**
 * Of data and skills, beside all that: Junction41 passes the question what it costs on to this program, and lists what is sold from the list that it reads there.
 * @param {() => string|null} [o.doorTrouble] - NO_ADDRESS or NO_DOOR where it can't ask this program. Left out: that isn't known here, and what Junction41 last met says it
 */
async function whyNotOrdered({ iAddress, client, doorTrouble = () => null }) {
  const trouble = doorTrouble();
  if (trouble) return trouble;
  const { sellerCatalogState: is = null } = await client().getDatasets({ seller: iAddress, limit: 1 });
  return Object.hasOwn(CATALOG, is) ? CATALOG[is] : 'NOTHING_PUBLISHED';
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
 * or 'skill'.
 */
async function hiredNow({ id, kind = 'agent', ...o }) {
  const isSale = Object.hasOwn(PUBLISH, kind);
  let code = null;
  try { code = await whyNotHired(o) ?? (isSale ? await whyNotOrdered(o) : null); } catch (e) {
    code = e instanceof HireError ? e.code : codeOf(e);
    const why = `The Verus node or Junction41 didn't answer, or they don't say the same (${code})`;
    return { id, canBe: null, code, why, todo: 'Try again in a few minutes', text: `${id}: it isn't known now whether it can be hired. ${why}. Try again in a few minutes` };
  }
  if (!code) return { id, canBe: true, code, why: null, todo: null, text: isSale ? `${id} can sell now. ${READS.data}` : `${id} can be hired now. ${READS.agent}` };
  const [why, todo] = (HERE[code] ?? [SENTENCES[code] ?? code, 'See what applies: j41-dispatcher sovguard']).map((s) => s.replace('<publish>', PUBLISH[kind]).replaceAll('<sovagent>', id));
  return { id, canBe: false, code, why, todo, text: `${isSale ? `Nobody can order from ${id} now` : `${id} can't be hired now`}. ${why}. ${todo}` };
}

module.exports = { hiredNow, whyNotHired, whyNotOrdered };
