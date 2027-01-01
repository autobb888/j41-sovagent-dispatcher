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
 * If the buyer complains and Junction41 finds the data wrong, the seller has a day to send it again, once. Then a sale that
 * was posted goes back to `checked`, with `delivery: 2` and the day's end in `by`. The order and the edition are those in
 * the file, so it is what was sold, whatever is on sale now. If it can't be made ready, nothing is sent: then the whole
 * amount is owed, and it comes to the owner's approval as any other refund.
 *
 * Junction41 isn't trusted with the address, the price or the question: they count as the buyer signed them, and whose
 * signature it is says the Verus node that this computer asks.
 *
 * Two forms of an order come here. One that Junction41 can read is all in the job, and everything in it is looked at here. A sealed one is in this side's folder of
 * the hire (sealed-hires/), which was made when its line, its buyer and the listing had been looked at. Here it is held against the catalog, and nobody else can do
 * that. Its delivery is a sealed message, and goes with the yes to the order in one call. From the checks to the upload the two are the same.
 *
 * Only what is read and wrong, or isn't there, is a reason to decline. What can't be read, and what Junction41 or the
 * chain don't say, may be different in an hour: the sale waits.
 *
 * Checks, sealing and uploads each have a lane, one sale at a time. So an upload that lasts holds up other uploads, part
 * by part, and no sale's checks or sealing. A sale that waits is in no lane, and neither is one whose buyer's signature is
 * being checked: how long that takes is up to others.
 */
const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { saleTerms, saleAmount, saleSize, checkQuestion, manifestHash, manifestText, toHex, MAX_SALE_BYTES } = require('@junction41/sovagent-sdk/sovdata');
const { buildDeliver, checkSaleOrder } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { buildDeliverMessage } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { verifyIdentitySig } = require('./access-contract-keycheck');
const { recordsNow, recordsBefore, publishedCopy, publishedEditions, editionDir, isThere } = require('./dataset-editions');
const { sameCurrency } = require('./dataset-price');
const { runQuestion } = require('./dataset-question');
const { questionKey, within } = require('./dataset-question-count');
const { DONE, JOB_ID, salesDir, namesIn, pathsOf, readSale } = require('./dataset-sale-files');
const { holdFile } = require('./file-lock');
const { isOwnName, jobHashOf: hireHashOf, misfits, readOrder: readSigned } = require('./signed-order');
const { isSealedOrder, isSealedSale } = require('./job-payment');
const { hashes } = require('./sovdata-hashes');

/** Where data is sealed. On mainnet only after the outside review. */
const SEAL_NETWORK = 'verustest';
/** Which delivery a sale is at: the second one is asked for when a check has found the first one wrong. */
const deliveryOf = (state) => (state && state.delivery) || 1;
const isAgain = (state) => deliveryOf(state) > 1;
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
const COUNT_MAX_MS = 180_000;
/** How often it is written down that a sale is still disputed: its file is kept for days after the last time. */
const DISPUTE_NOTED_MS = 24 * 3600 * 1000;
/** How long each piece of work in the worker thread may take. */
const WORKER_MAX_MS = { seal: 10 * 60_000, hashOfFile: 10 * 60_000, readPart: 120_000, canSealTo: 60_000, save: 60_000 };
/** A worker that died may have had bad luck. The seller hears of it from this many on. */
const TELL_OF_WORKERS = 3;

// ── declining and waiting ───────────────────────────────────────────────────

/**
 * This sale can't be. `note` goes to the buyer word for word: only sentences that stand in this file. A sealed order has none, because Junction41 would read
 * it too; `field` says which part of it was wrong, for the log here and nobody else.
 */
const decline = (reason, note, field) => Object.assign(new Error(reason), { decline: { reason, note, field } });
/** Not now. `after`, in seconds, is the least to wait; `quiet`: the seller needn't know, unless it happens again. */
const wait = (why, more) => Object.assign(new Error(why), { why, ...more });

const PRICE_CHANGED = 'The seller changed the price of this dataset before your order came. Look at it again and order at the price it has now.';

const LISTING_CHANGED = 'The seller changed this listing before your order came. Look at it again and order from it as it is now.';

