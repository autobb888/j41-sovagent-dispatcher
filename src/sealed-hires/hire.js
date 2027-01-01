'use strict';
/**
 * One sealed hire, for whoever works on it: the running dispatcher, a command, or both at once. What only this side knows lies
 * encrypted in its folder (folder.js); what changes with each message stands in its notes.
 *
 * The notes: `frames` (what HireFrames remembers), `place` (all that Junction41 has up to here is dealt with), `said` (this
 * side's messages by the caller's own number), `look` (places to ask for again), `held`, `allowed`, `unsure` and `checks` (SovGuard), `events` (steps
 * that counted), `troubles`, `waits` (what all is waiting for), `closed`, `lostThere`, `endedAt`, `oldUntil` (what is before it may
 * have been handled before).
 */
const crypto = require('node:crypto');
const {
  HireFrames, hireFrameHash, jobKeys, openAccept, openPacketWithKey, packetKey, parseDeliver, parseHireFrame, parseHireLine, proveSale, showOrder,
} = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { awayLine, isAway } = require('./away');
const { HireError, codeOf } = require('./errors');
const { createFiles } = require('./files');
const { askAbout, lookedAt } = require('./look-at');
const { clearTrouble, lineFor, lookAgain, noteTrouble } = require('./notes');
const { createReceiver } = require('./receive');
const { createSender } = require('./send');

const bytes = (text) => new Uint8Array(Buffer.from(text, 'base64url'));
const text64 = (b) => Buffer.from(b).toString('base64url');
/** The hash of a message that can't be opened: it is there, and that is all that is known of it. Null where it is no message at all. */
const numberOf = (frame) => { try { return hireFrameHash(frame); } catch { return null; } };

/**
 * @param {object} o
 * @param {object} o.folder - of this hire (folder.js)
 * @param {() => object} o.junction41 - the calls (junction41.js)
 * @param {(question: object) => Promise<string>} o.lookAt - SovGuard's place (look-at.js)
 * @param {(o: {by: string, text: string, signature: string}) => Promise<boolean|null>} o.checkSigned - did that VerusID sign it? Null, or an error: can't be said now
 */
