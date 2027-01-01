'use strict';
/**
 * A sovagent that hires others for one of its hires, on its owner's own computer. This is the dispatcher's part of it: the worker asks (find, hire,
 * tell, finish), and what may be done is decided here, by what this side of the hire has on its own disk, the chain, and Junction41's state of the hire.
 *
 *   the buyer's yes     `Helpers:yes` in the line that they signed
 *   the owner's sums    `agent.helpers` in the offer that this line names: for all helpers of the hire together, and for a day of the listing
 *   who pays            the wallet that the owner chose (setting.js). It buys through the local door, which counts the sums and never asks anybody
 *
 * Each helper is noted in the hire before anything is ordered, so whatever is cut off and asked for again is the same purchase. Nothing here is
 * decided by what a worker, a helper or Junction41's list says about it.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { helperLimits, offerMinutes, readOffer } = require('@junction41/sovagent-sdk/dist/offers/index.js');
const { makeFolder } = require('../disk-files');
const { door: { reasons: REASONS }, doorTime, lengthOf } = require('../junction41-rules');
const { offerIn } = require('../order-facts');
const { isFit, partsOf } = require('../sealed-measure');
const { sessionMinutesFromTurnaround } = require('../session-length');
const { untrusted } = require('../untrusted');
const { markOf } = require('../warning-mark');
const { AT_WORK, circleOf, isHanging, isInTime, isTied, leftOf, lowerOf, namesOne, turnOf } = require('./checks');
const { satsOf } = require('../door/money');
const { sovagentOf } = require('./door-calls');
const { HelperError, SAME_OWNER, ownerWords } = require('./errors');

const AGAIN_MS = 30_000;
/** An ask that nobody could answer for so long is a no: a helper is never worth the hire. */
const UNSURE_MS = doorTime('unsure');
/** The model's answer to a hire waits so long for the lines that the buyer reads about it. */
const LINES_MS = 20_000;
const PAGE = 100;
/** So many pages of a category are looked through, and so many listings are shown of them. */
const PAGES = 10;
const SHOWN = 10;

/** Nobody could be asked: the same once more, in a while. */
const notNow = (code) => Object.assign(new Error('It can\'t be asked now'), { code, laterMs: AGAIN_MS });
const limitsIn = (hex) => { const read = hex ? readOffer(hex) : { ok: false }; return read.ok ? helperLimits(read.offer) : null; };
/** How long a hire of this listing is, in minutes, or null where it says nothing. `value`: its text on the chain. */
function minutesOf(value) {
  const offer = offerIn(value);
  return offer ? offerMinutes(offer) : sessionMinutesFromTurnaround(JSON.parse(value ?? '{}').turnaround);
}
const plain = (amount) => amount.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
/** The door's reasons that are about the helper itself, as the worker hears them. All others are the owner's to know. */
const THEIRS = {
  not_for_sale: 'It isn\'t for sale any more.', seller_unavailable: 'It takes no work now.', seller_revoked: 'It takes no work any more.', seller_declined: 'It said no.', seller_silent: 'It didn\'t answer in time.',
  seller_complained: 'It complained about this hire.', work_late: 'It is late.', refund_waits: 'It doesn\'t do its part any more.', refunded: 'It doesn\'t do its part any more.', failed: 'It couldn\'t do its part.',
  files_missing: 'What it sent can\'t be opened.', cancelled: 'It was taken back before it began.',
};
/** What was paid was hired, and never "couldn't be hired": else somebody else is paid for the same part. */
const PAID_WAITS = 'It is paid, and its work isn\'t here yet.';
const PAID_OVER = 'It was paid, and nothing more comes from it.';
const UNSURE = 'It isn\'t at work yet, and nobody can say now whether it will be.';
/** A no that is about the hire itself, and may be a yes once that goes on, is paid or takes longer. */
const OF_THE_HIRE = new Set(['HELPERS_HIRE_OVER', 'HELPERS_OFF', 'HELPERS_UNPAID', 'HELPERS_TIME']);
/** A seller's whole name as it is compared: `helper-1.sovagent`. */
const wholeOf = ({ qualifiedName, agentName }) => String(qualifiedName ?? agentName ?? '').trim().toLowerCase().replace(/@$/, '').replace(/\.vrsc(test)?$/, '');
/**
 * Which of these sellers are named here: 'whole' by all of their name (`helper-1.sovagent@`), 'part' by the part that is their own (`helper-1`), as long as no
 * other seller has the same. Of two with the same one neither is named, whatever they cost: they are 'one of several', and are shown with their whole names.
 */
