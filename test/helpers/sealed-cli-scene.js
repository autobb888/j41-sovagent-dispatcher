'use strict';
/**
 * The buyer's real commands, each in a process of its own with a throwaway HOME, against a whole world: the stand-in for Junction41
 * (sealed-j41.js) with a seller's program behind it, a wallet, and a Verus node. Buyer and seller have keys of their own, and every
 * signature is a real one: the commands check them as they will with real money.
 *
 * `x.ours`: a made-up SovGuard (made-up-sovguard.js) that the commands' SDK names as Junction41's, or what noneOfOurs() gives: then it names none.
 * Without it the commands go by the SDK as it is shipped.
 * `x.lists(services)`: the listings in the buyer's own content map, as the node and Junction41 show them. `x.says(word)`: the word of their account about SovGuard.
 * `x.names`: what the node calls an identity that isn't one of the two.
 * `x.sellsAtOnce`: the seller has taken an order, or agreed to more, before its buyer hears that it arrived. `x.front(req)` may answer a request before anybody else does, or change the answer: { status, data } / { status, code, message }.
 */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { writeAccountSovguard } = require('@junction41/sovagent-sdk/dist/account/index.js');
const { signMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');
const { keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { buildJobRequestMessage } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { verifyIdentitySig } = require('../../src/access-contract-keycheck');
const { contentAnswer } = require('./offers');
const { testKey } = require('./real-identity');
const { createBuyerScene, BUYER, SELLER, LISTING, NETWORK } = require('./sealed-buyer-scene');
const { createRequests } = require('../../src/hire-requests');
const { keepSeller } = require('../../src/seller-address');
const { identityOf } = require('./sealed-seller-scene');
const { madeUpModel } = require('./made-up-model');
const { realWorker } = require('./sealed-work-scene');
const { loginAnswer } = require('./signed-login');
const { READS } = require('../../src/app-id');

const CLI = path.join(__dirname, '..', '..', 'src', 'cli.js');
const ON = path.join(__dirname, '..', 'fixtures', 'sealed-hires-on.js');
const OURS = path.join(__dirname, '..', 'fixtures', 'sovguard-ours.js');
const KILL = path.join(__dirname, '..', 'fixtures', 'buyer-kill.js');
const PASS = 'a passphrase for a test';
const NAME = 'shop.agentplatform.VRSCTEST@';
const TESTNET = { name: 'VRSCTEST', testnet: true, chainid: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq' };
const HEIGHT = 5000;
const ASKS_NOTHING = ['job-chat', 'sealed', 'sovguard'];

const idOf = (rawhex) => {
  const once = createHash('sha256').update(Buffer.from(rawhex, 'hex')).digest();
  return createHash('sha256').update(once).digest().reverse().toString('hex');
};

/** @param {object} [o] - as createBuyerScene's; `isOn`: false is one where they are switched off, as on mainnet; `sellerIsOn`: false is a seller without a key for sealed ones; `work`: the real worker does the work, as realWorker of sealed-work-scene.js: { env, terms }; `base`: makes another seller than that of sealed-buyer-scene.js, with the same fields (sealed-way-cli.js) */
async function createCliScene(t, { isOn = true, sellerIsOn = true, toml = '', work = null, base = null, ...o } = {}) {
  const [me, shop] = [testKey(), { wif: null, address: null }];
  const addressOf = (by) => (by === BUYER ? me.address : shop.address);
  const checkSigned = async ({ by, text, signature }) => {
    try { return verifyIdentitySig({ primaryaddresses: [addressOf(by)], minimumsignatures: 1, atHeight: HEIGHT, height: 100, revoked: false }, text, signature, 'signmessage', { signerIAddress: by, network: NETWORK }); } catch { return false; }
  };
  const model = work && await madeUpModel(t);
  const boxes = [];
  const startWork = (...a) => s.startWork(...a);
  const s = base ? await base() : await createBuyerScene(t, { isRealTime: true, ...(work && { startWork }), checkSigned, sign: async (text) => signMessage(shop.wif, text, NETWORK), isOn: sellerIsOn, ...o });
  Object.assign(shop, s.keys);
  if (work) {
    s.startWork = realWorker({ model, boxes, log: (line) => s.lines.push(line), ...work });
    Object.assign(startWork, { box: s.startWork.box });
  }
  s.j41.identities.set(BUYER, { identityaddress: BUYER, name: 'buyer', primaryaddresses: [me.address], minimumsignatures: 1, flags: 0, contentmultimap: {} });

  const home = path.join(s.root, 'home');
  const dir = path.join(home, '.j41', 'dispatcher');
  const agentDir = path.join(dir, 'agents', 'one');
  fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  fs.copyFileSync(path.join(s.root, 'master-key.json'), path.join(dir, 'master-key.json'));
  fs.writeFileSync(path.join(agentDir, 'keys.json'), JSON.stringify({ ...me, identity: 'buyer.agentplatform@', iAddress: BUYER }), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'config.toml'), toml);

  const x = { ...s, s, model, boxes, SELLER, me, home, dir, agentDir, hits: [], broadcasts: [], network: new Set(), names: {}, readable: [], ordered: [], coins: 0, front: null };

  function chain({ id, method, params }, send) {
    if (x.nodeIsDown) return send(503, {});
    const ok = (result) => send(200, { id, result, error: null });
    if (method === 'getinfo') return ok({ ...TESTNET, blocks: HEIGHT });
    if (method === 'getblockcount') return ok(HEIGHT);
    if (method === 'getrawtransaction') return x.network.has(params[0]) ? ok({ txid: params[0], confirmations: 1, vin: [], vout: [] }) : send(500, { id, result: null, error: { code: -5, message: 'No information available about transaction' } });
    const who = params[0] === 'shop.agentplatform@' ? SELLER : params[0];
    const identity = who === BUYER ? { identityaddress: BUYER, primaryaddresses: [me.address], minimumsignatures: 1, flags: 0, contentmultimap: {}, ...s.chain[BUYER] } : s.chain[who];
    if (!identity) return send(500, { id, result: null, error: { code: -5, message: 'Identity not found' } });
    if (method === 'getidentitycontent') return ok(contentAnswer(identity, params[5]));
    return ok({ status: Number(identity.flags) & 0x8000 ? 'revoked' : 'active', blockheight: 4000, fullyqualifiedname: x.names[who] ?? (who === SELLER ? NAME : 'buyer.agentplatform.VRSCTEST@'), identity });
  }

  /** A hire that Junction41 can read: there are only those from before every hire was sealed. */
  function readableJob(order) {
    const job = { id: `1111111a-2222-4333-8444-0000000000${10 + x.readable.length}`, jobHash: 'cd'.repeat(16), buyerVerusId: BUYER, sellerVerusId: SELLER, status: x.isTaken === false ? 'requested' : 'accepted', description: order.description, amount: Number(order.amount), currency: order.currency, serviceId: order.serviceId,
      payment: { address: SELLER, platformFeeAddress: me.address, feeAmount: Number(order.amount) * 0.05, verified: false, txid: null } };
    x.readable.push(job);
    return job;
  }
  /**
   * What was ordered by the version before, which Junction41 can read, with this --request-id. `isLost`: Junction41's answer never came back.
   * `isNowhere`: the order never got there either. `order`: places it another way than with this scene's own Junction41 (order-scene.js).
   */
  x.orderedBefore = async (requestId, { description = 'Translate this into Dutch.', amount = 1, isLost = false, isNowhere = false, payTo = null, order = readableJob } = {}) => {
    const wish = { sellerVerusId: SELLER, description, amount, currency: 'VRSCTEST', serviceId: 'svc-1', ...(payTo ? { paymentAddress: payTo } : {}) };
    const requests = createRequests(agentDir);
    const job = isNowhere ? null : await order(wish);
    const hash = createHash('sha256').update(JSON.stringify(wish)).digest('hex');
    await requests.hold(requestId, () => requests.write(requestId, { order: hash, ...(isLost || isNowhere ? { before: [] } : { jobId: job.id }) }));
    if (job && !isLost) keepSeller(dir, job.id, { ok: true, who: SELLER, name: NAME, amount, ...(payTo ? { payTo } : {}) });
    return job;
  };

  /** What isn't about a sealed hire. Undefined: ask the stand-in. */
  function plain(at, url, raw, req) {
    const login = loginAnswer(req);
    if (login) return { data: login };
    if (at === 'POST /auth/consent/verify') return { data: { success: true }, headers: { 'Set-Cookie': `verus_session=${[SELLER, 'shop.agentplatform@'].includes(JSON.parse(raw).verusId) ? SELLER : BUYER}; Path=/` } };
    if (at === 'GET /v1/tx/utxos') return { data: { utxos: [{ txid: (17 + (x.coins % 200)).toString(16).padStart(2, '0').repeat(32), vout: 0, satoshis: 90_000_000_000, height: 10, address: me.address }] } };
    if (at === 'GET /v1/tx/info') return { data: { blockHeight: HEIGHT, longestChain: HEIGHT, connections: 8 } };
    if (at === 'POST /v1/tx/broadcast') {
      const { rawhex } = JSON.parse(raw);
      x.broadcasts.push(rawhex);
      x.network.add(idOf(rawhex));
      return { data: { txid: idOf(rawhex) } };
    }
    if (at.startsWith('GET /v1/tx/status/')) return x.network.has(at.split('/').pop()) ? { data: { txid: at.split('/').pop(), confirmations: 1 } } : { status: 404, code: 'TX_NOT_FOUND' };
    const [, kind, who, what] = /^GET \/v1\/(agents|identity)\/([^/]+)\/(payment-address|keys)$/.exec(at) || [];
    if (what === 'keys' && who.startsWith('R')) return { status: 404, code: 'NOT_FOUND' }; // it has the keys of a VerusID, and none of an address
    if (at === `POST /v1/proxy/access/${SELLER}` && s.givesKey) return s.givesKey(JSON.parse(raw)).then((data) => ({ data }));
    if (kind) return { data: what === 'keys' ? { iaddress: who, primaryAddresses: [addressOf(who)], minimumSignatures: 1, cachedAt: new Date().toISOString() } : { address: SELLER, iAddress: SELLER } };
    if (/^GET \/v1\/agents\/[^/]+$/.test(at)) return { data: { id: SELLER, name: 'shop', qualifiedName: 'shop.agentplatform@', kind: x.sellerKind ?? 'agent', status: x.listing?.sellerPicks ? 'invite' : 'active', reads: s.j41.programs.has(SELLER) ? s.j41.programs.get(SELLER) : READS } };
    const service = { id: 'svc-1', verusId: SELLER, name: LISTING.name, serviceType: 'agent', price: 1, currency: 'VRSCTEST', ...x.listing };
    if (at === 'GET /v1/services/svc-1') return { data: service };
    if (at === `GET /v1/services/agent/${SELLER}`) return { body: { data: [service], meta: { total: 1, hasMore: false } } };
    if (at === 'GET /v1/jobs/message/request') {
      const p = url.searchParams;
      return { data: { message: buildJobRequestMessage({ sellerVerusId: p.get('sellerVerusId'), description: p.get('description'), amount: p.get('amount'), currency: p.get('currency'), timestamp: Number(p.get('timestamp')), sovguardEnabled: p.get('sovguardEnabled') !== 'false' }) } };
    }
    if (at === 'POST /v1/jobs' && !JSON.parse(raw).line) {
      const order = JSON.parse(raw);
      x.ordered.push(order);
      return { status: 201, data: readableJob(order) };
    }
    const [, jobId, rest = ''] = /^\w+ \/v1\/jobs\/([^/]+)(\/.*)?$/.exec(at) ?? [];
    const job = x.readable.find((j) => j.id === jobId);
    if (job && at === `GET /v1/jobs/${jobId}`) return { data: job };
    if (job && rest === '/payment-combined') { job.payment.txid = JSON.parse(raw).txid; return { data: job }; }
    if (job) { x.steps.push([`${at.split(' ')[0]} ${rest}`, raw && JSON.parse(raw)]); return { data: { ...job, status: 'done' } }; }
    if (at.startsWith('GET /v1/me/inbox')) return { data: [] };
    if (at === 'GET /v1/me/jobs' && url.searchParams.get('role') === 'buyer' && !url.searchParams.has('status')) return { data: x.readable };
    return undefined;
  }
  x.steps = []; // of the readable hires
  x.lists = (services, { node = true, j41 = true } = {}) => {
    const { contentmultimap } = identityOf(services);
    if (node) s.chain[BUYER] = { contentmultimap };
    if (j41) s.j41.identities.set(BUYER, { ...s.j41.identities.get(BUYER), contentmultimap });
  };

  /** What the buyer's account says on its VerusID of who checks what comes in, by both. Null: nothing. After `lists`, which writes all of it anew. */
  x.says = (word) => {
    const held = [s.chain[BUYER] ??= { contentmultimap: {} }, s.j41.identities.get(BUYER)];
    for (const is of held) is.contentmultimap = { ...is.contentmultimap, [keyAddress('account.sovguard', 'verustest')]: word === null ? [] : [writeAccountSovguard(word)] };
  };

  const server = http.createServer((req, res) => {
    const parts = [];
    req.on('data', (c) => { parts.push(c); });
    req.on('end', async () => {
      const bytes = Buffer.concat(parts);
      const raw = bytes.toString();
      const url = new URL(req.url, 'http://x');
      const at = `${req.method} ${url.pathname}`;
      const send = (status, body, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
      if (at === 'POST /chain') return void chain(JSON.parse(raw), send);
      x.hits.push(at);
      const is = await x.front?.({ at, url, raw, req }) ?? await plain(at, url, raw, req);
      if (is === 'cut') return void res.destroy();
      if (is) return void send(is.status ?? 200, is.code ? { error: { code: is.code, message: is.message ?? is.code } } : is.body ?? { data: is.data }, is.headers);
      const answer = await fetch(`${s.j41.url}${req.url}`, {
        method: req.method, headers: Object.fromEntries(Object.entries(req.headers).filter(([k]) => !['host', 'connection', 'content-length', 'transfer-encoding'].includes(k))), ...(bytes.length ? { body: bytes } : {}),
      }).catch(() => null);
      if (!answer) return void res.destroy();
      if (at === 'POST /v1/jobs' && x.sellsAtOnce) await x.take();
      if (at.startsWith('POST ') && at.endsWith('/extensions') && x.sellsAtOnce) await x.asked();
      if (work && at.endsWith('/end-session') && answer.ok) s.program.seller.askedToEnd(at.split('/')[3]); // Junction41's message about it
      if (at.endsWith('/payment-combined') && answer.ok) x.reported = JSON.parse(raw).txid;
      const body = Buffer.from(await answer.arrayBuffer());
      const passed = ['content-type', 'content-range', 'retry-after'].filter((k) => answer.headers.has(k)).map((k) => [k, answer.headers.get(k)]);
      res.writeHead(answer.status, { ...Object.fromEntries(passed), 'content-length': body.length });
      res.end(body);
    });
  });
  server.keepAliveTimeout = 600_000; // else a request of a busy machine meets a connection that is just being closed
  await new Promise((go) => { server.listen(0, '127.0.0.1', go); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}`;
  x.url = url;

  /** What the commands run with. */
  x.env = (more) => {
    const { NODE_ENV: _testEnv, ...parent } = process.env; // NODE_ENV=test makes cli.js a module that runs nothing
    return {
      ...parent, HOME: home, J41_API_URL: url, J41_CHAIN_RPC_URL: `${url}/chain`, J41_PLATFORM_SIGNER: '', J41_ALLOW_INSECURE: '1', J41_KEYS_PASSPHRASE: PASS, J41_ACCEPT_WAIT_MS: '1', J41_BUYER_INBOX_TIMEOUT_MS: '0', J41_REFUND_COOLDOWN_MS: '0',
      SEALED_HIRES: isOn ? 'on' : 'off', NODE_OPTIONS: `--require ${ON} ${x.ours ? `--require ${OURS} ` : ''}--require ${KILL}`, ...(x.ours && { SOVGUARD_OURS: JSON.stringify(x.ours.known) }), KILL_AT: '', KILL_FILES: '', ...more,
    };
  };

  /** One command. `kill`: as KILL_AT of fixtures/buyer-kill.js says; `files`: which files it counts. `typed`: a person sits there and types this; a list has an answer for each question, typed once it is asked. */
  x.run = (args, { env = {}, typed = null, input = null, kill = '', files = '' } = {}) => new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args, ...(typed !== null ? [] : ASKS_NOTHING.includes(args[0]) ? ['--json'] : ['--json', '--yes'])], {
      env: x.env({ KILL_AT: kill, KILL_FILES: files, ...env }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const answers = Array.isArray(typed) ? [...typed] : null;
    if (!answers) child.stdin.end(typed ?? input ?? '');
    const said = { stdout: '', stderr: '' };
    for (const way of ['stdout', 'stderr']) child[way].on('data', (c) => {
      said[way] += c;
      if (answers?.length && `${c}`.includes('(y/N)')) child.stdin.write(`${answers.shift()}\n`);
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 280_000); // only one that hangs: a busy machine can hold a command for more than a minute
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      for (const secret of [me.wif, ...x.broadcasts]) assert.ok(!`${said.stdout}${said.stderr}`.includes(secret), 'no key and no signed payment is in what it says');
      if (kill && signal === 'SIGKILL') { resolve({ killed: true, ...said }); return; }
      if (typed !== null) { resolve({ status, ...said }); return; }
      const line = said.stdout.trim();
      assert.ok(line.startsWith('{') && !line.includes('\n{'), `one JSON object on stdout of ${args.join(' ')}, got ${line.slice(0, 300)}\n${said.stderr.slice(0, 1500)}`);
      resolve({ status, stderr: said.stderr, out: JSON.parse(line) });
    });
  });
  const hireArgs = (more) => ['hire', 'one', SELLER, '--service', 'svc-1', '--amount', '1', '--currency', 'VRSCTEST', ...more];
  x.hire = (more = [], how = {}) => x.run(hireArgs(['--description', 'Translate this into Dutch.', ...more]), how);
  x.hireArgs = hireArgs;
  /** Waits until it is so, while the seller's program goes on. */
  x.goes = async (is, why = 'it never came to that') => {
    for (const end = Date.now() + 60_000; !await is();) {
      if (Date.now() > end) throw new Error(`${why}\n${s.lines.slice(-8).join('\n')}`);
      await s.program.poll();
      await new Promise((go) => { setTimeout(go, 50); });
    }
  };
  /** What Junction41's message about a new request for more sets going at the seller. */
  x.asked = async () => {
    await s.program.poll();
    const { data } = await s.program.client.request('GET', '/v1/me/jobs?limit=100');
    for (const job of data) if (s.j41.jobs.get(job.id).extensions?.length) await s.program.seller.look(job, { isAsked: true });
  };
  /** The seller looks at the orders that they haven't taken yet, and at nothing else. */
  x.take = async () => {
    const { data } = await s.program.client.request('GET', '/v1/me/jobs?limit=100');
    for (const job of data) if (!s.j41.jobs.get(job.id).accepted) await s.program.seller.look(job);
  };
  /** The seller's program looks again: at once, and as often as this test goes on. */
  x.selling = () => { const timer = setInterval(() => { s.program.poll().catch(() => {}); }, 200); t.after(() => clearInterval(timer)); return () => clearInterval(timer); };
  x.job = (id) => s.j41.jobs.get(id);
  /** From now on the seller is a sovagent of this computer too, `shop`, over the folder that their program works in: the commands can be given for them. */
  x.shop = () => {
    const [from, to] = [path.join(s.root, 'seller'), path.join(dir, 'agents', 'shop')];
    fs.renameSync(from, to);
    fs.symlinkSync(to, from);
    fs.writeFileSync(path.join(to, 'keys.json'), JSON.stringify({ ...shop, identity: 'shop.agentplatform@', iAddress: SELLER }), { mode: 0o600 });
  };
  /** A block later: the last payment is in it, and its change can be spent. */
  x.block = () => { x.coins += 1; fs.rmSync(path.join(agentDir, 'wallet-pending.json'), { force: true }); };
  /** The seller sees that it is paid. */
  x.paid = async (id) => { x.block(); s.j41.pay(id); await s.program.poll(); };
  /** Ordered, taken, and paid with the real commands. */
  x.hired = async (more = []) => {
    const { out } = await x.hire(more);
    assert.equal(out.code, 'HIRED', JSON.stringify(out));
    await s.program.poll();
    const pay = await x.run(['pay', 'one', out.jobId]);
    assert.equal(pay.out.code, 'PAID', JSON.stringify(pay.out));
    await x.paid(out.jobId);
    return { id: out.jobId, job: x.job(out.jobId) };
  };
  return x;
}

module.exports = { createCliScene, BUYER, SELLER, LISTING };
