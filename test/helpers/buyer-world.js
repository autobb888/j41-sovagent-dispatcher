'use strict';
// The buyer's world for contract-engine tests (Stage 1C Tasks 9–11): a buyer engine over a fake Junction41 that
// resolves texts and records the way 1B does, the real seller engine answering requests, and the real serve engine
// answering relayed calls. A test file must sandbox HOME before requiring this (spend-policy reads it at load).
const crypto = require('node:crypto');

const { keyOf } = require('./key-of');
const { createBuyerEngine } = require('../../src/access-contract-buyer');
const { createContractStore } = require('../../src/access-contract-store');
const { createBuyerContractSigner } = require('../../src/sign-broker');
const { createServeEngine } = require('../../src/access-contract-serve');
const { world, SELLER, BUYER, PAY, FEE, TERMS_HASH, NOW, tmpDir, plainKeystore, DATA_LISTING } = require('./seller-world');
const { buildContractText, contractRef, contractEvidenceHash } = require('@junction41/sovagent-sdk/dist/signing/contract-messages.js');
const { decodeSealPublicKey, wrapHash } = require('@junction41/sovagent-sdk/dist/contracts/wire.js');
const { sealFrame, openFrame, encodeFrame, decodeFrame, ReplayWindow, deriveDirectionKeys } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/index.js');

const hex = (u8) => Buffer.from(u8).toString('hex');
const sats = (v) => { const [i, f = ''] = String(v).split('.'); return BigInt(i) * 100000000n + BigInt((f + '00000000').slice(0, 8)); };
const amt = (s) => { const i = s / 100000000n; const f = s % 100000000n; return f === 0n ? `${i}` : `${i}.${f.toString().padStart(8, '0').replace(/0+$/, '')}`; };
const feeOf = (price) => amt((sats(price) * 5n + 50n) / 100n);
const err = (statusCode, code) => Object.assign(new Error(code), { statusCode, code });
const UNIT_PRICE = '0.0001';
const TERMS = {
  modes: ['per_request', 'metered_term', 'pass'], termOptions: [{ days: 30, passPrice: '2' }], minDeposit: '0.001',
  capacity: { maxContracts: 5, maxConcurrent: 2 }, unitPrice: UNIT_PRICE, tokenizer: 'j41-utf8-4', fairUse: { rps: 1000, concurrent: 64, dailyUnits: null },
};
const BINDING = { termsHash: TERMS_HASH, payAddress: PAY };
const UPSTREAM_TEXT = 'hello from the model';
const chatAnswer = (content = UPSTREAM_TEXT) => ({ status: 200, headers: { 'content-type': 'application/json' },
  body: Buffer.from(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] })) });

/** A ServerResponse whose lines can be read as they are written (the relay streams them on). */
function streamRes() {
  const q = [];
  let waiting = null;
  let ended = false;
  let buf = '';
  const kick = () => { if (waiting) { const w = waiting; waiting = null; w(); } };
  const res = {
    status: null, headers: null, headersSent: false, writableEnded: false, destroyed: false,
    writeHead(s, h) { res.status = s; res.headers = h; res.headersSent = true; return res; },
    write(c) {
      buf += String(c);
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { q.push(buf.slice(0, i)); buf = buf.slice(i + 1); }
      kick();
      return true;
    },
    end(c) { if (c) res.write(c); res.writableEnded = true; ended = true; kick(); },
  };
  async function* lines() {
    for (;;) {
      while (q.length) yield q.shift();
      if (ended) return;
      await new Promise((r) => { waiting = r; });
    }
  }
  return { res, lines };
}

/** Junction41's contract kind of each listing type (backend KIND_OF_SERVICE). */
const KIND_OF = { 'api-endpoint': 'model', dataset: 'data', 'gpu-rental': 'compute', agent: 'agent' };

