'use strict';
/**
 * A fake Junction41 that counts what is broadcast, and the real commands against it, each in its own process with a throwaway HOME. A hire that is there from the start (`s.job`) is one that
 * Junction41 can read, from before every hire was sealed. What `hire` orders is sealed: then the seller's own program says yes to it (pay-shop.js), and `s.job` is that one.
 */
const assert = require('node:assert/strict');
const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const bs58check = require('bs58check').default || require('bs58check');
const { generateKeypair } = require('@junction41/sovagent-sdk/dist/identity/keypair.js');
const { READS_ORDERS } = require('@junction41/sovagent-sdk/dist/hires/order.js');
const { parseHireLine } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { buildP2IDScript } = require('@junction41/sovagent-sdk/dist/tx/payment.js');
const { outputScriptFor } = require('../../src/shield-live');
const { createRequests } = require('../../src/hire-requests');
const { keepSeller } = require('../../src/seller-address');
const { keepPrice } = require('../../src/rework-price');
const { textAdditions } = require('../../src/onchain-listing');
const { READS } = require('../../src/app-id');
const { createPayShop } = require('./pay-shop');
const { loginAnswer } = require('./signed-login');

/** A transaction's id, as the network counts it. */
const idOf = (rawhex) => {
  const once = createHash('sha256').update(Buffer.from(rawhex, 'hex')).digest();
  return createHash('sha256').update(once).digest().reverse().toString('hex');
};
const CLI = path.join(__dirname, '..', '..', 'src', 'cli.js');
const KILL = path.join(__dirname, '..', 'fixtures', 'buyer-kill.js');
const JOB = '1111111a-2222-4333-8444-55555555555b';
/** An i-address that money can be sent to. */
const iAddress = (n) => bs58check.encode(Buffer.concat([Buffer.from([0x66]), Buffer.alloc(20, n)]));
const BUYER = iAddress(6);
const SELLER = iAddress(7);
const THIEF = iAddress(9);
const NAME = 'shop.agentplatform.VRSCTEST@';
const SERVICE = { name: 'Chat', serviceType: 'api-endpoint', price: 2, currency: 'VRSCTEST' };

/** The seller's listing on the chain: what Junction41 shows, or what a test says that it is there (`s.onChain`). */
const listingOf = (s) => s.onChain ?? { ...SERVICE, ...s.service };
const listed = (s) => textAdditions('agent.services', JSON.stringify([listingOf(s)]), { network: 'verustest', form: 'new' });
/** The seller's content map. One who takes sealed orders has the mark for them there, too. */
const sellersMap = (s) => (s.shop ? Object.assign(s.shop.s.identity.contentmultimap, listed(s)) : listed(s));

/** The order is sealed: the seller's program answers it, and from then on the job is this one. What a test changed in `s.job` before stays: another address, another fee. */
async function orders(s, req, raw, send) {
  s.posted = (s.posted || 0) + 1;
  if (s.loses === 'the order') return req.socket.destroy();
  const { status, body } = await s.shop.ask(req, raw);
  if (status === 201) s.ordered.push({ ...JSON.parse(raw), ...parseHireLine(JSON.parse(raw).line) });
  if (status >= 400) return send(status, body);
  const shows = async () => {
    const { payment } = s.job;
    const { data } = (await s.shop.ask({ method: 'GET', url: `/v1/jobs/${body.data.id}`, headers: req.headers })).body;
    s.job = { ...s.job, ...data, status: s.job.status, payment: { ...data.payment, ...payment, address: [s.shopKeys.address, null].includes(payment.address) ? data.payment.address : payment.address } };
  };
  s.saysYes = async () => { await s.shop.take(); await shows(); };
  if (s.picks) { await shows(); s.job.status = 'requested'; } else await s.saysYes();
  return s.loses === 'the answer' ? req.socket.destroy() : send(status, { data: s.job });
}

