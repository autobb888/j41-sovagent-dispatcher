'use strict';
/**
 * Fetches data that was bought, opens it, checks it against what was ordered, and puts it into the person's folder. It is
 * paid for, so nothing of it may be lost, and nothing is said of the seller that wasn't seen.
 *
 * Each step leaves on the disk what the next run needs, so it goes on from wherever it was cut off:
 *
 *   <data-purchases>/<seller>-<sale>/delivery.json   what the seller signed for, as Junction41 gave it
 *   <data-purchases>/<seller>-<sale>/<number>        each part as it came. A shorter one than it should be goes on from there
 *   <data-purchases>/<seller>-<sale>/<number>.old    a part that the disk gave back wrong, until a new one is here
 *   <data-purchases>/<seller>-<sale>/delivery-2/     the same of the second delivery. The first one stays where it is
 *
 * There is a second delivery if the buyer complained and Junction41 found the first one wrong. It opens with the same key, is
 * checked as the first one was, and nothing that was found of the first one counts for it. Junction41 is asked for it when this
 * one was found wrong, or a dispute was opened: `delivery` in the purchase's file says which one is opened now.
 *
 * With all of that here, it needs nobody any more: Junction41 deletes its copy after 7 days. The parts are never deleted by
 * this program: whoever bought them decides. Opening and checking is done by a program of its own (dataset-open-child.js), which
 * may stall or die of what it reads. `step` in the purchase's file becomes `opened` once the data is in the person's folder.
 *
 * Whose fault it is, is told apart, because a dispute follows from it. The seller is to blame only for a part that doesn't open
 * alone where one that was made here does, and for what checkContent finds. Never for time, memory, a disk, the line or Junction41.
 */
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { checkContent, checkManifest, manifestHash, manifestText, toHex } = require('@junction41/sovagent-sdk/sovdata');
const { packageFault } = require('@junction41/sovagent-sdk/sovskills');
const { checkSealedSale } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { buildDeliverMessage } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { verifyIdentitySig } = require('./access-contract-keycheck');
const { isSealedPurchase, nameOf, purchaseFile, deliveryDir, readPurchase, readPurchases, damagedPurchases } = require('./data-purchase-files');
const {
  FIRST_NAP_MS, LAST_NAP_MS, SLOWER, paymentDied, factsOf, isNo, jobById, locked, minute, readFailure, refuse, save,
} = require('./dataset-sale-buyer');
const { fileNameOf, formatsOf, isOneFile } = require('./dataset-save-as');
const { isMissing, ifThere, makeFolder, replace, cleanUp } = require('./disk-files');
const { nodeFix } = require('./doctor');
const { printableText } = require('./hire');
const { whyNotPayable } = require('./hire-pay');
const { deliveryNo, disputeOf, isInQuestion, disputeCommand, disputeSoFar } = require('./dataset-sale-dispute');
const { purchaseKey } = require('./sale-key');
const { hireOf, keyOf, namedBy } = require('./sealed-hires/purchase');
const { hashes } = require('./sovdata-hashes');

const CHILD = path.join(__dirname, 'dataset-open-child.js');
const HEAP_MB = 512;
/** How long the check may take, and then the saving. */
const CHILD_MAX_MS = 5 * 60_000;
/** How long it waits altogether for a line that brings nothing. */
const GIVE_UP_MS = 10 * 60_000;
/** How often a part may arrive as another one than it should be. */
const MAX_WRONG = 3;
const READ_BYTES = 1024 * 1024;
/** For the files beside the data, and for what a disk loses between files. */
const ROOM_BESIDE = 1024 * 1024;
const DELIVERY = 'delivery.json';
const BLOCK_SECONDS = 60;
/** How many states of an identity are asked for. */
const MAX_STATES = 100;

/** For a command that a person pastes into their terminal. */
const shellWord = (text) => (/^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replaceAll('\'', '\'\\\'\'')}'`);
const isFull = (e) => e.code === 'ENOSPC' || e.code === 'EDQUOT';
const sized = (bytes) => (bytes < 100_000 ? `${bytes.toLocaleString('en-US')} bytes` : `${(bytes / 1e6).toFixed(1)} MB`);
const commandOf = ({ buyerId, jobId }, name, more = '') => `j41-dispatcher ${name} ${buyerId} ${jobId}${more}`;
const again = (o) => commandOf(o, 'data-open', `${o.wishes.out ? ` --out ${shellWord(o.wishes.out)}` : ''}${o.wishes.format ? ` --format ${shellWord(o.wishes.format)}` : ''}`);
const toAnother = (o) => `Go on with: ${commandOf(o, 'data-open', ' --out <folder>')}`;
const support = (o) => `Tell support, with the number of this order: ${o.jobId}.`;

// ── the purchase ────────────────────────────────────────────────────────────

/** Signs in, once it is needed: what is here already opens without Junction41. */
async function online(o) {
  if (!o.client) Object.assign(o, await o.connect());
  return o;
}

