'use strict';
/**
 * A buyer of data and skills whose orders are sealed: their program, against the seller's own (sealed-sale-scene.js), with the stand-in for Junction41 between them
 * and a Verus node. All keys are real and each program checks every signature. What the buyer meets beside the hires stands here: the list of what is sold, the
 * question that goes on to the seller's door, the invoice, the wallet and the network.
 *
 * `x.front(req)` may answer a request before anybody else does: { status, data } or { status, code }, or 'cut'; after it `x.beside(req)`, which a scene over this one has. `x.asked`: every request, as "METHOD /path".
 * `x.alter(at, body)`: another answer than the stand-in's. `x.read`: all that Junction41 got, as text. `x.confirmations`: what a payment has when it arrives. `x.clock`: what the buyer's program takes for now.
 */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { J41Client } = require('@junction41/sovagent-sdk');
const { signMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');
const { checkSaleProof } = require('@junction41/sovagent-sdk/dist/sealed-hire/format/sale-proof.js');
const { fromHex, keyFitsAddress } = require('@junction41/sovagent-sdk/sovdata');
const { sharedVerusLib } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/verus-lib.js');
const { createKeyChecker, j41Source, rpcChainSource, verifyIdentitySig } = require('../../src/access-contract-keycheck');
const { APP, READS } = require('../../src/app-id');
const { createCountCache, createOrchardDoor } = require('../../src/dataset-door');
const { planDatasetHire } = require('../../src/dataset-hire');
const { buyData } = require('../../src/dataset-sale-buyer');
const { openSale } = require('../../src/dataset-sale-open');
const { paySale } = require('../../src/dataset-sale-pay');
const { createHireChecks } = require('../../src/hire-signature');
const { TESTNET_FEE_ADDRESS } = require('../../src/platform-fee');
const { keepSeller, ownNode } = require('../../src/seller-address');
const { createSealedService } = require('../../src/sealed-hires/service');
const keystore = require('../../src/keystore');
const { newAgent } = require('../../src/signer/session');
const { permitFor } = require('../../src/signer/permits');
const { catalogPathFor } = require('../../src/data-setup');
const { keyOf } = require('./key-of');
const { contentAnswer } = require('./offers');
const { testKey } = require('./real-identity');
const { createSaleScene, BUYER, SELLER } = require('./sealed-sale-scene');
const { identityOf } = require('./sealed-seller-scene');
const { idOf } = require('./sale-world');
const { loginAnswer } = require('./signed-login');

const NETWORK = 'verustest';
const HEIGHT = 5000;
const NAME = { [SELLER]: 'shop.agentplatform.VRSCTEST@', [BUYER]: 'buyer.agentplatform.VRSCTEST@' };
const CLI = path.join(__dirname, '..', '..', 'src', 'cli.js');
const ON = path.join(__dirname, '..', 'fixtures', 'sealed-hires-on.js');
const KILL = path.join(__dirname, '..', 'fixtures', 'buyer-kill.js');
const RED = { where: ['color:eq:red'] };
process.env.J41_ALLOW_INSECURE = '1'; // the SDK's agent takes no http without it, and everything here is on this computer

/** @param {object} [o] - as createSaleScene's */
async function createPurchaseScene(t, o = {}) {
  const me = testKey();
  const addressOf = (by) => (by === BUYER ? me.address : x.chain[by]?.primaryaddresses[0] ?? s.agent.address);
  const checkSigned = async ({ by, text, signature }) => {
    try { return verifyIdentitySig({ primaryaddresses: [addressOf(by)], minimumsignatures: 1, atHeight: HEIGHT, height: 100, revoked: false }, text, signature, 'signmessage', { signerIAddress: by, network: NETWORK }); } catch { return false; }
  };
  let ahead = 0; // of the seller's clock
  const s = await createSaleScene(t, { checkSigned, now: () => Date.now() + ahead, ...o });
  const buyerIs = { identityaddress: BUYER, name: 'buyer', parent: s.identity.parent, primaryaddresses: [me.address], minimumsignatures: 1, flags: 0, contentmultimap: {} };
  s.j41.identities.set(BUYER, buyerIs);
  const chain = { [SELLER]: s.identity, [BUYER]: buyerIs };

  const home = path.join(s.root, 'home');
  const dir = path.join(home, '.j41', 'dispatcher');
  const agentDir = path.join(dir, 'agents', 'one');
  fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  fs.copyFileSync(path.join(s.root, 'master-key.json'), path.join(dir, 'master-key.json'));
  fs.writeFileSync(path.join(agentDir, 'keys.json'), JSON.stringify({ ...me, identity: 'buyer.agentplatform@', iAddress: BUYER }), { mode: 0o600 });
  const x = { ...s, s, me, home, dir, agentDir, buyerIs, chain, asked: [], read: s.j41.seen, network: new Map(), broadcasts: [], reports: [], confirmations: 1, coins: 0, clock: 0, front: null, nodeIsDown: false };
  const now = () => Date.now() + x.clock;
  /** What Junction41 says that the seller's program reads. */
  x.readsNow = () => ({ reads: s.j41.programs.has(SELLER) ? s.j41.programs.get(SELLER) : READS });

  // ── the seller's door ──
  const door = createOrchardDoor({
    secret: 'x', getJob: async () => null, countCache: createCountCache(), sellers: () => [{ iAddress: SELLER, agentId: s.agent.id, agentDir: s.agentDir }],
    intakeKeys: async () => s.program.service.of(s.program.sovagent).announcer.keys(), priceWaitMs: 5000,
  });
  /** Junction41's own words for what the door says. */
  async function question({ packet, wrap, ...more }) {
    if (Object.keys(more).some((k) => k !== 'v')) return { status: 400, code: 'VALIDATION_ERROR' };
    const is = await door.sealedQuestion(SELLER, { packet, wrap, start: true });
    if (is.answer) return { data: { answer: is.answer } };
    if (is.counting) return { status: 503, code: 'SELLER_COUNTING', retryAfter: 1 };
    return is.error === 'DATASET_BUSY' ? { status: 503, code: 'SELLER_BUSY', retryAfter: is.retryAfter } : { status: is.error === 'SELLER_KEY_CHANGED' ? 409 : 404, code: is.error === 'SELLER_KEY_CHANGED' ? is.error : 'DATASET_NOT_AVAILABLE' };
  }

  // ── what Junction41 lists ──
  const listed = () => JSON.parse(fs.readFileSync(catalogPathFor(s.agentDir), 'utf8')).datasets.map((record) => ({
    seller: SELLER, sellerName: 'shop.sovdata@', contractTerms: null, contractTermsHash: null, serviceId: 'svc-data', catalogState: 'verified', ...record,
    pricing: record.pricing || null, wholePrice: record.wholePrice || null, edition: { rowsRoot: null, ...record.edition }, ...x.listedAs?.(record),
  }));
  x.listed = listed;

  // ── the money ──
  const job = (id) => s.j41.jobs.get(id);
  /** Both parts are on record and confirmed: the data is the buyer's. */
  function settle(is) {
    if (!is.txid || is.paid || !(x.network.get(is.txid) >= 1)) return;
    if (['sealed', 'expired'].includes(is.sale.stage)) s.j41.release(is.id);
  }
  function invoice(is) {
    if (!['sealed', 'expired', 'released'].includes(is.sale.stage)) return { status: 409, code: 'SALE_NOT_SEALED' };
    if (is.txid) return { status: 409, code: 'LEG_ALREADY_RECORDED' };
    const data = { type: 'combined', agentPayment: { address: is.line.payTo, amount: Number(is.line.amount) }, feePayment: { address: x.feeAddress, amount: Number(is.line.fee) }, currency: is.line.currency };
    x.invoiced?.(data);
    return { data };
  }
  const PAYS = {
    'GET /v1/tx/utxos': () => ({ data: { utxos: [{ txid: (17 + (x.coins % 200)).toString(16).padStart(2, '0').repeat(32), vout: 0, satoshis: 90_000_000_000, height: 10, address: me.address }] } }),
    'GET /v1/tx/info': () => ({ data: { blockHeight: HEIGHT, longestChain: HEIGHT, connections: 8 } }),
    'POST /v1/tx/broadcast': (raw) => {
      const { rawhex } = JSON.parse(raw);
      x.broadcasts.push(rawhex);
      x.network.set(idOf(rawhex), x.confirmations);
      x.coins += 1;
      return { data: { txid: idOf(rawhex) } };
    },
  };

  /** What isn't about a sealed hire. Undefined: ask the stand-in. */
  async function plain(at, url, raw, req) {
    const login = loginAnswer(req);
    if (login) return { data: login };
    if (at === 'POST /auth/consent/verify') return { data: { success: true }, headers: { 'Set-Cookie': `verus_session=${BUYER}; Path=/` } };
    if (PAYS[at]) return PAYS[at](raw);
    const [, txid] = /^GET \/v1\/tx\/status\/(\w+)$/.exec(at) ?? [];
    if (txid) return x.network.has(txid) ? { data: { txid, confirmations: x.network.get(txid), confirmed: x.network.get(txid) > 0 } } : { status: 404, code: 'TX_NOT_FOUND' };
    const [, kind, who, what] = /^GET \/v1\/(agents|identity)\/([^/]+)\/(payment-address|keys)$/.exec(at) || [];
    if (kind) return { data: what === 'keys' ? { iaddress: who, primaryAddresses: [addressOf(who)], minimumSignatures: 1, cachedAt: new Date().toISOString() } : { address: SELLER, iAddress: SELLER } };
    if (/^GET \/v1\/agents\/[^/]+$/.test(at)) return { data: { id: SELLER, name: 'shop', qualifiedName: 'shop.agentplatform@', kind: 'data', status: 'active', ...x.readsNow() } };
    const [, service] = /^GET \/v1\/services\/(svc-(?:data|skill))$/.exec(at) ?? [];
    if (service) return { data: { verusId: SELLER, serviceType: 'dataset', ...x.readsNow(), ...s.listing, id: service, ...(s.listing.data && { offer: { id: s.listing.id } }), price: 0, paymentTerms: undefined, ...x.serviceSays } };
    if (at === 'GET /v1/datasets') { // in pages, with `cursor`; here two at a time
      const all = listed().filter((d) => d.kind !== 'package' && (d.pricing || d.wholePrice) && d.status !== 'withdrawn');
      const from = Number(url.searchParams.get('cursor') ?? 0);
      return { body: { data: all.slice(from, from + 2).map(({ status: _, ...d }) => d), nextCursor: from + 2 < all.length ? String(from + 2) : null, sellerCatalogState: 'verified' } };
    }
    const [, skill] = new RegExp(`^GET /v1/skills/${SELLER}/([a-z0-9-]+)$`).exec(at) ?? [];
    if (skill) {
      const is = listed().find((d) => d.datasetId === skill && d.kind === 'package');
      return is ? { data: { free: false, ...is } } : { status: 404, code: 'SKILL_NOT_FOUND' };
    }
    if (at === `POST /v1/datasets/${SELLER}/question`) return question(JSON.parse(raw));
    const [, id, rest = ''] = /^\w+ \/v1\/jobs\/([^/]+)(\/.*)?$/.exec(at) ?? [];
    const is = id && job(id);
    if (is) settle(is);
    if (is && at.startsWith('GET ') && rest === '/payment-qr') return invoice(is);
    if (is && rest === '/payment-combined') {
      const { txid: paid } = JSON.parse(raw);
      if (!x.network.has(paid)) return { status: 400, code: 'TX_NOT_FOUND' };
      x.reports.push(paid);
      if (is.txid && is.txid !== paid) return { status: 409, code: 'PAID_ALREADY' };
      Object.assign(is, { txid: paid, feeTxid: paid });
      settle(is);
      return pass('GET', `/v1/jobs/${id}`, req);
    }
    if (is && rest === '/dispute' && at.startsWith('POST ') && is.sale) {
      const { proof } = JSON.parse(raw);
      if (!proof && is.sale.deliveryNumber === 2) return { status: 400, code: 'SALE_PROOF_NEEDED' };
      if (proof) {
        const lib = await sharedVerusLib();
        const sig = { ref: is.ref, buyerSigKey: is.order.buyerSigKey, sellerSigKey: is.accept.sellerSigKey };
        Object.assign(is.sale, { kind: 'rows', check: { status: 'pending', codes: [], details: [], checkedAt: null } });
        x.proven = checkSaleProof(proof, { line: is.text, deliver: is.delivery.text, isNeeded: true, fits: (to, key) => keyFitsAddress(lib, fromHex(to), fromHex(key)) }, sig);
      }
    }
    if (at === 'GET /v1/me/inbox') return { data: [] };
    return undefined;
  }
  x.feeAddress = TESTNET_FEE_ADDRESS;
  s.j41.lie.view = (view) => {
    if (view.payment?.platformFeeAddress) view.payment.platformFeeAddress = x.feeAddress;
    if (x.confirmations < 1 && view.sale && view.payment.txid && !view.payment.verified) view.paymentsSeen = [{ side: 'seller', confirmations: 0, required: 1 }];
    return x.view?.(view) ?? view;
  };
  const passed = (r) => Object.fromEntries(['content-type', 'content-range', 'retry-after'].filter((k) => r.headers.has(k)).map((k) => [k, r.headers.get(k)]));
  async function pass(method, where, req, bytes) {
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !['host', 'connection', 'content-length', 'transfer-encoding', ...(bytes?.length ? [] : ['content-type'])].includes(k)));
    const answer = await fetch(`${s.j41.url}${where}`, { method, headers, ...(bytes?.length ? { body: bytes } : {}) }).catch(() => null);
    return answer ? { raw: Buffer.from(await answer.arrayBuffer()), status: answer.status, headers: passed(answer) } : 'cut';
  }

  function node({ id, method, params }, send) {
    if (x.nodeIsDown) return send(503, {});
    const ok = (result) => send(200, { id, result, error: null });
    const no = (message) => send(500, { id, result: null, error: { code: -5, message } });
    if (method === 'getinfo') return ok({ name: 'VRSCTEST', testnet: true, chainid: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq', blocks: HEIGHT, longestchain: HEIGHT, tiptime: Math.floor(Date.now() / 1000) });
    if (method === 'getblockcount') return ok(HEIGHT);
    if (method === 'getrawtransaction') return x.network.has(params[0]) ? ok({ txid: params[0], confirmations: x.network.get(params[0]), vin: [], vout: [] }) : no('No information available about transaction');
    const who = params[0] === 'shop.agentplatform@' ? SELLER : params[0];
    const identity = chain[who];
    if (!identity) return no('Identity not found');
    if (method === 'getidentitycontent') return ok(contentAnswer(identity, params[5]));
    return ok({ status: Number(identity.flags) & 0x8000 ? 'revoked' : 'active', blockheight: 4000, fullyqualifiedname: NAME[who], identity });
  }

  const server = http.createServer((req, res) => {
    const parts = [];
    req.on('data', (c) => { parts.push(c); });
    req.on('end', async () => {
      const bytes = Buffer.concat(parts);
      const raw = bytes.toString();
      const url = new URL(req.url, 'http://x');
      const at = `${req.method} ${url.pathname}`;
      const send = (status, body, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
      if (at === 'POST /chain') return void node(JSON.parse(raw), send);
      x.asked.push(at);
      if (raw.length < 100_000) x.read.push(`${at}${url.search} ${raw}`);
      const is = await x.front?.({ at, url, raw, req }) ?? await x.beside?.({ at, url, raw }) ?? await plain(at, url, raw, req) ?? await pass(req.method, req.url, req, bytes);
      if (is === 'cut') return void res.destroy();
      if (is.raw && x.alter && /json/.test(is.headers['content-type'])) is.raw = Buffer.from(JSON.stringify(x.alter(at, JSON.parse(is.raw.toString()))));
      if (is.raw) { res.writeHead(is.status, { ...is.headers, 'content-length': is.raw.length }); return void res.end(is.raw); }
      return void send(is.status ?? 200, is.code ? { error: { code: is.code, message: is.message ?? is.code } } : is.body ?? { data: is.data }, { ...is.headers, ...(is.retryAfter && { 'retry-after': String(is.retryAfter) }) });
    });
  });
  server.keepAliveTimeout = 600_000; // else a request of a busy machine meets a connection that is just being closed
  await new Promise((go) => { server.listen(0, '127.0.0.1', go); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}`;
  x.url = url;

  // ── the buyer's program ──
  const keys = { ...me, iAddress: BUYER, identity: 'buyer.agentplatform@' };
  const key = keyOf({ ...keys, network: NETWORK });
  const rpc = () => rpcChainSource({ url: `${url}/chain`, network: NETWORK, timeoutMs: 5000 });
  const clientOf = () => new J41Client({ app: APP, reads: READS, apiUrl: url, sessionToken: BUYER, maxRetries: 1 });
  const checkerOf = (client) => createKeyChecker({ j41: j41Source(client), chainvue: rpc(), client, state: null, network: NETWORK });
  /** The buyer's sealed hires over their folder: made again, it is another run of the program. */
  x.sealedOf = (client = clientOf()) => {
    const agentInfo = { id: 'one', identity: keys.identity, iAddress: BUYER, address: me.address, key };
    const service = createSealedService({
      sovagents: () => [agentInfo], agentDir: () => agentDir, keystore, network: NETWORK, clientOf: () => client, chain: rpc,
      checks: () => createHireChecks({ dir, network: NETWORK, chain: rpc, client: () => client, ownerOf: () => null, log: () => {} }),
      rules: async () => null, hasRoom: () => false, mayExtend: () => 'no', startWork: async () => { throw new Error('this one buys'); }, log: (line) => { x.lines.push(line); }, isOn: true, announcedIn: { dir },
      sellersIn: dir, keepSeller: (jobId, is) => keepSeller(dir, jobId, is), takes: ['work', 'data'], ways: { data: () => () => () => { throw new Error('and sells nothing'); } }, now,
    });
    const its = service.of(agentInfo);
    assert.ok(its, x.lines.join('\n'));
    return its.buyer;
  };
  const naps = (onNap, slept = []) => async (ms) => {
    if (slept.push(ms) > 300) throw new Error('it waits for ever');
    x.clock += ms;
    await onNap(slept.length);
  };
  /** What the seller's program does while the buyer waits. */
  const sells = async () => { await s.program.poll(); };

  /** `hire` for data: { result, text, asked, naps }. `over` goes to buyData. */
  x.buy = async (flags = RED, { onNap = sells, ...over } = {}) => {
    const client = clientOf();
    const plan = await planDatasetHire({ client, seller: SELLER, dataset: 'apples', ...flags });
    if (!plan.ok) return { result: plan, text: '', asked: [], naps: [] };
    const [said, asked, slept] = [[], [], []];
    const result = await buyData({
      client, sealed: x.sealedOf(client), node: rpc(), keys, key, buyerId: 'one', agentDir, ...plan, currency: 'VRSCTEST', say: (line) => said.push(line), confirm: async (total) => { asked.push(total); return true; }, now, sleep: naps(onNap, slept), ...over,
    });
    return { result, text: said.join('\n'), asked, naps: slept };
  };
  /** `pay`. `x.recorded`: what the spend ledger would get. */
  x.pay = async (jobId, { onNap = sells, ...over } = {}) => {
    const agent = newAgent(key, { apiUrl: url });
    await agent.authenticate();
    const { client } = agent;
    client.maxRetries = 1;
    const stamp = path.join(agentDir, 'wallet-pending.json');
    const stamps = {
      load: () => (fs.existsSync(stamp) ? JSON.parse(fs.readFileSync(stamp, 'utf8')) : null), save: (is) => fs.writeFileSync(stamp, JSON.stringify(is)), clear: () => fs.rmSync(stamp, { force: true }), lockPath: `${stamp}.lock`,
    };
    fs.mkdirSync(path.join(dir, 'payments'), { recursive: true });
    const said = [];
    const result = await paySale({
      client, sealed: x.sealedOf(client), keys, buyerId: 'one', agentDir, network: NETWORK, jobId, gate: null, checker: checkerOf(client),
      parts: (is, amount) => ({
        dir: path.join(dir, 'payments'), jobId: is.id, buyer: 'one', amount, platformTxid: is.payment.txid || null, stamps, askPlatform: () => { throw new Error('a sale has a look of its own'); },
        lookup: (txid) => client.getTxStatus(txid), resend: (rawhex) => client.broadcast(rawhex), node: ownNode(client, rpc()), report: (txid) => client.recordPaymentCombined(is.id, txid), recordSend: () => {},
      }),
      freeWallet: async () => { if (x.network.has(stamps.load()?.txid)) stamps.clear(); },
      send: (outputs, onBuilt, more) => agent.sendMultiPayment(outputs, { onBuilt, ...more }), permit: (p) => permitFor(agent, p), say: (line) => said.push(line), confirm: async () => true, now, sleep: naps(onNap), ...over,
    });
    agent.stop();
    return { result, text: said.join('\n') };
  };
  /** `data-open`. `logins`: how often it needed Junction41. */
  x.open = async (jobId, { onNap = sells, ...over } = {}) => {
    const said = [];
    let logins = 0;
    const result = await openSale({
      connect: async () => { logins += 1; const client = clientOf(); client.transferStallMs = 1000; return { client, checker: checkerOf(client) }; }, sealed: () => x.sealedOf(),
      keys, buyerId: 'one', agentDir, network: NETWORK, jobId, say: (line) => said.push(line), now, sleep: naps(onNap), ...over,
    });
    return { result, text: said.join('\n'), logins };
  };
  /**
   * The buyer's program took the page that `x.listedAs` made wrong for what is sold, and so the seller's right data for wrong. From here it knows the page as it is: the next
   * delivery is right.
   */
  x.knowsTheRightPage = async () => {
    delete x.listedAs;
    const [file] = x.files();
    const [state] = x.states();
    const { edition } = listed()[0];
    await x.sealedOf().madeAs(state.request).change((kept) => { kept.saleRecord.edition = { ...kept.saleRecord.edition, rowsRoot: edition.rowsRoot }; });
    fs.writeFileSync(path.join(agentDir, 'data-purchases', file), JSON.stringify({ ...state, record: { ...state.record, edition: { ...state.record.edition, rowsRoot: edition.rowsRoot } } }));
  };
  /** The seller's listing says something else from now on, on their VerusID and at Junction41. Their program read it some seconds ago, and it asks no more often than that. */
  x.relist = (change) => {
    ahead += 6000;
    s.listing = { ...s.listing, ...change };
    s.identity.contentmultimap = identityOf([s.listing]).contentmultimap;
  };
  x.job = job;
  x.payments = () => [...new Set(x.broadcasts)];
  /** The purchases' files, and the state of one. */
  x.files = () => (fs.existsSync(path.join(agentDir, 'data-purchases')) ? fs.readdirSync(path.join(agentDir, 'data-purchases')).filter((f) => f.endsWith('.json')) : []);
  x.states = () => x.files().map((f) => JSON.parse(fs.readFileSync(path.join(agentDir, 'data-purchases', f), 'utf8')));

  /** One command, as it is run, with the seller's program going on beside it. `typed`: what a person types, and then the answer is no JSON. `kill`: as KILL_AT of fixtures/buyer-kill.js says. */
  x.run = async (args, { env = {}, typed = null, isTerminal = false, kill = '', files = '' } = {}) => {
    const { NODE_ENV: _, ...parent } = process.env; // NODE_ENV=test makes cli.js a module that runs nothing
    const child = spawn(process.execPath, [CLI, ...args, ...(typed === null ? ['--json', '--yes'] : [])], {
      env: {
        ...parent, HOME: home, J41_API_URL: url, J41_CHAIN_RPC_URL: `${url}/chain`, J41_PLATFORM_SIGNER: '', J41_ALLOW_INSECURE: '1', J41_KEYS_PASSPHRASE: 'a passphrase for a test', J41_BUYER_INBOX_TIMEOUT_MS: '0',
        SEALED_HIRES: 'on', NODE_OPTIONS: `--require ${ON} --require ${KILL}`, KILL_AT: kill, KILL_FILES: files, ...env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdin[isTerminal ? 'write' : 'end'](typed ?? ''); // a terminal's stays open
    const out = { stdout: '', stderr: '' };
    for (const way of ['stdout', 'stderr']) child[way].on('data', (c) => { out[way] += c; });
    let isOver = false;
    const ended = new Promise((resolve) => { child.on('close', (status, signal) => { isOver = true; resolve({ status, signal }); }); });
    const selling = (async () => { while (!isOver) { await s.program.poll().catch(() => {}); await new Promise((go) => { setTimeout(go, 100); }); } })();
    const is = await ended;
    await selling;
    for (const secret of [me.wif, ...x.broadcasts]) assert.ok(!`${out.stdout}${out.stderr}`.includes(secret), 'no key and no signed payment is in what it says');
    return { ...is, ...out, killed: is.signal === 'SIGKILL', out: typed === null && out.stdout.trim().startsWith('{') ? JSON.parse(out.stdout) : null };
  };
  return x;
}

module.exports = { createPurchaseScene, RED, BUYER, SELLER, signMessage };
