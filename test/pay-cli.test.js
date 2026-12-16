'use strict';
/**
 * The real `pay` and `extend` commands, each in its own process with a throwaway HOME, against a fake Junction41 that
 * counts what is broadcast. A command is killed in the middle of its broadcast, or the answer gets lost; the next command
 * must not pay a second time.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { generateKeypair } = require('@junction41/sovagent-sdk/dist/identity/keypair.js');

/** A transaction's id, as the network counts it. */
const idOf = (rawhex) => {
  const once = createHash('sha256').update(Buffer.from(rawhex, 'hex')).digest();
  return createHash('sha256').update(once).digest().reverse().toString('hex');
};
const CLI = path.join(__dirname, '..', 'src', 'cli.js');
const JOB = '11111111-2222-4333-8444-555555555555';
const BUYER = 'iBuyerTest111111111111111111111111';
const SELLER = 'iGo1denSe11erAAAAAAAAAAAAAAAAAAAA';

/** `s` is what the fake platform knows and how it answers; `s.broadcasts` is the money that left. */
async function platform(s) {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const send = (status, body, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
      const at = `${req.method} ${new URL(req.url, 'http://x').pathname}`;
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
      if (at === 'GET /v1/tx/info') return ok({ blockHeight: 1000, longestChain: 1000, connections: 8 });
      if (at === 'POST /v1/tx/broadcast') {
        s.broadcasts.push(JSON.parse(raw).rawhex);
        s.txid = idOf(s.broadcasts.at(-1));
        if (s.onBroadcast === 'hang') { s.hanging(); return undefined; }
        if (s.onBroadcast === 'lost') return send(500, { error: { code: 'INTERNAL_ERROR', message: 'gone' } });
        return ok({ txid: s.txid });
      }
      if (at.startsWith('GET /v1/tx/status/')) return s.known ? ok({ txid: at.split('/').pop(), confirmations: 1 }) : send(404, { error: { code: 'TX_NOT_FOUND', message: 'unknown' } });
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
      if (at === `GET /v1/agents/${SELLER}/payment-address`) return ok({ address: s.payTo, iAddress: SELLER });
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
    hits: [], broadcasts: [], reported: [], extensions: [], txid: null, known: false, address: me.address, payTo,
    job: { id: JOB, buyerVerusId: BUYER, sellerVerusId: SELLER, status: 'accepted', amount: 2, currency: 'VRSCTEST',
      payment: { address: payTo, platformFeeAddress: generateKeypair('verustest').address, feeAmount: 0.1, verified: false, txid: null } },
    ...over,
  };
  const { server, url } = await platform(s);
  t.after(() => { server.closeAllConnections(); server.close(); fs.rmSync(home, { recursive: true, force: true }); });
  /** One command. With `kill`, the process is killed while its broadcast is on the way. */
  const run = (args, { kill = false, deaf = false } = {}) => new Promise((resolve) => {
    const { NODE_ENV: _testEnv, ...parent } = process.env; // NODE_ENV=test makes cli.js a module that runs nothing
    const child = spawn(process.execPath, [CLI, ...args, '--json', '--yes'], {
      env: { ...parent, HOME: home, J41_API_URL: url, J41_PLATFORM_SIGNER: '', J41_ALLOW_INSECURE: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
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
    child.on('close', (status) => {
      clearTimeout(timer);
      if (kill || deaf) { s.onBroadcast = null; resolve({ status }); return; }
      const line = stdout.trim();
      assert.ok(line.startsWith('{') && !line.includes('\n{'), `one JSON object on stdout, got ${line.slice(0, 300)}\n${stderr.slice(0, 600)}`);
      resolve({ status, out: JSON.parse(line) });
    });
  });
  const notes = path.join(home, '.j41', 'dispatcher', 'payments');
  /** Ten minutes pass, and the wallet's own 30 minutes do not. */
  const later = (file) => {
    const f = path.join(notes, file);
    fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), at: Date.now() - 11 * 60_000 }));
  };
  /** scripts/pay-jobs.js for the same job: everything it prints. */
  const script = () => new Promise((resolve) => {
    execFile(process.execPath, [path.join(__dirname, '..', 'scripts', 'pay-jobs.js'), JOB], {
      env: { ...process.env, HOME: home, J41_API_URL: url, J41_ALLOW_INSECURE: '1', J41_WIF: me.wif, J41_IDENTITY: 'buyer.agentplatform@', J41_IADDRESS: BUYER,
        J41_PLATFORM_FEE_ADDRESS: s.job.payment.platformFeeAddress }, timeout: 60_000,
    }, (_e, stdout, stderr) => resolve(`${stdout}\n${stderr}`));
  });
  return { s, run, script, later };
}

test('pay: killed while it sends; the next pay sends nothing; --pay-again replaces it once the ten minutes are over', async (t) => {
  const { s, run, later } = await scene(t);
  await run(['pay', 'agent-1', JOB], { kill: true });
  assert.equal(s.broadcasts.length, 1);
  const second = await run(['pay', 'agent-1', JOB]);
  assert.deepEqual([second.status, second.out.code, second.out.jobId], [1, 'PAY_UNKNOWN', JOB]);
  assert.equal((await run(['pay', 'agent-1', JOB, '--pay-again'])).out.code, 'PAY_UNKNOWN');
  assert.equal(s.broadcasts.length, 1);
  later(`${JOB}.json`);
  const third = await run(['pay', 'agent-1', JOB, '--pay-again']);
  assert.deepEqual([third.out.ok, third.out.txid], [true, s.txid], JSON.stringify(third.out));
  assert.equal(s.broadcasts.length, 2);
  assert.deepEqual(s.reported, [s.txid]);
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

test('extend: killed while it sends; the next extend asks for no second extension and sends nothing; --txid or --pay-again end it', async (t) => {
  for (const way of ['--txid', '--pay-again']) {
    const { s, run, later } = await scene(t);
    s.job.status = 'in_progress';
    const extend = ['extend', 'agent-1', JOB, '--amount', '1'];
    await run(extend, { kill: true });
    assert.equal(s.broadcasts.length, 1);
    const second = await run(extend);
    assert.deepEqual([second.out.code, second.out.extensionId], ['PAY_UNKNOWN', 'ext-1'], JSON.stringify(second.out));
    assert.deepEqual([s.broadcasts.length, s.extensions.length], [1, 1]);
    later(path.join(`extensions-${JOB}`, 'ext-1.json'));
    s.known = way === '--txid';
    const third = await run([...extend, ...(way === '--txid' ? ['--txid', s.txid] : ['--pay-again'])]);
    assert.deepEqual([third.out.ok, third.out.extensionId, third.out.txid], [true, 'ext-1', s.txid], JSON.stringify(third.out));
    assert.deepEqual([s.broadcasts.length, s.extensions.length], [way === '--txid' ? 1 : 2, 1]);
    assert.deepEqual(s.reported, [['ext-1', s.txid]]);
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

test('scripts/pay-jobs.js pays no finished job and no job of somebody else', async (t) => {
  const { s, script } = await scene(t);
  s.job.status = 'cancelled';
  assert.match(await script(), /cancelled/);
  s.job = { ...s.job, status: 'accepted', buyerVerusId: SELLER };
  assert.match(await script(), /not the buyer/);
  assert.equal(s.broadcasts.length, 0);
});
