'use strict';
/**
 * The seller's answer to the hire of a dataset. The buyer has signed a question, an edition, a price and an address. This
 * checks every word of it, seals exactly those rows to that address, stores the parts at Junction41 and signs for them,
 * and the buyer is asked to pay. Or it declines, with the reason, or waits until something is mended. Nobody sits beside it.
 *
 *   <agentDir>/datasets/sales/<jobId>.json   how far the sale is. Written before each step that others can see.
 *   <agentDir>/datasets/sales/<jobId>/       its parts, named 1, 2, 3. The folder is there as long as the sale is open.
 *
 *   step       what has happened                              what a program does that finds it after a restart
 *   offered    nothing yet, or it waits                       the checks
 *   checked    the order is right and can be delivered        seals from the start
 *   sealed     the parts and their manifest are on the disk   stores the same bytes. Sealing again would give others
 *   uploaded   Junction41 has the parts                       signs with a new time
 *   posted     Junction41 has the signature                   nothing
 *   declining  the reason is fixed                            sends the same reason
 *   declined, over (it ended without us)                      nothing
 *
 * Junction41 isn't trusted with the address, the price or the question: they count as the buyer signed them, and whose
 * signature it is says the dispatcher's own chain source.
 *
 * Checks, sealing and uploads each have a lane, one sale at a time. So an upload that lasts holds up other uploads, part
 * by part, and no sale's checks or sealing. A sale that waits is in no lane.
 */
const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { saleTerms, saleAmount, checkQuestion, manifestHash, toHex, MAX_SALE_BYTES } = require('@junction41/sovagent-sdk/sovdata');
const { buildDeliverMessage } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { verifyIdentitySig } = require('./access-contract-keycheck');
const { recordsOnSale, publishedCopy, publishedEditions, editionDir } = require('./dataset-editions');
const { sameCurrency } = require('./dataset-price');
const { runQuestion } = require('./dataset-question');
const { questionKey, within } = require('./dataset-question-count');
const { acquireFileLock, releaseFileLock } = require('./file-lock');
const { isSealedSale } = require('./job-payment');
const { hashes } = require('./sovdata-hashes');

/** Where data is sealed. On mainnet only after the outside review. */
const SEAL_NETWORK = 'verustest';
/** A sale has one delivery. A second one comes with disputes. */
const DELIVERY = 1;
const STEPS = ['offered', 'checked', 'sealed', 'uploaded', 'declining'];
const DONE = ['posted', 'declined', 'over'];
/** How long a sale waits for its seller. Then Junction41 ends it. */
const SALE_MS = 24 * 3600 * 1000;
const FIRST_WAIT_MS = 2000;
const LONGEST_WAIT_MS = 5 * 60_000;
/** Junction41 may ask for more patience than that, but not for any amount of it. */
const MAX_PATIENCE_S = 900;
const TELL_AGAIN_MS = 3600 * 1000;
/** A part that Junction41 lost right after it had looked is "there" for a minute more. */
const LOST_PART_S = 60;
const COUNT_MAX_MS = 180_000;
/** How long each piece of work in the worker thread may take. */
const WORKER_MAX_MS = { seal: 10 * 60_000, hashOfFile: 10 * 60_000, readPart: 120_000, canSealTo: 60_000, save: 60_000 };
/** A worker that died may have had bad luck. The seller hears of it from this many on. */
const TELL_OF_WORKERS = 3;
const JOB_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

// ── declining and waiting ───────────────────────────────────────────────────

/** This sale can't be. `note` goes to the buyer word for word: only sentences that stand in this file. */
const decline = (reason, note) => Object.assign(new Error(reason), { decline: { reason, note } });
/** Not now. `after`, in seconds, is the least to wait; `quiet`: the seller needn't know, unless it happens again. */
const wait = (why, more) => Object.assign(new Error(why), { why, ...more });

const PRICE_CHANGED = 'The seller changed the price of this dataset before your order came. Look at it again and order at the price it has now.';

