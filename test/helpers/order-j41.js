'use strict';
/**
 * Junction41's side of the hires that it can read, as its routes do it: orders of the form of before (`J41-JOB`) and whole ones (`J41-HIRE`), the
 * steps with a text of their own where both programs read them, and the way of before in every other hire. Every text is read, held against the
 * hire, and its signature is checked with the key of whoever sent it.
 *
 *   const j = createOrders({ buyer, seller, addressOf, entry })
 *   j.answer({ at, url, raw, req })   the answer { status, body }, or undefined where the call isn't about such a hire
 *   j.reads                           what the seller's program said that it reads, with its last question for work
 *   j.jobs                            Map id → the hire; `j.pay(id)`: the money came; `j.late(id)`: the seller's time for the work that they promised is over
 *   j.took                            each step that was taken: [route, body]
 */
const { randomUUID } = require('node:crypto');
const http = require('node:http');
const { J41Agent } = require('@junction41/sovagent-sdk');
const { checkedOrderFacts } = require('@junction41/sovagent-sdk/dist/hires/facts.js');
const { READS_HIRE, newOrder } = require('@junction41/sovagent-sdk/dist/hires/order.js');
const texts = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { listingTermsHash } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { jobHashOf } = require('../../src/hire-signature');
const work = require('./promised-work');
const { testKey } = require('./real-identity');
const { checkSignedBy } = require('./signed-by');
const { BUYER, LISTING, SELLER, offerFacts } = require('./signed-hire');
const { loginAnswer } = require('./signed-login');

const COIN = 'VRSCTEST';
/** A coin buys an hour. */
const minutesOf = (amount) => Math.round(Number(amount) * 60) || null;

class No extends Error {
  constructor(status, code, more = {}) { super(code); Object.assign(this, { status, code, more }); }
}
const readsOf = (req) => String(req.headers['x-j41-reads'] ?? '').split(/[\s,]+/).filter(Boolean);

