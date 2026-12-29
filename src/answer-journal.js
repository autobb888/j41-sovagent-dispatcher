'use strict';
/**
 * Which buyer messages a hire's worker has answered, on disk in the job folder.
 *
 * A hire outlives its worker: a stop of the dispatcher sets it aside, and the next start gives it
 * a new worker. That one must answer what the buyer wrote in between, and nothing twice. The chat
 * alone cannot say it: messages are answered one after another, so an answer that stands after two
 * messages may belong to the first of them only. So the worker notes each message when it takes it,
 * just before it posts the answer (with the text), and once the answer is posted.
 *
 * `#greeting` and `#first` are the two things a worker says without being asked: the greeting, and
 * the answer to the hire's description (the first piece of work).
 *
 * The file is written by tmp + rename. A folder that cannot be written costs only the memory: the
 * next worker then decides from the chat (answeredByHistory).
 */
const fs = require('fs');
const path = require('path');

const JOURNAL_NAME = 'answered.json';
/** In the job folder while a stop sets this hire aside: a worker that is sent SIGTERM looks for it. */
const SET_ASIDE_MARK = 'set-aside';
/** In the job folder once the dispatcher ends this hire for good and takes the folder away. Only then does a worker that is sent SIGTERM sign that all is deleted. */
const OVER_MARK = 'over';
const GREETING = '#greeting';
const FIRST_WORK = '#first';
const MAX_ANSWERED = 1000;
// How far before the stop the look-back starts: the seller's clock and the platform's may differ.
const RESUME_MARGIN_MS = 5 * 60 * 1000;

/** The one line a worker says when its dispatcher stops. Never an answer, never the delivery. */
const SET_ASIDE_LINE = 'The seller is restarting their service. Your hire is not over: it goes on here '
  + 'when they are back, and anything you write until then will be answered. Its paid time keeps running in the meantime.';

function isSetAsideLine(text) {
  return /^The seller is restarting their service\. Your hire is not over\b/.test(String(text || '').trim());
}

/** Platform timestamps come as "2026-12-22 06:11:22.123456+00" or as ISO. NaN when unreadable. */
function platformMs(value) {
  if (typeof value === 'number') return value;
  if (!value) return NaN;
  let v = String(value).trim().replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00');
  if (!/(Z|[+-]\d{2}:?\d{2})$/.test(v)) v += 'Z';
  return Date.parse(v);
}

class AnswerJournal {
  constructor(file, data, existed) {
    this.file = file;
    this.existed = existed;
    this.openedAt = data.openedAt;
    this.answeredIds = data.answered;
    this.pending = data.pending; // id → createdAt (platform time), taken and not yet answered
    this.posting = data.posting; // { id, text, also } while an answer is being posted. `also`: other messages that it answers
    this.newest = data.newest; // platform time (ms) of the newest buyer message a worker took
    this._warned = false;
  }

  /** Reads the journal of an earlier worker, or starts one. A torn file counts as none. */
  static open(jobDir, now = Date.now()) {
    const file = path.join(jobDir, JOURNAL_NAME);
    let raw = null;
    try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { raw = null; }
    const ok = !!raw && typeof raw === 'object' && Array.isArray(raw.answered) && Number.isFinite(raw.openedAt);
    return new AnswerJournal(file, {
      openedAt: ok ? raw.openedAt : now,
      answered: ok ? raw.answered.filter((x) => typeof x === 'string') : [],
      pending: ok && raw.pending && typeof raw.pending === 'object' && !Array.isArray(raw.pending) ? raw.pending : {},
      posting: ok && raw.posting && typeof raw.posting.id === 'string' ? raw.posting : null,
      newest: ok && Number.isFinite(raw.newest) ? raw.newest : null,
    }, ok);
  }

  has(id) { return this.answeredIds.includes(id); }

  /** A buyer message reached the worker. Its time is the platform's: the look-back hangs on it. */
  saw(createdAt) {
    const at = platformMs(createdAt);
    if (!Number.isFinite(at) || at <= (this.newest || 0)) return;
    this.newest = at;
    this._write();
  }