const REPAIR = (id) => `Repair it: j41-dispatcher datasets publish ${id} --yes`;
const ROW_KEY = 'so the rows can\'t be proved. Put the key back from a backup. Without one, take the dataset off sale: its open orders end by themselves';
/** What each `why` means to the seller, and what to do. `detail` is a code, never a text from outside. */
const WAITING = {
  CHAIN_SOURCE: (id, detail) => `the buyer's signature can't be checked on the chain yet (${detail}). If this lasts, look at [chain] rpc_url in the config: j41-dispatcher doctor`,
  CATALOG_UNREADABLE: (id) => `your published catalog can't be read. ${REPAIR(id)}`,
  DATASET_BUSY: () => 'too many questions are being counted. Nothing to do',
  DATASET_COUNT_STALLED: () => 'the disk didn\'t answer for 3 minutes. Look at the disk that your datasets are on',
  DATASET_COPY_DAMAGED: (id) => `the copy of the edition that was bought is damaged. ${REPAIR(id)}`,
  DATASET_ROW_KEY_MISSING: () => `datasets/row-salt.key is missing, ${ROW_KEY}`,
  DATASET_ROW_KEY_DAMAGED: () => `datasets/row-salt.key is damaged, ${ROW_KEY}`,
  DATASET_ROW_KEY_UNREADABLE: () => 'datasets/row-salt.key can\'t be read, so the rows can\'t be proved. Give this program the right to read it',
  DISK_FULL: () => 'the disk is full. Make room on it',
  DISK_ERROR: (id, detail) => `a file can't be read or written (${detail}). Look at the disk, and at who owns the folder datasets`,
  SALE_PART_DAMAGED: () => 'the prepared data was damaged on the disk. Look at the disk',
  SALE_SELF_CHECK_FAILED: (id, detail) => `the prepared data didn't pass the check that the buyer's program makes (${detail}), so nothing was sent. ${REPAIR(id)}. If it stays, tell support`,
  SALE_WORKER_FAILED: (id, detail) => `preparing the data was cut short ${detail} times. This computer may be out of memory, or its disk may not answer`,
  SALE_LOCKED: () => 'another program on this computer is answering it. If there is none, delete the file that ends in .lock in the folder datasets/sales',
  SALE_PROGRAM_ERROR: (id, detail) => `this program made a mistake (${detail}). Please tell support`,
  STORAGE_FULL: () => 'Junction41 has no room for the data at the moment. Nothing to do',
  STORAGE_ALLOWANCE: () => 'your sales take up all the room that you have at Junction41. Room comes free as they end',
  PARTS_LOST: () => 'Junction41 lost some of the data, and it is sent again. Nothing to do',
  INVALID_TIMESTAMP: () => 'Junction41 says that the time of this computer is wrong. Set its clock',
  JUNCTION41_UNAVAILABLE: (id, detail) => `Junction41 doesn't answer (${detail}). Nothing to do`,
  JUNCTION41_REFUSES: (id, detail) => `Junction41 refuses it (${detail}). Update this program, or tell support`,
};
const MEANWHILE = 'The buyer hasn\'t been asked to pay. It is tried again every few minutes, until Junction41 ends the sale after 24 hours.';

/** The code of an answer, if it may be shown. */
const shownCode = (code) => (/^[A-Za-z0-9_]{1,60}$/.test(String(code)) ? String(code) : 'no code');

/** What a failed call to Junction41 means, where a step doesn't know better. */
function refusedCall(e) {
  const { code, statusCode: status, retryAfter: after, details } = e || {};
  const more = { after, detail: shownCode(code), call: { code, details } };
  if (code === 'SALE_CLOSED' || code === 'NOT_FOUND' || code === 'FORBIDDEN') return Object.assign(new Error(code), { ended: 'over' });
  // Another seal stands already, or an answer was lost: the job says which.
  if (code === 'SALE_SEALED') return wait('JUNCTION41_UNAVAILABLE', { ...more, quiet: true });
  if (code === 'STORAGE_FULL' || code === 'STORAGE_ALLOWANCE' || code === 'INVALID_TIMESTAMP') return wait(code, more);
  if (['PARTS_MISSING', 'PARTS_DIFFER', 'PART_EXISTS'].includes(code)) return wait('PARTS_LOST', more);
  const isNoAnswer = !status || status >= 500 || [401, 408, 429].includes(status) || ['RESPONSE_INVALID', 'PARSE_ERROR', 'HTTP_ERROR', 'PART_INCOMPLETE'].includes(code);
  return wait(isNoAnswer && code !== 'INVALID_SIGNATURE' ? 'JUNCTION41_UNAVAILABLE' : 'JUNCTION41_REFUSES', more);
}

