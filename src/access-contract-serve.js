'use strict';
/**
 * Stage 1C Task 8: the seller serves sealed contract calls (map §3.3, §3.4).
 *
 * POST /j41/contract/:nonce carries one request: 1 to 64 frame lines from the buyer, relayed by Junction41. The route
 * (handleContractPost) finds the contract in memory and checks the relay's timestamped HMAC before anything is
 * decoded (I3). serve() then:
 *   1. opens every frame with the b2s key and the buyer's per-contract key, refusing another channel or direction,
 *      and answers a replay with a signed resync floor (I5); sequence ceilings are reserved before a frame counts;
 *   2. reassembles the parts by reqId (C5) and checks keyConfirm until a buyer frame has been opened (M3);
 *   3. routes /j41/* control paths, else serves content only on an active contract;
 *   4. checks the ledger (balance for metered and per-request) and the checkpoint bound (C4), then admission (Task 7);
 *   5. calls the upstream, answers in sealed frames ({reqId, reqCommit, part, last, chunk}, part 0 with status and
 *      headers), then a content-free receipt frame (I6) with units from countUnits (I12), then the unsigned outcome.
 * A refusal is one content-free frame {reqId, status, reason, retryAfter?}. The per-call path reads no database and no
 * chain: the contract, its keys and its ledger are in the store's memory; counters are flushed by the store (R16).
 *
 * 2B Task 3: a data contract (rec.kind 'data') has one content path, POST /data/query, answered by the data handler
 * (contract-data-handler.js) instead of a model upstream: its admission pool is the dataset's, it reserves one unit
 * price, an answer below 400 is one unit (unitsIn 1, unitsOut 0), anything else is not charged, and its receipt is the
 * model receipt with resultHash, the sha256 of the exact answer bytes, written last. Model contracts are unchanged.
 */

const crypto = require('crypto');

/** 1F: the `prev` of a contract's first receipt. */
const ZERO_HASH = '0'.repeat(64);
const { sealFrame, openFrame, verifyFrank, ReplayWindow, deriveDirectionKeys, MAX_FRAME_PLAINTEXT } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/index.js');
const { buildContractCheckpointText, buildContractStatementText } = require('@junction41/sovagent-sdk/dist/signing/contract-messages.js');
const { ed25519 } = require('@noble/curves/ed25519');
const { verifyEd25519 } = require('./contract-ed25519.js');
const { encodeFrame, decodeFrame } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/wire.js');
const { keyConfirm } = require('@junction41/sovagent-sdk/dist/contracts/keys.js');
const { countUnits } = require('@junction41/sovagent-sdk/dist/contracts/units.js');
const { toSats } = require('./access-contract-seller');
const { RETRY_AFTER_S } = require('./contract-gate');
const admission = require('./access-contract-admission');
const { DATA_QUERY_PATH } = require('./contract-data-handler');

const WINDOW = 4096;
/** The relay's own body limit (backend RELAY_BODY_LIMIT): 64 frames of up to 32 KiB, with room. */
const CONTRACT_BODY_LIMIT = 1_572_864;
const HEX64 = /^[0-9a-f]{64}$/;
/** C4: the seller refuses past 200 calls, 20 minutes or 10% of deposits without a checkpoint. */
const CHECKPOINT_CALLS = 200;
const CHECKPOINT_MS = 20 * 60_000;
/** Response content per frame, leaving room for the JSON around it (escaping can grow a string). */
const CHUNK_JSON_MAX = MAX_FRAME_PLAINTEXT - 1024;
/** A stream is sealed when 4 KB is waiting or 250 ms after its first unsent byte. */
const BATCH_MS = 250;
const BATCH_BYTES = 4096;
/** The relay drops a seller silent for 60 s; a keep-alive line goes out after 15 s without a write (map §3.3). */
const KEEPALIVE_MS = 15_000;
/**
 * Review M2 (owner's choice B): a call that declares no max_tokens holds the model's whole output against the balance
 * until it settles, so concurrent undeclared calls cannot overrun it, and nothing caps the answer upstream. The operator
 * names the model's output limit as maxOutputTokens in the agent's local config; this is the allowance without one.
 */
const UNDECLARED_OUT_UNITS = 32768;
/** A pass-only listing may name no tokenizer; its daily cap is still counted, with this one. */
const FALLBACK_TOKENIZER = 'j41-utf8-4';
const DAY_MS = 86_400_000;
/** Seconds to wait before another call while a payment is unconfirmed: the runtime's first recheck is 5 s away. */
const PAYMENT_RETRY_S = 5;
/** Control paths take any state a contract can still be accounted in (C4); content takes only active. */
const CONTROL_STATES = ['active', 'paused', 'suspended', 'ended'];
const CHECKPOINT_RE = /^J41-CONTRACT-CHECKPOINT\|v:1\|Nonce:([0-9a-f]{64})\|Seq:(\d{1,15})\|Units:(\d{1,15})\|Price:(\d{1,12}(?:\.\d{1,8})?)\|Final:([01])\|Ts:(\d{1,12})$/;
/** Junction41 refuses a text whose Ts is more than 10 minutes from its clock; the seller holds the buyer to the same. */
const TS_SKEW_S = 600;
const DECIMAL = /^\d{1,12}(?:\.\d{1,8})?$/;

/** The unsigned outcome line for a sealed status (map §3.3); a checkpoint refusal has its own. */
function OUTCOME_OF(status) {
  if (status === 'checkpoint_required') return 'checkpoint_required';
  if (Number.isInteger(status) && status >= 200 && status < 300) return 'ok';
  if (status === 429) return 'busy';
  if (status === 402) return 'no_credit';
  return 'error';
}

