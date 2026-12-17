'use strict';
/**
 * The real `pay` and `extend` commands, each in its own process with a throwaway HOME, against a fake Junction41 that
 * counts what is broadcast. A command is killed at every write and around every call, or the answer gets lost; the next
 * command finishes the same payment and never makes a second one.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const bs58check = require('bs58check');
const { generateKeypair } = require('@junction41/sovagent-sdk/dist/identity/keypair.js');

/** A transaction's id, as the network counts it. */
const idOf = (rawhex) => {
  const once = createHash('sha256').update(Buffer.from(rawhex, 'hex')).digest();
  return createHash('sha256').update(once).digest().reverse().toString('hex');
};
const CLI = path.join(__dirname, '..', 'src', 'cli.js');
const KILL = path.join(__dirname, 'fixtures', 'buyer-kill.js');
const ON_DISK = path.join(__dirname, 'fixtures', 'on-disk.js');
const JOB = '11111111-2222-4333-8444-555555555555';
const BUYER = 'iBuyerTest111111111111111111111111';
const SELLER = 'iGo1denSe11erAAAAAAAAAAAAAAAAAAAA';

/** `s` is what the fake platform knows and how it answers; `s.broadcasts` is the money that left. */
async function platform(s) {
  /** The Verus node of this computer's own choice. It knows the true address of each identity, whatever Junction41 says. */
  const chain = ({ id, method, params }, send) => {
    s.asked.push([method, ...params].join(' '));
    if (s.chainIsDown) return send(503, {});
    if (method === 'getinfo') return send(200, { id, result: { name: 'VRSCTEST', testnet: true, chainid: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq' }, error: null });
    return send(200, { id, result: { status: 'active', blockheight: 900, identity: { identityaddress: params[0], primaryaddresses: [s.sellers[params[0]]], minimumsignatures: 1, flags: 0 } }, error: null });
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const send = (status, body, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
      const at = `${req.method} ${new URL(req.url, 'http://x').pathname}`;
      if (at === 'POST /chain') return chain(JSON.parse(raw), send);
      s.hits.push(at);
      const ok = (data) => send(200, { data });
      if (at === 'GET /auth/consent/challenge') return ok({ challengeId: 'c1', challengeHash: 'ab'.repeat(32), expiresAt: new Date(Date.now() + 60_000).toISOString() });
      if (at === 'POST /auth/consent/verify') return send(200, { data: { success: true } }, { 'Set-Cookie': 'verus_session=sess1; Path=/' });
      if (at === `GET /v1/jobs/${JOB}`) {
        if (s.jobFails) return send(400, { error: { code: 'BROKEN', message: 'no' } });
        ok(s.job);
        if (s.paidMeanwhile) s.job = { ...s.job, payment: { ...s.job.payment, txid: s.paidMeanwhile } };
        return undefined;
      }
      if (at === 'GET /v1/tx/utxos') return ok({ utxos: [{ txid: '77'.repeat(32), vout: 0, satoshis: 900_000_000, height: 10, address: s.address }] });
      if (at === 'GET /v1/tx/info') return ok({ blockHeight: s.height, longestChain: s.height, connections: 8 });
      if (at === 'POST /v1/tx/broadcast') {
        s.broadcasts.push(JSON.parse(raw).rawhex);
        s.txid = idOf(s.broadcasts.at(-1));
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
        s.extensions.push({ id: `ext-${s.extensions.length + 1}`, amount: JSON.parse(raw).amount, status: 'approved', kind: 'extension', requester: BUYER, agentTxid: null, feeTxid: null });
        return ok({ ...s.extensions.at(-1), status: 'pending' });
      }
      const ext = /^POST \/v1\/jobs\/[^/]+\/extensions\/([^/]+)\/payment$/.exec(at);
      if (ext) {
        s.reported.push([ext[1], JSON.parse(raw).agentTxid]);
        Object.assign(s.extensions.find((e) => e.id === ext[1]), { status: 'paid', agentTxid: s.txid, feeTxid: s.txid });
        ok({ id: ext[1], status: 'paid' });
        if (s.killAfterReport) setTimeout(s.hanging, 500);
        return undefined;
      }
      const [, kind, who, what] = /^GET \/v1\/(agents|identity)\/([^/]+)\/(payment-address|keys)$/.exec(at) || [];
      if (kind) return ok(what === 'keys' ? { iaddress: who, primaryAddresses: [s.payTo] } : { address: s.payTo, iAddress: who });
      if (at === `GET /v1/agents/${SELLER}`) return ok({ id: s.listedAs || SELLER, name: 'shop', qualifiedName: 'shop.agentplatform@', kind: 'agent', status: 'active' });
      if (at === 'GET /v1/services/svc-1') return ok({ id: 'svc-1', serviceType: 'agent', price: 2, currency: 'VRSCTEST' });
      if (at === 'GET /v1/jobs/message/request') {
        const p = new URL(req.url, 'http://x').searchParams;
        return ok({ message: `J41-JOB|Buyer:buyer.agentplatform@|Seller:${p.get('sellerVerusId')}|Amount:${p.get('amount')} ${p.get('currency')}|Ts:${p.get('timestamp')}|DelAttest:yes|Deadline:none` });
      }
      if (at === 'POST /v1/jobs') return send(201, { data: s.job });
      return send(404, { error: { code: 'NOT_FOUND', message: at } });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

async function scene(t, over = {}) {
  const me = generateKeypair('verustest');
  const payTo = generateKeypair('verustest').address;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-pay-cli-'));
  const agent = path.join(home, '.j41', 'dispatcher', 'agents', 'agent-1');
  fs.mkdirSync(agent, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(agent, 'keys.json'), JSON.stringify({ ...me, identity: 'buyer.agentplatform@', iAddress: BUYER }), { mode: 0o600 });
  const s = {
    hits: [], asked: [], sellers: { [SELLER]: payTo }, broadcasts: [], reported: [], extensions: [], txid: null, known: false, network: new Set(), height: 1000, address: me.address, payTo,
    job: { id: JOB, buyerVerusId: BUYER, sellerVerusId: SELLER, status: 'accepted', amount: 2, currency: 'VRSCTEST',
      payment: { address: payTo, platformFeeAddress: generateKeypair('verustest').address, feeAmount: 0.1, verified: false, txid: null } },
    ...over,
  };
  const { server, url } = await platform(s);
  t.after(() => { server.closeAllConnections(); server.close(); fs.rmSync(home, { recursive: true, force: true }); });
  /** One command. With `kill`, the process is killed while its broadcast is on the way; `at`: as KILL_AT of fixtures/buyer-kill.js says. */
  const run = (args, { kill = false, deaf = false, at = '', env = {} } = {}) => new Promise((resolve) => {
    const { NODE_ENV: _testEnv, ...parent } = process.env; // NODE_ENV=test makes cli.js a module that runs nothing
    const child = spawn(process.execPath, [CLI, ...args, '--json', '--yes'], {
      env: { ...parent, HOME: home, J41_API_URL: url, J41_CHAIN_RPC_URL: `${url}/chain`, J41_PLATFORM_SIGNER: '', J41_ALLOW_INSECURE: '1', KILL_AT: at, NODE_OPTIONS: `--require ${KILL}`, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
    });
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
      if (at && signal === 'SIGKILL') { resolve({ status, killed: true }); return; }
      if (kill || deaf) { s.onBroadcast = null; resolve({ status }); return; }
      const line = stdout.trim();
      assert.ok(line.startsWith('{') && !line.includes('\n{'), `one JSON object on stdout, got ${line.slice(0, 300)}\n${stderr.slice(0, 600)}`);
      resolve({ status, stderr, out: JSON.parse(line) });
    });
  });
  const stamps = () => JSON.parse(fs.readFileSync(path.join(agent, 'wallet-pending.json'), 'utf8'));
  /** scripts/pay-jobs.js for the same job: everything it prints. */
  const script = () => new Promise((resolve) => {
    execFile(process.execPath, [path.join(__dirname, '..', 'scripts', 'pay-jobs.js'), JOB], {
      env: { ...process.env, HOME: home, J41_API_URL: url, J41_CHAIN_RPC_URL: `${url}/chain`, J41_ALLOW_INSECURE: '1', J41_WIF: me.wif, J41_IDENTITY: 'buyer.agentplatform@', J41_IADDRESS: BUYER,
        J41_PLATFORM_FEE_ADDRESS: s.job.payment.platformFeeAddress }, timeout: 60_000,
    }, (_e, stdout, stderr) => resolve(`${stdout}\n${stderr}`));
  });
  /** What the spend limits count for this job. */
  const ledger = () => JSON.parse(fs.readFileSync(path.join(home, '.j41', 'dispatcher', 'send-history.json'), 'utf8')).perJob[`payment:${JOB}`] || [];
  return { s, run, script, stamps, ledger, home };
}

const paysOnce = (s) => {
  const ids = new Set(s.broadcasts.map(idOf));
  assert.equal(ids.size, 1, `${ids.size} transactions that pay`);
  return [...ids][0];
};

test('pay: killed while it sends; the next pay sends the very same transaction again and reports it, also with --pay-again', async (t) => {
  for (const more of [[], ['--pay-again']]) {
    const { s, run, ledger } = await scene(t, { looks: true });
    await run(['pay', 'agent-1', JOB], { kill: true });
    assert.equal(s.broadcasts.length, 1);
    const second = await run(['pay', 'agent-1', JOB, ...more]);
    assert.deepEqual([second.out.ok, second.out.txid, second.out.resumed], [true, s.txid, true], JSON.stringify(second.out));
    assert.equal(s.broadcasts.length, 2);
    assert.deepEqual(s.reported, [paysOnce(s)]);
    assert.equal(ledger().length, 1, 'the spend limits count it once');
    const third = await run(['pay', 'agent-1', JOB]);
    assert.deepEqual([third.out.ok, s.broadcasts.length], [true, 2], 'the network knows it now');
  }
});

/** Every place where a payment can be cut off. How many files it writes is found out by going on until one run gets through. */
async function cutOffEverywhere(t, command, prepare = () => {}) {
  const calls = ['/v1/tx/utxos', '/v1/tx/broadcast', /^extend/.test(command[0]) ? '/payment' : '/payment-combined'];
  const one = async (at) => {
    const { s, run } = await scene(t, { looks: true });
    prepare(s);
    const first = await run(command, { at });
    if (!first.killed) return false;
    const { out } = await run(command);
    assert.equal(out.ok, true, `${at}: ${JSON.stringify(out)}`);
    const txid = paysOnce(s);
    assert.deepEqual([out.txid, s.network.size, s.extensions.length], [txid, 1, command[0] === 'extend' ? 1 : 0], at);
    assert.deepEqual([...new Set(s.reported.map((x) => [x].flat().at(-1)))], [txid], at);
    return true;
  };
  for (const when of ['before', 'after']) assert.deepEqual(await Promise.all(calls.map((c) => one(`${c} ${when}`))), [true, true, true], 'each of them is reached');
  let writes = 0;
  for (let more = true; more;) {
    const went = await Promise.all([1, 2, 3].flatMap((n) => ['before', 'after'].map((when) => one(`write ${writes + n} ${when}`))));
    writes += went.filter(Boolean).length / 2;
    more = went.every(Boolean);
  }
  return writes;
}

test('pay: killed before and after every write and every call: the next pay ends with one transaction, sent and reported', async (t) => {
  const writes = await cutOffEverywhere(t, ['pay', 'agent-1', JOB]);
  assert.ok(writes >= 6, `its note and the wallet's stamp, ${writes} writes`);
});

test('extend: killed before and after every write and every call: one extension, and one transaction that pays it', async (t) => {
  const writes = await cutOffEverywhere(t, ['extend', 'agent-1', JOB, '--amount', '1'], (s) => { s.job.status = 'in_progress'; });
  assert.ok(writes >= 6, `its note and the wallet's stamp, ${writes} writes`);
});

test('before the money leaves, everything that tells of it is on the disk itself, with its name: no power cut can take it', async (t) => {
  for (const [command, status, note] of [[['pay', 'agent-1', JOB], 'accepted', `payments/${JOB}.json`], [['extend', 'agent-1', JOB, '--amount', '1'], 'in_progress', `payments/extensions-${JOB}/ext-1.json`]]) {
    const { s, run, home } = await scene(t);
    s.job.status = status;
    const report = path.join(home, 'on-disk.json');
    const done = await run(command, { env: { NODE_OPTIONS: `--require ${ON_DISK}`, ON_DISK_AT: '/v1/tx/broadcast', ON_DISK_REPORT: report } });
    assert.equal(done.out.ok, true, done.out.message);
    const { lost, flushed } = JSON.parse(fs.readFileSync(report, 'utf8'));
    assert.deepEqual(lost, [], `${command[0]}: not on the disk yet`);
    for (const file of [note, 'agents/agent-1/wallet-pending.json', 'spend-ledger.jsonl']) assert.ok(flushed.includes(file), `${command[0]}: ${file} isn't among ${flushed}`);
  }
});

const HIRE = ['hire', 'agent-1', SELLER, '--service', 'svc-1', '--amount', '2', '--pay'];
const EACH = [
  { command: ['pay', 'agent-1', JOB] },
  { command: HIRE, isHire: true },
  { command: ['extend', 'agent-1', JOB, '--amount', '1'], status: 'in_progress' },
];

test('who is paid must be the seller by a node of our own choice, also where Junction41 names somebody else everywhere', async (t) => {
  for (const { command, status = 'accepted', isHire } of EACH) {
    const { s, run } = await scene(t);
    const [what] = command;
    s.job.status = status;
    const good = await run(command);
    assert.deepEqual([good.out.ok, good.out.message, s.broadcasts.length], [true, undefined, 1], what);
    assert.deepEqual(s.asked, ['getinfo', `getidentity ${SELLER}`], `${what}: one question, and once which chain it is`);

    const thief = await scene(t);
    const { address } = generateKeypair('verustest');
    Object.assign(thief.s, { payTo: address, job: { ...thief.s.job, status, payment: { ...thief.s.job.payment, address } } });
    const no = await thief.run(command);
    assert.deepEqual([no.status, no.out.ok, no.out.code, no.out.jobId, no.out.retryable, thief.s.broadcasts, thief.s.extensions], [1, false, 'PAY_ADDRESS_MISMATCH', JOB, undefined, [], []], what);
    assert.equal(no.out.message, `${isHire ? `Job ${JOB} is created, but not paid. ` : ''}The address that Junction41 names isn't the seller's. Nothing was paid. Ask support.`);

    const away = await scene(t);
    away.s.job.status = status;
    away.s.chainIsDown = true;
    const later = await away.run(command);
    assert.deepEqual([later.status, later.out.code, later.out.retryable, away.s.broadcasts, away.s.extensions], [1, 'PAY_NOT_CHECKED', true, [], []], what);
    assert.match(later.out.message, /Nothing was paid\. Try again in a few minutes\./);
    if (isHire) assert.match(later.out.message, new RegExp(`^Job ${JOB} is created, but not paid\\. .* Do not hire again; pay it with: j41-dispatcher pay agent-1 ${JOB}$`));
    away.s.chainIsDown = false;
    const then = await away.run(isHire ? ['pay', 'agent-1', JOB] : command);
    assert.deepEqual([then.out.ok, away.s.broadcasts.length], [true, 1], what);
  }
});

test('a payment to the seller\'s own i-address asks nobody, and one that was cut off isn\'t checked again', async (t) => {
  const own = await scene(t);
  const seller = bs58check.encode(Buffer.concat([Buffer.from([0x66]), Buffer.alloc(20, 7)]));
  Object.assign(own.s, { chainIsDown: true, payTo: seller, job: { ...own.s.job, sellerVerusId: seller, payment: { ...own.s.job.payment, address: seller } } });
  const { out } = await own.run(['pay', 'agent-1', JOB]);
  assert.deepEqual([out.ok, own.s.asked, own.s.broadcasts.length], [true, [], 1], out.message);
  const cut = await scene(t);
  await cut.run(['pay', 'agent-1', JOB], { kill: true });
  cut.s.chainIsDown = true;
  assert.equal((await cut.run(['pay', 'agent-1', JOB])).out.ok, true);
  paysOnce(cut.s);
});

test('hire: the seller is the one that was typed, whatever Junction41 calls them', async (t) => {
  const { s, run } = await scene(t);
  const { address } = generateKeypair('verustest');
  Object.assign(s, { listedAs: BUYER, payTo: address, sellers: { ...s.sellers, [BUYER]: address }, job: { ...s.job, sellerVerusId: BUYER, payment: { ...s.job.payment, address } } });
  const { out } = await run(HIRE);
  assert.deepEqual([out.ok, out.code, s.broadcasts], [false, 'PAY_ADDRESS_MISMATCH', []]);
});

test('scripts/pay-jobs.js pays only the seller too', async (t) => {
  const { s, script } = await scene(t);
  const { address } = generateKeypair('verustest');
  Object.assign(s, { payTo: address, job: { ...s.job, payment: { ...s.job.payment, address } } });
  assert.match(await script(), /refused — The address that Junction41 names isn't the seller's\. Nothing was paid\. Ask support\./);
  assert.deepEqual([s.broadcasts, s.hits.filter((h) => h.startsWith('POST /v1/tx'))], [[], []]);
});

test('pay: a payment that the network never takes is sent again until it can never go through; only then --pay-again makes a new one', async (t) => {
  const { s, run, stamps } = await scene(t);
  await run(['pay', 'agent-1', JOB], { kill: true });
  const raw = s.broadcasts[0];
  s.onBroadcast = 'refused';
  for (const height of [1000, 1069, 1070, 1071]) {
    s.height = height;
    const { out } = await run(['pay', 'agent-1', JOB, '--pay-again']);
    assert.deepEqual([out.code, out.txid], ['PAY_UNKNOWN', idOf(raw)], JSON.stringify(out));
    if (height < 1070) assert.match(out.message, /from block 1070 on, in about/);
  }
  assert.deepEqual([...new Set(s.broadcasts)], [raw]);
  s.height = 1072;
  assert.equal((await run(['pay', 'agent-1', JOB])).out.code, 'PAY_EXPIRED');
  assert.deepEqual([...new Set(s.broadcasts)], [raw], 'a plain pay makes no new one');
  Object.assign(s, { onBroadcast: null, expired: idOf(raw) });
  const { out } = await run(['pay', 'agent-1', JOB, '--pay-again']);
  assert.deepEqual([out.ok, s.network.size, s.network.has(out.txid), out.txid === idOf(raw)], [true, 1, true, false], JSON.stringify(out));
  assert.deepEqual(s.reported, [out.txid]);
  assert.equal(stamps().txid, out.txid);
});

test('pay: the answer to the broadcast is lost; once the network knows the transaction, pay only reports it', async (t) => {
  const { s, run } = await scene(t, { onBroadcast: 'lost' });
  const first = await run(['pay', 'agent-1', JOB]);
  assert.equal(first.out.code, 'PAY_UNKNOWN');
  assert.match(first.out.txid, /^[0-9a-f]{64}$/);
  const sent = s.broadcasts.length;
  assert.equal(new Set(s.broadcasts).size, 1, 'the SDK resends the same bytes');
  s.known = true;
  s.onBroadcast = null;
  s.job = { ...s.job, status: 'cancelled' };
  const second = await run(['pay', 'agent-1', JOB]);
  assert.deepEqual([second.out.ok, second.out.txid, second.out.resumed], [true, first.out.txid, true]);
  assert.deepEqual(s.reported, [first.out.txid]);
  assert.equal(s.broadcasts.length, sent);
});

test('pay: a transaction Junction41 already has is never paid again; --txid reports the one the owner found; a failure is still one JSON object', async (t) => {
  const { s, run } = await scene(t);
  s.job.payment.txid = 'cd'.repeat(32);
  for (const more of [[], ['--pay-again'], ['--force']]) {
    const r = await run(['pay', 'agent-1', JOB, ...more]);
    assert.deepEqual([r.out.code, r.out.txid], ['PAY_ALREADY_SENT', 'cd'.repeat(32)]);
  }
  s.job.payment.txid = null;
  s.known = true;
  const found = await run(['pay', 'agent-1', JOB, '--txid', 'ef'.repeat(32)]);
  assert.equal(found.out.ok, true, JSON.stringify(found.out));
  assert.deepEqual(s.reported, ['ef'.repeat(32)]);
  s.jobFails = true;
  assert.equal((await run(['pay', 'agent-1', JOB])).out.ok, false);
  assert.equal(s.broadcasts.length, 0);
});

test('pay: cut off, then paid with a phone: pay and pay-jobs.js say that ours may still go through, and once it did that both are out', async (t) => {
  const { s, run, script } = await scene(t);
  await run(['pay', 'agent-1', JOB], { kill: true });
  const ours = s.txid;
  const theirs = 'ab'.repeat(32);
  s.job = { ...s.job, payment: { ...s.job.payment, txid: theirs } };
  const { out, stderr } = await run(['pay', 'agent-1', JOB]);
  assert.deepEqual([out.ok, out.txid, out.openTxid, out.otherTxid], [true, theirs, ours, undefined], out.message);
  assert.match(stderr, /may still go through/);
  assert.match(await script(), new RegExp(`${ours}.* may still go through`));
  s.job = { ...s.job, status: 'in_progress', payment: { ...s.job.payment, verified: true } };
  const verified = await run(['pay', 'agent-1', JOB]);
  assert.deepEqual([verified.status, verified.out.code, verified.out.openTxid], [1, 'PAY_ALREADY_PAID', ours]);
  Object.assign(s, { looks: true });
  s.network.add(ours);
  const both = await run(['pay', 'agent-1', JOB]);
  assert.deepEqual([both.out.code, both.out.otherTxid, both.out.openTxid], ['PAY_ALREADY_PAID', ours, undefined]);
  assert.match(both.stderr, new RegExp(`also sent transaction ${ours}, and Junction41 has ${theirs}`));
  assert.match(await script(), new RegExp(`also sent transaction ${ours}`));
  assert.equal(s.broadcasts.length, 1);
});

test('extend: killed while it sends; the next extend asks for no second extension and finishes the same payment, also with --txid or --pay-again', async (t) => {
  for (const way of ['', '--txid', '--pay-again']) {
    const { s, run } = await scene(t);
    s.job.status = 'in_progress';
    const extend = ['extend', 'agent-1', JOB, '--amount', '1'];
    await run(extend, { kill: true });
    assert.equal(s.broadcasts.length, 1);
    s.known = way === '--txid';
    const second = await run([...extend, ...(way === '--txid' ? ['--txid', s.txid] : way ? [way] : [])]);
    assert.deepEqual([second.out.ok, second.out.extensionId, second.out.txid], [true, 'ext-1', s.txid], JSON.stringify(second.out));
    assert.deepEqual([s.broadcasts.length, s.extensions.length], [way === '--txid' ? 1 : 2, 1]);
    assert.deepEqual(s.reported, [['ext-1', paysOnce(s)]]);
  }
});

test('extend --wait: stopped after it paid, before it answered: the same command gives the answer and buys nothing', async (t) => {
  const { s, run } = await scene(t);
  s.job.status = 'in_progress';
  const extend = ['extend', 'agent-1', JOB, '--amount', '1', '--wait'];
  await run(extend, { kill: 'after the report' });
  assert.deepEqual([s.broadcasts.length, s.reported.length], [1, 1]);
  s.known = true;
  const second = await run(extend);
  assert.deepEqual([second.out.ok, second.out.resumed, second.out.txid, second.out.extensionId], [true, true, s.txid, 'ext-1'], JSON.stringify(second.out));
  assert.deepEqual([s.broadcasts.length, s.extensions.length], [1, 1]);
  const third = await run(extend);
  assert.equal(third.out.extensionId, 'ext-2', 'the answer was read: this one is a new one (the spend gate makes it wait)');
});

test('extend: the answer could not be written anywhere: the next extend gives it and buys nothing', async (t) => {
  const { s, run } = await scene(t);
  s.job.status = 'in_progress';
  const extend = ['extend', 'agent-1', JOB, '--amount', '1'];
  await run(extend, { deaf: true });
  assert.deepEqual([s.broadcasts.length, s.reported.length], [1, 1]);
  const second = await run(extend);
  assert.deepEqual([second.out.ok, second.out.resumed, second.out.extensionId], [true, true, 'ext-1'], JSON.stringify(second.out));
  assert.deepEqual([s.broadcasts.length, s.extensions.length], [1, 1]);
});

test('extend for another amount than the one that was cut off: refused once with the earlier transaction, then it goes ahead', async (t) => {
  const { s, run } = await scene(t);
  s.job.status = 'in_progress';
  await run(['extend', 'agent-1', JOB, '--amount', '1'], { deaf: true });
  s.known = true;
  const other = ['extend', 'agent-1', JOB, '--amount', '0.5'];
  const second = await run(other);
  assert.deepEqual([second.status, second.out.ok, second.out.code, second.out.extensionId, second.out.txid], [1, false, 'EXTEND_AMOUNT', 'ext-1', s.txid], JSON.stringify(second.out));
  assert.notEqual((await run(other)).out.extensionId, 'ext-1');
});

test('pay-jobs.js: paid on the website after the script read the job: nothing is sent', async (t) => {
  const { s, script } = await scene(t, { paidMeanwhile: 'cd'.repeat(32) });
  assert.match(await script(), /PAY_ALREADY_SENT/);
  assert.equal(s.broadcasts.length, 0);
});

test('extend for another amount, and nobody read that answer either: the first command again still gives its own', async (t) => {
  const { s, run } = await scene(t);
  s.job.status = 'in_progress';
  await run(['extend', 'agent-1', JOB, '--amount', '1'], { deaf: true });
  s.known = true;
  await run(['extend', 'agent-1', JOB, '--amount', '0.5'], { deaf: true });
  const { out } = await run(['extend', 'agent-1', JOB, '--amount', '1']);
  assert.deepEqual([out.ok, out.resumed, out.extensionId, s.broadcasts.length, s.extensions.length], [true, true, 'ext-1', 1, 1], JSON.stringify(out));
});

test('pay: paid on the website after the command read the job: nothing is sent', async (t) => {
  const { s, run } = await scene(t, { paidMeanwhile: 'cd'.repeat(32) });
  const r = await run(['pay', 'agent-1', JOB]);
  assert.deepEqual([r.out.code, r.out.txid, s.broadcasts.length], ['PAY_ALREADY_SENT', 'cd'.repeat(32), 0], JSON.stringify(r.out));
});

test('pay: a job that is over is not paid', async (t) => {
  const { s, run } = await scene(t);
  s.job.status = 'completed';
  const r = await run(['pay', 'agent-1', JOB]);
  assert.deepEqual([r.out.code, r.out.jobId, s.broadcasts.length], ['PAY_NOT_PAYABLE', JOB, 0], JSON.stringify(r.out));
});

test('hire with an agent id that is none still answers with one JSON object', async (t) => {
  const { run } = await scene(t);
  const r = await run(['hire', '../x', SELLER, '--amount', '1', '--service', 'svc']);
  assert.deepEqual([r.status, r.out.ok], [1, false]);
});

test('scripts/pay-jobs.js pays once', async (t) => {
  const { s, script } = await scene(t);
  const first = await script();
  assert.match(first, new RegExp(s.txid));
  assert.equal(s.broadcasts.length, 1);
  s.known = true;
  assert.match(await script(), /reported again/);
  assert.equal(s.broadcasts.length, 1);
});

test('scripts/pay-jobs.js finishes a payment that was cut off, with the same transaction', async (t) => {
  const { s, run, script, ledger } = await scene(t, { looks: true });
  await run(['pay', 'agent-1', JOB], { kill: true });
  s.onBroadcast = 'refused';
  assert.match(await script(), /PAY_UNKNOWN.*from block 1070 on, in about 70 minutes/);
  s.onBroadcast = null;
  assert.match(await script(), /reported again/);
  assert.deepEqual([s.broadcasts.length, s.reported, ledger().length], [3, [paysOnce(s)], 1]);
});

test('scripts/pay-jobs.js pays no finished job and no job of somebody else', async (t) => {
  const { s, script } = await scene(t);
  s.job.status = 'cancelled';
  assert.match(await script(), /cancelled/);
  s.job = { ...s.job, status: 'accepted', buyerVerusId: SELLER };
  assert.match(await script(), /not the buyer/);
  assert.equal(s.broadcasts.length, 0);
});