async function buyerWorld({
  server = {}, svc = {}, autoAccept = true, tamper = null, intake = null, sleep = null, storeDir = null, reportFails = 0,
  walletFails = false, onPoll = null, upstream = null, serveOpts = {}, dataTerms = {}, dataSvc = {}, quietWaitMs = null,
  // 2B fix wave 2 (C1): the client the engine is given instead of the mock itself (the dispatcher's own, over HTTP).
  engineClient = null, engine = {},
} = {}) {
  const w = await world({ maxContracts: 5, listingOver: { terms: { ...TERMS } }, dataTerms });
  const dir = storeDir || tmpDir();
  const t = {
    w, dir, store: createContractStore(dir, { keystore: plainKeystore }), sends: [], reports: [], bus: [], textCalls: [], statements: [],
    posts: [], signed: [], polls: 0, clock: NOW, relays: [], pauses: [], ends: [], withdrawals: [], checkpoints: [], upstreamCalls: [],
    // Relay hooks: a seller message re-sealed as tampered, and the outcome line as the relay reports it.
    tamperMsg: null, tamperOutcome: null, tamperHeader: null, dropMsg: null,
    walletError: null, walletReturns: undefined, sellerLate: false, sellerLearns: null,
    // Task 11: top-up reports that fail (a count), and the not-served reports posted.
    failTopups: 0, notServed: [], loseTopupResponses: 0,
    // 1F Task 7: disputes posted, Junction41's latest per contract, and how often one was read.
    disputes: [], disputeOf: new Map(), disputeReads: 0,
    // 1F Task 9: reviews posted (and how many to fail first), and a millisecond clock a test may drive (t.ms).
    reviews: [], reviewFails: 0, ms: null, reviewPosts: 0, reviewRefuse: null, logs: [],
  };
  t.upstream = upstream || (async (c) => { t.upstreamCalls.push(c); return chatAnswer(); });
  const service = { id: 'svc-model-1', verusId: SELLER, serviceType: 'api-endpoint', sovguard: false, termsHash: TERMS_HASH, currency: 'VRSCTEST', contractTerms: TERMS, ...svc };
  // 2B Task 4: the dataset entry's services row. A data contract's terms, Terms hash and Currency are never this row's:
  // they are its catalog record's (w.datasets.records, served by GET /v1/datasets/:seller/:datasetId), as Junction41 reads them.
  const dataService = { id: DATA_LISTING, verusId: SELLER, serviceType: 'dataset', sovguard: false, ...dataSvc };
  const srv = { pay: PAY, termsHash: TERMS_HASH, dataTermsHash: null, tamperText: null, ...server };
  /** As backend resolveContractDefaults: the kind is the listing's; a data contract names one dataset, a model one none. */
  function serverText(f) {
    const listing = f.listing === dataService.id ? dataService : service;
    const kind = KIND_OF[listing.serviceType || 'agent'] || 'agent';
    if (kind !== 'model' && kind !== 'data') throw err(400, 'kind_not_available');
    if (kind === 'model' && f.dataset !== undefined) throw err(400, 'dataset_not_allowed');
    if (kind === 'data' && f.dataset === undefined) throw err(400, 'dataset_required');
    let terms = TERMS;
    let termsHash = srv.termsHash;
    let currency = service.currency;
    if (kind === 'data') {
      const record = w.datasets.records.get(`${SELLER}/${f.dataset}`);
      if (!record) throw err(409, 'DATASET_NOT_AVAILABLE');
      if (!record.contractTerms || !record.contractTermsHash) throw err(400, 'terms_unavailable');
      terms = record.contractTerms;
      termsHash = srv.dataTermsHash || record.contractTermsHash;
      currency = (record.pricing || record.wholePrice).currency;
    }
    const price = f.mode === 'pass' ? terms.termOptions.find((o) => o.days === Number(f.term)).passPrice : String(f.price);
    const p = {
      nonce: f.nonce, buyer: BUYER, seller: SELLER, listing: f.listing, dataset: kind === 'data' ? f.dataset : null, kind, mode: f.mode,
      term: f.term === undefined ? null : Number(f.term), termsHash, price, currency, pay: srv.pay,
      fee: feeOf(price), feePay: srv.feePay || FEE, buyerKey: f.buyerKey, buyerSig: f.buyerSig, relay: f.relay, wrap: f.wrap, sgToBuyer: false,
      sgToSeller: false, sgEpoch: Number(f.sgEpoch || 0), pred: f.pred || null, carry: f.carry || '0', ts: Number(f.ts),
    };
    const text = buildContractText(p);
    return { p, text: srv.tamperText ? srv.tamperText(text) : text };
  }
  const view = (id) => {
    const r = w.records.get(id);
    if (!r) return null;
    const a = w.answers.filter((x) => x.id === id && x.body.text).pop();
    const v = a ? { ...r, sellerText: a.body.text, sellerSignature: a.body.signature, sellerSigPk: a.body.sellerSigPk, acceptWrap: a.body.acceptWrap } : { ...r };
    return tamper && v.sellerText ? tamper(v) : v;
  };
  /** As Junction41's first payment (contracts/payment.ts): the term starts now, a renewal's where its predecessor ends. */
  const startTerm = (id) => {
    const r = w.records.get(id);
    if (r.termStart) return;
    let start = t.clock * 1000;
    const p = r.predecessorId ? w.records.get(r.predecessorId) : null;
    const end = p && p.termEnd ? Date.parse(p.termEnd) + ((p.extensionSeconds || 0) + (p.disputeSeconds || 0)) * 1000 : null;
    if (end && end > start) start = end;
    w.records.set(id, { ...r, termStart: new Date(start).toISOString(),
      termEnd: r.termDays ? new Date(start + r.termDays * 86_400_000).toISOString() : null, extensionSeconds: 0 });
  };
  /** An extension at Junction41: the effective term end moves later, and the buyer is told (contract.extended). */
  t.extend = async (id, seconds) => {
    const r = w.records.get(id);
    w.records.set(id, { ...r, extensionSeconds: (r.extensionSeconds || 0) + seconds });
    await t.engine.onContractEvent('contract.extended', id);
  };
  /** Junction41's effective term end of a contract, in 1C's seconds. */
  t.termEnd = (id) => {
    const r = w.records.get(id);
    return Math.floor(Date.parse(r.termEnd) / 1000) + (r.extensionSeconds || 0);
  };
  /** Junction41 moves a contract and tells the seller, as its webhook would. */
  const move = async (id, state) => {
    w.records.set(id, { ...w.records.get(id), state });
    await w.engine.onContractEvent(`contract.${state}`, id);
  };
  let serving = null;
  const servingEngine = () => serving || (serving = createServeEngine({
    seller: SELLER, store: w.store, client: w.client, log: () => {}, now: () => t.clock * 1000,
    upstreamConfig: () => ({ endpointUrl: 'https://model.example/v1', maxOutputTokens: 256 }), upstream: (c) => t.upstream(c), ...serveOpts,
  }));
  /** Re-seal one seller frame with its message changed (a seller that lies, holding its own keys). */
  function reseal(line, nonce) {
    if (!t.tamperMsg && !t.tamperHeader && !t.dropMsg) return line;
    const f = decodeFrame(line);
    const keys = deriveDirectionKeys(w.store.key(nonce, 'kContract'));
    const o = openFrame(f, { key: keys.s2b, senderPub: Buffer.from(w.store.get(nonce).sellerSigPk, 'hex'), window: new ReplayWindow(4096), expect: { channel: nonce, dir: 's2b' } });
    const msg = JSON.parse(Buffer.from(o.plaintext).toString('utf8'));
    // 2B Task 4 fix round 1: a frame the seller never sends (null: dropped).
    if (t.dropMsg && t.dropMsg(msg)) return null;
    const next = t.tamperMsg ? t.tamperMsg(msg) : null;
    const header = { channel: f.header.channel, dir: 's2b', seq: f.header.seq, requestId: f.header.requestId };
    const head = t.tamperHeader ? t.tamperHeader(header, msg) : null;
    if (!next && !head) return line;
    return encodeFrame(sealFrame({ key: keys.s2b, signSecret: w.store.key(nonce, 'sellerSigSk'), header: head || header,
      plaintext: Buffer.from(JSON.stringify(next || msg)) }));
  }
  /** Junction41's top-up report (1B Task 5): the signed text names this contract and transaction; late money is not credited. */
  async function topupReport(id, body) {
    if (t.failTopups > 0) { t.failTopups -= 1; throw err(503, 'CHAIN_UNAVAILABLE'); }
    const r = w.records.get(id);
    const m = /^J41-CONTRACT-TOPUP\|v:1\|Nonce:([0-9a-f]{64})\|Txid:([0-9a-f]{64})\|Amt:([0-9.]+)\|Ts:[0-9]+$/.exec(String(body.text));
    if (!m || m[1] !== r.nonce || m[2] !== body.txid || !body.signature) throw err(400, 'CONTRACT_TEXT_MISMATCH');
    if ((r.credited || []).some((c) => c.txid === body.txid)) throw err(409, 'TXID_ALREADY_USED');
    if (!['active', 'paused', 'suspended'].includes(r.state)) return view(id); // the refund is filed; the SDK returns data only
    w.records.set(id, { ...r, credited: [...(r.credited || []), { txid: body.txid, kind: 'topup', amount: m[3] }] });
    await move(id, r.state);
    // Credited, but the answer is lost on the way back.
    if (t.loseTopupResponses > 0) { t.loseTopupResponses -= 1; throw err(502, 'BAD_GATEWAY'); }
    return view(id);
  }
  /** Review I4: Junction41 ends a contract itself (the term sweep, the seller's end); each side learns by its own webhook. */
  t.junctionEnds = async (id, { seller = true, buyer = true } = {}) => {
    w.records.set(id, { ...w.records.get(id), state: 'ended', endReason: 'term' });
    if (seller) await w.engine.onContractEvent('contract.ended', id);
    else t.sellerLearns = () => w.engine.onContractEvent('contract.ended', id);
    if (buyer) await t.engine.onContractEvent('contract.ended', id);
  };
  /** Junction41's settlement (1B ledger.settle): a Carry:all successor that has paid gets the deposits less the final cumulative. */
  t.settle = async (id) => {
    const r = w.records.get(id);
    let deposits = r.carriedAmount ? sats(r.carriedAmount) : 0n;
    for (const c of r.credited || []) deposits += sats(c.amount);
    const last = t.checkpoints.filter((c) => c.id === id).sort((a, b) => a.seq - b.seq).pop();
    const used = last ? sats(/\|Price:([0-9.]+)\|/.exec(last.text)[1]) : 0n;
    const succ = [...w.records.values()].find((x) => x.predecessorId === id && x.carry === 'all' && ['active', 'paused', 'suspended'].includes(x.state));
    if (succ) w.records.set(succ.id, { ...succ, carriedAmount: amt(deposits > used ? deposits - used : 0n) });
    w.records.set(id, { ...r, state: 'ended', settledAt: new Date().toISOString() });
    await w.engine.onContractEvent('contract.settled', id);
    await t.engine.onContractEvent('contract.settled', id);
  };
  t.datasetCalls = [];
  t.client = {
    getService: async (id) => (id === service.id ? service : id === dataService.id ? dataService : null),
    // GET /v1/datasets/:seller/:datasetId: the record the seller world serves (w.datasets.records; absent: 404).
    getDataset: async (seller, id) => {
      t.datasetCalls.push([seller, id]);
      return w.client.getDataset(seller, id);
    },
    getContractText: async (fields) => {
      t.textCalls.push(fields);
      const { p, text } = serverText(fields);
      return { text, termsHash: p.termsHash, fee: p.fee, feeAddress: p.feePay, payAddress: p.pay };
    },
    requestContract: async (body) => {
      t.posts.push(body);
      // A post that never reached Junction41 (t.failPosts), or one stored whose answer was lost (t.losePostResponses).
      if (t.failPosts > 0) { t.failPosts -= 1; throw err(502, 'BAD_GATEWAY'); }
      const { p, text } = serverText(body.fields);
      if (body.text !== text) throw err(400, 'CONTRACT_TEXT_MISMATCH');
      if ([...w.records.values()].some((r) => r.nonce === p.nonce)) throw err(409, 'CONTRACT_NONCE_TAKEN');
      const id = crypto.randomUUID();
      w.records.set(id, {
        id, nonce: p.nonce, buyer: BUYER, seller: SELLER, listingId: p.listing, datasetId: p.dataset, kind: p.kind, mode: p.mode,
        termDays: p.term, termsHash: p.termsHash, price: p.price, currency: p.currency, payAddress: p.pay, fee: p.fee, feeAddress: FEE,
        buyerKey: body.buyerKey, buyerKeyId: hex(decodeSealPublicKey(body.buyerKey).keyId), buyerSigPk: body.buyerSigPk, sellerSigPk: null,
        intakeWrap: body.intakeWrap, intakeWrapHash: wrapHash(body.intakeWrap), acceptWrap: null, ref: contractRef(text),
        sgBuyer: false, sgSeller: false, sgEpoch: p.sgEpoch, carry: p.carry, buyerText: text, carriedAmount: null, settledAt: null,
        predecessorId: p.pred ? ([...w.records.values()].find((x) => x.nonce === p.pred) || {}).id || null : null,
        buyerSignature: body.signature, state: 'requested', credited: [],
      });
      if (autoAccept) await w.engine.onContractRequested(id);
      if (t.losePostResponses > 0) { t.losePostResponses -= 1; throw err(502, 'BAD_GATEWAY'); }
      return view(id);
    },
    getContract: async (id) => {
      t.polls += 1;
      if (onPoll) await onPoll(t, id);
      return view(id);
    },
    listContracts: async () => [...w.records.keys()].map(view),
    reportContractPayment: async (id, body) => {
      t.reports.push({ id, body });
      // A report Junction41 refuses (a txid that does not pay this contract): t.refuseReport(body) → an error or null.
      const refused = t.refuseReport ? t.refuseReport(body) : null;
      if (refused) throw refused;
      if (body.kind === 'topup') return topupReport(id, body);
      if (t.reports.length <= reportFails) throw err(503, 'CHAIN_UNAVAILABLE');
      const r = w.records.get(id);
      w.records.set(id, { ...r, credited: [...(r.credited || []), { txid: body.txid, kind: body.kind, amount: r.price }] });
      startTerm(id);
      await move(id, 'active');
      return view(id);
    },
    async *relayFrames(id, token, wires) {
      t.relays.push({ id, wires });
      const nonce = w.records.get(id).nonce;
      const { res, lines } = streamRes();
      const done = servingEngine().serve(nonce, `${wires.join('\n')}\n`, res);
      for await (const line of lines()) {
        if (line === '' || line === '{}') continue;
        let o = null;
        try { const v = JSON.parse(line); if (Object.keys(v).length === 1 && typeof v.o === 'string') o = v.o; } catch { /* a frame */ }
        if (o) {
          await done;
          yield { outcome: t.tamperOutcome ? t.tamperOutcome(o) : o };
          return;
        }
        const frame = reseal(line, nonce);
        if (frame !== null) yield { frame };
      }
      await done;
      throw err(502, 'RELAY_TRUNCATED');
    },
    // 1F Task 7: Junction41's dispute routes. A proof is found for the buyer at once (600 s added back); a count waits.
    openContractDispute: async (id, body) => {
      t.disputes.push(body);
      const m = /^J41-CONTRACT-DISPUTE\|v:1\|Nonce:([0-9a-f]{64})\|Basis:(proof|count)\|BuyerUnits:(\d+)\|SellerUnits:(\d+)\|Evidence:([0-9a-f]{64})\|Ts:\d+$/.exec(body.text);
      const r = w.records.get(id);
      if (!m || m[1] !== r.nonce || m[5] !== contractEvidenceHash(body.evidence)) throw err(400, 'CONTRACT_TEXT_MISMATCH');
      if (r.state !== 'paused') throw err(409, 'CONTRACT_STATE');
      const last = t.disputeOf.get(id);
      if (last && last.state === 'open') throw err(409, 'CONTRACT_DISPUTE_OPEN');
      if (last && last.pausedAt === r.pausedAt) throw err(409, 'CONTRACT_DISPUTE_DONE');
      const proof = m[2] === 'proof';
      if (proof && t.proofRefuse) throw err(400, t.proofRefuse); // Junction41's stricter check refuses the proof
      const d = { id: `d-${t.disputes.length}`, contractId: id, state: proof ? 'found_buyer' : 'open', how: proof ? 'proof' : null, basis: m[2],
        buyerUnits: Number(m[3]), sellerUnits: Number(m[4]), pausedAt: r.pausedAt, addedSeconds: proof ? 600 : null };
      t.disputeOf.set(id, d);
      if (proof) w.records.set(id, { ...r, disputeSeconds: (r.disputeSeconds || 0) + 600 });
      return d;
    },
    submitContractReview: async (id, body) => {
      t.reviewPosts += 1;
      if (t.reviewRefuse) throw err(t.reviewRefuseStatus || 400, t.reviewRefuse);
      if (t.reviewFails > 0) { t.reviewFails -= 1; throw err(503, 'CHAIN_UNAVAILABLE'); }
      const m = /^J41-CONTRACT-REVIEW\|v:1\|Nonce:([0-9a-f]{64})\|Calls:(\d+)\|P50ms:(\d+)\|P95ms:(\d+)\|Errors:(\d+)\|Timeouts:(\d+)\|Rating:([0-5])\|Ts:\d+$/.exec(body.text);
      const r = w.records.get(id);
      if (!m || m[1] !== r.nonce) throw err(400, 'CONTRACT_TEXT_MISMATCH');
      if (r.state !== 'ended') throw err(409, 'CONTRACT_STATE');
      if (t.reviews.some((x) => x.id === id)) throw err(409, 'CONTRACT_REVIEWED');
      t.reviews.push({ id, body, calls: Number(m[2]), p50: Number(m[3]), p95: Number(m[4]), errors: Number(m[5]), timeouts: Number(m[6]), rating: Number(m[7]) });
      return { contractId: id };
    },
    withdrawContractDispute: async (id, body) => {
      t.withdrawals.push(body);
      const open = t.disputeOf.get(id);
      if (!open || open.state !== 'open') throw err(409, 'CONTRACT_DISPUTE_NONE');
      const d = { ...open, state: 'withdrawn', how: 'withdrawn' };
      t.disputeOf.set(id, d);
      return d;
    },
    getContractDispute: async (id) => {
      t.disputeReads += 1;
      const d = t.disputeOf.get(id);
      if (!d) throw err(404, 'CONTRACT_DISPUTE_NONE');
      return d;
    },
    pauseContract: async (id, body) => {
      t.pauses.push(body);
      if (t.pauseFails > 0) { t.pauseFails -= 1; throw err(503, 'CHAIN_UNAVAILABLE'); }
      // As Junction41: a pause only from active (a second one is refused).
      if (/Paused:on/.test(body.text) && w.records.get(id).state !== 'active') throw err(409, 'CONTRACT_STATE');
      if (/Paused:on/.test(body.text)) w.records.set(id, { ...w.records.get(id), pausedAt: t.clock });
      if (/Paused:off/.test(body.text) && (t.disputeOf.get(id) || {}).state === 'open') throw err(409, 'CONTRACT_DISPUTE_OPEN');
      await move(id, /Paused:on/.test(body.text) ? 'paused' : 'active');
      if (t.losePauseResponses > 0) { t.losePauseResponses -= 1; throw err(502, 'BAD_GATEWAY'); } // recorded; the answer lost
      return view(id);
    },
    endContract: async (id, body) => {
      t.ends.push(body);
      // Owner round: Junction41 keeps an open dispute through the buyer's end; only the withdrawal closes it.
      if (!t.sellerLate) {
        await move(id, 'ended');
        return view(id);
      }
      // Review I4: Junction41 ends it at once; the seller's webhook arrives later (t.sellerLearns).
      w.records.set(id, { ...w.records.get(id), state: 'ended', endReason: 'buyer' });
      t.sellerLearns = () => w.engine.onContractEvent('contract.ended', id);
      return view(id);
    },
    postContractCheckpoint: async (id, body) => {
      const seq = Number(/\|Seq:([0-9]+)\|/.exec(body.text)[1]);
      (t.checkpointTries = t.checkpointTries || []).push(seq);
      if (t.checkpoints.some((c) => c.id === id && c.seq >= seq)) throw err(400, 'CONTRACT_SEQ');
      t.checkpoints.push({ id, seq, ...body });
      return view(id);
    },
    postContractStatement: async (id, body) => { t.statements.push({ id, body }); return {}; },
    postNotServedReport: async (id, body) => {
      t.notServed.push({ id, body });
      return { stored: true };
    },
  };
  // The seller posts its checkpoints and statements to the same Junction41.
  w.client.postContractCheckpoint = t.client.postContractCheckpoint;
  w.client.postContractStatement = t.client.postContractStatement;
  const signer = createBuyerContractSigner({ key: keyOf({ wif: w.buyerKey.wif }), buyer: BUYER });
  t.keyChecker = {
    checkIdentity: async (i) => (i === SELLER
      ? { ok: true, state: { primaryaddresses: [w.sellerKey.address, PAY], minimumsignatures: 1 } }
      : { ok: false, reason: 'chain_mismatch' }),
    checkOwnPay: async () => ({ ok: true }),
    checkSellerIntake: async () => intake || { ok: true, epoch: w.sellerIntake.epoch, exp: NOW + 86400, pub: w.sellerIntake.keypair.pub },
  };
  t.make = () => createBuyerEngine({
    ...engine,
    agentId: 'agent-b', buyer: BUYER, network: 'verustest', client: engineClient || t.client, store: t.store, keyChecker: t.keyChecker,
    signer: { signMessage: async (text) => { t.signed.push(text); return signer.signMessage(text); } },
    wallet: {
      // 2B wiring fix wave: the pending spend the wallet answers (t.walletPending; it may be async, as cli.js's is).
      pending: () => (t.walletPending ? t.walletPending() : null),
      // W3 (M2): whether the wallet's last payment is unconfirmed (t.walletUnconfirmed); without one the wallet cannot say.
      get unconfirmed() { return t.walletUnconfirmed || undefined; },
      send: async (outputs) => {
        if (walletFails) throw new Error('No UTXOs available');
        // A wallet whose send throws as t.walletError says (it may push to t.sends: the money went out).
        const err = t.walletError ? t.walletError(outputs) : null;
        if (err) throw err;
        t.sends.push(outputs);
        if (t.walletReturns !== undefined) return t.walletReturns; // a send that went out and named no txid
        return crypto.randomBytes(32).toString('hex');
      },
    },
    emit: (type, data) => t.bus.push({ type, data }),
    now: () => t.clock,
    nowMs: () => (t.ms === null ? Date.now() : t.ms),
    // 2B Task 4 fix round 2: how long a checkpoint waits for the calls in flight (the engine's default is a minute).
    ...(quietWaitMs ? { quietWaitMs } : {}),
    // Owner round: the owner's public-reviews setting (config.toml [contracts] public_reviews), on unless t.publicReviews is false.
    publicReviews: () => t.publicReviews !== false,
    log: (line) => t.logs.push(String(line)),
    sleep: sleep || (async (ms) => {
      t.clock += Math.ceil(ms / 1000);
      if (t.sellerLearns) { const f = t.sellerLearns; t.sellerLearns = null; await f(); } // a late webhook arrives meanwhile
      await new Promise((r) => setImmediate(r));
    }),
  });
  /** 1F Task 7: Junction41 finds the latest dispute (the seller answered, or the deadline passed). */
  t.resolveDispute = (id, state, how) => {
    const d = t.disputeOf.get(id);
    // Owner round: a contract that has ended gets its credit back at settlement, not time back (as disputes.ts).
    const added = state === 'found_buyer' && w.records.get(id).state !== 'ended' ? 600 : 0;
    t.disputeOf.set(id, { ...d, state, how, addedSeconds: added });
    if (added) w.records.set(id, { ...w.records.get(id), disputeSeconds: (w.records.get(id).disputeSeconds || 0) + added });
  };
  t.engine = t.make();
  /** A restart: a new store read from disk, and a new engine over it. */
  t.restart = () => {
    t.engine.stop();
    t.store = createContractStore(dir, { keystore: plainKeystore });
    t.engine = t.make();
    return t.engine;
  };
  return t;
}

