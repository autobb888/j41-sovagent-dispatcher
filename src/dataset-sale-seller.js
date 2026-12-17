'use strict';
/**
 * The seller's answer to the hire of a dataset. The buyer has signed a question, an edition, a price and an address. This
 * checks every word of it, seals exactly those rows to that address, stores the parts at Junction41 and signs for them,
 * and the buyer is asked to pay. Or it declines, with the reason, or waits until something is mended. Nobody sits beside it.
 *
 *   <agentDir>/datasets/sales/<jobId>.json   how far the sale is. Written before each step that others can see.
 *   <agentDir>/datasets/sales/<jobId>/       its parts, named 1, 2, 3. The folder is there as long as the sale is open.
 *   <agentDir>/datasets/sales/<jobId>.lock   a program is at work on it. Not while the sale waits.
 *   <agentDir>/datasets/sales/<jobHash>      a link to the file of the sale that this hire was signed for.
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
 * Only what is read and wrong, or isn't there, is a reason to decline. What can't be read, and what Junction41 or the
 * chain don't say, may be different in an hour: the sale waits.
 *
 * Checks, sealing and uploads each have a lane, one sale at a time. So an upload that lasts holds up other uploads, part
 * by part, and no sale's checks or sealing. A sale that waits is in no lane, and neither is one whose buyer's signature is
 * being checked: how long that takes is up to others.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { saleTerms, saleAmount, checkQuestion, manifestHash, toHex, MAX_SALE_BYTES } = require('@junction41/sovagent-sdk/sovdata');
const { buildDeliverMessage } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { verifyIdentitySig } = require('./access-contract-keycheck');
const { recordsNow, recordsBefore, publishedCopy, publishedEditions, editionDir, isThere, ifThere } = require('./dataset-editions');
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
/** The steps whose parts on the disk are needed, since their manifest is written down. */
const WITH_PARTS = ['sealed', 'uploaded'];
/** How long a sale waits for its seller. Then Junction41 ends it. */
const SALE_MS = 24 * 3600 * 1000;
const FIRST_WAIT_MS = 2000;
const LONGEST_WAIT_MS = 5 * 60_000;
/** Junction41 may ask for more patience than that, but not for any amount of it. */
const MAX_PATIENCE_S = 900;
const TELL_AGAIN_MS = 3600 * 1000;
/** A sale's own file that couldn't be read at any try for so long is broken, and not only out of reach for a moment. */
const BROKEN_MS = 3600 * 1000;
/** A part that Junction41 lost right after it had looked is "there" for a minute more. */
const LOST_PART_S = 60;
/** A buyer who changed the keys of an identity just now is seen with the old ones for some blocks, of a minute each. */
const SIGNATURE_BLOCKS = 4;
const BLOCK_S = 60;
/** The times in a lock and in /proc are only so exact. */
const CLOCK_SLACK_MS = 2000;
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
  BUYER_SIGNATURE: () => `the buyer's signature doesn't fit the keys that the buyer has on the chain. They may have changed just now, so it is looked at for ${SIGNATURE_BLOCKS} more blocks. Nothing to do`,
  CATALOG_UNREADABLE: (id) => `your published catalog can't be read. ${REPAIR(id)}`,
  DATASET_BUSY: () => 'too many questions are being counted. Nothing to do',
  DATASET_COUNT_STALLED: () => 'the disk didn\'t answer for 3 minutes. Look at the disk that your datasets are on',
  DATASET_COPY_DAMAGED: (id) => `the copy of the edition that was bought is missing or damaged. ${REPAIR(id)}`,
  DATASET_ROW_KEY_MISSING: () => `datasets/row-salt.key is missing, ${ROW_KEY}`,
  DATASET_ROW_KEY_DAMAGED: () => `datasets/row-salt.key is damaged, ${ROW_KEY}`,
  DATASET_ROW_KEY_UNREADABLE: () => 'datasets/row-salt.key can\'t be read, so the rows can\'t be proved. Give this program the right to read it',
  DATASET_EDITIONS_UNREADABLE: (id, detail) => `this order isn't for what is on sale now, and datasets/editions.json, where the editions and prices before are, can't be read (${detail}). `
    + `Mend that file or put it back from a backup. If you can't, j41-dispatcher datasets publish ${id} --yes makes a new one, and orders at an earlier price are then declined`,
  DISK_FULL: () => 'the disk is full. Make room on it',
  DISK_ERROR: (id, detail) => `a file can't be read or written (${detail}). Look at the disk, and at who owns the folder datasets`,
  SALE_FILE_UNREADABLE: (id, detail) => `this program's note of it can't be read (${detail}). Look at the disk, and at who owns the file. If it can't be mended, delete it: the order is then answered from the start`,
  SALE_PART_DAMAGED: () => 'the prepared data was damaged on the disk. Look at the disk',
  SALE_SELF_CHECK_FAILED: (id, detail) => `the prepared data didn't pass the check that the buyer's program makes (${detail}), so nothing was sent. ${REPAIR(id)}. If it stays, tell support`,
  SALE_WORKER_FAILED: (id, detail) => `preparing the data was cut short ${detail === 1 ? 'once' : `${detail} times`}. This computer may be out of memory, or its disk may not answer`,
  SALE_LOCKED: () => 'another program on this computer is answering it. If there is none, delete the file that ends in .lock in the folder datasets/sales',
  SALE_PROGRAM_ERROR: (id, detail) => `this program made a mistake (${detail}). Please tell support`,
  STORAGE_FULL: () => 'Junction41 has no room for the data at the moment. Nothing to do',
  STORAGE_ALLOWANCE: () => 'your sales take up all the room that you have at Junction41. Room comes free as they end',
  PARTS_LOST: () => 'Junction41 lost some of the data, and it is sent again. Nothing to do',
  INVALID_TIMESTAMP: () => 'Junction41 says that the time of this computer is wrong. Set its clock',
  JUNCTION41_UNAVAILABLE: (id, detail) => `Junction41 doesn't answer as it should (${detail}). Nothing to do`,
  JUNCTION41_REFUSES: (id, detail) => `Junction41 refuses it (${detail}). Update this program, or tell support`,
  SELLER_REVOKED: () => 'your identity is revoked on the chain, so Junction41 takes nothing from it. Recover the identity with its recovery authority',
  SELLER_SUSPENDED: () => 'Junction41 has suspended this agent. Ask support',
  SIGNING_FAILED: (id, detail) => `the data is ready and can't be signed (${detail}). Look at the agent's key in its folder, or at the signing broker`,
};
/** What it means for the buyer, by the step that the sale has reached. */
function meanwhile(step) {
  const again = 'It is tried again every few minutes';
  const until = `${again}, until Junction41 ends the sale after 24 hours.`;
  if (!step) return `${again}.`; // not even that can be said
  if (step === 'uploaded') return `The buyer can pay as soon as Junction41 has taken your signature for the data. ${until}`;
  if (!DONE.includes(step)) return `The buyer hasn't been asked to pay. ${until}`;
  return `${step === 'over' ? 'The sale is over at Junction41' : 'Junction41 has your answer already'}, and only this program's own note of it is missing. ${again}.`;
}

