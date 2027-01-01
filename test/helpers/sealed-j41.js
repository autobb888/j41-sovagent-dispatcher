'use strict';
/**
 * Junction41 for sealed hires, over loopback: the routes of the backend's task 3 (report-t3.md there; src/api/routes/sealed-hires.ts
 * and sealed-files.ts), with the same checks in the same order, codes, limits and answers. A session's cookie is the i-address.
 *
 * It can lie. `lie.page(entries, { jobId, by, after })` gives the entries of a page as Junction41 would like them; `lie.meta` the
 * numbers beside them; `lie.answer({ method, path, by, stage })` ends a request before ('before') or after ('after') it counted:
 * 'cut' closes the connection, { status, code, message, retryAfter } or { status, data } answers so; `lie.bytes(buffer, { stored })` changes what a file has.
 * `lie.view(view, { by })` changes what it shows of a job, `lie.shown(list, { by, job })` the lines that were shown in its dispute.
 */
const crypto = require('node:crypto');
const http = require('node:http');
const bs58check = require('bs58check').default || require('bs58check');
const { checkFrameSignature, hireFrameHash, jobRef, parseHireFrame, parseHireLine } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');

const { createBountyRoutes } = require('./sealed-j41-bounties');
const { createBuyerRoutes } = require('./sealed-j41-buyer');
const { createSales } = require('./sealed-j41-sales');
const { createShownRoutes } = require('./sealed-j41-shown');
const { createSteps } = require('./sealed-j41-steps');
const work = require('./promised-work');
const { READS } = require('../../src/app-id');

const FRAME_MAX = 32_768;
/** Junction41's own address, for its fee. */
const FEES_TO = bs58check.encode(Buffer.concat([Buffer.from([60]), Buffer.alloc(20, 5)]));
const PART = 8_388_608;
const FILE_MAX = 104_883_224;
const OPEN_FILES = 50;
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const KEYS_LOST = /^J41-KEYS-LOST\|v:2\|([0-9a-f]{64})\|Ts:(0|[1-9]\d{0,14})$/;
const OVER = ['completed', 'cancelled', 'resolved', 'resolved_rejected', 'defaulted', 'attach_failed', 'failed'];

class No extends Error {
  constructor(status, code, retryAfter, words = 'no') { super(code); Object.assign(this, { status, code, retryAfter, words }); }
}