/** Everything else that stops a step. */
function failedStep(e) {
  if (e.why || e.decline || e.ended) return e;
  if (e.code === 'ENOSPC' || e.code === 'EDQUOT') return wait('DISK_FULL');
  if (e.syscall) return wait('DISK_ERROR', { detail: shownCode(e.code) });
  if (WAITING[e.code]) return wait(e.code, { detail: e.check });
  return wait('SALE_PROGRAM_ERROR', { detail: shownCode(e.code || e.name) });
}

// ── what the buyer signed ───────────────────────────────────────────────────

const HIRE_MAX = 10_000;
const HIRE = /^J41-JOB\|To:([^|]*)\|Desc:[^]*\|Ts:\d+\|I request this job and agree to (?:pay upfront before work begins|pay upon delivery|split payment \(50% upfront, 50% on delivery\))\.$/;
const HIRE_FACTS = new RegExp('\\|Amt:(\\d+\\.\\d{4}) ([^|]+)\\|Fee:\\d+\\.\\d{4} [^|]+\\|Pay:[a-z]+\\|SovGuard:(?:yes|no)'
  + '\\|Retain:[a-z0-9-]+\\|Train:(?:yes|no)\\|3rdParty:(?:yes|no)\\|DelAttest:(?:yes|no)(?:\\|DataFilter:([0-9a-f]{64}))?\\|Deadline:', 'g');

/**
 * Seller, amount and terms out of the text of a hire, or null. The description and the deadline in it are free text and
 * could hold a second set of facts. Then nobody can say which one was meant, and the text isn't taken.
 */
function readHire(text) {
  if (typeof text !== 'string' || text.length > HIRE_MAX) return null;
  const whole = HIRE.exec(text);
  const facts = [...text.matchAll(HIRE_FACTS)];
  if (!whole || facts.length !== 1 || !facts[0][3]) return null;
  const [, amount, currency, termsHash] = facts[0];
  return { to: whole[1], amount, currency, termsHash };
}

/** "Shop.agentplatform@" and "shop.agentplatform.vrsctest@" are one name. */
const plainName = (name) => String(name).toLowerCase().replace(/@$/, '').replace(/\.(?:vrsctest|vrsc)$/, '');
const isOwnName = (to, { iAddress, identity }) => to === iAddress || (Boolean(identity) && plainName(to) === plainName(identity));

const priceOf = (record, buy) => (buy === 'whole' ? record.wholePrice : record.pricing);

/**
 * The order that was signed: its terms, and the record of the edition at the price of then. Throws if it isn't one that
 * this seller can fill.
 * @param {(datasetId: string) => object[]|null} recordsOf - recordsOnSale
 */
function readOrder(job, agentInfo, recordsOf) {
  const invalid = () => decline('terms_invalid');
  const signed = readHire(job.sale.hire.text);
  if (!signed || !isOwnName(signed.to, agentInfo)) throw invalid();
  const text = job.datasetTerms && job.datasetTerms.canonical;
  if (typeof text !== 'string' || toHex(hashes.sha256(Buffer.from(text, 'utf8'))) !== signed.termsHash) throw invalid();
  let input;
  try { input = JSON.parse(text); } catch { throw invalid(); }
  if (typeof input !== 'object' || input === null) throw invalid();

  const records = recordsOf(input.dataset);
  if (!records) throw wait('CATALOG_UNREADABLE');
  const ofEdition = records.filter((r) => r.edition.number === input.edition);
  if (ofEdition.length === 0) throw decline('edition_gone');
  const { ok, terms, canonical, hash } = saleTerms(input, ofEdition[0], hashes);
  if (!ok || canonical !== text || terms.editionSha256 !== ofEdition[0].edition.sha256) throw invalid();

  const record = ofEdition.find((r) => {
    const price = priceOf(r, terms.buy);
    return price && price.amount === terms.price && sameCurrency(price.currency, signed.currency);
  });
  if (!record) throw decline('terms_invalid', PRICE_CHANGED);
  const amount = Number(saleAmount(terms));
  if (signed.amount !== amount.toFixed(4) || Number(job.amount) !== amount || !sameCurrency(job.currency, signed.currency)) throw invalid();
  // Junction41 gives what it has noted of the sale beside the terms. It compares our manifest with that.
  if (!/^[0-9a-f]{32,64}$/.test(job.jobHash) || ['edition', 'editionSha256', 'buy', 'price', 'sale', 'sealTo'].some((k) => job.sale[k] !== terms[k])) throw invalid();
  return { order: { jobHash: job.jobHash, termsHash: hash, terms, rows: job.sale.rows, bytes: job.sale.bytes }, record };
}