/** The code of an answer, if it may be shown. */
const shownCode = (code) => (/^[A-Za-z0-9_]{1,60}$/.test(String(code)) ? String(code) : 'no code');

/** What a failed call to Junction41 means, where a step doesn't know better. */
function refusedCall(e) {
  const { code, statusCode: status, retryAfter: after, details } = e || {};
  const more = { after, detail: shownCode(code), call: { code, details } };
  if (code === 'SALE_CLOSED' || code === 'NOT_FOUND' || code === 'FORBIDDEN') return wait('JUNCTION41_REFUSES', { ...more, isGone: true });
  if (code === 'IDENTITY_REVOKED') return wait('SELLER_REVOKED', more);
  if (code === 'AGENT_SUSPENDED' || code === 'SELLER_SUSPENDED') return wait('SELLER_SUSPENDED', more);
  // Another seal stands already, or an answer was lost: the job says which.
  if (code === 'SALE_SEALED') return wait('JUNCTION41_UNAVAILABLE', { ...more, quiet: true });
  if (code === 'STORAGE_FULL' || code === 'STORAGE_ALLOWANCE' || code === 'INVALID_TIMESTAMP') return wait(code, more);
  if (['PARTS_MISSING', 'PARTS_DIFFER', 'PART_EXISTS'].includes(code)) return wait('PARTS_LOST', more);
  const isNoAnswer = !status || status >= 500 || [401, 408, 429].includes(status) || ['RESPONSE_INVALID', 'PARSE_ERROR', 'HTTP_ERROR', 'PART_INCOMPLETE'].includes(code);
  return wait(isNoAnswer && code !== 'INVALID_SIGNATURE' ? 'JUNCTION41_UNAVAILABLE' : 'JUNCTION41_REFUSES', more);
}

/** The code of an error from the disk, and which file it was, seen from the agent's folder. */
function diskDetail({ code, path: file }, dir) {
  const name = typeof file === 'string' ? path.relative(dir, file) : '';
  return name && !name.startsWith('..') ? `${shownCode(code)}, ${name}` : shownCode(code);
}

