'use strict';
/**
 * A buyer of data from before every hire was sealed, for the tests: their home, the order as the program of then made it (before/), and against helpers/sale-world.js
 * the program of now, which goes on with it. New orders are in sealed-purchase-scene.js.
 */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const utxolib = require('@bitgo/utxo-lib');
const { J41Client } = require('@junction41/sovagent-sdk/dist/client/index.js');
const { createKeyChecker, j41Source, rpcChainSource } = require('../../src/access-contract-keycheck');
const { ownNode } = require('../../src/seller-address');
const { buyData } = require('./before/dataset-sale-buyer');
const { buyData: buyDataNow } = require('../../src/dataset-sale-buyer');
const { openSale } = require('../../src/dataset-sale-open');
const { paySale } = require('../../src/dataset-sale-pay');
const { planDatasetHire } = require('./before/dataset-hire');
const { HireError } = require('../../src/sealed-hires/errors');
const { saleKey } = require('../../src/sale-key');
const { newAgent } = require('../../src/signer/session');
const { permitFor } = require('../../src/signer/permits');
const { keyOf } = require('./key-of');
const { createWorld, publish, shelve, rowsTo, idOf, sha256, deliverData, deliverBytes, release, sentAgain, NETWORK } = require('./sale-world');

process.env.J41_ALLOW_INSECURE = '1'; // the SDK's agent takes no http without it, and everything here is on this computer
const CLI = path.join(__dirname, '..', '..', 'src', 'cli.js');
const KILL = path.join(__dirname, '..', 'fixtures', 'buyer-kill.js');
const HOUR = 3600 * 1000;
const RED = { where: ['color:eq:red'] }; // 13 of the 26 rows
const READY_BY = '2099-12-17T15:04:00.000Z';

