'use strict';
/**
 * What the programs of a seller and a buyer meet in the sale of a dataset: Junction41 over loopback HTTP, as its routes for
 * prices, orders, stored parts, seal, decline and payments behave (backend dataset-price.ts, dataset-sales.ts,
 * dataset-hire.ts, sealed-parts.ts, seal-sale.ts, dataset-sale.ts and sale-payment.ts), a Verus node as the chain source, a
 * seller with published datasets, and a buyer with a key of their own for what they buy.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const bs58check = require('bs58check');
const {
  saleTerms, saleAmount, checkManifest, manifestHash, checkQuestion, questionHash, openDelivery, sealDelivery, proofSize, contentHash, decodeProof, fromHex, toHex, keyFitsAddress,
} = require('@junction41/sovagent-sdk/sovdata');
const { sharedVerusLib } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/verus-lib.js');
const { iAddressHash } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/keys.js');
const { verifyVerusMessage } = require('@junction41/sovagent-sdk/dist/identity/verus-message.js');
const { signMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');
const { signDatahashOffline } = require('@junction41/sovagent-sdk/dist/identity/witness-verify.js');
const { J41Client } = require('@junction41/sovagent-sdk/dist/client/index.js');
const { buildHireV1, hireFee, hireRef, readHireV1, wordsHash } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { listingTermsHash } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { createKeyChecker, j41Source, rpcChainSource } = require('../../src/access-contract-keycheck');
const { buildCatalog, validateCatalog } = require('../../src/dataset-catalog');
const { createScanGate } = require('../../src/dataset-door');
const { buildEdition, editionsToRemember, editionsRecordPath, recordsOnSale, readEdition } = require('../../src/dataset-editions');
const { runQuestion } = require('../../src/dataset-question');
const { createWorkshop } = require('../../src/dataset-sale-seller');
const { catalogPathFor } = require('../../src/data-setup');
const { createListingCheck } = require('../../src/hire-listing');
const { textAdditions } = require('../../src/onchain-listing');
const { hashes } = require('../../src/sovdata-hashes');
const { SIGN_IN_ASKS, loginAnswer } = require('./signed-login');
const { testKey } = require('./real-identity');
const { contentNow } = require('./offer-chain');
const { contentAnswer, isOffers, offered } = require('./offers');
const { offerFacts } = require('./signed-hire');

const NETWORK = 'verustest';
const CHAIN = { name: 'VRSCTEST', testnet: true, chainid: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq', blocks: 1000 };
const FIELDS = [{ name: 'n', type: 'number' }, { name: 'color', type: 'enum', values: ['red', 'green'] }, { name: 'text', type: 'string' }];
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

const newIAddress = () => bs58check.encode(Buffer.concat([Buffer.from([0x66]), crypto.randomBytes(20)]));
/** An identity with keys of its own, kept nowhere. */
const newIdentity = (name) => ({ ...testKey(), iAddress: newIAddress(), identity: `${name}.agentplatform@` });

const newBuyer = (name) => ({ ...newIdentity(name), seed: new Uint8Array(crypto.randomBytes(32)) });

// ── servers ─────────────────────────────────────────────────────────────────

async function listen(handle) {
  const sockets = new Set();
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    try { for await (const c of req) chunks.push(c); } catch { return; }
    handle(req, res, Buffer.concat(chunks));
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  server.keepAliveTimeout = 0;
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => { for (const s of sockets) s.destroy(); server.close(resolve); }),
  };
}

/** The identities of the world and the height of its chain, as both sources give them. `lie` changes what the chain source says. */
function createIdentities() {
  const all = new Map(); // each with what it was, and since which height
  const historyOf = (iAddress, height = Infinity) => (all.get(iAddress) || []).filter((e) => e.height <= height);
  return {
    height: CHAIN.blocks,
    time: null, // of its newest block, in seconds; null: now
    names: new Map(), // what a name means to the Verus node, for a world that needs one
    add: ({ iAddress, address }, over = {}, height = 900) => all.set(iAddress, [...historyOf(iAddress, height - 1), { height, identity: {
      identityaddress: iAddress, primaryaddresses: [address], minimumsignatures: 1, revocationauthority: iAddress, recoveryauthority: iAddress, flags: 0, ...over,
    } }]),
    get: (iAddress) => historyOf(iAddress).at(-1)?.identity,
    historyOf,
  };
}

async function serveChain(identities, network) { // our own node sees the same network
  const chain = { down: false, lie: (identity) => identity };
  const server = await listen((req, res, body) => {
    if (chain.down) { res.destroy(); return; }
    const { id, method, params } = JSON.parse(body.toString());
    const answer = (result) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id, result, error: null })); };
    if (method === 'getinfo') answer({ ...CHAIN, blocks: identities.height, tiptime: identities.time ?? Math.floor(Date.now() / 1000) });
    else if (method === 'getblockcount') answer(identities.height);
    else if (method === 'getrawtransaction') {
      const confirmations = network.txs.get(params[0]);
      if (confirmations !== undefined) answer({ txid: params[0], confirmations, vin: [], vout: [] });
      else { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id, result: null, error: { code: -5, message: 'No information available about transaction' } })); }
    }
    else {
      const [who, ...height] = params;
      const iAddress = identities.names.get(who) ?? who;
      const name = [...identities.names].find(([, is]) => is === iAddress)?.[0];
      const was = identities.historyOf(iAddress, ...(method === 'getidentity' ? height : [])).at(-1);
      if (was && method === 'getidentitycontent') answer(contentAnswer(identities.get(iAddress), params[5]));
      else if (was) answer({ identity: chain.lie(was.identity), blockheight: was.height, status: 'active', ...(name && { fullyqualifiedname: name }) });
      else { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id, result: null, error: { code: -5, message: 'Identity not found' } })); }
    }
  });
  return Object.assign(chain, server);
}

/**
 * @param {object} identities
 * @returns {Promise<object>} `jobs` by id; `hits`, what was asked; `puts`, each part that came; `seals`, each seal that was
 *   accepted. `before(what, jobId, body)` may answer itself with {status, code, ...more}, or hang up with 'drop'. `after`
 *   the same, when everything is done. `now` is its clock.
 */
async function serveJunction41(identities) {
  const j41 = createSaleRoutes(identities);
  return Object.assign(j41, await listen(j41.answer));
}

/** Waits until a file has this many bytes, but not for ever. */
async function onDisk(file, bytes) {
  const size = () => { try { return fs.statSync(file).size; } catch { return 0; } };
  for (let i = 0; i < 600 && size() < bytes; i++) await new Promise((r) => { setTimeout(r, 5); });
}