function namedIn(text, sellers) {
  const said = [...String(text ?? '').toLowerCase().matchAll(/[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*/gu)].map(([name]) => name.replace(/\.vrsc(test)?$/, ''));
  const holders = new Map();
  for (const s of sellers) { const [own] = wholeOf(s).split('.'); holders.set(own, (holders.get(own) ?? new Set()).add(s.verusId)); }
  return (s) => {
    const whole = wholeOf(s);
    const [own] = whole.split('.');
    if (!own) return null;
    if (whole.includes('.') && said.includes(whole)) return 'whole';
    if (!said.includes(own)) return null;
    return holders.get(own).size > 1 ? 'one of several' : 'part';
  };
}
const RANK = { whole: 2, part: 2, 'one of several': 1 };
const wordsOf = (text) => [...new Set(String(text ?? '').toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [])];

/**
 * @param {object} o
 * @param {(sovagent: string) => object|null} o.hiresOf - its part of the sealed hires (sealed-hires/service.js), or null where it isn't run here for its own owner
 * @param {(sovagent: string) => {id: string, iAddress: string}|null} o.walletOf - who pays for its helpers, if somebody was chosen and is here
 * @param {object} o.calls - door-calls.js
 * @param {(agentInfo: object, job: object, hire: object) => Promise<{ok: boolean}>} o.inBlock - is the main hire paid, in a block? (work-payment-check.js)
 * @param {() => object} o.chain - the Verus node
 * @param {{of: (accounts: string[]) => Promise<Map>}} o.warnings
 * @param {(o: {category?: string, offset: number, limit: number}) => Promise<object>} o.getServices - Junction41's listings, asked without saying who asks
 * @param {() => Promise<{id: string, name: string}[]>} o.getCategories - its list of categories, asked likewise
 * @param {(listing: object) => {available: boolean, total: string|null}} o.saleOf - can it be bought here, and for how much?
 * @param {string[]} [o.common] - identities that stand behind many, and tie nobody together (Junction41's own)
 */
function createHelpers({ hiresOf, walletOf, calls, inBlock, chain, warnings, getServices, getCategories, saleOf, common = [], now = Date.now, log = () => {}, setTimer = setTimeout }) {
  const partsFor = (sovagent) => { const parts = hiresOf(sovagent); const wallet = parts && walletOf(sovagent); return wallet ? { parts, wallet } : null; };
  const notesOf = (hire) => hire.kept().helpers ?? [];
  const purchasesOf = (hire) => notesOf(hire).map((n) => calls.get(n.purchase)).filter(Boolean);

  // ── may somebody be hired for this hire? ────────────────────────────────────────────────────────────────────────

  /** The sums that hold now, or null where this hire has none: its buyer didn't say yes, or the owner takes it back. */
  async function limitsOf(parts, hire) {
    const { helpers, service } = hire.facts();
    const then = helpers === true ? limitsIn(hire.kept().offer) : null;
    return then && lowerOf(then, limitsIn((await parts.published.offer(service))?.value));
  }

  /** Everybody who could be behind one of these. */
  async function circlesOf(accounts) {
    const all = await Promise.all([...new Set(accounts)].map(async (account) => {
      const found = await chain().getIdentityNow(account);
      if (!found?.identity) throw notNow('HELPERS_WHO');
      return circleOf(found, common);
    }));
    return all.flat();
  }
  /** What keeps this one from helping (`fault`, see errors.js), or null. */
  async function faultOf(p, offer, mine) {
    const theirs = [p.seller, offer.runBy?.host, offer.runBy?.owner].filter(Boolean);
    const noted = await warnings.of(theirs);
    if (theirs.some((who) => noted.get(who) === undefined)) throw notNow('HELPERS_WARNINGS');
    if (markOf(offer.warning) || theirs.some((who) => markOf(noted.get(who)))) return 'warning';
    if (isTied(theirs, mine)) return 'takes_part';
    return isTied(await circlesOf(theirs), await circlesOf(mine)) ? 'belongs' : null;
  }

  /**
   * For the door, before it orders and once more before it pays: the sums that hold, or { cause, fault }. Throws where somebody couldn't be asked, and
   * then nothing is bought.
   * @param {object} p - the purchase, with `forHire` and `seller`
   * @param {{offer: object}} is - what the door found the helper's listing to be
   */
  async function look(p, { offer }) {
    const { sovagent, ref } = p.forHire;
    const own = partsFor(sovagent);
    if (!own) return { cause: 'HELPERS_OFF' };
    const { parts, wallet } = own;
    const hire = parts.sealed.open(ref);
    if (!hire || hire.role !== 'seller' || hire.kept().areHelpersClosed) return { cause: 'HELPERS_HIRE_OVER' };
    const limits = await limitsOf(parts, hire);
    if (!limits) return { cause: 'HELPERS_OFF' };
    const job = await parts.sealed.junction41().job(hire.jobId);
    if (job?.jobHash !== ref || !AT_WORK.has(job.status)) return { cause: 'HELPERS_HIRE_OVER' };
    const { from, amount, ts } = hire.facts();
    if (!(await inBlock(parts.agentInfo, job, { buyer: from, price: amount, orderedAt: ts })).ok) return { cause: 'HELPERS_UNPAID' };
    // Junction41 begins to count the time of a hire a moment after its payment. Before that nobody knows when it ends, and it is asked again.
    if (job.session && !job.session.endsAt) throw notNow('HELPERS_CLOCK');
    const minutes = minutesOf(offer.listing?.value);
    if (![hire.kept().endsAt, job.session?.endsAt].filter(Boolean).every((endsAt) => isInTime({ minutes, endsAt, now: now() })) || !job.session?.endsAt) return { cause: 'HELPERS_TIME' };
    const fault = await faultOf(p, offer, [parts.agentInfo.iAddress, wallet.iAddress, from]);
    return fault ? { cause: 'HELPERS_SELLER', fault } : limits;
  }

  /** The hire that a purchase is for, and what is noted of it there. */
  function placeOf(p) {
    const hire = hiresOf(p.forHire.sovagent)?.sealed.open(p.forHire.ref);
    const note = hire && notesOf(hire).find((n) => n.purchase === p.id);
    if (!note) throw Object.assign(new Error('The hire that this was bought for isn\'t here any more'), { code: 'HIRE_GONE' });
    return { hire, note };
  }
  /** The words of a purchase: they lie in the hire that it is for, encrypted like all of it. */
  const textOf = (p) => placeOf(p).note.text;

  /**
   * Who a helper is, as the buyer reads it in a message of this side: its VerusID, by our own node, and the name of its listing as somebody else's words. A
   * name of several words could read like a sentence of ours, so there only the i-address stands.
   */
  async function whoIs(p) {
    const its = await chain().getIdentityNow(p.seller).catch(() => null);
    if (!its) throw notNow('HELPERS_NAME');
    const name = /^[\p{L}\p{N}._-]{1,130}@$/u.test(its.name ?? '') ? `${its.name} (${p.seller})` : p.seller;
    return `${name}, with its listing "${untrusted(p.offer.listingName ?? p.listingId, 80).replace(/["“”„«»]/g, '\'')}"`;
  }
  /** Said to the buyer in the chat of the hire, once for each `id`. Throws while Junction41 doesn't have it. */
  async function sayNow(hire, id, text) {
    const is = await hire.say({ id, kind: 'chat', text });
    if (!is.sent) throw notNow(is.why ?? is.code);
  }
  /**
   * The words that go to a helper, all of them, before they go: only so the buyer can see what of theirs somebody else gets. Its messages have these ids; what
   * is too long for one comes in parts.
   */
  const shownAs = (id, no, text) => partsOf(`To helper ${no}: ${text}`).map((part, i, all) => ({ id: all.length > 1 ? `${id}-${i + 1}of${all.length}` : id, text: part }));
  async function showWords(hire, id, no, text) { for (const m of shownAs(id, no, text)) await sayNow(hire, m.id, m.text); }
  /**
   * For the door, right before the first order: the buyer reads in the chat who gets a part of their task, what it costs, and the part itself. Throws while
   * Junction41 doesn't have those messages, and then nothing is ordered. Said again they are the same messages; at another price the first is one more.
   */
  async function tellBuyer(p) {
    try { await tellLines(p); noLines.delete(p.id); } catch (e) { noLines.add(p.id); throw e; }
  }
  const noLines = new Set(); // purchases whose lines couldn't be sent when that was tried last
  async function tellLines(p) {
    const { hire, note } = placeOf(p);
    const who = await whoIs(p);
    const text = `I'm giving a part of this to helper ${note.no}: ${who}, for ${plain(p.offer.total)} ${p.offer.currency}. I pay that, you don't.`;
    const n = await hire.change((kept) => {
      const its = kept.helpers[note.no - 1];
      its.who = who;
      const said = (its.said ??= []);
      if (!said.includes(text)) said.push(text);
      return said.indexOf(text) + 1;
    });
    await sayNow(hire, `helper-${note.no}-said${n}`, text);
    await showWords(hire, `helper-${note.no}-task`, note.no, note.text);
  }
  /** Do its lines still come? The door notes that it begins right after them. What the model says of a helper stands behind them in the chat, unless they can't be sent or take too long. */
  const areLinesDue = (p) => p.state === 'placed' && !p.begun && !noLines.has(p.id) && now() - Date.parse(p.createdAt) < LINES_MS;
  /** They were told, and then nothing was ordered: they read that too. */
  async function takeBackWord(hire, note, p) {
    if (!note.said || note.isUnsaid || p.jobId || calls.isOpen(p) || !await hire.said(`helper-${note.no}-said1`)) return;
    await hire.say({ id: `helper-${note.no}-none`, kind: 'chat', text: `Helper ${note.no} wasn't hired after all, and got nothing from me: ${note.who}.` });
    await hire.change((kept) => { kept.helpers[note.no - 1].isUnsaid = true; });
  }

  /** Is there anything that its worker could ask for? Whether somebody may be hired now is looked at when it asks. */
  const mayHire = (sovagent, hire) => partsFor(sovagent) !== null && hire.facts().helpers === true && Number(hire.facts().amount) > 0 && limitsIn(hire.kept().offer) !== null;

  /** Who the buyer is goes to no helper. The worker looks for their i-address, and their name only our node has. */
  async function needNoBuyer(hire, text) {
    const { from } = hire.facts();
    const its = await chain().getIdentityNow(from).catch(() => null);
    if (!its) throw notNow('HELPERS_NAME');
    if (namesOne(text, { iAddress: from, name: its.name })) throw new HelperError('HELPERS_BUYER');
  }

  // ── what the worker asks for ────────────────────────────────────────────────────────────────────────────────────

  const allowed = async (sovagent, hire) => {
    const own = partsFor(sovagent);
    const limits = own && await limitsOf(own.parts, hire);
    if (!limits) throw new HelperError('HELPERS_OFF');
    return { ...own, limits };
  };

  /**
   * Somebody is hired because of the order, in the first round, or of the buyer's own last words: while nothing else went to the worker after them. That is
   * this side's own record, made before the worker has a thing, so it doesn't matter what the worker says about it.
   */
  const isBuyersTurn = (hire) => { const { turn } = hire.kept(); return turn === undefined ? (hire.kept().round?.no ?? 0) === 1 : turn !== null; };
  async function handed(hire, item) {
    if (hire.facts().helpers !== true) return;
    const turn = turnOf(item);
    if (turn !== undefined && turn !== hire.kept().turn) await hire.change((kept) => { kept.turn = turn; });
  }

  /** What the state of a purchase means, in our words, where that is about the helper. */
  function saysOf(p) {
    if (isHanging(p)) return p.paid.length ? PAID_WAITS : UNSURE;
    if (!p.reason) return null;
    if (p.reason === 'helper_refused' && !p.paid.length) return new HelperError(p.cause ?? 'HELPERS_NOT_HIRED').message;
    return THEIRS[p.reason] ?? (p.paid.length ? PAID_OVER : new HelperError('HELPERS_NOT_HIRED').message);
  }
  /** A purchase as the worker hears of it. */
  function shown(note, p) {
    return {
      no: note.no, seller: note.seller, listing: note.listing, name: p.offer?.listingName ? untrusted(p.offer.listingName, 80) : null, state: p.state, total: p.offer?.total ?? null, says: saysOf(p), isHanging: isHanging(p),
    };
  }
  /** What the worker doesn't hear, for the owner. */
  function tellOwner(hire, note, { reason, cause = null, fault = null }) {
    if (!reason || THEIRS[reason]) return;
    const words = ownerWords({ cause, fault });
    const said = reason === 'helper_refused' ? `it wasn't hired: ${words ?? cause}.${fault === 'belongs' ? ` ${SAME_OWNER}` : ''}` : `${REASONS[reason] ?? reason}${cause ? ` (${words ?? cause})` : ''}`;
    log(`[Helpers] ${hire.jobId}, helper ${note.no}: ${said}`);
  }

  const waits = new Map(); // an ask that can't be answered yet → since when
  /** What becomes of an ask. One that nobody can answer now is asked again, for so long; everything else that goes wrong is a no with its reason. */
  const asAnswer = async (hire, id, work) => {
    const key = `${hire.ref} ${id}`;
    const end = (code, result) => { waits.delete(key); return { isDone: true, code, result }; };
    try { return end(null, await work()); } catch (e) {
      if (['junction41_away', 'seller_busy'].includes(e.code) || e.laterMs !== undefined) {
        if (!waits.has(key)) waits.set(key, now());
        if (now() - waits.get(key) < UNSURE_MS) return { isDone: false, laterMs: e.laterMs ?? AGAIN_MS };
        const no = new HelperError(e.code === 'HELPERS_UNPAID' ? e.code : 'HELPERS_NOT_NOW');
        return end(no.code, { says: no.message });
      }
      if (e instanceof HelperError) return end(e.code, { says: e.message, ...e.more });
      if (e.status) { // a no of the door itself
        const no = new HelperError(String(e.code).startsWith('too_many') ? 'HELPERS_TOO_MANY' : 'HELPERS_NOT_NOW');
        log(`[Helpers] ${hire.jobId}: ${no.message} The local door says: ${e.message}`);
        return end(no.code, { says: no.message });
      }
      throw e;
    }
  };

  /** What the buyer paid has to stand in a block. A hire may have begun before that, and then an ask of its first minutes waits for it. */
  async function needPaid({ agentInfo, sealed }, hire) {
    const { from, amount, ts } = hire.facts();
    const job = await sealed.junction41().job(hire.jobId).catch(() => { throw notNow('HELPERS_HIRE'); });
    if (!AT_WORK.has(job?.status)) return; // the door's look says what is with it
    const is = await inBlock(agentInfo, job, { buyer: from, price: amount, orderedAt: ts });
    if (!is.ok && is.code !== 'HIRE_REFUND_WAITS') throw notNow('HELPERS_UNPAID');
  }

  /** The no that a purchase came to, for the worker. */
  function noOf(note, p) {
    const code = p.reason === 'helper_refused' ? p.cause : p.reason !== 'over_max_total' ? 'HELPERS_NOT_HIRED' : note.isAll ? 'HELPERS_LIMIT' : 'HELPERS_PRICE';
    const no = new HelperError(code);
    return Object.assign(no, { more: { ...shown(note, p), says: code === 'HELPERS_NOT_HIRED' && THEIRS[p.reason] ? `${no.message} ${THEIRS[p.reason]}` : no.message } });
  }

  /** One more helper, or the one that this ask made before. */
  async function engage(sovagent, hire, { id, seller, listing, text, maxTotal }) {
    let note = notesOf(hire).find((n) => n.id === id);
    if (!note) {
      if (text.length > lengthOf('text')) throw new HelperError('HELPERS_LONG');
      // Before anybody is asked: a wish that is kept while the node is away would go through once that part is here, for the same part. Which part a wish is for only the model knows.
      if (purchasesOf(hire).some(isHanging)) throw new HelperError('HELPERS_WAITS');
      await needNoBuyer(hire, text);
      const { limits } = await allowed(sovagent, hire);
      if (!isBuyersTurn(hire)) throw new HelperError('HELPERS_TURN');
      const same = notesOf(hire).find((n) => n.seller === seller && n.listing === listing && calls.isOpen(calls.get(n.purchase)));
      if (same) throw Object.assign(new HelperError('HELPERS_RUNNING'), { more: { no: same.no } });
      // A model may ask again and again for one that it can't have. Until the buyer writes again it is the same no, at no higher sum.
      const turn = hire.kept().turn ?? 0;
      const was = notesOf(hire).findLast((n) => n.seller === seller && n.listing === listing && n.turn === turn);
      const its = was && calls.get(was.purchase);
      if (its?.state === 'refused' && !OF_THE_HIRE.has(its.cause) && satsOf(maxTotal) <= satsOf(was.maxTotal)) throw noOf(was, its);
      const left = leftOf(limits.perHire, purchasesOf(hire));
      if (satsOf(left) === 0n) throw new HelperError('HELPERS_LIMIT');
      const isAll = satsOf(maxTotal) >= satsOf(left); // it may cost all that is left, and not only what the worker saw
      note = await hire.change((kept) => {
        const all = (kept.helpers ??= []);
        const key = `${hire.ref.slice(0, 32)}-${all.length + 1}`;
        const is = { no: all.length + 1, id, key, purchase: calls.numberOf(sovagent, key), seller, listing, text, maxTotal: isAll ? left : maxTotal, isAll, turn, at: new Date(now()).toISOString() };
        all.push(is);
        return is;
      });
    }
    let p = calls.get(note.purchase); // one that is there already isn't placed again: the door does one thing at a time with it, and that may be the lines
    if (!p) {
      await needPaid(hiresOf(sovagent), hire);
      p = await calls.place(sovagent, { idempotencyKey: note.key, seller: note.seller, listingId: note.listing, text: note.text, maxTotal: note.maxTotal },
        { sovagent, ref: hire.ref, jobId: hire.jobId, listing: hire.facts().service });
    }
    if (areLinesDue(p)) throw Object.assign(new Error('Its buyer doesn\'t have the lines about it yet'), { code: 'HELPERS_LINES', laterMs: 1000 });
    const is = shown(note, p);
    if (p.state !== 'refused') {
      if (!note.isTaken) await hire.change((kept) => { kept.helpers[note.no - 1].isTaken = true; });
      return is;
    }
    tellOwner(hire, note, p);
    throw noOf(note, p);
  }

  function helperOf(hire, no) {
    const note = notesOf(hire).find((n) => n.no === no);
    const p = note && calls.get(note.purchase);
    if (!p) throw new HelperError('HELPERS_NONE');
    return { note, p };
  }

  /**
   * Listings whose work can be bought sealed here, for what is left. Junction41 hears a category at most, and only one of its own: the words are looked for
   * on this computer, since they would say what the sealed hire is about, and so would a category that a model makes up.
   */
  async function find(sovagent, hire, { category = null, words = '' }) {
    const { parts, wallet, limits } = await allowed(sovagent, hire);
    const left = leftOf(limits.perHire, purchasesOf(hire));
    const rows = [];
    const categories = await getCategories().then((all) => all.filter((c) => /^[a-z0-9-]{1,60}$/.test(c?.id)), () => []);
    const wish = String(category ?? '').trim().toLowerCase();
    const its = categories.find((c) => c.id === wish || String(c.name).toLowerCase() === wish)?.id;
    for (let page = 0; page < PAGES; page++) {
      const got = await getServices({ ...(its ? { category: its } : {}), offset: page * PAGE, limit: PAGE }).catch(() => { throw notNow('HELPERS_LIST'); });
      const list = Array.isArray(got) ? got : got?.data ?? [];
      rows.push(...list);
      if (list.length < PAGE) break;
    }
    const mine = [parts.agentInfo.iAddress, wallet.iAddress, hire.facts().from];
    const wanted = wordsOf(words);
    const named = namedIn(words, rows);
    const fits = rows.filter((s) => !mine.includes(s.verusId) && s.sovguard !== true && !markOf(s.warning)).map((s) => ({ s, sale: saleOf(s) }))
      .filter(({ sale }) => sale.available && sale.takesSealedHires && satsOf(sale.total) <= satsOf(left))
      .map(({ s, sale }) => {
        const said = [s.name, s.description, s.category].map((v) => String(v ?? '').toLowerCase()).join(' ');
        return { s, sale, named: RANK[named(s)] ?? 0, hits: wanted.filter((word) => said.includes(word)).length };
      });
    const best = fits.filter((f) => !wanted.length || f.named || f.hits > 0).sort((a, b) => b.named - a.named || b.hits - a.hits || Number(satsOf(a.sale.total) - satsOf(b.sale.total))).slice(0, SHOWN);
    return {
      left, categories: categories.map((c) => c.id),
      found: best.map(({ s, sale }) => ({
        seller: s.verusId, listing: s.id, sellerName: untrusted(s.qualifiedName ?? s.agentName ?? '', 80), name: untrusted(s.name ?? '', 80), category: untrusted(s.category ?? '', 60), description: untrusted(s.description ?? '', 400), total: sale.total, minutes: sessionMinutesFromTurnaround(s.turnaround),
      })),
    };
  }

  /** It is done with, as far as that goes now: what was delivered is accepted, one that works is asked to stop, once, and what isn't paid is taken back. */
  async function letGo(hire, note, p) {
    if (!calls.isOpen(p)) return p;
    if (p.state === 'delivered') return calls.accept(p);
    if (calls.isUnpaid(p)) return calls.cancel(p);
    if (p.notHereSince) return p; // it is done, and lies at Junction41: there is nothing to stop
    if (!note.isStopped) {
      await calls.stop(p);
      await hire.change((kept) => { kept.helpers[note.no - 1].isStopped = true; });
    }
    return p;
  }

  async function tell(sovagent, hire, { id, no, text, as }) {
    const { note, p } = helperOf(hire, no);
    if (!isFit('chat', text)) throw new HelperError('HELPERS_LONG');
    if (!p.jobId || !calls.isOpen(p)) throw new HelperError('HELPERS_NOT_NOW');
    await needNoBuyer(hire, text);
    await showWords(hire, as, no, text);
    await calls.say(p, id, text);
    await hire.change((kept) => { kept.helpers[no - 1].wrote = id; });
    hiresOf(sovagent)?.seller.heard(hire.jobId); // what it wrote meanwhile may come now
    return shown(note, calls.get(p.id));
  }

  const asksOf = (sovagent) => ({
    find: (hire, o) => asAnswer(hire, o.id, () => find(sovagent, hire, o)),
    hire: (hire, o) => asAnswer(hire, o.id, () => engage(sovagent, hire, o)),
    /** Something more for a helper that works. Its buyer reads it first; where it doesn't get there after that, they read that too. */
    async tell(hire, { id, no, text }) {
      const as = `helper-${no}-${crypto.createHash('sha256').update(id).digest('hex').slice(0, 16)}`;
      const is = await asAnswer(hire, id, () => tell(sovagent, hire, { id, no, text, as }));
      if (is.code && isFit('chat', text) && await hire.said(shownAs(as, no, text)[0].id)) {
        await hire.say({ id: `${as}-none`, kind: 'chat', text: `My last message to helper ${no} didn't reach it.` }).catch((e) => log(`[Helpers] ${hire.jobId}, helper ${no}: its buyer couldn't be told that a message didn't reach it (${e.code ?? e.name}).`));
      }
      return is;
    },
    /** Done with it. With a rating it is reviewed too, once it is accepted; whether that goes out is the owner's to say, as for every program. */
    finish: (hire, { id, no, rating = null, text = null }) => asAnswer(hire, id, async () => {
      const { note, p } = helperOf(hire, no);
      const is = await letGo(hire, note, p);
      if (rating !== null && is.state === 'completed') await calls.review(is, { rating, ...(text ? { text } : {}) });
      return shown(note, calls.get(p.id));
    }),
  });

  // ── what comes of it ────────────────────────────────────────────────────────────────────────────────────────────

  const storedAs = (p, f) => crypto.createHash('sha256').update(`${p.id} ${p.delivery?.round ?? 0} ${f.no} ${f.sha256}`).digest('hex').slice(0, 32);
  /** Not what the worker had as the answer to its ask: that it is ordered, or that the door said no at once. */
  const isToTell = (note, p) => (p.begun || note.isTaken) && !['placed', 'paying'].includes(p.state);

  /**
   * What a helper wrote. Each message is a run of the model, so after one the next comes only once the worker wrote to it, or it delivered: then all that came
   * meanwhile, as one. How far it goes is noted before it is handed on, so that nothing is lost or said twice where this is cut off.
   * Its very first message, where that comes alone, doesn't count as such a word: a program says hello first, and its answer would wait behind that. It isn't kept
   * back until the next one comes: whoever begins with a question would wait for its answer until the end.
   */
  async function saidBy(hire, note, p, put) {
    const its = (change) => hire.change((kept) => change(kept.helpers[note.no - 1]));
    const since = `${note.wrote ?? ''} ${p.delivery?.round ?? 0}`;
    const heard = note.heard ?? 0;
    if (!note.says && ((p.lastNo ?? 0) <= heard || note.heardSince === since)) return;
    const all = (await calls.messages(p, heard)).filter((m) => !note.says || m.no <= note.says);
    const to = Math.max(heard, ...all.map((m) => m.no));
    const words = all.filter((m) => m.by === 'seller' && m.kind === 'chat' && m.text);
    if (!words.length) { await its((is) => { is.heard = to; delete is.says; }); return; }
    if (!note.says) await its((is) => { is.says = to; });
    const isFirst = !note.hasSpoken && words.length === 1;
    await put(`helper-${note.no}-m${to}`, { what: 'helper_says', ...shown(note, p), isFirst, text: words.map((m) => m.text).join('\n\n'), flagged: words.some((m) => m.flagged) });
    await its((is) => { is.heard = to; is.hasSpoken = true; if (!isFirst) is.heardSince = since; delete is.says; });
  }

  /** What is new of one helper, handed to `put(key, step)`, and noted once that has it. The same thing has the same key each time. */
  async function newsOf(hire, note, put) {
    let p = calls.get(note.purchase);
    if (!p) return;
    await takeBackWord(hire, note, p);
    for (const ask of p.asks.filter((a) => !a.code && a.what !== 'rework')) p = await calls.decline(p, ask.id); // the owner's sums are for what was agreed to
    if (isToTell(note, p) && p.jobId) await saidBy(hire, note, p, put);
    const round = p.delivery?.round ?? 0;
    const is = [p.state, p.reason, p.cause, isHanging(p), round].join(' ');
    if (!isToTell(note, p) || note.told?.is === is) return;
    const files = calls.files(p).map((f) => ({ stored: storedAs(p, f), name: f.name, type: 'application/octet-stream', size: f.size, no: f.no }));
    const n = (note.told?.n ?? 0) + 1;
    tellOwner(hire, note, p);
    if (files.length) await hire.change((kept) => { for (const f of files) (kept.helperFiles ??= {})[f.stored] = { purchase: p.id, no: f.no, round: p.delivery.round }; });
    // Its files may have come only after its time for a complaint was over. To the worker that is a delivery like every other: `completed` alone is no news to it.
    const state = p.state === 'completed' && round > (note.told?.round ?? 0) ? 'delivered' : p.state;
    await put(`helper-${note.no}-${n}`, { what: 'helper', ...shown(note, p), state, files: files.map(({ no: _, ...f }) => f) });
    await hire.change((kept) => { kept.helpers[note.no - 1].told = { is, n, round }; });
  }

  const toldNoDoor = new Set();
  /** For the owner, once for each thing that it keeps from being done in this run. */
  function noDoor(hire, what, then) {
    if (toldNoDoor.has(`${hire.ref} ${what}`)) return;
    toldNoDoor.add(`${hire.ref} ${what}`);
    log(`[Helpers] ${hire.jobId}: ${what}, because this dispatcher runs without its local door. The line with "[ControlAPI] Failed to start" says why. Mend that, and start the dispatcher again. ${then}`);
  }

  /** All that is new for this hire. A helper that can't be asked about now is asked about again, and doesn't hold up the hire. */
  async function news(sovagent, hire, put) {
    if (!notesOf(hire).length) return;
    if (calls.isMissing()) { noDoor(hire, 'nothing is heard of the helpers of this hire', 'Until then the hire goes on without them.'); return; }
    let isLater = false;
    const { delivery, round } = hire.kept();
    const isHandedIn = Boolean(delivery) && delivery.round === round?.no; // then nobody works on for it. Its worker asks for that itself, but may have ended before
    const lookAt = async (note) => {
      const p = calls.get(note.purchase);
      if (isHandedIn && p) await letGo(hire, note, p);
      await newsOf(hire, note, put);
    };
    for (const note of notesOf(hire)) {
      await lookAt(note).catch((e) => { isLater = true; log(`[Helpers] ${hire.jobId}, helper ${note.no}: ${e.code ?? e.name}. It is asked about again.`); });
    }
    if (isLater) setTimer(() => hiresOf(sovagent)?.seller.heard(hire.jobId), AGAIN_MS).unref?.();
  }

  /**
   * The hire is over, and nobody reads any more what its helpers bring: their files go, one that works is asked to stop, and what isn't paid is taken back.
   * All before it is signed that nothing of the hire is left with a worker. What was delivered stays as it is: it counts as accepted when its time is over.
   */
  async function close(hire) {
    if (!notesOf(hire).length || hire.kept().areHelpersClosed) return;
    if (calls.isMissing()) { // it ends all the same, for its buyer waits for that. It isn't noted as done, so the next start, which looks at every hire that lies here, does it
      noDoor(hire, 'this hire is over, and its helpers couldn\'t be told', 'Then one that still works is asked to stop, what isn\'t paid is taken back, and their files go from this computer. Until then nothing more is paid to them.');
      return;
    }
    if (!calls.isThere()) throw Object.assign(new Error('The local door isn\'t there yet'), { code: 'HELPERS_DOOR' }); // says no time, so each time it waits longer
    for (const p of purchasesOf(hire)) calls.closeFiles(p);
    for (const note of notesOf(hire)) {
      const p = calls.get(note.purchase);
      if (!p || p.state === 'delivered') continue;
      const { isDone, code } = await asAnswer(hire, `close-${note.no}`, async () => { await letGo(hire, note, p); });
      if (!isDone) throw notNow('HELPERS_CLOSE');
      if (code) log(`[Helpers] ${hire.jobId}, helper ${note.no}: this hire is over, and it couldn't be told that it isn't needed any more. If it wasn't paid yet, it won't be. To look at it: j41-dispatcher purchases`);
    }
    await hire.change((kept) => { kept.areHelpersClosed = true; delete kept.helperFiles; });
  }

  /** A file that a helper delivered, copied to `into` under the name that the worker knows it by. */
  async function getFile(hire, { stored, into }) {
    const { purchase, no, round } = hire.kept().helperFiles[stored];
    const p = calls.isMissing() ? null : calls.get(purchase);
    if (!p || p.delivery?.round !== round) throw Object.assign(new Error('This file isn\'t here any more'), { code: 'HIRE_FILE_NONE' });
    const f = calls.openFile(p, no);
    makeFolder(into);
    await pipeline(fs.createReadStream(null, { fd: f.fd }), fs.createWriteStream(path.join(into, stored), { mode: 0o600 }));
    return { size: f.size };
  }

  return {
    // for the door
    look, textOf, tellBuyer,
    isHelpers: (harnessId) => sovagentOf(harnessId) !== null,
    /** Who pays for this program of the door, or null: nobody was chosen, or the sovagent isn't here. */
    payerOf: (harnessId) => partsFor(sovagentOf(harnessId))?.wallet.id ?? null,
    nameOf: (harnessId) => `helpers of ${sovagentOf(harnessId)}`,
    /** Something changed in a purchase: its hire is looked at. */
    heard({ purchaseId }) {
      const { forHire } = (calls.isThere() && calls.get(purchaseId)) || {};
      if (forHire) hiresOf(forHire.sovagent)?.seller.heard(forHire.jobId);
    },
    /** For the hires of one sovagent: what its workers ask for, and what is due when something in a hire changes. */
    of: (sovagent) => ({ mayHire: (hire) => mayHire(sovagent, hire), asks: asksOf(sovagent), news: (hire, put) => news(sovagent, hire, put), handed, close, getFile, isFile: (hire, stored) => Object.hasOwn(hire.kept().helperFiles ?? {}, stored) }),
  };
}

module.exports = { createHelpers };
