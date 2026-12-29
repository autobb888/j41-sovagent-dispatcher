'use strict';
/**
 * Stage 1D Task 3: buy lists (spec §5.3; map §3.5 autoTopUp; R11; I7).
 *
 * A buy list is per harness: an ordered list of rules, stored in ~/.j41/dispatcher/buylists.json (0600). The first
 * rule whose kind, seller and listing match decides: a deny rule denies; an allow rule allows when the request is
 * inside every one of its limits (modes, unit price, total, term, auto-renew, today's cap), and queues otherwise. No
 * match queues. The spend gate (src/spend-policy.js) always applies on top: an allow never passes it.
 *
 * 2B Task 5 (round 1 ruling): a data rule may name one dataset (`dataset`); it then matches only a request for that
 * dataset. Dataset ids are unique per seller, so such a rule names its seller. A data rule without one matches every
 * dataset of its listing (and seller), within its limits. "Approve and add rule" pins the rule it adds to the dataset
 * approved (harness-approvals.js).
 *
 * A rule may name a mode that is not sold now (contract-modes.js), from when it was. It loads, keeps its place and allows
 * no purchase or renewal in that mode; ruleNote says why, in one line. It is not skipped: a pass that it decides and does
 * not allow still waits for the owner, as it did before, and never falls through to a later rule. A new rule naming such
 * a mode is refused (put).
 *
 * A rule with the mode `once` is for single purchases (src/door): work or data, bought once, for one price with the fee. It has a
 * largest total and a largest sum for a day, and nothing about terms or unit prices; its kind may be `any`. An allow rule
 * speaks of its own sort alone: one for contracts decides nothing about a single purchase, and the other way round. A deny
 * rule is for both.
 *
 * Amounts are decimal strings with at most 8 places, compared in satoshis.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
// A dataset id is the catalog's; never "-" (the contract text's "no dataset").
const { DATASET_ID_RE } = require('./dataset-filter');
const { soldModes, modeSold, unsoldModes, soldText, modeNotSold } = require('./contract-modes');
const { sovagentOf } = require('./helpers/door-calls');
const { untrusted } = require('./untrusted');

/** What Junction41 answers about an id that nothing has. */
const NOT_THERE = new Set([400, 404, 410]);

const DEFAULT_DIR = () => path.join(os.homedir(), '.j41', 'dispatcher');
const KINDS = ['model', 'data', 'compute', 'agent', 'skill'];
const MODES = ['metered_term', 'pass', 'per_request'];
const ONCE = 'once';
/** What only a rule for contracts can say. */
const CONTRACT_LIMITS = ['maxUnitPrice', 'maxTermDays', 'autoRenew', 'carryCredit', 'autoTopUp'];
const I_ADDR = /^i[1-9A-HJ-NP-Za-km-z]{25,40}$/;
const AMOUNT = /^(0|[1-9][0-9]{0,11})(\.[0-9]{1,8})?$/;
const SPEND_DAYS_KEPT = 40;

const isAmount = (v) => typeof v === 'string' && AMOUNT.test(v);
function sats(v) {
  const [i, f = ''] = String(v).split('.');
  return BigInt(i) * 100000000n + BigInt((f + '00000000').slice(0, 8));
}