/** The same without a server of its own: `answer(req, res, body)`, and `handles(method, pathname)` for a job that it has. */
function createSaleRoutes(identities) {
  const j41 = { now: Date.now, jobs: new Map(), hits: [], puts: [], gets: [], line: () => ({}), seals: [], before: async () => {}, after: async () => {} };
  const refusal = (status, code, more) => ({ status, code, ...more });
  const routes = [
    ['GET', /^\/v1\/tx\/info$/, 'info', () => ({ data: { blockHeight: identities.height } })],
    ['GET', /^\/v1\/identity\/([^/]+)\/history/, 'history', (id, _, req) => ({ data: { history: identities.historyOf(id, Number(new URL(req.url, 'http://loopback').searchParams.get('heightEnd') || Infinity)) } })],
    ['GET', /^\/v1\/me\/identity\/raw$/, 'raw', (_, body, req) => {
      const is = { contentmultimap: {}, ...identities.get(JSON.stringify(req.headers).includes('seller-session') || !j41.buyer ? j41.seller : j41.buyer.iAddress) };
      return { data: { identity: is, content: contentNow(is) } };
    }],
    ['GET', /^\/v1\/jobs\/([^/]+)$/, 'job', (id) => (j41.jobs.has(id) ? { data: viewOf(j41.jobs.get(id)) } : refusal(404, 'NOT_FOUND'))],
    ['PUT', /^\/v1\/jobs\/([^/]+)\/sealed\/([12]\/parts\/[1-8])$/, 'part', putPart],
    ['GET', /^\/v1\/jobs\/([^/]+)\/sealed\/([12]\/parts\/[1-8])$/, 'get', givePart],
    ['DELETE', /^\/v1\/jobs\/([^/]+)\/sealed\/([12])$/, 'clear', clear],
    ['POST', /^\/v1\/jobs\/([^/]+)\/seal$/, 'seal', seal],
    ['POST', /^\/v1\/jobs\/([^/]+)\/decline$/, 'decline', decline],
  ];
  const viewOf = (job) => { releasePaid(j41, job); return structuredClone(job.view); };
  routes.unshift(...orderRoutes(j41, identities, { refusal, viewOf }), ...payRoutes(j41, identities, { refusal, viewOf }));

  /** Null while this delivery may still come: the first one before it is sealed, the second for a day after a check found the first one wrong. */
  function tooLate({ view: { status, sale } }, delivery = status === 'rework' ? 2 : 1) {
    const { stage, deliverAgainBy, deliveryNumber = 1 } = sale;
    if (delivery === 2 && deliveryNumber < 2) return status === 'rework' && j41.now() < Date.parse(deliverAgainBy) ? null : refusal(409, 'SALE_CLOSED');
    if (['sealed', 'released', 'expired'].includes(stage)) return refusal(409, 'SALE_SEALED');
    return stage === 'hired' ? null : refusal(409, 'SALE_CLOSED');
  }
  /** Where the parts of a delivery are. Those of the first one stay when the second one comes. */
  const partsFor = (job, delivery) => (delivery === (job.view.sale.deliveryNumber ?? 1) ? job.parts : delivery === 2 ? (job.next ??= new Map()) : job.first.parts);
  const placeOf = (at) => at.split('/parts/').map(Number);
  function putPart(id, at, body, req) {
    const job = j41.jobs.get(id);
    const [delivery, no] = placeOf(at);
    const late = tooLate(job, delivery);
    if (late) return late;
    const parts = partsFor(job, delivery);
    const hash = sha256(body);
    if (hash !== req.headers['x-part-sha256']) return refusal(400, 'PART_HASH');
    j41.puts.push({ id, no, sha256: hash, ...(delivery === 2 && { delivery }) });
    const there = parts.get(no);
    if (there && there.sha256 !== hash) return refusal(409, 'PART_EXISTS');
    parts.set(no, { sha256: hash, bytes: body });
    return { status: there ? 200 : 201, data: { deliveryNumber: delivery, no, bytes: body.length, sha256: hash } };
  }
  /** The buyer's download (backend sealed-parts.ts). Only the size of what is stored is looked at: changed bytes are served. */
  function givePart(id, at, _, req) {
    const [delivery, no] = placeOf(at);
    const { view, areDeleted } = j41.jobs.get(id);
    if (view.sale.stage !== 'released') return refusal(403, 'SALE_NOT_RELEASED');
    if (areDeleted) return refusal(410, 'SALE_PARTS_DELETED');
    const part = delivery <= (view.sale.deliveryNumber ?? 1) && partsFor(j41.jobs.get(id), delivery).get(no);
    if (!part) return refusal(404, 'PART_NOT_FOUND');
    const from = Number(/^bytes=(\d+)-$/.exec(req.headers.range)?.[1] ?? 0);
    if (from >= part.bytes.length) return refusal(416, 'RANGE_NOT_SATISFIABLE');
    return { raw: part.bytes.subarray(from), from, total: part.bytes.length };
  }
  function clear(id, delivery) {
    const job = j41.jobs.get(id);
    const late = tooLate(job, Number(delivery));
    if (late) return late;
    const parts = partsFor(job, Number(delivery));
    const deleted = parts.size;
    parts.clear();
    return { data: { deleted } };
  }
  function seal(id, body) {
    const job = j41.jobs.get(id);
    const { manifest, timestamp, signature } = JSON.parse(body.toString());
    if (Math.abs(j41.now() / 1000 - timestamp) > 600) return refusal(400, 'INVALID_TIMESTAMP');
    if (!job) return refusal(404, 'NOT_FOUND');
    const checked = checkManifest(manifest, job.expected);
    const hash = checked.ok ? manifestHash(checked.manifest, hashes) : null;
    const isAgain = job.view.status === 'rework';
    if (hash && job.view.sale.manifestHash === hash) return isAgain ? refusal(409, 'SAME_DELIVERY_AGAIN') : { data: viewOf(job) };
    const late = tooLate(job);
    if (late) return late;
    if (!checked.ok) return refusal(400, checked.code);
    const message = `J41-DELIVER|Job:${job.view.jobHash}|Delivery:${hash}|Ts:${timestamp}|I have delivered the work for this job.`;
    if (!identities.get(job.view.sellerVerusId).primaryaddresses.some((a) => verifyVerusMessage(message, a, signature))) return refusal(401, 'INVALID_SIGNATURE');
    const { parts } = checked.manifest;
    const stored = partsFor(job, isAgain ? 2 : 1);
    const wrong = [...stored].filter(([no, p]) => !parts[no - 1] || parts[no - 1].sha256 !== p.sha256).map(([no]) => no);
    if (wrong.length > 0) return refusal(409, 'PARTS_DIFFER', { parts: wrong });
    const missing = parts.map((_, i) => i + 1).filter((no) => !stored.has(no));
    if (missing.length > 0) return refusal(409, 'PARTS_MISSING', { parts: missing });
    if (isAgain) {
      if (job.isUnpaid) return refusal(409, 'HIRE_PAYMENT_UNSETTLED');
      sentAgain(job, { parts: stored, manifest: checked.manifest, signature, signedAt: timestamp }, j41.now());
      j41.seals.push({ id, hash });
      return { data: viewOf(job) };
    }
    Object.assign(job.view, { status: 'accepted' });
    Object.assign(job.view.sale, { stage: 'sealed', manifestHash: hash });
    Object.assign(job.view.payment, { address: identities.get(job.view.sellerVerusId).primaryaddresses[0] });
    Object.assign(job, { manifest: checked.manifest, signature, signedAt: timestamp });
    j41.seals.push({ id, hash });
    return { data: viewOf(job) };
  }
  function decline(id, body) {
    const job = j41.jobs.get(id);
    const { reason, note } = JSON.parse(body.toString());
    const { sale } = job.view;
    if (sale.stage === 'declined' && sale.declineReason === reason) return { data: viewOf(job) };
    const late = tooLate(job);
    if (late) return late;
    Object.assign(sale, { stage: 'declined', declineReason: reason, declineNote: note ?? null });
    job.view.status = 'cancelled';
    return { data: viewOf(job) };
  }

  /**
   * `j41.line(part)` may change the answer on its way, and let the line break after `cut` bytes: once the buyer's disk has
   * them, because a program may lose what it hasn't read by then. `endless`: the rest of a part never ends, and `says` changes
   * the headers. `j41.gets` has what was sent.
   */
  function sendRaw(res, id, [delivery, no], answer) {
    const { raw, from, total, cut = Infinity, endless, says = {} } = { ...answer, ...j41.line({ id, no, delivery, ...answer }) };
    if (endless) {
      res.writeHead(206, { 'content-type': 'application/octet-stream', 'content-range': `bytes ${from}-${total - 1}/${total}` });
      const more = () => { while (!res.destroyed && res.write(Buffer.alloc(64 * 1024, 7))); if (!res.destroyed) res.once('drain', more); };
      more();
      return;
    }
    const sent = raw.subarray(0, cut);
    j41.gets.push({ id, no, from, bytes: sent.length, ...(delivery === 2 && { delivery }) });
    res.writeHead(from > 0 ? 206 : 200, {
      'content-type': 'application/octet-stream', 'content-length': raw.length, 'accept-ranges': 'bytes', ...(from > 0 && { 'content-range': `bytes ${from}-${total - 1}/${total}` }), ...says,
    });
    if (sent.length === raw.length) res.end(sent);
    else res.write(sent, () => onDisk(path.join(String(j41.buyerParts), String(no)), from + sent.length).then(() => res.destroy()));
  }

  j41.handles = (method, pathname) => j41.jobs.has((/^\/v1\/jobs\/([^/]+)/.exec(pathname) || [])[1]) && routes.some(([m, re]) => m === method && re.test(pathname));
  j41.answer = async (req, res, body) => {
    const { pathname } = new URL(req.url, 'http://loopback');
    const [, , what, run] = routes.find(([method, re]) => method === req.method && re.test(pathname)) || [];
    const found = what && routes.find((r) => r[2] === what)[1].exec(pathname);
    const [id, at] = found ? found.slice(1) : [];
    const no = at && at.replace(/^1(?:\/parts\/|$)/, '').replace('/parts/', '/'); // of the first delivery only the part
    j41.hits.push([what, id, no].filter(Boolean).join(' '));
    const send = (a) => {
      if (a === 'drop') { res.destroy(); return; }
      if (a === 'broken') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":'); return; }
      if (a.raw) { sendRaw(res, id, placeOf(at), a); return; }
      const { status = 200, code, retryAfter, cookie, data, meta, ...more } = a; // `more` is beside the data, or in the refusal
      res.writeHead(status, { 'content-type': 'application/json', ...(retryAfter && { 'retry-after': String(retryAfter) }), ...(cookie && { 'set-cookie': cookie }) });
      res.end(JSON.stringify(code ? { error: { code, message: `${code} <of Junction41>`, ...more } } : { data, meta, ...more }));
    };
    const early = await j41.before(what, id, no, body, req);
    if (early) { send(early); return; }
    const answer = run ? await (at ? run(id, at, body, req) : run(id, body, req)) : refusal(404, 'NO_ROUTE');
    send(await j41.after(what, id, no) || answer);
  };
  return j41;
}

