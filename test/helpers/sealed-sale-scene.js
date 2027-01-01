'use strict';
/**
 * A seller of data in sealed hires, with all that the dispatcher has for it: the service of the sealed hires, the sales, a real catalog on the disk. Over
 * the stand-in for Junction41 (sealed-j41.js), which can read nothing of an order. The buyer is the core of sealed-scene.js, with what the SDK gives a buyer.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { listingTermsHash, checkSealedSale, checkStoredParts, saleKeyPair, saleOrder } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { hireAmount } = require('@junction41/sovagent-sdk/dist/sealed-hire/format/fields.js');
const { fromHex, openDelivery, saleAmount, toHex } = require('@junction41/sovagent-sdk/sovdata');
const { satsOf } = require('@junction41/sovagent-sdk/dist/hires/view.js');
const { sharedVerusLib } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/verus-lib.js');
const { J41Client } = require('@junction41/sovagent-sdk');
const { APP, READS } = require('../../src/app-id');
const keystore = require('../../src/keystore');
const { createScanGate } = require('../../src/dataset-door');
const { readEdition, recordsOnSale } = require('../../src/dataset-editions');
const { runQuestion } = require('../../src/dataset-question');
const { createSales } = require('../../src/dataset-sales');
const { createDataWay } = require('../../src/sealed-hires/data-way');
const { createSealedService } = require('../../src/sealed-hires/service');
const { hashes } = require('../../src/sovdata-hashes');
const { feeOf } = require('../../src/platform-fee');
const { createSealedJ41 } = require('./sealed-j41');
const { sideOf, unlock, signedBy, BUYER, SELLER } = require('./sealed-scene');
const { identityOf } = require('./sealed-seller-scene');
const { publish, rowsTo } = require('./sale-world');
const { keyOf } = require('./key-of');
const { contentNow } = require('./offer-chain');
const { testKey } = require('./real-identity');
const { clearFolder } = require('./clear-folder');

const NETWORK = 'verustest';
const coinsOf = (sats) => hireAmount(`${sats / 100_000_000n}.${String(sats % 100_000_000n).padStart(8, '0')}`);
const LISTING = { name: 'orchard', description: 'Datasets by the row.', price: '0', currency: 'VRSCTEST', status: 'active', paymentTerms: 'prepay', serviceType: 'dataset' };
const RED = { buy: 'rows', where: [{ field: 'color', op: 'eq', value: 'red' }] };
/** Enough for one session of the test: nobody signs in anew. */
const clientAs = (url, who) => new J41Client({ app: APP, reads: READS, apiUrl: url, sessionToken: who, maxRetries: 1 });

/** The seller's program over its folder: made again, it is a restart. `o` goes to the service; `events` and `lines` get what it tells. */
function sellerProgram({ root, url, agent, identity, events = [], lines = [], sales: more = {}, complained = () => {}, ...o }) {
  const sovagent = { ...agent, key: keyOf(agent) };
  const client = Object.assign(clientAs(url, agent.iAddress), { getChainInfo: async () => ({ blockHeight: 5000 }) });
  const log = (line) => { lines.push(line); };
  const emit = (event, data) => { events.push([event, data]); };
  const agentDir = (a) => path.join(root, a.id);
  const told = new Set();
  const p = { sovagent, client, payers: [] };
  p.sales = createSales({
    agents: () => [sovagent], agentDir, client: () => client, keyChecker: () => { throw new Error('the buyer of a sealed order is looked at before'); }, fitsListing: () => { throw new Error('and so is the listing'); },
    sign: () => { throw new Error('a sealed hire is signed by its own signer'); }, hiresOf: () => { const its = p.service.of(sovagent); return its && { open: its.sealed.open, sign: its.sign }; },
    network: NETWORK, scanGate: createScanGate(), bus: { emitEvent: emit }, log, firstTime: (id) => !told.has(id) && Boolean(told.add(id)), ...more,
  });
  p.service = createSealedService({
    sovagents: () => [sovagent], agentDir: (id) => path.join(root, id), keystore, network: NETWORK, clientOf: () => client,
    chain: () => ({ describe: () => ({ state: 'configured' }), getIdentityNow: async (who) => ({ iAddress: who, identity: structuredClone(identity) }), getContentNow: async () => contentNow(identity) ?? null }), // as a node: what it said once stays as it was
    checks: () => ({ ofBuyer: async () => ({ ok: true }), signedBy: async () => true }),
    rules: async () => null, hasRoom: () => true, mayExtend: () => 'yes', startWork: async () => { throw new Error('nobody works on a sale'); }, log, isOn: true, announcedIn: { dir: root }, emit,
    keepPayer: (_, is) => { p.payers.push(is); }, takes: ['work', 'data'], ways: { data: createDataWay({ sales: () => p.sales, complained: (a, job) => { complained(a, job); p.sales.disputed(a, job.id, job.sale.deliverAgainBy); } }) }, ...o,
  });
  /** What a poll does, and all that follows from it. */
  p.poll = async () => {
    p.sales.tend();
    const { data } = await client.request('GET', '/v1/me/jobs?role=seller&limit=100');
    p.service.poll(sovagent, data);
    for (let i = 0; i < 3; i++) { await new Promise((go) => { setTimeout(go, 20); }); await p.settled(); }
  };
  p.settled = async () => { while (p.service.of(sovagent).seller.list().some((h) => h.isRunning)) await new Promise((go) => { setTimeout(go, 5); }); await p.sales.idle(); };
  return p;
}

/**
 * @param {object} t
 * @param {{datasets?: object[], sales?: object, listing?: object}} [o] - `datasets`: as `publish` in sale-world.js takes them; `sales`: options of createSales; the rest: of the service
 */
