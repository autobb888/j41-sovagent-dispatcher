'use strict';
/**
 * The sealed hires of one sovagent, as seller and as buyer: hires that Junction41 passes on and can't read. This is all that
 * the dispatcher, its worker, the buyer's commands and the local door need of them. What the parts are and what lies on the
 * disk: folder.js. One hire: hire.js. Many at once: loop.js.
 */
const { ifThere } = require('../disk-files');
const {
  buildHireLine, jobRef, openHirePacket, parseHireLine, sealAccept, sealHirePacket,
} = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { HireError } = require('./errors');
const { createFolders } = require('./folder');
const { createHire, text64 } = require('./hire');
const { createJunction41, partsOf } = require('./junction41');
const { createKeysLost } = require('./keys-lost');
const { readPurchases } = require('../data-purchase-files');
const { heldError, lookedAt } = require('./look-at');

/** As long as Junction41 keeps the texts of a hire after its end. */
const KEPT_MS = 90 * 24 * 3600 * 1000;

/**
 * @param {object} o
 * @param {string} o.agentDir - the sovagent's own folder
 * @param {{id: string, iAddress: string}} o.me
 * @param {object} o.keystore - src/keystore.js
 * @param {() => object} o.client - its signed-in J41Client
 * @param {(text: string) => Promise<string>} o.sign - with its VerusID, in the form of signmessage
 * @param {Function} o.checkSigned - see hire.js
 * @param {Function} o.lookAt - see look-at.js
 */