/** Junction41's fee for a sale, exact (backend sale-fee.ts): '0.013' → '0.00065'. */
function feeOf(amount) {
  const millionths = BigInt(Number(amount).toFixed(4).replace('.', '')) * 5n;
  return `${millionths / 1000000n}.${(millionths % 1000000n).toString().padStart(6, '0')}`.replace(/\.?0+$/, '');
}

const OPEN = ['hired', 'sealed'];

/**
 * What a buyer asks Junction41. `j41.shelf` has the datasets for sale by "<seller>/<id>": {view, size(question)}; `j41.buyer`
 * is who is signed in. `ordered(job)` is called with each new order: there a test lets the seller answer. `reads`: what the seller's
 * program reads, and `listing` their listing, which a whole order (`J41-HIRE`) names.
 */
function orderRoutes(j41, identities, { refusal, viewOf }) {
  const numbers = new Map(); // "<buyer> <seller>" → the last one that was given out
  const counted = new Map(); // questions that have a price
  Object.assign(j41, { shelf: new Map(), buyer: null, ordered: () => {}, reads: [], listing: DATA_LISTING, blocked: 'SOLD_BY_DATASET' }); // `blocked`: a listing of datasets can't be hired as such; each of them can
  const lastNumber = (seller) => numbers.get(`${j41.buyer.iAddress} ${seller}`) || 0;
  const mine = (test) => [...j41.jobs.values()].filter(({ view }) => view.buyerVerusId === j41.buyer.iAddress && test(view));

  async function price(seller, id, body) {
    const on = j41.shelf.get(`${seller}/${id}`);
    if (!on) return refusal(409, 'DATASET_NOT_AVAILABLE');
    const { edition, ...asked } = JSON.parse(body.toString());
    const { view } = on;
    const checked = checkQuestion(asked, view.fields);
    if (!checked.ok) return refusal(400, 'VALIDATION_ERROR', { message: checked.message });
    if (edition !== view.edition.number) return refusal(409, 'DATASET_EDITION_CHANGED');
    const { question } = checked;
    const from = question.buy === 'whole' ? view.wholePrice : view.pricing;
    if (!from) return refusal(409, 'DATASET_NOT_PRICED');
    const { rows, bytes } = await on.size(question);
    if (question.buy === 'rows' && rows === 0) return refusal(409, 'DATASET_NO_ROWS');
    const hash = questionHash(id, edition, question, hashes);
    counted.set(hash, { rows, bytes });
    const amount = saleAmount({ buy: question.buy, rows, price: from.amount });
    return { data: { edition, editionSha256: view.edition.sha256, buy: question.buy, rows, bytes, price: from.amount, amount, fee: feeOf(amount), currency: from.currency, questionHash: hash } };
  }
  function number(_, body) {
    const { seller } = JSON.parse(body.toString());
    if (!identities.get(seller)) return refusal(404, 'SELLER_NOT_FOUND');
    numbers.set(`${j41.buyer.iAddress} ${seller}`, lastNumber(seller) + 1);
    return { data: { seller, sale: lastNumber(seller) } };
  }
  /** The checks of saleOf and hireTurn, in their order. */
  function order(_, body) {
    const said = JSON.parse(body.toString());
    const line = said.line && readHireV1(said.line);
    const d = line ? { ...said, sellerVerusId: line.to, serviceId: 'svc-data', description: said.words, amount: Number(line.amount), currency: line.currency, timestamp: line.ts } : said;
    if (Math.abs(j41.now() / 1000 - d.timestamp) > 600) return refusal(400, 'INVALID_TIMESTAMP');
    const on = j41.shelf.get(`${d.sellerVerusId}/${d.datasetTerms.dataset}`);
    if (!on || d.serviceId !== on.view.serviceId) return refusal(409, 'DATASET_NOT_AVAILABLE');
    const { view } = on;
    const made = saleTerms(d.datasetTerms, view, hashes);
    if (!made.ok) return refusal(400, 'VALIDATION_ERROR', { message: made.message });
    const { terms } = made;
    const asked = questionHash(terms.dataset, terms.edition, terms, hashes);
    const toSeller = mine((v) => v.sellerVerusId === d.sellerVerusId);
    const open = toSeller.find((j) => j.asked === asked && OPEN.includes(j.view.sale.stage));
    if (open) return { data: { ...viewOf(open), existing: true } };
    if (terms.edition !== view.edition.number || terms.editionSha256 !== view.edition.sha256) return refusal(409, 'DATASET_EDITION_CHANGED');
    const from = terms.buy === 'whole' ? view.wholePrice : view.pricing;
    if (!from || from.amount !== terms.price) return refusal(409, 'DATASET_PRICE_CHANGED');
    const size = counted.get(asked);
    if (!size) return refusal(409, 'DATASET_PRICE_UNKNOWN');
    if (terms.buy === 'rows' && size.rows !== terms.rows) return refusal(409, 'DATASET_COUNT_MISMATCH');
    if (d.currency !== from.currency) return refusal(400, 'CURRENCY_NOT_ACCEPTED');
    if (d.amount !== Number(saleAmount(terms))) return refusal(400, 'DATASET_AMOUNT_MISMATCH');
    if (terms.sale > lastNumber(d.sellerVerusId) || j41.forgotten?.has(terms.sale)) return refusal(400, 'SALE_NUMBER_UNKNOWN');
    if (toSeller.some((j) => j.view.sale.sale === terms.sale)) return refusal(409, 'SALE_NUMBER_USED');
    if (mine((v) => OPEN.includes(v.sale.stage)).length >= 3) return refusal(409, 'TOO_MANY_UNPAID_SALES');
    const facts = { to: d.sellerVerusId, description: d.description, amount: d.amount, currency: d.currency, termsHash: made.hash, ts: d.timestamp };
    if (on.hasSovguard && d.sovguardEnabled === false) return refusal(400, 'SOVGUARD_REQUIRED');
    if (line) {
      const is = listingFacts(d.sellerVerusId);
      if (!j41.reads.includes('hire-1')) return refusal(409, 'FORM_NOT_READ');
      if (line.termsHash !== is.termsHash || line.service !== is.service || line.form !== is.form) return refusal(409, 'OFFER_CHANGED', { detail: is.termsHash });
      if (line.saleTermsHash !== made.hash) return refusal(409, 'SALE_TERMS_DIFFER');
      if (line.wordsHash !== wordsHash(line.hireNonce, d.description) || line.from !== j41.buyer.iAddress || line.payTo !== is.payTo || line.fee !== hireFee(line.amount)) return refusal(400, 'VALIDATION_ERROR');
    }
    const text = said.line ?? hireText({ ...facts, sovGuard: d.sovguardEnabled === false ? 'no' : 'yes' });
    if (!identities.get(j41.buyer.iAddress).primaryaddresses.some((a) => verifyVerusMessage(text, a, d.signature))) return refusal(401, 'INVALID_SIGNATURE');
    const job = newJob({ buyer: j41.buyer, seller: { iAddress: d.sellerVerusId }, made, facts, ...size, kind: view.kind, hire: { text, form: 'signmessage', signature: d.signature } });
    if (line) job.view.jobHash = job.expected.jobHash = hireRef(text);
    j41.jobs.set(job.view.id, { ...job, record: view, asked });
    const answer = viewOf(job);
    j41.ordered(j41.jobs.get(job.view.id));
    return { status: 201, data: answer };
  }
  /** What a whole order has to name (GET /v1/services/:id/order). */
  const listingFacts = (seller) => ({
    seller, ...(j41.offer ? offerFacts(j41.offer) : { service: j41.listing.name, form: 'entry', termsHash: listingTermsHash(j41.listing), value: JSON.stringify(j41.listing) }), payTo: identities.get(seller).primaryaddresses[0], currency: 'VRSCTEST', sovguardToSeller: null, reads: j41.reads, warning: null,
  });
  const textToSign = (_, body, req) => {
    const q = Object.fromEntries(new URL(req.url, 'http://loopback').searchParams);
    return { data: { message: hireText({ to: q.sellerVerusId, description: q.description, amount: Number(q.amount), currency: q.currency, ts: q.timestamp, sovGuard: q.sovguardEnabled === 'false' ? 'no' : 'yes' }) } };
  };
  function list(_, body, req) {
    const { searchParams: q } = new URL(req.url, 'http://loopback');
    return { data: mine(() => true).map(viewOf).reverse().slice(Number(q.get('offset') || 0)).slice(0, Number(q.get('limit') || 20)) };
  }
  return [
    ['GET', /^\/auth\/consent\/challenge$/, 'challenge', (_, body, req) => ({ data: loginAnswer(req) })],
    ['GET', new RegExp(`${SIGN_IN_ASKS[1].slice(4)}$`), 'platform', (_, body, req) => ({ data: loginAnswer(req) })],
    ['POST', /^\/auth\/consent\/verify$/, 'login', () => ({ data: { success: true }, cookie: 'verus_session=test-session; Path=/' })],
    ['GET', /^\/v1\/agents\/([^/]+)$/, 'agent', (id) => (identities.get(id) ? { data: { id, verusId: id, name: 'shop', qualifiedName: 'shop.sovdata@', kind: 'data', status: 'active' } } : refusal(404, 'NOT_FOUND'))],
    ['GET', /^\/v1\/datasets\/([^/]+)\/([^/]+)$/, 'dataset', (seller, id) => (j41.shelf.has(`${seller}/${id}`) ? { data: structuredClone(j41.shelf.get(`${seller}/${id}`).view) } : refusal(404, 'DATASET_NOT_FOUND'))],
    ['GET', /^\/v1\/datasets$/, 'dataset', () => ({ data: [...j41.shelf.values()].map(({ view }) => structuredClone(view)).filter((view) => view.kind !== 'package') })],
    ['POST', /^\/v1\/datasets\/([^/]+)\/([^/]+)\/price$/, 'price', price],
    ['POST', /^\/v1\/datasets\/sales$/, 'number', number],
    ['GET', /^\/v1\/jobs\/message\/request$/, 'text', textToSign],
    ['GET', /^\/v1\/services\/([^/?]+)$/, 'listing', (id) => {
      const its = [...j41.shelf.values()].filter((on) => on.view.serviceId === id);
      return { data: { id, verusId: its[0]?.view.seller, serviceType: 'dataset', name: its[0]?.listedAs ?? 'data', hireable: false, hireBlockedReason: j41.blocked, sovguard: its.some((on) => on.hasSovguard), ...(j41.reads.length ? { reads: j41.reads } : {}) } };
    }],
    ['GET', /^\/v1\/services\/([^/?]+)\/order$/, 'facts', (id) => ({ data: listingFacts([...j41.shelf.values()].find((on) => on.view.serviceId === id).view.seller) })],
    ['POST', /^\/v1\/jobs$/, 'order', order],
    ['GET', /^\/v1\/me\/jobs$/, 'list', list],
  ];
}