async function createSaleScene(t, { datasets = [{ id: 'apples', content: rowsTo(40), price: '0.001', wholePrice: '0.03' }], listing = LISTING, checkSigned, ...o } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sealed-sale-'));
  unlock(root);
  const j41 = await createSealedJ41({ perHire: 1e6, inAll: 1e6, reads: 1e6, ...(checkSigned && { checkSigned }) });
  j41.sealedKinds = ['agent', 'dataset'];
  j41.salesOf.add(listing.id ?? listing.name); // an offer is ordered by its id
  const agent = { id: 'shop', identity: 'shop@', iAddress: SELLER, ...testKey() };
  const identity = { ...identityOf([listing]), primaryaddresses: [agent.address] };
  j41.identities.set(SELLER, identity);
  const agentDir = path.join(root, agent.id);
  fs.mkdirSync(agentDir, { recursive: true });
  await publish(agentDir, datasets);
  const s = { root, j41, agent, agentDir, identity, listing, lines: [], events: [], url: j41.url, publish: (list) => publish(agentDir, list) };
  s.make = (more = {}) => sellerProgram({ root, url: j41.url, agent, identity, lines: s.lines, events: s.events, ...o, ...more });
  s.program = s.make();
  await s.program.service.announce();
  assert.equal(s.program.service.announced()[0].isAnnounced, true, s.lines.join('\n'));
  s.restart = async (more) => { await s.program.service.stop(); s.program = s.make(more); };
  const client = clientAs(j41.url, BUYER);
  const makeBuyer = () => sideOf({ root, name: 'buyer', iAddress: BUYER, url: j41.url, now: Date.now, lines: s.lines });
  const buyer = makeBuyer();
  /** The same order, read anew from the buyer's folder. */
  s.reopened = (o) => ({ ...o, mine: makeBuyer().open(o.mine.ref) });

  /** A buyer's sealed order for this, as Junction41 has it when it is new. `terms`: what stands in them instead; `text`: another order altogether; `line`: other values than the listing's. */
  s.order = async ({ dataset = 'apples', question = { buy: 'whole' }, terms = {}, line = {}, text, record = recordsOnSale(agentDir, dataset)[0] } = {}) => {
    const { rows, bytes } = await runQuestion({ edition: readEdition(agentDir, dataset, record.edition.number), question, fields: record.fields });
    const { edition } = record;
    const wanted = {
      v: 3, dataset, edition: edition.number, editionSha256: edition.sha256, ...question, ...(question.buy === 'rows' && { rows, bytes }), price: (question.buy === 'whole' ? record.wholePrice : record.pricing).amount, ...terms,
    };
    // The SDK makes no order that doesn't fit its record. A buyer that wants one has a record that says so.
    const priced = question.buy === 'whole' ? 'wholePrice' : 'pricing';
    const shown = { ...record, datasetId: wanted.dataset, edition: { ...edition, number: wanted.edition, sha256: wanted.editionSha256 }, [priced]: { ...record[priced], amount: wanted.price } };
    const [key] = await s.program.service.of(s.program.sovagent).announcer.keys();
    const parties = { from: BUYER, to: SELLER };
    const mine = await buyer.order({
      kind: text === undefined ? 'data' : 'work', to: SELLER, intakeKey: key.pub, text: text ?? saleOrder(wanted, shown, parties),
      keepToo: async ({ jobSecret }) => ({ saleKey: Buffer.from((await saleKeyPair(jobSecret, parties)).ivk).toString('hex') }),
      line: {
        service: listing.name, form: 'entry', termsHash: listingTermsHash(listing), amount: hireAmount(saleAmount(wanted)), fee: coinsOf(feeOf(satsOf(saleAmount(wanted)))), currency: 'VRSCTEST', payment: 'prepay', payTo: SELLER, sovguardToBuyer: null, sovguardToSeller: null, deadline: null,
        ts: Math.floor(Date.now() / 1000), ...line,
      },
    });
    const { line: signed, signature, v, ...order } = mine.order();
    const job = j41.addJob({ ref: mine.ref, buyer: BUYER, seller: SELLER, order, text: signed, signature: signedBy(BUYER, signed) });
    await mine.setJob(job.id);
    return { mine, job, record };
  };
  /** What the buyer has in the end: the list of the parts out of the sealed message, held against the order, and then the content. */
  s.opened = async ({ mine, job, record }, { isPaid = true } = {}) => {
    const { text, swrap, sellerSigKey, confirm } = job.accept;
    await mine.accepted({ text, swrap, sellerSigKey, confirm });
    const said = await mine.find(job.sale.manifestHash);
    const { manifest } = checkSealedSale({ ref: mine.ref, order: mine.orderText(), record, manifest: said.text });
    const { parts, deliveryNumber } = await client.getSealedDelivery(job.id);
    checkStoredParts(manifest, parts);
    if (!isPaid) return { manifest };
    const bytes = [];
    for (const { no } of parts) {
      const pieces = [];
      for await (const piece of (await client.getSealedPart(job.id, deliveryNumber, no)).body) pieces.push(piece);
      bytes.push(new Uint8Array(Buffer.concat(pieces)));
    }
    const { content } = openDelivery(await sharedVerusLib(), fromHex(mine.kept().saleKey), manifest, bytes, hashes);
    return { manifest, content: Buffer.from(content) };
  };
  s.saleFile = (job) => JSON.parse(fs.readFileSync(path.join(agentDir, 'datasets', 'sales', `${job.id}.json`), 'utf8'));
  t.after(async () => {
    await s.program.service.stop();
    await s.program.sales.idle();
    await j41.close();
    keystore.lock();
    keystore.setMasterKeyPath(null);
    await clearFolder(root);
  });
  return s;
}

module.exports = { createSaleScene, sellerProgram, LISTING, RED, rowsTo, toHex, BUYER, SELLER };