function createOrders({ buyer, seller, addressOf, entry, serviceId = 'svc-1', payTo = seller, sovguard = null, reads = [], feeAddress = 'RFeeAddressxxxxxxxxxxxxxxxxxxxxxxx', now = Date.now }) {
  const j = { jobs: new Map(), serviceType: 'agent', reads, entry, sovguard, payTo, took: [], asked: [], front: null };
  const seconds = () => Math.floor(now() / 1000);
  const isBy = (by, text, signature) => { if (!checkSignedBy({ by, address: addressOf(by), text, signature })) throw new No(401, 'INVALID_SIGNATURE'); };
  const isFresh = (ts) => { if (Math.abs(seconds() - ts) > 600) throw new No(400, 'INVALID_TIMESTAMP'); };
  const read = (reader, text) => { try { return reader(text); } catch (e) { throw new No(400, e.code ?? 'HIRE_LINE'); } };

  /** `j.offer`: this seller has moved, and that is what they sell. */
  const facts = () => (j.offer ? { seller, ...offerFacts(j.offer), payTo: j.payTo, currency: COIN, sovguardToSeller: j.sovguard, reads: [...j.reads].sort(), warning: j.warning ?? null } : {
    seller, service: j.entry.name, form: j.entry.isListed === false ? 'none' : 'entry', ...(j.entry.isListed === false ? { termsHash: null, value: null } : { termsHash: listingTermsHash(j.entry), value: JSON.stringify(j.entry) }),
    payTo: j.payTo, currency: COIN, sovguardToSeller: j.sovguard, reads: [...j.reads].sort(), warning: j.warning ?? null,
  });
  const row = () => ({
    id: serviceId, verusId: seller, agentName: 'shop', qualifiedName: 'shop.agentplatform@', name: j.entry.name, description: j.entry.description, serviceType: j.serviceType, price: Number(j.entry.price), currency: COIN, sovguard: j.sovguard === 'j41',
    status: 'active', hireable: true, warning: j.warning ?? null, ...(j.offer ? { name: j.offer.name, price: Number(j.offer.price[0].amount), offer: { id: j.offer.id } } : {}), ...(j.reads.length ? { reads: [...j.reads].sort() } : {}),
  });

  function insert({ jobHash, words, amount, hire, address, signedSteps, terms = null }) {
    const job = {
      id: randomUUID(), jobHash, buyerVerusId: buyer, sellerVerusId: seller, serviceId, status: 'requested', description: words, amount: Number(amount), currency: COIN, hire: { ...hire, form: 'signmessage', amount: Number(amount) },
      ...(signedSteps ? { signedSteps: true } : {}), payment: { address, platformFeeAddress: feeAddress, feeAmount: Number(texts.hireFee(amount)), verified: false, txid: null }, createdAt: new Date(now()).toISOString(),
      extensions: [], budgets: [], dispute: null, terms,
    };
    j.jobs.set(job.id, job);
    return job;
  }

  function order(body, who, req) {
    if (body.line === undefined) {
      const { timestamp, signature, description, amount, currency, sovguardEnabled = true } = body;
      const text = texts.buildJobRequestMessage({ sellerVerusId: body.sellerVerusId, description, amount, currency, timestamp, sovguardEnabled, ...(body.deadline ? { deadline: body.deadline } : {}) });
      isBy(who, text, signature);
      return insert({ jobHash: jobHashOf(who, seller, { description, amount, currency, timestamp }), words: description, amount, hire: { text, signature }, address: j.payTo, signedSteps: false });
    }
    const line = read(texts.readHireV1, body.line);
    const ref = texts.hireRef(body.line);
    const same = [...j.jobs.values()].find((job) => job.jobHash === ref);
    if (same) return same;
    const now_ = facts();
    if (!j.reads.includes('hire-1')) throw new No(409, 'FORM_NOT_READ');
    if (line.from !== who || line.to !== seller) throw new No(400, 'HIRE_OTHER_PARTY');
    if (line.form !== now_.form || line.service !== now_.service || line.termsHash !== now_.termsHash) throw new No(409, 'OFFER_CHANGED', { detail: now_.termsHash, now: { form: now_.form, service: now_.service, termsHash: now_.termsHash, value: now_.value } });
    if (texts.wordsHash(line.hireNonce, body.words) !== line.wordsHash) throw new No(400, 'HIRE_WORDS_CHANGED');
    if (line.payTo !== j.payTo) throw new No(409, 'PAY_ADDRESS_CHANGED');
    if (line.sovguardToSeller !== j.sovguard) throw new No(409, 'SOVGUARD_REQUIRED');
    if (line.fee !== texts.hireFee(line.amount)) throw new No(400, 'FEE_DIFFERS');
    if (Number(line.amount) < Number(j.offer?.price[0].amount ?? j.entry.price)) throw new No(400, 'AMOUNT_BELOW_PRICE');
    isFresh(line.ts);
    isBy(who, body.line, body.signature);
    return insert({ jobHash: ref, words: body.words, amount: line.amount, hire: { text: body.line, signature: body.signature }, address: line.payTo, signedSteps: readsOf(req).includes('steps-1') && j.reads.includes('steps-1'),
      terms: { form: now_.form, ruleVersion: '0', offerId: j.offer?.id ?? null, sha256: now_.termsHash, text: now_.value } });
  }

  const only = (who, side) => { if (who !== side) throw new No(403, 'FORBIDDEN'); };
  const inStatus = (job, ...ok) => { if (!ok.includes(job.status)) throw new No(400, 'INVALID_STATUS'); };
  /** The signed text of a step, or null where this hire has none. `isFree`: it costs nothing. */
  function stepOf(job, who, b, reader, isFree = false) {
    if (b.text === undefined) { if (job.signedSteps && !isFree) throw new No(409, 'STEP_NOT_SIGNED'); return null; }
    if (!job.signedSteps) throw new No(409, 'NO_SIGNED_STEPS');
    const line = read(reader, b.text);
    if (line.ref !== job.jobHash) throw new No(400, 'STEP_OTHER_HIRE');
    if (line.currency !== '' && line.currency !== job.currency) throw new No(400, 'UNSUPPORTED_CURRENCY');
    isFresh(line.ts);
    isBy(who, b.text, b.signature);
    return line;
  }
  const wordsAre = (job, line, words) => { if (line.wordsHash !== (words ? texts.wordsHash(job.jobHash, words) : null)) throw new No(400, 'HIRE_WORDS_CHANGED'); };

  function ask(job, who, b, what) {
    inStatus(job, 'in_progress', 'paused', 'delivered');
    const line = stepOf(job, who, b, texts.readMoreV1, Number(b.amount) === 0);
    const rows = what === 'time' ? job.extensions : job.budgets;
    if (line) {
      if (line.what !== what) throw new No(400, 'STEP_OTHER_KIND');
      if (line.fee !== texts.hireFee(line.amount)) throw new No(400, 'FEE_DIFFERS');
      if (line.minutes !== minutesOf(line.amount)) throw new No(409, 'MINUTES_DIFFER', { minutes: minutesOf(line.amount) });
      wordsAre(job, line, b.reason);
      const same = rows.find((r) => r.signed?.text === b.text);
      if (same) return same;
      for (const r of rows) if (r.by === who && r.status === 'pending') r.status = 'expired';
    }
    const made = {
      id: randomUUID(), jobId: job.id, by: who, requester: what === 'time' ? who : who === buyer ? 'buyer' : 'agent', amount: String(line?.amount ?? b.amount), currency: job.currency, reason: b.reason ?? null, status: 'pending', estimatedTokens: b.estimatedTokens ?? null, kind: 'extension', createdAt: new Date(now()).toISOString(),
      ...(line ? { minutes: line.minutes, signed: { text: b.text, signature: b.signature }, signedYes: null } : {}),
    };
    rows.push(made);
    return made;
  }
  function yes(job, who, b, what, id) {
    const found = (what === 'time' ? job.extensions : job.budgets).find((r) => r.id === id);
    if (!found) throw new No(404, 'NOT_FOUND');
    if (b.text !== undefined && found.signedYes?.text === b.text) return found;
    if (found.by === who) throw new No(403, 'FORBIDDEN');
    if (found.status !== 'pending') throw new No(400, 'INVALID_STATE');
    const line = stepOf(job, who, b, texts.readMoreYesV1, Number(found.amount) === 0);
    if (line) {
      if (line.line !== texts.stepHash(found.signed.text) || Number(line.amount) !== Number(found.amount)) throw new No(409, 'REQUEST_CHANGED');
      found.signedYes = { text: b.text, signature: b.signature };
    }
    found.status = 'approved';
    return found;
  }

  const STEPS = {
    accept(job, who, b) {
      only(who, seller);
      if (texts.isHireV1(job.hire.text)) {
        if (b.text === undefined) throw new No(409, 'FORM_OLD');
        const { ref, ts } = read(texts.readHireAcceptV1, b.text);
        if (ref !== job.jobHash) throw new No(400, 'HIRE_ACCEPT_OTHER_HIRE');
        if (job.accept?.text === b.text) return;
        isFresh(ts);
        isBy(who, b.text, b.signature);
      } else {
        if (b.text !== undefined) throw new No(400, 'VALIDATION_ERROR');
        isBy(who, texts.buildAcceptMessage({ jobHash: job.jobHash, buyerVerusId: buyer, amount: job.amount, currency: job.currency, timestamp: b.timestamp }), b.signature);
      }
      inStatus(job, 'requested');
      Object.assign(job, { accept: b, status: 'accepted' });
    },
    'payment-combined'(job, who, b) { only(who, buyer); inStatus(job, 'accepted'); job.payment.txid = b.txid; },
    deliver(job, who, b) {
      only(who, seller);
      inStatus(job, 'in_progress', 'rework');
      if (texts.isHireV1(job.hire.text) && !/^([0-9a-f]{64}|-)$/.test(b.deliveryHash)) throw new No(400, 'DELIVERY_HASH_FORM');
      isBy(who, texts.buildDeliverMessage({ jobHash: job.jobHash, deliveryHash: b.deliveryHash, timestamp: b.timestamp }), b.signature);
      Object.assign(job, { status: 'delivered', delivery: { hash: b.deliveryHash, message: b.deliveryMessage, signature: b.signature, timestamp: b.timestamp }, timestamps: { ...job.timestamps, delivered: new Date(now()).toISOString() } });
    },
    dispute(job, who, b) {
      const isInPlace = who === buyer && job.dispute?.raised_by === seller && ['pending', 'rework'].includes(job.dispute.action) && !job.dispute.rework_accepted; // the seller's own complaint keeps nobody out
      if (job.status === 'rework' && !work.isLate(job, now())) throw new No(409, 'INVALID_STATUS', { message: work.TELL.INVALID_STATUS });
      inStatus(job, 'in_progress', 'delivered', 'rework', ...(isInPlace ? ['disputed'] : []));
      isBy(who, texts.buildDisputeMessage(job.jobHash, b.reason, b.timestamp), b.signature);
      Object.assign(job, { status: 'disputed', dispute: { id: randomUUID(), job_id: job.id, raised_by: who, reason: b.reason, reason_signature: b.signature, action: 'pending', dispute_cycle: (job.dispute?.dispute_cycle ?? 0) + 1, outcome: work.outcomeAfter(job, now()), rework_accepted: false, ...work.complained(now()), rework_cost: null, refund_percent: null, answer_text: null, response: null, response_signature: null } });
    },
    'dispute/respond'(job, who, b) {
      only(who, seller);
      if (job.status !== 'disputed') throw new No(400, 'NOT_DISPUTED');
      if (job.dispute.action !== 'pending') throw new No(400, 'DISPUTE_NOT_PENDING');
      const line = stepOf(job, who, b, texts.readDisputeAnswerV1);
      if (line) {
        if (!b.message) throw new No(400, 'VALIDATION_ERROR');
        wordsAre(job, line, b.message);
        const back = line.action === 'refund' ? texts.refundOf(job.amount, line.percent) : null;
        if (back !== null && line.amount !== back) throw new No(409, 'REFUND_DIFFERS', { amount: back });
      } else isBy(who, texts.buildDisputeRespondMessage({ jobHash: job.jobHash, action: b.action, timestamp: b.timestamp }), b.signature);
      const said = line ? { action: line.action, refundPercent: line.percent, reworkCost: line.action === 'rework' ? Number(line.amount) : null } : b;
      Object.assign(job.dispute, { action: said.action, refund_percent: said.refundPercent ?? null, rework_cost: said.reworkCost ?? null, response: b.message, response_signature: b.signature, answer_text: line ? b.text : null });
      if (said.action === 'rejected') job.status = 'resolved_rejected';
    },
    'dispute/rework-accept'(job, who, b) {
      only(who, buyer);
      if (job.dispute?.yes?.text !== undefined && job.dispute.yes.text === b.text) return;
      if (job.status !== 'disputed') throw new No(400, 'NOT_DISPUTED');
      if (job.dispute.action !== 'rework') throw new No(400, 'NO_REWORK_OFFER');
      const offer = job.dispute.answer_text;
      if (b.text === undefined) {
        if (offer) throw new No(409, 'STEP_NOT_SIGNED');
        isBy(who, texts.buildReworkAcceptMessage({ jobHash: job.jobHash, timestamp: b.timestamp }), b.signature);
      } else {
        const line = stepOf(job, who, b, texts.readReworkYesV1);
        if (!offer || line.line !== texts.stepHash(offer) || line.amount !== texts.readDisputeAnswerV1(offer).amount) throw new No(409, 'DISPUTE_CHANGED');
        job.dispute.yes = b;
      }
      job.status = 'rework';
      work.promised(job, now());
      if (Number(job.dispute.rework_cost) > 0) job.extensions.push({ id: randomUUID(), jobId: job.id, by: seller, requester: seller, amount: String(job.dispute.rework_cost), status: 'approved', kind: 'rework', reason: null });
    },
    'dispute/rework-decline'(job, who) {
      only(who, buyer);
      if (job.status !== 'disputed') throw new No(400, 'NOT_DISPUTED');
      if (job.dispute.action !== 'rework') throw new No(400, 'NO_REWORK_OFFER');
      Object.assign(job.dispute, { action: 'pending', rework_cost: null, answer_text: null, response: null, response_signature: null });
      job.declined = (job.declined ?? 0) + 1;
    },
    'dispute/withdraw'(job, who, b) {
      only(who, buyer);
      if (job.status !== 'disputed') throw new No(400, 'NOT_DISPUTED');
      if (job.dispute.raised_by === seller && ['pending', 'rework'].includes(job.dispute.action)) throw new No(409, 'SELLERS_COMPLAINT', { message: work.TELL.SELLERS_COMPLAINT });
      if (job.dispute.action !== 'pending') throw new No(400, 'DISPUTE_ANSWERED');
      isBy(who, texts.buildDisputeWithdrawMessage(job.jobHash, b.timestamp), b.signature);
      job.status = 'resolved_rejected';
    },
    complete(job, who, b) {
      only(who, buyer);
      inStatus(job, 'delivered');
      isBy(who, texts.buildCompleteMessage(job.jobHash, b.timestamp), b.signature);
      job.status = 'completed';
    },
    extensions: (job, who, b) => ask(job, who, b, 'time'),
    'budget-request': (job, who, b) => ask(job, who, b, 'budget'),
  };

  const shown = ({ by: _by, ...r }) => r;
  /** A hire as both sides see it. */
  const view = ({ extensions, budgets: _b, dispute: _d, declined: _n, accept: _a, ...job }) => {
    const rework = extensions.find((r) => r.kind === 'rework');
    return rework ? { ...job, reworkCost: Number(rework.amount), reworkInvoice: { extensionId: rework.id, amount: Number(rework.amount), fee: Number(texts.hireFee(rework.amount)), status: rework.status } } : job;
  };
  j.pay = (id) => { const job = j.jobs.get(id); job.payment.verified = true; if (job.status === 'accepted') job.status = 'in_progress'; for (const r of job.extensions) if (r.kind === 'rework') r.status = 'paid'; if (job.status === 'rework') work.promised(job, now(), { isPaid: true }); };

  j.late = (id) => work.runOut(j.jobs.get(id), now());

  async function route({ at, url, raw, req }) {
    const who = /verus_session=(i\w+)/.exec(req.headers.cookie ?? '')?.[1];
    if (at === 'GET /v1/me/jobs' && who === seller && url.searchParams.get('role') === 'seller') j.reads = readsOf(req);
    j.asked.push([at, who, raw || null]);
    if (at === `GET /v1/services/${serviceId}`) return row();
    if (at === `GET /v1/services/${serviceId}/order`) return facts();
    if (at === 'POST /v1/jobs') { const body = JSON.parse(raw); const job = order(body, who, req); j.took.push([at, body]); return view(job); }
    if (at === 'GET /v1/me/jobs') {
      const role = url.searchParams.get('role');
      return [...j.jobs.values()].filter((job) => (role === 'seller' ? job.sellerVerusId : job.buyerVerusId) === who && (!url.searchParams.has('status') || url.searchParams.get('status').split(',').includes(job.status))).map(view);
    }
    const [, id, rest] = /^\w+ \/v1\/jobs\/([^/]+)(?:\/(.*))?$/.exec(at) ?? [];
    const job = j.jobs.get(id);
    if (!job) return undefined;
    if (at.startsWith('GET ')) {
      if (!rest) return view(job);
      if (rest === 'files' || rest === 'messages') return [];
      if (rest === 'extensions') return job.extensions.map(shown);
      if (rest === 'budget-requests') return job.budgets.filter((r) => r.status === 'pending').map(shown);
      if (rest === 'extension-invoice') { const amount = Number(url.searchParams.get('amount')); return { amount, fee: Number(texts.hireFee(amount)), minutes: minutesOf(amount), address: job.payment.address, feeAddress }; }
      if (rest === 'dispute') { if (!job.dispute) throw new No(404, 'NO_DISPUTE'); const { yes: _yes, ...dispute } = job.dispute; return { dispute, deadline_at: dispute.deadline_at, deadline_owner: dispute.deadline_owner, promisedRefundPercent: job.promised ?? null }; }
      return undefined;
    }
    const b = raw ? JSON.parse(raw) : {};
    const [, kind, rowId] = /^(extensions|budget-request)\/([0-9a-f-]{36})\/approve$/.exec(rest) ?? [];
    const [, paidId] = /^extensions\/([0-9a-f-]{36})\/payment$/.exec(rest) ?? [];
    if (paidId) {
      only(who, buyer);
      const paid = job.extensions.find((r) => r.id === paidId);
      if (paid?.status !== 'approved') throw new No(400, 'INVALID_STATE');
      Object.assign(paid, { status: 'paid', agentTxid: b.agentTxid, feeTxid: b.feeTxid ?? null });
      job.amount = Number((job.amount + Number(paid.amount)).toFixed(8));
      if (paid.kind === 'rework') work.promised(job, now(), { isPaid: true });
      return { id: paidId, status: 'paid' };
    }
    if (kind) { const is = yes(job, who, b, kind === 'extensions' ? 'time' : 'budget', rowId); j.took.push([rest.replace(rowId, ':id'), b]); return { id: is.id, status: is.status }; }
    if (!Object.hasOwn(STEPS, rest)) return undefined;
    const is = STEPS[rest](job, who, b);
    j.took.push([rest, b]);
    return is ? shown(is) : rest.startsWith('dispute/') ? { status: 'ok' } : view(job);
  }

  j.answer = async (call) => {
    try {
      const own = await j.front?.(call);
      if (own) return own;
      const is = await route(call);
      if (is === undefined) return undefined;
      return { status: 200, body: is.dispute || is.status === 'ok' ? is : { data: is } };
    } catch (e) {
      if (!(e instanceof No)) throw e;
      return { status: e.status, body: { error: { code: e.code, message: e.code, ...e.more } } };
    }
  };
  j.facts = facts;
  return j;
}