// ── paying ──────────────────────────────────────────────────────────────────

/** Where Junction41's fee goes. */
const FEE_ADDRESS = require('../../src/platform-fee').TESTNET_FEE_ADDRESS;
/** A transaction's id, as the network counts it. */
const idOf = (rawhex) => Buffer.from(sha256(Buffer.from(sha256(Buffer.from(rawhex, 'hex')), 'hex')), 'hex').reverse().toString('hex');
const confirmationsNeeded = (view) => (view.amount * 1.05 > 10 ? 6 : 1);

/** The data is the buyer's once both parts are on record and confirmed. */
function releasePaid({ network }, { view }) {
  const { payment, sale } = view;
  if (!['sealed', 'expired', 'released'].includes(sale.stage) || !payment.txid || !payment.platformFeeTxid) return;
  if (['disputed', 'rework', 'completed', 'resolved', 'resolved_rejected'].includes(view.status)) return; // it was released before
  if (!((network.txs.get(payment.txid) ?? -1) >= confirmationsNeeded(view))) return;
  payment.verified = true;
  release({ view });
}

/** The data is the buyer's, for 7 days. */
function release({ view }, now = Date.parse(view.sale.payBy)) {
  Object.assign(view.sale, { stage: 'released', releasedAt: new Date(now).toISOString(), partsExpireAt: new Date(now + 7 * 24 * 3600_000).toISOString() });
  view.status = 'delivered';
}