// ── small tools ─────────────────────────────────────────────────────────────

/** Runs what it is given one after the other, in the order it came. */
function createLane() {
  let last = Promise.resolve();
  return (work) => {
    const turn = last.then(work);
    last = turn.catch(() => {});
    return turn;
  };
}

/**
 * Gives a piece of work to a thread of its own (dataset-seal-worker.js), and its answer when the thread is gone. One that
 * takes too long is stopped. If it can't even be stopped, because it waits for a disk that doesn't answer, no other does
 * the same kind of work until it is gone: so they can't pile up.
 */
function createWorkshop(maxMs) {
  const stuck = new Set();
  const died = () => Object.assign(new Error('the worker died'), { code: 'SALE_WORKER_FAILED' });
  return (what, task) => new Promise((resolve, reject) => {
    if (stuck.has(what)) { reject(died()); return; }
    const worker = new Worker(path.join(__dirname, 'dataset-seal-worker.js'), {
      workerData: { what, ...task }, env: {}, stdout: true, stderr: true, // nothing of ours but the task, and it prints nothing
    });
    let outcome = null;
    const timer = setTimeout(() => {
      stuck.add(what);
      worker.terminate();
      reject(died());
    }, maxMs[what]);
    worker.on('message', (message) => { outcome = message; });
    worker.on('error', () => {}); // 'exit' follows
    worker.on('exit', () => {
      clearTimeout(timer);
      stuck.delete(what);
      if (!outcome) reject(died());
      else if (outcome.failed) reject(Object.assign(new Error('the worker failed'), { ...outcome.failed, code: outcome.failed.code || 'SALE_WORKER_FAILED' }));
      else resolve(outcome.answer);
    });
  });
}

const salesDir = (agentDir) => path.join(agentDir, 'datasets', 'sales');
/** What lies there: files and folders. Nothing, if the agent never sold a dataset. */
function namesIn(agentDir) {
  try { return fs.readdirSync(salesDir(agentDir)); } catch { return []; }
}
const pathsOf = (agentDir, jobId) => {
  const folder = path.join(salesDir(agentDir), jobId);
  return { folder, file: `${folder}.json`, lock: `${folder}.lock` };
};