const ask = (t, over = {}) => t.engine.requestContract({
  agentId: 'agent-b', seller: SELLER, listingId: 'svc-model-1', mode: 'metered_term', term: 30, deposit: '1', budget: '10',
  binding: BINDING, ...over,
});

/** A buyer world with one contract active on both sides. */
async function activeWorld(opts = {}, over = {}) {
  const t = await buyerWorld(opts);
  const { localId } = ask(t, over);
  const outcome = await t.engine.whenDone(localId);
  if (outcome !== 'active') throw new Error(`activeWorld: ${outcome}`);
  t.localId = localId;
  t.id = t.store.get(localId).id;
  return t;
}

/**
 * 2B Task 4 fix round 2: hold the next answered call's receipt at the relay. The seller has served and settled the call
 * when `served` resolves; the buyer has its answer, but not its receipt (the last frame) or the outcome, until release().
 * A refusal (one frame, then the outcome) and a control answer pass, and leave the hold for the next call.
 */
function holdNextReceipt(t) {
  const orig = t.client.relayFrames;
  let release;
  const gate = new Promise((r) => { release = r; });
  let servedDone;
  const served = new Promise((r) => { servedDone = r; });
  let armed = true;
  t.client.relayFrames = async function* relayFrames(id, token, wires) {
    if (!armed) { yield* orig.call(this, id, token, wires); return; }
    const items = [];
    for await (const item of orig.call(this, id, token, wires)) items.push(item);
    if (items.length < 3) { yield* items; return; }
    armed = false;
    servedDone();
    for (const item of items.slice(0, -2)) yield item;
    await gate;
    yield* items.slice(-2);
  };
  return { served, release: () => release() };
}
/** 2B Task 4 fix round 2: the next relayed call stalls before the seller sees it (`stalled`), until release(). */
function stallNextRelay(t) {
  const orig = t.client.relayFrames;
  let release;
  const gate = new Promise((r) => { release = r; });
  let stalledDone;
  const stalled = new Promise((r) => { stalledDone = r; });
  let armed = true;
  t.client.relayFrames = async function* relayFrames(id, token, wires) {
    if (armed) {
      armed = false;
      stalledDone();
      await gate;
    }
    yield* orig.call(this, id, token, wires);
  };
  return { stalled, release: () => release() };
}
/**
 * 2B Task 4 fix round 4: the next relayed call reaches the seller, which answers it (a refusal, or an answer and its
 * receipt); the whole answer is held on the way back (`reached`, once the seller has answered) until release().
 */