/** The purchase that this job is. What was ordered elsewhere has its key there. */
async function purchaseOf(o) {
  const state = readPurchases(o.agentDir).find((s) => s?.jobId === o.jobId);
  if (state) return state;
  const job = await jobById(await online(o), o.jobId);
  const { sellerVerusId: seller } = job;
  const its = await namedBy(job.sealed && o.sealed(), job);
  if (!its) throw refuse('ORDERED_ELSEWHERE', `This order wasn't made with this computer, so its key isn't here. Open it where it was made: on the website, with a phone or on another computer. If it was made here, put its folder under ${path.join(o.agentDir, 'sealed-hires')} back from a backup.`);
  const file = purchaseFile(o.agentDir, its);
  if (readPurchase(file)) throw refuse('ORDER_UNFINISHED', 'This order was made here, but this computer doesn\'t know yet that it arrived. Run the same `hire` command again: it finds the order.');
  if (damagedPurchases(o.agentDir, seller).includes(file)) {
    throw refuse('PURCHASE_FILE_DAMAGED', `${file} can't be read, so this computer doesn't know any more what you ordered, and can't check the data. Put it back from a backup, and run this again. Without one, tell support.`);
  }
  throw refuse('ORDERED_ELSEWHERE', 'This computer has no file of this order. If it was made with a phone, open it on the website with the phone that bought it: only there is the key. '
    + `If it was made on another computer, open it there. If it was made here, put ${file} back from a backup.`);
}

/**
 * Can the data be held against this record and these terms? They are from Junction41, and the check throws at some that don't
 * fit. So that is found before anything is fetched, and isn't taken for a fault of the seller.
 */
function checkRecord(o) {
  const { record, terms, price } = o.state;
  let fits = false;
  try {
    checkContent({ terms, record, manifest: { bytes: 1 }, content: new Uint8Array(0) }, hashes, { packageFault });
    fits = record.fields.every((field) => typeof field?.name === 'string') && (terms.buy === 'rows' || (record.rows === price.rows && record.bytes === price.bytes));
  } catch (e) {
    if (!(e instanceof TypeError)) throw e;
  }
  if (!fits) throw refuse('RECORD_UNUSABLE', `What Junction41 said about this ${nameOf(record) === 'skill' ? 'skill' : 'dataset'} when you ordered it can't be used to check the ${nameOf(record)}. That isn't the seller's fault. Nothing was fetched. ${support(o)}`);
}

/** What it is saved as: as it came, and then in the form that the person wishes, if that is another one. */
function formatsFor(o) {
  const { record } = o.state;
  const all = formatsOf(record);
  const { format = all[0] } = o.wishes;
  if (all.includes(format)) return [...new Set([all[0], format])];
  throw refuse('FORMAT_NOT_POSSIBLE', isOneFile(record) ? 'This is a file, and it comes as it is. Leave --format out.' : `This data can be saved as ${all.join(', ')}, and not as ${printableText(format, 40)}.`);
}

const folderOf = (o) => deliveryDir(o.agentDir, o.state);

/** Has all of this delivery come? By the sizes: what they are is looked at later. */
async function isAllHere(o) {
  let parts;
  try { ({ manifest: { parts } } = JSON.parse(fs.readFileSync(path.join(folderOf(o), DELIVERY), 'utf8'))); } catch { return false; }
  if (!Array.isArray(parts)) return false;
  const sizes = await Promise.all(parts.map((_, i) => bytesIn(path.join(folderOf(o), String(i + 1)))));
  return parts.every((part, i) => part?.bytes === sizes[i]);
}

/** The seller has sent the data again. What was found of the first delivery doesn't count for this one, nor does a dispute about that. */
const takeSecond = (o, said) => save(o, { ...o.state, step: 'released', wrong: undefined, signature: undefined, ...said, delivery: 2 });

/**
 * Is the data the buyer's by now? Junction41 hands it over when the payment is confirmed. It is asked as long as something is
 * missing here, and when this delivery is in question: then for how the dispute stands, and for a second one.
 */
async function mustBeReleased(o) {
  const { step, partsExpireAt, dispute } = o.state;
  const isReleased = ['released', 'opened'].includes(step);
  if (isReleased && !o.onlyNewer && !isInQuestion(o.state) && await isAllHere(o)) return;
  let job;
  try { job = await jobById(await online(o), o.jobId); } catch (e) {
    if (!isReleased || o.onlyNewer) throw e;
    o.isUnasked = true; // what is here is opened all the same
    return;
  }
  if (job.sale.stage === 'released') {
    o.isUnpaid = job.status === 'failed'; // the payment died after the data was handed over
    const said = { partsExpireAt: job.sale.partsExpireAt ?? partsExpireAt, dispute: disputeOf(job) };
    if (job.sale.deliveryNumber === 2 && deliveryNo(o.state) === 1) takeSecond(o, said);
    else if (!isReleased || !isDeepStrictEqual(said, { partsExpireAt, dispute })) save(o, { ...o.state, step: isReleased ? step : 'released', ...said });
    return;
  }
  if (isReleased) return;
  const next = commandOf(o, 'pay');
  const why = ['paying', 'paid'].includes(o.state.step) ? null : whyNotPayable(job, o.state.record);
  if (why) throw refuse(why.code, `${why.message} ${why.then}`);
  throw refuse('DATA_NOT_PAID', `The ${nameOf(o.state.record)} is yours once it is paid for, and the payment is confirmed. Go on with: ${next}`, { next });
}

// ── the person's folder ─────────────────────────────────────────────────────

const fileOf = (o, format) => path.join(o.out, fileNameOf(o.state.record, format));

/** Where the data goes if nobody names a folder. */
const folderFor = ({ agentDir, jobId, state }) => path.join(agentDir, 'data', `${state.terms.dataset}-${jobId.slice(0, 8)}${deliveryNo(state) === 2 ? '-again' : ''}`);