function createHire({ folder, junction41, lookAt, checkSigned, log, now }) {
  const { ref } = folder;
  const role = folder.role;
  const { line: lineText, guard = null, kind = 'work' } = folder.facts();
  const line = parseHireLine(lineText);
  let frames = null;
  let notesNow = null;

  /** This hire's messages. Its notes are the ones of the batch that runs; reading a message needs none. */
  function framesOf() {
    if (frames) return frames;
    const f = folder.facts();
    if (!f.s) throw new HireError('HIRE_NOT_ACCEPTED');
    frames = new HireFrames({
      keys: jobKeys(bytes(f.kHire), bytes(f.s), ref),
      role,
      signSecret: bytes(f.signSecret),
      otherSigKey: role === 'buyer' ? f.accept.sellerSigKey : f.order.buyerSigKey,
      now: () => Math.floor(now() / 1000),
      store: {
        async update(change) {
          const { state, result } = change(notesNow.frames);
          notesNow.frames = state;
          return result;
        },
      },
    });
    return frames;
  }

  const h = {
    ref,
    role,
    kind,
    folder,
    junction41,
    lookAt,
    checkSigned,
    now,
    frames: framesOf,
    isAccepted: () => Boolean(folder.facts().s),
    jobId() {
      if (!folder.jobId) throw new HireError('HIRE_NOT_ACCEPTED');
      return folder.jobId;
    },
    about: () => ({ ref, jobId: folder.jobId, role, line, guard, kind }),
    /** Whom the order pays where somebody runs the seller for them. What they answer to a dispute is the seller's answer. */
    owner: line.payTo.startsWith('i') && line.payTo !== line.to ? line.payTo : null,
    sideOf: (iAddress) => ({ [line.from]: 'buyer', ...(h.owner && { [h.owner]: 'seller' }), [line.to]: 'seller' }[iAddress] ?? null),
    /** What a message says, as a mark that tells nobody what it says. */
    mark: (what) => crypto.createHmac('sha256', bytes(folder.facts().kHire)).update(JSON.stringify(what)).digest('hex'),
    /** One change of the notes, with the messages: `work(frames, notes)`. */
    batch: (work) => folder.batch(async (notes) => {
      const f = framesOf();
      notesNow = notes;
      try { return await work(f, notes); } finally { notesNow = null; }
    }),
    /** Notes a trouble, and says it in the log: each message's own always, one that stays only once. `sentence`: instead of the one for its code. */
    note(notes, code, { no, slot, file, sentence } = {}) {
      if (noteTrouble(notes, code, { no, slot, now: now() }) || !slot) log(lineFor({ ref, jobId: folder.jobId }, code, no, file, sentence));
    },
  };
  const sender = createSender(h);
  const files = createFiles(h, sender);
  const receiver = createReceiver(h, sender);

  /** One entry to look at. Nothing is marked by it. `isHeldToo`: also what SovGuard holds back, for the person who decides about it. */
  async function shown(e, notes, { isHeldToo = false } = {}) {
    const place = { no: e.no, at: e.at };
    if (!e.frame) return { ...place, by: h.sideOf(e.by), event: e.event, text: e.text, signature: e.signature, ...(isAway(e) ? { away: awayLine(e.text) } : {}) };
    try {
      const { sender: by, kind, text, about, files: list, ts, hash } = framesOf().read(e.frame);
      const { commit } = parseHireFrame(e.frame).header;
      const message = { ...place, by, kind, ts, hash, commit, frame: e.frame };
      const held = notes.held.find((x) => x.hash === hash);
      const wasPassed = by === role || notes.allowed.includes(hash) || (!held && e.no <= notes.place && !notes.look.some((l) => l.no === e.no));
      if (held && !isHeldToo) return { ...message, code: held.code ?? 'SOVGUARD_STOPPED', why: held.why ?? null };
      const { no, isUnsure, check } = wasPassed || isHeldToo ? { isUnsure: notes.unsure.includes(e.no), check: (notes.checks ?? []).find((c) => c.no === e.no)?.check } : await lookedAt(lookAt, askAbout(h.about(), { kind, text, about, files: list }));
      if (no) return { ...message, code: no.code, why: no.why, ...(no.laterMs && { laterMs: no.laterMs }) };
      return { ...message, text, about, files: list, ...(isUnsure ? { flagged: true } : {}), ...(check ? { check } : {}), ...(isHeldToo && held ? { heldFor: { code: held.code ?? 'SOVGUARD_STOPPED', why: held.why ?? null } } : {}) };
    } catch (err) {
      if (err?.name !== 'SealedHireError') throw err;
      return { ...place, code: codeOf(err), unopened: numberOf(e.frame) };
    }
  }

  return {
    ref,
    role,
    dir: folder.dir,
    line: lineText,
    get jobId() { return folder.jobId; },
    get isAccepted() { return h.isAccepted(); },

    /** Buyer: what goes to Junction41 with the signed line (`signature`: once it is kept). The same bytes each time. */
    order() {
      const { order, more } = folder.facts();
      return { v: 2, line: lineText, signature: more.signature ?? null, ...order };
    },
    /** Seller: the accept, as it was made when the hire was taken. The same bytes each time. */
    answer() {
      if (role !== 'seller') throw new HireError('HIRE_WRONG_SIDE');
      return { v: 2, ...folder.facts().accept, signature: folder.facts().more.signature ?? null };
    },
    /** Seller: the same with this side's signature, which is made once and kept before it goes. */
    async signedAnswer(sign) {
      if (!folder.facts().more.signature) {
        const signature = await sign(this.answer().text);
        await this.change((kept) => { kept.signature ??= signature; });
      }
      return this.answer();
    },
    /** The text of the order, out of the folder. It lies readable nowhere. */
    orderText() {
      const { order, kHire } = folder.facts();
      return openPacketWithKey(line, order.packet, packetKey(bytes(kHire), line.hireNonce)).text;
    },
    /** What the line says, read. */
    facts: () => ({ ...line, dataTerms: { ...line.dataTerms } }),
    /** What was hired (kinds.js). */
    kind,
    /** Whose SovGuard this side had when the hire began: { kind, … }, or null for one from before. */
    guard: guard && { ...guard },
    /** What the caller wants to have again after a crash: plain JSON, kept encrypted. `signature` is this side's under its line. */
    keep: (more) => folder.change((facts) => { Object.assign(facts.more, more); }),
    kept: () => folder.facts().more,
    /** One change of that, among all programs that work on the hire: `work(more)` changes it. Gives back what `work` gives. */
    change: (work) => folder.change((facts) => work(facts.more)),
    encrypted: folder.encrypted,
    decrypted: folder.decrypted,
    hold: folder.hold,
    /** The number that Junction41 gave this hire. */
    setJob: (jobId) => folder.change((facts, doc) => {
      if (doc.jobId !== null && doc.jobId !== jobId) throw new HireError('HIRE_OTHER_JOB');
      doc.jobId = jobId;
    }),
    /**
     * Buyer: the seller's accept, before anything is paid. The caller has checked that the seller's VerusID signed `text`. This
     * checks all else, and saves the seller's part of the key. The first accept counts, now and later.
     */
    async accepted({ text, swrap, sellerSigKey, confirm }) {
      if (role !== 'buyer') throw new HireError('HIRE_WRONG_SIDE');
      const accept = { text, swrap, sellerSigKey, confirm };
      const isSame = (a) => ['text', 'swrap', 'sellerSigKey', 'confirm'].every((k) => a[k] === accept[k]);
      const f = folder.facts();
      if (f.accept) {
        if (!isSame(f.accept)) throw new HireError('HIRE_ACCEPT_OTHER');
        return;
      }
      const { s } = await openAccept({ line: lineText, ...accept }, { kHire: bytes(f.kHire), jobSecret: bytes(f.jobSecret) });
      await folder.change((facts) => {
        if (facts.accept && !isSame(facts.accept)) throw new HireError('HIRE_ACCEPT_OTHER');
        Object.assign(facts, { accept, s: text64(s) });
        delete facts.jobSecret; // it opens nothing else
      });
    },
    /** Both sides' keys for signatures, as checkDeliverParts, checkDisputeParts and verifyShown take them. */
    sigKeys() {
      const { order, accept } = folder.facts();
      return { ref, buyerSigKey: order.buyerSigKey, sellerSigKey: accept?.sellerSigKey ?? null };
    },

    say: sender.say,
    said: sender.said,
    /** Seller of data: the message with what was sold, { hash, frame }, which goes with its step and not by itself; and the same once more when Junction41 has another one with its number. */
    ready: sender.ready,
    sealAgain: sender.sealAgain,
    sendFiles: files.sendFiles,
    getFile: files.getFile,
    bringHere: files.bringHere,
    hasFilesToSend: files.hasMore,
    receive: receiver.receive,
    /** Sends all that waits, files first. As `flush` in send.js. */
    async push({ notice } = {}) {
      if (!h.isAccepted()) return { code: null };
      const now1 = await files.goOn();
      const now2 = await sender.flush({ notice });
      return now2.code ? now2 : now1;
    },

    /** What stands in the hire, to show it. It marks nothing as done and tells nobody anything. */
    async history({ after = 0, limit = 50 } = {}) {
      const page = await junction41().entries(h.jobId(), after, limit);
      const notes = await folder.notes();
      const entries = [];
      for (const e of page.entries) entries.push(await shown(e, notes));
      return { entries, more: page.more, next: entries.at(-1)?.no ?? after, last: page.last };
    },
    /** One message by its hash, for example the delivery that a signed line names. Null when Junction41 hasn't got it. */
    async find(hash, { isHeldToo = false } = {}) {
      const no = await junction41().placeOf(h.jobId(), hash);
      const e = no === null ? null : await junction41().entry(h.jobId(), no);
      return e?.frame && hireFrameHash(e.frame) === hash ? shown(e, await folder.notes(), { isHeldToo }) : null;
    },
    /** Opens a message of either side for a dispute: { frame, kf, content }. Nothing else gets readable by it. */
    show: (frame) => framesOf().show(frame),
    /** The same for the text of the order: { text, kd }. */
    showOrder: () => { const { order, kHire } = folder.facts(); return showOrder({ line: lineText, packet: order.packet }, bytes(kHire)); },
    /** Buyer of data or a skill: the proof of what was ordered and what the seller's signed line `deliver` stands for. With it Junction41 can read this order and open its data, and no other. */
    async proveSale(deliver) {
      const { order, kHire, more } = folder.facts();
      const hash = parseDeliver(deliver).delivery;
      const no = await junction41().placeOf(h.jobId(), hash);
      const e = no === null ? null : await junction41().entry(h.jobId(), no);
      if (!e?.frame || hireFrameHash(e.frame) !== hash) throw new HireError('DELIVERY_MISSING', { field: 'its message' });
      return proveSale({ line: lineText, packet: order.packet, kHire: bytes(kHire), ivk: new Uint8Array(Buffer.from(more.saleKey, 'hex')), deliver, delivery: framesOf().show(e.frame) }, this.sigKeys());
    },

    /** A person lets through what SovGuard holds back or hasn't checked: the hash of a message, or `stored` of a file. */
    async allow(hash) {
      if (!/^(?:[0-9a-f]{64}|[0-9a-f]{32})$/.test(String(hash))) throw new HireError('HIRE_VALUE', { field: 'hash' });
      await h.batch((_, notes) => {
        const held = notes.held.find((x) => x.hash === hash);
        if (!held && hash.length === 64 && notes.waits?.hash !== hash) throw new HireError('HIRE_MESSAGE_NONE');
        if (!notes.allowed.includes(hash)) notes.allowed.push(hash);
        if (!held) return;
        notes.held = notes.held.filter((x) => x !== held);
        const codeFor = (x) => x.code ?? 'SOVGUARD_STOPPED';
        if (!notes.held.some((x) => codeFor(x) === codeFor(held))) clearTrouble(notes, codeFor(held));
        if (held.no === null) return; // a file: whoever needs it asks for it again
        lookAgain(notes, held.no, codeFor(held), now());
        notes.look.find((l) => l.no === held.no).next = 0; // the next pass brings it
      });
    },

    /** The hire is over, or isn't any more. 90 days after its end the folder goes. */
    ended: (is) => folder.batch((notes) => { notes.endedAt = is ? notes.endedAt ?? now() : null; }),
    async status() {
      const n = await folder.notes();
      const isAccepted = h.isAccepted();
      const { missing = 0, notSeen = 0 } = isAccepted ? await h.batch((f) => f.status()) : {};
      return {
        ref, jobId: folder.jobId, role, isAccepted, place: n.place, unsent: n.frames?.unsent.length ?? 0, missing, notSeen, held: n.held, waits: n.waits ?? null,
        troubles: Object.values(n.troubles), closed: n.closed, isLostThere: n.lostThere, endedAt: n.endedAt,
      };
    },
    notes: () => folder.notes(),
  };
}

module.exports = { createHire, bytes, text64 };
