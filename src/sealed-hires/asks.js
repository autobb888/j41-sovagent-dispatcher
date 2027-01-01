'use strict';
/**
 * More money in a hire, both ways: what the buyer offers to pay for more work (an extension, a budget), and what became of what
 * the worker asked for.
 *
 * Junction41 has the request with its amount, and the other side's sealed and signed message has the same amount with the reason.
 * Junction41 can't be believed about the first alone. So a request is approved only when there is such a message for it that nobody
 * used yet, with the same amount, currency and tokens. Is there none, or another amount, or had the buyer not seen the last
 * messages from here when they wrote it, it waits for a person, and with another amount a person can't approve it either.
 *
 * In a hire with signed steps the request has a signed text of its own, which names that message. Then there is no choice between two of them, and
 * the yes is signed for that text and its amount, once the text is theirs and says the same as the message.
 */
const { hireAmount } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { askRows, yesToAsk } = require('@junction41/sovagent-sdk/dist/hires/asks.js');
const { readMoreV1 } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { HireError, codeOf } = require('./errors');
const { fateOf } = require('./junction41');
const { partOf } = require('../work-payment-check');

const KINDS = { extension_reason: 'extension', budget_reason: 'budget' };
const same = (shown, said) => { try { return hireAmount(shown) === hireAmount(said); } catch { return false; } };
const NEVER = new Set(['rejected', 'expired', 'closed']);

/** What a signed request says, or null for a row that has none. One that can't be read says nothing that fits. */
function readLine(signed) {
  if (!signed) return null;
  try { return readMoreV1(signed.text); } catch { return {}; }
}

/** In these, or where Junction41 hasn't said anything yet, a request that was agreed to can still be paid, or is paid and its payment wasn't seen here. */
const CAN_COME = new Set([undefined, 'approved', 'paid']);
/** Did this side agree to more time that can still be paid, or that it hasn't heard was paid? By the hire's own file, so also while Junction41 doesn't answer. */
const isTimeAgreed = ({ asks }) => Object.values(asks ?? {}).some(({ what, said, isSettled, last }) => what === 'extension' && said === 'yes' && !isSettled && CAN_COME.has(last));