/** Why data can't be saved in this folder, or null. It must be empty, or not there yet, or one of `folders`, where this purchase was saved before. */
function whyNotInto(out, folders = []) {
  if (!out) return ['OUT_NOT_A_FOLDER', '--out names no folder.'];
  let names = [];
  try { names = fs.readdirSync(out); } catch (e) {
    if (e.code === 'ENOTDIR') return ['OUT_NOT_A_FOLDER', `${out} isn't a folder. Name another one with --out.`];
    if (e.code !== 'ENOENT') return ['OUT_NOT_USABLE', `${out} can't be used (${e.code}). Name another folder with --out.`];
  }
  if (names.length > 0) return folders.includes(out) ? null : ['OUT_NOT_EMPTY', `There is something in ${out} already, so nothing is saved there. Name a new folder with --out.`];
  const there = thereAbove(out);
  try { fs.accessSync(there, fs.constants.W_OK | fs.constants.X_OK); } catch (e) {
    return ['OUT_NOT_USABLE', `Nothing can be saved in ${out}, because ${there} can't be written to (${e.code}). Name another folder with --out.`];
  }
  return null;
}

/** Looked at before anything is fetched. */
function checkFolder(o) {
  const [code, why] = whyNotInto(o.out, o.state.folders) ?? [];
  if (code) throw refuse(code, `${why} Nothing was fetched. ${toAnother(o)}`);
}

/** The same before anything is ordered: {code, message}, or null. No order is known yet, so each folder of an earlier one counts. */
function whyNotSaved(agentDir, out) {
  const folders = readPurchases(agentDir).flatMap((state) => state?.folders ?? []);
  const [code, why] = whyNotInto(out && path.resolve(out), folders) ?? [];
  return code ? { code, message: `${why} Nothing was ordered.` } : null;
}

/** What runs that were killed left. No other one is at work for this purchase now. */
function clearFolder(o) {
  for (const name of fs.readdirSync(o.out)) {
    if (name.startsWith(`.${o.jobId}.`) && name.endsWith('.tmp')) fs.rmSync(path.join(o.out, name), { force: true });
  }
}

// ── fetching ────────────────────────────────────────────────────────────────

/** Is this list of parts what was ordered? As checkManifest says it. That of a sealed hire is held against the order as it lies here. */
function checkedList(o, manifest) {
  const { jobHash, termsHash, terms, price } = o.state;
  if (!isSealedPurchase(o.state)) return checkManifest(manifest, { jobHash, termsHash, terms, rows: price.rows, bytes: price.bytes });
  const hire = hireOf(o.sealed(), o.state);
  try { return { ok: true, manifest: checkSealedSale({ ref: hire.ref, order: hire.orderText(), record: hire.kept().saleRecord, manifest: manifestText(manifest) }).manifest }; } catch (e) {
    if (!(e.name === 'SealedHireError' || e instanceof TypeError)) throw e;
    return { ok: false, message: 'what the seller signed for is something else' };
  }
}
/** The delivery that Junction41 has: { deliveryNumber, manifest, signature, signedAt }. In a sealed hire it is in a message that only this side opens, and `hash` is what the seller signed for. Who signed it is looked at there. */
async function askDelivery(o) {
  const { client } = await online(o);
  const { deliveryNumber, manifest, signature, signedAt, parts } = await client.getSealedDelivery(o.jobId);
  if (!isSealedPurchase(o.state)) return { deliveryNumber, manifest, signature, signedAt };
  const sealed = o.sealed();
  const hire = hireOf(sealed, o.state);
  const job = await sealed.view(hire);
  await sealed.look(hire, job); // a computer that was away when it was paid hasn't seen the seller's answer yet
  try {
    const is = await sealed.saleDelivery(hire, job, parts, { checked: o.state.signedFor });
    return { deliveryNumber, manifest: is.manifest, hash: is.hash, signedAt: is.signedAt };
  } catch (e) {
    if (!['SealedHireError', 'HireError'].includes(e.name) || e.laterMs !== undefined) throw e;
    throw refuse('DELIVERY_DIFFERS', `What Junction41 has stored doesn't fit your order: ${e.message.replace(/\.$/, '')}. Nothing was fetched. ${support(o)}`);
  }
}

/** What the seller stored, by the list that they signed. The one that is here already counts, until the seller has sent it again. */
async function deliveryOf(o) {
  const file = path.join(o.folder, DELIVERY);
  const check = (d) => checkedList(o, d?.manifest);
  let kept = null;
  try { kept = JSON.parse(ifThere(() => fs.readFileSync(file, 'utf8'))); } catch (e) {
    if (e.syscall) throw e;
  }
  if (kept?.deliveryNumber && check(kept).ok) return { ...kept, manifest: check(kept).manifest };
  const { deliveryNumber, manifest, ...signed } = await askDelivery(o);
  const checked = check({ manifest });
  if (!checked.ok) {
    throw refuse('DELIVERY_DIFFERS', `What Junction41 has stored doesn't fit your order: ${checked.message.replace(/\.$/, '')}. Nothing was fetched. ${support(o)}`);
  }
  if (deliveryNumber === 2 && deliveryNo(o.state) === 1) { // it came just now
    const job = await jobById(await online(o), o.jobId);
    takeSecond(o, { partsExpireAt: job.sale.partsExpireAt, dispute: disputeOf(job) });
    useFolders(o);
    return deliveryOf(o);
  }
  if (deliveryNumber !== deliveryNo(o.state)) {
    throw refuse('DELIVERY_DIFFERS', `Junction41 gives another delivery of this order than the one it named before. Nothing was fetched. ${support(o)}`);
  }
  const delivery = { deliveryNumber, manifest: checked.manifest, ...signed };
  replace(file, JSON.stringify(delivery));
  return delivery;
}

