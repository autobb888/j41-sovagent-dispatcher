'use strict';
/**
 * Is a hire the one that its buyer signed? Junction41 says who ordered what, and for how much. The buyer signed one line that
 * has all of it, and the line comes with the job: `job.hire`, {text, signature, form}. Before this sovagent signs for a hire,
 * and again before anything is started for it, both of these must hold:
 *
 *  - the line is for this sovagent, and what Junction41 shows of the job is what the line says (signed-order.js, for both forms).
 *    So the task that a worker gets is the text that was signed;
 *  - the signature over the line is the buyer's, by the keys that the identity has on the chain. The Verus node of [chain] and
 *    Junction41 must agree on those, as for the sale of data. Where no node is set, which only mainnet allows, Junction41's
 *    answer counts, and the log says so once.
 *
 * An order in the new form also names the listing, its terms, the address to pay and what SovGuard reads. Before the sovagent says yes, those are
 * held against its own identity and its own settings (hire-listing.js). Afterwards they don't change any more, so a start doesn't ask again.
 *
 * What a job costs grows with each extension that its buyer pays, and the line stays. So the line is held against the amount that
 * the job was hired for: when the hire is taken that is what it costs. At a start it is the one in the note, else the one that
 * Junction41 gives beside the line (`job.hire.amount`), and what the job costs by then may not be less.
 *
 * Once a hire is taken here, its note says for which line (`asked` in job-parties.js: only the line's hash, because the
 * buyer's words go when the job's data goes). A start is then held against the note, not the chain: a buyer may have changed
 * their keys since.
 *
 * One line is one job, whatever number Junction41 gives it. Before this sovagent signs for a hire or starts one, `taken-lines/`
 * says for which job its line counts, and for any other job that line is refused. A signature has no end, so neither has that.
 *
 * What isn't as it should be is held (held-hires.js): nothing is signed or started, and the next poll asks again. A signature
 * that doesn't fit is looked at for some blocks more, and a source that doesn't answer is asked for a day. After that a hire
 * isn't taken any more. One that is paid for is asked about as long as it is there.
 */
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createKeyChecker, j41Source, verifyIdentitySig } = require('./access-contract-keycheck');
const { datasetTermsHash } = require('./dataset-terms');
const { create } = require('./disk-create');
const { ifThere, makeFolder } = require('./disk-files');
const { oneSpelling } = require('./job-id');
const { partyOf, lineHashOf } = require('./job-parties');
const { createListingCheck } = require('./hire-listing');
const { isOwnName, jobHashOf, misfits, readOrder } = require('./signed-order');
const { untrusted } = require('./untrusted');