  take(id, createdAt = null) {
    if (this.has(id) || Object.prototype.hasOwnProperty.call(this.pending, id)) return;
    this.pending[id] = createdAt;
    this._write();
  }

  /** Before the answer goes out: if the worker dies now, the chat decides whether it arrived. */
  startPosting(id, text, also = []) {
    this.posting = { id, text: String(text == null ? '' : text), ...(also.length ? { also } : {}) };
    this._write();
  }

  answered(...ids) {
    if (this.posting && ids.includes(this.posting.id)) {
      if (Array.isArray(this.posting.also)) ids.push(...this.posting.also);
      this.posting = null;
    }
    for (const id of ids) {
      delete this.pending[id];
      if (!this.has(id)) this.answeredIds.push(id);
    }
    if (this.answeredIds.length > MAX_ANSWERED) {
      const marks = this.answeredIds.filter((x) => x === GREETING || x === FIRST_WORK);
      this.answeredIds = [...marks, ...this.answeredIds.filter((x) => x !== GREETING && x !== FIRST_WORK).slice(-MAX_ANSWERED + 2)];
    }
    this._write();
  }

  /** Noted as answered, and there is nothing of it: the next worker does it. */
  again(id) {
    this.answeredIds = this.answeredIds.filter((x) => x !== id);
    this.take(id);
  }