const partFile = (o, no) => path.join(o.folder, String(no));
const asideOf = (o, no) => `${partFile(o, no)}.old`;
const bytesIn = async (file) => {
  try { return (await fs.promises.stat(file)).size; } catch (e) {
    if (isMissing(e)) return 0;
    throw e;
  }
};
const remove = (file) => fs.promises.rm(file, { force: true });

/** Read in pieces, so that other work has its turn. */
async function hashOfFile(file) {
  const hash = crypto.createHash('sha256');
  try {
    for await (const piece of fs.createReadStream(file, { highWaterMark: READ_BYTES })) hash.update(piece);
  } catch (e) { throw Object.assign(e, { path: file }); } // so that it isn't taken for the line
  return hash.digest('hex');
}
/** Is this file that part? What says no is read a second time, because a disk can give back something else once. */
const isPart = async (file, { sha256 }) => await hashOfFile(file) === sha256 || await hashOfFile(file) === sha256;

/**
 * How much of a part is here, for certain: one of the right size is the right one. Another one that isn't is put aside, and
 * looked at again by each run until a new one is here: Junction41 may have none any more, and the disk may read it right later.
 */
async function partHere(o, no, part) {
  const file = partFile(o, no);
  const old = asideOf(o, no);
  const isWhole = async (name) => await bytesIn(name) === part.bytes && isPart(name, part);
  if (await isWhole(file)) {
    await remove(old);
    return part.bytes;
  }
  if (await isWhole(old)) {
    await fs.promises.rename(old, file);
    return part.bytes;
  }
  const bytes = await bytesIn(file);
  if (bytes < part.bytes) return bytes;
  o.say(`  Part ${no} isn't on this computer's disk as it came. It is fetched again.`);
  await fs.promises.rename(file, old);
  return 0;
}

/** The nearest folder that is there. */
function thereAbove(folder) {
  while (!fs.existsSync(folder)) folder = path.dirname(folder);
  return folder;
}

/** Asked before anything is fetched: room for the parts that are missing, and for the data as it came. */
async function checkRoom(o, toFetch, toSave) {
  const needs = new Map(); // by disk
  for (const [folder, bytes] of [[o.folder, toFetch], [thereAbove(o.out), toSave]]) {
    const { dev } = await fs.promises.stat(folder);
    needs.set(dev, { folder, bytes: (needs.get(dev)?.bytes ?? ROOM_BESIDE) + bytes });
  }
  for (const { folder, bytes } of needs.values()) {
    const disk = await fs.promises.statfs(folder).catch(() => null); // not every one can be asked
    const free = disk?.blocks > 0 ? disk.bavail * disk.bsize : Infinity;
    if (free < bytes) throw noRoom(o, `The disk of ${folder} has ${sized(free)} left, and this needs ${sized(bytes)}. Nothing was fetched now.`);
  }
}
const noRoom = (o, what) => refuse('DISK_FULL', `${what} Make room, and run the same command again: ${again(o)}`, { retryable: true, next: again(o) });

/** The rest of a part, from where its file ends, until it is whole or something ends it. Nothing is written of one that has another size. */
async function fetchOnce(o, { deliveryNumber }, no, part, progress) {
  const file = partFile(o, no);
  const from = await bytesIn(file);
  const { client } = await online(o);
  const { total, body } = await client.getSealedPart(o.jobId, deliveryNumber, no, { from });
  if (total !== part.bytes) {
    await body[Symbol.asyncIterator]().return();
    throw Object.assign(new Error('another size'), { isWrong: true });
  }
  const handle = await fs.promises.open(file, 'a', 0o600);
  const onDisk = (work) => work.catch((e) => { throw Object.assign(e, { path: file }); }); // so that it isn't taken for the line
  try {
    let at = from;
    for await (const chunk of body) {
      await onDisk(handle.appendFile(chunk));
      at += chunk.length;
      if (at > progress.best) Object.assign(progress, { best: at, waited: 0, nap: FIRST_NAP_MS });
    }
    await onDisk(handle.sync());
  } finally { await handle.close(); }
}

/** Why Junction41 doesn't give a part, if asking again is no use. */
async function refusedPart(o, e, { parts }) {
  if (e.code === 'SALE_PARTS_DELETED') {
    const here = (await Promise.all(parts.map(({ bytes }, i) => bytesIn(partFile(o, i + 1)).then((n) => n === bytes)))).filter(Boolean).length;
    const old = parts.map((_, i) => i + 1).filter((no) => fs.existsSync(asideOf(o, no)));
    return refuse('DATA_DELETED', [
      `Junction41 has deleted its copy of this ${nameOf(o.state.record)}: it keeps it for 7 days. ${here} of ${parts.length} parts are on this computer, and the ${nameOf(o.state.record)} opens only with all of them.`,
      ...old.map((no) => `Part ${no} is here too, but the disk gives it back differently than it came. It stays in ${asideOf(o, no)}: run this again later, and look at the disk.`),
    ].join(' '));
  }
  return refuse(e.code, e.message, e.statusCode >= 500 ? { retryable: true, next: again(o) } : {});
}