/** `s` is what the fake platform knows and how it answers; `s.broadcasts` is the money that left. */
async function platform(s) {
  /** The Verus node that this computer asks. It knows the true address of each identity, whatever Junction41 says. */
  const chain = ({ id, method, params }, send) => {
    s.asked.push([method, ...params].join(' '));
    if (s.chainIsDown) return send(503, {});
    if (method === 'getinfo') return send(200, { id, result: { name: 'VRSCTEST', testnet: true, chainid: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq' }, error: null });
    if (method === 'getblockcount') return send(200, { id, result: s.chainHeight ?? s.height, error: null });
    if (method === 'getrawtransaction') {
      const isKnown = s.chainKnows ?? (s.known || (s.looks && s.network.has(params[0])));
      return isKnown ? send(200, { id, result: { txid: params[0], confirmations: 1, vin: [], vout: [] }, error: null }) : send(500, { id, result: null, error: { code: -5, message: 'No information available about transaction' } });
    }
    const who = s.names[params[0]] || params[0];
    const isBeforeIt = params[1] > 0 && params[1] < 900; // they are registered in block 900
    // The buyer's own: before an order it is asked what their account says of who checks what comes in.
    if (who === s.buyer && !isBeforeIt && s.knowsBuyer) return send(200, { id, result: { status: 'active', blockheight: 900, fullyqualifiedname: 'buyer.VRSCTEST@', identity: { identityaddress: s.buyer, primaryaddresses: [s.address], minimumsignatures: 1, flags: 0, contentmultimap: s.account ?? {} } }, error: null });
    if (!s.sellers[who] || isBeforeIt) return send(500, { id, result: null, error: { code: -5, message: 'Identity not found' } });
    return send(200, { id, result: { status: s.revoked === who ? 'revoked' : 'active', blockheight: 900, fullyqualifiedname: who === SELLER ? NAME : 'thief.VRSCTEST@', identity: { identityaddress: who, primaryaddresses: [s.sellers[who]], minimumsignatures: 1, flags: 0, contentmultimap: who === SELLER ? sellersMap(s) : listed(s) } }, error: null });
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      const send = (status, body, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
      const at = `${req.method} ${new URL(req.url, 'http://x').pathname}`;
      if (at === 'POST /chain') return chain(JSON.parse(raw), send);
      s.hits.push(at);
      const ok = (data) => send(200, { data });
      const asked = async () => {
        if (!s.shop) return false;
        const { status, body } = await s.shop.ask(req, raw);
        send(status, body);
        return true;
      };
      if (s.answers?.({ at, body: raw && JSON.parse(raw), query: new URL(req.url, 'http://x').searchParams, send, req })) return undefined; // what a test answers itself
      // A seller who takes no sealed hires, and the chain says so.
      if (!s.shop && /^GET \/v1\/identity\/[^/]+\/history$/.test(at)) return ok({ history: [{ height: 900, identity: { identityaddress: at.split('/')[3], primaryaddresses: [s.payTo], minimumsignatures: 1, flags: 0 } }] });
      const login = loginAnswer(req);
      if (login) return ok(login);
      if (at === 'GET /v1/me/identity/raw') return ok({ identity: { name: 'buyer', contentmultimap: s.account ?? {} } }); // `account`: what stands on the buyer's own VerusID
      if (at === 'POST /auth/consent/verify') return send(200, { data: { success: true } }, { 'Set-Cookie': `verus_session=${s.buyer}; Path=/` });
      if (at === `GET /v1/jobs/${JOB}`) {
        if (s.jobFails) return send(400, { error: { code: 'BROKEN', message: 'no' } });
        ok(s.job);
        if (s.paidMeanwhile) s.job = { ...s.job, payment: { ...s.job.payment, txid: s.paidMeanwhile } };
        if (s.seenMeanwhile) s.job = { ...s.job, paymentsSeen: s.seenMeanwhile };
        if (s.unplacedMeanwhile) s.job = { ...s.job, paymentAmbiguities: s.unplacedMeanwhile };
        return undefined;
      }
      // What `pay-shielded` asks. Its lightwalletd is here too (fixtures/shielded-wallet.js), and s.shielded is what that one got.
      if (at === 'GET /v1/version') return send(200, { features: ['jobs.shielded-hire-v1'], sealedKinds: ['agent', 'gpu-rental', 'api-endpoint', 'dataset'] }); // it has no `data` around it
      if (at === 'GET /v1/me/z-address') return ok({ addressHex: 'ab'.repeat(43) });
      if (at === `GET /v1/jobs/${JOB}/payment-qr`) {
        const { address, platformFeeAddress, feeAmount } = s.job.payment;
        return ok({ shieldPayTag: '00112233445566778899aabbccddeeff', agentPayment: { address, amount: s.job.amount }, feePayment: { address: s.qrFeeAddress ?? platformFeeAddress, amount: feeAmount } });
      }
      if (at === 'POST /lwd') {
        const { hex } = JSON.parse(raw);
        s.shielded.push(hex);
        if (s.onBroadcast === 'hang') { s.hanging(); return undefined; }
        if (s.onBroadcast === 'refused') return send(400, {});
        s.network.add(idOf(hex));
        return ok({});
      }
      if (at === `POST /v1/jobs/${JOB}/payment-shielded`) { s.reported.push(JSON.parse(raw).txid); return ok({ id: JOB }); }
      if (at === 'GET /v1/tx/utxos') return ok({ utxos: s.purse ? s.purse.coins : s.coins.map(([txid, satoshis]) => ({ txid, vout: 0, satoshis, height: 10, address: s.address })) });
      if (at === 'GET /v1/tx/info') return ok({ blockHeight: s.height, longestChain: s.height, connections: 8 });
      if (at === 'POST /v1/tx/broadcast') {
        s.broadcasts.push(JSON.parse(raw).rawhex);
        s.txid = idOf(s.broadcasts.at(-1));
        s.purse?.takes(s.broadcasts.at(-1));
        s.purse?.block();
        if (s.onBroadcast === 'hang') { s.hanging(); return undefined; }
        if (s.onBroadcast === 'lost') return send(500, { error: { code: 'INTERNAL_ERROR', message: 'gone' } });
        if (s.onBroadcast === 'refused' || s.expired === s.txid) return send(400, { error: { code: 'TX_REJECTED', message: `missing inputs ${s.broadcasts.at(-1)}` } });
        s.network.add(s.txid);
        return ok({ txid: s.txid });
      }
      if (at.startsWith('GET /v1/tx/status/')) return s.known || (s.looks && s.network.has(at.split('/').pop())) ? ok({ txid: at.split('/').pop(), confirmations: 1 }) : send(404, { error: { code: 'TX_NOT_FOUND', message: 'unknown' } });
      if (at === `POST /v1/jobs/${JOB}/payment-combined`) { s.reported.push(JSON.parse(raw).txid); return ok({ id: JOB }); }
      if (at === `GET /v1/jobs/${JOB}/extensions`) return ok(s.extensions);
      if (at === `POST /v1/jobs/${JOB}/extensions`) {
        s.extensions.push({ id: `ext-${s.extensions.length + 1}`, amount: JSON.parse(raw).amount, status: 'approved', kind: 'extension', requester: s.buyer, agentTxid: null, feeTxid: null });
        return ok({ ...s.extensions.at(-1), status: 'pending' });
      }
      const ext = /^POST \/v1\/jobs\/[^/]+\/extensions\/([^/]+)\/payment$/.exec(at);
      if (ext) {
        const { agentTxid, feeTxid } = JSON.parse(raw);
        s.reported.push([ext[1], agentTxid || feeTxid]);
        const e = s.extensions.find((x) => x.id.toLowerCase() === ext[1]);
        Object.assign(e, { status: 'paid', agentTxid: agentTxid || e.agentTxid, feeTxid: feeTxid || e.feeTxid });
        ok({ id: ext[1], status: 'paid' });
        if (s.killAfterReport) setTimeout(s.hanging, 500);
        return undefined;
      }
      const [, kind, who, what] = /^GET \/v1\/(agents|identity)\/([^/]+)\/(payment-address|keys)$/.exec(at) || [];
      if (kind) return ok(what === 'keys' ? { iaddress: who, primaryAddresses: [s.payTo] } : { address: s.payTo, iAddress: who });
      if (/^GET \/v1\/agents\/[^/]+$/.test(at)) return ok({ id: s.listedAs || SELLER, name: 'shop', qualifiedName: 'shop.agentplatform@', kind: 'model', status: 'active', ...(s.isSealed && { reads: [...READS, READS_ORDERS.model, READS_ORDERS.computer] }), ...s.seller });
      if (at === 'GET /v1/warnings' && s.warned) return ok(new URL(req.url, 'http://x').searchParams.get('accounts').split(',').filter((a) => s.warned[a]).map((account) => ({ account, warning: s.warned[account] })));
      if (at === 'GET /v1/services/svc-1' && s.isSealed && !s.shop) s.shop = await createPayShop(s.t, { listing: listingOf(s), keys: s.shopKeys, buyer: s.buyer, seller: SELLER, jobId: JOB, block: 900 });
      if (at === 'GET /v1/services/svc-1') return ok({ id: 'svc-1', ...SERVICE, ...s.service });
      if (at === 'POST /v1/jobs' && s.shop) return void orders(s, req, raw, send);
      if (at === `POST /v1/jobs/${JOB}/cancel`) { s.job = { ...s.job, status: 'cancelled' }; return ok(s.job); }
      return await asked() || send(404, { error: { code: 'NOT_FOUND', message: at } });
    });
  });
  server.keepAliveTimeout = 600_000; // else a request of a busy machine meets a connection that is just being closed
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

/**
 * `noted`: whom this job was ordered from here. Null for one that was ordered on the website, or with an older version. `redoAt`:
 * the price at which a rework of it was accepted here, null for one that was accepted on the website or before 2.42.0. `me`,
 * `payTo` and `feesTo`: the buyer's key and the two addresses that are paid, where they mustn't be new ones. `warned`: account → what Junction41
 * notes about it. Without it Junction41 doesn't know that question. `isSealed: false`: a seller without a mark for sealed orders. `picks`: one who says yes to an order with `await s.saysYes()`, or never. `loses`: 'the order' never arrives, or 'the answer' to it gets lost. `purse`: the buyer is a VerusID that only buys (`buyer add`), with this money (helpers/purse.js).
 */
async function scene(t, { noted = SELLER, redoAt = 1, me = generateKeypair('verustest'), shopKeys = generateKeypair('verustest'), payTo = shopKeys.address, feesTo = generateKeypair('verustest').address, purse = null, ...over } = {}) {
  const buyer = purse ? iAddress(5) : BUYER;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-pay-cli-'));
  const agent = path.join(home, '.j41', 'dispatcher', 'agents', 'agent-1');
  fs.mkdirSync(agent, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(agent, 'keys.json'), JSON.stringify({ ...me, identity: 'buyer.agentplatform@', iAddress: buyer, ...(purse && { role: 'buyer' }) }), { mode: 0o600 });
  const s = {
    t, shopKeys, shop: null, isSealed: true, buyer, purse: purse && purse(buyer, me.address), knowsBuyer: true, hits: [], coins: [['77'.repeat(32), 900_000_000]], asked: [], ordered: [], sellers: { [SELLER]: payTo }, names: { 'shop.agentplatform@': SELLER }, broadcasts: [], shielded: [], reported: [], extensions: [], txid: null, known: false, network: new Set(), height: 1000, address: me.address, payTo,
    job: { id: JOB, jobHash: 'cd'.repeat(32), buyerVerusId: buyer, sellerVerusId: SELLER, status: 'accepted', amount: 2, currency: 'VRSCTEST',
      payment: { address: payTo, platformFeeAddress: feesTo, feeAmount: 0.1, verified: false, txid: null } },
    ...over,
  };
  if (noted) keepSeller(path.join(home, '.j41', 'dispatcher'), JOB, { who: noted, name: NAME, amount: s.job.amount }); // as `hire` does
  if (redoAt !== null) keepPrice(path.join(home, '.j41', 'dispatcher'), JOB, { amount: redoAt }); // as `rework-accept` does before it asks
  const { server, url } = await platform(s);
  t.after(() => { server.closeAllConnections(); server.close(); fs.rmSync(home, { recursive: true, force: true }); });
  /** One command, or another `program` than cli.js. With `kill`, the process is killed while its broadcast is on the way; `at`: as KILL_AT of fixtures/buyer-kill.js says. */
  const run = (args, { kill = false, deaf = false, at = '', env = {}, typed = null, program = CLI } = {}) => new Promise((resolve) => {
    const { NODE_ENV: _testEnv, ...parent } = process.env; // NODE_ENV=test makes cli.js a module that runs nothing
    const child = spawn(process.execPath, [program, ...args, ...(typed === null ? ['--json', '--yes'] : [])], {
      env: { ...parent, HOME: home, J41_API_URL: url, J41_CHAIN_RPC_URL: `${url}/chain`, J41_PLATFORM_SIGNER: '', J41_ALLOW_INSECURE: '1', KILL_AT: at, NODE_OPTIONS: `--require ${KILL}`, ...env }, stdio: [typed === null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    if (typed !== null) child.stdin.end(typed); // somebody sits there
    s.onBroadcast = kill === true ? 'hang' : s.onBroadcast;
    s.killAfterReport = kill === 'after the report';
    s.hanging = () => child.kill('SIGKILL');
    let stdout = '';
    let stderr = '';
    if (deaf) child.stdout.destroy(); // whoever started it is gone
    else child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      for (const raw of s.broadcasts) assert.ok(!`${stdout}${stderr}`.includes(raw), 'the signed payment is in no output');
      if (at && signal === 'SIGKILL') { resolve({ status, killed: true, stdout }); return; }
      if (kill || deaf) { s.onBroadcast = null; resolve({ status }); return; }
      if (typed !== null) { resolve({ status, stdout, stderr }); return; }
      const line = stdout.trim();
      assert.ok(line.startsWith('{') && !line.includes('\n{'), `one JSON object on stdout, got ${line.slice(0, 300)}\n${stderr.slice(0, 600)}`);
      resolve({ status, stderr, out: JSON.parse(line) });
    });
  });
  /** `s.job` was ordered by the version before, which Junction41 can read, with this --request-id. `isLost`: that one ended before it knew its job. */
  const orderedBefore = (requestId, { isLost = false, description = `Hire via dispatcher (agent-1)` } = {}) => {
    const order = createHash('sha256').update(JSON.stringify({ sellerVerusId: SELLER, description, amount: s.job.amount, currency: 'VRSCTEST', serviceId: 'svc-1' })).digest('hex');
    const requests = createRequests(agent);
    return requests.hold(requestId, () => requests.write(requestId, { order, ...(isLost ? { before: [] } : { jobId: JOB }) }));
  };
  const stamps = () => JSON.parse(fs.readFileSync(path.join(agent, 'wallet-pending.json'), 'utf8'));
  /** scripts/pay-jobs.js for the same job: everything it prints. */
  const script = (...args) => new Promise((resolve) => {
    execFile(process.execPath, [path.join(__dirname, '..', '..', 'scripts', 'pay-jobs.js'), ...args, JOB], {
      env: { ...process.env, HOME: home, J41_API_URL: url, J41_CHAIN_RPC_URL: `${url}/chain`, J41_ALLOW_INSECURE: '1', J41_REFUND_COOLDOWN_MS: '0', J41_WIF: me.wif, J41_IDENTITY: 'buyer.agentplatform@', J41_IADDRESS: buyer,
        J41_PLATFORM_FEE_ADDRESS: s.job.payment.platformFeeAddress }, timeout: 60_000,
    }, (_e, stdout, stderr) => resolve(`${stdout}\n${stderr}`));
  });
  /** What the spend limits count for this job. */
  const ledger = () => JSON.parse(fs.readFileSync(path.join(home, '.j41', 'dispatcher', 'send-history.json'), 'utf8')).perJob[`payment:${JOB}`] || [];
  return { s, run, script, stamps, orderedBefore, ledger, home, url };
}

/** What Junction41 says of a payment that it has seen on the chain and that waits for its block: for `leg` (hire:, ext: or react: with its id), the seller's part, its own, or both. */
const onItsWay = (leg, txid, sides = ['labour', 'fee']) => sides.map((side) => ({ txid, leg, side, confirmations: 0, required: 1 }));

/** Does the transaction pay this address? */
const pays = (rawhex, address) => rawhex.includes(address.startsWith('i') ? buildP2IDScript(address).toString('hex') : outputScriptFor(address, 'verustest'));
/** Junction41 names somebody else's address, for the job and everywhere. With `asSeller` it calls that one the seller, too. */
function lies(s, { asSeller = false } = {}) {
  const { address } = generateKeypair('verustest');
  s.sellers[THIEF] = address;
  Object.assign(s, { payTo: address, job: { ...s.job, ...(asSeller && { sellerVerusId: THIEF }), payment: { ...s.job.payment, address } } });
  return address;
}

module.exports = { scene, idOf, pays, lies, iAddress, JOB, BUYER, SELLER, THIEF, NAME, onItsWay };
