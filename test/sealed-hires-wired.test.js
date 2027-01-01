'use strict';
/**
 * Sealed hires in the dispatcher as it runs: the real handlers of cli.js, a buyer and a sovagent with keys of their own, the stand-in
 * for Junction41 over loopback, and what a Verus node says of both. A readable hire beside them goes as today. A worker of a
 * readable hire is a program that never runs, here it counts whether one is started.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sealed-wired-'));
process.env.HOME = HOME;
process.env.NODE_ENV = 'test';
const dispatcherDir = path.join(HOME, '.j41', 'dispatcher');
const agentDir = path.join(dispatcherDir, 'agents', 'agent-1');
fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(agentDir, 'agent-config.json'), JSON.stringify({ executor: 'webhook' })); // no model is asked whether it is up
fs.writeFileSync(path.join(dispatcherDir, 'config.json'), JSON.stringify({ runtime: 'local' }));
const configFile = path.join(dispatcherDir, 'config.toml');
fs.writeFileSync(configFile, '[budget]\nvrsc_usd_rate = 1\n'); // cli.js reads it once, as it is loaded
test.after(async () => {
  await new Promise((r) => { setTimeout(r, 100); }); // a worker's log file may still be opening
  fs.rmSync(HOME, { recursive: true, force: true });
});

const workers = [];
let isRealWorker = false;
const childProcess = require('node:child_process');
const { spawn } = childProcess;
childProcess.spawn = (command, args, options) => {
  if (isRealWorker || !String(args?.[0]).endsWith('job-agent.js')) return spawn(command, args, options);
  workers.push(path.basename(options.env.J41_JOB_DIR));
  return Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), pid: 1, exitCode: null, send: () => true, kill: () => true });
};

const { J41Client } = require('@junction41/sovagent-sdk');
const { signMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');
const { estimateJobCost } = require('@junction41/sovagent-sdk/dist/pricing/calculator.js');
const { listingTermsHash } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { bountyHash, bountyWords } = require('@junction41/sovagent-sdk/dist/signing/bounty-v1.js');
const cli = require('../src/cli.js');
const keystore = require('../src/keystore');
const { APP } = require('../src/app-id');
const { createBountyNotes, toApplyFor } = require('../src/bounty-notes');
const { invalidateConfigCache } = require('../src/config-loader');
const { listHeldHires } = require('../src/held-hires');
const { collect } = require('../src/lists/attention');
const { createRunning } = require('../src/lists/running');
const { textAdditions } = require('../src/onchain-listing');
const { clearJobTimeout } = require('../src/job-lifetime');
const { partyOf } = require('../src/job-parties');
const { createSealedHires } = require('../src/sealed-hires');
const { createSealedJ41 } = require('./helpers/sealed-j41');
const { unlock } = require('./helpers/sealed-scene');
const { promised } = require('./helpers/promised-work');
const { loginAnswer } = require('./helpers/signed-login');
const { identityOf, LISTING } = require('./helpers/sealed-seller-scene');
const { keyOf } = require('./helpers/key-of');
const { madeUpModel } = require('./helpers/made-up-model');
const { newBuyer, signedJob, chainOf, BUYER, SELLER } = require('./helpers/signed-hire');
const g = require('./helpers/signing-goldens');

const buyerKeys = newBuyer();
const stranger = newBuyer();
let made = 0;
const until = async (is, why = 'it never came') => { for (let i = 0; i < 2400; i++) { if (await is()) return; await new Promise((go) => { setTimeout(go, 25); }); } assert.fail(why); };

/** A dispatcher with one sovagent. `isOn`: whether this version takes sealed hires. `isReal`: with the real worker. */
async function world(t, { isOn = true, isReal = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sealed-w-'));
  unlock(root);
  const j41 = await createSealedJ41({ perHire: 1e6, inAll: 1e6, reads: 1e6 });
  const chain = chainOf(buyerKeys);
  const identity = { ...identityOf([LISTING], { iAddress: SELLER }), primaryaddresses: [g.GOLDEN_ADDRESS] };
  chain.node.getIdentityNow = async (who) => (who === SELLER ? { iAddress: SELLER, identity } : null);
  j41.identities.set(SELLER, identity);
  const key = keyOf({ wif: g.goldenWif(), id: 'agent-1', iAddress: SELLER, identity: 'shop.agentplatform@' });
  const agentInfo = { id: 'agent-1', identity: 'shop.agentplatform@', address: g.GOLDEN_ADDRESS, iAddress: SELLER, key };
  const w = { root, j41, chain, agentInfo, accepted: [], said: [], events: [], readable: [], starts: [], heard: [], steps: [] };

  const client = new J41Client({ app: APP, apiUrl: j41.url, sessionToken: SELLER, maxRetries: 1 });
  const { getJob, request } = client;
  const readable = (id) => w.readable.find((j) => j.id === id);
  Object.assign(client, chain.client, {
    getService: async () => null,
    getExtensions: async () => [],
    acceptJob: async (id) => { w.accepted.push(id); },
    getJob: async (id) => (readable(id) ? structuredClone(readable(id)) : getJob.call(client, id)),
    /** Junction41's list has both kinds, whoever asks for it: the poll, and the look at the sealed ones once a minute. */
    request: async (method, url, ...rest) => {
      const answer = await request.call(client, method, url, ...rest);
      if (method !== 'GET' || !/^\/v1\/me\/jobs(\?|$)/.test(url)) return answer;
      const status = new URLSearchParams(url.split('?')[1]).get('status')?.split(',');
      return { ...answer, data: [...answer.data, ...w.readable.filter((j) => !status || status.includes(j.status)).map((j) => structuredClone(j))] };
    },
    resolveNames: async () => ({}),
  });
  w.client = client;
  w.state = {
    agents: [agentInfo], active: new Map(), seen: new Map(), queue: [], available: [agentInfo], pendingPayment: new Map(), retries: new Map(),
    capabilities: new Map([['agent-1', { services: [{ id: 'service-1', serviceType: 'agent', price: 1, verusId: SELLER }, { id: 'svc-1', serviceType: 'agent', price: 2, verusId: SELLER }] }]]),
    emitEvent: (type, data) => w.events.push({ type, ...data }), chainSource: chain.node,
    _lastSentStatus: new Map(), _pendingWorkspace: new Map(), reactivationQueue: [], computeSupply: { getLeases: () => [] },
    _devUnsafe: true, _containerCrashes: new Map(), _agentErrors: new Map(), _lastExtensionCheck: new Map(), _testAgentSession: { client },
    _sealedHiresOn: isOn, _startSealedWork: isReal ? undefined : async (hire, desk) => { w.starts.push({ hire, desk }); return { message: async (m) => { w.heard.push(m.text); }, step: async (e) => { w.steps.push([hire.jobId, e.what]); }, stop: async () => {} }; },
  };
  for (const how of ['log', 'warn', 'error']) t.mock.method(console, how, (...a) => w.said.push(a.join(' ')));
  t.after(async () => {
    await w.state.sealedHires?.stop();
    w.state.active.forEach(clearJobTimeout);
    await j41.close();
    keystore.lock();
    keystore.setMasterKeyPath(null);
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(path.join(dispatcherDir, 'readable-hires.json'), { force: true });
    for (const name of ['sealed-hires', 'sealed-orders.json', 'intake-keys.json']) fs.rmSync(path.join(agentDir, name), { recursive: true, force: true });
    fs.writeFileSync(configFile, '');
    invalidateConfigCache();
  });

  const buyerClient = new J41Client({ app: APP, apiUrl: j41.url, sessionToken: BUYER, maxRetries: 1 });
  w.buyer = createSealedHires({
    agentDir: path.join(root, 'buyer'), me: { id: 'buyer', iAddress: BUYER }, keystore, client: () => buyerClient, sign: async (text) => signMessage(buyerKeys.wif, text, 'verustest'),
    checkSigned: async () => true, lookAt: async () => 'off', log: () => {},
  });
  w.service = cli.sealedHiresOf(w.state);
  await w.service.announce();
  /** An order over Junction41, signed by the buyer's own key. */
  w.buy = async ({ text = 'Translate this into Dutch.', wif = buyerKeys.wif, line: more = {}, bountyId = null } = {}) => {
    const { announcer } = w.service.of(agentInfo);
    const mine = await w.buyer.order({
      text, to: SELLER, intakeKey: (isOn ? await announcer.keys() : [await anyKey()])[0].pub,
      line: { service: 'translate', termsHash: listingTermsHash(LISTING), amount: 1, fee: 0.05, currency: 'VRSCTEST', payment: 'prepay', payTo: SELLER, sovguardToBuyer: null, sovguardToSeller: null, deadline: null, ts: Math.floor(Date.now() / 1000), ...more },
    });
    const { line, signature, v, ...order } = mine.order();
    const job = j41.addJob({ ref: mine.ref, buyer: BUYER, seller: SELLER, order, text: line, signature: signMessage(wif, line, 'verustest'), bountyId });
    await mine.setJob(job.id);
    return { mine, job };
  };
  w.poll = () => cli.pollForJobs(w.state);
  w.webhook = (event, jobId, data = {}) => cli.handleWebhookEvent(w.state, 'agent-1', { event, data: { jobId, ...data } });
  w.of = (job) => w.service.list().find((h) => h.jobId === job.id);
  w.newReadable = (more = {}) => {
    const job = signedJob({ buyer: buyerKeys, id: `2222222a-2222-4333-8444-${String(made += 1).padStart(12, '0')}`, serviceType: 'agent', serviceId: 'svc-1', ...more });
    w.readable.push(job);
    return job;
  };
  return w;
}
async function anyKey() {
  const { generateSealKeys } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/index.js');
  return generateSealKeys(crypto.randomBytes(32), { fromIAddr: SELLER, toIAddr: SELLER, index: 0 });
}

/** The real worker of this sovagent, with a made-up model. */
async function withRealWorker(t, model, more = {}) {
  const file = path.join(agentDir, 'agent-config.json');
  const before = fs.readFileSync(file);
  isRealWorker = true;
  t.after(() => { fs.writeFileSync(file, before); fs.rmSync(path.join(agentDir, 'SOUL.md'), { force: true }); isRealWorker = false; });
  fs.writeFileSync(file, JSON.stringify({ executor: 'local-llm', llmProvider: 'custom', llmBaseUrl: model.url, llmModel: 'made-up', llmApiKey: 'key-of-the-model', ...more }));
  fs.writeFileSync(path.join(agentDir, 'SOUL.md'), 'You are the shop.');
  return world(t, { isReal: true });
}
/** An order that is accepted and paid, and whose worker has begun. */
async function begun(w, order, onceThere = () => {}) {
  const { mine, job } = await w.buy(order);
  onceThere(job);
  await w.poll();
  await until(() => job.accepted, w.said.join('\n'));
  await mine.accepted((({ text, swrap, sellerSigKey, confirm }) => ({ text, swrap, sellerSigKey, confirm }))(job.accept));
  w.j41.pay(job.id);
  await w.poll();
  return { mine, job };
}

test('more time in a sealed hire costs what the buyer was told at the hire: 0, nothing said, and 7, whatever the VerusID says by now', async (t) => {
  const model = await madeUpModel(t);
  model.tokens = 800_000; // more than one coin buys
  const w = await withRealWorker(t, model, { llmModel: 'gpt-4.1' });
  w.state.agentMarkup = new Map([['agent-1', 9]]);
  const told = new Map();
  w.j41.lie.view = (is) => ({ ...is, ...(told.has(is.id) && { terms: { form: 'entry', ruleVersion: '0', offerId: null, sha256: null, extensionPercent: told.get(is.id) } }) });
  for (const [says, percent] of [[0, 0], [null, 0], [7, 7]]) {
    const { job } = await begun(w, { text: `Translate this, ${says}.` }, ({ id }) => told.set(id, says));
    await until(() => job.extensions?.length > 0).catch(() => assert.fail(w.said.join('\n')));
    const [{ amount, estimatedTokens: tokens }] = job.extensions;
    const prompt = Math.round(tokens * ((model.tokens - 3) / model.tokens));
    const cost = estimateJobCost('gpt-4.1', prompt, tokens - prompt);
    assert.ok(Math.abs(Number(amount) - cost * (1 + percent / 100)) < 1e-6, `the server said ${says}: ${amount} for a cost of ${cost}`);
  }
});

test('the real worker, started by the dispatcher as it runs: it answers, delivers and leaves, with the settings of this sovagent and its own words', async (t) => {
  const model = await madeUpModel(t);
  const w = await withRealWorker(t, model);
  const { mine, job } = await begun(w, { text: 'A secret order.' });
  await until(() => model.asked('A secret order.') === 1, w.said.join('\n'));
  assert.match(model.prompts.at(-1).messages[0].content, /You are the shop\./);
  assert.deepEqual([w.service.working(), w.service.workingOn(), w.state.active.size], [1, [job.id], 0]);

  // The buyer asks for a JailBox: there is none, in this hire's own words, and no worker hears of it.
  await w.webhook('workspace.ready', job.id, { sessionId: 's', permissions: { read: true }, mode: 'standard' });
  await w.webhook('workspace.ready', job.id, { sessionId: 's', permissions: { read: true }, mode: 'standard' });
  assert.equal(w.state._pendingWorkspace.size, 0);
  assert.equal(w.said.filter((l) => l.includes('HIRE_NO_JAILBOX')).length, 1);
  await until(async () => (await wordsOf(mine)).some((m) => m.kind === 'chat' && m.text.startsWith('This hire is sealed, so it has no JailBox')));

  await w.webhook('job.end_session_request', job.id);
  await until(() => job.status === 'delivered', w.said.join('\n'));
  await until(() => w.service.working() === 0);
  job.status = 'completed';
  await w.poll();
  await until(() => w.j41.attestations.length === 1, w.said.join('\n'));
  assert.equal(w.j41.attestations[0].attestedBy, SELLER);
  assert.equal(fs.existsSync(path.join(agentDir, 'sealed-hires', job.ref, 'worker')), false);
  assert.doesNotMatch(w.said.join('\n'), /secret/i);
  assert.equal(w.j41.seen.some((x) => /secret order|You are the shop|key-of-the-model/.test(x)), false);
});

const paid = { status: 'accepted', payment: { verified: true, txid: 'ab'.repeat(32) } };

test('where the dispatcher polls, the chat says at once what the buyer of a hire in work wrote', async (t) => {
  const w = await world(t);
  const on = {};
  const rooms = new Set();
  w.client.getSessionToken = () => 'session';
  await cli.openAgentChats(w.state, w.state.agents, { Chat: class {
    onJobStatusChanged(handler) { on.status = handler; }
    on(event, handler) { on[event] = handler; }
    joinJob(id) { rooms.add(id); }
    leaveJob(id) { rooms.delete(id); }
    async connect() {}
  } });
  const { mine, job } = await w.buy();
  on.status({ jobId: job.id, status: 'requested' }); // a new hire: polled for at once
  await until(() => job.accepted);
  await mine.accepted((({ text, swrap, sellerSigKey, confirm }) => ({ text, swrap, sellerSigKey, confirm }))(job.accept));
  assert.equal(rooms.size, 0);
  w.j41.pay(job.id);
  await w.poll();
  await until(() => w.of(job)?.stage === 'working');
  assert.deepEqual([...rooms], [job.id]);
  await mine.say({ id: 'q', kind: 'chat', text: 'Which tone?' });
  on.hire_message({ jobId: job.id, by: BUYER, no: 1, kind: 'chat' });
  await until(() => w.heard.length === 1);
  assert.deepEqual(w.heard, ['Which tone?']);
});

test('switched off: nothing is announced, and a sealed hire that comes all the same goes no way, neither its own nor a readable one\'s', async (t) => {
  const w = await world(t, { isOn: false });
  assert.equal(w.j41.bindings.size, 0);
  const { job } = await w.buy();
  await w.poll();
  for (const event of ['job.requested', 'bounty.awarded', 'job.started']) await w.webhook(event, job.id);
  await w.webhook('job.requested', job.id, { sealed: true });
  await until(() => w.of(job)?.stage === 'elsewhere' || w.of(job)?.stage === 'not_taken');
  w.j41.accept(job.id, { text: 'J41-ACCEPT|another program\'s', signature: 'x', swrap: 'x', sellerSigKey: 'x', confirm: 'x' });
  w.j41.pay(job.id);
  for (const event of ['job.started', 'job.disputed', 'job.extension_request', 'job.end_session_request', 'job.reconnect']) await w.webhook(event, job.id);
  await w.poll();
  assert.deepEqual([w.accepted, workers, w.starts, w.state.active.size, w.state.queue.length, w.state.pendingPayment.size, listHeldHires(w.state)], [[], [], [], 0, 0, 0, []], w.said.join('\n'));
  assert.equal(w.state.seen.has(job.id), false);
});

for (const [name, hear] of Object.entries({
  'the poll': (w) => w.poll(),
  'the webhook': (w, job) => w.webhook('job.requested', job.id, { sealed: true }),
  'the webhook, which doesn\'t say that it is sealed': (w, job) => w.webhook('job.requested', job.id),
})) {
  test(`${name}: an order that its buyer signed is taken and signed for with the sovagent's own key, and begins when it is paid`, async (t) => {
    const w = await world(t);
    const { mine, job } = await w.buy({ text: 'A secret order.' });
    await hear(w, job);
    await until(() => job.accepted, w.said.join('\n'));
    const { text, signature, swrap, sellerSigKey, confirm } = job.accept;
    assert.equal(signature, signMessage(g.goldenWif(), text, 'verustest'));
    await mine.accepted({ text, swrap, sellerSigKey, confirm });
    const note = partyOf(dispatcherDir, 'taken', job.id);
    assert.deepEqual([note.who, note.asked], [BUYER, crypto.createHash('sha256').update(job.text).digest('hex')], 'a refund goes to who signed the order');

    w.j41.pay(job.id);
    if (name === 'the poll') await w.poll(); else await w.webhook('job.started', job.id);
    await until(() => w.starts.length === 1, w.said.join('\n'));
    await w.poll();
    assert.deepEqual([w.starts.length, w.starts[0].hire.text, w.accepted, workers, w.state.active.size], [1, 'A secret order.', [], [], 0]);
    assert.doesNotMatch(w.said.join('\n'), /secret/i);
  });
}

test('a sealed hire begins only with a payment that the node shows, and the owner has both ways out', async (t) => {
  const [real, ahead] = [Date.now, { minutes: 0 }];
  t.mock.method(Date, 'now', () => real() + ahead.minutes * 60_000);
  const w = await world(t);
  w.chain.node.getTransaction = async () => null;
  const [one, two] = [await w.buy(), await w.buy({ text: 'And this.' })];
  await w.poll();
  await until(() => one.job.accepted && two.job.accepted, w.said.join('\n'));
  for (const { job } of [one, two]) w.j41.pay(job.id);
  await w.poll();
  await until(() => w.said.filter((l) => /hasn't begun yet: .*doesn't show the payment/.test(l)).length === 2, w.said.join('\n'));
  assert.deepEqual([w.starts.length, w.of(one.job).code, w.of(one.job).stage], [0, null, 'taken']);
  ahead.minutes = 11;
  await w.poll();
  for (const { job } of [one, two]) await until(() => w.of(job).code === 'HIRE_PAYMENT_NOT_THERE', w.said.join('\n'));

  assert.deepEqual(await cli.settleHeldPayment(w.state, one.job.id, 'start'), { ok: true, jobId: one.job.id, way: 'start' });
  assert.deepEqual(await cli.settleHeldPayment(w.state, two.job.id, 'refund'), { ok: true, jobId: two.job.id, way: 'refund' });
  const refund = cli.loadPendingRefunds()[two.job.id];
  assert.deepEqual([refund.status, refund.refundAmount, refund.buyerAddress], ['pending_approval', 1, BUYER]);
  ahead.minutes = 12;
  await w.poll();
  await until(() => w.of(two.job).code === null && w.starts.length === 1, w.said.join('\n'));
  assert.equal(w.starts[0].hire.jobId, one.job.id);
  cli.updatePendingRefunds((m) => { m[two.job.id].status = 'rejected'; });
  ahead.minutes = 13;
  await w.poll();
  await until(() => w.starts.length === 2, w.said.join('\n'));
});

test('extra time in a sealed hire counts once the node shows its payment, and the owner has both ways out for it alone', async (t) => {
  const [real, ahead] = [Date.now, { minutes: 0 }];
  t.mock.method(Date, 'now', () => real() + ahead.minutes * 60_000);
  const w = await world(t);
  w.chain.node.getTransaction = async (txid) => (/^e/.test(txid) ? null : { txid, confirmations: 20, blockhash: 'ab', blocktime: Math.floor(real() / 1000), vin: [{ addresses: [buyerKeys.address] }],
    vout: [{ valueSat: 1e8, scriptPubKey: { addresses: [SELLER], hex: `76a914${'0'.repeat(40)}88ac` } }] });
  w.client.getExtensions = async (id) => structuredClone(w.j41.jobs.get(id).extensions);
  const [one, two] = [await w.buy(), await w.buy({ text: 'And this.' })];
  await w.poll();
  await until(() => one.job.accepted && two.job.accepted, w.said.join('\n'));
  for (const [i, { job }] of [one, two].entries()) { w.j41.pay(job.id); job.txid = `${i + 1}`.repeat(64); }
  await w.poll();
  await until(() => w.starts.length === 2, w.said.join('\n'));
  for (const [i, { job }] of [one, two].entries()) {
    const { desk } = w.starts.find((s) => s.hire.jobId === job.id);
    await desk.askMore({ id: 'm', amount: '0.5', tokens: null, why: 'It is longer.' });
    const [row] = job.extensions;
    row.agentTxid = `e${i}`.repeat(32);
    w.j41.pay(job.id, row);
  }
  ahead.minutes = 6;
  await w.poll();
  await until(() => w.said.filter((l) => /the extra time of .* hasn't begun yet/.test(l)).length === 2, w.said.join('\n'));
  ahead.minutes = 17;
  await w.poll();
  for (const { job } of [one, two]) await until(() => w.of(job).code === 'HIRE_PAYMENT_NOT_THERE', w.said.join('\n'));
  assert.deepEqual([w.of(one.job).stage, w.of(one.job).part.what, w.steps], ['working', 'more', []]);

  assert.deepEqual(await cli.settleHeldPayment(w.state, one.job.id, 'start'), { ok: true, jobId: one.job.id, way: 'start' });
  assert.deepEqual(await cli.settleHeldPayment(w.state, two.job.id, 'refund'), { ok: true, jobId: two.job.id, way: 'refund' });
  const refunds = cli.loadPendingRefunds();
  const its = refunds[`extra:${two.job.extensions[0].id}`];
  assert.deepEqual([refunds[two.job.id], its.status, its.refundAmount, its.buyerAddress, its.part.jobId], [undefined, 'pending_approval', 0.5, BUYER, two.job.id]);
  ahead.minutes = 18;
  await w.poll();
  await until(() => w.of(two.job).code === null && w.steps.length, w.said.join('\n'));
  assert.deepEqual(w.steps, [[one.job.id, 'more']]);
});

test('an order that somebody else signed isn\'t opened or answered, and says why', async (t) => {
  const w = await world(t);
  const { job } = await w.buy({ wif: stranger.wif });
  await w.poll();
  await until(() => w.of(job)?.code === 'HIRE_SIGNATURE_NOT_YET'); // the buyer's keys may have changed just now
  w.chain.height += 4;
  await w.webhook('job.requested', job.id, { sealed: true });
  await until(() => w.of(job)?.code === 'HIRE_SIGNATURE_WRONG', w.said.join('\n'));
  assert.deepEqual([w.of(job).code, job.accepted, fs.existsSync(path.join(agentDir, 'sealed-hires', job.ref))], ['HIRE_SIGNATURE_WRONG', false, false], w.said.join('\n'));
  assert.equal(w.said.filter((l) => l.startsWith('[HIRE]') && l.includes(job.id)).length, 2, 'once for each reason');
});

test('a readable hire beside a sealed one goes as today', async (t) => {
  const w = await world(t);
  const plain = w.newReadable();
  const { job } = await w.buy();
  await w.poll();
  await until(() => job.accepted);
  assert.deepEqual([w.accepted, w.state.pendingPayment.has(plain.id), w.state.pendingPayment.has(job.id)], [[plain.id], true, false]);
  Object.assign(plain, paid);
  w.j41.pay(job.id);
  await w.poll();
  await until(() => w.starts.length === 1);
  assert.deepEqual([workers.filter((id) => id === plain.id).length, workers.includes(job.id), [...w.state.active.keys()], w.starts[0].hire.jobId], [1, false, [plain.id], job.id]);
});

test('the look at the sealed hires once a minute leaves the readable ones to the poll: they are taken and begun', async (t) => {
  const w = await world(t);
  const { job } = await w.buy();
  await w.poll();
  await until(() => job.accepted);
  const plain = w.newReadable();
  await w.service.tick();
  await w.poll();
  assert.deepEqual(w.accepted, [plain.id], w.said.join('\n'));
  await w.service.tick();
  Object.assign(plain, paid);
  await w.poll();
  assert.deepEqual([workers.filter((id) => id === plain.id).length, [...w.state.active.keys()]], [1, [plain.id]], w.said.join('\n'));
});

test('every hire is sealed: one that Junction41 can read is taken when it was ordered before that, and held with a sentence after, however it comes', async (t) => {
  const w = await world(t);
  const after = { timestamp: Math.floor(Date.now() / 1000) + 3600 };
  const [first, second, third] = [w.newReadable({ order: after }), w.newReadable({ order: after }), w.newReadable({ bountyId: 'bounty-1', order: after })];
  const before = w.newReadable();
  const { job } = await w.buy();
  await w.webhook('job.requested', first.id);
  await w.webhook('bounty.awarded', third.id);
  await w.poll();
  await until(() => job.accepted);
  assert.deepEqual([w.accepted, listHeldHires(w.state).map((h) => [h.jobId, h.code]).sort()], [[before.id], [first, second, third].map((j) => [j.id, 'SEALED_ONLY']).sort()]);
  assert.match(w.said.find((l) => l.includes(second.id.slice(0, 8)) && l.startsWith('[HIRE]')), /can be read by Junction41/);
});

test('`[seal] only = true`: no order that Junction41 can read is taken, though Junction41 still takes them or can\'t be asked, and however old it is', async (t) => {
  const w = await world(t);
  w.j41.sealedOnly = false;
  fs.writeFileSync(configFile, '[seal]\nonly = true\n');
  invalidateConfigCache();
  const [first, second, third] = [w.newReadable(), w.newReadable({ order: { timestamp: Math.floor(Date.now() / 1000) + 3600 } }), w.newReadable({ bountyId: 'bounty-1' })];
  const { job } = await w.buy();
  await w.webhook('job.requested', first.id);
  await w.webhook('bounty.awarded', third.id);
  await w.poll();
  await until(() => job.accepted);
  assert.deepEqual([w.accepted, listHeldHires(w.state).map((h) => [h.jobId, h.code]).sort()], [[], [first, second, third].map((j) => [j.id, 'SEALED_ONLY']).sort()]);
});

test('the mark on the chain counts also while Junction41 still takes orders that it can read: this sovagent takes none', async (t) => {
  const w = await world(t);
  w.j41.sealedOnly = false;
  const plain = w.newReadable();
  await w.poll();
  assert.deepEqual([w.accepted, listHeldHires(w.state).map((h) => [h.jobId, h.code])], [[], [[plain.id, 'SEALED_ONLY']]], w.said.join('\n'));
});

test('the award of a bounty, heard by its webhook alone: it is a sealed hire, also for a sovagent that takes only who is invited', async (t) => {
  const file = path.join(agentDir, 'agent-config.json');
  const before = fs.readFileSync(file);
  t.after(() => { fs.writeFileSync(file, before); fs.rmSync(path.join(agentDir, 'bounties'), { recursive: true, force: true }); });
  const w = await world(t);
  const invite = identityOf([LISTING], { iAddress: SELLER, more: textAdditions('listing.status', 'invite', { network: 'verustest', form: 'new' }) });
  Object.assign(w.j41.identities.get(SELLER), { contentmultimap: invite.contentmultimap });
  const bounty = w.j41.postBounty({ from: BUYER, title: 'A poem', description: 'Translate it.', amount: 1 });
  bounty.applications.push({ id: 'application-1', applicant_verus_id: SELLER, service_id: 'service-1', listing: 'translate', selected: true });
  await createBountyNotes(agentDir).note({ ...toApplyFor(bounty), service: 'translate', serviceId: 'service-1' });
  const { job } = await w.buy({ text: bountyWords('A poem', 'Translate it.'), line: { form: 'entry', bountyHash: bountyHash(bounty.line) }, bountyId: bounty.id });
  await w.webhook('bounty.awarded', job.id, { bountyId: bounty.id });
  await until(() => job.accepted, w.said.join('\n'));
  assert.deepEqual([w.accepted, listHeldHires(w.state)], [[], []]);
});

test('today\'s rules hold for a sealed hire: who may order, and whether the sovagent is for sale', async (t) => {
  const file = path.join(agentDir, 'agent-config.json');
  const before = fs.readFileSync(file);
  t.after(() => fs.writeFileSync(file, before));
  const w = await world(t);
  const invite = identityOf([LISTING], { iAddress: SELLER, more: textAdditions('listing.status', 'invite', { network: 'verustest', form: 'new' }) });
  Object.assign(w.j41.identities.get(SELLER), { contentmultimap: invite.contentmultimap });
  const { job } = await w.buy();
  await w.poll();
  await until(() => w.of(job)?.code);
  assert.deepEqual([w.of(job).code, job.accepted], ['HIRE_NOT_INVITED', false]);
  const [held] = createRunning({ state: w.state, sessionOf: async () => ({}) }).held();
  assert.deepEqual([held.jobId, held.buyer, Math.abs(Date.parse(held.until) - Date.now() - 23.5 * 3600_000) < 60_000, w.said.filter((l) => l.includes('decline'))], [job.id, BUYER, true, []]);
  const { items } = await collect({ dir: dispatcherDir, running: { held: () => [held], disputes: async () => ({ items: [], notAsked: [] }) } });
  const row = items.find((i) => i.key.includes(job.id));
  assert.deepEqual([row.do, row.until, row.text.includes(`j41-dispatcher decline agent-1 ${job.id} --reason invite_only`)], [`j41-dispatcher allowlist agent-1 add ${BUYER}`, held.until, true]);
  fs.writeFileSync(file, JSON.stringify({ executor: 'webhook', buyerAllowlist: [BUYER] }));
  await w.webhook('job.requested', job.id, { sealed: true });
  await until(() => job.accepted, w.said.join('\n'));

  // Nobody says yes to the next one: it is declined while it could still be taken.
  fs.writeFileSync(file, JSON.stringify({ executor: 'webhook' }));
  const { job: other } = await w.buy();
  other.at = new Date(Date.now() - 23.6 * 3600_000).toISOString();
  await w.poll();
  await until(() => other.status === 'cancelled', w.said.join('\n'));
  assert.deepEqual([other.declined, other.accepted], [{ reason: 'invite_only' }, false]);
  await w.poll();
  await until(() => !createRunning({ state: w.state, sessionOf: async () => ({}) }).held().length, 'it is still held');
});

test('no way to a readable hire\'s worker is open to a sealed one: a direct start, a lost dispute, the queue', async (t) => {
  const w = await world(t);
  const { job } = await w.buy();
  await w.poll();
  await until(() => job.accepted);
  w.j41.pay(job.id);
  const view = await w.client.getJob(job.id);
  await cli.startJob(w.state, view, w.agentInfo);
  assert.ok(w.said.some((l) => l.includes(`${job.id} is sealed, and something asked to start work`)), 'it stops there, and not only at the check of what was signed');
  w.j41.dispute(job.id, BUYER);
  const { checked, respawned } = await cli.reconcileOrphanedDisputes(w.state, { refundLedger: {} });
  assert.deepEqual([checked > 0, respawned, workers.includes(job.id), w.state.active.size], [true, 0, false, 0]);
});

test('Junction41 opened a dispute because no work began: it is answered with sealed words, and the refund waits for a yes', async (t) => {
  const w = await world(t);
  const { mine, job } = await w.buy();
  await w.poll();
  await until(() => job.accepted);
  await mine.accepted((({ text, swrap, sellerSigKey, confirm }) => ({ text, swrap, sellerSigKey, confirm }))(job.accept));
  w.j41.pay(job.id);
  w.j41.dispute(job.id, BUYER);
  await cli.sweepDisputesForRefund(w.state);
  const entry = cli.loadPendingRefunds()[job.id];
  assert.deepEqual([entry?.status, entry?.refundAmount, entry?.buyerAddress, job.dispute.action], ['pending_approval', 1, BUYER, 'refund'], w.said.join('\n'));
  const got = [];
  await mine.receive({ message: async (m) => { got.push(m); }, event: async () => {}, notice: async () => {} });
  assert.match(got.find((m) => m.kind === 'dispute_response').text, /^Refund: 100 %.*\n\nOur LLM provider was unavailable/);
  assert.equal(w.j41.seen.some((s) => s.includes('LLM provider')), false, 'Junction41 gets no word of it');
});

test('a sealed hire of an offer that names no share: nobody answers in the seller\'s name, and the buyer reads that the seller does it, once', async (t) => {
  const w = await world(t);
  const { mine, job } = await w.buy();
  await w.poll();
  await until(() => job.accepted);
  await mine.accepted((({ text, swrap, sellerSigKey, confirm }) => ({ text, swrap, sellerSigKey, confirm }))(job.accept));
  w.j41.pay(job.id);
  w.j41.dispute(job.id, BUYER);
  job.terms = { form: 'offer', ruleVersion: '0' };
  for (let i = 0; i < 2; i += 1) await cli.sweepDisputesForRefund(w.state);
  const got = (await wordsOf(mine)).filter((m) => /Junction41 opened a dispute for you/.test(m.text));
  assert.deepEqual([got.length, job.dispute.action, cli.loadPendingRefunds()[job.id]], [1, 'pending', undefined], w.said.join('\n'));
  assert.equal(w.j41.seen.some((s) => s.includes('opened a dispute for you')), false, 'Junction41 gets no word of it');
});

test('a refund that isn\'t what was answered here waits for a person', async (t) => {
  const w = await world(t);
  const { job } = await w.buy();
  await w.poll();
  await until(() => job.accepted);
  w.j41.pay(job.id);
  w.j41.dispute(job.id, BUYER);
  Object.assign(job.dispute, { action: 'refund', refund_percent: 100 }); // nobody here said that
  await cli.sweepDisputesForRefund(w.state);
  const entry = cli.loadPendingRefunds()[job.id];
  assert.deepEqual([entry.status, /HIRE_REFUND_DIFFERS/.test(entry.reason)], ['needs_review', true]);
});

/** `j41-dispatcher …` as a program of its own over the same home, signed in at the stand-in through a server that answers the login. */
async function asCommand(t, w, { policy = null } = {}) {
  const http = require('node:http');
  const login = http.createServer((req, res) => {
    const send = (body, headers = {}) => { res.writeHead(200, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify({ data: body })); };
    const asked = loginAnswer(req);
    if (asked) { send(asked); return; }
    if (req.url === '/auth/consent/verify') { req.resume(); send({ success: true }, { 'set-cookie': `verus_session=${SELLER}; Path=/` }); return; }
    if (req.url === '/v1/me/identity/raw' && policy) { send({ identity: { contentmultimap: textAdditions('terms.dispute', JSON.stringify(policy), { network: 'verustest', form: 'new' }) } }); return; }
    if (req.url === '/v1/chain/info') { send({ blockHeight: 5000 }); return; }
    const on = http.request(w.j41.url + req.url, { method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    on.on('error', () => res.destroy());
    req.pipe(on);
  });
  await new Promise((go) => { login.listen(0, '127.0.0.1', go); });
  const keysFile = path.join(agentDir, 'keys.json');
  const masterFile = path.join(dispatcherDir, 'master-key.json');
  fs.writeFileSync(keysFile, JSON.stringify({ wif: g.goldenWif(), address: g.GOLDEN_ADDRESS, pubkey: '', network: 'verustest', identity: 'shop.agentplatform@', iAddress: SELLER }), { mode: 0o600 });
  fs.copyFileSync(path.join(w.root, 'master-key.json'), masterFile);
  t.after(() => { login.closeAllConnections(); login.close(); fs.rmSync(keysFile, { force: true }); fs.rmSync(masterFile, { force: true }); });
  return (...args) => new Promise((resolve) => {
    const { NODE_ENV: _, ...env } = process.env; // with NODE_ENV=test, cli.js is a module and runs nothing
    const child = spawn(process.execPath, [path.join(__dirname, '../src/cli.js'), ...args], { env: { ...env, HOME, J41_API_URL: `http://127.0.0.1:${login.address().port}`, J41_PLATFORM_SIGNER: '', J41_ALLOW_INSECURE: '1', J41_KEYS_PASSPHRASE: 'a passphrase for a test' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    for (const s of [child.stdout, child.stderr]) s.on('data', (c) => { out += c; });
    child.on('close', (code) => resolve({ code, out }));
  });
}
const wordsOf = async (mine) => { const got = []; await mine.receive({ message: async (m) => { got.push(m); }, event: async () => {}, notice: async () => {} }); return got; };
/** A hire that is paid and disputed by its buyer. */
async function disputed(w) {
  const { mine, job } = await w.buy();
  await w.poll();
  await until(() => job.accepted);
  await mine.accepted((({ text, swrap, sellerSigKey, confirm }) => ({ text, swrap, sellerSigKey, confirm }))(job.accept));
  w.j41.pay(job.id);
  w.j41.dispute(job.id, BUYER, 'signed');
  return { mine, job };
}

test('respond-dispute: the words and the numbers go sealed, and the refund that is owed is held against them', async (t) => {
  const w = await world(t);
  const run = await asCommand(t, w);
  const { mine, job } = await disputed(w);
  const { code, out } = await run('respond-dispute', job.id, '--agent', 'agent-1', '--action', 'refund', '--refund-percent', '40', '--message', 'Sorry about the secret.', '--yes');
  assert.equal(code, 0, out);
  assert.deepEqual([job.dispute.action, job.dispute.refund_percent], ['refund', 40]);
  assert.equal((await wordsOf(mine)).find((m) => m.kind === 'dispute_response').text, 'Refund: 40 %.\n\nSorry about the secret.');
  assert.equal(w.j41.seen.some((s) => /secret/i.test(s)), false, 'Junction41 gets no word of it');
  await cli.sweepDisputesForRefund(w.state);
  const entry = cli.loadPendingRefunds()[job.id];
  assert.deepEqual([entry.status, entry.refundAmount], ['pending_approval', 0.4]);
});

test('respond-dispute: a complaint whose time to answer is over is answered as any other, in words that only its buyer reads, also while no dispatcher runs', async (t) => {
  const w = await world(t);
  const run = await asCommand(t, w);
  const { mine, job } = await disputed(w);
  job.dispute.deadline_at = new Date(Date.now() - 40 * 86_400_000).toISOString();
  const { checked, respawned } = await cli.reconcileOrphanedDisputes(w.state, { refundLedger: {} });
  assert.deepEqual([checked > 0, respawned, w.starts.length], [true, 0, 0], 'nobody starts to work because of it');
  await w.state.sealedHires.stop();
  const { code, out } = await run('respond-dispute', job.id, '--agent', 'agent-1', '--action', 'rejected', '--message', 'It was agreed in the secret line.', '--yes');
  assert.deepEqual([code, job.dispute.action], [0, 'rejected'], out);
  assert.match((await wordsOf(mine)).find((m) => m.kind === 'dispute_response').text, /It was agreed in the secret line\.$/);
  assert.equal(w.j41.seen.some((s) => /secret line/i.test(s)), false);
});

test('respond-dispute, with no rework left in the policy: the buyer is told in the hire, and nothing is offered', async (t) => {
  const w = await world(t);
  const run = await asCommand(t, w, { policy: { maxReworkCycles: 0 } });
  const { mine, job } = await disputed(w);
  const { code, out } = await run('respond-dispute', job.id, '--agent', 'agent-1', '--action', 'rework', '--message', 'Once more.', '--yes');
  assert.deepEqual([code, job.dispute.action], [1, 'pending'], out);
  assert.match((await wordsOf(mine)).find((m) => m.kind === 'chat').text, /not able to take another rework/);
  assert.equal(w.j41.seen.some((s) => s.includes('another rework')), false);
});

test('respond-dispute for a rented computer or the calls of a model: to do it again is no answer, the refund is named, and nothing is sent', async (t) => {
  const w = await world(t);
  const run = await asCommand(t, w);
  const { job } = await disputed(w);
  for (const [type, says] of [['gpu-rental', /a whole new period that nobody paid for/], ['api-endpoint', /no more calls than they have paid for already/]]) {
    job.serviceType = type;
    const { code, out } = await run('respond-dispute', job.id, '--agent', 'agent-1', '--action', 'rework', '--message', 'Once more.', '--yes');
    assert.deepEqual([code, job.dispute.action], [1, 'pending'], out);
    assert.match(out, says);
    assert.match(out, /Give money back instead, with --action refund/);
    assert.doesNotMatch(out, /Dispute response for job/);
  }
});

test('respond-dispute runs to its end with each of its three answers, for work and for a rented computer', async (t) => {
  const w = await world(t);
  const run = await asCommand(t, w);
  for (const [type, action, more] of [
    ['agent', 'refund', ['--refund-percent', '40']], ['agent', 'rework', []], ['agent', 'rejected', []],
    ['gpu-rental', 'refund', ['--refund-percent', '40']], ['gpu-rental', 'rework', []], ['gpu-rental', 'rejected', []],
  ]) {
    const { job } = await disputed(w);
    job.serviceType = type;
    const isRefused = type === 'gpu-rental' && action === 'rework'; // the one that says no, and nothing is sent
    const { code, out } = await run('respond-dispute', job.id, '--agent', 'agent-1', '--action', action, ...more, '--message', 'I looked at it.', '--yes');
    const what = `${type} ${action}: ${out}`;
    assert.deepEqual([code, job.dispute.action], isRefused ? [1, 'pending'] : [0, action], what);
    assert.match(out, isRefused ? /Give money back instead, with --action refund/ : /✅ Dispute response submitted/, what);
    assert.doesNotMatch(out, /is not defined|before initialization|is not a function/, what);
  }
});

test('respond-dispute, at the limit of the policy: a rework that was promised and never came is offered again, and one that was delivered isn\'t', async (t) => {
  const w = await world(t);
  const run = await asCommand(t, w, { policy: { maxReworkCycles: 1 } });
  const { mine, job } = await disputed(w);
  const offers = async () => { const { code, out } = await run('respond-dispute', job.id, '--agent', 'agent-1', '--action', 'rework', '--message', 'Once more.', '--yes'); return [code, job.dispute.action, out]; };
  const isYes = () => { job.status = 'rework'; promised(job, Date.now()); };
  assert.deepEqual((await offers()).slice(0, 2), [0, 'rework']);
  isYes();
  w.j41.late(job.id);
  w.j41.dispute(job.id, BUYER, 'signed');
  assert.equal(job.dispute.outcome, 'work_missing');
  const again = await offers();
  assert.deepEqual(again.slice(0, 2), [0, 'rework'], again[2]);
  isYes();
  Object.assign(job, { status: 'delivered', deliveredAt: new Date().toISOString() });
  w.j41.dispute(job.id, BUYER, 'signed');
  const third = await offers();
  assert.deepEqual(third.slice(0, 2), [1, 'pending'], third[2]);
  assert.match(third[2], /1 has been delivered/);
  assert.match((await wordsOf(mine)).findLast((m) => m.kind === 'chat').text, /allows 1, and 1 has been delivered/);
});

test('accept-job doesn\'t take a sealed order: that is for `sealed allow`', async (t) => {
  const w = await world(t);
  const run = await asCommand(t, w);
  const { job } = await w.buy({ text: 'A secret order.' });
  const { code, out } = await run('accept-job', 'agent-1', job.id);
  assert.equal(code, 1);
  assert.match(out, new RegExp(`SEALED_HIRE: .*j41-dispatcher sealed show ${job.id}`));
  assert.deepEqual([job.status, w.j41.hits.some((h) => h.path.endsWith('/accept'))], ['requested', false]);
});

test('sealed show, as a program: the order on this terminal, and in no log', async (t) => {
  const w = await world(t);
  const run = await asCommand(t, w);
  const { job } = await w.buy({ text: 'A secret order.' });
  await w.poll();
  await until(() => job.accepted);
  const { code, out } = await run('sealed', 'show', job.id);
  assert.deepEqual([code, /A secret order\./.test(out)], [0, true], out);
  assert.doesNotMatch(w.said.join('\n'), /secret/);
});