/** A whole part, however often the line breaks. */
async function fetchPart(o, delivery, no, part) {
  const file = partFile(o, no);
  const progress = { best: 0, waited: 0, nap: FIRST_NAP_MS };
  let hasTold = false;
  for (let wrong = 0; ;) {
    let isWrong = false;
    try {
      await fetchOnce(o, delivery, no, part, progress);
      if (await isPart(file, part)) return;
      isWrong = true;
    } catch (e) {
      if (isFull(e)) {
        await remove(file);
        throw noRoom(o, `The disk of ${o.folder} is full. The parts that came whole are kept.`);
      }
      if (e.syscall && e.path) throw e;
      isWrong = e.isWrong || e.statusCode === 416;
      // Something on the way gives the whole part where the rest of it was asked for.
      const isFromStart = e.code === 'RESPONSE_INVALID' && e.statusCode === 200 && await bytesIn(file) > 0;
      if (isFromStart) await remove(file);
      else if (!isWrong) {
        if (e.code === 'PART_UNREADABLE' || (isNo(e) && ![401, 429].includes(e.statusCode))) throw await refusedPart(o, e, delivery.manifest);
        if (progress.waited + progress.nap > GIVE_UP_MS) {
          throw refuse('DOWNLOAD_BROKE', `The line to Junction41 is broken: nothing came for ten minutes. What came before that is kept. Run the same command again, and it goes on from there: ${again(o)}`, { retryable: true, next: again(o) });
        }
        if (e.statusCode === 401) o.client = null; // a long download can outlive the session
        if (!hasTold) o.say('  The line broke. It goes on from there.');
        hasTold = true;
        await o.sleep(progress.nap);
        progress.waited += progress.nap;
        progress.nap = Math.min(progress.nap * SLOWER, LAST_NAP_MS);
      }
    }
    if (!isWrong) continue;
    await remove(file);
    wrong += 1;
    progress.best = 0;
    if (wrong === MAX_WRONG) {
      throw refuse('PART_DAMAGED', `Part ${no} of the ${nameOf(o.state.record)} came damaged ${MAX_WRONG} times. That is Junction41's fault, or the line's, and not the seller's. The parts that came whole are kept. Run this again later: ${again(o)}. If it stays like this, tell support, with the number of this order: ${o.jobId}.`, { retryable: true, next: again(o) });
    }
    o.say(`  Part ${no} came damaged. It is fetched again.`);
  }
}

/** Everything that the manifest names is in the purchase's folder after this. A part that is whole isn't asked for. */
async function fetchParts(o, delivery) {
  const { parts, bytes } = delivery.manifest;
  const missing = [];
  let toFetch = 0;
  for (const [i, part] of parts.entries()) {
    const here = await partHere(o, i + 1, part);
    if (here < part.bytes) missing.push([i + 1, part]);
    toFetch += part.bytes - here;
  }
  await checkRoom(o, toFetch, bytes);
  for (const [no, part] of missing) {
    o.say(`  Fetching part ${no} of ${parts.length} (${sized(part.bytes)}).`);
    await fetchPart(o, delivery, no, part);
    await remove(asideOf(o, no));
  }
}

// ── opening and checking ────────────────────────────────────────────────────

/** Runs the child for one piece of work: {done}, {failed}, {isLate} or {died}, and what it said before: `rows` once the data was right, `saved`, `other`. */
function runChild(o, task) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [`--max-old-space-size=${HEAP_MB}`, ...o.childFlags, CHILD], { env: {}, stdio: ['pipe', 'pipe', 'ignore'] });
    const end = {};
    let timer;
    const limit = () => {
      clearTimeout(timer);
      timer = setTimeout(() => { end.isLate = true; child.kill('SIGKILL'); }, o.childMaxMs);
    };
    limit();
    let text = '';
    child.stdout.on('data', (chunk) => {
      text += chunk;
      const lines = text.split('\n');
      text = lines.pop();
      for (const line of lines) {
        try { Object.assign(end, JSON.parse(line)); } catch { /* then it hasn't said how it ended */ }
      }
      limit(); // each step has its own time
    });
    child.stdin.on('error', () => {}); // it is gone, and 'close' follows
    child.on('error', (e) => resolve({ failed: { code: e.code, syscall: e.syscall, path: process.execPath } }));
    child.on('close', () => {
      clearTimeout(timer);
      resolve(end.done || end.failed || end.isLate ? end : { ...end, died: true });
    });
    child.stdin.end(JSON.stringify(task));
  });
}

const tooLittle = (o, isRight) => refuse('TOO_LITTLE_MEMORY', `${isRight ? `The ${nameOf(o.state.record)} is right, but this computer couldn't finish saving it` : `This computer couldn't finish opening and checking the ${nameOf(o.state.record)}`}. Most likely it hasn't enough memory left. `
  + `Nothing was saved, and what came is kept. Close other programs, and run this again: ${again(o)}. If it stays like this, tell support.`, { retryable: true, next: again(o) });