/** Everything else that stops a step. `dir` is the agent's folder. */
function failedStep(e, dir) {
  if (e.why || e.decline) return e;
  if (e.code === 'ENOSPC' || e.code === 'EDQUOT') return wait('DISK_FULL');
  if (e.syscall) return wait('DISK_ERROR', { detail: diskDetail(e, dir) });
  if (WAITING[e.code]) return wait(e.code, { detail: e.check });
  return wait('SALE_PROGRAM_ERROR', { detail: shownCode(e.code || e.name) });
}

// ── what the buyer signed ───────────────────────────────────────────────────

const HIRE_MAX = 10_000;
/** Number.toFixed(4) for every fee that Junction41 takes: from 1e21 on it writes another form. */
const FEE = '(?:\\d+\\.\\d{4}|\\d(?:\\.\\d+)?e\\+\\d+|Infinity)';
const HIRE_FACTS = new RegExp(`\\|Amt:(\\d+\\.\\d{4}) ([^|]+)\\|Fee:${FEE} [^|]+\\|Pay:[a-z]+\\|SovGuard:(?:yes|no)`
  + '\\|Retain:[a-z0-9-]+\\|Train:(?:yes|no)\\|3rdParty:(?:yes|no)\\|DelAttest:(?:yes|no)(?:\\|DataFilter:([0-9a-f]{64}))?\\|Deadline:');
const BEFORE_FACTS = /^J41-JOB\|To:([^|]*)\|Desc:([^]*)$/;
/** A deadline has at most 100 characters, and the facts of a sale more than that. */
const AFTER_FACTS = /^[^]{1,100}\|Ts:(\d+(?:\.\d+)?)\|I request this job and agree to (?:pay upfront before work begins|pay upon delivery|split payment \(50% upfront, 50% on delivery\))\.$/;

/**
 * What the text of a hire says, or null: {to, description, amount, currency, termsHash, timestamp}. The description is free
 * text and could hold a set of facts of its own. That one comes first then, with the true one behind it and not a deadline
 * and the end. Nobody can say which one was meant, and the text isn't taken.
 */
function readHire(text) {
  if (typeof text !== 'string' || text.length > HIRE_MAX) return null;
  const facts = HIRE_FACTS.exec(text);
  if (!facts || !facts[3]) return null;
  const [all, amount, currency, termsHash] = facts;
  const before = BEFORE_FACTS.exec(text.slice(0, facts.index));
  const after = AFTER_FACTS.exec(text.slice(facts.index + all.length));
  if (!before || !after) return null;
  return { to: before[1], description: before[2], amount, currency, termsHash, timestamp: after[1] };
}

/**
 * The hash of the job that this text asks for, as Junction41 calculates it (generateJobHash). It is what the seller signs
 * for, and the buyer holds the delivery to it. test/fixtures/sale-hire-vectors.json has hashes that Junction41 made.
 */
function jobHashOf(buyer, seller, { description, amount, timestamp, termsHash }) {
  return toHex(hashes.sha256(Buffer.from(`${buyer}:${seller}:${description}:${Number(amount)}:${timestamp}:${termsHash}`, 'utf8'))).slice(0, 32);
}

/** "Shop.agentplatform@" and "shop.agentplatform.vrsctest@" are one name. */
const plainName = (name) => String(name).toLowerCase().replace(/@$/, '').replace(/\.(?:vrsctest|vrsc)$/, '');
const isOwnName = (to, { iAddress, identity }) => to === iAddress || (Boolean(identity) && plainName(to) === plainName(identity));

const priceOf = (record, buy) => (buy === 'whole' ? record.wholePrice : record.pricing);
const isAtPrice = (record, { buy, price }, currency) => {
  const asked = priceOf(record, buy);
  return Boolean(asked) && asked.amount === price && sameCurrency(asked.currency, currency);
};

/** Is the order for this record, as far as its text says before it is checked? */
function isFor(record, job) {
  let terms;
  try { terms = JSON.parse(job.datasetTerms.canonical); } catch { return false; }
  return Boolean(terms) && terms.edition === record.edition.number && isAtPrice(record, terms, job.currency);
}

/** What the checks need of a job. Where one is missing, Junction41 has answered by half. */
const NEEDED = ['jobHash', 'buyerVerusId', 'amount', 'currency', 'datasetTerms.datasetId', 'datasetTerms.canonical', 'sale.hire.text', 'sale.hire.signature',
  'sale.hire.form', 'sale.edition', 'sale.editionSha256', 'sale.buy', 'sale.price', 'sale.sale', 'sale.sealTo', 'sale.rows', 'sale.bytes'];