/** Satoshis (BigInt) as the decimal string the texts use: no trailing zeros, at most 8 places. */
function fromSats(sats) {
  const neg = sats < 0n;
  const v = neg ? -sats : sats;
  const whole = v / 100_000_000n;
  const frac = (v % 100_000_000n).toString().padStart(8, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
}

/** The first half of a UTF-16 surrogate pair (a character outside the BMP). */
const isHighSurrogate = (code) => code >= 0xd800 && code <= 0xdbff;

/**
 * Split text so each piece's JSON form fits a frame. Fix round 1 (M2): a cut never falls between the two halves of a
 * character, so each piece is valid UTF-8 on its own and the pieces' bytes, joined, are the text's bytes.
 */
function pieces(text) {
  const out = [];
  let rest = text;
  while (rest.length > 0) {
    let n = Math.min(rest.length, CHUNK_JSON_MAX);
    // Bytes, not characters: a frame's limit is in UTF-8 bytes (a 3-byte character is one JS character).
    for (let bytes = Buffer.byteLength(JSON.stringify(rest.slice(0, n)), 'utf8'); bytes > CHUNK_JSON_MAX;
      bytes = Buffer.byteLength(JSON.stringify(rest.slice(0, n)), 'utf8')) {
      n = Math.max(1, Math.min(n - 1, Math.floor((n * CHUNK_JSON_MAX) / bytes)));
    }
    if (n < rest.length && isHighSurrogate(rest.charCodeAt(n - 1))) n = n > 1 ? n - 1 : 2;
    out.push(rest.slice(0, n));
    rest = rest.slice(n);
  }
  return out.length ? out : [''];
}

/** The answer's text for counting: an OpenAI-style JSON body, or a stream's assembled deltas. */
function responseText(bodyText) {
  try {
    const j = JSON.parse(bodyText);
    const c = j && Array.isArray(j.choices) ? j.choices : [];
    return c.map((x) => (x && x.message && typeof x.message.content === 'string' ? x.message.content : (typeof (x && x.text) === 'string' ? x.text : ''))).join('');
  } catch {
    const { assembleSseChatCompletion } = require('./proxy-handler');
    try {
      const j = assembleSseChatCompletion(bodyText);
      return responseText(JSON.stringify(j));
    } catch {
      return '';
    }
  }
}

/** The request's messages for counting: chat messages, or a completion prompt. */
function requestMessages(bodyText) {
  try {
    const j = JSON.parse(bodyText);
    if (Array.isArray(j.messages)) return j.messages;
    if (typeof j.prompt === 'string') return [{ content: j.prompt }];
  } catch { /* nothing to count */ }
  return [];
}

/** The output units a call declares it may use, else `undeclared` (the model's whole output). */
function declaredOutUnits(bodyText, undeclared = UNDECLARED_OUT_UNITS) {
  try {
    const j = JSON.parse(bodyText);
    for (const k of ['max_completion_tokens', 'max_tokens']) if (Number.isInteger(j[k]) && j[k] > 0) return j[k];
  } catch { /* undeclared */ }
  return undeclared;
}

/**
 * The upstream call for a contract: only the completions paths, only the configured host, the SSRF guard with the
 * resolved address pinned, the agent's model alias and defaults, the upstream's own auth. Returns the status and a
 * byte stream; a refusal it makes itself (wrong path or host) is an ordinary status, never a network call.
 */
function contractUpstream({ config, cfg = () => require('./config-loader.js').loadDispatcherConfig() }) {
  const ph = require('./proxy-handler');
  const refuse = (status, error) => ({ status, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ error })) });
  return async ({ method, path, body }) => {
    const c = config();
    if (!c || !c.endpointUrl) throw new Error('no upstream configured');
    if (String(method || 'POST').toUpperCase() !== 'POST' || !ph.isMeteredUpstreamPath(path)) return refuse(404, 'Only /v1/chat/completions and /v1/completions are served');
    let url;
    try {
      url = new URL(String(path), c.endpointUrl);
    } catch {
      return refuse(404, 'Invalid request path');
    }
    if (url.hostname !== new URL(c.endpointUrl).hostname || url.port !== new URL(c.endpointUrl).port) return refuse(404, 'Request path resolves to another host');
    let parsed;
    try {
      parsed = JSON.parse(Buffer.from(body).toString('utf8'));
    } catch {
      return refuse(400, 'The request body is not JSON');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return refuse(400, 'The request body is not an object');
    const conf = cfg();
    const safety = await ph.checkUpstreamHostSafe(url.hostname, conf, c.allowPrivate === true);
    if (!safety.safe) throw new Error(`Upstream blocked: ${safety.reason}`);
    const buyerStreams = parsed.stream === true;
    ph.applyUpstreamModelAlias(parsed, c);
    ph.applyUpstreamThinkingDefault(parsed, c);
    ph.applyUpstreamNimStream(parsed, c, buyerStreams);
    const undici = require('undici');
    const dispatcher = new undici.Agent({ allowH2: false, connections: 1, keepAliveTimeout: 1,
      ...(safety.resolvedIp ? { connect: { lookup: ph.makePinnedLookup(safety.resolvedIp) } } : {}) });
    const timeoutMs = (conf.proxy && conf.proxy.upstream_timeout_ms) || 120_000;
    const ac = new AbortController();
    let idle = setTimeout(() => ac.abort(), timeoutMs);
    const close = () => { clearTimeout(idle); dispatcher.close().catch(() => {}); };
    let res;
    try {
      res = await undici.fetch(url.href, { method: 'POST', dispatcher, signal: ac.signal, body: JSON.stringify(parsed),
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'j41-contract/1.0', ...(c.upstreamAuth ? { Authorization: c.upstreamAuth } : {}) } });
    } catch (e) {
      close();
      throw e;
    }
    const headers = { 'content-type': res.headers.get('content-type') || 'application/json' };
    async function* stream() {
      try {
        if (!res.body) return;
        for await (const chunk of res.body) {
          clearTimeout(idle);
          idle = setTimeout(() => ac.abort(), timeoutMs);
          yield Buffer.from(chunk);
        }
      } finally {
        close();
      }
    }
    if (!buyerStreams && parsed.stream === true) {
      // The upstream was made to stream (NIM); the buyer asked for one answer.
      let raw = '';
      for await (const chunk of stream()) raw += chunk.toString('utf8');
      const whole = res.status < 400 ? JSON.stringify(ph.assembleSseChatCompletion(raw)) : raw;
      return { status: res.status, headers: { 'content-type': 'application/json' }, body: Buffer.from(whole, 'utf8') };
    }
    return { status: res.status, headers, body: stream() };
  };
}