/** The check was stopped, or couldn't end. Nobody has seen anything wrong with the data. */
function unfinished(o, { isLate, rows, failed }) {
  const { code, syscall, path: file, part } = failed || {};
  const isRight = rows !== undefined;
  if (isLate && !isRight) {
    const fix = nodeFix(o.nodeVersion);
    return refuse('CHECK_TOO_SLOW', `Checking the ${nameOf(o.state.record)} took more than ${o.childMaxMs / 60_000} minutes, and was stopped. Nothing was saved, and what came is kept. ${fix
      ? `Node ${o.nodeVersion} has a known fault that some data triggers. Install Node ${fix} or a newer one of its line, and run this again: ${again(o)}`
      : `Run this again when this computer has less to do: ${again(o)}. If it stays like this, tell support.`}`, { retryable: true, next: again(o) });
  }
  if (isLate) return refuse('SAVE_TOO_SLOW', `The ${nameOf(o.state.record)} is right, but saving it took more than ${o.childMaxMs / 60_000} minutes, and was stopped. Look at the disk of ${o.out}, and run this again: ${again(o)}`, { retryable: true, next: again(o) });
  if (code === 'FILE_EXISTS') return refuse('FILE_EXISTS', `${fileOf(o, o.formats[0])} is there already, and isn't this ${nameOf(o.state.record)}. It stays as it is. Move it away, or name a new folder with --out. ${toAnother(o)}`);
  if (code === 'PART_CHANGED') return refuse('PART_CHANGED', `This computer's disk gave back part ${part} of the ${nameOf(o.state.record)} differently than it came. Run this again: that part is read once more, and fetched again if it has to be. If it happens again, look at the disk. ${again(o)}`, { retryable: true, next: again(o) });
  if (isFull({ code })) return noRoom(o, `The disk of ${o.out} is full. Nothing was saved, and what came is kept.`);
  if (syscall) return Object.assign(new Error(`${code}, ${syscall}`), { code, syscall, path: file });
  if (failed && !['RangeError', 'ERR_MEMORY_ALLOCATION_FAILED', 'CANT_OPEN_HERE'].includes(code)) return Object.assign(new Error(code), { code: 'DATA_OPEN_FAILED' });
  return tooLittle(o, isRight);
}

/** Why the other form of the data isn't there. The data as it came is, so this is no failure. */
function whyNotMade(o, { isLate, failed: { code, row } = {} }) {
  const why = isLate ? 'it took too long' : code === 'ROW_UNREADABLE' ? `row ${row} can't be read` : code === 'TOO_DEEP' ? `a value in row ${row} is nested too deep`
    : code === 'NO_COLUMNS' ? 'the seller\'s catalog names no fields for its columns' : code === 'FILE_EXISTS' ? `${fileOf(o, o.formats[1])} is there already, and is something else`
    : isFull({ code }) ? 'the disk is full' : 'this computer couldn\'t do it';
  return `It couldn't be saved as ${o.formats[1]} too: ${why}.`;
}

/** Opens the data, checks it, and saves it. {failures} are the seller's. */
async function openAndCheck(o, { manifest }, ivk) {
  const { record, terms } = o.state;
  // First the purchase's file: so a run that is killed leaves no folder that the next one takes for somebody else's.
  if (!o.state.folders?.includes(o.out)) save(o, { ...o.state, folders: [...(o.state.folders ?? []), o.out] });
  makeFolder(o.out);
  clearFolder(o);
  const task = { folder: o.folder, ivk, manifest };
  const forms = o.formats.map((format) => ({ format, name: fileNameOf(record, format), temp: `.${o.jobId}.${crypto.randomBytes(6).toString('hex')}.tmp` }));
  o.say(`  Checking the ${nameOf(o.state.record)} against what you ordered.`);
  const end = await runChild(o, { what: 'check', ...task, terms, record, out: o.out, forms });
  if (!end.done) cleanUp(() => clearFolder(o));
  if (end.saved) return end;
  if (!end.done) throw unfinished(o, end);
  if (end.done.failures) return end.done;
  for (const no of manifest.parts.keys()) {
    const alone = await runChild(o, { what: 'openAlone', ...task, no: no + 1 });
    if (!alone.done) throw unfinished(o, alone);
    if (!alone.done.opens) return { failures: [{ code: 'PART_DOESNT_OPEN', detail: `Part ${no + 1}` }] };
  }
  throw tooLittle(o); // alone they all open
}

/**
 * Did the seller sign for this? {signed}: true or false, or null if that couldn't be asked, or if their identity changed more
 * often since than is looked at (`isTooOften`: then asking again is no use). `sellerChanged`: with a key that
 * their identity had when they signed, and hasn't any more. That is their right, and nothing is wrong then. The signature names
 * no height, so each state of the identity is tried, back to the one that was there before they signed: nobody can say after
 * which block that was, and a seller could change keys right before and after it.
 */
async function signatureOf(o, { manifest, signature, signedAt }) {
  const { seller, jobHash } = o.state;
  const text = buildDeliverMessage({ jobHash, deliveryHash: manifestHash(manifest, hashes), timestamp: signedAt });
  const fits = ({ ok, state }) => {
    try { return ok && verifyIdentitySig(state, text, signature, 'signmessage', { signerIAddress: seller, network: o.network }); } catch { return false; }
  };
  try {
    const { checker } = await online(o);
    const now = await checker.checkIdentity(seller);
    if (fits(now)) return { signed: true };
    const blocks = Math.max(0, (o.now() / 1000 - signedAt) / BLOCK_SECONDS);
    const before = now.state.atHeight - Math.ceil(blocks * 1.2) - 60; // for blocks that came faster than they should
    let then = now;
    for (let i = 0; i < MAX_STATES && then.state.height > before; i++) {
      then = await checker.checkIdentity(seller, { at: then.state.height - 1 });
      if (fits(then)) return { signed: true, sellerChanged: true };
    }
    return then.state.height > before ? { signed: null, isTooOften: true } : { signed: false };
  } catch { return { signed: null }; } // also where the sources gave no state
}

// ── what came of it ─────────────────────────────────────────────────────────