function holdNextAnswer(t) {
  const orig = t.client.relayFrames;
  let release;
  const gate = new Promise((r) => { release = r; });
  let reachedDone;
  const reached = new Promise((r) => { reachedDone = r; });
  let armed = true;
  t.client.relayFrames = async function* relayFrames(id, token, wires) {
    if (!armed) { yield* orig.call(this, id, token, wires); return; }
    armed = false;
    const items = [];
    for await (const item of orig.call(this, id, token, wires)) items.push(item);
    reachedDone();
    await gate;
    yield* items;
  };
  return { reached, release: () => release() };
}
/**
 * 2B Task 4 fix round 4: the next relayed call goes out under a seq the seller has already seen (a buyer whose seq went
 * back): its frames are re-sealed one seq lower, and the seller refuses it replay, with a floor to resync to.
 */
function replayNextRelay(t, nonce) {
  const held = t.client.relayFrames;
  t.client.relayFrames = function replayed(id, token, wires) {
    t.client.relayFrames = held;
    const keys = deriveDirectionKeys(new Uint8Array(t.store.key(nonce, 'kContract')));
    const sk = new Uint8Array(t.store.key(nonce, 'buyerSigSk'));
    const pub = Buffer.from(t.w.store.get(nonce).buyerSigPk, 'hex');
    const again = wires.map((wire) => {
      const f = decodeFrame(wire);
      const o = openFrame(f, { key: keys.b2s, senderPub: pub, window: new ReplayWindow(4096), expect: { channel: nonce, dir: 'b2s' } });
      return encodeFrame(sealFrame({ key: keys.b2s, signSecret: sk, header: { ...o.header, seq: o.header.seq - 1 }, plaintext: o.plaintext }));
    });
    return held.call(this, id, token, again);
  };
}

module.exports = {
  buyerWorld, activeWorld, ask, holdNextReceipt, stallNextRelay, holdNextAnswer, replayNextRelay, streamRes, chatAnswer, TERMS, BINDING, UNIT_PRICE,
  UPSTREAM_TEXT, feeOf, sats, amt, err, hex,
};