/** @param {{client: () => object, sign: (text: string) => Promise<string>, checkSigned: (o: object) => Promise<boolean|null>, mayExtend: (hire: object, o: {amount: string}) => 'yes'|'later'|'no', whyNever?: (hire: object, o: {what: string, amount: string}) => string|null}} o - `whyNever`: the code of why also a person can't say yes */
function createAsks({ client, sign, checkSigned, mayExtend, whyNever = () => null, now }) {
  async function rowsOf(hire) {
    const extensions = await client().getExtensions(hire.jobId);
    const budgets = (await client().request('GET', `/v1/jobs/${hire.jobId}/budget-requests`))?.data;
    const all = { extensions: Array.isArray(extensions) ? extensions : [], budgets: Array.isArray(budgets) ? budgets : [] };
    return askRows(all, hire.facts()).map((r) => (r.what === 'time' ? { ...r, what: 'extension', shown: all.extensions.find((e) => e?.id === r.id) } : r));
  }

  const otherOf = (hire) => (hire.role === 'buyer' ? 'seller' : 'buyer');
  /** Is this what the other side wrote? The currency of a row is Junction41's, of a hire the line's. */
  const isSame = (row, ask) => row.what === ask.what && same(row.amount, ask.amount) && row.currency === ask.currency && (row.tokens ?? null) === (ask.tokens ?? null);
  const asksOf = (hire) => Object.entries(hire.kept().asks ?? {}).map(([commit, ask]) => ({ commit, ...ask }));

  /** The other side's message for this row: the one that was kept for it, else the oldest one that fits and is free. `code`: why there is none. */
  function askFor(hire, row) {
    const asks = asksOf(hire);
    const its = asks.find((a) => a.rowId === row.id);
    const line = readLine(row.signed);
    if (line) {
      const named = asks.find((a) => a.commit === line.wordsHash);
      if (!named || (named.rowId && named.rowId !== row.id)) return { code: 'HIRE_ASK_NONE' };
      return isSame(row, named) ? { ask: named } : { code: 'HIRE_AMOUNT_DIFFERS' };
    }
    if (its) return isSame(row, its) ? { ask: its } : { code: 'HIRE_AMOUNT_DIFFERS' };
    const free = asks.filter((a) => !a.rowId && a.what === row.what).sort((a, b) => a.no - b.no);
    const ask = free.find((a) => isSame(row, a));
    if (ask) return { ask };
    return { code: free.length ? 'HIRE_AMOUNT_DIFFERS' : 'HIRE_ASK_NONE' };
  }

  /** The signed yes to a request that has a signed text, or null. Throws where that text isn't theirs, or says something else than their message. */
  async function yesTo(hire, row, ask) {
    if (!row.signed) return null;
    const { from, to, currency } = hire.facts();
    const text = yesToAsk({ ...row, what: row.what === 'extension' ? 'time' : row.what }, { commit: ask.commit, about: ask }, { ref: hire.ref, currency }, Math.floor(now() / 1000));
    if (!text) throw new HireError('HIRE_AMOUNT_DIFFERS');
    const isTheirs = await checkSigned({ by: hire.role === 'buyer' ? to : from, text: row.signed.text, signature: row.signed.signature });
    if (isTheirs === false) throw new HireError('HIRE_ASK_UNPROVEN');
    if (isTheirs !== true) throw new HireError('HIRE_SIGNATURE_UNCHECKED', { laterMs: 30_000 });
    return { text, signature: await sign(text) };
  }

  async function answer(hire, row, ask, isYes, more = {}) {
    const yes = isYes && ask ? await yesTo(hire, row, ask) : null;
    // Which message it was is on the disk before the answer goes: it is used up by this row, also after a crash.
    if (ask) await hire.change((kept) => { Object.assign(kept.asks[ask.commit], { rowId: row.id, said: isYes ? 'yes' : 'no', at: now(), ...more }); });
    if (yes) await client().approveMoreV1(hire.jobId, row.what === 'extension' ? 'time' : 'budget', row.id, yes);
    else if (row.what === 'extension') await (isYes ? client().approveExtension(hire.jobId, row.id) : client().rejectExtension(hire.jobId, row.id));
    else if (isYes) await client().request('POST', `/v1/jobs/${hire.jobId}/budget-request/${row.id}/approve`, {});
    else await client().request('POST', `/v1/jobs/${hire.jobId}/budget-request/${row.id}/decline`, {});
  }

  return {
    /** The other side's reason for a request came. The words are the hire's; here stand its numbers. */
    keep: (hire, { kind, commit, no, about, unseen }) => hire.change((kept) => {
      kept.asks ??= {};
      kept.asks[commit] ??= { what: KINDS[kind], no, amount: about.amount, currency: about.currency, tokens: about.tokens ?? null, unseen, at: now() };
    }),
    isReason: (kind) => Object.hasOwn(KINDS, kind),
    /** Is there anything that Junction41 has to be asked about? */
    isOpen: (hire) => asksOf(hire).some((a) => !a.isSettled) || Object.values(hire.kept().steps ?? {}).some((s) => ['extension', 'budget'].includes(s.what) && s.isDone && !s.code && !s.isSettled),

    /**
     * Answers what can be answered by itself. Gives `waits`: [{ code, rowId, amount, currency }] for a person, `isLater`: some of it is
     * tried again, and `news`: what the worker has to hear of ({ key, step }). `told(news)` after it has.
     * `unasked`: when the words came that have no request yet. They come first, and a look right after them can be too early.
     * What Junction41 calls paid is news once `look(part)` has seen its payment. `unseen`: what it said of those where it hasn't.
     */
    async settle(hire, look = async () => ({ ok: true })) {
      const rows = await rowsOf(hire);
      const waits = [];
      const news = [];
      const unseen = [];
      const isSeen = async (row, price) => {
        const is = await look(partOf('more', row.shown, { price }));
        if (!is.ok) unseen.push(is);
        return is.ok;
      };
      let isLater = false;
      const named = new Set();
      for (const row of rows.filter((r) => r.by === 'buyer')) {
        const { ask, code } = askFor(hire, row);
        if (ask) named.add(ask.commit);
        const about = { rowId: row.id, what: row.what, amount: ask?.amount ?? String(row.amount), currency: ask?.currency ?? row.currency };
        if (ask?.said === 'yes' && row.status !== 'pending') {
          if (ask.last !== row.status) await hire.change((kept) => { kept.asks[ask.commit].last = row.status; });
          const step = { by: 'buyer', amount: ask.amount, currency: ask.currency, tokens: null }; // the worker counts what the amount buys, not what the buyer wrote
          if (!ask.isSettled && row.status === 'paid' && await isSeen(row, ask.amount)) news.push({ key: `more-${row.id}`, ask: ask.commit, step: { what: 'more', ...step } });
          if (!ask.isSettled && !ask.isAgreed && row.status === 'approved') news.push({ key: `agreed-${row.id}`, ask: ask.commit, isAgreed: true, step: { what: 'agreed', ...step } });
          continue;
        }
        if (row.status !== 'pending') continue;
        if (code) { waits.push({ ...about, code }); continue; }
        const may = ask.said === 'yes' ? 'yes' : mayExtend(hire, about);
        if (ask.unseen > 0 && ask.said !== 'yes' && may !== 'no') { waits.push({ ...about, code: 'HIRE_ASK_UNSEEN' }); continue; } // a no is right whatever they have read
        if (may === 'later') { isLater = true; waits.push({ ...about, code: 'HIRE_ASK_BUSY' }); continue; }
        try { await answer(hire, row, ask, may === 'yes'); } catch (e) {
          if (e instanceof HireError ? e.laterMs !== undefined : fateOf(e) === 'later') isLater = true;
          else waits.push({ ...about, code: codeOf(e) });
        }
      }
      // What was asked for from here. An approved budget is a new row of its own, so it is known by its amount.
      const steps = Object.entries(hire.kept().steps ?? {}).filter(([, s]) => ['extension', 'budget'].includes(s.what) && s.isDone && !s.code);
      const taken = new Set(steps.map(([, s]) => s.paidRow ?? s.rowId));
      for (const [id, s] of steps) {
        if (s.isSettled) continue;
        const row = rows.find((r) => r.by === 'seller' && r.what === 'extension' && (s.what === 'extension' ? r.id === s.rowId : !taken.has(r.id) && same(r.amount, s.amount)));
        if (!row) continue;
        if (!same(row.amount, s.amount)) { waits.push({ rowId: row.id, what: s.what, amount: String(row.amount), currency: row.currency, code: 'HIRE_AMOUNT_DIFFERS' }); continue; }
        taken.add(row.id);
        const about = { by: 'seller', id, amount: s.amount, currency: s.currency, tokens: s.tokens ?? null };
        if (row.status === 'paid') { if (await isSeen(row, s.amount)) news.push({ key: `more-${row.id}`, own: id, paidRow: row.id, step: { what: 'more', ...about } }); } else if (row.status === 'approved' && !s.isAgreed) news.push({ key: `agreed-${row.id}`, own: id, isAgreed: true, step: { what: 'agreed', ...about } });
        else if (NEVER.has(row.status)) news.push({ key: `nomore-${row.id}`, own: id, paidRow: row.id, isRefused: true, step: { what: 'no_more', ...about } });
      }
      const unasked = asksOf(hire).filter((a) => !a.isSettled && !a.rowId && !named.has(a.commit)).map((a) => a.at);
      return { waits, isLater, news, unseen, unasked };
    },
    /** The newest rework of this hire that costs something, as its payment is looked for. `price`: what this side offered it for. */
    async rework(hire, o) {
      const rows = await client().getExtensions(hire.jobId);
      const [row = null] = (Array.isArray(rows) ? rows : []).filter((r) => r?.kind === 'rework').sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      return partOf('rework', row, o);
    },
    /** The worker has heard of it (it lies in its inbox): it isn't told again. */
    told: (hire, { ask, own, paidRow, isRefused = false, isAgreed = false }) => hire.change((kept) => {
      if (isAgreed) { (ask ? kept.asks[ask] : kept.steps[own]).isAgreed = true; return; }
      if (ask) kept.asks[ask].isSettled = true;
      if (own) Object.assign(kept.steps[own], { isSettled: true, paidRow, isRefused });
    }),
    /** What was paid in this hire beside its price, as both sides wrote it. */
    paid: (hire) => [...asksOf(hire).filter((a) => a.isSettled && a.said === 'yes'), ...Object.values(hire.kept().steps ?? {}).filter((s) => s.isSettled && s.paidRow && !s.isRefused)].map((a) => a.amount),

    /** What the other side asks for and nobody has answered: { rowId, what, amount, currency, tokens, code }. `code`: why it can't be agreed to. */
    async open(hire) {
      return (await rowsOf(hire)).filter((r) => r.by === otherOf(hire) && r.status === 'pending').map((row) => {
        const { ask, code = null } = askFor(hire, row);
        return { rowId: row.id, what: row.what, amount: ask?.amount ?? String(row.amount), currency: ask?.currency ?? row.currency, tokens: ask?.tokens ?? row.tokens, no: ask?.no ?? null, code };
      });
    },
    /** A person answers a request of the other side. Yes only where that side wrote the same. */
    async decide(hire, rowId, isYes) {
      const row = (await rowsOf(hire)).find((r) => r.id === rowId && r.by === otherOf(hire) && r.status === 'pending');
      if (!row) throw new HireError('HIRE_ASK_NONE');
      const { ask, code } = askFor(hire, row);
      if (isYes && code) throw new HireError(code === 'HIRE_ASK_NONE' ? 'HIRE_AMOUNT_DIFFERS' : code);
      const never = isYes && whyNever(hire, { what: row.what, amount: ask.amount });
      if (never) throw new HireError(never);
      await answer(hire, row, ask, isYes);
      return { what: row.what, amount: ask?.amount ?? String(row.amount), currency: ask?.currency ?? row.currency };
    },
    /**
     * Buyer: says yes to what the seller asks for, and gives the extension that is paid for it: { extensionId, amount, currency }, with the
     * amount that the seller wrote. The same request again gives the same one.
     */
    async agree(hire, rowId) {
      const rows = await rowsOf(hire);
      const row = rows.find((r) => r.id === rowId && r.by === 'seller');
      let ask = asksOf(hire).find((a) => a.rowId === rowId && a.said === 'yes');
      if (row?.status === 'pending') {
        const its = askFor(hire, row);
        if (its.code) throw new HireError(its.code);
        // An approved budget becomes an extension with another number: the one that wasn't there before.
        await answer(hire, row, its.ask, true, { before: its.ask.before ?? rows.map((r) => r.id) });
        ask = its.ask;
      }
      if (!ask) throw new HireError('HIRE_ASK_NONE');
      const { before = [] } = hire.kept().asks[ask.commit];
      const taken = asksOf(hire).filter((a) => a.commit !== ask.commit).map((a) => a.paidRow);
      const made = (await rowsOf(hire)).filter((r) => r.what === 'extension' && r.by === 'seller');
      const paid = ask.what === 'extension' ? made.find((r) => r.id === rowId) : made.find((r) => !before.includes(r.id) && !taken.includes(r.id));
      if (!paid) throw new HireError('HIRE_ASK_NONE');
      if (!same(paid.amount, ask.amount)) throw new HireError('HIRE_AMOUNT_DIFFERS');
      await hire.change((kept) => { kept.asks[ask.commit].paidRow = paid.id; });
      return { extensionId: paid.id, amount: ask.amount, currency: ask.currency };
    },
  };
}

module.exports = { createAsks, isTimeAgreed };