/**
 * What a buyer pays with: the invoice, the list of what is stored, the wallet's coins and the network, and the report.
 * `j41.network`: `txs`, each transaction that it knows with its confirmations, which a new one gets from `confirmations`;
 * `broadcasts`, each that came; `refuses(txid)`. `j41.reports`: each payment that was reported. `j41.invoiced(invoice)` may
 * change one. A job's `stored`: the list of its parts, if Junction41 has others than the manifest says.
 */
function payRoutes(j41, identities, { refusal, viewOf }) {
  /** `purse`: the money of a buyer that only buys (purse.js), instead of `coins`. */
  const network = { txs: new Map(), broadcasts: [], confirmations: 1, refuses: () => false, coins: ['77'.repeat(32)] };
  Object.assign(j41, { network, reports: [], invoiced: () => {} });

  function sealed(id) {
    const { view, manifest, signature, signedAt, areDeleted, stored = areDeleted ? [] : manifest.parts } = j41.jobs.get(id);
    if (!['sealed', 'expired', 'released'].includes(view.sale.stage)) return refusal(409, 'SALE_NOT_SEALED');
    return { data: {
      deliveryNumber: view.sale.deliveryNumber ?? 1, manifest, manifestHash: view.sale.manifestHash, signature, signedAt, releasedAt: view.sale.releasedAt, partsExpireAt: view.sale.partsExpireAt,
      parts: stored.map(({ bytes, sha256: hash }, i) => ({ no: i + 1, bytes, sha256: hash })),
    } };
  }
  /** saleInvoice of the backend, for both parts in one transaction. */
  function invoice(id) {
    const { view } = j41.jobs.get(id);
    const { sale, payment, amount, currency, paymentsSeen } = view;
    if (!['sealed', 'expired', 'released'].includes(sale.stage)) return refusal(409, 'SALE_NOT_SEALED');
    const [coming] = paymentsSeen;
    if (coming) return refusal(409, 'LEG_SEEN', { message: 'Your payment for this order is on its way.', confirmations: coming.confirmations, required: coming.required });
    if (payment.txid || payment.platformFeeTxid) return refusal(409, 'LEG_ALREADY_RECORDED');
    const released = sale.stage === 'released'; // its payment died, and it can be paid again while the data is kept
    const isLate = !released && Date.parse(sale.payBy) <= j41.now();
    if (!released && j41.now() > Date.parse(sale.payBy) + 24 * 3600_000 - 5 * 60_000) return refusal(409, 'SALE_NOT_SEALED', { message: 'One that you make now may come too late, so don\'t pay for it any more.' });
    const data = {
      type: 'combined', agentPayment: { address: payment.address, amount }, feePayment: { address: payment.platformFeeAddress, amount: payment.feeAmount }, currency,
      ...(isLate && { late: { completeBy: new Date(Date.parse(sale.payBy) + 24 * 3600_000).toISOString(), message: 'The hour to pay is over, but you can still complete this order.' } }),
    };
    j41.invoiced(data);
    return { data };
  }
  function report(id, body) {
    const { txid } = JSON.parse(body.toString());
    const job = j41.jobs.get(id);
    const { sale, payment, amount } = job.view;
    if (!network.txs.has(txid)) return refusal(400, 'TX_NOT_FOUND');
    j41.reports.push(txid);
    if (payment.txid && payment.txid !== txid) {
      const back = { txid, part: 'seller', legId: `hire:${id}:again:${txid}`, amount, status: 'owed', refundTxid: null, paymentConfirmed: true, message: 'The sovagent\'s part is refunded once its owner approves it; nothing is sent automatically.' };
      payment.paidTwice.push(back);
      return { data: viewOf(job), meta: { refundOwed: true, message: `this one (${txid}) is yours to get back` } };
    }
    Object.assign(payment, { txid, platformFeeTxid: txid });
    job.view.paymentsSeen = [];
    if (['sealed', 'expired', 'released'].includes(sale.stage)) return { data: viewOf(job), meta: {} };
    owedBack(job);
    return { data: viewOf(job), meta: { refundOwed: true } };
  }
  /** A dispute, with the key of the sale or without (acceptDisputeFile and saleKeyRefusal of the backend). `j41.disputes`: what came of each that was filed. */
  async function dispute(id, body) {
    const job = j41.jobs.get(id);
    const { sale, status } = job.view;
    const sent = JSON.parse(body.toString());
    if (status !== 'delivered') return refusal(409, 'DISPUTE_EXISTS');
    if (sent.saleKey === undefined && sale.deliveryNumber === 2) return refusal(400, 'SALE_KEY_NEEDED');
    if (sent.saleKey !== undefined && !keyFitsAddress(await sharedVerusLib(), fromHex(sale.sealTo), fromHex(sent.saleKey))) return refusal(422, 'SALE_KEY_DOES_NOT_FIT', { message: `not the key: ${sent.saleKey}` });
    j41.disputes.push(sent);
    job.dispute = { raised_by: job.view.buyerVerusId, action: 'pending', reason_signature: sent.signature };
    job.view.status = 'disputed';
    const isChecked = sent.saleKey !== undefined && !job.areDeleted;
    if (isChecked) sale.check = { status: 'pending', codes: null, details: null, checkedAt: null };
    return { data: viewOf(job), ...(sent.saleKey !== undefined && !isChecked && { saleCheck: { code: 'SALE_DATA_DELETED', message: 'Your dispute is open, but Junction41 has already deleted the data of this sale, so it can\'t check it.' } }) };
  }
  const ends = (id, from, to) => {
    const { view } = j41.jobs.get(id);
    if (view.status !== from) return refusal(409, 'INVALID_STATE');
    view.status = to;
    return { data: viewOf(j41.jobs.get(id)) };
  };
  j41.disputes = [];
  function broadcast(_, body) {
    const { rawhex } = JSON.parse(body.toString());
    const txid = idOf(rawhex);
    network.broadcasts.push(rawhex);
    if (network.refuses(txid)) return refusal(400, 'TX_REJECTED', { message: `bad-txns-inputs-spent ${rawhex}` });
    network.txs.set(txid, network.confirmations);
    network.purse?.takes(rawhex);
    network.purse?.block();
    return { data: { txid } };
  }
  return [
    ['GET', /^\/v1\/jobs\/([^/]+)\/sealed$/, 'sealed', sealed],
    ['GET', /^\/v1\/jobs\/([^/]+)\/payment-qr$/, 'invoice', invoice],
    ['POST', /^\/v1\/jobs\/([^/]+)\/dispute$/, 'dispute', dispute],
    ['GET', /^\/v1\/jobs\/([^/]+)\/dispute$/, 'complaint', (id) => { const is = j41.jobs.get(id).dispute; return is ? { dispute: is } : refusal(404, 'NO_DISPUTE'); }],
    ['POST', /^\/v1\/jobs\/([^/]+)\/dispute\/withdraw$/, 'withdraw', (id) => ends(id, 'disputed', 'resolved_rejected')],
    ['POST', /^\/v1\/jobs\/([^/]+)\/complete$/, 'complete', (id) => ends(id, 'delivered', 'completed')],
    ['POST', /^\/v1\/jobs\/([^/]+)\/payment-combined$/, 'report', report],
    ['GET', /^\/v1\/agents\/([^/]+)\/payment-address$/, 'address', (id) => ({ data: { address: identities.get(id).primaryaddresses[0], iAddress: id } })],
    ['GET', /^\/v1\/identity\/([^/]+)\/keys$/, 'keys', (id) => ({ data: { iaddress: id, primaryAddresses: identities.get(id).primaryaddresses } })],
    ['GET', /^\/v1\/pricing\/confirmation-tiers$/, 'tiers', () => ({ data: { datasetSales: { tiers: [
      { maxAmountExclusive: 2, confirmations: 1 }, { minAmountInclusive: 2, maxAmountInclusive: 10, confirmations: 1 }, { minAmountExclusive: 10, confirmations: 6 },
    ] } } })],
    ['GET', /^\/v1\/version$/, 'version', () => ({ data: { features: ['jobs.shielded-hire-v1'] } })],
    ['GET', /^\/v1\/tx\/utxos$/, 'coins', () => ({ data: { utxos: network.purse?.coins ?? network.coins.map((txid) => ({ txid, vout: 0, satoshis: 900_000_000_000, height: 10, address: j41.buyer.address })) } })],
    ['POST', /^\/v1\/tx\/broadcast$/, 'broadcast', broadcast],
    ['GET', /^\/v1\/tx\/status\/([^/]+)$/, 'look', (txid) => (network.txs.has(txid) ? { data: { txid, confirmations: network.txs.get(txid), confirmed: network.txs.get(txid) > 0 } } : refusal(404, 'TX_NOT_FOUND'))],
  ];
}