/** What the check found, for the person. Its own words name numbers, and those are used. */
function inPlainWords({ code, detail }, { terms, record }) {
  const [first, second] = (detail.match(/\d+/g) || []).map((n) => Number(n).toLocaleString('en-US'));
  switch (code) {
    case 'PACKAGE_DIFFERS': case 'PACKAGE_BREAKS_RULES': return detail;
    case 'PART_DOESNT_OPEN': return `Part ${first} of it wasn't made for the key of this order, or isn't whole.`;
    case 'CONTENT_SIZE': return 'It doesn\'t have the size that the seller signed for.';
    case 'CONTENT_HASH': return `The seller signed for ${nameOf(record) === 'skill' ? 'another skill' : 'other data'} than this.`;
    case 'EDITION_HASH': return `It isn't edition ${terms.edition} as the seller published it.`;
    case 'ROW_UNREADABLE': return `Row ${first} can't be read.`;
    case 'ROW_COUNT': return detail.startsWith('The proof') ? 'The seller\'s proof is for another number of rows.'
      : `It has ${first} rows, and ${terms.buy === 'whole' ? 'the seller\'s catalog says' : 'you ordered'} ${second}.`;
    case 'ROW_NOT_MATCHING': return `Row ${first} doesn't fit what you asked for.`;
    case 'ORDER': return `Row ${first} isn't at its place in the order that you asked for.`;
    case 'PROOF_MISSING': return `The seller's proof is missing, so nothing shows that these rows were in edition ${terms.edition}.`;
    default: return `The seller's proof is wrong: it doesn't show that these rows were in edition ${terms.edition}.`;
  }
}

/**
 * The data isn't what was ordered. Nothing of it is in the person's folder. It isn't the seller's doing if they didn't sign for
 * it. Where nobody can say that, the dispute is named too, with its last day: Junction41 looks at the data itself then.
 */
function dataIsWrong(o, failures, { signed, isTooOften }) {
  const codes = failures.map((f) => f.code);
  const until = o.state.partsExpireAt;
  const isOver = Date.parse(until) <= o.now();
  const dispute = disputeCommand(o, codes);
  const soFar = disputeSoFar(o.state, { open: again(o), buyerId: o.buyerId });
  const canDispute = (more = '') => `ou can open a dispute ${until ? `until ${minute(until)}` : 'for 7 days after the payment'}${more}, and give Junction41 the key of this one order, so that it can check the ${nameOf(o.state.record)} itself: ${dispute}`;
  const [next, then] = soFar ? [soFar.next, soFar.says] : signed === false ? [undefined, `The seller's signature doesn't fit it, so it may be that this didn't come from the seller. ${support(o)}`]
    : isOver ? [undefined, `The time to open a dispute ended on ${minute(until)}. ${support(o)}`]
      : signed ? [dispute, `Y${canDispute()}`]
        : isTooOften ? [dispute, `The seller has changed their identity too often since to look up whether they signed for it. Y${canDispute(' all the same')}`]
          : [again(o), `Whether the seller signed for it couldn't be checked now. Run this again in a few minutes: ${again(o)} If that stays so, y${canDispute(' all the same')}`];
  save(o, { ...o.state, wrong: signed === false ? undefined : codes });
  return {
    ok: false, code: 'DATA_WRONG', failures: codes, signed, next, ...(next === again(o) && { retryable: true }),
    message: [deliveryNo(o.state) === 2 ? `The seller sent this ${nameOf(o.state.record)} again, and it isn't what you ordered either.` : 'This isn\'t what you ordered.', ...failures.map((f) => inPlainWords(f, o.state)), `Nothing was saved. What came stays in ${o.folder}: keep it.`,
      then, ...(o.isUnasked && soFar ? ['That is how it was when Junction41 was last asked. It couldn\'t be asked now.'] : [])].join(' '),
  };
}

/** What there is to say of the signature. The data is right, whatever it is. */
const aboutSignature = ({ signed, sellerChanged }, name) => (sellerChanged ? [`The seller's identity has changed since they signed for this. Nothing is wrong with the ${name}.`]
  : signed ? [] : [`${signed === false ? 'The seller\'s signature for this delivery doesn\'t fit the seller\'s keys, neither those of now nor those of then.'
    : 'Whether the seller signed for this delivery couldn\'t be checked now.'} Nothing is wrong with the ${name} itself.`]);

/** It is in the person's folder, whole. Only now it is said. */
function dataIsHere(o, { rows, saved, other, ...end }, signature) {
  const { record, terms } = o.state;
  const [asItCame, wanted] = o.formats;
  const files = [asItCame, ...(other ? [wanted] : [])].map((format) => fileOf(o, format));
  save(o, { ...o.state, step: 'opened', wrong: undefined, ...(signature.signed && { signature }), files: [...new Set([...(o.state.files ?? []), ...files])] });
  const isProved = terms.buy === 'whole' || record.edition.rowsRoot != null;
  return {
    ok: true, code: 'DATA_OPENED', file: files.at(-1), format: other ? wanted : asItCame, files, isProved, ...signature,
    message: [
      `${deliveryNo(o.state) === 2 ? `The seller sent your ${nameOf(o.state.record)} again. It` : `Your ${nameOf(o.state.record)}`} is in ${files[0]} (${sized(saved.bytes)})${other ? `, and as ${wanted} in ${files[1]}` : ''}.`,
      terms.buy === 'whole' ? `It was checked: it is edition ${terms.edition}, as the seller published it.` : `It was checked: it has the ${rows === 1 ? 'row' : `${rows.toLocaleString('en-US')} rows`} that you asked for${isProved ? `, and the seller's proof shows that ${rows === 1 ? 'it is' : 'they are'} in edition ${terms.edition}` : ''}.`,
      ...(isProved ? [] : ['This edition has no fingerprint of its rows, so nobody can prove later that these rows were in it.']),
      ...(other?.hasApostrophe ? ['Some texts in the csv begin with a \' that isn\'t in the data: it keeps a spreadsheet from reading them as formulas.'] : []),
      ...(wanted && !other ? [whyNotMade(o, end)] : []),
      ...aboutSignature(signature, nameOf(record)),
      ...(o.isUnpaid ? [`${paymentDied(o.state.record)}: ${commandOf(o, 'pay')}`] : []),
      `What came from the seller stays in ${o.folder}. Delete that folder when you don't need it any more.`,
    ].join(' '),
  };
}