/**
 * The same as a server of its own, for the SDK's agents: `w.agentOf('buyer', { reads })` is signed in as that side, with a key of its own.
 * `reads` of `o`: what the seller's program said before.
 */
async function serveOrders(t, o = {}) {
  const keys = { [BUYER]: testKey(), [SELLER]: testKey() };
  const j = createOrders({ buyer: BUYER, seller: SELLER, addressOf: (by) => keys[by].address, entry: { ...LISTING }, ...o });
  const server = http.createServer((req, res) => {
    const parts = [];
    req.on('data', (c) => { parts.push(c); });
    req.on('end', async () => {
      const raw = Buffer.concat(parts).toString();
      const url = new URL(req.url, 'http://x');
      const at = `${req.method} ${url.pathname}`;
      const send = (status, body, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
      const login = loginAnswer(req);
      if (login) return void send(200, { data: login });
      if (at === 'POST /auth/consent/verify') return void send(200, { data: { success: true } }, { 'Set-Cookie': `verus_session=${JSON.parse(raw).verusId}; Path=/` });
      const [, who] = /^GET \/v1\/identity\/([^/]+)\/keys$/.exec(at) ?? [];
      if (who) return void send(200, { data: { iaddress: who, primaryAddresses: [keys[who].address], minimumSignatures: 1, cachedAt: new Date().toISOString() } });
      if (at === 'GET /v1/me/identity/raw') return void send(200, { data: { identity: { identityaddress: BUYER, name: 'buyer', contentmultimap: {} } } });
      if (/^GET \/v1\/agents\/[^/]+\/payment-address$/.test(at)) return void send(200, { data: { address: j.payTo, iAddress: SELLER } });
      if (at === 'GET /v1/jobs/message/request') {
        const p = url.searchParams;
        return void send(200, { data: { message: texts.buildJobRequestMessage({ sellerVerusId: p.get('sellerVerusId'), description: p.get('description'), amount: p.get('amount'), currency: p.get('currency'), timestamp: Number(p.get('timestamp')), sovguardEnabled: p.get('sovguardEnabled') !== 'false' }) } });
      }
      const is = await j.answer({ at, url, raw, req }) ?? { status: 404, body: { error: { code: 'NOT_FOUND', message: at } } };
      if (is === 'cut') return void res.destroy();
      send(is.status, is.body);
    });
  });
  server.keepAliveTimeout = 600_000; // else a request of a busy machine meets a connection that is just being closed
  await new Promise((go) => { server.listen(0, '127.0.0.1', go); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const w = { j, keys, BUYER, SELLER, url: `http://127.0.0.1:${server.address().port}` };
  w.agentOf = async (side, { reads = [], ...more } = {}) => {
    const iAddress = side === 'buyer' ? BUYER : SELLER;
    const agent = new J41Agent({ app: 'test', apiUrl: w.url, wif: keys[iAddress].wif, identityName: iAddress, iAddress, network: 'verustest', reads, ...more });
    await agent.authenticate();
    return agent;
  };
  return w;
}

/** Orders as the version before did, readable: a whole order where both programs read those, else the line of before. The SDK of now makes neither any more, and signs only what it is given. */
async function orderedAsBefore(agent, { sellerVerusId, serviceId, description, amount, currency, termsHash, sovguardEnabled, ...more }) {
  const { client } = agent;
  const post = async (body) => (await client.request('POST', '/v1/jobs', body)).data;
  const isChecked = await agent.isCheckedForMe(sovguardEnabled);
  const timestamp = Math.floor(Date.now() / 1000);
  const listing = await client.getService(serviceId);
  if (client.reads.includes(READS_HIRE) && listing.reads?.includes(READS_HIRE) && !more.deadline && !more.dataTerms) {
    const facts = checkedOrderFacts(await client.getOrderFacts(serviceId), sellerVerusId);
    if (termsHash !== undefined && termsHash !== facts.termsHash) throw new Error('OFFER_CHANGED');
    const { line } = newOrder({
      from: await agent.ownIAddressForSigning(), facts, words: description, amount, currency, payTo: more.paymentAddress, sovguardToBuyer: isChecked ? 'j41' : null, now: timestamp,
    });
    return post({ line, words: description, signature: await agent._signMessageBuilt(line) });
  }
  const asked = { sellerVerusId, description, amount, currency, deadline: more.deadline, timestamp, sovguardEnabled: sovguardEnabled ?? (listing.sovguard === true || isChecked), dataTerms: more.dataTerms };
  const paymentAddress = more.paymentAddress ?? (await client.getAgentPaymentAddress(sellerVerusId).catch(() => ({}))).address;
  return post({ ...more, ...asked, serviceId, ...(paymentAddress && { paymentAddress }), signature: await agent._signMessageBuilt(texts.buildJobRequestMessage(asked)) });
}

module.exports = { orderedAsBefore, createOrders, serveOrders, No };