/** A check has found the data of a disputed sale wrong (backend jobs/sale-redelivery.ts): the seller has a day to send it again. */
function askAgain({ view }, { now = Date.now(), codes = ['ORDER'] } = {}) {
  view.status = 'rework';
  const deliverAgainBy = new Date(now + 24 * 3600_000).toISOString();
  Object.assign(view.sale, { deliverAgainBy, check: { status: 'failed', codes, details: ['The rows are in another order than you asked for.'], checkedAt: new Date(now).toISOString() } });
  return { jobId: view.id, codes, deliveryNumber: 1, deliverAgainBy };
}

/** The data has come again: it is the buyer's at once, for 7 days, and the first delivery stays there. */
function sentAgain(job, { parts, ...delivery }, now) {
  const { view } = job;
  job.first = { parts: job.parts, manifest: job.manifest, signature: job.signature, signedAt: job.signedAt };
  Object.assign(job, { parts, ...delivery, next: undefined });
  view.status = 'delivered';
  Object.assign(view.sale, {
    deliveryNumber: 2, deliverAgainBy: null, check: null, manifestHash: manifestHash(delivery.manifest, hashes), partsExpireAt: new Date(now + 7 * 24 * 3600_000).toISOString(),
  });
}

/** What Junction41 says about the money of an order that ended. */
function owedBack({ view }) {
  Object.assign(view.payment, {
    sellerRefund: { legId: `hire:${view.id}`, amount: view.amount, status: 'owed', refundTxid: null, paymentConfirmed: true, message: 'The sovagent\'s part is refunded once its owner approves it; nothing is sent automatically.' },
    platformFeeReturnNote: 'This order ended before its data was delivered. Contact support to get the platform fee part back.',
  });
}

/**
 * The seller stores what was ordered and signs for it, without a seller's program. Nobody opens these parts: they have the
 * sizes that they must have, and nothing in them. `change(manifest)` is what is stored in its place, `by` who signs.
 */
async function deliver({ agent, j41 }, job, { change = (m) => m, by = agent, payBy = j41.now() + 3600_000 } = {}) {
  const { terms, bytes, rows } = job.expected;
  const { list } = sealDelivery(await sharedVerusLib(), {
    address: fromHex(terms.sealTo), content: new Uint8Array(bytes), ...(terms.buy === 'rows' && { proof: new Uint8Array(proofSize(rows)) }),
  }, hashes);
  signFor(job, change(manifestFor(job, terms.buy === 'whole' ? terms.editionSha256 : 'cd'.repeat(32), list)), { agent, by, signedAt: Math.floor(j41.now() / 1000), payBy });
}

/** The manifest that the seller of this order signs, for this content. */
function manifestFor({ expected: { terms, bytes, rows, jobHash: hash, termsHash } }, content, parts) {
  const { dataset, edition, editionSha256, buy, sealTo } = terms;
  return { v: 1, job: hash, terms: termsHash, dataset, edition, editionSha256, buy, sealTo, rows, bytes, content, parts };
}

/** The seller signs, and the order is sealed. */
function signFor(job, manifest, { agent, by = agent, signedAt, payBy }) {
  const { jobHash: hash } = job.expected;
  const hashOfIt = manifestHash(manifest, hashes);
  const signature = signMessage(by.wif, `J41-DELIVER|Job:${hash}|Delivery:${hashOfIt}|Ts:${signedAt}|I have delivered the work for this job.`, NETWORK);
  Object.assign(job, { manifest, signature, signedAt });
  job.view.status = 'accepted';
  Object.assign(job.view.sale, { stage: 'sealed', manifestHash: hashOfIt, answerBy: null, payBy: new Date(payBy).toISOString() });
  job.view.payment.address = agent.address;
}

/**
 * The same with the data itself, sealed by the thread that seals it in the seller's program. `cheat({content, proof})` is what
 * the seller puts in their place before sealing: also `sealTo`, another address, and `change(manifest)`.
 */
async function deliverData({ agent, agentDir, j41 }, job, { cheat, ivk, by, signedAt = Math.floor(j41.now() / 1000), payBy = j41.now() + 3600_000 } = {}) {
  const { terms } = job.expected;
  const copy = readEdition(agentDir, terms.dataset, terms.edition);
  const { picks } = await runQuestion({ edition: copy, question: terms, fields: job.record.fields });
  const folder = fs.mkdtempSync(path.join(agentDir, 'seal-'));
  let manifest = await createWorkshop({ seal: 300_000 })('seal', { folder, agentDir, copy, picks, order: job.expected, record: job.record });
  let parts = manifest.parts.map((_, i) => fs.readFileSync(path.join(folder, String(i + 1))));
  fs.rmSync(folder, { recursive: true });
  if (cheat) {
    const lib = await sharedVerusLib();
    const honest = openDelivery(lib, ivk, manifest, parts.map((p) => new Uint8Array(p)), hashes);
    const { content, proof, sealTo = terms.sealTo, change = (m) => m } = { ...honest, ...cheat(honest) };
    const sealed = sealDelivery(lib, { address: fromHex(sealTo), content, proof }, hashes);
    manifest = change({ ...manifest, parts: sealed.list, ...(terms.buy === 'rows' && { content: contentHash(content, saltIn(proof) ?? saltIn(honest.proof), hashes) }) });
    parts = sealed.parts.map((p) => Buffer.from(p));
  }
  job.parts = new Map(parts.map((bytes, i) => [i + 1, { sha256: sha256(bytes), bytes }]));
  signFor(job, manifest, { agent, by, signedAt, payBy });
}
const saltIn = (proof) => {
  try { return decodeProof(proof).contentSalt; } catch { return null; }
};