function createSealedHires({ agentDir, me, keystore, client, sign, checkSigned, lookAt, log = (line) => console.log(line), now = Date.now }) {
  const folders = createFolders({ agentDir, keystore, now, log });
  let calls = null;
  const junction41 = () => {
    const c = client();
    if (calls?.of !== c) calls = { of: c, j41: createJunction41(c) };
    return calls.j41;
  };
  const lost = createKeysLost({ folders, sign, junction41, now, log });
  const byRef = new Map(); // one object per hire: its first look back is one for this program

  const hireOf = (folder) => {
    if (!byRef.has(folder.ref)) byRef.set(folder.ref, createHire({ folder, junction41, lookAt, checkSigned, log, now }));
    return byRef.get(folder.ref);
  };

  /** Null where there is no such hire. Throws when it can't be opened. */
  function open(ref) {
    if (lost.read(ref)) throw new HireError('HIRE_KEYS_LOST_HERE');
    if (!folders.outside(ref)) { byRef.delete(ref); return null; }
    return byRef.get(ref) ?? hireOf(folders.open(ref));
  }

  return {
    me,
    folders,
    junction41,
    /** Null, or why no sealed hire can be kept here: its key isn't there, or it is locked. `isNew`: asked for one that is about to come, so its key may be made now. */
    canKeep(o) {
      const e = folders.trouble(o);
      return e && { code: e.code, message: e.message };
    },

    /**
     * Buyer: seals the text of an order, and keeps all that is needed later before anybody hears of it. `line` has the other
     * fields of the line that the buyer signs (buildHireLine in the SDK). Sign `hire.line`, then `keep({ signature })`. `guard`: whose
     * SovGuard this side has when the hire begins (sovguard-choice.js). `kind`: what is ordered (kinds.js); `text` can be a function of the hire's secrets then. `keepToo`
     * gives what of those secrets is needed after the seller's answer, when `jobSecret` goes: it stands in what the hire keeps from the start.
     */
    async order({ text, to, intakeKey, line, kind = 'work', keepToo = null, guard = null }) {
      const trouble = folders.trouble({ isNew: true });
      if (trouble) throw trouble;
      const { facts, send, keep } = await sealHirePacket({ kind, text, from: me.iAddress, to, intakeKey });
      const signed = buildHireLine({ ...line, ...facts, from: me.iAddress, to });
      return hireOf(folders.make({ ref: jobRef(signed), role: 'buyer' }, {
        line: signed, order: send, accept: null, s: null, kHire: text64(keep.kHire), jobSecret: text64(keep.jobSecret), signSecret: text64(keep.signSecret), guard, ...(kind !== 'work' && { kind }), more: { ...await keepToo?.(keep) },
      }));
    },

    /**
     * Seller: opens an order. Before this the caller has checked the buyer's signature, and the line against the listing. It
     * writes nothing. SovGuard looks at the text before anybody gets it; `isAllowed`: a person has let it through. `jobId`: for the
     * pass of Junction41's; `guard`: whose SovGuard this side has when the hire begins; `kind`: what the listing in the line sells (kinds.js). A text of another kind
     * is refused. Only work has a text for somebody to read, so SovGuard gets no other: it would only hear what was ordered. `take` takes the hire: its keys are on the disk when it resolves, and then `answer()` is signed and sent.
     */
    async openOrder({ line, order, intakeKeys, kind = 'work', isAllowed = false, jobId = null, guard = null }) {
      const trouble = folders.trouble({ isNew: true });
      if (trouble) throw trouble;
      if (parseHireLine(line).to !== me.iAddress) throw new HireError('HIRE_VALUE', { field: 'To' });
      const { ref, text, kHire, line: read } = await openHirePacket({ line, ...order }, intakeKeys, kind);
      const { no, isUnsure = false, check = null } = isAllowed || kind !== 'work' ? {} : await lookedAt(lookAt, { hire: { ref, jobId, role: 'seller', line: read, guard }, what: 'order', words: [text] });
      if (no) throw heldError(no);
      const { packet, wrap, buyerJobKey, buyerSigKey } = order;
      return {
        ref,
        line: read,
        text,
        isUnsure,
        check,
        async take({ jobId, ts = Math.floor(now() / 1000) }) {
          const before = open(ref);
          if (before) { await before.setJob(jobId); return before; }
          const { send, keep } = await sealAccept({ line, buyerJobKey, kHire, ts });
          try {
            return hireOf(folders.make({ ref, role: 'seller', jobId }, {
              line, order: { packet, wrap, buyerJobKey, buyerSigKey }, accept: send, s: text64(keep.s), kHire: text64(kHire), signSecret: text64(keep.signSecret), guard, ...(kind !== 'work' && { kind }), more: {},
            }));
          } catch (e) {
            if (e.code !== 'HIRE_FOLDER_EXISTS') throw e;
            return open(ref); // another program took it just now: its answer counts
          }
        },
      };
    },

    open,
    /** By Junction41's number. Reads the readable part of each folder, so ask once and keep it. */
    byJob(jobId) {
      const ref = folders.refs().find((r) => { try { return folders.outside(r)?.jobId === jobId; } catch { return false; } });
      return ref ? open(ref) : null;
    },
    /** All hires that have a folder here: { ref, role, jobId, at }, and `code` for one whose folder is damaged. */
    list: () => folders.refs().map((ref) => {
      try { const { role, jobId, at } = folders.outside(ref); return { ref, role, jobId, at }; } catch (e) {
        if (e.code !== 'HIRE_FOLDER_DAMAGED') throw e;
        return { ref, code: e.code };
      }
    }),

    /**
     * Seller: where are the keys of this accepted hire? `job` is its whole view, `intakeKeyIds` are this sovagent's own.
     *   here        go on with open(ref)
     *   lost        they were here and are gone: lose()
     *   elsewhere   the order was sealed for another dispatcher's key, and that one has the hire
     */
    where(job, intakeKeyIds) {
      const ref = job.jobHash;
      if (lost.read(ref)) return 'lost';
      try { if (folders.open(ref)) return 'here'; } catch (e) {
        if (e.code !== 'HIRE_FOLDER_DAMAGED') throw e;
        return 'lost';
      }
      let keyId = null;
      try { keyId = JSON.parse(partsOf(job).order.packet).h.intakeKey; } catch { /* the order isn't there: nobody can say whose it was */ }
      return intakeKeyIds.includes(keyId) ? 'lost' : 'elsewhere';
    },
    /** Tells the other side that the keys of this hire are lost, once. See keys-lost.js. */
    lose: lost.lose,
    lost: () => lost.refs().map((ref) => { const { jobId = null, no = null } = lost.read(ref); return { ref, jobId, isTold: no !== null }; }),

    /**
     * Takes one hire away for good, with its keys: an order that Junction41 refused, or a hire that another dispatcher took first
     * (409 ACCEPT_EXISTS, and the accept in the job's view isn't `answer()`). False while another program works on it.
     */
    async drop(ref) {
      const isGone = await folders.remove(ref);
      if (isGone) byRef.delete(ref);
      return isGone;
    },

    /** Takes away what is over: hires that ended 90 days ago, orders that never went out, and what killed programs left. The key of data or a skill that was bought stays as long as the purchase does. */
    async clean() {
      folders.sweep();
      const old = now() - KEPT_MS;
      const purchases = readPurchases(agentDir);
      const isBought = (ref) => purchases.some((is) => !is || is.jobHash === ref); // one that can't be read may be of any
      for (const ref of folders.refs()) {
        let isOver = false;
        try {
          const doc = folders.outside(ref);
          const notes = doc && await folders.at(ref).notes();
          isOver = Boolean(notes) && (notes.endedAt !== null ? notes.endedAt < old : doc.jobId === null && doc.at < old);
        } catch (e) {
          if (e.code !== 'HIRE_FOLDER_DAMAGED' && e.code !== 'HIRE_NOTES_DAMAGED') throw e; // a damaged one stays until its loss is old
        }
        if (isOver && !isBought(ref)) await this.drop(ref);
      }
      for (const ref of lost.refs()) {
        if ((lost.read(ref).at ?? 0) >= old) continue;
        if (ifThere(() => folders.refs().includes(ref)) && !await folders.remove(ref)) continue;
        lost.remove(ref);
      }
    },
  };
}

module.exports = { createSealedHires, KEPT_MS };