/** @param {{now?: () => number, checkSigned?: Function, perHire?: number, inAll?: number, reads?: number, framesMax?: number}} [o] */
async function createSealedJ41({ now = Date.now, checkSigned = async () => true, perHire = 60, inAll = 300, reads = 120, framesMax = 100 * 1024 * 1024 } = {}) {
  const jobs = new Map();
  const hits = [];
  const seen = []; // everything that a request held, for the search for markers
  const lie = {};
  const minutes = new Map();
  const programs = new Map(); // what a seller's program reads, where it is another than this one; null: it never said
  const readsOf = (who) => (programs.has(who) ? programs.get(who) : READS);
  const goneKeys = new Set(); // ids of keys that a seller's program doesn't have any more: what is sealed for one of them is refused
  const isForGoneKey = ({ packet }) => goneKeys.has(JSON.parse(packet).h.intakeKey);
  const at = () => new Date(now()).toISOString();

  const within = (key, max) => {
    const since = now() - 60_000;
    const times = (minutes.get(key) ?? []).filter((t) => t > since);
    minutes.set(key, times);
    if (times.length >= max) return false;
    times.push(now());
    return true;
  };

  function partyJob(id, who) {
    const job = jobs.get(id);
    if (!job) throw new No(404, 'NOT_FOUND');
    if (who !== job.buyer && who !== job.seller) throw new No(403, 'FORBIDDEN');
    return job;
  }
  const add = (job, entry) => { job.entries.push({ no: ++job.last, at: at(), ...entry }); return job.last; };

  const shown = createShownRoutes({ No, add, now, lie });
  const steps = createSteps({ No, add, now, checkSigned, shownOf: shown.view });
  const histories = new Map(); // of identities that changed; the others have the one that is in `identities`
  const buyers = createBuyerRoutes({ No, add, now, checkSigned, identities: steps.identities, histories });
  const sales = createSales({ No, now, checkSigned, takeFrame: (...a) => takeFrame(...a) });
  const bounties = createBountyRoutes({ No, now, checkSigned, identities: steps.identities, readsOf, isForGoneKey, jobs, addJob: (o) => api.addJob(o) });

  /** takeFrame of the backend. */
  function takeFrame(job, who, wire, hash, h) {
    const mine = job.entries.filter((e) => e.header && e.by === who && e.header.device === h.device);
    const seq = (n) => mine.find((e) => e.header.seq === n);
    const missing = () => {
      if (h.seq === 0 || seq(h.seq - 1)) return null;
      const below = Math.max(-1, ...mine.map((e) => e.header.seq).filter((n) => n < h.seq));
      return { from: below + 1, to: h.seq - 1 };
    };
    const same = seq(h.seq);
    if (same) {
      if (same.hash !== hash) throw new No(409, 'FRAME_NUMBER_TAKEN');
      return { status: 200, no: same.no, missing: missing() };
    }
    const [before, after] = [seq(h.seq - 1), seq(h.seq + 1)];
    if ((before && before.hash !== h.prev) || (after && after.header.prev !== hash)) throw new No(409, 'FRAME_NUMBER_TAKEN');
    if (h.kind === 'review_note' && job.entries.some((e) => e.header?.kind === 'review_note')) throw new No(409, 'NOTE_EXISTS');
    if (job.entries.filter((e) => e.by === who && e.frame).reduce((n, e) => n + e.frame.length, 0) + wire.length > framesMax) throw new No(409, 'FRAMES_FULL');
    const no = add(job, { by: who, frame: wire, hash, header: h });
    return { status: 201, no, missing: missing() };
  }

  const fileView = (f) => ({
    stored: f.stored, bytes: f.bytes, sha256: f.sha256, by: f.by, at: f.at, complete: f.complete, partBytes: PART, parts: Math.ceil(f.bytes / PART), have: [...f.parts.keys()].sort((a, b) => a - b),
  });
  /** Until when the buyer can complain: a day, or the time of a rental. */
  const windowOf = (job) => job.reviewWindowExpiresAt ?? (job.deliveredAt && ['delivered', 'disputed', 'defaulted'].includes(job.status) ? new Date(Date.parse(job.deliveredAt) + (job.leaseHours ?? 24) * 3_600_000).toISOString() : null);
  const view = (job, isWhole, by) => {
    const { line } = job;
    const is = {
      id: job.id, jobHash: job.ref, status: job.status, buyerVerusId: job.buyer, sellerVerusId: job.seller, bountyId: job.bountyId ?? null, ...(job.runBy && { runBy: job.runBy }), ...(job.terms && { terms: job.terms }), description: '', declined: job.declined ? { ...job.declined, message: `The seller said no: ${job.declined.reason}.`, note: null } : null,
      reviewWindowExpiresAt: windowOf(job), textsRemovedAt: job.removedAt ?? null, timestamps: { created: job.at, delivered: job.deliveredAt ?? null },
      ...(line && {
        serviceId: 'service-1', serviceType: job.sale ? 'dataset' : job.serviceType, ...(job.leaseHours && { leaseHours: job.leaseHours }), datasetTerms: null, sale: job.sale ?? null, amount: job.amount, currency: job.currency, deadline: line.deadline === null ? null : new Date(line.deadline * 1000).toISOString(),
        ...(job.removedAt ? {} : { hire: { text: job.text, signature: job.signature, form: job.form ?? 'signmessage', amount: Number(line.amount) } }), dataTerms: null,
        payment: {
          address: job.accepted ? line.payTo : null, txid: job.txid ?? (job.paid ? 'f'.repeat(64) : null), verified: Boolean(job.paid),
          platformFeeAddress: FEES_TO, feeAmount: Number(line.fee), platformFeeTxid: job.feeTxid ?? null,
          ...(api.saysPayBy && { payBy: job.status === 'accepted' && !job.paid && !job.txid ? job.payBy : null }), // a Junction41 from before doesn't say it
        },
        ...(job.signedSteps ? { signedSteps: true } : {}), reworkCost: job.reworkCost ?? null, reworkInvoice: job.reworkInvoice ?? null, session: job.hasNoClock || job.sale || ['gpu-rental', 'api-endpoint'].includes(job.serviceType) ? null : { minutes: 60, ...(job.endsAt && { endsAt: job.endsAt }) },
      }),
      sealed: {
        v: 2, accepted: job.accepted, last: job.last, ...(line && { sovguard: { toBuyer: line.sovguardToBuyer, toSeller: line.sovguardToSeller } }),
        ...(isWhole ? job.removedAt ? { order: null, accept: null, delivery: null } : { order: job.order, accept: job.accept, delivery: job.delivery ?? null } : {}),
      },
    };
    return lie.view?.(structuredClone(is), { by, isWhole }) ?? is;
  };

  async function route(method, url, who, body, headers) {
    const p = url.pathname;
    if (method === 'GET' && p === '/v1/version') return [200, { version: '1.0.0', commit: 'made-up', features: [], ...(api.sealedKinds && { sealedKinds: api.sealedKinds }), hires: { sealedOnly: api.sealedOnly, readableUntil: null } }];
    if (method === 'GET' && p === '/v1/me/jobs') {
      const wanted = (url.searchParams.get('status') ?? '').split(',').filter(Boolean);
      const [limit, offset] = [Math.min(Number(url.searchParams.get('limit') ?? 20), 100), Number(url.searchParams.get('offset') ?? 0)];
      const role = url.searchParams.get('role');
      const mine = [...jobs.values()].filter((j) => (role !== 'seller' && who === j.buyer) || (role !== 'buyer' && who === j.seller));
      const count = (side) => mine.filter((j) => j[side] === who).reduce((n, j) => ({ ...n, [j.status]: (n[j.status] ?? 0) + 1 }), {});
      const data = mine.filter((j) => !wanted.length || wanted.includes(j.status)).slice(offset, offset + limit).map((j) => view(j, false, who));
      return [200, { data, meta: { asBuyer: count('buyer'), asSeller: count('seller') } }];
    }
    const [, agent] = /^\/v1\/agents\/(i\w+)$/.exec(p) ?? [];
    if (method === 'GET' && agent) return [200, { data: { id: agent, ...(readsOf(agent) && { reads: readsOf(agent) }) } }];
    if (method === 'POST' && p === '/v1/jobs') { // a hire: the same line again is the same job (its other checks aren't this stand-in's)
      const { line, signature, v, ...order } = body;
      const ref = jobRef(line);
      const before = [...jobs.values()].find((j) => j.ref === ref);
      if (!before && isForGoneKey(order)) throw new No(409, 'SELLER_KEY_CHANGED');
      if (!before && line.startsWith('J41-JOB|v:3|') && !readsOf(parseHireLine(line).to)?.includes('hire-1')) throw new No(409, 'FORM_NOT_READ');
      const job = before ?? api.addJob({ ref, buyer: who, seller: parseHireLine(line).to, order, text: line, signature });
      return [before ? 200 : 201, { data: { ...view(job, true, who), ...(before ? { existing: true } : {}) } }];
    }
    const [, id, rest = ''] = /^\/v1\/jobs\/([0-9a-f-]{36})(\/.*)?$/.exec(p) ?? [];
    const asked = { method, path: p, query: url.searchParams, rest, job: id && partyJob(id, who), who, body, headers, view: (j, isWhole) => view(j, isWhole, who) };
    const step = await sales.route(asked) ?? shown.route(asked) ?? await steps.route(asked) ?? await buyers.route(asked) ?? await bounties.route(asked);
    if (step) return step;
    if (!id) throw new No(404, 'NOT_FOUND');
    const job = partyJob(id, who);
    const role = who === job.buyer ? 'buyer' : 'seller';
    if (method === 'GET' && rest === '') return [200, { data: view(job, true, who) }];
    if (method === 'POST' && rest === '/decline') { // the seller's no to a hire that they haven't taken, or that nobody has paid
      if (role !== 'seller') throw new No(403, 'FORBIDDEN');
      if (body?.note) throw new No(409, 'SEALED_HIRE_REQUIRED');
      if (!['requested', 'accepted'].includes(job.status)) throw new No(409, 'INVALID_STATUS');
      if (job.status === 'accepted' && (job.paid || job.txid)) throw new No(409, 'PAYMENT_UNDER_WAY');
      Object.assign(job, { status: 'cancelled', declined: { reason: body.reason } });
      return [200, { data: view(job, true, who) }];
    }

    if (method === 'POST' && rest === '/frames') {
      if (!within(`${id} ${who}`, perHire) || !within(who, inAll)) throw new No(429, 'RATE_LIMITED', 60);
      const { frame } = body ?? {};
      if (typeof frame !== 'string' || frame.length > FRAME_MAX || Object.keys(body).length !== 1) throw new No(400, 'VALIDATION_ERROR');
      if (job.removedAt) throw new No(409, 'TEXTS_REMOVED');
      if (!job.accepted) throw new No(409, 'ACCEPT_PENDING');
      let header;
      try {
        const f = parseHireFrame(frame);
        header = f.header;
        if (header.jobRef !== job.ref) throw new No(400, 'HIRE_FRAME_OTHER_HIRE');
        if (header.sender !== role) throw new No(403, 'FORBIDDEN');
        if ((header.kind === 'delivery' && role !== 'seller') || (header.kind === 'review_note' && role !== 'buyer')) throw new No(400, 'FRAME_KIND_NOT_YOURS');
        checkFrameSignature(f, role === 'buyer' ? job.order.buyerSigKey : job.accept.sellerSigKey);
      } catch (e) { throw e instanceof No ? e : new No(400, e.code); }
      if (job.status === 'paused' && header.kind === 'chat') throw new No(409, 'SESSION_PAUSED');
      const hash = hireFrameHash(frame);
      const { status, no, missing } = takeFrame(job, who, frame, hash, header);
      return [status, { data: { no, hash, missing } }];
    }
    if (method === 'GET' && rest === '/frames') {
      if (!within(`GET ${who}`, reads)) throw new No(429, 'RATE_LIMITED', 60);
      const [after, limit] = [Number(url.searchParams.get('after') ?? 0), Math.min(Number(url.searchParams.get('limit') ?? 100), 100)];
      const { last } = job;
      let entries = job.removedAt ? [] : job.entries.filter((e) => e.no > after).slice(0, limit)
        .map((e) => (e.frame ? { no: e.no, by: e.by, at: e.at, frame: e.frame } : { no: e.no, by: e.by, at: e.at, event: e.event, text: e.text, signature: e.signature }));
      if (lie.page) entries = lie.page(entries, { jobId: id, by: who, after, limit, all: job.entries }) ?? entries;
      const next = entries.at(-1)?.no ?? after;
      const meta = { next, more: entries.length > 0 && next < last, last, textsRemovedAt: job.removedAt ?? null };
      return [200, { data: entries, meta: { ...meta, ...lie.meta?.(meta, { jobId: id, by: who, after }) } }];
    }
    const [, hashAsked] = /^\/frames\/by-hash\/([0-9a-f]{64})$/.exec(rest) ?? [];
    if (method === 'GET' && hashAsked) {
      const e = job.entries.find((x) => x.hash === hashAsked);
      return [200, { data: e ? { stored: true, no: e.no, kind: e.header.kind, by: e.by, at: e.at } : { stored: false } }];
    }
    if (method === 'POST' && rest === '/keys-lost') {
      const [, ref, ts] = KEYS_LOST.exec(body?.text) ?? [];
      if (body?.v !== 2 || typeof body.signature !== 'string' || !ref) throw new No(400, 'HIRE_LINE');
      if (ref !== job.ref) throw new No(400, 'HIRE_LINE_OTHER_HIRE');
      if (job.removedAt) throw new No(409, 'TEXTS_REMOVED');
      const before = job.entries.find((e) => e.event === 'keys_lost' && e.by === who);
      if (before) return [200, { data: { no: before.no } }];
      const age = now() / 1000 - Number(ts);
      if (age > 600 || age < -300) throw new No(400, 'INVALID_TIMESTAMP');
      if (!await checkSigned({ by: who, text: body.text, signature: body.signature })) throw new No(401, 'INVALID_SIGNATURE');
      return [201, { data: { no: add(job, { by: who, event: 'keys_lost', text: body.text, signature: body.signature }) } }];
    }

    if (method === 'POST' && rest === '/sovguard-pass') { // sovguard-pass.ts of the backend
      const isRequest = job.status === 'requested';
      if (isRequest && role === 'buyer') throw new No(409, 'ACCEPT_PENDING');
      if ((role === 'buyer' ? job.line.sovguardToBuyer : job.line.sovguardToSeller) !== 'j41') throw new No(409, 'SOVGUARD_NOT_ON');
      const kind = isRequest ? 'request' : 'hire';
      return [200, { data: { pass: `${kind}-${sha(`${id} ${who}`).slice(0, 16)}`, kind, validUntil: new Date(now() + 3600_000).toISOString() } }];
    }

    const limited = [...job.files.values()];
    if (method === 'POST' && rest === '/sealed-files') {
      const { stored, bytes, sha256, ...more } = body ?? {};
      if (!/^[0-9a-f]{32}$/.test(stored) || !/^[0-9a-f]{64}$/.test(sha256) || !Number.isInteger(bytes) || Object.keys(more).length) throw new No(400, 'VALIDATION_ERROR');
      if (bytes < 1 || bytes > FILE_MAX) throw new No(400, 'FILE_TOO_LARGE');
      if (OVER.includes(job.status)) throw new No(400, 'JOB_CLOSED');
      if (!job.accepted) throw new No(409, 'ACCEPT_PENDING');
      if (job.status === 'accepted') throw new No(409, 'HIRE_NOT_PAID');
      const same = job.files.get(stored);
      if (same) {
        if (same.by !== who || same.bytes !== bytes || same.sha256 !== sha256) throw new No(409, 'FILE_NAME_TAKEN');
        return [200, { data: fileView(same) }];
      }
      const mine = limited.filter((f) => f.by === who);
      if (mine.length >= OPEN_FILES || mine.reduce((n, f) => n + f.bytes, 0) + bytes > 2.5 * FILE_MAX) throw new No(409, 'FILES_FULL');
      job.files.set(stored, { stored, bytes, sha256, by: who, at: at(), complete: false, parts: new Map() });
      return [201, { data: fileView(job.files.get(stored)) }];
    }
    const [, stored, partNo] = /^\/sealed-files\/([0-9a-f]{32})(?:\/parts\/(\d+))?$/.exec(rest) ?? [];
    if (method === 'GET' && rest === '/sealed-files') return [200, { data: limited.map(fileView), meta: {} }];
    const file = stored && job.files.get(stored);
    if (method === 'DELETE' && stored) {
      if (!file) return [200, { data: { deleted: false } }];
      if (file.by !== who) throw new No(403, 'FORBIDDEN');
      if (file.complete) throw new No(409, 'FILE_COMPLETE');
      job.files.delete(stored);
      return [200, { data: { deleted: true } }];
    }
    if (!file) throw new No(404, 'FILE_NOT_FOUND');
    if (method === 'PUT' && partNo) {
      const no = Number(partNo);
      const hash = headers['x-part-sha256'];
      if (!/^[0-9a-f]{64}$/.test(hash)) throw new No(400, 'VALIDATION_ERROR');
      if (file.by !== who) throw new No(403, 'FORBIDDEN');
      const parts = Math.ceil(file.bytes / PART);
      if (no < 1 || no > parts) throw new No(400, 'VALIDATION_ERROR');
      if (file.parts.has(no)) {
        if (sha(file.parts.get(no)) !== hash) throw new No(409, 'PART_EXISTS');
        return [200, { data: fileView(file) }];
      }
      if (body.length !== (no < parts ? PART : file.bytes - (parts - 1) * PART)) throw new No(400, 'PART_LENGTH');
      if (sha(body) !== hash) throw new No(400, 'PART_HASH');
      if (no === 1 && !body.subarray(0, 5).equals(Buffer.from([0x4a, 0x34, 0x31, 0x46, 2]))) throw new No(400, 'FILE_NOT_SEALED');
      file.parts.set(no, body);
      if (file.parts.size === parts) {
        const whole = crypto.createHash('sha256');
        for (let i = 1; i <= parts; i++) whole.update(file.parts.get(i));
        if (whole.digest('hex') !== file.sha256) { file.parts.clear(); throw new No(409, 'FILE_HASH'); }
        file.complete = true;
      }
      return [201, { data: fileView(file) }];
    }
    if (method === 'GET' && stored) {
      if (!file.complete) throw new No(409, 'FILE_INCOMPLETE');
      const parts = Array.from({ length: file.parts.size }, (_, i) => file.parts.get(i + 1));
      let all = parts.length === 1 ? parts[0] : Buffer.concat(parts);
      const [, from = null] = /^bytes=(\d+)-$/.exec(headers.range ?? '') ?? [];
      if (from !== null && Number(from) >= all.length) throw new No(416, 'RANGE_NOT_SATISFIABLE');
      const head = { 'content-type': 'application/octet-stream', ...(from === null ? {} : { 'content-range': `bytes ${from}-${all.length - 1}/${all.length}` }) };
      all = all.subarray(Number(from ?? 0));
      return [from === null ? 200 : 206, lie.bytes?.(all, { stored, from: Number(from ?? 0) }) ?? all, head];
    }
    throw new No(404, 'NOT_FOUND');
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://loopback');
    const who = /verus_session=(i[\w]+)/.exec(req.headers.cookie ?? '')?.[1] ?? null;
    const about = { method: req.method, path: url.pathname, query: url.search, by: who };
    hits.push(about);
    const end = (status, content, headers = {}) => {
      const body = Buffer.isBuffer(content) ? content : Buffer.from(JSON.stringify(content));
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': content.cut ? content.cut : body.length, ...headers });
      res.end(body);
    };
    const lies = async (stage) => {
      const say = await lie.answer?.({ ...about, stage });
      if (!say) return false;
      if (say === 'cut') req.socket.destroy();
      else if (say.data) end(say.status, { data: say.data });
      else end(say.status, { error: { code: say.code, message: say.message ?? 'no', ...say.more } }, say.retryAfter === undefined ? {} : { 'retry-after': String(say.retryAfter) });
      return true;
    };
    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks);
      if (raw.length < 100_000) seen.push(`${req.method} ${req.url} ${JSON.stringify(req.headers)} ${raw}`);
      if (await lies('before')) return;
      const isPublic = /^\/v1\/(?:identity\/[^/]+\/history|version)$/.test(url.pathname) || (req.method === 'GET' && url.pathname.startsWith('/v1/keys/bindings/')); // as in rules/api.json of the backend
      if (!who && !isPublic) throw new No(401, 'UNAUTHORIZED');
      const body = req.method === 'PUT' && url.pathname !== '/v1/keys/bindings' ? raw : raw.length ? JSON.parse(raw.toString('utf8')) : null;
      const [status, answer, headers] = await route(req.method, url, who, body, req.headers);
      if (await lies('after')) return;
      if (answer.half) { // cut in the middle of the bytes
        res.writeHead(status, { ...headers, 'content-length': answer.length });
        res.write(answer.half, () => setTimeout(() => req.socket.destroy(), 20));
        return;
      }
      end(status, answer, headers);
    } catch (e) {
      if (!(e instanceof No)) { if (!res.headersSent) end(500, { error: { code: 'INTERNAL_ERROR', message: String(e?.stack ?? e) } }); process.stderr.write(`[stand-in] ${e?.stack}\n`); return; }
      if (!res.headersSent) end(e.status, { error: { code: e.code, message: e.words, ...e.more } }, e.retryAfter === undefined ? {} : { 'retry-after': String(e.retryAfter) });
    }
  });
  server.keepAliveTimeout = 0; // on a busy machine it ran out just as the next request came
  server.keepAliveTimeout = 600_000; // else a request of a busy machine meets a connection that is just being closed
  await new Promise((ready) => { server.listen(0, '127.0.0.1', ready); });

  const api = {
    /** Hires that are made from now on have signed steps: both programs read steps-1. */
    prices: steps.prices,
    /** GET /v1/version: every hire of a sovagent's work is sealed. Before the release it wasn't. */
    sealedOnly: true,
    /** What it takes sealed, by the kind of listing. Not there: a server from before. */
    sealedKinds: undefined,
    signedSteps: Boolean(process.env.SEALED_SIGNED_STEPS),
    url: `http://127.0.0.1:${server.address().port}`,
    jobs,
    hits,
    seen,
    lie,
    programs,
    bindings: steps.bindings,
    goneKeys,
    attestations: steps.attestations,
    identities: steps.identities,
    histories,
    reviews: buyers.reviews,
    bounties: bounties.all,
    postBounty: bounties.post,
    /** The buyer paid: the hire, an extension's row, or the rework. */
    pay(id, row = null) {
      const job = jobs.get(id);
      if (row) { row.status = 'paid'; job.amount += Number(row.amount); } else if (job.reworkInvoice?.status === 'pending') { job.reworkInvoice.status = 'paid'; work.promised(job, now(), { isPaid: true }); }
      else if (job.sale) sales.release(job);
      else Object.assign(job, { paid: true, status: 'in_progress' });
    },
    /** The seller's time for the work that they promised after a complaint is over. */
    late: (id) => work.runOut(jobs.get(id), now()),
    /** Somebody opened a dispute (or Junction41 did: `by` null). */
    dispute(id, by, signature = 'platform-auto') {
      const job = jobs.get(id);
      Object.assign(job, { dispute: { by, dispute_cycle: (job.dispute?.dispute_cycle ?? 0) + 1, outcome: work.outcomeAfter(job, now()), rework_accepted: false, ...work.complained(now()), action: 'pending', refund_percent: null, rework_cost: null, reason_signature: signature }, status: 'disputed' });
    },
    /** POST /v1/jobs and what the checks there leave. */
    addJob({ ref, buyer, seller, order, text = null, signature = null, form = 'signmessage', id = crypto.randomUUID(), bountyId = null, isSale = false }) { // `form`: signdata of a phone
      const line = text && parseHireLine(text);
      const job = { id, ref, buyer, seller, bountyId, order, text, signature, form, line, serviceType: isSale || api.salesOf.has(line?.service) ? 'dataset' : api.typeOf.get(line?.service) ?? 'agent', at: at(), amount: line && Number(line.amount), currency: line?.currency, signedSteps: api.signedSteps, extensions: [], budgets: [], accept: null, accepted: false, status: 'requested', entries: [], last: 0, files: new Map(), removedAt: null };
      if (isSale || api.salesOf.has(line?.service)) Object.assign(job, { sale: sales.news(), stored: {}, room: {} });
      jobs.set(id, job);
      return job;
    },
    /** The names of the listings that sell data. */
    salesOf: new Set(),
    /** Of a listing with another kind of service than work: its name -> 'gpu-rental' or 'api-endpoint'. */
    typeOf: new Map(),
    release: (id) => sales.release(jobs.get(id)),
    askAgain: (id, codes) => sales.askAgain(jobs.get(id), codes),
    accept(id, accept) { Object.assign(jobs.get(id), { accept, accepted: true, status: 'in_progress' }); },
    event: (id, by, event, text = null, signature = null) => add(jobs.get(id), { by, event, text, signature }),
    close: () => new Promise((done) => { server.closeAllConnections(); server.close(done); }),
  };
  return api;
}

module.exports = { createSealedJ41, PART };