/** A world with a buyer's home, and the seller's apples on sale. */
async function setUp(t, datasets = [{ id: 'apples', content: rowsTo(26), price: '0.001', wholePrice: '0.5' }]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'buy-'));
  const world = await createWorld(root);
  t.after(async () => {
    await world.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  world.home = path.join(root, 'home');
  world.buyerDir = path.join(world.home, '.j41', 'dispatcher', 'agents', 'buyer-1');
  fs.mkdirSync(world.buyerDir, { recursive: true });
  const { address, wif, identity, iAddress } = world.buyer;
  fs.writeFileSync(path.join(world.buyerDir, 'keys.json'), JSON.stringify({ address, wif, identity, iAddress }), { mode: 0o600 });
  await publish(world.agentDir, datasets);
  for (const { id } of datasets) shelve(world, id);
  world.j41.ordered = (job) => answer(job);
  return world;
}

/** What the seller answers to an order, as Junction41 says it then. */
function answer({ view }, stage = 'sealed', more = {}) {
  Object.assign(view.sale, { stage, answerBy: null, ...(stage === 'sealed' && { payBy: READY_BY }), ...more });
  view.status = { sealed: 'accepted', released: 'delivered' }[stage] || 'cancelled';
}

const shelfOf = ({ j41, agent }, id = 'apples') => j41.shelf.get(`${agent.iAddress}/${id}`);
const jobsOf = ({ j41 }) => [...j41.jobs.values()].map((j) => j.view);
const hitsOf = ({ j41 }, what) => j41.hits.filter((h) => h.split(' ')[0] === what).length;
const filesOf = ({ buyerDir }) => {
  const dir = path.join(buyerDir, 'data-purchases');
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
};
const stateOf = (world, sale = 1) => JSON.parse(fs.readFileSync(path.join(world.buyerDir, 'data-purchases', `${world.agent.iAddress}-${sale}.json`), 'utf8'));
const addressOf = async (world, sale) => (await saleKey(world.buyerDir, { buyer: world.buyer.iAddress, seller: world.agent.iAddress, sale })).addressHex;

/** The SDK's client as it was then: the one of now makes none of these requests any more. */
function clientOfThen(o) {
  const client = new J41Client(o);
  const post = async (at, body) => (await client.request('POST', at, body)).data;
  return Object.assign(client, {
    getDatasetPrice: (seller, datasetId, { edition, question }) => post(`/v1/datasets/${seller}/${datasetId}/price`, { ...question, edition }),
    createJob: (order) => post('/v1/jobs', order), createHireV1: (order) => post('/v1/jobs', order),
  });
}

/**
 * The buyer's program of then, with a clock that only its naps move (`onNap` runs in each). {result, text, asked, naps}: what came
 * out, what it said, the totals it asked about, and how long it wanted to wait. `reads`: what this program tells Junction41 that it reads.
 */
const buy = (world, flags, { reads, ...o } = {}) => ordersWith(buyData, world, flags, { client: clientOfThen({ apiUrl: world.j41.url, sessionToken: 'test-session', maxRetries: 1, ...(reads ? { reads } : {}) }), ...o });

/** The sealed hires of a buyer who has none, at a Junction41 that takes none for data: whatever would be ordered anew ends with that. */
const NO_HIRES = { me: {}, madeAs: () => null, sellerOf: async () => { throw new HireError('HIRE_KIND_NOT_YET'); } };
/** The same with the program of now: it goes on with what the one of then ordered. */
const goOn = (world, flags, o = {}) => ordersWith(buyDataNow, world, flags, { client: new J41Client({ apiUrl: world.j41.url, sessionToken: 'test-session', maxRetries: 1 }), sealed: NO_HIRES, ...o });

async function ordersWith(buyIt, world, flags = RED, { onNap = () => {}, start = Date.parse(READY_BY) - HOUR, client, ...over }) {
  const plan = await planDatasetHire({ client, seller: world.agent.iAddress, dataset: 'apples', ...flags });
  assert.equal(plan.ok, true, plan.message);
  const lines = [];
  const [asked, naps] = [[], []];
  let clock = start;
  world.j41.now = () => clock;
  const result = await buyIt({
    client, node: rpcChainSource({ url: world.chain.url, network: NETWORK, timeoutMs: 2000 }), keys: world.buyer, key: keyOf(world.buyer), buyerId: 'buyer-1', agentDir: world.buyerDir, ...plan, currency: 'VRSCTEST',
    say: (line) => lines.push(line), confirm: async (total) => { asked.push(total); return true; }, now: () => clock,
    sleep: async (ms) => {
      if (naps.push(ms) > 500) throw new Error('it waits for ever');
      clock += ms;
      await onNap(naps.length);
    },
    ...over,
  });
  return { result, text: lines.join('\n'), asked, naps };
}
/** What a transaction pays, to whom: {address: satoshis}. Change goes to the buyer. */
function paysOf(rawhex) {
  const network = utxolib.networks.verustest;
  return Object.fromEntries(utxolib.Transaction.fromHex(rawhex, network).outs.map(({ script, value }) => [utxolib.address.fromOutputScript(script, network), value]));
}
/** The transactions that left, each once. */
const paymentsOf = ({ j41 }) => [...new Set(j41.network.broadcasts)].map((raw) => ({ txid: idOf(raw), pays: paysOf(raw) }));

/** The wallet's stamp and the notes of payments, as cli.js keeps them. */
function partsIn(world, client, askPlatform) {
  const dispatcher = path.join(world.home, '.j41', 'dispatcher');
  const stamp = path.join(world.buyerDir, 'wallet-pending.json');
  const stamps = {
    load: () => (fs.existsSync(stamp) ? JSON.parse(fs.readFileSync(stamp, 'utf8')) : null),
    save: (record) => fs.writeFileSync(stamp, JSON.stringify(record)),
    clear: () => fs.rmSync(stamp, { force: true }),
    lockPath: `${stamp}.lock`,
  };
  fs.mkdirSync(path.join(dispatcher, 'payments'), { recursive: true });
  const recorded = [];
  return {
    stamps, recorded,
    parts: (job, amount) => ({
      dir: path.join(dispatcher, 'payments'), jobId: job.id, buyer: 'buyer-1', amount, platformTxid: job.payment.txid || null, stamps,
      askPlatform,
      lookup: (txid) => client.getTxStatus(txid), resend: (rawhex) => client.broadcast(rawhex), node: ownNode(client, rpcChainSource({ url: world.chain.url, network: NETWORK, timeoutMs: 2000 })),
      report: (txid) => client.recordPaymentCombined(job.id, txid), recordSend: (txid) => recorded.push({ txid, amount }),
    }),
  };
}

/** The program that pays, as buy() runs the one that orders. `sent`: what the spend ledger got. */
async function pay(world, jobId, { onNap = () => {}, bring, start = world.j41.now(), askPlatform = () => { throw new Error('a sale has a look of its own'); }, ...over } = {}) {
  const { wif, identity, iAddress } = world.buyer;
  const agent = newAgent(keyOf({ wif, identity, iAddress, network: NETWORK }), { apiUrl: world.j41.url });
  await agent.authenticate();
  const { client } = agent;
  client.maxRetries = 1; // the SDK asks again by itself, after real seconds
  const { parts, stamps, recorded } = partsIn(world, client, askPlatform);
  if (bring) stamps.bring = bring; // as for a VerusID that only buys, whose money comes over from another one
  const lines = [];
  const [asked, naps] = [[], []];
  let clock = start;
  world.j41.now = () => clock;
  const result = await paySale({
    client, keys: world.buyer, buyerId: 'buyer-1', agentDir: world.buyerDir, network: NETWORK, jobId, parts, gate: null,
    checker: checkerOf(world, client),
    freeWallet: async () => { if (world.j41.network.txs.has(stamps.load()?.txid)) stamps.clear(); },
    send: (outputs, onBuilt, more) => agent.sendMultiPayment(outputs, { onBuilt, ...more }), permit: (p) => permitFor(agent, p),
    say: (line) => lines.push(line), confirm: async (total) => { asked.push(total); return true; }, now: () => clock,
    sleep: async (ms) => {
      if (naps.push(ms) > 500) throw new Error('it waits for ever');
      clock += ms;
      await onNap(naps.length);
    },
    ...over,
  });
  agent.stop();
  for (const raw of world.j41.network.broadcasts) assert.ok(!`${JSON.stringify(result)}${lines.join()}`.includes(raw), 'the signed payment is in no text');
  return { result, text: lines.join('\n'), asked, naps, recorded };
}

/** Asks the seller's keys at Junction41 and at the world's Verus node. */
const checkerOf = (world, client) => createKeyChecker({ j41: j41Source(client), chainvue: rpcChainSource({ url: world.chain.url, network: NETWORK, timeoutMs: 2000 }), client, state: null, network: NETWORK });

/**
 * An order that Junction41 has handed over: what was asked for, sealed by the seller's program. `how` is for deliverData.
 * The buyer's program knows only that it can be paid.
 */
async function bought(t, flags = RED, { datasets, isReleased = true, ...how } = {}) {
  const world = await setUp(t, datasets);
  world.j41.ordered = () => {};
  const { jobs } = world.j41;
  const { result } = await buy(world, flags, { onNap: async () => {
    for (const job of jobs.values()) {
      if (job.view.sale.stage !== 'hired') continue;
      const { ivk } = await saleKey(world.buyerDir, { buyer: world.buyer.iAddress, seller: world.agent.iAddress, sale: job.view.sale.sale });
      await deliverData(world, job, { ivk, payBy: Date.parse(READY_BY), ...how });
    }
  } });
  assert.equal(result.code, 'DATA_READY', result.message);
  const [job] = jobs.values();
  if (isReleased) release(job);
  return purchaseIn(world, job);
}
/** The seller sends the data once more, after a check that found it wrong (askAgain). `how` is for deliverData. */
async function sendAgain({ world, job }, how = {}) {
  const { ivk } = await saleKey(world.buyerDir, { buyer: world.buyer.iAddress, seller: world.agent.iAddress, sale: job.view.sale.sale });
  const next = { ...job, view: structuredClone(job.view) };
  await deliverData(world, next, { ivk, ...how });
  const { parts, manifest, signature, signedAt } = next;
  sentAgain(job, { parts, manifest, signature, signedAt }, world.j41.now());
}

/** Where everything of a purchase is. */
function purchaseIn(world, job) {
  const { id, sale } = job.view;
  const parts = path.join(world.buyerDir, 'data-purchases', `${world.agent.iAddress}-${sale.sale}`);
  world.j41.buyerParts = parts;
  return { world, job, id, sale, parts, folder: path.join(world.buyerDir, 'data', `${job.expected.terms.dataset}-${id.slice(0, 8)}`) };
}

/** Any bytes, from a seller who has a program of their own: the whole dataset `apples`. `record` changes what the catalog says of it. */
async function boughtBytes(t, bytes, record = {}) {
  const world = await setUp(t);
  const on = shelfOf(world);
  const content = Buffer.from(bytes);
  const rows = content.toString('latin1').split('\n').length - 1;
  Object.assign(on.view, { rows, bytes: content.length, edition: { ...on.view.edition, sha256: sha256(content) } }, record);
  on.size = async () => ({ rows: on.view.rows, bytes: on.view.bytes });
  world.j41.ordered = () => {};
  const { result } = await buy(world, { whole: true }, { onNap: async () => {
    for (const job of world.j41.jobs.values()) if (job.view.sale.stage === 'hired') await deliverBytes(world, job, content, { payBy: Date.parse(READY_BY) });
  } });
  assert.equal(result.code, 'DATA_READY', result.message);
  const [job] = world.j41.jobs.values();
  release(job);
  return purchaseIn(world, job);
}

/** The program that opens, as buy() runs the one that orders. `logins`: how often it needed Junction41. */
async function open(world, jobId, { onNap = () => {}, start = world.j41.now(), ...over } = {}) {
  const lines = [];
  const naps = [];
  let logins = 0;
  let clock = start;
  world.j41.now = () => clock;
  const result = await openSale({
    connect: async () => {
      logins += 1;
      const client = new J41Client({ apiUrl: world.j41.url, sessionToken: 'test-session', maxRetries: 1 });
      client.transferStallMs = 1000;
      return { client, checker: checkerOf(world, client) };
    },
    keys: world.buyer, buyerId: 'buyer-1', agentDir: world.buyerDir, network: NETWORK, jobId, say: (line) => lines.push(line), now: () => clock,
    sleep: async (ms) => {
      if (naps.push(ms) > 500) throw new Error('it waits for ever');
      clock += ms;
      await onNap(naps.length);
    },
    ...over,
  });
  return { result, text: lines.join('\n'), naps, logins };
}

/**
 * A command as it is run. `killAt` is for fixtures/buyer-kill.js, `stdin` what the person types at their terminal, `hasStarted` gets the
 * process. Everything that it could ask is in this world.
 */
function run(world, args, { killAt = '', stdin = '', isTerminal = true, env = {}, hasStarted = () => {} } = {}) {
  // With NODE_ENV=test, cli.js is a module and runs nothing.
  const { NODE_ENV: _, ...parent } = process.env;
  const child = spawn(process.execPath, [CLI, ...args], {
    env: {
      ...parent, HOME: world.home, J41_API_URL: world.j41.url, J41_CHAIN_RPC_URL: world.chain.url, J41_PLATFORM_SIGNER: '', J41_ALLOW_INSECURE: '1',
      KILL_AT: killAt, NODE_OPTIONS: `--require ${KILL}`, ...env,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const out = { stdout: '', stderr: '' };
  for (const name of ['stdout', 'stderr']) child[name].on('data', (c) => { out[name] += c; });
  child.stdin[isTerminal ? 'write' : 'end'](stdin); // a terminal's stays open
  hasStarted(child);
  return once(child, 'close').then(([code, signal]) => ({ code, signal, ...out }));
}

module.exports = { HOUR, RED, READY_BY, setUp, answer, shelfOf, jobsOf, hitsOf, filesOf, stateOf, addressOf, buy, goOn, pay, bought, sendAgain, boughtBytes, open, paysOf, paymentsOf, run };