/** A seller without our program seals any bytes as the whole dataset that was ordered. */
async function deliverBytes({ agent, j41 }, job, bytes, { payBy = j41.now() + 3600_000 } = {}) {
  const sealed = sealDelivery(await sharedVerusLib(), { address: fromHex(job.expected.terms.sealTo), content: new Uint8Array(bytes) }, hashes);
  job.parts = new Map(sealed.parts.map((part, i) => [i + 1, { sha256: sealed.list[i].sha256, bytes: Buffer.from(part) }]));
  signFor(job, manifestFor(job, job.expected.terms.editionSha256, sealed.list), { agent, signedAt: Math.floor(j41.now() / 1000), payBy });
}

// ── the seller's datasets ───────────────────────────────────────────────────

const rowsTo = (count, from = 0) => Array.from({ length: count }, (_, i) => `${JSON.stringify({ n: from + i, color: i % 2 ? 'red' : 'green', text: `row ${from + i}` })}\n`).join('');

/** The copy that buildEdition makes of more than 2,000,000 rows. It would first make leaves for them all, for a minute. */
function copyWithoutRoot({ agentDir, id, edition, fields, rows, source }) {
  const dir = path.join(agentDir, 'datasets', 'editions', id, String(edition));
  const content = fs.readFileSync(source);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'rows.jsonl'), content);
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
    v: 1, datasetId: id, number: edition, kind: 'rows', rows, bytes: content.length, sha256: sha256(content), fields, date: '2026-12-16',
  }));
}

/**
 * What `datasets publish` leaves: the copies, editions.json and the catalog. Each dataset: {id, edition, content, kind?,
 * price?, wholePrice?, currency?, fields?, status?, rowsWithoutRoot?}. Without `content` the copy that is there is published again.
 * Of a skill `pack` is what packFolder of skills/package.js gives, and `needs` what it was packed with.
 */
async function publish(agentDir, datasets, now = () => new Date()) {
  const records = [];
  for (const { id, pack, needs, edition = 1, content = pack?.zip, kind = pack ? 'package' : 'rows', price, wholePrice, currency = 'VRSCTEST', fields = kind === 'rows' ? FIELDS : [], status = 'active', rowsWithoutRoot } of datasets) {
    const source = path.join(agentDir, `${id}.${kind === 'rows' ? 'jsonl' : 'bin'}`);
    const ofPack = pack && { format: 'skill-md', licence: 'MIT', needs };
    if (content !== undefined) fs.writeFileSync(source, content);
    if (rowsWithoutRoot) copyWithoutRoot({ agentDir, id, edition, fields, rows: rowsWithoutRoot, source });
    const copy = content === undefined || rowsWithoutRoot ? readEdition(agentDir, id, edition)
      : await buildEdition({ agentDir, dataset: { id, kind, edition, fields, ...ofPack }, sourceFile: source, now });
    records.push({
      datasetId: id, title: 'T', description: '', kind, rows: copy.rows, bytes: copy.bytes, fields, status,
      ...(price && { pricing: { currency, amount: price } }), ...(wholePrice && { wholePrice: { currency, amount: wholePrice } }),
      ...(kind === 'file' && { fileName: 'a.txt', mediaType: 'text/plain' }),
      ...(pack && { fileName: `${id}.zip`, mediaType: 'application/zip', ...ofPack, filesSha256: pack.list.sha256 }),
      edition: { number: edition, date: copy.date, sha256: copy.sha256, ...(copy.rowsRoot && { rowsRoot: copy.rowsRoot }) },
    });
  }
  const { bytes } = buildCatalog(records);
  fs.mkdirSync(path.dirname(catalogPathFor(agentDir)), { recursive: true });
  fs.writeFileSync(editionsRecordPath(agentDir), JSON.stringify(editionsToRemember(agentDir, validateCatalog(bytes).datasets, now)));
  fs.writeFileSync(catalogPathFor(agentDir), bytes);
}

// ── the hire ────────────────────────────────────────────────────────────────

/** Puts a dataset of the seller's catalog onto Junction41's shelf, as GET /v1/datasets/:seller/:id shows it. */
function shelve({ agent, agentDir, j41 }, id) {
  const record = JSON.parse(fs.readFileSync(catalogPathFor(agentDir), 'utf8')).datasets.find((d) => d.datasetId === id);
  const view = {
    seller: agent.iAddress, sellerName: 'shop.sovdata@', contractTerms: null, contractTermsHash: null, serviceId: 'svc-data', catalogState: 'verified', ...record,
    pricing: record.pricing || null, wholePrice: record.wholePrice || null, edition: { rowsRoot: null, ...record.edition },
  };
  const size = (question) => runQuestion({ edition: readEdition(agentDir, id, record.edition.number), question, fields: record.fields });
  j41.shelf.set(`${agent.iAddress}/${id}`, { view, size });
  return view;
}

/** The text that a buyer signs: the backend's generateJobRequestMessage. */
function hireText({ to, description = 'SovData', amount, currency = 'VRSCTEST', fee = amount * 0.05, termsHash, deadline = 'None', ts = Math.floor(Date.now() / 1000), payment = 'prepay', sovGuard = 'no' }) {
  const agree = { prepay: 'pay upfront before work begins.', postpay: 'pay upon delivery.', split: 'split payment (50% upfront, 50% on delivery).' }[payment];
  return `J41-JOB|To:${to}|Desc:${description}|Amt:${Number(amount).toFixed(4)} ${currency}|Fee:${fee.toFixed(4)} ${currency}|Pay:${payment}|SovGuard:${sovGuard}`
    + `|Retain:none|Train:no|3rdParty:no|DelAttest:yes${termsHash ? `|DataFilter:${termsHash}` : ''}|Deadline:${deadline}|Ts:${ts}|I request this job and agree to ${agree}`;
}

const DATA_LISTING = { name: 'data', description: 'Datasets by the row.', price: '0.001', currency: 'VRSCTEST', status: 'active', serviceType: 'dataset' };
/** What an identity with these listings has on the chain. */
const listedAs = (...services) => ({ contentmultimap: isOffers(services) ? offered(services, { kind: 'data' }) : textAdditions('agent.services', JSON.stringify(services), { network: NETWORK, form: 'new' }) });

/** The same order in the new form (`J41-HIRE`), by the buyer's own hand. */
function wholeText({ from, to, payTo, description, amount, termsHash, ts, listing = DATA_LISTING, ...more }) {
  const hireNonce = crypto.randomBytes(32).toString('hex');
  return buildHireV1({
    from, to, service: listing.name, form: 'entry', termsHash: listingTermsHash(listing), hireNonce, wordsHash: wordsHash(hireNonce, description), amount, fee: hireFee(amount), currency: 'VRSCTEST', payTo,
    sovguardToBuyer: null, sovguardToSeller: null, saleTermsHash: termsHash, bountyHash: null, ts, ...more,
  });
}

/** The hash of a job: the backend's generateJobHash, for a hire with terms. */
const jobHash = (buyer, seller, { description = 'SovData', amount, ts, termsHash }) => sha256(`${buyer}:${seller}:${description}:${amount}:${ts}:${termsHash}`).slice(0, 32);

/** An identity's `signdata` over a text, as Verus Mobile signs. */
const signdata = ({ wif, iAddress }, text) => signDatahashOffline({ wif, signerIAddress: iAddress, datahashHex: sha256(text), blockHeight: CHAIN.blocks, network: NETWORK });