/**
 * The runtime whose store holds the nonce as seller, with that agent's webhook secret (the one the relay signs with).
 * @param {Map<string, {store:{get:Function}, serve:Function}>} runtimes - agent id → contract runtime
 * @param {(agentId:string)=>string|null} secretOf
 */
function lookupAcrossRuntimes(runtimes, secretOf, nonce) {
  for (const [agentId, rt] of runtimes || new Map()) {
    const rec = rt && rt.store && rt.store.get(nonce);
    if (rec && rec.role === 'seller') return { secret: secretOf(agentId), serve: rt.serve };
  }
  return null;
}

/**
 * The route: an unknown nonce is 404 and a bad HMAC 401, both before anything is decoded (I3).
 * @param {{nonce:string, body:string, headers:object, res:object, lookup:(nonce:string)=>({secret:string, serve:Function}|null),
 *   verify:(body:string, headers:object, secret:string)=>boolean}} o
 */
async function handleContractPost({ nonce, body, headers, res, lookup, verify }) {
  const hit = HEX64.test(String(nonce)) ? lookup(nonce) : null;
  if (!hit) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'No such contract' }));
    return;
  }
  if (!hit.secret || !verify(body, headers, hit.secret)) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Invalid or stale relay signature' }));
    return;
  }
  await hit.serve(nonce, body, res);
}

/**
 * @param {object} o
 * @param {string} o.seller - the seller's i-address
 * @param {object} o.store - the contract store (Task 6)
 * @param {()=>({endpointUrl:string, upstreamAuth?:string}|null)} o.upstreamConfig - the agent's upstream, read per call
 * @param {(call:{method:string, path:string, headers:object, body:Buffer, upstreamUrl:string})=>Promise<{status:number,
 *   headers:object, body:Buffer|AsyncIterable<Buffer>}>} [o.upstream] - defaults to contractUpstream over upstreamConfig
 * @param {{terms(rec):object|null, answer(rec, body:string):Promise<{status:number, bytes:Buffer, rows:number}|{busy:true,
 *   retryAfter:number}>}|null} [o.data] - 2B Task 3: the agent's data handler (createDataHandler); none, no data contract is served
 * @param {{enter(o?: object): (() => void)|null, closed(): boolean}|null} [o.gate] - the dispatcher's contract gate: every
 *   call is counted in and out; once it is closed, content is refused 503 seller_stopping and control paths still answer
 * @param {(nonce: string) => Promise<unknown>|null} [o.crediting] - the checks running on a contract's payments (the seller
 *   engine's), which a call that finds nothing paid waits for
 */