  _write() {
    try {
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({
        openedAt: this.openedAt, answered: this.answeredIds, pending: this.pending, posting: this.posting, newest: this.newest,
      }), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch (e) {
      if (!this._warned) console.warn(`[RESUME] ${this.file} could not be written (${e.message}); after a restart the chat decides what was answered`);
      this._warned = true;
    }
  }
}

const squash = (s) => String(s || '').replace(/\s+/g, ' ').trim();

/**
 * What a worker that continues a hire has to do.
 *
 * @param {object} o
 * @param {AnswerJournal} o.journal
 * @param {number|null} o.setAsideAt     when the stop set the hire aside (null: an ordinary pause)
 * @param {Array}  o.messages            the chat from `resumeSince` on, both sides
 * @param {Array}  o.firstMessages       the beginning of the chat, both sides
 * @param {string} o.buyerId
 * @param {string[]} o.sellerIds
 * @param {boolean} [o.hasDelivery]
 * @param {(m) => boolean} o.isWork      a seller line that is real work (no greeting, no notice)
 * @param {string[]} [o.outboxTexts]     lines waiting for the dispatcher to seal and post them
 * @returns {{ firstWorkDone: boolean, greeted: boolean, unanswered: Array, settledIds: string[] }}
 */
function planResume({ journal, messages, firstMessages, buyerId, sellerIds, hasDelivery = false, isWork, outboxTexts = [] }) {
  const sellers = new Set((sellerIds || []).filter(Boolean));
  const sender = (m) => m && (m.senderVerusId || m.sender_verus_id);
  const all = [...new Map([...(firstMessages || []), ...(messages || [])].filter((m) => m && m.id).map((m) => [m.id, m])).values()]
    .sort((a, b) => platformMs(a.createdAt) - platformMs(b.createdAt));
  const sellerLines = all.filter((m) => sellers.has(sender(m)));

  // The answer that was going out when the worker died: in the chat (or in the outbox), it arrived.
  if (journal.posting) {
    const head = squash(journal.posting.text).slice(0, 200);
    const arrived = head !== '' && (sellerLines.some((m) => squash(m.content).startsWith(head))
      || outboxTexts.some((t) => squash(t).startsWith(head)));
    if (arrived) journal.answered(journal.posting.id);
  }

  // The journal decides about the first work when it knows about it: a greeting the model wrote
  // reads like work, and the paid first piece of work would never be done.
  const knowsFirst = journal.has(FIRST_WORK) || Object.prototype.hasOwnProperty.call(journal.pending, FIRST_WORK);
  const firstWorkDone = hasDelivery || (knowsFirst ? journal.has(FIRST_WORK) : sellerLines.some((m) => isWork(m)));
  const greeted = firstWorkDone || journal.has(GREETING) || sellerLines.some((m) => !isSetAsideLine(m.content));

  const unanswered = [];
  const settledIds = [];
  for (const m of (messages || []).filter((x) => x && x.id && (sender(x) === buyerId || x.isHelpers)) // what a helper brought is answered too
    .sort((a, b) => platformMs(a.createdAt) - platformMs(b.createdAt))) {
    if (journal.has(m.id)) { settledIds.push(m.id); continue; }
    const known = Object.prototype.hasOwnProperty.call(journal.pending, m.id);
    // A message the journal never saw, from before it was begun: a worker without a journal had
    // it. Anything that worker said afterwards counts as its answer (never answered twice).
    const before = !journal.existed || platformMs(m.createdAt) < journal.openedAt;
    if (!known && before && answeredByHistory(m, sellerLines, isWork)) { settledIds.push(m.id); continue; }
    unanswered.push(m);
  }
  return { firstWorkDone, greeted, unanswered, settledIds };
}

function answeredByHistory(message, sellerLines, isWork) {
  const at = platformMs(message.createdAt);
  return sellerLines.some((s) => platformMs(s.createdAt) > at
    && (isWork(s) || /^(I experienced an issue processing your message\.|I'm sorry, I can't share that information\.)/.test(String(s.content || '').trim())));
}

/**
 * Where the look-back starts (ms). `setAsideAt` is the seller's clock, which may be ahead of the
 * platform's by any amount, so the newest buyer message a worker took (platform time) counts too;
 * when none was taken yet, everything since the hire was made does.
 */
function resumeSince({ journal, setAsideAt = null, lastWorkerAt = null, hireFrom = null }) {
  const times = Object.values(journal.pending).map(platformMs).filter(Number.isFinite);
  const base = Number.isFinite(setAsideAt) ? setAsideAt : Number.isFinite(lastWorkerAt) ? lastWorkerAt : journal.openedAt;
  const known = journal.newest || (journal.existed ? hireFrom : null);
  return Math.min(base, ...times, ...(Number.isFinite(known) ? [known] : [])) - RESUME_MARGIN_MS;
}

/** When the last worker wrote the journal: the look-back of a pause that nobody dated. */
function journalWrittenAt(jobDir) {
  try { return fs.statSync(path.join(jobDir, JOURNAL_NAME)).mtimeMs; } catch { return null; }
}

/**
 * The chat from `sinceMs` on, oldest first. The platform pages by `since`, 100 at a time.
 * Throws when it cannot be read: a guess here answers twice or not at all.
 */
async function readChatSince(client, jobId, sinceMs, { maxPages = 20, attempts = 10, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const seen = new Map();
  let since = new Date(sinceMs).toISOString().replace('T', ' ').replace('Z', '');
  for (let page = 0; page < maxPages; page++) {
    let rows = null;
    for (let i = 1; rows === null; i++) {
      try {
        const res = await client.getChatMessages(jobId, { since, limit: 100 });
        rows = Array.isArray(res) ? res : (res && res.data) || [];
      } catch (e) {
        if (i >= attempts) throw new Error(`the chat could not be read (${e.message})`);
        await sleep(2000 * i);
      }
    }
    const fresh = rows.filter((m) => m && m.id && !seen.has(m.id));
    for (const m of fresh) seen.set(m.id, m);
    if (rows.length < 100 || fresh.length === 0) break;
    since = fresh.reduce((a, b) => (platformMs(b.createdAt) > platformMs(a.createdAt) ? b : a)).createdAt;
  }
  return [...seen.values()].sort((a, b) => platformMs(a.createdAt) - platformMs(b.createdAt));
}

module.exports = {
  JOURNAL_NAME, SET_ASIDE_MARK, OVER_MARK, GREETING, FIRST_WORK, SET_ASIDE_LINE, RESUME_MARGIN_MS,
  isSetAsideLine, platformMs, AnswerJournal, planResume, resumeSince, journalWrittenAt, readChatSince,
};
