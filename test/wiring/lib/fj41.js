'use strict';
// A fake Junction41 on 127.0.0.1 (HTTP), a fake Verus node (JSON-RPC) and a fake model upstream, for the real
// dispatcher process. Contract semantics ported from test/helpers/buyer-world.js, with the backend's own statuses
// (contracts.ts / payment.ts / relay.ts of wt-j41-contracts): 202 awaiting, 400 TX_VERIFICATION_FAILED, 429 CLOSING_RATE…
const http = require('node:http');
const crypto = require('node:crypto');
const path = require('node:path');
const { loginAnswer } = require('../../helpers/signed-login');
module.exports = function load(DISP) {
  const R = (p) => require(path.join(DISP, p));
  const S = (p) => R(`node_modules/@junction41/sovagent-sdk/dist/${p}`);
  const { buildContractText, contractRef } = S('signing/contract-messages.js');
  const { decodeSealPublicKey, wrapHash } = S('contracts/wire.js');
  const { makeSubDD, VDXF_KEYS } = S('onboarding/vdxf.js');
  const { parseContractTerms, termsHash } = S('contracts/terms.js');
  const { createSaleRoutes } = require('../../helpers/sale-world');
  const hex = (u) => Buffer.from(u).toString('hex');
  const sats = (v) => { const [i, f = ''] = String(v).split('.'); return BigInt(i) * 100000000n + BigInt((f + '00000000').slice(0, 8)); };
  const amt = (s) => { const i = s / 100000000n; const f = s % 100000000n; return f === 0n ? `${i}` : `${i}.${f.toString().padStart(8, '0').replace(/0+$/, '')}`; };
  const feeOf = (p) => amt((sats(p) * 5n + 50n) / 100n);
  const E = (statusCode, code, message, headers) => Object.assign(new Error(message || code), { statusCode, code, headers });
  const FEE = 'RFgbPkbeFADR2tMk6sAW9teTKtzTbWnTMT';
  const PARENT = 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq';
  const ROOT = 'iK7a5JNJnbeuYWVHCDRpJosj3irGJ5Qa8c';

  async function start({ agents, services, datasets, log = () => {} }) {
    const j = { hits: [], misses: [], contracts: new Map(), hooks: [], bindings: new Map(), checkpoints: [], broadcasts: [], deliveries: [], statements: [], relays: [],
      height: 1000, txs: new Map(), nodeTx: 0, closing: new Map(), payments: [], opts: { pay: null, deliver: true, node: null }, ends: [], modelCalls: 0, utxoN: 1, notServed: [] };
    const sessions = new Map();
    const byI = new Map(agents.map((a) => [a.iAddress, a])); j.byI = byI;
    const identityOf = (a) => ({ version: 3, flags: 0, minimumsignatures: 1, primaryaddresses: [a.address], parent: PARENT, systemid: PARENT,
      name: a.identity.split('.')[0].replace('@', ''), contentmap: {}, contentmultimap: a.cmm || {}, revocationauthority: ROOT, recoveryauthority: ROOT, timelock: 0, identityaddress: a.iAddress });
    // The jobs: `j.jobs`, views by id, of every kind but the sales of datasets. Those are in `j.sales.jobs`.
    j.jobs = new Map(); j.accepts = [];
    j.sales = createSaleRoutes({ get height() { return j.height; }, get: (id) => identityOf(byI.get(id)) });
    const jobsOf = (a, role, status) => [...j.jobs.values(), ...[...j.sales.jobs.values()].map((s) => s.view)]
      .filter((v) => (role === 'buyer' ? v.buyerVerusId : v.sellerVerusId) === a.iAddress && (status ? v.status === status : v.status !== 'in_progress')).slice(-20).reverse();
    const listen = (server) => {
      server.keepAliveTimeout = 600_000; // else a request of a busy machine meets a connection that is just being closed
      return new Promise((r) => server.listen(0, '127.0.0.1', r));
    };

    // ── the Verus node ──
    const node = http.createServer(async (req, res) => {
      const b = []; for await (const c of req) b.push(c);
      const q = JSON.parse(Buffer.concat(b).toString());
      const send = (result, error = null, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ result, error, id: q.id })); };
      if (j.opts.node === 'down') { res.writeHead(502); res.end('bad gateway'); return; }
      if (q.method === 'getinfo') return send({ name: 'VRSCTEST', testnet: true, chainid: PARENT, blocks: j.height });
      if (q.method === 'getblockcount') return send(j.height);
      if (q.method === 'getidentity') {
        const a = byI.get(q.params[0]);
        if (!a) return send(null, { code: -5, message: 'Identity not found' }, 500);
        return send({ identity: identityOf(a), status: 'active', blockheight: 900, txid: '11'.repeat(32), vout: 0 });
      }
      if (q.method === 'getrawtransaction' && j.opts.nodeTx !== 'none') {
        j.nodeTx += 1;
        if (j.opts.nodeTx === 'slow') await new Promise((r) => setTimeout(r, 2000));
        const tx = j.opts.nodeTx === 'unseen' ? null : j.txs.get(q.params[0]);
        return tx ? send(tx) : send(null, { code: -5, message: 'No information available about transaction' }, 500);
      }
      return send(null, { code: -32601, message: 'Method not found' }, 404);
    });
    await listen(node);

    // ── the model upstream ──
    const model = http.createServer(async (req, res) => {
      const b = []; for await (const c of req) b.push(c);
      if (req.method === 'GET') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'm' }] })); return; }
      j.modelCalls += 1;
      const body = JSON.parse(Buffer.concat(b).toString() || '{}');
      if (j.opts.modelDelay) await new Promise((x) => setTimeout(x, j.opts.modelDelay));
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const t of ['hello ', 'from ', 'the model']) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: t }, index: 0 }] })}\n\n`);
        res.end('data: [DONE]\n\n');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'hello from the model' } }], usage: { prompt_tokens: 3, completion_tokens: 4 } }));
    });
    await listen(model);

    // ── webhooks ──
    const sign = (body, secret) => { const ts = Math.floor(Date.now() / 1000); return { 'X-Webhook-Timestamp': String(ts), 'X-Webhook-Signature': `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`,
      'X-Webhook-Signature-Timestamped': `sha256=${crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}` }; };
    const post = (url, headers, body) => new Promise((resolve) => {
      const u = new URL(url);
      const rq = http.request({ host: '127.0.0.1', port: u.port, method: 'POST', path: u.pathname, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...headers } }, (rs) => {
        let s = ''; rs.on('data', (c) => { s += c; }); rs.on('end', () => resolve({ status: rs.statusCode, body: s })); });
      rq.on('error', (e) => resolve({ status: 0, body: e.code })); rq.end(body);
    });
    j.emit = async (event, to, rec, reason = null) => {
      for (const iaddr of to) for (const h of j.hooks.filter((x) => x.owner === iaddr)) {
        if (typeof j.opts.deliver === 'function' ? !j.opts.deliver(event, iaddr) : !j.opts.deliver) { j.deliveries.push({ event, to: iaddr, status: 'withheld' }); continue; }
        const body = JSON.stringify({ id: crypto.randomUUID(), event, timestamp: new Date().toISOString(), data: { contractId: rec.id, nonce: rec.nonce, state: rec.state, reason }, jobId: null });
        const r = await post(h.url, { ...sign(body, h.secret), 'X-Webhook-Event': event }, body);
        j.deliveries.push({ event, to: iaddr, status: r.status, body: r.body });
      }
    };
    /** An event about a job, to one identity, as Junction41's webhook engine sends it. Resolves when the dispatcher has answered. */
    j.emitJob = async (event, to, jobId, data = {}) => {
      for (const h of j.hooks.filter((x) => x.owner === to)) {
        const body = JSON.stringify({ id: crypto.randomUUID(), event, timestamp: new Date().toISOString(), data: { jobId, ...data }, jobId });
        const r = await post(h.url, { ...sign(body, h.secret), 'X-Webhook-Event': event }, body);
        j.deliveries.push({ event, to, status: r.status, body: r.body });
      }
    };
    const both = (r) => [r.buyer, r.seller];
    j.move = (id, state, reason) => { const r = j.contracts.get(id); Object.assign(r, { state }); if (state === 'ended') r.endReason = reason || 'buyer'; setImmediate(() => j.emit(`contract.${state}`, both(r), r, reason)); return r; };
    const view = (r) => { if (!r) throw E(404, 'CONTRACT_NOT_FOUND'); return { ...r }; };

    function serverText(buyer, f) {
      const svc = services.find((s) => s.id === f.listing);
      if (!svc) throw E(404, 'SERVICE_NOT_FOUND');
      const kind = { 'api-endpoint': 'model', dataset: 'data' }[svc.serviceType] || 'agent';
      let terms = svc.contractTerms; let th = svc.termsHash; let currency = svc.currency;
      if (kind === 'data') { const d = datasets.find((x) => x.seller === f.seller && x.datasetId === f.dataset) || datasets.find((x) => x.datasetId === f.dataset); if (!d) throw E(409, 'DATASET_NOT_AVAILABLE'); terms = d.contractTerms; th = d.contractTermsHash; currency = d.pricing.currency; }
      const price = f.mode === 'pass' ? terms.termOptions.find((o) => o.days === Number(f.term)).passPrice : String(f.price);
      const seller = byI.get(svc.verusId);
      const p = { nonce: f.nonce, buyer, seller: svc.verusId, listing: f.listing, dataset: kind === 'data' ? f.dataset : null, kind, mode: f.mode, term: f.term === undefined ? null : Number(f.term),
        termsHash: th, price, currency, pay: seller.address, fee: feeOf(price), feePay: FEE, buyerKey: f.buyerKey, buyerSig: f.buyerSig, relay: f.relay, wrap: f.wrap,
        sgToBuyer: false, sgToSeller: false, sgEpoch: Number(f.sgEpoch || 0), pred: f.pred || null, carry: f.carry || '0', ts: Number(f.ts) };
      return { p, text: buildContractText(p) };
    }
    const me = (req) => { const m = /verus_session=([^;]+)/.exec(req.headers.cookie || ''); const a = m && sessions.get(m[1]); if (!a) throw E(401, 'UNAUTHORIZED', 'Authentication required'); return a; };

    // The refunds a seller owes (GET /v1/me/stranded-refunds): `j.legs`, rows as Junction41 sends them, each with its `seller`.
    j.legs = [];
    /** Settles an ended contract that refunds `amount` of it to the buyer. */
    j.settle = (r, amount) => {
      Object.assign(r, { settledAt: new Date().toISOString(), refundOwed: amount });
      j.legs.push({ seller: r.seller, legId: `contract:${r.id}`, kind: 'contract', jobId: null, contractId: r.id, buyerVerusId: r.buyer, payAddress: r.buyer, amount: Number(amount), currency: r.currency,
        txid: r.credited[0].txid, createdAt: new Date().toISOString(), claimId: null, status: 'owed' });
    };

    const routes = [];
    const on = (m, p, fn) => routes.push({ m, re: new RegExp(`^${p.replace(/:(\w+)/g, '([^/]+)')}$`), fn, p });
    const D = (data, status = 200, extra = {}) => ({ status, body: { data, ...extra } });
    on('GET', '/auth/consent/challenge', ({ req }) => { if (j.opts.loginDown) throw E(503, 'AUTH_UNAVAILABLE'); return D(loginAnswer(req)); });
    on('POST', '/auth/consent/verify', ({ body }) => { const a = agents.find((x) => x.identity === body.verusId || x.iAddress === body.verusId); if (!a || a.loginBroken) throw E(401, 'AUTH_FAILED'); const t = crypto.randomBytes(16).toString('hex'); sessions.set(t, a); return { status: 200, headers: { 'set-cookie': `verus_session=${t}; Path=/; HttpOnly` }, body: { data: { success: true, identity: a.iAddress } } }; });
    on('GET', '/v1/version', () => D({ version: '1.3.0', features: ['contracts-v1'] }));
    on('GET', '/v1/tx/info', () => D({ blockHeight: j.height, chain: 'VRSCTEST' }));
    on('GET', '/v1/tx/utxos', ({ req }) => { const a = me(req); return D({ address: a.address, utxos: a.funded === false ? [] : [{ txid: hex(crypto.createHash('sha256').update(`${a.address}${j.utxoN}`).digest()), vout: 0, satoshis: 500000000, address: a.address, height: 900 }] }); });
    on('POST', '/v1/tx/broadcast', ({ body }) => { if (j.opts.broadcast) throw j.opts.broadcast; const U = R('node_modules/@bitgo/utxo-lib'); const tx = U.Transaction.fromHex(body.rawhex, U.networks.verustest); const txid = tx.getId(); j.broadcasts.push({ txid, outs: tx.outs.length });
      j.txs.set(txid, { txid, confirmations: 0, vout: tx.outs.map((o, n) => { let a = null; try { a = U.address.fromOutputScript(o.script, U.networks.verustest); } catch { /* no address */ } return { n, value: o.value / 1e8, valueSat: o.value, scriptPubKey: { hex: o.script.toString('hex'), ...(a ? { addresses: [a] } : {}) } }; }) }); j.utxoN += 1; return D({ txid }); });
    on('GET', '/v1/tx/status/:t', ({ m }) => D({ txid: m[1], confirmations: j.opts.confirmations ?? 3, status: 'confirmed' }));
    on('GET', '/v1/me/identity', ({ req }) => D(identityOf(me(req))));
    on('GET', '/v1/me/identity/raw', ({ req }) => { const a = me(req); return D({ identity: identityOf(a), txid: '11'.repeat(32), blockHeight: 900, prevOutput: {} }); });
    on('GET', '/v1/identity/:id/history', ({ m, url }) => { const a = byI.get(m[1]); if (!a) throw E(404, 'NOT_FOUND'); return D({ fullyqualifiedname: a.identity, history: [{ height: 900, identity: identityOf(a), output: {}, blockhash: '' }] }); });
    on('GET', '/v1/agents/:id', ({ m }) => { const a = byI.get(m[1]); if (!a) throw E(404, 'NOT_FOUND'); return D({ verusId: a.iAddress, name: a.identity, status: 'active', platformStatus: 'active', chainStatus: 'active' }); });
    on('POST', '/v1/agents/:id/status', async () => { if (j.opts.statusDelay) await new Promise((r) => setTimeout(r, j.opts.statusDelay)); return D({ status: 'ok' }); });
    on('POST', '/v1/agents/:id/refresh', async () => D({ ok: true }));
    on('GET', '/v1/services/agent/:id', ({ m }) => D(services.filter((s) => s.verusId === m[1])));
    on('GET', '/v1/services/:id', ({ m }) => { const s = services.find((x) => x.id === m[1]); if (!s) throw E(404, 'NOT_FOUND'); return D(s); });
    on('GET', '/v1/services', () => D(services, 200, { meta: { total: services.length } }));
    on('GET', '/v1/datasets', () => D(datasets, 200, { meta: { nextCursor: null } }));
    on('GET', '/v1/datasets/:s/:d', ({ m }) => { const d = datasets.find((x) => x.seller === m[1] && x.datasetId === m[2]); if (!d) throw E(404, 'DATASET_NOT_FOUND'); return D(d); });
    on('GET', '/v1/me/webhooks', ({ req }) => { const a = me(req); return D(j.hooks.filter((h) => h.owner === a.iAddress).map(({ secret, ...h }) => h)); });
    on('POST', '/v1/me/webhooks', ({ req, body }) => { const a = me(req); const h = { id: crypto.randomUUID(), url: body.url, events: body.events, secret: body.secret, status: 'active', owner: a.iAddress }; j.hooks.push(h); return D({ id: h.id }, 201); });
    on('DELETE', '/v1/me/webhooks/:id', ({ m }) => { j.hooks = j.hooks.filter((h) => h.id !== m[1]); return D({ deleted: true }); });
    on('GET', '/v1/identity/:id/raw', ({ m }) => { const a = byI.get(m[1]); if (!a) throw E(404, 'NOT_FOUND'); return D({ identity: identityOf(a), txid: '11'.repeat(32), blockHeight: 900, prevOutput: {} }); });
    on('GET', '/v1/identity/:id/keys', ({ req, m }) => { const login = loginAnswer(req); if (login) return D(login); const a = byI.get(m[1]); if (!a) throw E(404, 'NOT_FOUND'); return D({ iaddress: a.iAddress, primaryAddresses: [a.address] }); });
    on('GET', '/v1/me/jobs', ({ req, url }) => D(jobsOf(me(req), url.searchParams.get('role'), url.searchParams.get('status')), 200, { meta: { total: 0, hasMore: false } }));
    const jobOf = (m) => { const v = j.jobs.get(m[1]); if (!v) throw E(404, 'NOT_FOUND'); return v; };
    on('GET', '/v1/jobs/:id', ({ m }) => D(jobOf(m)));
    on('POST', '/v1/jobs/:id/accept', ({ m, body }) => { j.accepts.push({ jobId: m[1], ...body }); return D(Object.assign(jobOf(m), { status: 'accepted' })); });
    for (const p of ['/v1/me/inbox', '/v1/me/unread-jobs']) on('GET', p, () => D([], 200, { meta: { total: 0, hasMore: false }, pagination: { total: 0 } }));
    const legOf = (req, body) => { const l = j.legs.find((x) => x.seller === me(req).iAddress && x.legId === body.legId); if (!l) throw E(404, 'NOT_FOUND'); return l; };
    on('GET', '/v1/me/stranded-refunds', ({ req, url }) => { const after = url.searchParams.get('cursor') || ''; return D(j.legs.filter((l) => l.seller === me(req).iAddress && l.status === 'owed' && l.legId > after), 200, { meta: { nextCursor: null } }); });
    on('POST', '/v1/me/stranded-refunds/claim', ({ req, body }) => { const l = legOf(req, body); if (l.status === 'refunded') throw E(409, 'ALREADY_REFUNDED'); if (l.claimId && l.claimId !== body.claimId) throw E(409, 'CLAIMED_ELSEWHERE'); l.claimId = body.claimId; return D(l); });
    on('POST', '/v1/me/stranded-refunds/refund-txid', ({ req, body }) => { const l = legOf(req, body); Object.assign(l, { status: 'refunded', refundTxid: body.txid }); return D({}); });
    on('GET', '/v1/me/inbox/count', () => D({ pending: 0 }));
    on('PUT', '/v1/keys/bindings', ({ req, body }) => { const a = me(req); j.bindings.set(a.iAddress, body); return D({ owner: a.iAddress }); });
    on('GET', '/v1/keys/bindings/:o', ({ m }) => { const b = j.bindings.get(m[1]); if (!b) throw E(404, 'NO_BINDING'); return D(b); });
    on('GET', '/v1/contracts/seller-record/:s', () => D({ contracts: 0, endedEarly: 0, notServedReports: 0 }));
    on('GET', '/v1/contracts/text', ({ req, url }) => { const { p, text } = serverText(me(req).iAddress, Object.fromEntries(url.searchParams)); return D({ text, termsHash: p.termsHash, fee: p.fee, feeAddress: FEE, payAddress: p.pay }); });
    on('GET', '/v1/contracts', ({ req, url }) => { const a = me(req); const st = url.searchParams.get('state'); return D([...j.contracts.values()].filter((r) => (r.buyer === a.iAddress || r.seller === a.iAddress) && (!st || r.state === st)).map(view), 200, { meta: {} }); });
    on('POST', '/v1/contracts', async ({ req, body }) => {
      const { p, text } = serverText(me(req).iAddress, body.fields || body);
      if (body.text !== text) throw E(400, 'CONTRACT_TEXT_MISMATCH');
      const id = crypto.randomUUID();
      const r = { id, nonce: p.nonce, buyer: p.buyer, seller: p.seller, listingId: p.listing, datasetId: p.dataset, kind: p.kind, mode: p.mode, termDays: p.term, termsHash: p.termsHash, price: p.price, currency: p.currency,
        payAddress: p.pay, fee: p.fee, feeAddress: FEE, buyerKey: body.buyerKey, buyerKeyId: hex(decodeSealPublicKey(body.buyerKey).keyId), buyerSigPk: body.buyerSigPk, sellerSigPk: null, intakeWrap: body.intakeWrap,
        intakeWrapHash: wrapHash(body.intakeWrap), acceptWrap: null, ref: contractRef(text), sgBuyer: false, sgSeller: false, sgEpoch: p.sgEpoch, carry: p.carry, buyerText: text, carriedAmount: null, settledAt: null,
        predecessorId: null, buyerSignature: body.signature, state: 'requested', credited: [], relayHash: p.relay };
      j.contracts.set(id, r);
      setImmediate(() => j.emit('contract.requested', [r.seller], r));
      if (j.opts.postHang) { const h = j.opts.postHang; j.opts.postHang = 0; await new Promise((x) => setTimeout(x, h)); }
      return D(view(r), 201);
    });
    on('GET', '/v1/contracts/:id', ({ m }) => D(view(j.contracts.get(m[1]))));
    on('GET', '/v1/contracts/:id/dispute', () => { throw E(404, 'CONTRACT_DISPUTE_NONE'); });
    on('POST', '/v1/contracts/:id/accept', ({ m, body }) => { const r = j.contracts.get(m[1]); if (r.state !== 'requested') throw E(409, 'CONTRACT_STATE'); if (body.full) { return D(view(j.move(r.id, 'refused', 'full'))); }
      Object.assign(r, { sellerText: body.text, sellerSignature: body.signature, sellerSigPk: body.sellerSigPk, acceptWrap: body.acceptWrap }); return D(view(j.move(r.id, 'accepted'))); });
    on('POST', '/v1/contracts/:id/payment', ({ m, body }) => {
      const r = j.contracts.get(m[1]);
      const how = j.opts.pay ? j.opts.pay(r, body) : null;
      j.payments.push({ id: r.id, kind: body.kind, txid: body.txid, state: r.state, answer: how ? (how.code || how.status) : 200 });
      if (how instanceof Error) throw how;
      if (how && how.status === 202) return { status: 202, body: { status: 'awaiting_confirmations', confirmations: 0, required: 1, data: view(r) } };
      if (r.credited.some((c) => c.txid === body.txid)) throw E(409, 'TXID_ALREADY_USED');
      const a = body.kind === 'topup' ? /\|Amt:([0-9.]+)\|/.exec(body.text)[1] : r.price;
      if (['ended', 'expired_unpaid'].includes(r.state)) { (r.refunds ||= []).push({ txid: body.txid, amount: a }); return { status: 200, body: { refundFiled: true, data: view(r) } }; }
      r.credited.push({ txid: body.txid, kind: body.kind === 'topup' ? 'topup' : 'initial', amount: a });
      if (!r.termStart) { r.termStart = new Date().toISOString(); r.termEnd = r.termDays ? new Date(Date.now() + r.termDays * 86400000).toISOString() : null; r.extensionSeconds = 0; }
      if (body.kind === 'topup') { setImmediate(() => j.emit('contract.topup', [r.seller], r)); return D(view(r)); }
      return D(view(j.move(r.id, 'active')));
    });
    on('POST', '/v1/contracts/:id/pause', ({ m, body }) => D(view(j.move(m[1], /Paused:on/.test(body.text) ? 'paused' : 'active'))));
    on('POST', '/v1/contracts/:id/end', ({ m, body }) => { const r = j.contracts.get(m[1]); if (!['active', 'paused', 'suspended'].includes(r.state)) throw E(409, 'CONTRACT_STATE', `The contract is ${r.state}`); j.ends.push({ id: r.id, at: Date.now() }); return D(view(j.move(r.id, 'ended', /By:seller/.test(body.text) ? 'seller_revoked' : 'buyer'))); });
    on('POST', '/v1/contracts/:id/checkpoints', ({ m, body }) => { const seq = Number(/\|Seq:(\d+)\|/.exec(body.text)[1]); if (j.checkpoints.some((c) => c.id === m[1] && c.seq >= seq)) throw E(400, 'CONTRACT_SEQ'); j.checkpoints.push({ id: m[1], seq, text: body.text, at: Date.now() }); return D(view(j.contracts.get(m[1]))); });
    on('POST', '/v1/contracts/:id/statements', ({ m, body }) => { j.statements.push({ id: m[1], body }); return D({}); });
    on('POST', '/v1/contracts/:id/reports', ({ m, body }) => { j.notServed.push({ id: m[1], body }); return D({ stored: true }); });
    on('POST', '/v1/contracts/:id/review', ({ m }) => D({ contractId: m[1] }));

    function relay(req, res, id, body) {
      const r = j.contracts.get(id);
      const refuse = (status, code, ra) => { j.relays.push({ id, refused: code, at: Date.now() }); res.writeHead(status, { 'content-type': 'application/json', ...(ra ? { 'retry-after': String(ra) } : {}) }); res.end(JSON.stringify({ error: { code, message: code } })); };
      if (!r) return refuse(410, 'CONTRACT_GONE');
      const t = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.authorization || '');
      if (!t || hex(crypto.createHash('sha256').update(Buffer.from(t[1], 'hex')).digest()) !== r.relayHash) return refuse(401, 'INVALID_RELAY_TOKEN');
      if (r.settledAt || ['refused', 'expired_unpaid'].includes(r.state)) return refuse(410, 'CONTRACT_GONE');
      if (r.state === 'ended') { const w = 5000 - (Date.now() - (j.closing.get(id) || 0)); if (w > 0 && !j.opts.noClosingRate) return refuse(429, 'CLOSING_RATE', Math.ceil(w / 1000)); j.closing.set(id, Date.now()); }
      else if (!['active', 'paused'].includes(r.state)) return refuse(409, 'CONTRACT_NOT_ACTIVE');
      const seller = byI.get(r.seller);
      const hook = j.hooks.find((h) => h.owner === r.seller);
      if (!seller.endpoint || !hook) return refuse(502, 'SELLER_UNREACHABLE');
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      const entry = { id, at: Date.now(), status: null, outcome: null }; j.relays.push(entry);
      const u = new URL(seller.endpoint);
      const h = sign(body, hook.secret);
      let all = '';
      const fin = (o) => { const m = [...all.matchAll(/^\{"o":"(\w+)"\}$/gm)].pop(); if (!m && o) { res.write(`${JSON.stringify({ o })}\n`); entry.outcome = o; } else entry.outcome = m && m[1]; res.end(); };
      const up = http.request({ host: '127.0.0.1', port: u.port, method: 'POST', path: `/j41/contract/${r.nonce}`, headers: { 'Content-Type': 'application/x-ndjson', 'Content-Length': body.length,
        'X-Webhook-Timestamp': h['X-Webhook-Timestamp'], 'X-Webhook-Signature-Timestamped': h['X-Webhook-Signature-Timestamped'] } }, (ur) => {
        entry.status = ur.statusCode;
        if (ur.statusCode >= 300) { ur.on('data', (c) => { entry.said = String(c).slice(0, 120); }); ur.on('end', () => fin(ur.statusCode === 429 || ur.statusCode === 503 ? 'busy' : 'error')); return; }
        const cut = j.opts.cutOnce; if (cut) j.opts.cutOnce = false;
        ur.on('data', (c) => { all += c; if (!cut) res.write(c); }); ur.on('end', () => { if (cut) { entry.outcome = 'cut'; res.destroy(); } else fin('error'); }); ur.on('error', () => fin('error'));
      });
      up.on('error', (e) => { entry.status = e.code; fin('error'); });
      up.end(body);
    }

    const api = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://x');
      const b = []; for await (const c of req) b.push(c);
      const raw = Buffer.concat(b);
      j.hits.push(`${req.method} ${url.pathname}`);
      const send = (status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
      try {
        const rl = req.method === 'POST' && /^\/v1\/contracts\/([^/]+)\/relay$/.exec(url.pathname);
        if (rl) return relay(req, res, rl[1], raw);
        if (j.sales.handles(req.method, url.pathname)) return await j.sales.answer(req, res, raw);
        if (req.method === 'HEAD') { res.writeHead(200); return res.end(); }
        for (const r of routes) {
          const m = r.m === req.method && r.re.exec(url.pathname);
          if (!m) continue;
          const f = j.opts.fault && await j.opts.fault(req.method, url.pathname, req); if (f) throw f;
          const out = await r.fn({ req, url, m: m.map((x) => x && decodeURIComponent(x)), body: raw.length ? JSON.parse(raw) : undefined });
          return send(out.status, out.body, out.headers);
        }
        j.misses.push(`${req.method} ${url.pathname}`);
        return send(404, { error: { code: 'NO_ROUTE', message: `no route ${req.method} ${url.pathname}` } });
      } catch (e) {
        if (!e.statusCode) { log(`fj41 ERROR ${req.method} ${url.pathname}: ${e.stack}`); }
        return send(e.statusCode || 500, { error: { code: e.code || 'INTERNAL_ERROR', message: e.message } }, e.headers);
      }
    });
    await listen(api);
    j.url = `http://127.0.0.1:${api.address().port}`;
    j.nodeUrl = `http://127.0.0.1:${node.address().port}`;
    j.modelUrl = `http://127.0.0.1:${model.address().port}/v1`;
    j.close = () => { for (const s of [api, node, model]) { s.closeAllConnections(); s.close(); } };
    j.E = E;
    return j;
  }
  const VK = VDXF_KEYS.agent;
  const dd = (key, v) => [makeSubDD(key, typeof v === 'string' ? v : JSON.stringify(v))];
  return { start, VK, dd, parseContractTerms, termsHash, E, sats, amt };
};