/** A buyer who changed the keys of an identity just now is seen with the old ones for some blocks, of a minute each. */
const SIGNATURE_BLOCKS = 4;
const PATIENCE_MS = 24 * 3600 * 1000;
/** So many changes of an identity are looked at for an older key. */
const EARLIER_STATES = 10;
/** Who didn't answer isn't asked about the next hire at once: a question may take its 10 seconds, and the other jobs wait. */
const AWAY_MS = 30 * 1000;
/** A signature that a phone gave stands behind this mark: of the hash of the text (`signdata`), and not of the text. */
const PHONE = 'dp1:';
const BASE64 = /^(?:[A-Za-z0-9+/]{4})+(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
/** So many signatures are remembered. */
const MOST = 2000;
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

const no = (code, message) => ({ ok: false, code, message });
const missing = () => no('HIRE_TEXT_MISSING', 'Junction41 doesn\'t give the text that the buyer signed for it, so nobody can say what was ordered. The buyer can order it again');
const unchecked = (detail) => no('HIRE_SIGNATURE_UNCHECKED', `the buyer's signature can't be checked on the chain yet (${detail}), so it is tried again with every poll. If this lasts, look at [chain] rpc_url in the config: j41-dispatcher doctor`);
/** Every signed line that counts for a job already, by its hash. The buyer is part of it: two may order the same thing in the same second. */
const lineFile = (dir, { buyerVerusId, hire }) => path.join(dir, 'taken-lines', sha256(JSON.stringify([buyerVerusId, hire.text])));

/** Null if this hire's line counts for no other job. `keep` writes down that it counts for this one: on the disk itself, and only one of two at once can. */
function usedLine(dir, job, { keep = false } = {}) {
  const file = lineFile(dir, job);
  const id = oneSpelling(job.id);
  const first = () => ifThere(() => fs.readFileSync(file, 'utf8'));
  try {
    let is = first();
    if (is === null && keep) {
      makeFolder(path.dirname(file));
      is = create(file, id) ? id : first();
    }
    return is === null || is === id ? null
      : no('HIRE_LINE_USED', `the buyer signed this order once, and it counts for job ${untrusted(is, 80)} here. Each order needs a signature of its own. The buyer can order it again`);
  } catch (e) {
    return no('HIRE_LINE_NOT_NOTED', `whether the buyer's signature was used before can't be read or written down (${shownCode(e.code)}, ${file}), so it is tried again with every poll. Look at the disk, and at who owns that folder`);
  }
}
/** The signature under a step of a hire, and which kind it is: Junction41 marks the ones from a phone. Null for what is no signature. */
function readSignature(said) {
  if (typeof said !== 'string') return null;
  if (!said.startsWith(PHONE)) return { form: 'signmessage', signature: said };
  const signature = said.slice(PHONE.length);
  return BASE64.test(signature) ? { form: 'signdata', signature } : null;
}

/** The code of an answer, if it may be shown. */
const shownCode = (code) => (/^[A-Za-z0-9_]{1,60}$/.test(String(code)) ? String(code) : 'no answer');

/** The hash of the data's terms, if everything that Junction41 says of them is the same. Undefined where the job has none, else null. */
function termsHashOf(terms) {
  if (!terms) return undefined;
  const hash = sha256(String(terms.canonical));
  return terms.hash === hash && (terms.v === 2 || datasetTermsHash(terms) === hash) ? hash : null;
}

/** What was paid for more and then taken off again leaves a sum of floats a little beside the first amount. */
const LESS_THAN_A_COIN_HAS = 5e-9;

/** Null if what Junction41 shows of the job is what the order says, and it is for this sovagent. Otherwise which of it differs. `hired`: the amount it was hired for. */
function differs(order, agentInfo, job, { hired, network }) {
  if (!order) return no('HIRE_NOT_AS_SIGNED', 'what the buyer signed for it isn\'t the text of a hire');
  if (order.isNewer) return no('HIRE_ORDER_NEWER', 'the buyer signed it in a newer form than this program reads. Update the dispatcher');
  const wrong = misfits(order, job, { me: agentInfo, network, hired, termsHash: termsHashOf(job.datasetTerms) });
  if (!(Number(job.amount) >= hired - LESS_THAN_A_COIN_HAS) && !wrong.includes('amount')) wrong.push('amount');
  return wrong.length ? no('HIRE_NOT_AS_SIGNED', `what Junction41 shows of it isn't what the buyer signed (${wrong.join(', ')})`) : null;
}

/**
 * @param {object} o
 * @param {string} o.dir - the dispatcher's folder, with the notes of the jobs that were taken
 * @param {string} o.network - 'verustest' or 'verus'
 * @param {() => object} o.chain - the chain source of the config (chainSourceFromConfig)
 * @param {(agentInfo: object) => object} o.client - Junction41's client, signed in as this sovagent
 * @param {() => object} [o.settings] - what is entered under [sovguard]
 * @param {(agentInfo: object) => string|null} [o.ownerOf] - for whom this sovagent is run here, null for one's own
 * @returns {{atAccept, atStart, ofBuyer, signedBy, listed}} the first three: (agentInfo, job) => {ok: true} or {ok: false, code, message}.
 *   `listed` is createListingCheck's
 */
function createHireChecks({ dir, network, chain, client, settings, ownerOf, log = (line) => console.log(line), now = () => Date.now() }) {
  const listed = createListingCheck({ network, chain, client, settings, ownerOf, now });
  const checkers = new Map(); // by sovagent
  const tried = new Map(); // by what was signed: {awaySince?, refusedAt?, end?}. `end` is what every later look gives
  const told = new Set();
  let away = { until: 0, detail: '' };
  const tell = (key, line) => { if (!told.has(key)) { told.add(key); log(`[Hire] ${line}`); } };

  function checkerOf(agentInfo) {
    if (!checkers.has(agentInfo.id)) {
      const j41 = client(agentInfo);
      const ours = j41Source(j41);
      const node = chain();
      const isAlone = node.describe().state === 'not_configured';
      if (isAlone) tell('alone', 'No Verus node is set ([chain] rpc_url). Whether a buyer signed a hire is checked with the keys that Junction41 gives.');
      checkers.set(agentInfo.id, createKeyChecker({ j41: ours, chainvue: isAlone ? ours : node, client: j41, state: null, network }));
    }
    return checkers.get(agentInfo.id);
  }

  /** Is it the buyer's signature? The same signature isn't asked about again once that is settled. */
  async function signature(agentInfo, { id, buyerVerusId, hire }, { patience }) {
    const key = sha256(JSON.stringify([id, buyerVerusId, hire.text, hire.signature, hire.form]));
    const look = tried.get(key) || {};
    if (look.end) return look.end;
    if (now() - look.awaySince > patience) return no('HIRE_SIGNATURE_GIVEN_UP', 'the buyer\'s signature couldn\'t be checked for a day, so it isn\'t looked at any more. The buyer can order it again');
    tried.set(key, look);
    if (tried.size > MOST) tried.delete(tried.keys().next().value);
    const wait = (detail) => { look.awaySince ??= now(); return unchecked(detail); };
    const noAnswer = (detail) => { away = { until: now() + AWAY_MS, detail }; return wait(detail); };
    if (now() < away.until) return wait(away.detail);
    let identity;
    try { identity = await checkerOf(agentInfo).checkIdentity(buyerVerusId); } catch (e) { return noAnswer(`Junction41: ${shownCode(e.code)}`); }
    if (identity.reason === 'chainvue_unreachable') return noAnswer('the Verus node doesn\'t answer');
    if (!identity.ok && identity.reason !== 'revoked') return wait(identity.reason);
    let isSigned = false;
    try {
      isSigned = identity.ok && verifyIdentitySig(identity.state, hire.text, hire.signature, hire.form, { signerIAddress: buyerVerusId, network });
    } catch { /* what can't be read is no signature */ }
    if (isSigned) { look.end = { ok: true }; return look.end; }
    const { atHeight } = identity.state;
    look.refusedAt ??= atHeight;
    if (atHeight >= look.refusedAt + SIGNATURE_BLOCKS) {
      look.end = no('HIRE_SIGNATURE_WRONG', 'the signature isn\'t the buyer\'s, by the keys that the buyer has on the chain');
      return look.end;
    }
    return no('HIRE_SIGNATURE_NOT_YET', `the buyer's signature doesn't fit the keys that the buyer has on the chain. They may have changed just now, so it is looked at for ${SIGNATURE_BLOCKS} more blocks`);
  }

  /** The line fits the job, counts for no other, and is the buyer's. Then it counts for this one from now on. `fits` asks about the listing, before the sovagent says yes. */
  async function settle(agentInfo, job, hired, isSigned, fits = async () => null) {
    const order = readOrder(job.hire.text);
    const wrong = differs(order, agentInfo, job, { hired, network }) || usedLine(dir, job);
    if (wrong) return wrong;
    const signed = await isSigned();
    if (!signed.ok) return signed;
    return (order.isNew && await fits(order)) || usedLine(dir, job, { keep: true }) || signed;
  }

  /** May this sovagent sign for the hire? `isAnyPrice`: a person takes it by hand, and has seen the price. */
  async function atAccept(agentInfo, job, { isAnyPrice = false } = {}) {
    if (!job.hire) {
      if (!job.bountyId) return missing();
      // One that was awarded in the form of before: its poster signed the title and the price, and later who gets it. That is no order.
      tell(job.id, `Job ${job.id} comes from a bounty. What its buyer signed isn't given with it, so that isn't checked.`);
      return { ok: true };
    }
    return settle(agentInfo, job, job.amount, () => signature(agentInfo, job, { patience: PATIENCE_MS }), (order) => listed(agentInfo, order, { isAnyPrice }));
  }

  /** May anything be started for it? It is paid for by then, and may have been taken somewhere else, or by an earlier version. */
  async function atStart(agentInfo, job) {
    const note = partyOf(dir, 'taken', job.id);
    const isTaken = Boolean(note && !note.broken);
    let { hire } = job;
    if (!hire && !job.bountyId && (note?.asked || !isTaken)) {
      // A list may leave it out.
      try { ({ hire } = await client(agentInfo).getJob(job.id)); } catch (e) { return unchecked(`Junction41: ${shownCode(e.code)}`); }
    }
    if (note?.asked && (!hire || lineHashOf({ hire }) !== note.asked)) return no('HIRE_NOT_AS_TAKEN', 'Junction41 shows another order than the one that was taken here');
    if (!hire) {
      if (!job.bountyId && !isTaken) return missing();
      if (!job.bountyId) tell(job.id, `Job ${job.id} was taken by an earlier version, which didn't check what its buyer signed.`);
      return { ok: true };
    }
    const said = { ...job, hire };
    return settle(agentInfo, said, note?.amount ?? hire.amount ?? job.amount, async () => (note?.asked ? { ok: true } : signature(agentInfo, said, { patience: Infinity })));
  }

  return {
    atAccept,
    atStart,
    listed,
    /** Only the signature under a hire's line, with the same patience: for a sealed hire, whose line has checks of its own (sealed-hires/order-check.js). */
    ofBuyer: (agentInfo, job) => signature(agentInfo, job, { patience: PATIENCE_MS }),
    /**
     * Did that VerusID sign the text, by its keys now or by earlier ones? Null: it can't be said now. A step of a hire counts after a change
     * of keys too. `since`: only by keys that it had at that height or got later, and not at all once it is revoked. What money follows is
     * checked so: somebody may have an old key of it.
     */
    async signedBy(agentInfo, { by, text, signature: shown, since = 0 }) {
      const said = readSignature(shown);
      if (!said) return false;
      const checker = checkerOf(agentInfo);
      try {
        const is = await checker.checkIdentity(by);
        if (!is.ok && is.reason !== 'revoked') return null;
        if (since && !is.ok) return false;
        let { state } = is;
        for (let earlier = 0; state; earlier++) {
          let isIts = false;
          try { isIts = verifyIdentitySig(state, text, said.signature, said.form, { signerIAddress: by, network }); } catch { /* what can't be read is no signature */ }
          if (isIts) return true;
          state = earlier < EARLIER_STATES && state.height > since ? await checker.stateBefore(by, state.height) : null;
        }
        return false;
      } catch { return null; }
    },
  };
}

module.exports = { createHireChecks, jobHashOf, isOwnName, SIGNATURE_BLOCKS };