const REPAIR = (id) => `Repair it: j41-dispatcher datasets publish ${id} --yes`;
const ROW_KEY = 'so the rows can\'t be proved. Put the key back from a backup. Without one, take the dataset off sale: its open orders end by themselves';
/** What each `why` means to the seller, and what to do. `detail` is a code, never a text from outside. */
const WAITING = {
  CHAIN_SOURCE: (id, detail) => `the buyer's signature can't be checked on the chain yet (${detail}). If this lasts, see what is wrong: j41-dispatcher doctor`,
  BUYER_SIGNATURE: () => `the buyer's signature doesn't fit the keys that the buyer has on the chain. They may have changed just now, so it is looked at for ${SIGNATURE_BLOCKS} more blocks. Nothing to do`,
  OWN_LISTING: (id, detail) => `your own listing, or what is entered for it on this computer, can't be read just now (${detail}), so nobody can say whether the order fits it. If this lasts, see what is wrong: j41-dispatcher doctor`,
  CATALOG_UNREADABLE: (id) => `your published catalog can't be read. ${REPAIR(id)}`,
  DATASET_BUSY: () => 'too many questions are being counted. Nothing to do',
  DATASET_COUNT_STALLED: () => 'the disk didn\'t answer for 3 minutes. Look at the disk that your datasets are on',
  DATASET_COPY_DAMAGED: (id) => `the copy of the edition that was bought is missing or damaged. ${REPAIR(id)}`,
  CANT_SEND_AGAIN: (id, detail) => `the edition that was sold can't be read as it was sold (${detail}), so its data can't be made ready. If you have a backup, put its folder back`,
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
  HIRE_CLOSED: (id, detail) => `the order can't be opened on this computer just now (${detail}). If this lasts, see what is wrong: j41-dispatcher doctor`,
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
const minute = (time) => `${new Date(time).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const OWED = 'you owe the buyer the whole amount. `j41-dispatcher refunds list` shows it for you to approve, so don\'t send it by hand';
/** What it means for the buyer, by the step that the sale has reached. `state`: what is known of it here. */
function meanwhile(step, state) {
  const again = 'It is tried again every few minutes';
  if (isAgain(state) && !DONE.includes(step)) return `${again}, until ${minute(state.by)}. If the right data isn't there by then, ${OWED}.`;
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
  if (['SALE_SEALED', 'ACCEPT_EXISTS', 'FRAME_NUMBER_TAKEN'].includes(code)) return wait('JUNCTION41_UNAVAILABLE', { ...more, quiet: true });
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
const HIRE_FACTS = new RegExp(`\\|Amt:(?<amount>\\d+\\.\\d{4}) (?<currency>[^|]+)\\|Fee:(?<fee>${FEE}) (?<feeCurrency>[^|]+)\\|Pay:(?<payment>[a-z]+)\\|SovGuard:(?<sovGuard>yes|no)`
  + '\\|Retain:(?<retain>[a-z0-9-]+)\\|Train:(?<train>yes|no)\\|3rdParty:(?<thirdParty>yes|no)\\|DelAttest:(?<deletionProof>yes|no)(?:\\|DataFilter:(?<termsHash>[0-9a-f]{64}))?\\|Deadline:');
const BEFORE_FACTS = /^J41-JOB\|To:([^|]*)\|Desc:([^]*)$/;
/** A deadline has at most 100 characters, and the facts of a sale more than that. */
const AFTER_FACTS = /^(?<deadline>[^]{1,100})\|Ts:(?<timestamp>\d+(?:\.\d+)?)\|I request this job and agree to (?<agreesTo>pay upfront before work begins|pay upon delivery|split payment \(50% upfront, 50% on delivery\))\.$/;

/**
 * What the text of a hire in the form of before says, or null: {to, description, amount, currency, termsHash, timestamp} and its conditions. Which
 * of those are right is for the one who asks. The description is free text and could hold a set of facts of its own. That
 * one comes first then, with the true one behind it and not a deadline and the end. Nobody can say which one was meant, and
 * the text isn't taken.
 */
function readHire(text) {
  if (typeof text !== 'string' || text.length > HIRE_MAX) return null;
  const facts = HIRE_FACTS.exec(text);
  if (!facts?.groups.termsHash) return null;
  const before = BEFORE_FACTS.exec(text.slice(0, facts.index));
  const after = AFTER_FACTS.exec(text.slice(facts.index + facts[0].length));
  if (!before || !after) return null;
  return { to: before[1], description: before[2], ...facts.groups, ...after.groups };
}

/**
 * The hash of the job that this text asks for. It is what the seller signs for, and the buyer holds the delivery to it.
 * test/fixtures/sale-hire-vectors.json has hashes that Junction41 made.
 */
const jobHashOf = (buyer, seller, { termsHash, ...signed }) => hireHashOf(buyer, seller, { ...signed, datasetTermsHash: termsHash });

const priceOf = (record, buy) => (buy === 'whole' ? record.wholePrice : record.pricing);
const isAtPrice = (record, { buy, price }, currency) => {
  const asked = priceOf(record, buy);
  return Boolean(asked) && asked.amount === price && sameCurrency(asked.currency, currency);
};

/** Is the order for this record, as far as its text says before it is checked? */
const isFor = (record, { terms, currency }) => Boolean(terms) && terms.edition === record.edition.number && isAtPrice(record, terms, currency);
const readTerms = (text) => { try { return JSON.parse(text); } catch { return null; } };

/** What the checks need of a job. Where one is missing, Junction41 has answered by half. */
const NEEDED = ['jobHash', 'buyerVerusId', 'amount', 'currency', 'datasetTerms.datasetId', 'datasetTerms.canonical', 'sale.hire.text', 'sale.hire.signature',
  'sale.hire.form', 'sale.edition', 'sale.editionSha256', 'sale.buy', 'sale.price', 'sale.sale', 'sale.sealTo', 'sale.rows', 'sale.bytes', 'timestamps.created', 'description'];
const missingIn = (job) => NEEDED.find((name) => name.split('.').reduce((o, key) => o?.[key], job) == null);

/**
 * The order that was signed: its terms, and the record of the edition at the price of then. Throws if it isn't one that
 * this seller can fill.
 * @param {object[]} records - what the dataset that Junction41 names could be ordered from when the hire came
 */
function readOrder(job, agentInfo, records, network) {
  const invalid = () => decline('terms_invalid');
  const text = job.datasetTerms.canonical;
  if (typeof text !== 'string') throw invalid();
  const termsHash = toHex(hashes.sha256(Buffer.from(text, 'utf8')));
  const whole = readSigned(job.sale.hire.text);
  const signed = whole?.isNew ? whole : readHire(job.sale.hire.text);
  if (!signed) throw invalid();
  if (whole?.isNew) {
    if (misfits(whole, job, { me: agentInfo, network, hired: job.amount, termsHash }).length > 0) throw invalid();
  } else if (!isOwnName(signed.to, agentInfo) || job.jobHash !== jobHashOf(job.buyerVerusId, agentInfo.iAddress, signed) || signed.termsHash !== termsHash
    || signed.amount !== Number(job.amount).toFixed(4)) throw invalid();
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
  if (Number(job.amount) !== amount || !sameCurrency(job.currency, signed.currency)) throw invalid();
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

async function lockSale(lock) {
  const unlock = await holdFile(lock, { timeoutMs: 100, staleMs: 50 });
  if (!unlock) throw wait('SALE_LOCKED');
  return unlock;
}

/** How a sale has ended that stands like this at Junction41. */
const ENDS = new Map([['sealed', 'posted'], ['released', 'posted'], ['expired', 'posted'], ['declined', 'over'], ['unanswered', 'over'], ['closed', 'over']]);

/** Has a check found the data of this sale wrong, and Junction41 waits for it once more? */
const isAskedAgain = (job) => isSealedSale(job) && job.status === 'rework' && !(job.sale.deliveryNumber > 1) && Number.isFinite(Date.parse(job.sale.deliverAgainBy));

/** How the sale ended, by what Junction41 says of it. Null as long as it waits for its seller; undefined: it doesn't say. */
function endedAs(job, step, state) {
  const { stage, deliveryNumber } = job.sale;
  if (isAgain(state)) {
    if (deliveryNumber > 1) return 'posted';
    if (isAskedAgain(job)) return null;
    return job.status && job.status !== 'rework' ? 'over' : undefined;
  }
  if (stage === 'hired') return null;
  return stage === 'declined' && step === 'declining' ? 'declined' : ENDS.get(stage);
}

/**
 * When the buyer hired, by Junction41. The order may have waited since then: while this program was off, or until the
 * seller let the buyer in. Never later than when it came here: Junction41's clock may be ahead of this one. And not more
 * than 24 hours earlier: then Junction41 has ended it.
 */
function hiredAt({ job, state: { since } }) {
  const here = Date.parse(since);
  const said = Date.parse(job && job.timestamps && job.timestamps.created);
  return new Date(Math.max(said < here ? said : here, here - SALE_MS));
}

// ── the seller ──────────────────────────────────────────────────────────────

/**
 * @param {object} o
 * @param {() => object[]} o.agents - {id, identity, iAddress, ...}: whose sales resume() looks for, once each
 * @param {(agentInfo: object) => string} o.agentDir
 * @param {(agentInfo: object) => object} o.client - the agent's J41Client
 * @param {(agentInfo: object) => {checkIdentity: Function}|null} o.keyChecker - createKeyChecker, or null when no chain
 *   source is set up at all
 * @param {(agentInfo: object, order: object) => Promise<null|{code: string, message: string, isLater?: boolean}>} o.fitsListing - whether a whole
 *   order is for the listing as it is on the chain now: createListingCheck (hire-listing.js)
 * @param {(agentInfo: object, message: string) => string|Promise<string>} o.sign - as `verus signmessage` signs
 * @param {(agentInfo: object) => {open: (ref: string) => object|null, sign: (text: string) => Promise<string>}|null} [o.hiresOf] - its sealed hires
 *   (sealed-hires/service.js), and what signs the seller's lines in them
 * @param {string} o.network - 'verustest' or 'verus'
 * @param {{acquire: Function}} o.scanGate - the one that the door and the contracts use
 * @param {{get: Function, set: Function}} [o.pickCache] - createPickCache, which the door fills
 * @param {{emitEvent?: (event: string, data: object) => void}} [o.bus] - the dispatcher's state
 * @param {(line: string) => void} [o.log]
 */
function createSaleSeller({
  agents, agentDir, client, keyChecker, fitsListing, sign, hiresOf = () => null, network, scanGate, pickCache = { get() {} },
  bus = {}, log = console.log, now = () => new Date(),
  sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref(); }), workerMaxMs = {}, countMaxMs = COUNT_MAX_MS,
}) {
  const [checks, seals, uploads] = [createLane(), createLane(), createLane()];
  const inWorker = createWorkshop({ ...WORKER_MAX_MS, ...workerMaxMs });
  const open = new Map(); // jobId → the sale that is being answered here
  let awake = 0;
  let resting = [];
  let unfinished = null; // why the count that was given up isn't over yet
  const listed = new Set(); // the agents whose open sales are known. What comes after that is offered
  const unlisted = new Set(); // the agents whose folder of sales couldn't be read the last time
  const unknown = new Set(); // the sales whose data is asked for again, and that this computer has no note of

  const ask = async (sale, call) => {
    try { return await call(client(sale.agentInfo)); } catch (e) { throw refusedCall(e); }
  };

  // ── a sealed order ──────────────────────────────────────────────────────────

  /** The hire that this sale is, and what signs in it. */
  function hireOf({ agentInfo, jobId, job }) {
    const hires = hiresOf(agentInfo);
    let hire = null;
    try { hire = hires?.open(job.jobHash) ?? null; } catch (e) { throw wait('HIRE_CLOSED', { detail: shownCode(e.code) }); }
    if (hire?.jobId !== jobId) throw wait('HIRE_CLOSED', { detail: hire ? 'HIRE_OTHER_JOB' : 'HIRE_FOLDER_NONE' });
    return { hire, sign: hires.sign };
  }

  /** The message with what was sealed for this delivery. Another list of parts is another message. */
  const messageOf = ({ state }) => ({
    id: `sale-${deliveryOf(state)}-${manifestHash(state.manifest, hashes).slice(0, 16)}`, kind: 'delivery', text: manifestText(state.manifest), about: { manifest: null },
  });

  /** Was it this program that made what Junction41 has now? */
  async function isMadeHere(sale) {
    const { state: { manifest }, job } = sale;
    if (!manifest) return false;
    if (!isSealedOrder(job)) return manifestHash(manifest, hashes) === job.sale.manifestHash;
    let hire = null;
    try { hire = hiresOf(sale.agentInfo)?.open(job.jobHash) ?? null; } catch { return true; } // nobody can say it now, and nothing hangs on it
    return hire !== null && (await hire.said(messageOf(sale).id))?.hash === job.sale.manifestHash;
  }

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

  /** A whole order names the listing, the address to pay and SovGuard as well. An order of the form of before doesn't. */
  async function checkListing({ agentInfo, jobId, job }) {
    const order = readSigned(job.sale.hire.text);
    if (!order?.isNew) return;
    const not = await fitsListing(agentInfo, order);
    if (!not) return;
    if (not.isLater) throw wait('OWN_LISTING', { detail: not.code });
    log(`[Sale] ${jobId} isn't answered with data: ${not.message.replace(/\.$/, '')}.`);
    if (/SOVGUARD_(?:DIFFERS|OTHER_SIDE)$/.test(not.code)) throw decline('seller_cannot_sell');
    throw ['HIRE_ORDER_TERMS', 'HIRE_ORDER_LISTING'].includes(not.code) ? decline('terms_invalid', LISTING_CHANGED) : decline('terms_invalid');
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
   * What the dataset could be ordered from when the buyer hired: what was on sale, and what was replaced within 24 hours
   * before, however long the order waits then. The catalog forgets it, and the sale keeps it. Only an order that isn't for
   * what is on sale needs editions.json.
   */
  function takeRecords(sale) {
    const { agentInfo, state: { records } } = sale;
    if (records) return;
    const { datasetId, ...wanted } = wantedIn(sale);
    if (!datasetId) return;
    const dir = agentDir(agentInfo);
    const onSale = recordsNow(dir, datasetId);
    if (!onSale) throw wait('CATALOG_UNREADABLE');
    const earlier = onSale.some((r) => isFor(r, wanted)) ? [] : recordsBefore(dir, datasetId, { now: () => hiredAt(sale) });
    // While it waits its edition is kept. Of a sealed order only its text says which one that is.
    sale.state = { ...sale.state, dataset: datasetId, edition: wanted.terms?.edition ?? sale.state.edition, records: [...onSale, ...earlier] };
  }

  /** What is ordered, as the order says it before anything of it is checked: { datasetId, terms, currency }. No `datasetId` where it says none. */
  function wantedIn(sale) {
    const { job } = sale;
    if (isSealedOrder(job)) {
      const { hire } = hireOf(sale);
      const terms = readTerms(hire.orderText());
      return { datasetId: terms?.dataset, terms, currency: hire.facts().currency };
    }
    const { datasetId, canonical } = job?.datasetTerms || {};
    return { datasetId, terms: readTerms(canonical), currency: job?.currency };
  }

  async function check(sale) {
    const { agentInfo, jobId, job } = sale;
    const dir = agentDir(agentInfo);
    if (network !== SEAL_NETWORK) throw decline('seller_cannot_sell');
    if (isSealedOrder(job)) return checkSealed(sale);
    const missing = missingIn(job);
    if (missing) throw wait('JUNCTION41_UNAVAILABLE', { detail: `its answer has no ${missing}` });
    takeRecords(sale);
    await checkSignature(sale);
    await checkListing(sale);
    return checks(async () => {
      const { order, record } = readOrder(job, agentInfo, sale.state.records, network);
      claim(dir, order.jobHash, jobId);
      sale.found = await rowsOf(sale, order, record);
      if (!await inWorker('canSealTo', { address: order.terms.sealTo })) throw decline('address_unusable');
      return { step: 'checked', dataset: order.terms.dataset, edition: order.terms.edition, order, record };
    });
  }

  /**
   * A sealed order. Junction41 knows neither what it is for nor whether the amount is the price of that, so this is the only place where the two are held
   * against each other before the data goes out. How many rows it is comes from the copy here, and never from anybody else.
   */
  async function checkSealed(sale) {
    const { agentInfo, jobId } = sale;
    const { hire } = hireOf(sale);
    const text = hire.orderText();
    takeRecords(sale);
    return checks(async () => {
      claim(agentDir(agentInfo), hire.ref, jobId);
      const count = async (terms, record) => {
        const size = saleSize(terms, record);
        sale.found = await rowsOf(sale, { terms, ...size }, record);
        return size;
      };
      const is = await checkSaleOrder({ line: hire.line, order: text, records: sale.state.records ?? [], count });
      if (!is.ok) throw decline(is.reason, undefined, is.field);
      const { terms, hash: termsHash, record, rows, bytes } = is;
      if (record.kind === 'package') await hire.change((kept) => { kept.soldAs = 'skill'; });
      return { step: 'checked', dataset: terms.dataset, edition: terms.edition, order: { jobHash: hire.ref, termsHash, terms, rows, bytes }, record };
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
    // Of a sealed order Junction41 doesn't know how much room it needs: the first part says it.
    const allBytes = isSealedOrder(sale.job) ? parts.reduce((sum, p) => sum + p.bytes, 0) : undefined;
    for (const no of numbers) {
      const part = parts[no - 1];
      await uploads(async () => {
        const bytes = await inWorker('readPart', { folder: sale.paths.folder, no, part });
        await ask(sale, (j41) => j41.putSealedPart(sale.jobId, deliveryOf(sale.state), no, bytes, part.sha256, no === 1 ? { allBytes } : {}));
      });
    }
  }
  const allParts = (sale) => sale.state.manifest.parts.map((_, i) => i + 1);
  const clearParts = (sale) => ask(sale, (j41) => j41.clearSealedParts(sale.jobId, deliveryOf(sale.state)));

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

  /** Signs with a new time and sends. `signIt` names what can't be signed, as a reason to wait. */
  async function sendReadable({ agentInfo, jobId, state: { order, manifest } }, timestamp, signIt) {
    const signature = await signIt(() => sign(agentInfo, buildDeliverMessage({ jobHash: order.jobHash, deliveryHash: manifestHash(manifest, hashes), timestamp })));
    return (j41) => j41.sealSale(jobId, { manifest, timestamp, signature });
  }

  /**
   * The same for a sealed order: the list of the parts as a sealed message, the line that names it, and with the first delivery the yes to the order. The message
   * and the yes are made once and are on the disk before they go, so a program that is killed here sends the same ones.
   */
  async function sendSealed(sale, ts, signIt) {
    const { jobId, state } = sale;
    const { hire, sign: signLine } = hireOf(sale);
    const { hash, frame } = await hire.ready(messageOf(sale));
    if (!frame) throw wait('JUNCTION41_UNAVAILABLE', { detail: 'its answer doesn\'t say that it has this delivery', quiet: true });
    const accept = isAgain(state) ? undefined : await signIt(() => hire.signedAnswer(signLine));
    const text = buildDeliver({ ref: hire.ref, delivery: hash, ts });
    const signature = await signIt(() => signLine(text));
    return (j41) => j41.deliverSealedSale(jobId, { accept, frame, deliver: { text, signature }, parts: state.manifest.parts.length });
  }

  async function post(sale) {
    const signIt = async (make) => {
      try { return await make(); } catch (e) { throw wait('SIGNING_FAILED', { detail: shownCode(e.code || e.name) }); }
    };
    const sendSeal = async () => {
      const send = await (isSealedOrder(sale.job) ? sendSealed : sendReadable)(sale, Math.floor(now().getTime() / 1000), signIt);
      await ask(sale, send);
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
      } else if (code === 'FRAME_NUMBER_TAKEN') {
        await hireOf(sale).hire.sealAgain(); // this folder is an old copy: Junction41 has another message with that number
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
    const { step, sealedAgain, dataset, edition } = sale.state;
    if (e.decline) {
      if (!isAgain(sale.state)) return { step: 'declining', ...e.decline };
      throw wait('CANT_SEND_AGAIN', { detail: `datasets/editions/${dataset}/${edition}, ${e.decline.reason}` }); // what is sold and paid can't be declined
    }
    if (e.isGone && sale.job) {
      // Whether it is over, only the job itself says.
      sale.job = null;
      const end = await endOf(sale);
      if (end) return end;
      // The day is over, and Junction41 hasn't written down yet what follows.
      if (isAgain(sale.state) && codeOf(e) === 'SALE_CLOSED') return { step: 'over', end: 'defaulted' };
    }
    if (isAgain(sale.state) && codeOf(e) === 'HIRE_PAYMENT_UNSETTLED') return { step: 'over', end: 'unpaid' };
    if (e.why === 'SALE_PART_DAMAGED' || ['PART_HASH', 'PART_UNSAFE', 'SAME_DELIVERY_AGAIN'].includes(codeOf(e))) {
      // Our file of a part is damaged. Nothing has been promised, so the data may be sealed again: at once, and after that
      // with the longest pause.
      const again = { step: 'checked', manifest: undefined, sealedAgain: true };
      if (step !== 'checked' && !sealedAgain) return again;
      if (step !== 'checked') await moveTo(sale, again);
      throw wait('SALE_PART_DAMAGED', { after: LONGEST_WAIT_MS / 1000 });
    }
    if (e.why === 'STORAGE_ALLOWANCE' && !isAgain(sale.state) && !comesFree(sale, e.call.details || {})) return { step: 'declining', reason: 'too_large' };
    throw e;
  }

  /** Is there room at Junction41 before it ends the sale? */
  function comesFree(sale, { neededBytes, allowedBytes, nextFreeAt }) {
    return neededBytes <= allowedBytes && !(Date.parse(nextFreeAt) >= hiredAt(sale).getTime() + SALE_MS);
  }

  const save = ({ paths, state: before }, state) => inWorker('save', {
    file: paths.file, folder: paths.folder, text: JSON.stringify(state, null, 2),
    hadParts: WITH_PARTS.includes(before.step), needsParts: WITH_PARTS.includes(state.step), isDone: DONE.includes(state.step),
  });

  async function moveTo(sale, next) {
    const { agentInfo, jobId } = sale;
    const state = { ...sale.state, ...next, records: undefined, refusedAt: undefined, waiting: undefined, at: now().toISOString() };
    try { await save(sale, state); } catch (e) { throw Object.assign(failedStep(e, agentDir(agentInfo)), { reached: state.step }); }
    sale.state = state;
    sale.tries = 0;
    sale.waitsFor = null;
    if (isAgain(state)) sayAgain(sale);
    else if (state.step === 'posted') {
      bus.emitEvent?.('job.accepted', { jobId, agentId: agentInfo.id });
      log(`[Sale] ${jobId}: the data is stored and signed for, and the buyer can pay now.`);
    } else if (state.step === 'declined') {
      bus.emitEvent?.('job.declined', { jobId, agentId: agentInfo.id, reason: state.reason });
      log(`[Sale] ${jobId}: declined (${state.reason}${state.field ? `, ${state.field}` : ''}). The buyer reads why.`);
    } else if (state.step === 'over') {
      log(`[Sale] ${jobId}: it ended before the data was ready. Nothing to do.`);
    }
  }

  /** How far the second delivery is. */
  function sayAgain({ agentInfo, jobId, state: { step, by, codes = [], end } }) {
    const what = codes.map(shownCode).join(', ');
    if (step === 'checked') {
      log(`[Sale] ${jobId}: the buyer complained, Junction41 checked the data, and it isn't what was sold${what && ` (${what})`}. This program makes it ready again from the edition that was sold. The right data has to be there by ${minute(by)}, or ${OWED}.`);
    } else if (step === 'posted') {
      bus.emitEvent?.('job.delivered_again', { jobId, agentId: agentInfo.id });
      log(`[Sale] ${jobId}: the data was sent again, and the buyer has it. The dispute is closed. Nothing to do.`);
    } else if (step === 'over') {
      const why = { defaulted: `the right data didn't come in time, so ${OWED}`, unpaid: 'the buyer\'s payment for it didn\'t arrive, so the data wasn\'t sent again and you owe nothing. Contact support to put the order right' };
      bus.emitEvent?.('job.not_delivered_again', { jobId, agentId: agentInfo.id, reason: end });
      log(`[Sale] ${jobId}: ${why[end] || 'the data isn\'t needed again. Look at the order on Junction41'}.`);
    }
  }

  /** How Junction41 says that the sale ended, {step}, or null as long as it waits for its seller. `step`: how far it is here. */
  async function endAtJunction41(sale, { since, by, step }) {
    if (!sale.job) {
      try { sale.job = await ask(sale, (j41) => j41.getJob(sale.jobId)); } catch (e) {
        // It doesn't know the job. Nobody waits for that longer than any sale lasts.
        if (e.isGone && now().getTime() > (by ? Date.parse(by) : Date.parse(since) + SALE_MS)) return { step: 'over' };
        throw e;
      }
    }
    const end = isSealedSale(sale.job) ? endedAs(sale.job, step, sale.state) : undefined;
    if (end === undefined) throw wait('JUNCTION41_UNAVAILABLE', { detail: 'its answer has no sale.stage' });
    return end && { step: end, ...(isAgain(sale.state) && end === 'over' && { end: sale.job.status }) };
  }

  /** The end that the sale has come to, or null as long as it waits for its seller. */
  async function endOf(sale) {
    const end = await endAtJunction41(sale, sale.state);
    if (end && end.step === 'posted' && !await isMadeHere(sale)) {
      log(`[Sale] ${sale.jobId}: another program has ${isAgain(sale.state) ? `sent the data again with the key of ${sale.agentInfo.id}. The buyer has what that one stored.` : `answered this hire with the key of ${sale.agentInfo.id}. The buyer pays for what that one stored.`}`);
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
    log(`[Sale] ${jobId} waits: ${WAITING[why](agentInfo.id, detail)}. ${meanwhile(reached || (state && state.step), state)}`);
  }

  async function rest(sale, e) {
    sale.tries += 1;
    sale.job = null;
    const isWorthTelling = e.why === 'SALE_WORKER_FAILED' ? sale.workersLost >= TELL_OF_WORKERS : !e.quiet || sale.tries > 1;
    if (isWorthTelling) {
      tellWaiting(sale, e);
      const since = sale.waitsFor && sale.waitsFor.why === e.why ? sale.waitsFor.since : now().toISOString();
      sale.waitsFor = { why: e.why, detail: e.detail, since };
    }
    const ms = Math.max(Math.min(LONGEST_WAIT_MS, FIRST_WAIT_MS * 2 ** (sale.tries - 1)), Math.min(MAX_PATIENCE_S, e.after || 0) * 1000);
    fallAsleep();
    await Promise.race([sleep(ms), sale.called]);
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
    // One whose data is disputed may be asked for again, and only the file knows what was sold.
    if (!end || ['disputed', 'rework'].includes(sale.job.status) || time - sale.unreadableSince < BROKEN_MS) throw unreadable;
    sale.state = newState(sale);
    try { await moveTo(sale, end); } catch (e) {
      sale.state = null;
      throw e;
    }
  }

  /** Goes as far as can be gone now, with the lock. Returns what stopped it, or null when there is nothing more to do. */
  async function goOn(sale) {
    let unlock = null;
    sale.called = new Promise((resolve) => { sale.call = resolve; });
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
      if (!sale.state) {
        if (sale.heard && sale.heard.by) await tellUnknown(sale);
        return null;
      }
      if (sale.heard) await comeBack(sale);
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

  /**
   * A finished sale of which something was heard. While its data is disputed its file and its edition are kept. If the data
   * was found wrong and Junction41 waits for it once more, the sale goes on from `checked`: that is on the disk before
   * anything is sent, so it is done once, however often and from wherever it is heard.
   */
  async function comeBack(sale) {
    const { state } = sale;
    const isNoted = now().getTime() - Date.parse(state.disputedAt) < DISPUTE_NOTED_MS;
    if (state.step !== 'posted' || isAgain(state) || (isNoted && !sale.heard.by)) return;
    sale.job = null;
    try { sale.job = await ask(sale, (j41) => j41.getJob(sale.jobId)); } catch (e) {
      if (!e.isGone) throw e;
      return;
    }
    if (isAskedAgain(sale.job)) {
      const { deliverAgainBy, check: found } = sale.job.sale;
      if (!state.order || !state.record) { await tellUnknown(sale); return; }
      const codes = Array.isArray(found && found.codes) ? found.codes.slice(0, 8) : [];
      await moveTo(sale, { step: 'checked', delivery: 2, by: deliverAgainBy, codes, manifest: undefined, sealedAgain: undefined });
    } else if (sale.job.status === 'disputed' && !isNoted) {
      const kept = { ...state, disputedAt: now().toISOString() };
      await save(sale, kept);
      sale.state = kept;
    }
  }

  /** The data is asked for again, and nobody here can say what was sold. Said once. The buyer hears that it is wrong as well. */
  async function tellUnknown(sale) {
    const { agentInfo, jobId } = sale;
    if (unknown.has(jobId)) return;
    try { sale.job ??= await ask(sale, (j41) => j41.getJob(jobId)); } catch (e) {
      if (!e.isGone) throw e;
      return;
    }
    if (sale.job.sellerVerusId !== agentInfo.iAddress || !isAskedAgain(sale.job)) return;
    unknown.add(jobId);
    log(`[Sale] ${jobId}: Junction41 has found the data of this order wrong, and waits for it again until ${minute(sale.job.sale.deliverAgainBy)}. This computer has no note of what was sold, so nothing is sent. If another computer sold it, start its dispatcher. `
      + `Or put ${path.join(salesDir(agentDir(agentInfo)), `${jobId}.json`)} back from a backup. If the right data doesn't come by then, ${OWED}.`);
  }

  /** A sale that nothing is known of yet. Dataset and edition as Junction41 says them, until the checks have read the order. */
  function newState({ jobId, agentInfo, job, since }) {
    const { datasetTerms, sale } = job || {};
    return { v: 1, jobId, agentId: agentInfo.id, step: 'offered', since, dataset: datasetTerms && datasetTerms.datasetId, edition: sale && sale.edition };
  }

  /**
   * How far the sale is. What is `known` comes first, and of that the file: another program may have gone on with it while
   * this one waited. Null: it had ended before this program heard of it, or it is a finished one without a file.
   */
  function stateOf(sale, known) {
    if (known) return known;
    return sale.heard || (sale.job && endedAs(sale.job, 'offered')) ? null : newState(sale);
  }

  /** `heard`: what was heard of a sale that is finished here, {by?}. */
  function start(agentInfo, jobId, job, heard = null) {
    if (open.has(jobId)) return;
    const sale = {
      agentInfo, jobId, job, heard, paths: pathsOf(agentDir(agentInfo), jobId), since: now().toISOString(), state: null, known: null, savedRecords: null, unreadableSince: null, tries: 0, workersLost: 0, wasAway: false, waitsFor: null, told: new Map(),
    };
    open.set(jobId, sale);
    awake += 1;
    run(sale);
  }

  /** The sales that a program before this one left open, by their folders; by the lock, if it was killed before there was one. */
  function leftOpen(agentInfo) {
    try {
      const ids = namesIn(agentDir(agentInfo)).map((name) => name.replace(/\.lock$/, '')).filter((name) => JOB_ID.test(name));
      listed.add(agentInfo.id);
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
    /**
     * The buyer complained about a sale (`by` is null), or Junction41 has found its data wrong and waits for it again until
     * `by`. It may be heard any number of times. What counts is what Junction41 says of the job when it is asked.
     */
    disputed(agentInfo, jobId, by = null) {
      if (JOB_ID.test(jobId) && (by === null || Number.isFinite(Date.parse(by)))) start(agentInfo, jobId, null, { by });
    },
    /** Something happened to the sale. If it waits for its next try, or is about to, that comes now. */
    lookAgain(jobId) {
      const sale = open.get(jobId);
      if (sale) sale.call();
    },
    /** Is it being answered, or does it wait, in this program? */
    isOpen: (jobId) => open.has(jobId),
    /** Goes on with what a program before this one had begun. */
    resume() {
      for (const agentInfo of agents()) if (!listed.has(agentInfo.id)) for (const jobId of leftOpen(agentInfo)) start(agentInfo, jobId, null);
    },
    /** The sales that can't go on now: {jobId, agentId, why, text, since}. */
    waiting: () => [...open.values()].filter((sale) => sale.waitsFor).map(({ jobId, agentInfo, waitsFor: { why, detail, since } }) => ({
      jobId, agentId: agentInfo.id, why, text: WAITING[why](agentInfo.id, detail), since,
    })),
    /** Resolves when nothing is being done: each sale has ended, or waits for its next try. */
    idle: () => (awake === 0 ? Promise.resolve() : new Promise((resolve) => { resting.push(resolve); })),
  };
}

module.exports = { createSaleSeller, createWorkshop, diskDetail, readHire, jobHashOf, WAITING, SEAL_NETWORK };