/** The local calendar day of a time: the daily cap resets at local midnight. */
function localDay(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function writeAtomic(dir, file, value) {
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Check one rule; returns it normalised. `n` is its 1-based place, named in every error. */
function validateRule(r, n) {
  const bad = (what) => { throw new Error(`rule ${n}: ${what}`); };
  if (!r || typeof r !== 'object') bad('is not an object');
  if (!['allow', 'deny'].includes(r.effect)) bad('effect is allow or deny');
  if (!KINDS.includes(r.kind) && r.kind !== 'any') bad(`kind is one of ${KINDS.join(', ')}, or any`);
  const seller = r.seller === undefined ? 'any' : r.seller;
  if (seller !== 'any' && !(typeof seller === 'string' && I_ADDR.test(seller))) bad('seller is an i-address or any');
  const listing = r.listing === undefined ? 'any' : r.listing;
  if (typeof listing !== 'string' || !listing || listing.length > 128) bad('listing is a listing id or any');
  if (r.id !== undefined && !(typeof r.id === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(r.id))) bad('id is 1–32 letters, digits, dash or underscore');
  const id = r.id || `r_${crypto.randomBytes(4).toString('hex')}`;
  let dataset = null;
  if (r.dataset !== undefined && r.dataset !== null) {
    if (r.kind !== 'data' && r.kind !== 'skill') bad('only a data rule names a dataset, and a skill rule a skill');
    if (typeof r.dataset !== 'string' || !DATASET_ID_RE.test(r.dataset) || r.dataset === '-') bad('dataset is a dataset id: 1–48 lowercase letters, digits or dashes');
    if (seller === 'any') bad('a rule naming a dataset names its seller (dataset ids are the seller\'s own)');
    dataset = r.dataset;
  }
  if (r.effect === 'deny') return { id, effect: 'deny', kind: r.kind, seller, listing, dataset };
  if (!Array.isArray(r.modes) || !r.modes.length || r.modes.some((m) => ![...MODES, ONCE].includes(m))) bad(`modes is a non-empty list of ${MODES.join(', ')}, or once`);
  const isOnce = r.modes.includes(ONCE);
  if (isOnce && r.modes.some((m) => m !== ONCE)) bad('once stands alone: a rule for contracts is another one');
  if (!isOnce && r.kind === 'any') bad('kind any goes only with the mode once');
  const extra = isOnce ? CONTRACT_LIMITS.find((k) => r[k]) : undefined;
  if (extra) bad(`a rule with the mode once has no ${extra}`);
  if (r.maxUnitPrice !== null && r.maxUnitPrice !== undefined && !isAmount(r.maxUnitPrice)) bad('maxUnitPrice is an amount or null');
  if (!isAmount(r.maxTotal) || sats(r.maxTotal) <= 0n) bad('maxTotal is a positive amount');
  if (r.maxTermDays !== null && r.maxTermDays !== undefined && !(Number.isInteger(r.maxTermDays) && r.maxTermDays >= 1 && r.maxTermDays <= 365)) {
    bad('maxTermDays is 1–365 or null');
  }
  if (r.autoRenew !== undefined && typeof r.autoRenew !== 'boolean') bad('autoRenew is true or false');
  if (r.carryCredit !== undefined && typeof r.carryCredit !== 'boolean') bad('carryCredit is true or false');
  if (!isAmount(r.dailyCap) || sats(r.dailyCap) <= 0n) bad('dailyCap is a positive amount');
  if (isOnce) return { id, effect: 'allow', kind: r.kind, seller, listing, dataset, modes: [ONCE], maxTotal: r.maxTotal, dailyCap: r.dailyCap };
  let autoTopUp = null;
  if (r.autoTopUp !== null && r.autoTopUp !== undefined) {
    const a = r.autoTopUp;
    if (!a || !Number.isInteger(a.belowPct) || a.belowPct < 1 || a.belowPct > 50) bad('autoTopUp.belowPct is a whole number from 1 to 50');
    if (!isAmount(a.amount) || sats(a.amount) <= 0n || sats(a.amount) > sats(r.maxTotal)) bad('autoTopUp.amount is positive and no more than maxTotal');
    autoTopUp = { belowPct: a.belowPct, amount: a.amount };
  }
  return {
    id, effect: 'allow', kind: r.kind, seller, listing, dataset, modes: [...new Set(r.modes)], maxUnitPrice: r.maxUnitPrice ?? null,
    maxTotal: r.maxTotal, maxTermDays: r.maxTermDays ?? null, autoRenew: r.autoRenew === true, carryCredit: r.carryCredit === true,
    dailyCap: r.dailyCap, autoTopUp,
  };
}

/** A whole list, validated whole: one bad rule refuses the list (1D Task 5's PUT). */
function validateRules(rules) {
  if (!Array.isArray(rules)) throw new Error('A buy list is a list of rules');
  if (rules.length > 200) throw new Error('A buy list holds at most 200 rules');
  const out = rules.map((r, i) => validateRule(r, i + 1));
  const ids = out.map((r) => r.id);
  if (new Set(ids).size !== ids.length) throw new Error('Each rule id appears once');
  return out;
}

const ruleMatches = (rule, req) => (rule.kind === 'any' || rule.kind === req.kind)
  && (rule.effect === 'deny' || rule.modes.includes(ONCE) === (req.mode === ONCE))
  && (rule.seller === 'any' || rule.seller === req.seller)
  && (rule.listing === 'any' || rule.listing === req.listingId)
  && (rule.dataset == null || rule.dataset === req.datasetId);

/** Until every hire was sealed a rule could allow work that Junction41 can read. The word may stand in an old file still. */
const NO_READABLE = 'a sovagent\'s work is only bought sealed, so that Junction41 can\'t read it';

/** What the owner is told of a rule naming a mode that is not sold now, or with a word that means nothing any more; null for any other rule. */
function ruleNote(rule) {
  if (rule.readable) return `"readable" in rule ${rule.id} does nothing any more: ${NO_READABLE}. The rule holds without it.`;
  const off = unsoldModes(rule.modes);
  if (!off.length) return null;
  const left = rule.modes.filter(modeSold);
  return `Rule ${rule.id} allows no ${off.join(' or ')} purchase or renewal now${left.length ? ` (it still allows ${left.join(', ')})` : ', so it allows nothing new'}: ${soldText()}`;
}

/** Would this amount take the rule past what it may spend in a day? */
const isOverDay = (rule, amount, today) => BigInt((today && today[rule.id]) || '0') + sats(amount) > sats(rule.dailyCap);

/** Why an allow rule does not cover the request, or null. */
function overLimit(rule, req, today) {
  if (req.mode === ONCE) {
    if (!isAmount(req.budget) || sats(req.budget) > sats(rule.maxTotal)) return 'total';
    return isOverDay(rule, isAmount(req.firstPayment) ? req.firstPayment : req.budget, today) ? 'daily_cap' : null;
  }
  if (!modeSold(req.mode)) return 'mode_not_sold';
  if (!rule.modes.includes(req.mode)) return 'mode';
  // A unit price is checked for metered and per-request purchases; a pass is bounded by the total.
  if (req.mode !== 'pass' && rule.maxUnitPrice !== null) {
    if (!isAmount(req.unitPrice) || sats(req.unitPrice) > sats(rule.maxUnitPrice)) return 'unit_price';
  }
  if (!isAmount(req.budget) || sats(req.budget) > sats(rule.maxTotal)) return 'total';
  if (rule.maxTermDays !== null && req.term !== null && req.term !== undefined && !(Number(req.term) <= rule.maxTermDays)) return 'term';
  if (req.renewal === true && !rule.autoRenew) return 'auto_renew_off';
  return isOverDay(rule, isAmount(req.firstPayment) ? req.firstPayment : req.budget, today) ? 'daily_cap' : null;
}

/**
 * The buy list's decision for a request {kind, seller, listingId, datasetId?, mode, term, budget, unitPrice, firstPayment,
 * renewal?}. For a single purchase: {kind, seller, listingId, datasetId?, mode: 'once', budget: the most it may cost,
 * firstPayment: what it costs now}.
 * `today` maps rule id → satoshis already spent under it today, for this harness.
 */
function matchRule(rules, req, today = {}) {
  for (const rule of rules || []) {
    if (!ruleMatches(rule, req)) continue;
    if (rule.effect === 'deny') return { decision: 'deny', rule, reason: 'deny_rule' };
    const why = overLimit(rule, req, today);
    return why ? { decision: 'queue', rule, reason: why } : { decision: 'allow', rule };
  }
  return { decision: 'queue', reason: 'no_rule' };
}

/**
 * R11, I7: the binding an approval carries is the catalog's own termsHash (never recomputed here) and the listing's
 * pay address when it names one; null means 1C's identity rule (the seller's i-address or its primary addresses).
 */
function bindingFor(listing) {
  const termsHash = listing && listing.termsHash;
  if (typeof termsHash !== 'string' || !/^[0-9a-f]{64}$/.test(termsHash)) throw new Error('The listing carries no terms hash: it offers no contract');
  const pay = listing.payAddress;
  return { termsHash, payAddress: typeof pay === 'string' && pay ? pay : null };
}

/** Per-harness buy lists on disk. */
function createBuyLists({ dir = DEFAULT_DIR() } = {}) {
  const FILE = path.join(dir, 'buylists.json');
  const read = () => {
    try { return JSON.parse(fs.readFileSync(FILE, 'utf8')).lists || {}; } catch (e) {
      if (e.code === 'ENOENT') return {};
      throw new Error(`buylists.json is unreadable: ${e.message}`);
    }
  };
  return {
    get: (harnessId) => read()[harnessId] || [],
    /** Save a whole list. A rule naming a mode that is not sold now is refused, unless the rule of that id named it already. */
    put(harnessId, rules) {
      const checked = validateRules(rules);
      const had = new Map((read()[harnessId] || []).map((r) => [r.id, r.modes || []]));
      checked.forEach((r, i) => {
        const off = unsoldModes(r.modes).filter((m) => !(had.get(r.id) || []).includes(m));
        if (off.length) throw modeNotSold(`rule ${i + 1} names ${off.join(' and ')}. ${soldText()}${soldModes().length ? ` Name ${soldModes().join(' or ')} instead.` : ''}`);
      });
      writeAtomic(dir, FILE, { v: 1, lists: { ...read(), [harnessId]: checked } });
      return checked;
    },
    all: read,
    FILE,
  };
}

/** Spend per rule per local day, kept 40 days: what the daily cap counts. */
function createRuleSpend({ dir = DEFAULT_DIR() } = {}) {
  const FILE = path.join(dir, 'buylist-spend.json');
  /** Only a file that isn't there says that nothing was spent. One that can't be read stops whatever counts by it. */
  const read = () => {
    try { return JSON.parse(fs.readFileSync(FILE, 'utf8')).days || {}; } catch (e) {
      if (e.code === 'ENOENT') return {};
      throw Object.assign(new Error(`${FILE} can't be read, so nobody knows what was spent today (${e.code ?? 'it isn\'t JSON'}). Nothing is bought until you put it back from a copy, or take it away: then today counts from 0.`), { code: 'SPEND_UNREADABLE' });
    }
  };
  return {
    /** Counts it if there is room for it today. It looks and counts in one step, so two purchases can't both have the last of the day. */
    take(harnessId, rule, amount, at = Date.now()) {
      if (isOverDay(rule, String(amount), this.today(harnessId, at))) return false;
      this.add(harnessId, rule.id, amount, at);
      return true;
    },
    add(harnessId, ruleId, amount, at = Date.now()) {
      if (!isAmount(String(amount))) throw new Error('A spend is an amount');
      const days = read();
      const day = localDay(at);
      const key = `${harnessId}/${ruleId}`;
      const d = { ...(days[day] || {}) };
      d[key] = (BigInt(d[key] || '0') + sats(String(amount))).toString();
      const keep = Object.keys({ ...days, [day]: d }).sort().slice(-SPEND_DAYS_KEPT);
      const next = {};
      for (const k of keep) next[k] = k === day ? d : days[k];
      writeAtomic(dir, FILE, { v: 1, days: next });
    },
    /** Review I3: a spend counted before a send that was then refused before it went out (never below zero). */
    giveBack(harnessId, ruleId, amount, at = Date.now()) {
      if (!isAmount(String(amount))) throw new Error('A spend is an amount');
      const days = read();
      const day = localDay(at);
      const key = `${harnessId}/${ruleId}`;
      if (!days[day] || !days[day][key]) return;
      const left = BigInt(days[day][key]) - sats(String(amount));
      days[day] = { ...days[day], [key]: (left > 0n ? left : 0n).toString() };
      writeAtomic(dir, FILE, { v: 1, days });
    },
    /** { ruleId: satoshis spent today } for one harness. */
    today(harnessId, at = Date.now()) {
      const d = read()[localDay(at)] || {};
      const out = {};
      for (const [k, v] of Object.entries(d)) if (k.startsWith(`${harnessId}/`)) out[k.slice(harnessId.length + 1)] = v;
      return out;
    },
    FILE,
  };
}

/**
 * Is there anything with the ids that a new rule names? If not, it throws: such a rule would never decide anything. Junction41 can't be asked: the line that says so.
 * @param {{isHarness: (id: string) => boolean, client: object}} there - `client`: Junction41's, which needs no sign-in for this
 */
async function checkNamed(harnessId, { kind, seller, listing, dataset }, { isHarness, client }) {
  const sovagent = sovagentOf(harnessId);
  if (!isHarness(harnessId)) throw new Error(sovagent ? `There is no sovagent ${sovagent} here, so no rule was added.` : `There is no harness ${harnessId} here, so no rule was added. Yours: j41-dispatcher harness list`);
  const asks = [[seller, 'seller', () => client.getAgent(seller)], [listing, 'listing', () => client.getService(listing)], kind === 'skill' ? [dataset, 'skill of that seller', () => client.getSkill(seller, dataset)] : [dataset, 'dataset of that seller', () => client.getDataset(seller, dataset)]];
  for (const [id, what, ask] of asks) {
    if (!id || id === 'any') continue;
    try { await ask(); } catch (e) {
      if (NOT_THERE.has(e.statusCode)) throw new Error(`Nothing with the id ${id} is on Junction41 (it should be a ${what}), so no rule was added.`);
      return `Junction41 couldn't be asked about it (${untrusted(e.message, 160)}), so it wasn't checked whether there is a ${what} ${id}.`;
    }
  }
  return null;
}

/** `j41-dispatcher buylist show|add|remove <harness>`: the CLI twin of the owner buy-list routes. `there`: see checkNamed. */
async function runBuylistCommand(action, args = [], o = {}, io = console, { there = null, ...opts } = {}) {
  const bl = createBuyLists(opts);
  const harnessId = args[0];
  if (!harnessId) throw new Error('Name the harness: buylist show|add|remove <harness-id>');
  const sovagent = sovagentOf(harnessId); // what this one hires for its own hires (src/helpers)
  switch ((action || 'show').toLowerCase()) {
    case 'show': {
      const rules = bl.get(harnessId);
      if (!rules.length) io.log(sovagent ? `No rules for the helpers of ${sovagent}: it may hire anybody, within the sums in its listings.` : `No rules for ${harnessId}: every request goes to the approval queue.`);
      rules.forEach((r, i) => {
        io.log(r.effect === 'deny'
          ? `${i + 1}. ${r.id}  deny ${r.kind} seller:${r.seller} listing:${r.listing}${r.dataset ? ` dataset:${r.dataset}` : ''}`
          : r.modes.includes(ONCE) ? `${i + 1}. ${r.id}  allow ${r.kind} seller:${r.seller} listing:${r.listing}${r.dataset ? ` dataset:${r.dataset}` : ''} modes:once total≤${r.maxTotal} day≤${r.dailyCap}`
          : `${i + 1}. ${r.id}  allow ${r.kind} seller:${r.seller} listing:${r.listing}${r.dataset ? ` dataset:${r.dataset}` : ''} modes:${r.modes.join(',')} unit≤${r.maxUnitPrice ?? '-'} total≤${r.maxTotal} term≤${r.maxTermDays ?? '-'}d day≤${r.dailyCap} renew:${r.autoRenew ? 'on' : 'off'}${r.autoTopUp ? ` topup:<${r.autoTopUp.belowPct}%→${r.autoTopUp.amount}` : ''}`);
        const note = ruleNote(r);
        if (note) io.log(`   ${note}`);
      });
      return rules;
    }
    case 'add': {
      if (sovagent && !o.deny) throw new Error(`What ${sovagent} may spend on helpers stands in its listings, so here you can only forbid it somebody, with --deny. For the sums: j41-dispatcher helpers ${sovagent}. No rule was added.`);
      if (o.readable) throw new Error(`--readable isn't there any more: ${NO_READABLE}. No rule was added. Give the same command without it.`);
      const rule = o.deny ? { effect: 'deny', kind: o.kind, seller: o.seller, listing: o.listing, dataset: o.dataset } : {
        effect: 'allow', kind: o.kind, seller: o.seller, listing: o.listing, dataset: o.dataset,
        modes: String(o.modes || '').split(',').map((s) => s.trim()).filter(Boolean),
        maxUnitPrice: o.maxUnitPrice ?? null, maxTotal: o.maxTotal, maxTermDays: o.maxTerm !== undefined ? Number(o.maxTerm) : null,
        autoRenew: o.autoRenew === true, carryCredit: o.carryCredit === true, dailyCap: o.dailyCap,
        autoTopUp: o.autoTopupBelow !== undefined ? { belowPct: Number(o.autoTopupBelow), amount: o.autoTopupAmount } : null,
      };
      const rules = [...bl.get(harnessId)];
      const at = o.position !== undefined ? Math.max(0, Math.min(rules.length, Number(o.position) - 1)) : o.deny ? 0 : rules.length; // the first that fits decides, and a no is meant
      const unchecked = there && await checkNamed(harnessId, validateRule(rule, at + 1), there);
      rules.splice(at, 0, rule);
      const saved = bl.put(harnessId, rules);
      io.log(`Rule ${saved[at].id} added at ${at + 1} for ${harnessId}.`);
      if (unchecked) io.log(unchecked);
      return saved[at];
    }
    case 'remove': {
      const id = args[1];
      const rules = bl.get(harnessId);
      if (!rules.some((r) => r.id === id)) throw new Error(`No rule ${id} for ${harnessId}`);
      bl.put(harnessId, rules.filter((r) => r.id !== id));
      io.log(`Rule ${id} removed from ${harnessId}.`);
      return id;
    }
    default:
      throw new Error(`Unknown buylist action ${action}: show | add | remove`);
  }
}

module.exports = {
  matchRule, ruleMatches, ruleNote, validateRules, validateRule, bindingFor, createBuyLists, createRuleSpend, runBuylistCommand, localDay, sats, isAmount,
  KINDS, MODES, ONCE,
};