// ── the program ─────────────────────────────────────────────────────────────

/** Where this delivery is kept, and where it is saved. */
function useFolders(o) {
  o.out = o.wishes.out ?? folderFor(o);
  o.folder = folderOf(o);
  makeFolder(o.folder);
}

/** All of it, for a purchase that nobody else is working on. */
async function goOn(o) {
  o.state = readPurchase(purchaseFile(o.agentDir, o.state)) ?? o.state;
  checkRecord(o);
  o.formats = formatsFor(o);
  const before = deliveryNo(o.state);
  await mustBeReleased(o);
  if (o.onlyNewer && deliveryNo(o.state) === before) throw refuse('NOTHING_NEW', `The seller hasn't sent this ${nameOf(o.state.record)} again.`);
  useFolders(o);
  checkFolder(o);
  const delivery = await deliveryOf(o);
  await fetchParts(o, delivery);
  // After the parts: without the secret they are worth having too, because it may come back from a backup.
  const ivk = isSealedPurchase(o.state) ? await keyOf(hireOf(o.sealed(), o.state)) : await purchaseKey(o.agentDir, o.keys.iAddress, o.state).catch((e) => {
    throw e.isSecret ? refuse(e.code, `${e.message}, so the ${nameOf(o.state.record)} can't be opened here. All of it was fetched, and stays in ${o.folder}. Put the right one back from a backup, and run the same command again: ${again(o)}. Without it nobody can open the ${nameOf(o.state.record)} any more.`) : e;
  });
  const came = await openAndCheck(o, delivery, toHex(ivk));
  const wasSigned = isSealedPurchase(o.state) || o.state.signedFor === manifestHash(delivery.manifest, hashes); // checked before the payment, and in a sealed hire also when it was fetched
  const signature = o.state.signature ?? (wasSigned ? { signed: true } : await signatureOf(o, delivery));
  return came.failures ? dataIsWrong(o, came.failures, signature) : dataIsHere(o, came, signature);
}

/**
 * @param {object} o
 * @param {() => Promise<{client: object, checker: object}>} o.connect - signs in as the buyer. Asked only when something is missing here
 * @param {() => object} o.sealed - the buyer's sealed hires (createBuyer in sealed-hires/buyer.js). Asked only for a purchase that is one, or that nothing here names
 * @param {{iAddress: string}} o.keys
 * @param {string} o.buyerId - the buyer's name on this computer, for the commands to go on with
 * @param {string} o.agentDir
 * @param {string} o.network
 * @param {string} o.jobId
 * @param {{out?: string, format?: string}} [o.wishes] - where to, and as what
 * @param {boolean} [o.onlyNewer] - only if the seller has sent the data again: else NOTHING_NEW, and nothing is opened
 * @param {(line: string) => void} o.say
 * @param {number} [o.childMaxMs], [o.nodeVersion], [o.childFlags] - for the tests
 * @returns {Promise<object>} never throws: {ok, code, message, step, ..., file?, next?}
 */
async function openSale({
  now = Date.now, sleep = (ms) => new Promise((r) => { setTimeout(r, ms); }), lockWaitMs = 120_000, wishes = {}, childMaxMs = CHILD_MAX_MS, childFlags = [], nodeVersion = process.version, ...options
}) {
  const o = { ...options, now, sleep, lockWaitMs, wishes: { ...wishes, ...(wishes.out && { out: path.resolve(wishes.out) }) }, childMaxMs, childFlags, nodeVersion };
  const end = ({ message, next, ...more }) => ({
    ...more, message: printableText(message, 2000), ...factsOf(o.state), openBy: o.state?.partsExpireAt, ...(o.state && deliveryNo(o.state) === 2 && { deliveryNumber: 2 }), ...(o.folder && { storedIn: o.folder }), ...(next && { next }),
  });
  try {
    o.state = await purchaseOf(o);
    o.asked = o.state.asked;
    return end(await locked(o, () => goOn(o)));
  } catch (e) {
    if (!e.code) e.code = 'DATA_OPEN_FAILED';
    const { code, what, passes, ...said } = readFailure(e);
    const { message, more: { next, ...more } = {} } = what ? { message: `${what}. Your order stays as it is (job ${o.jobId}).`, more: { next: again(o), ...(passes && { retryable: true }) } } : said;
    // The command is named: `hire --pay` ends here too, and the same `hire` could order a newer edition.
    return end({ ok: false, code, message: next && !message.includes(next) ? `${message} Go on with: ${next}` : message, ...more, next });
  }
}

module.exports = { openSale, whyNotSaved };