function createServeEngine({ seller, store, client, upstreamConfig, upstream = null, data = null, now = () => Date.now(), log = () => {},
  batchMs = BATCH_MS, batchBytes = BATCH_BYTES, keepAliveMs = KEEPALIVE_MS, gate = null, crediting = () => null }) {
  const callUpstream = upstream || contractUpstream({ config: upstreamConfig });
  /** The model's output limit as the operator set it (maxOutputTokens), else the whole-output allowance (review M2). */
  const modelOutUnits = () => {
    let c = null;
    try { c = upstreamConfig ? upstreamConfig() : null; } catch { c = null; }
    const v = c && c.maxOutputTokens;
    return Number.isInteger(v) && v > 0 && v <= 10_000_000 ? v : UNDECLARED_OUT_UNITS;
  };
  const chans = new Map();
  const limits = new Map();
  /** Per contract, the satoshis held by calls in flight (reserve-then-settle). */
  const inflight = new Map();

  /** The terms agreed at accept (Task 8 ruling: never the live listing), with the agent's upstream. */
  function contractTerms(rec) {
    const t = rec.terms;
    const up = upstreamConfig && upstreamConfig();
    if (!t || !up || !up.endpointUrl) return null;
    return { ...t, tokenizer: t.tokenizer || FALLBACK_TOKENIZER, upstreamUrl: up.endpointUrl };
  }

  /** The contract's keys and windows, from the store once per process; a restart treats every reserved seq as seen. */
  function chan(nonce, rec) {
    let ch = chans.get(nonce);
    if (ch) return ch;
    const kContract = store.key(nonce, 'kContract');
    const sk = store.key(nonce, 'sellerSigSk');
    if (!kContract || !sk || typeof rec.buyerSigPk !== 'string') return null;
    const ceil = (rec.ceilings && rec.ceilings[nonce]) || {};
    const window = ceil.b2s > 0
      ? ReplayWindow.from({ size: WINDOW, top: ceil.b2s - 1, bits: 'f'.repeat(WINDOW / 4) })
      : new ReplayWindow(WINDOW);
    ch = { kContract, keys: deriveDirectionKeys(kContract), sk, buyerPub: Buffer.from(rec.buyerSigPk, 'hex'), window,
      sendSeq: ceil.s2b || 0, opened: rec.opened === true };
    chans.set(nonce, ch);
    return ch;
  }

  /** The next sequence the seller accepts from the buyer: the resync floor. */
  const floorOf = (ch) => ch.window.toJSON().top + 1;

  /** Seal and write answer frames; the seller confirms its key until it has opened a buyer frame (M3). */
  function writer(nonce, ch, res) {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    let lastWrite = Date.now();
    const keepAlive = setInterval(() => {
      if (Date.now() - lastWrite >= keepAliveMs && !res.destroyed) {
        res.write('{}\n');
        lastWrite = Date.now();
      }
    }, Math.max(5, Math.floor(keepAliveMs / 2)));
    if (typeof keepAlive.unref === 'function') keepAlive.unref();
    /** The exact plaintext bytes `seal` would send for `msg` now (1F: a receipt is hashed before it is sent). */
    const bytesOf = (msg) => {
      const body = ch.opened ? msg : { ...msg, kc: Buffer.from(keyConfirm(ch.kContract, nonce, 'seller')).toString('hex') };
      return Buffer.from(JSON.stringify(body), 'utf8');
    };
    const sealBytes = (requestId, plaintext) => {
      lastWrite = Date.now();
      const seq = ch.sendSeq;
      ch.sendSeq += 1;
      store.reserve(nonce, nonce, 's2b', seq);
      const f = sealFrame({ key: ch.keys.s2b, signSecret: ch.sk, header: { channel: nonce, dir: 's2b', seq, requestId }, plaintext });
      res.write(`${encodeFrame(f)}\n`);
    };
    const seal = (requestId, msg) => sealBytes(requestId, bytesOf(msg));
    const finish = (outcome) => {
      clearInterval(keepAlive);
      if (!res.writableEnded) res.end(`${JSON.stringify({ o: outcome })}\n`);
    };
    return {
      /** Fix round 1 (I2): the buyer has gone (the relay closed the seller's connection) or the answer has ended. */
      gone: () => Boolean(res.destroyed || res.writableEnded),
      seal,
      bytesOf,
      sealBytes,
      finish,
      refuse(requestId, status, reason, extra = {}) {
        seal(requestId, { reqId: requestId, status, reason, ...extra });
        finish(reason === 'checkpoint_required' ? 'checkpoint_required' : OUTCOME_OF(status));
      },
    };
  }

  async function serveInner(nonce, bodyText, res, out) {
    const rec = store.get(nonce);
    const ch = chans.get(nonce);
    const lines = String(bodyText).split('\n').filter((l) => l !== '');
    let frames;
    try {
      frames = lines.map((l) => decodeFrame(l));
    } catch {
      return out.refuse(crypto.randomBytes(8).toString('hex'), 400, 'bad_frame');
    }
    if (frames.length === 0) return out.refuse(crypto.randomBytes(8).toString('hex'), 400, 'bad_frame');
    const reqId = frames[0].header.requestId;
    if (frames.some((f) => f.header.channel !== nonce || f.header.dir !== 'b2s')) return out.refuse(reqId, 400, 'wrong_channel');
    if (frames.some((f) => f.header.requestId !== reqId)) return out.refuse(reqId, 400, 'incomplete_request');

    // 1. Open each against a copy of the window; only a frame that opens reserves its seq and counts as seen.
    const opened = [];
    for (const f of frames) {
      try {
        const scratch = ReplayWindow.from(ch.window.toJSON());
        opened.push(openFrame(f, { key: ch.keys.b2s, senderPub: ch.buyerPub, window: scratch, expect: { channel: nonce, dir: 'b2s' } }));
      } catch (e) {
        if (e && e.code === 'SEAL_REPLAY') return out.refuse(reqId, 409, 'replay', { resync: { floor: floorOf(ch) } });
        return out.refuse(reqId, 400, 'bad_frame');
      }
    }
    const seqs = opened.map((o) => o.header.seq);
    if (new Set(seqs).size !== seqs.length) return out.refuse(reqId, 409, 'replay', { resync: { floor: floorOf(ch) } });
    // No await since the trial opens, and duplicates are refused above: each seq is new to the window here.
    for (const s of seqs) {
      store.reserve(nonce, nonce, 'b2s', s);
      ch.window.accept(s);
    }

    // 2. Reassemble (C5).
    let parts;
    try {
      parts = opened.map((o) => ({ commit: o.header.commit, msg: JSON.parse(Buffer.from(o.plaintext).toString('utf8')) }));
    } catch {
      return out.refuse(reqId, 400, 'bad_frame');
    }
    parts.sort((a, b) => (Number(a.msg.part) || 0) - (Number(b.msg.part) || 0));
    const whole = parts.every((p, i) => p.msg && p.msg.reqId === reqId && p.msg.part === i && p.msg.last === (i === parts.length - 1)
      && (i > 0 || typeof p.msg.path === 'string') && typeof p.msg.chunk === 'string');
    if (!whole) return out.refuse(reqId, 400, 'incomplete_request');
    const head = parts[0].msg;
    const reqCommit = parts[0].commit;
    if (!ch.opened) {
      if (head.kc !== Buffer.from(keyConfirm(ch.kContract, nonce, 'buyer')).toString('hex')) return out.refuse(reqId, 400, 'key_confirm');
      ch.opened = true;
      store.update(nonce, (r) => { r.opened = true; });
      // On disk now, once per contract: a seller that forgot it after a crash would demand keyConfirm from a buyer that
      // has rightly stopped sending it (the batched flush is 10 s away).
      store.flush();
    }

    // 3. Control paths, or content, which only an active contract serves.
    if (head.path.startsWith('/j41/')) {
      if (!CONTROL_STATES.includes(rec.state)) return out.refuse(reqId, 409, `contract_${rec.state}`);
      return control({ nonce, rec, ch, out, reqId, reqCommit, path: head.path, bodyText: parts.map((p) => p.msg.chunk).join('') });
    }
    if (rec.state !== 'active') return out.refuse(reqId, 409, `contract_${rec.state}`);
    // Wiring fix wave (3): sealed like any refusal, so the buyer knows it from the seller and counts no lost answer.
    if (gate && gate.closed()) return out.refuse(reqId, 503, 'seller_stopping', { retryAfter: RETRY_AFTER_S });
    // 2B Task 3: a data contract is answered by the data handler, on its one content path; a model one as before.
    const isData = rec.kind === 'data';
    if (isData && (String(head.method || 'POST').toUpperCase() !== 'POST' || head.path !== DATA_QUERY_PATH)) {
      return out.refuse(reqId, 404, 'unknown_path');
    }
    const terms = isData ? (data ? data.terms(rec) : null) : contractTerms(rec);
    if (!terms) return out.refuse(reqId, 503, isData ? 'dataset_unavailable' : 'upstream_unavailable');
    const bodyIn = parts.map((p) => p.msg.chunk).join('');
    const messages = isData ? [] : requestMessages(bodyIn);
    const metered = rec.mode !== 'pass';

    // 4. The ledger: the balance less what calls in flight hold, then the checkpoint bound (C4); this call's own
    //    worst case is held from here, with no await before it, until it settles (reserve-then-settle).
    const unitPriceSats = toSats(String(terms.unitPrice));
    const balance = () => {
      const r = store.get(nonce);
      const L = r.ledger || {};
      const deposits = BigInt(L.creditedSats || '0') + BigInt(L.carriedSats || '0');
      const held = inflight.get(nonce) || 0n;
      const free = deposits - BigInt(L.cumPriceSats || '0') - held;
      const waiting = Array.isArray(r.unconfirmed) && r.unconfirmed.length > 0; // a payment the seller's node has not confirmed
      // Fix round 1 (M3): a query's price is known before it runs, so one the balance cannot pay is refused like an empty
      // balance; nothing is overdrawn. A pass is paid once, so only the payment for it is waited for.
      const unpaid = metered ? free <= 0n || (isData && free < unitPriceSats) : waiting && deposits === 0n;
      return { L, deposits, held, unpaid, waiting };
    };
    // Wiring fix wave (R3): the contract is active before its payment has been checked, so the first call after a purchase
    // can come in meanwhile. It waits for that check (a bounded request); one between two checks is told to call again.
    let bal = balance();
    if (bal.unpaid && crediting(nonce)) {
      await crediting(nonce);
      const state = store.get(nonce).state;
      if (state !== 'active') return out.refuse(reqId, 409, `contract_${state}`);
      bal = balance();
    }
    const { L, deposits, held, unpaid, waiting } = bal;
    const t = now();
    if (unpaid && waiting) return out.refuse(reqId, 503, 'payment_unconfirmed', { retryAfter: PAYMENT_RETRY_S });
    if (unpaid) {
      // I4: a checkpoint proposal at the seller's totals; once the buyer countersigns, the statement goes to Junction41.
      afterCheckpoint(nonce);
      return out.refuse(reqId, 402, 'no_credit', { checkpoint: proposal(nonce, rec, ch) });
    }
    const u = L.uncheckpointed || { calls: 0, priceSats: '0', since: null };
    if (u.calls >= CHECKPOINT_CALLS || (u.since !== null && u.since !== undefined && t - u.since >= CHECKPOINT_MS)
      || (metered && deposits > 0n && BigInt(u.priceSats || '0') * 10n >= deposits)) {
      return out.refuse(reqId, 409, 'checkpoint_required');
    }
    // A query is one unit, known before it runs: its reserve is one unit price.
    const reserve = !metered ? 0n
      : isData ? unitPriceSats
        : BigInt(countUnits(terms.tokenizer, messages, '').unitsIn + declaredOutUnits(bodyIn, modelOutUnits())) * unitPriceSats;
    inflight.set(nonce, held + reserve);
    try {
      if (isData) return await admitAndQuery({ nonce, rec, terms, out, reqId, reqCommit, bodyIn, metered, unitPriceSats, t });
      return await admitAndCall({ nonce, rec, terms, out, reqId, reqCommit, head, bodyIn, messages, metered, unitPriceSats, t });
    } finally {
      const left = (inflight.get(nonce) || 0n) - reserve;
      if (left > 0n) inflight.set(nonce, left); else inflight.delete(nonce);
    }
  }

  /**
   * Wiring fix wave (3): a change of the ledger that the buyer is about to hold signed: on disk before it is sent, so a
   * seller killed at any point comes back level with the buyer or ahead of it, never behind (receipt_backwards). A write
   * that fails undoes the change and throws: nothing is signed and nothing is charged.
   */
  function commitLedger(nonce, fn) {
    let before;
    store.update(nonce, (r) => { before = structuredClone(r.ledger); fn(r); });
    try {
      store.save(nonce);
    } catch (e) {
      store.update(nonce, (r) => { r.ledger = before; });
      throw e;
    }
  }

  const nowSec = () => Math.floor(now() / 1000);
  const signText = (ch, text) => Buffer.from(ed25519.sign(Buffer.from(text, 'utf8'), ch.sk)).toString('hex');
  const depositsOf = (L) => BigInt(L.creditedSats || '0') + BigInt(L.carriedSats || '0');
  const totalsOf = (L) => ({ units: L.cumUnits || 0, priceSats: BigInt(L.cumPriceSats || '0') });

  /** The seller's checkpoint proposal at its own totals, the next seq, Final:0. */
  function proposal(nonce, rec, ch) {
    const L = rec.ledger || {};
    const t = totalsOf(L);
    const text = buildContractCheckpointText({ nonce, seq: ((L.checkpoint && L.checkpoint.seq) || 0) + 1, units: t.units,
      price: fromSats(t.priceSats), final: false, ts: nowSec() });
    return { text, sellerSig: signText(ch, text) };
  }

  /** J41-CONTRACT-STATEMENT of the seller's totals, signed with its per-contract key. */
  function statement(nonce, rec, ch) {
    const L = rec.ledger || {};
    const t = totalsOf(L);
    const dep = depositsOf(L);
    const text = buildContractStatementText({ nonce, units: t.units, price: fromSats(t.priceSats),
      balance: fromSats(dep > t.priceSats ? dep - t.priceSats : 0n), ts: nowSec() });
    return { text, sig: signText(ch, text) };
  }

  /**
   * I4: at zero balance, once a co-signed checkpoint stands at the seller's totals, post the statement once for those
   * totals (Junction41 suspends for credit only against such a checkpoint).
   */
  async function afterCheckpoint(nonce) {
    const rec = store.get(nonce);
    const ch = chans.get(nonce);
    if (!rec || !ch || rec.mode === 'pass') return;
    const L = rec.ledger || {};
    const t = totalsOf(L);
    const cp = L.checkpoint;
    if (depositsOf(L) > t.priceSats || !cp || cp.units !== t.units || toSats(cp.price) !== t.priceSats) return;
    if (L.statementFor === String(t.priceSats)) return;
    store.update(nonce, (r) => { r.ledger.statementFor = String(t.priceSats); });
    try {
      await client.postContractStatement(rec.id, statement(nonce, rec, ch));
    } catch (e) {
      store.update(nonce, (r) => { delete r.ledger.statementFor; });
      log(`contract ${nonce.slice(0, 12)}… statement not posted: ${String((e && e.message) || e).slice(0, 200)}`);
    }
  }

  async function postCheckpoint(nonce, rec, body) {
    try {
      await client.postContractCheckpoint(rec.id, body);
    } catch (e) {
      // Review M3: one Junction41 already holds (the buyer posted it first) has landed.
      if (!(e && e.code === 'CONTRACT_SEQ')) {
        log(`contract ${nonce.slice(0, 12)}… checkpoint ${body.text.split('|')[3]} not posted: ${String((e && e.message) || e).slice(0, 200)}`);
        return;
      }
    }
    await afterCheckpoint(nonce);
  }

  function verifyBuyer(rec, text, sigHex) {
    if (typeof sigHex !== 'string' || !/^[0-9a-f]{128}$/.test(sigHex)) return false;
    try {
      return verifyEd25519(Buffer.from(sigHex, 'hex'), Buffer.from(text, 'utf8'), Buffer.from(rec.buyerSigPk, 'hex'));
    } catch {
      return false;
    }
  }

  /** /j41/checkpoint, /j41/statement and /j41/resync (C4, I4, I5); the answer is one sealed frame, no receipt. */
  async function control({ nonce, rec, ch, out, reqId, reqCommit, path, bodyText }) {
    let payload;
    try {
      payload = JSON.parse(bodyText);
    } catch {
      return out.refuse(reqId, 400, 'bad_control');
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return out.refuse(reqId, 400, 'bad_control');
    const answer = (obj) => {
      out.seal(reqId, { reqId, reqCommit, part: 0, last: true, status: 200, headers: { 'content-type': 'application/json' }, chunk: JSON.stringify(obj) });
      out.finish('ok');
    };
    const L = rec.ledger || {};

    if (path === '/j41/statement') return answer(statement(nonce, rec, ch));

    if (path === '/j41/checkpoint') {
      const last = L.checkpoint || { seq: 0 };
      const t = totalsOf(L);
      const mine = { units: t.units, price: fromSats(t.priceSats), seq: last.seq };
      const m = typeof payload.text === 'string' ? CHECKPOINT_RE.exec(payload.text) : null;
      if (!m || m[1] !== nonce) return out.refuse(reqId, 409, 'checkpoint_mismatch', { seller: mine });
      const seq = Number(m[2]);
      const final = m[5] === '1';
      const ts = Number(m[6]);
      const expected = buildContractCheckpointText({ nonce, seq, units: mine.units, price: mine.price, final, ts });
      if (payload.text !== expected || seq <= last.seq) return out.refuse(reqId, 409, 'checkpoint_mismatch', { seller: mine });
      if (Math.abs(nowSec() - ts) > TS_SKEW_S) return out.refuse(reqId, 409, 'checkpoint_stale');
      if (!verifyBuyer(rec, payload.text, payload.buyerSig)) return out.refuse(reqId, 400, 'bad_signature');
      if (final && rec.state !== 'ended') return out.refuse(reqId, 409, 'not_ended');
      const sellerSig = signText(ch, payload.text);
      commitLedger(nonce, (r) => {
        r.ledger.checkpoint = { seq, units: mine.units, price: mine.price, final, text: payload.text, buyerSig: payload.buyerSig, sellerSig };
        r.ledger.uncheckpointed = { calls: 0, priceSats: '0', since: null };
      });
      const posting = postCheckpoint(nonce, rec, { text: payload.text, buyerSig: payload.buyerSig, sellerSig });
      if (final) await posting; // C4: a Final:1 checkpoint goes to Junction41 at once
      return answer({ text: payload.text, sellerSig });
    }

    if (path === '/j41/resync') {
      let receipt;
      try {
        const f = decodeFrame(String(payload.frame));
        if (f.header.channel !== nonce || f.header.dir !== 's2b') throw new Error('not this contract\'s seller frame');
        const pt = Buffer.from(String(payload.plaintext), 'base64');
        verifyFrank(f, Buffer.from(rec.sellerSigPk, 'hex'), new Uint8Array(Buffer.from(String(payload.kf), 'hex')), new Uint8Array(pt));
        receipt = JSON.parse(pt.toString('utf8')).receipt;
        if (!receipt || !Number.isInteger(receipt.cumUnits) || receipt.cumUnits < 0 || typeof receipt.cumPrice !== 'string' || !DECIMAL.test(receipt.cumPrice)
          || !Number.isInteger(receipt.calls) || receipt.calls < 1) {
          throw new Error('not a receipt');
        }
        receipt = { ...receipt, hash: crypto.createHash('sha256').update(pt).digest('hex') };
      } catch {
        return out.refuse(reqId, 400, 'bad_receipt');
      }
      // I5: the seller's own signed receipt restores what a crash lost; it never lowers the totals (an old receipt).
      commitLedger(nonce, (r) => {
        const l = r.ledger;
        const units = l.cumUnits || 0;
        const price = BigInt(l.cumPriceSats || '0');
        const calls = l.calls || 0;
        const p = toSats(receipt.cumPrice);
        if (receipt.calls > calls && receipt.cumUnits >= units && p >= price) {
          // 1F: a receipt ahead on all three restores them with the chain head, so the next receipt follows it.
          Object.assign(l, { cumUnits: receipt.cumUnits, cumPriceSats: p.toString(), calls: receipt.calls, lastReceiptHash: receipt.hash });
        } else if (receipt.cumUnits > units || p > price || receipt.calls > calls) {
          // 1F review C1: a receipt from another fork (a crash, then calls served before this resync) is ahead on
          // some and behind on others. The totals and the count still take the higher of each (I5), and the chain
          // head is cleared: the next receipt links to no earlier one, so no receipt this seller signed can be paired
          // with it into a contradiction.
          Object.assign(l, {
            cumUnits: Math.max(units, receipt.cumUnits), cumPriceSats: (p > price ? p : price).toString(),
            calls: Math.max(calls, receipt.calls), lastReceiptHash: null,
          });
        }
      });
      const t = totalsOf(store.get(nonce).ledger);
      const dep = depositsOf(store.get(nonce).ledger);
      return answer({ floor: floorOf(ch), cumUnits: t.units, cumPrice: fromSats(t.priceSats), balance: fromSats(dep - t.priceSats) });
    }

    return out.refuse(reqId, 404, 'unknown_control');
  }

  /** The contract's own limits, its pass cap restored from the ledger for today. */
  function limitsFor(nonce, rec, terms) {
    let lim = limits.get(nonce);
    if (!lim) {
      const d = (rec.ledger && rec.ledger.daily) || {};
      const usedToday = d.day === Math.floor(now() / DAY_MS) ? d.units : 0;
      lim = admission.perContractLimits({ mode: rec.mode, fairUse: terms.fairUse }, { now, usedToday });
      limits.set(nonce, lim);
    }
    return lim;
  }

  async function admitAndCall({ nonce, rec, terms, out, reqId, reqCommit, head, bodyIn, messages, metered, unitPriceSats, t }) {
    // 5. Admission: the contract's own limits, then its upstream's pool (Task 7).
    const lim = limitsFor(nonce, rec, terms);
    const mine = lim.admit();
    if (!mine.ok) return out.refuse(reqId, 429, mine.reason, { retryAfter: mine.retryAfterSec });
    const cap = terms.capacity && Number.isInteger(terms.capacity.maxConcurrent) ? { maxConcurrent: terms.capacity.maxConcurrent } : {};
    const admitted = admission.poolFor(terms.upstreamUrl, cap).admit(`contract:${nonce}`, rec.buyer);
    const slot = admitted instanceof Promise ? await admitted : admitted;
    if (typeof slot !== 'function') {
      mine.done();
      return out.refuse(reqId, 429, 'busy', { retryAfter: slot.retryAfterSec });
    }

    // 6. The upstream call, its answer sealed in batches as it arrives. Nothing is charged unless it answers below 400.
    let status = 0;
    let headersOut = {};
    let part = 0;
    let buf = '';
    let text = '';
    let timer = null;
    const emit = (last) => {
      const pcs = pieces(buf);
      buf = '';
      pcs.forEach((chunk, i) => {
        const msg = { reqId, reqCommit, part, last: last && i === pcs.length - 1, chunk };
        if (part === 0) Object.assign(msg, { status, headers: headersOut });
        out.seal(reqId, msg);
        part += 1;
      });
    };
    try {
      const answer = await callUpstream({ method: head.method || 'POST', path: head.path, headers: head.headers || {},
        body: Buffer.from(bodyIn, 'utf8'), upstreamUrl: terms.upstreamUrl });
      status = answer.status;
      headersOut = { 'content-type': (answer.headers && answer.headers['content-type']) || 'application/json' };
      if (Buffer.isBuffer(answer.body) || typeof answer.body === 'string' || !answer.body) {
        text = Buffer.isBuffer(answer.body) ? answer.body.toString('utf8') : String(answer.body || '');
        buf = text;
      } else {
        const dec = new TextDecoder('utf-8');
        for await (const chunk of answer.body) {
          const piece = dec.decode(chunk, { stream: true });
          text += piece;
          buf += piece;
          if (Buffer.byteLength(buf, 'utf8') >= batchBytes) {
            clearTimeout(timer);
            timer = null;
            emit(false);
          } else if (!timer && buf) {
            timer = setTimeout(() => { timer = null; if (buf) emit(false); }, batchMs);
          }
        }
        const rest = dec.decode();
        text += rest;
        buf += rest;
      }
    } catch (e) {
      clearTimeout(timer);
      log(`contract ${nonce.slice(0, 12)}… upstream failed: ${String((e && e.message) || e).slice(0, 200)}`);
      if (part === 0) return out.refuse(reqId, 503, 'upstream_unavailable');
      // Part of the answer went out: it ends here, short, and is charged for what was sent.
      buf = '';
    } finally {
      clearTimeout(timer);
      slot();
      mine.done();
    }
    emit(true);

    // 7. Settle, then the receipt in its own content-free frame (I6), then the outcome.
    const charged = status < 400;
    const { unitsIn, unitsOut } = charged ? countUnits(terms.tokenizer, messages, responseText(text)) : { unitsIn: 0, unitsOut: 0 };
    const units = unitsIn + unitsOut;
    const price = metered ? BigInt(units) * unitPriceSats : 0n;
    const receiptBytes = settle({ nonce, out, reqId, reqCommit, unitsIn, unitsOut, price, t });
    lim.charge(units);
    out.sealBytes(reqId, receiptBytes);
    out.finish(OUTCOME_OF(status));
  }

  /**
   * The ledger moves by one call, and the receipt's bytes are fixed in the same write. A data receipt is the model
   * receipt with resultHash (the sha256 of the exact answer bytes) last; a model receipt has no resultHash.
   */
  function settle({ nonce, out, reqId, reqCommit, unitsIn, unitsOut, price, t, resultHash = null }) {
    const units = unitsIn + unitsOut;
    const day = Math.floor(now() / DAY_MS);
    let receiptBytes;
    commitLedger(nonce, (r) => {
      const l = r.ledger;
      l.cumUnits = (l.cumUnits || 0) + units;
      l.cumPriceSats = (BigInt(l.cumPriceSats || '0') + price).toString();
      l.calls = (l.calls || 0) + 1;
      const uc = l.uncheckpointed || { calls: 0, priceSats: '0', since: null };
      l.uncheckpointed = { calls: uc.calls + 1, priceSats: (BigInt(uc.priceSats || '0') + price).toString(), since: uc.since ?? t };
      l.daily = { day, units: (l.daily && l.daily.day === day ? l.daily.units : 0) + units };
      const dep = BigInt(l.creditedSats || '0') + BigInt(l.carriedSats || '0');
      // 1F: the receipt names the one before it and counts calls. Its bytes are fixed here, in the same write as the
      // totals and the hash, so a crash can never leave a sent receipt whose chain disagrees with the ledger.
      const totals = { cumUnits: l.cumUnits, cumPrice: fromSats(BigInt(l.cumPriceSats)), balance: fromSats(dep - BigInt(l.cumPriceSats)) };
      const receipt = { unitsIn, unitsOut, price: fromSats(price), ...totals, calls: l.calls, prev: l.lastReceiptHash || ZERO_HASH };
      receiptBytes = out.bytesOf({ reqId, reqCommit, receipt: resultHash === null ? receipt : { ...receipt, resultHash } });
      l.lastReceiptHash = crypto.createHash('sha256').update(receiptBytes).digest('hex');
    });
    return receiptBytes;
  }

  /**
   * 2B Task 3: one query on a data contract. Admission is the contract's own limits (a pass holds one unit of its daily
   * cap while the query runs, so concurrent queries never pass it), then the dataset's pool; the handler then reads the
   * file through the dispatcher's scan gate. Its answer is sealed like a model answer (part 0 with status and headers),
   * then the receipt: one unit when the status is below 400, else nothing charged. A busy gate, or a dataset that cannot
   * be read (the file, or the handler failing), is a content-free refusal (503 dataset_busy, 503 dataset_unavailable),
   * not a call. No idempotency key: a repeat is a new query and a new charge.
   * Fix round 1: the contract's hold (its cap unit and concurrency slot) is released on every path, a throw included
   * (I1); a buyer gone after the gate wait or before the settle is not charged and the receipt chain does not move (I2).
   */
  async function admitAndQuery({ nonce, rec, terms, out, reqId, reqCommit, bodyIn, metered, unitPriceSats, t }) {
    const lim = limitsFor(nonce, rec, terms);
    const mine = lim.admit(1);
    if (!mine.ok) return out.refuse(reqId, 429, mine.reason, { retryAfter: mine.retryAfterSec });
    const cap = terms.capacity && Number.isInteger(terms.capacity.maxConcurrent) ? { maxConcurrent: terms.capacity.maxConcurrent } : {};
    const admitted = admission.dataPoolFor(seller, rec.datasetId, cap).admit(`contract:${nonce}`, rec.buyer);
    const slot = admitted instanceof Promise ? await admitted : admitted;
    if (typeof slot !== 'function') {
      mine.done();
      return out.refuse(reqId, 429, 'busy', { retryAfter: slot.retryAfterSec });
    }
    let a = null;
    try {
      a = await data.answer(rec, bodyIn, { gone: out.gone });
    } catch (e) {
      log(`contract ${nonce.slice(0, 12)}… query failed: ${String((e && e.message) || e).slice(0, 200)}`);
    } finally {
      slot();
    }
    let receiptBytes;
    try {
      if (a && a.busy) return out.refuse(reqId, 503, 'dataset_busy', { retryAfter: a.retryAfter });
      if (a && a.gone) return out.finish('error');
      // {unavailable} (a file that cannot be read) has no status: it and a handler that failed are one refusal (M5).
      if (!a || !Number.isInteger(a.status) || !Buffer.isBuffer(a.bytes)) return out.refuse(reqId, 503, 'dataset_unavailable');
      const pcs = pieces(a.bytes.toString('utf8'));
      pcs.forEach((chunk, i) => {
        const msg = { reqId, reqCommit, part: i, last: i === pcs.length - 1, chunk };
        if (i === 0) Object.assign(msg, { status: a.status, headers: { 'content-type': 'application/json' } });
        out.seal(reqId, msg);
      });
      // The buyer may have gone while the answer was read or sent: nothing is charged and the chain stays where it is.
      if (out.gone()) return out.finish('error');
      const charged = a.status < 400;
      const unitsIn = charged ? 1 : 0;
      const price = metered && charged ? unitPriceSats : 0n;
      const resultHash = crypto.createHash('sha256').update(a.bytes).digest('hex');
      receiptBytes = settle({ nonce, out, reqId, reqCommit, unitsIn, unitsOut: 0, price, t, resultHash });
      lim.charge(unitsIn);
    } finally {
      mine.done();
    }
    out.sealBytes(reqId, receiptBytes);
    out.finish(OUTCOME_OF(a.status));
  }

  async function serve(nonce, bodyText, res) {
    const rec = store.get(nonce);
    const ch = rec && rec.role === 'seller' ? chan(nonce, rec) : null;
    if (!ch) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'No such contract' }));
      return;
    }
    const out = writer(nonce, ch, res);
    const leave = gate ? gate.enter({ always: true }) : () => {};
    try {
      await serveInner(nonce, bodyText, res, out);
    } catch (e) {
      log(`contract ${nonce.slice(0, 12)}… serve failed: ${String((e && e.message) || e).slice(0, 200)}`);
      out.finish('error');
    } finally {
      leave();
    }
  }

  return { serve };
}

module.exports = {
  pieces, responseText, requestMessages, CHUNK_JSON_MAX, createServeEngine, handleContractPost, lookupAcrossRuntimes, contractUpstream, CONTRACT_BODY_LIMIT, OUTCOME_OF, fromSats, CHECKPOINT_CALLS, CHECKPOINT_MS };