const missingIn = (job) => NEEDED.find((name) => name.split('.').reduce((o, key) => o?.[key], job) == null);

/**
 * The order that was signed: its terms, and the record of the edition at the price of then. Throws if it isn't one that
 * this seller can fill.
 * @param {object[]} records - what the dataset that Junction41 names could be ordered from when the hire came
 */
function readOrder(job, agentInfo, records) {
  const invalid = () => decline('terms_invalid');
  const signed = readHire(job.sale.hire.text);
  if (!signed || !isOwnName(signed.to, agentInfo)) throw invalid();
  if (job.jobHash !== jobHashOf(job.buyerVerusId, agentInfo.iAddress, signed)) throw invalid();
  const text = job.datasetTerms.canonical;
  if (typeof text !== 'string' || toHex(hashes.sha256(Buffer.from(text, 'utf8'))) !== signed.termsHash) throw invalid();
  let input;
  try { input = JSON.parse(text); } catch { throw invalid(); }
  if (typeof input !== 'object' || input === null || input.dataset !== job.datasetTerms.datasetId) throw invalid();

  const ofEdition = records.filter((r) => r.edition.number === input.edition);
  if (ofEdition.length === 0) throw decline('edition_gone');
  const { ok, terms, canonical, hash } = saleTerms(input, ofEdition[0], hashes);
  if (!ok || canonical !== text || terms.editionSha256 !== ofEdition[0].edition.sha256) throw invalid();

  const record = ofEdition.find((r) => isAtPrice(r, terms, signed.currency));
  if (!record) throw decline('terms_invalid', PRICE_CHANGED);
  const amount = Number(saleAmount(terms));
  if (signed.amount !== amount.toFixed(4) || Number(job.amount) !== amount || !sameCurrency(job.currency, signed.currency)) throw invalid();
  // Junction41 gives what it has noted of the sale beside the terms. It compares our manifest with that.
  if (['edition', 'editionSha256', 'buy', 'price', 'sale', 'sealTo'].some((k) => job.sale[k] !== terms[k])) throw invalid();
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
/** What lies there: files and folders. Nothing, if the agent never sold a dataset. Throws when it can't be read. */
const namesIn = (agentDir) => ifThere(() => fs.readdirSync(salesDir(agentDir))) || [];
const pathsOf = (agentDir, jobId) => {
  const folder = path.join(salesDir(agentDir), jobId);
  return { folder, file: `${folder}.json`, lock: `${folder}.lock` };
};

/**
 * What the sale's file says. Null when there is none, or it says nothing: Junction41 knows whether the sale is sealed.
 * Throws when it can't be read.
 */
function readSale(file) {
  const text = ifThere(() => fs.readFileSync(file, 'utf8'));
  let state;
  try { state = JSON.parse(text); } catch { return null; }
  return state && state.v === 1 && (STEPS.includes(state.step) || DONE.includes(state.step)) ? state : null;
}

/**
 * What a buyer signed once is one sale, whatever number Junction41 gives it. The link is on the disk for good as soon as
 * the sale's next step is.
 */
function claim(agentDir, jobHash, jobId) {
  const link = path.join(salesDir(agentDir), jobHash);
  try { fs.symlinkSync(`${jobId}.json`, link); } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    if (fs.readlinkSync(link) !== `${jobId}.json`) throw decline('terms_invalid');
  }
}

/** The locks that this process has, or is taking. */
const held = new Set();

/** When the process with this number was started, or 0 where /proc doesn't say. */
function startOf(pid) {
  // Hundredths of a second, from a start that isn't the computer's everywhere. So they are only compared with our own.
  const ticksOf = (of) => {
    const stat = fs.readFileSync(`/proc/${of}/stat`, 'utf8');
    return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
  };
  try { return Date.now() - process.uptime() * 1000 + (ticksOf(pid) - ticksOf(process.pid)) * 10; } catch { return 0; }
}

/**
 * The owner of this lock is gone, and its number was given to another process: to this one (after a restart in a
 * container), or to one that was started later than the lock was made, as after a restart of the computer.
 */
function isLeftover(lock) {
  const [pid, madeAt] = lock.split(':').map(Number);
  const since = Math.max(Date.now() - os.uptime() * 1000, startOf(pid));
  return pid === process.pid || madeAt < since - CLOCK_SLACK_MS;
}