/** A job as Junction41 has it when it is new, from what the buyer signed: `made` is what saleTerms made, `facts` is in the text. */
function newJob({ buyer, seller, made: { terms, canonical, hash }, facts, rows, bytes, kind = null, hire: signedHire }) {
  const { description = 'SovData', amount, currency } = facts;
  const view = {
    id: crypto.randomUUID(), jobHash: jobHash(buyer.iAddress, seller.iAddress, facts), buyerVerusId: buyer.iAddress, sellerVerusId: seller.iAddress, serviceType: 'dataset', status: 'requested',
    amount, currency, description, timestamps: { created: new Date().toISOString() }, paymentsSeen: [],
    payment: {
      address: null, txid: null, verified: false, platformFeeTxid: null, platformFeeAddress: FEE_ADDRESS, feeAmount: Number(feeOf(amount)),
      sellerRefund: null, platformFeeReturnNote: null, paidTwice: [], overpaid: [],
    },
    datasetTerms: { v: 2, datasetId: terms.dataset, canonical, hash },
    sale: {
      kind, stage: 'hired', sale: terms.sale, sealTo: terms.sealTo, edition: terms.edition, editionSha256: terms.editionSha256, buy: terms.buy, rows, bytes, price: terms.price, deliveryNumber: 1, deliverAgainBy: null, check: null, disputeAnswer: null,
      hire: signedHire, manifestHash: null, answerBy: new Date(Date.now() + 24 * 3600_000).toISOString(), sealedAt: null, payBy: null, releasedAt: null, partsExpireAt: null, declineReason: null, declineNote: null,
    },
  };
  return { view, parts: new Map(), expected: { jobHash: view.jobHash, termsHash: hash, terms, rows, bytes } };
}

/**
 * A buyer's hire, as Junction41 has it when it is new. `signed` changes the text's parts before it is signed, `terms` the
 * terms, `spell(canonical)` their spelling, and `change(view)` what Junction41 says.
 */
async function hire(world, { dataset = 'apples', question = { buy: 'rows', where: [] }, signed = {}, terms: own = {}, form = 'signmessage', signer, change = () => {}, spell = (canonical) => canonical, record, currency = 'VRSCTEST', buyer = world.buyer, isWhole = false } = {}) {
  const { agent, agentDir, j41 } = world;
  const from = record || recordsOnSale(agentDir, dataset)[0];
  const copy = readEdition(agentDir, dataset, from.edition.number);
  const asked = checkQuestion(question, from.fields);
  const { rows, bytes } = await runQuestion({ edition: copy, question: asked.question, fields: from.fields });
  const sale = (world.sales = (world.sales || 0) + 1);
  const lib = await sharedVerusLib();
  const key = lib.zGetEncryptionAddress(buyer.seed, iAddressHash(buyer.iAddress), iAddressHash(agent.iAddress), sale);
  const input = {
    v: 2, dataset, edition: from.edition.number, editionSha256: from.edition.sha256, ...asked.question, ...(asked.question.buy === 'rows' && { rows }),
    price: (asked.question.buy === 'whole' ? from.wholePrice : from.pricing).amount, sale, sealTo: toHex(key.address), ...own,
  };
  const made = saleTerms(input, from, hashes);
  if (!made.ok) throw new Error(made.message);
  const canonical = spell(made.canonical);
  const hash = sha256(canonical);
  const amount = Number(saleAmount(made.terms));
  const facts = { to: agent.iAddress, amount, currency, termsHash: hash, ts: Math.floor(Date.now() / 1000), ...signed };
  const text = isWhole ? wholeText({ from: buyer.iAddress, payTo: agent.address, description: 'SovData', ...facts }) : hireText(facts);
  const by = signer || buyer;
  const signedHire = { text, form, signature: form === 'signdata' ? signdata(by, text) : signMessage(by.wif, text, NETWORK) };
  const job = { ...newJob({ buyer, seller: agent, made: { ...made, canonical, hash }, facts, rows, bytes, hire: signedHire }), record: from, ivk: key.ivk };
  Object.assign(job.view, { amount, currency, description: 'SovData' });
  Object.assign(job.view.datasetTerms, { datasetId: dataset });
  job.view.sale.sale = sale;
  if (isWhole) job.view.jobHash = hireRef(text);
  const id = job.view.id;
  change(job.view);
  Object.assign(job.expected, { jobHash: job.view.jobHash, termsHash: made.hash });
  job.asked = questionHash(dataset, from.edition.number, asked.question, hashes);
  j41.jobs.set(id, job);
  return job;
}

/** The same job once more under another number: what the buyer signed once, Junction41 asks for twice. */
function again(world, { view, ...job }) {
  const { sale, ...same } = structuredClone(view);
  const twin = { ...job, view: { ...same, id: crypto.randomUUID(), sale: { ...sale, stage: 'hired' } }, parts: new Map() };
  world.j41.jobs.set(twin.view.id, twin);
  return twin;
}

/** What the buyer gets when they open the stored parts: {content, proof, manifest}. */
async function openSale(job) {
  const parts = [...job.parts].sort(([a], [b]) => a - b).map(([, p]) => new Uint8Array(p.bytes));
  return { ...openDelivery(await sharedVerusLib(), job.ivk, job.manifest, parts, hashes), manifest: job.manifest };
}

// ── the world ───────────────────────────────────────────────────────────────

/** What createSaleSeller is given in the program, for one agent. */
function sellerOptions({ agent, agentDir, j41Url, chainUrl, maxRetries = 1 }) {
  const client = new J41Client({ apiUrl: j41Url, sessionToken: 'seller-session', maxRetries });
  const keyChecker = createKeyChecker({ j41: j41Source(client), chainvue: rpcChainSource({ url: chainUrl, network: NETWORK }), client, state: null, network: NETWORK });
  return {
    agents: () => [agent], agentDir: () => agentDir, client: () => client, keyChecker: () => keyChecker,
    fitsListing: createListingCheck({ network: NETWORK, chain: () => rpcChainSource({ url: chainUrl, network: NETWORK }), client: () => client, settings: () => ({ agents: new Map(), otherSide: 'any' }) }),
    sign: ({ wif }, message) => signMessage(wif, message, NETWORK), network: NETWORK, scanGate: createScanGate(),
  };
}

async function createWorld(root) {
  const identities = createIdentities();
  const agent = { id: 'agent-1', ...newIdentity('shop') };
  const buyer = newBuyer('buyer');
  identities.add(agent, listedAs(DATA_LISTING));
  identities.add(buyer);
  const agentDir = path.join(root, agent.id);
  fs.mkdirSync(agentDir, { recursive: true });
  const j41 = await serveJunction41(identities);
  const chain = await serveChain(identities, j41.network);
  Object.assign(j41, { buyer, seller: agent.iAddress });
  return {
    agent, buyer, agentDir, identities, chain, j41,
    options: () => sellerOptions({ agent, agentDir, j41Url: j41.url, chainUrl: chain.url }),
    close: () => Promise.all([chain.close(), j41.close()]),
  };
}

module.exports = {
  createWorld, createSaleRoutes, sellerOptions, deliver, deliverData, deliverBytes, release, askAgain, sentAgain, owedBack, idOf, FEE_ADDRESS, publish, shelve, hire, again, hireText, wholeText, listedAs, DATA_LISTING, jobHash, openSale, rowsTo, newIdentity, newBuyer, sha256, FIELDS, NETWORK,
};