/** What the sale's file says, or null. One that can't be read is as none: Junction41 knows whether the sale is sealed. */
function readSale(file) {
  let state;
  try { state = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  return state && state.v === 1 && (STEPS.includes(state.step) || DONE.includes(state.step)) ? state : null;
}

/** The locks that this process has, or is taking. */
const held = new Set();

async function lockSale(lock) {
  if (held.has(lock)) throw wait('SALE_LOCKED');
  held.add(lock);
  try {
    // After a restart in a container this program has the pid of the one that was killed, and would wait for itself.
    let token = null;
    try { token = fs.readFileSync(lock, 'utf8'); } catch { /* free */ }
    if (token && token.startsWith(`${process.pid}:`)) fs.rmSync(lock, { force: true });
    const mine = await acquireFileLock(lock, { timeoutMs: 100, staleMs: 50 });
    if (!mine) throw wait('SALE_LOCKED');
    return () => {
      releaseFileLock(lock, mine);
      held.delete(lock);
    };
  } catch (e) {
    held.delete(lock);
    throw e;
  }
}

/** How the sale ended, by what Junction41 says of it, or null as long as it waits for its seller. */
function endedAs({ stage }, step) {
  if (stage === 'hired') return null;
  if (['sealed', 'released', 'expired'].includes(stage)) return 'posted';
  return stage === 'declined' && step === 'declining' ? 'declined' : 'over';
}

const wasPaid = ({ payment }) => Boolean(payment && (payment.txid || payment.platformFeeTxid || payment.verified));

// ── the seller ──────────────────────────────────────────────────────────────

/**
 * @param {object} o
 * @param {() => object[]} o.agents - {id, identity, iAddress, ...}: whose sales resume() looks for
 * @param {(agentInfo: object) => string} o.agentDir
 * @param {(agentInfo: object) => object} o.client - the agent's J41Client
 * @param {(agentInfo: object) => {checkIdentity: Function}|null} o.keyChecker - createKeyChecker, or null when no chain
 *   source is set up at all
 * @param {(agentInfo: object, message: string) => string|Promise<string>} o.sign - as `verus signmessage` signs
 * @param {string} o.network - 'verustest' or 'verus'
 * @param {{acquire: Function}} o.scanGate - the one that the door and the contracts use
 * @param {{get: Function, set: Function}} [o.pickCache] - createPickCache, which the door fills
 * @param {(agentInfo: object, job: object) => void} [o.allowRefund] - the buyer may have to be paid back by this job
 * @param {{emitEvent?: (event: string, data: object) => void}} [o.bus] - the dispatcher's state
 * @param {(line: string) => void} [o.log]
 */
function createSaleSeller({
  agents, agentDir, client, keyChecker, sign, network, scanGate, pickCache = { get() {} },
  allowRefund = () => {}, bus = {}, log = console.log, now = () => new Date(),
  sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref(); }), workerMaxMs = {}, countMaxMs = COUNT_MAX_MS,
}) {
  const [checks, seals, uploads] = [createLane(), createLane(), createLane()];
  const inWorker = createWorkshop({ ...WORKER_MAX_MS, ...workerMaxMs });
  const open = new Map(); // jobId → the sale that is being answered here
  let awake = 0;
  let resting = [];
  let unfinished = null; // why the count that was given up isn't over yet

  const ask = async (sale, call) => {
    try { return await call(client(sale.agentInfo)); } catch (e) { throw refusedCall(e); }
  };

  // ── the checks ──────────────────────────────────────────────────────────────

  async function checkSignature({ agentInfo, job }) {
    const checker = keyChecker(agentInfo);
    if (!checker) throw decline('seller_cannot_sell');
    const { text, signature, form } = job.sale.hire;
    let identity;
    try { identity = await checker.checkIdentity(job.buyerVerusId); } catch (e) {
      throw wait('JUNCTION41_UNAVAILABLE', { after: e.retryAfter, detail: shownCode(e.code) });
    }
    if (identity.reason === 'revoked') throw decline('signature_invalid');
    if (!identity.ok) throw wait('CHAIN_SOURCE', { detail: identity.reason });
    let isSigned = false;
    try {
      isSigned = verifyIdentitySig(identity.state, text, signature, form, { signerIAddress: job.buyerVerusId, network });
    } catch { /* what can't be read is no signature */ }
    if (!isSigned) throw decline('signature_invalid');
  }

  /** What a damaged copy means: `datasets publish` repairs the last edition, and nothing brings back one before it. */
  function damagedCopy(agentInfo, { datasetId, edition }) {
    const last = publishedEditions(agentDir(agentInfo)).get(datasetId);
    return last && last.number === edition.number ? wait('DATASET_COPY_DAMAGED') : decline('edition_gone');
  }

  function copyOf(agentInfo, record) {
    const dir = agentDir(agentInfo);
    if (!fs.existsSync(editionDir(dir, record.datasetId, record.edition.number))) throw decline('edition_gone');
    const copy = publishedCopy(dir, record, { log });
    if (!copy) throw damagedCopy(agentInfo, record);
    return copy;
  }

  /** What the question finds in the copy, in its turn among everything that reads one. `known`: what a price found will do. */
  async function find(copy, fields, terms, known) {
    const { question } = checkQuestion({ buy: terms.buy, where: terms.where, q: terms.q, sort: terms.sort, limit: terms.limit }, fields);
    const before = known && pickCache.get(questionKey(copy, question));
    if (before) return before;
    if (unfinished) throw wait(unfinished);
    const place = scanGate.acquire();
    if (!place) throw wait('DATASET_BUSY');
    const stop = new AbortController();
    // Its place is kept until the disk answers: what else reads the copies would only stand still as well.
    let isReading = false;
    const work = place.then(async (release) => {
      isReading = true;
      try { return await runQuestion({ edition: copy, question, fields, log, signal: stop.signal }); } finally { release(); }
    });
    const found = await within(countMaxMs, work, () => {
      stop.abort();
      unfinished = isReading ? 'DATASET_COUNT_STALLED' : 'DATASET_BUSY';
      work.catch(() => {}).finally(() => { unfinished = null; });
      return null;
    });
    if (!found) throw wait(unfinished);
    return found;
  }

  /** Finds the rows, and holds them to what the buyer signed and Junction41 priced. */
  async function rowsOf({ agentInfo, tries }, { terms, rows, bytes }, record) {
    const copy = copyOf(agentInfo, record);
    let found;
    try {
      // What was found may be wrong, if the copy was damaged then. So it counts for the first try only.
      found = await find(copy, record.fields, terms, tries === 0);
    } catch (e) {
      if (e.code === 'DATASET_COPY_DAMAGED') throw damagedCopy(agentInfo, record);
      if (e.code === 'DATASET_SORT_TOO_LARGE') throw decline('too_large');
      if (e.code !== 'DATASET_SALE_TOO_LARGE') throw e;
      found = { rows: Infinity, bytes: 0 };
    }
    if (found.bytes > MAX_SALE_BYTES) throw decline('too_large');
    if (found.rows !== rows || found.bytes !== bytes || (terms.buy === 'rows' && found.rows !== terms.rows)) {
      // A damaged copy counts wrong as well, and that can be repaired.
      const isWhole = await inWorker('hashOfFile', { file: copy.rowsFile || copy.file }) === copy.sha256;
      throw isWhole ? decline('count_differs') : damagedCopy(agentInfo, record);
    }
    return { copy, picks: found.picks };
  }

  async function check(sale) {
    const { agentInfo, job } = sale;
    if (network !== SEAL_NETWORK) throw decline('seller_cannot_sell');
    await checkSignature(sale);
    // An earlier price counts for hires that came within 24 hours, however long they wait then.
    const cameAt = new Date(sale.state.since);
    const { order, record } = readOrder(job, agentInfo, (id) => recordsOnSale(agentDir(agentInfo), id, { now: () => cameAt }));
    sale.found = await rowsOf(sale, order, record);
    if (!await inWorker('canSealTo', { address: order.terms.sealTo })) throw decline('address_unusable');
    return { step: 'checked', dataset: order.terms.dataset, edition: order.terms.edition, order, record };
  }

  // ── sealing, storing and signing ────────────────────────────────────────────

  async function seal(sale) {
    const { agentInfo, paths, state: { order, record } } = sale;
    const found = sale.found || await checks(() => rowsOf(sale, order, record)); // after a restart, or a try that failed
    sale.found = null;
    try {
      return { step: 'sealed', manifest: await seals(() => inWorker('seal', { folder: paths.folder, agentDir: agentDir(agentInfo), ...found, order, record })) };
    } catch (e) {
      throw e.code === 'DATASET_COPY_DAMAGED' ? damagedCopy(agentInfo, record) : e;
    }
  }

  async function storeParts(sale, numbers) {
    const { parts } = sale.state.manifest;
    for (const no of numbers) {
      const part = parts[no - 1];
      await uploads(async () => {
        const bytes = await inWorker('readPart', { folder: sale.paths.folder, no, part });
        await ask(sale, (j41) => j41.putSealedPart(sale.jobId, DELIVERY, no, bytes, part.sha256));
      });
    }
  }
  const allParts = (sale) => sale.state.manifest.parts.map((_, i) => i + 1);
  const clearParts = (sale) => ask(sale, (j41) => j41.clearSealedParts(sale.jobId, DELIVERY));

  async function upload(sale) {
    try {
      await storeParts(sale, allParts(sale));
    } catch (e) {
      if (codeOf(e) !== 'PART_EXISTS') throw e;
      // Left there by a sealing of ours that was given up. Nothing of it has been signed for.
      await clearParts(sale);
      await storeParts(sale, allParts(sale));
    }
    return { step: 'uploaded' };
  }

  async function post(sale) {
    const { agentInfo, jobId, state: { order, manifest } } = sale;
    const sendSeal = async () => {
      const timestamp = Math.floor(now().getTime() / 1000);
      const signature = await sign(agentInfo, buildDeliverMessage({ jobHash: order.jobHash, deliveryHash: manifestHash(manifest, hashes), timestamp }));
      await ask(sale, (j41) => j41.sealSale(jobId, { manifest, timestamp, signature }));
      return { step: 'posted' };
    };
    try {
      return await sendSeal();
    } catch (e) {
      const { code, details } = e.call || {};
      if (code === 'PARTS_DIFFER') {
        await clearParts(sale);
        await storeParts(sale, allParts(sale));
      } else if (code === 'PARTS_MISSING') {
        const missing = allParts(sale).filter((no) => details && Array.isArray(details.parts) && details.parts.includes(no));
        await storeParts(sale, missing.length > 0 ? missing : allParts(sale));
      } else if (code !== 'INVALID_TIMESTAMP') {
        throw e;
      }
    }
    try {
      return await sendSeal();
    } catch (e) {
      if (codeOf(e) === 'PARTS_MISSING') e.after = LOST_PART_S;
      throw e;
    }
  }

  async function sendDecline(sale) {
    const { reason, note } = sale.state;
    await ask(sale, (j41) => j41.declineSale(sale.jobId, { reason, ...(note && { note }) }));
    return { step: 'declined' };
  }

  const WORK = { offered: (sale) => checks(() => check(sale)), checked: seal, sealed: upload, uploaded: post, declining: sendDecline };

  // ── from step to step ───────────────────────────────────────────────────────

  const codeOf = (e) => e.call && e.call.code;

  /** What a step that failed leads to: another step, or an error with `why`. */
  function afterFailure(sale, error) {
    const e = failedStep(error);
    const { step, sealedAgain } = sale.state;
    if (e.ended) return { step: e.ended };
    if (e.decline) return { step: 'declining', ...e.decline };
    const isDamaged = e.why === 'SALE_PART_DAMAGED' || ['PART_HASH', 'PART_UNSAFE'].includes(codeOf(e));
    // Our file of a part is damaged. Nothing has been promised, so the data may be sealed once more.
    if (isDamaged && !sealedAgain && step !== 'checked') return { step: 'checked', manifest: undefined, sealedAgain: true };
    if (isDamaged) throw wait('SALE_PART_DAMAGED');
    if (e.why === 'STORAGE_ALLOWANCE' && !comesFree(sale, e.call.details || {})) return { step: 'declining', reason: 'too_large' };
    throw e;
  }

  /** Is there room at Junction41 before it ends the sale? */
  function comesFree({ job, state }, { neededBytes, allowedBytes, nextFreeAt }) {
    if (neededBytes > allowedBytes) return false;
    const hiredAt = Date.parse(job.timestamps && job.timestamps.created) || Date.parse(state.since);
    return !(Date.parse(nextFreeAt) >= hiredAt + SALE_MS);
  }

  const save = ({ paths }, state) => inWorker('save', {
    file: paths.file, folder: paths.folder, text: JSON.stringify(state, null, 2), over: DONE.includes(state.step),
  });

  async function moveTo(sale, next) {
    const { agentInfo, jobId, job } = sale;
    const state = { ...sale.state, ...next, waiting: undefined, at: now().toISOString() };
    // Before it is written down: after that nobody would do it any more.
    if (state.step === 'posted' || (state.step === 'declined' && wasPaid(job))) {
      try { allowRefund(agentInfo, job); } catch (e) { log(`[Sale] ${jobId}: the buyer's address could not be noted for a refund (${shownCode(e.code || e.name)})`); }
    }
    await save(sale, state);
    sale.state = state;
    sale.tries = 0;
    if (state.step === 'posted') {
      bus.emitEvent?.('job.accepted', { jobId, agentId: agentInfo.id });
      log(`[Sale] ${jobId}: the data is stored and signed for, and the buyer can pay now.`);
    } else if (state.step === 'declined') {
      bus.emitEvent?.('job.declined', { jobId, agentId: agentInfo.id, reason: state.reason });
      log(`[Sale] ${jobId}: declined (${state.reason}). The buyer reads why.`);
    } else if (state.step === 'over') {
      log(`[Sale] ${jobId}: it ended before the data was ready. Nothing to do.`);
    }
  }

  /** The end that the sale has come to at Junction41, or null as long as it waits for its seller. */
  async function endOf(sale) {
    sale.job ??= await ask(sale, (j41) => j41.getJob(sale.jobId));
    if (!isSealedSale(sale.job)) throw wait('JUNCTION41_UNAVAILABLE', { detail: 'the job is not there' });
    const step = endedAs(sale.job.sale, sale.state.step);
    const { manifest } = sale.state;
    if (step === 'posted' && !(manifest && manifestHash(manifest, hashes) === sale.job.sale.manifestHash)) {
      log(`[Sale] ${sale.jobId}: another program has answered this hire with the key of ${sale.agentInfo.id}. The buyer pays for what that one stored.`);
    }
    return step && { step };
  }

  /** One step after the other, until the sale is done or something stops it. */
  async function answer(sale) {
    while (!DONE.includes(sale.state.step)) {
      let next;
      try { next = await endOf(sale) ?? await WORK[sale.state.step](sale); } catch (e) { next = afterFailure(sale, e); }
      await moveTo(sale, next);
    }
  }

  /** Says why a sale waits: once, and then every hour. */
  function tellWaiting({ agentInfo, jobId, told }, { why, detail }) {
    const time = now().getTime();
    if (time - told.get(why) < TELL_AGAIN_MS) return;
    told.set(why, time);
    bus.emitEvent?.('job.seal_waiting', { jobId, agentId: agentInfo.id, why });
    log(`[Sale] ${jobId} waits: ${WAITING[why](agentInfo.id, detail)}. ${MEANWHILE}`);
  }

  async function rest(sale, e) {
    sale.tries += 1;
    sale.job = null;
    const { why } = e;
    if (why === 'SALE_WORKER_FAILED') {
      sale.workersLost += 1;
      if (sale.workersLost >= TELL_OF_WORKERS) tellWaiting(sale, { why, detail: sale.workersLost });
    } else if (!e.quiet || sale.tries > 1) {
      tellWaiting(sale, e);
    }
    if (sale.state && why !== (sale.state.waiting && sale.state.waiting.why)) {
      const state = { ...sale.state, waiting: { why, since: now().toISOString() } };
      // For whoever asks what this sale waits for. If it can't be written, the sale waits all the same.
      try { await save(sale, state); sale.state = state; } catch { /* as it was */ }
    }
    const ms = Math.max(Math.min(LONGEST_WAIT_MS, FIRST_WAIT_MS * 2 ** (sale.tries - 1)), Math.min(MAX_PATIENCE_S, e.after || 0) * 1000);
    fallAsleep();
    await sleep(ms);
    awake += 1;
  }

  function fallAsleep() {
    awake -= 1;
    if (awake > 0) return;
    for (const wake of resting) wake();
    resting = [];
  }

  async function run(sale) {
    let unlock = null;
    try {
      for (;;) {
        try {
          unlock ??= await lockSale(sale.paths.lock);
          sale.state ??= stateOf(sale);
          if (!sale.state) return;
          await answer(sale);
          // Over already, but its parts are still there: a program before this one was killed over the last step.
          if (fs.existsSync(sale.paths.folder)) await save(sale, sale.state);
          return;
        } catch (e) {
          await rest(sale, failedStep(e));
        }
      }
    } finally {
      if (unlock) unlock();
      open.delete(sale.jobId);
      fallAsleep();
    }
  }

  /** How far the sale is. Null: it had ended before this program heard of it. */
  function stateOf({ paths, jobId, agentInfo, job }) {
    const saved = readSale(paths.file);
    if (saved) return saved;
    if (job && endedAs(job.sale, 'offered')) return null;
    // Dataset and edition as Junction41 says them, until the checks have read the order.
    const { datasetTerms, sale } = job || {};
    return {
      v: 1, jobId, agentId: agentInfo.id, step: 'offered', since: now().toISOString(), dataset: datasetTerms && datasetTerms.datasetId, edition: sale && sale.edition,
    };
  }

  function start(agentInfo, jobId, job) {
    if (open.has(jobId)) return;
    const sale = { agentInfo, jobId, job, paths: pathsOf(agentDir(agentInfo), jobId), state: null, tries: 0, workersLost: 0, told: new Map() };
    open.set(jobId, sale);
    awake += 1;
    run(sale);
  }

  return {
    /** A hire has come. Returns at once; one that is being answered or was answered before is passed over. */
    offer(agentInfo, job) {
      if (!isSealedSale(job) || !JOB_ID.test(job.id) || job.sellerVerusId !== agentInfo.iAddress) return;
      start(agentInfo, job.id, job);
    },
    /** Goes on with what a program before this one had begun. */
    resume() {
      for (const agentInfo of agents()) {
        for (const folder of namesIn(agentDir(agentInfo)).filter((name) => JOB_ID.test(name))) start(agentInfo, folder, null);
      }
    },
    /** Resolves when nothing is being done: each sale has ended, or waits for its next try. */
    idle: () => (awake === 0 ? Promise.resolve() : new Promise((resolve) => { resting.push(resolve); })),
  };
}

/** What the files of an agent's sales say, also of those that are done: {jobId, step, at, dataset, edition, reason?, waiting?, ...}. */
function salesOf(agentDir) {
  return namesIn(agentDir).filter((name) => name.endsWith('.json')).map((name) => readSale(path.join(salesDir(agentDir), name))).filter(Boolean);
}

module.exports = { createSaleSeller, salesOf, readHire, WAITING };