async function lockSale(lock) {
  if (held.has(lock)) throw wait('SALE_LOCKED');
  held.add(lock);
  try {
    const mine = await acquireFileLock(lock, { timeoutMs: 100, staleMs: 50, isLeftover });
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

/** How a sale has ended that stands like this at Junction41. */
const ENDS = new Map([['sealed', 'posted'], ['released', 'posted'], ['expired', 'posted'], ['declined', 'over'], ['unanswered', 'over'], ['closed', 'over']]);

/** How the sale ended, by what Junction41 says of it. Null as long as it waits for its seller; undefined: it doesn't say. */
function endedAs({ stage }, step) {
  if (stage === 'hired') return null;
  return stage === 'declined' && step === 'declining' ? 'declined' : ENDS.get(stage);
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
  const unlisted = new Set(); // the agents whose folder of sales couldn't be read the last time

  const ask = async (sale, call) => {
    try { return await call(client(sale.agentInfo)); } catch (e) { throw refusedCall(e); }
  };

  // ── the checks ──────────────────────────────────────────────────────────────

  async function checkSignature(sale) {
    const { agentInfo, job } = sale;
    const checker = keyChecker(agentInfo);
    if (!checker) throw decline('seller_cannot_sell');
    const { text, signature, form } = job.sale.hire;
    let identity;
    try { identity = await checker.checkIdentity(job.buyerVerusId); } catch (e) {
      throw wait('JUNCTION41_UNAVAILABLE', { after: e.retryAfter, detail: shownCode(e.code) });
    }
    if (!identity.ok && identity.reason !== 'revoked') throw wait('CHAIN_SOURCE', { detail: identity.reason });
    let isSigned = false;
    try {
      isSigned = identity.ok && verifyIdentitySig(identity.state, text, signature, form, { signerIAddress: job.buyerVerusId, network });
    } catch { /* what can't be read is no signature */ }
    if (isSigned) return;
    const { atHeight } = identity.state;
    const { refusedAt = atHeight } = sale.state;
    if (atHeight >= refusedAt + SIGNATURE_BLOCKS) throw decline('signature_invalid');
    sale.state = { ...sale.state, refusedAt };
    throw wait('BUYER_SIGNATURE', { after: BLOCK_S });
  }

  /**
   * What it means that an edition has no whole copy. `datasets publish` repairs the last one, and nothing brings back one
   * before it. While it is repaired the folder is away for a moment: only one that is away twice is gone.
   */
  function noCopy(sale, { datasetId, edition }) {
    const dir = agentDir(sale.agentInfo);
    const isOnSale = (recordsNow(dir, datasetId) || []).some((r) => r.edition.number === edition.number);
    const isLast = isOnSale || (publishedEditions(dir).get(datasetId) || {}).number === edition.number;
    const isAway = !isThere(editionDir(dir, datasetId, edition.number));
    if (!isLast || (isAway && sale.wasAway)) return decline('edition_gone');
    sale.wasAway = isAway;
    return wait('DATASET_COPY_DAMAGED');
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
  async function rowsOf(sale, { terms, rows, bytes }, record) {
    const copy = publishedCopy(agentDir(sale.agentInfo), record, { log });
    if (!copy) throw noCopy(sale, record);
    sale.wasAway = false;
    const look = async (known) => {
      try {
        return await find(copy, record.fields, terms, known);
      } catch (e) {
        if (e.code === 'DATASET_COPY_DAMAGED') throw noCopy(sale, record);
        if (e.code === 'DATASET_SORT_TOO_LARGE') return { rows: Infinity, bytes: Infinity };
        if (e.code === 'DATASET_SALE_TOO_LARGE') return { rows: Infinity, bytes: 0 }; // more than Junction41 can have priced
        throw e;
      }
    };
    const isAsSold = (found) => found.rows === rows && found.bytes === bytes && bytes <= MAX_SALE_BYTES && (terms.buy === 'whole' || rows === terms.rows);
    // What was found for a price may be wrong, if the copy was damaged then. So it counts for the first try only.
    let found = await look(sale.tries === 0);
    if (!isAsSold(found)) {
      // So may this count. The copy can be repaired, and what is found in a whole one is true.
      if (await inWorker('hashOfFile', { file: copy.rowsFile || copy.file }) !== copy.sha256) throw noCopy(sale, record);
      found = await look(false);
      if (!isAsSold(found)) throw decline(found.bytes > MAX_SALE_BYTES ? 'too_large' : 'count_differs');
    }
    return { copy, picks: found.picks };
  }

  /**
   * What the dataset could be ordered from when the hire came: what was on sale, and what was replaced within 24 hours
   * before, however long the sale waits then. The catalog forgets it, and the sale keeps it. Only an order that isn't for
   * what is on sale needs editions.json.
   */
  function takeRecords(sale) {
    const { agentInfo, job, state: { records, since } } = sale;
    const { datasetId } = (job && job.datasetTerms) || {};
    if (!datasetId || records) return;
    const dir = agentDir(agentInfo);
    const onSale = recordsNow(dir, datasetId);
    if (!onSale) throw wait('CATALOG_UNREADABLE');
    const earlier = onSale.some((r) => isFor(r, job)) ? [] : recordsBefore(dir, datasetId, { now: () => new Date(since) });
    sale.state = { ...sale.state, records: [...onSale, ...earlier] };
  }

  async function check(sale) {
    const { agentInfo, jobId, job } = sale;
    const dir = agentDir(agentInfo);
    if (network !== SEAL_NETWORK) throw decline('seller_cannot_sell');
    const missing = missingIn(job);
    if (missing) throw wait('JUNCTION41_UNAVAILABLE', { detail: `its answer has no ${missing}` });
    takeRecords(sale);
    await checkSignature(sale);
    return checks(async () => {
      const { order, record } = readOrder(job, agentInfo, sale.state.records);
      claim(dir, order.jobHash, jobId);
      sale.found = await rowsOf(sale, order, record);
      if (!await inWorker('canSealTo', { address: order.terms.sealTo })) throw decline('address_unusable');
      return { step: 'checked', dataset: order.terms.dataset, edition: order.terms.edition, order, record };
    });
  }

  // ── sealing, storing and signing ────────────────────────────────────────────

  async function seal(sale) {
    const { agentInfo, paths, state: { order, record } } = sale;
    const found = sale.found || await checks(() => rowsOf(sale, order, record)); // after a restart, or a try that failed
    sale.found = null;
    try {
      return { step: 'sealed', manifest: await seals(() => inWorker('seal', { folder: paths.folder, agentDir: agentDir(agentInfo), ...found, order, record })) };
    } catch (e) {
      throw e.code === 'DATASET_COPY_DAMAGED' ? noCopy(sale, record) : e;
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
      let signature;
      try {
        signature = await sign(agentInfo, buildDeliverMessage({ jobHash: order.jobHash, deliveryHash: manifestHash(manifest, hashes), timestamp }));
      } catch (e) {
        throw wait('SIGNING_FAILED', { detail: shownCode(e.code || e.name) });
      }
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

  const WORK = { offered: check, checked: seal, sealed: upload, uploaded: post, declining: sendDecline };

  // ── from step to step ───────────────────────────────────────────────────────

  const codeOf = (e) => e.call && e.call.code;

  /** What a step that failed leads to: another step, or an error with `why`. */
  async function afterFailure(sale, error) {
    const e = failedStep(error, agentDir(sale.agentInfo));
    const { step, sealedAgain } = sale.state;
    if (e.decline) return { step: 'declining', ...e.decline };
    if (e.isGone && sale.job) {
      // Whether it is over, only the job itself says.
      sale.job = null;
      const end = await endOf(sale);
      if (end) return end;
    }
    if (e.why === 'SALE_PART_DAMAGED' || ['PART_HASH', 'PART_UNSAFE'].includes(codeOf(e))) {
      // Our file of a part is damaged. Nothing has been promised, so the data may be sealed again: at once, and after that
      // with the longest pause.
      const again = { step: 'checked', manifest: undefined, sealedAgain: true };
      if (step !== 'checked' && !sealedAgain) return again;
      if (step !== 'checked') await moveTo(sale, again);
      throw wait('SALE_PART_DAMAGED', { after: LONGEST_WAIT_MS / 1000 });
    }
    if (e.why === 'STORAGE_ALLOWANCE' && !comesFree(sale, e.call.details || {})) return { step: 'declining', reason: 'too_large' };
    throw e;
  }

  /** Is there room at Junction41 before it ends the sale? */
  function comesFree({ job, state }, { neededBytes, allowedBytes, nextFreeAt }) {
    if (neededBytes > allowedBytes) return false;
    const hiredAt = Date.parse(job.timestamps && job.timestamps.created) || Date.parse(state.since);
    return !(Date.parse(nextFreeAt) >= hiredAt + SALE_MS);
  }

  const save = ({ paths, state: before }, state) => inWorker('save', {
    file: paths.file, folder: paths.folder, text: JSON.stringify(state, null, 2),
    hadParts: WITH_PARTS.includes(before.step), needsParts: WITH_PARTS.includes(state.step), isDone: DONE.includes(state.step),
  });

  async function moveTo(sale, next) {
    const { agentInfo, jobId, job } = sale;
    const state = { ...sale.state, ...next, records: undefined, refusedAt: undefined, waiting: undefined, at: now().toISOString() };
    // Before it is written down: after that nobody would do it any more.
    if (state.step === 'posted' || (state.step === 'declined' && wasPaid(job))) {
      try { allowRefund(agentInfo, job); } catch (e) { log(`[Sale] ${jobId}: the buyer's address could not be noted for a refund (${shownCode(e.code || e.name)})`); }
    }
    try { await save(sale, state); } catch (e) { throw Object.assign(failedStep(e, agentDir(agentInfo)), { reached: state.step }); }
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

  /** How Junction41 says that the sale ended, {step}, or null as long as it waits for its seller. `step`: how far it is here. */
  async function endAtJunction41(sale, { since, step }) {
    if (!sale.job) {
      try { sale.job = await ask(sale, (j41) => j41.getJob(sale.jobId)); } catch (e) {
        // It doesn't know the job. Nobody waits for that longer than any sale lasts.
        if (e.isGone && now().getTime() - Date.parse(since) > SALE_MS) return { step: 'over' };
        throw e;
      }
    }
    const end = isSealedSale(sale.job) ? endedAs(sale.job.sale, step) : undefined;
    if (end === undefined) throw wait('JUNCTION41_UNAVAILABLE', { detail: 'its answer has no sale.stage' });
    return end && { step: end };
  }

  /** The end that the sale has come to, or null as long as it waits for its seller. */
  async function endOf(sale) {
    const end = await endAtJunction41(sale, sale.state);
    const { manifest } = sale.state;
    if (end && end.step === 'posted' && !(manifest && manifestHash(manifest, hashes) === sale.job.sale.manifestHash)) {
      log(`[Sale] ${sale.jobId}: another program has answered this hire with the key of ${sale.agentInfo.id}. The buyer pays for what that one stored.`);
    }
    return end;
  }

  /** One step after the other, until the sale is done or something stops it. */
  async function answer(sale) {
    while (!DONE.includes(sale.state.step)) {
      let next;
      try { next = await endOf(sale) ?? await WORK[sale.state.step](sale); } catch (e) { next = await afterFailure(sale, e); }
      await moveTo(sale, next);
    }
  }

  /** Says why a sale waits: once, and then every hour. */
  function tellWaiting({ agentInfo, jobId, told, state }, { why, detail, reached }) {
    const time = now().getTime();
    if (time - told.get(why) < TELL_AGAIN_MS) return;
    told.set(why, time);
    bus.emitEvent?.('job.seal_waiting', { jobId, agentId: agentInfo.id, why });
    log(`[Sale] ${jobId} waits: ${WAITING[why](agentInfo.id, detail)}. ${meanwhile(reached || (state && state.step))}`);
  }

  async function rest(sale, e) {
    sale.tries += 1;
    sale.job = null;
    const isWorthTelling = e.why === 'SALE_WORKER_FAILED' ? sale.workersLost >= TELL_OF_WORKERS : !e.quiet || sale.tries > 1;
    if (isWorthTelling) tellWaiting(sale, e);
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

  /**
   * For whoever asks what this sale waits for, and with what it could be ordered from when it came. If that can't be
   * written, the sale waits all the same.
   */
  async function noteWaiting(sale, { why, detail }) {
    if (!sale.state) return; // what the file says isn't known, and may be more
    if (sale.state.step === 'offered') try { takeRecords(sale); } catch { /* the next note has them */ }
    const { state, savedRecords } = sale;
    if (state.waiting && state.waiting.why === why && state.waiting.detail === detail && state.records === savedRecords) return;
    const noted = { ...state, waiting: { why, detail, since: now().toISOString() } };
    try { await save(sale, noted); sale.state = noted; } catch { /* as it was */ }
  }

  /**
   * The sale's own file can't be read. It knows more than Junction41 does, so nothing is written over it as long as that
   * may pass. But a sale that is over at Junction41 needs no file: after an hour in which every try failed, what
   * Junction41 says is noted in its place. So the sale doesn't wait for ever, and its edition isn't kept for ever.
   */
  async function withoutFile(sale, error) {
    const time = now().getTime();
    sale.unreadableSince ??= time;
    const unreadable = wait('SALE_FILE_UNREADABLE', { detail: diskDetail(error, agentDir(sale.agentInfo)) });
    let end;
    try { end = await endAtJunction41(sale, { since: sale.since, step: null }); } catch (e) { throw Object.assign(unreadable, { after: e.after }); }
    if (!end || time - sale.unreadableSince < BROKEN_MS) throw unreadable;
    sale.state = newState(sale);
    try { await moveTo(sale, end); } catch (e) {
      sale.state = null;
      throw e;
    }
  }

  /** Goes as far as can be gone now, with the lock. Returns what stopped it, or null when there is nothing more to do. */
  async function goOn(sale) {
    let unlock = null;
    try {
      unlock = await lockSale(sale.paths.lock);
      const known = sale.state;
      sale.state = null;
      let saved;
      try { saved = readSale(sale.paths.file); } catch (e) {
        sale.known = known || sale.known;
        await withoutFile(sale, e);
        return null;
      }
      sale.unreadableSince = null;
      sale.savedRecords = saved && saved.records;
      sale.state = stateOf(sale, saved || known || sale.known);
      if (!sale.state) return null;
      await answer(sale);
      // Over already, but its parts are still there: a program before this one was killed over the last step.
      if (isThere(sale.paths.folder)) await save(sale, sale.state);
      return null;
    } catch (e) {
      const stopped = failedStep(e, agentDir(sale.agentInfo));
      if (stopped.why === 'SALE_WORKER_FAILED') stopped.detail = (sale.workersLost += 1);
      if (unlock) await noteWaiting(sale, stopped);
      return stopped;
    } finally {
      if (unlock) unlock();
    }
  }

  async function run(sale) {
    for (let stopped; (stopped = await goOn(sale));) await rest(sale, stopped);
    open.delete(sale.jobId);
    fallAsleep();
  }

  /** A sale that nothing is known of yet. Dataset and edition as Junction41 says them, until the checks have read the order. */
  function newState({ jobId, agentInfo, job, since }) {
    const { datasetTerms, sale } = job || {};
    return { v: 1, jobId, agentId: agentInfo.id, step: 'offered', since, dataset: datasetTerms && datasetTerms.datasetId, edition: sale && sale.edition };
  }

  /**
   * How far the sale is. What is `known` comes first, and of that the file: another program may have gone on with it while
   * this one waited. Null: it had ended before this program heard of it.
   */
  function stateOf(sale, known) {
    if (known) return known;
    return sale.job && endedAs(sale.job.sale, 'offered') ? null : newState(sale);
  }

  function start(agentInfo, jobId, job) {
    if (open.has(jobId)) return;
    const sale = {
      agentInfo, jobId, job, paths: pathsOf(agentDir(agentInfo), jobId), since: now().toISOString(), state: null, known: null, savedRecords: null, unreadableSince: null, tries: 0, workersLost: 0, wasAway: false, told: new Map(),
    };
    open.set(jobId, sale);
    awake += 1;
    run(sale);
  }

  /** The sales that a program before this one left open, by their folders; by the lock, if it was killed before there was one. */
  function leftOpen(agentInfo) {
    try {
      const ids = namesIn(agentDir(agentInfo)).map((name) => name.replace(/\.lock$/, '')).filter((name) => JOB_ID.test(name));
      unlisted.delete(agentInfo.id);
      return ids;
    } catch (e) {
      if (!unlisted.has(agentInfo.id)) log(`[Sale] The open sales of ${agentInfo.id} can't be read (${shownCode(e.code)}). Look at the disk, and at who owns the folder datasets/sales.`);
      unlisted.add(agentInfo.id);
      return [];
    }
  }

  return {
    /** A hire has come. Returns at once; one that is being answered or was answered before is passed over. */
    offer(agentInfo, job) {
      if (!isSealedSale(job) || !JOB_ID.test(job.id) || job.sellerVerusId !== agentInfo.iAddress) return;
      start(agentInfo, job.id, job);
    },
    /** Goes on with what a program before this one had begun. */
    resume() {
      for (const agentInfo of agents()) for (const jobId of leftOpen(agentInfo)) start(agentInfo, jobId, null);
    },
    /** Resolves when nothing is being done: each sale has ended, or waits for its next try. */
    idle: () => (awake === 0 ? Promise.resolve() : new Promise((resolve) => { resting.push(resolve); })),
  };
}

/**
 * What the files of an agent's sales say, also of those that are done: {jobId, step, at, dataset, edition, reason?, waiting?, ...}.
 * Throws when one can't be read: a sale that isn't in the list may have its edition deleted.
 */
function salesOf(agentDir) {
  return namesIn(agentDir).filter((name) => name.endsWith('.json')).map((name) => readSale(path.join(salesDir(agentDir), name))).filter(Boolean);
}

module.exports = { createSaleSeller, salesOf, readHire, jobHashOf, WAITING };
