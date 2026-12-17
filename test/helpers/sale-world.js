'use strict';
/**
 * What a seller's program meets when it answers the hire of a dataset: Junction41 over loopback HTTP, as its routes for
 * stored parts, seal and decline behave (backend sealed-parts.ts and seal-sale.ts), a Verus node as the chain source, a
 * seller with published datasets, and a buyer with a key of their own for what they buy.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const bs58check = require('bs58check');
const {
  saleTerms, saleAmount, checkManifest, manifestHash, checkQuestion, openDelivery, toHex,
} = require('@junction41/sovagent-sdk/sovdata');
const { sharedVerusLib } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/verus-lib.js');
const { iAddressHash } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/keys.js');
const { verifyVerusMessage } = require('@junction41/sovagent-sdk/dist/identity/verus-message.js');
const { signMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');
const { signDatahashOffline } = require('@junction41/sovagent-sdk/dist/identity/witness-verify.js');
const { J41Client } = require('@junction41/sovagent-sdk/dist/client/index.js');
const { createKeyChecker, j41Source, rpcChainSource } = require('../../src/access-contract-keycheck');
const { buildCatalog, validateCatalog } = require('../../src/dataset-catalog');
const { createScanGate } = require('../../src/dataset-door');
const { buildEdition, editionsToRemember, editionsRecordPath, recordsOnSale, readEdition } = require('../../src/dataset-editions');
const { runQuestion } = require('../../src/dataset-question');
const { catalogPathFor } = require('../../src/data-setup');
const { hashes } = require('../../src/sovdata-hashes');
const { testKey } = require('./real-identity');

const NETWORK = 'verustest';
const CHAIN = { name: 'VRSCTEST', testnet: true, chainid: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq', blocks: 1000 };
const FIELDS = [{ name: 'n', type: 'number' }, { name: 'color', type: 'enum', values: ['red', 'green'] }, { name: 'text', type: 'string' }];
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

const newIAddress = () => bs58check.encode(Buffer.concat([Buffer.from([0x66]), crypto.randomBytes(20)]));
/** An identity with keys of its own, kept nowhere. */
const newIdentity = (name) => ({ ...testKey(), iAddress: newIAddress(), identity: `${name}.agentplatform@` });

const newBuyer = (name) => ({ ...newIdentity(name), seed: new Uint8Array(crypto.randomBytes(32)) });

// ── servers ─────────────────────────────────────────────────────────────────

async function listen(handle) {
  const sockets = new Set();
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    try { for await (const c of req) chunks.push(c); } catch { return; }
    handle(req, res, Buffer.concat(chunks));
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  server.keepAliveTimeout = 0;
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => { for (const s of sockets) s.destroy(); server.close(resolve); }),
  };
}

/** The identities of the world and the height of its chain, as both sources give them. `lie` changes what the chain source says. */
function createIdentities() {
  const all = new Map();
  return {
    height: CHAIN.blocks,
    add: ({ iAddress, address }, over = {}) => all.set(iAddress, {
      identityaddress: iAddress, primaryaddresses: [address], minimumsignatures: 1, revocationauthority: iAddress, recoveryauthority: iAddress, flags: 0, ...over,
    }),
    get: (iAddress) => all.get(iAddress),
  };
}

async function serveChain(identities) {
  const chain = { down: false, lie: (identity) => identity };
  const server = await listen((req, res, body) => {
    if (chain.down) { res.destroy(); return; }
    const { id, method, params } = JSON.parse(body.toString());
    const answer = (result) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id, result, error: null })); };
    if (method === 'getinfo') answer({ ...CHAIN, blocks: identities.height });
    else if (method === 'getblockcount') answer(identities.height);
    else answer({ identity: chain.lie(identities.get(params[0])), blockheight: 900, status: 'active' });
  });
  return Object.assign(chain, server);
}

/**
 * @param {object} identities
 * @returns {Promise<object>} `jobs` by id; `hits`, what was asked; `puts`, each part that came; `seals`, each seal that was
 *   accepted. `before(what, jobId, body)` may answer itself with {status, code, ...more}, or hang up with 'drop'. `after`
 *   the same, when everything is done. `now` is its clock.
 */
async function serveJunction41(identities) {
  const j41 = createSaleRoutes(identities);
  return Object.assign(j41, await listen(j41.answer));
}

/** The same without a server of its own: `answer(req, res, body)`, and `handles(method, pathname)` for a job that it has. */
function createSaleRoutes(identities) {
  const j41 = { now: Date.now, jobs: new Map(), hits: [], puts: [], seals: [], before: async () => {}, after: async () => {} };
  const refusal = (status, code, more) => ({ status, code, ...more });
  const routes = [
    ['GET', /^\/v1\/tx\/info$/, 'info', () => ({ data: { blockHeight: identities.height } })],
    ['GET', /^\/v1\/identity\/([^/]+)\/history/, 'history', (id) => ({ data: { history: [{ height: 900, identity: identities.get(id) }] } })],
    ['GET', /^\/v1\/jobs\/([^/]+)$/, 'job', (id) => (j41.jobs.has(id) ? { data: viewOf(j41.jobs.get(id)) } : refusal(404, 'NOT_FOUND'))],
    ['PUT', /^\/v1\/jobs\/([^/]+)\/sealed\/1\/parts\/([1-8])$/, 'part', putPart],
    ['DELETE', /^\/v1\/jobs\/([^/]+)\/sealed\/1$/, 'clear', clear],
    ['POST', /^\/v1\/jobs\/([^/]+)\/seal$/, 'seal', seal],
    ['POST', /^\/v1\/jobs\/([^/]+)\/decline$/, 'decline', decline],
  ];
  const viewOf = (job) => structuredClone(job.view);

  function tooLate(job) {
    const { stage } = job.view.sale;
    if (['sealed', 'released', 'expired'].includes(stage)) return refusal(409, 'SALE_SEALED');
    return stage === 'hired' ? null : refusal(409, 'SALE_CLOSED');
  }
  function putPart(id, no, body, req) {
    const job = j41.jobs.get(id);
    const late = tooLate(job);
    if (late) return late;
    const hash = sha256(body);
    if (hash !== req.headers['x-part-sha256']) return refusal(400, 'PART_HASH');
    j41.puts.push({ id, no: Number(no), sha256: hash });
    const there = job.parts.get(Number(no));
    if (there && there.sha256 !== hash) return refusal(409, 'PART_EXISTS');
    job.parts.set(Number(no), { sha256: hash, bytes: body });
    return { status: there ? 200 : 201, data: { deliveryNumber: 1, no: Number(no), bytes: body.length, sha256: hash } };
  }
  function clear(id) {
    const job = j41.jobs.get(id);
    const late = tooLate(job);
    if (late) return late;
    const deleted = job.parts.size;
    job.parts.clear();
    return { data: { deleted } };
  }
  function seal(id, body) {
    const job = j41.jobs.get(id);
    const { manifest, timestamp, signature } = JSON.parse(body.toString());
    if (Math.abs(j41.now() / 1000 - timestamp) > 600) return refusal(400, 'INVALID_TIMESTAMP');
    if (!job) return refusal(404, 'NOT_FOUND');
    const checked = checkManifest(manifest, job.expected);
    const hash = checked.ok ? manifestHash(checked.manifest, hashes) : null;
    if (hash && job.view.sale.manifestHash === hash) return { data: viewOf(job) };
    const late = tooLate(job);
    if (late) return late;
    if (!checked.ok) return refusal(400, checked.code);
    const message = `J41-DELIVER|Job:${job.view.jobHash}|Delivery:${hash}|Ts:${timestamp}|I have delivered the work for this job.`;
    if (!identities.get(job.view.sellerVerusId).primaryaddresses.some((a) => verifyVerusMessage(message, a, signature))) return refusal(401, 'INVALID_SIGNATURE');
    const { parts } = checked.manifest;
    const wrong = [...job.parts].filter(([no, p]) => !parts[no - 1] || parts[no - 1].sha256 !== p.sha256).map(([no]) => no);
    if (wrong.length > 0) return refusal(409, 'PARTS_DIFFER', { parts: wrong });
    const missing = parts.map((_, i) => i + 1).filter((no) => !job.parts.has(no));
    if (missing.length > 0) return refusal(409, 'PARTS_MISSING', { parts: missing });
    Object.assign(job.view, { status: 'accepted' });
    Object.assign(job.view.sale, { stage: 'sealed', manifestHash: hash });
    job.manifest = checked.manifest;
    j41.seals.push({ id, hash });
    return { data: viewOf(job) };
  }
  function decline(id, body) {
    const job = j41.jobs.get(id);
    const { reason, note } = JSON.parse(body.toString());
    const { sale } = job.view;
    if (sale.stage === 'declined' && sale.declineReason === reason) return { data: viewOf(job) };
    const late = tooLate(job);
    if (late) return late;
    Object.assign(sale, { stage: 'declined', declineReason: reason, declineNote: note ?? null });
    job.view.status = 'cancelled';
    return { data: viewOf(job) };
  }

  j41.handles = (method, pathname) => j41.jobs.has((/^\/v1\/jobs\/([^/]+)/.exec(pathname) || [])[1]) && routes.some(([m, re]) => m === method && re.test(pathname));
  j41.answer = async (req, res, body) => {
    const { pathname } = new URL(req.url, 'http://loopback');
    const [, , what, run] = routes.find(([method, re]) => method === req.method && re.test(pathname)) || [];
    const found = what && routes.find((r) => r[2] === what)[1].exec(pathname);
    const [id, no] = found ? found.slice(1) : [];
    j41.hits.push([what, id, no].filter(Boolean).join(' '));
    const send = (a) => {
      if (a === 'drop') { res.destroy(); return; }
      const { status = 200, code, retryAfter, data, ...more } = a;
      res.writeHead(status, { 'content-type': 'application/json', ...(retryAfter && { 'retry-after': String(retryAfter) }) });
      res.end(JSON.stringify(code ? { error: { code, message: `${code} <of Junction41>`, ...more } } : { data }));
    };
    const early = await j41.before(what, id, no, body);
    if (early) { send(early); return; }
    const answer = run ? (no ? run(id, no, body, req) : run(id, body, req)) : refusal(404, 'NO_ROUTE');
    send(await j41.after(what, id, no) || answer);
  };
  return j41;
}

// ── the seller's datasets ───────────────────────────────────────────────────

const rowsTo = (count, from = 0) => Array.from({ length: count }, (_, i) => `${JSON.stringify({ n: from + i, color: i % 2 ? 'red' : 'green', text: `row ${from + i}` })}\n`).join('');

/** The copy that buildEdition makes of more than 2,000,000 rows. It would first make leaves for them all, for a minute. */
function copyWithoutRoot({ agentDir, id, edition, fields, rows, source }) {
  const dir = path.join(agentDir, 'datasets', 'editions', id, String(edition));
  const content = fs.readFileSync(source);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'rows.jsonl'), content);
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
    v: 1, datasetId: id, number: edition, kind: 'rows', rows, bytes: content.length, sha256: sha256(content), fields, date: '2026-12-16',
  }));
}

/**
 * What `datasets publish` leaves: the copies, editions.json and the catalog. Each dataset: {id, edition, content, kind?,
 * price?, wholePrice?, currency?, fields?, status?, rowsWithoutRoot?}. Without `content` the copy that is there is published again.
 */
async function publish(agentDir, datasets, now = () => new Date()) {
  const records = [];
  for (const { id, edition = 1, content, kind = 'rows', price, wholePrice, currency = 'VRSCTEST', fields = kind === 'rows' ? FIELDS : [], status = 'active', rowsWithoutRoot } of datasets) {
    const source = path.join(agentDir, `${id}.${kind === 'rows' ? 'jsonl' : 'bin'}`);
    if (content !== undefined) fs.writeFileSync(source, content);
    if (rowsWithoutRoot) copyWithoutRoot({ agentDir, id, edition, fields, rows: rowsWithoutRoot, source });
    const copy = content === undefined || rowsWithoutRoot ? readEdition(agentDir, id, edition)
      : await buildEdition({ agentDir, dataset: { id, kind, edition, fields }, sourceFile: source, now });
    records.push({
      datasetId: id, title: 'T', description: '', kind, rows: copy.rows, bytes: copy.bytes, fields, status,
      ...(price && { pricing: { currency, amount: price } }), ...(wholePrice && { wholePrice: { currency, amount: wholePrice } }),
      ...(kind === 'file' && { fileName: 'a.txt', mediaType: 'text/plain' }),
      edition: { number: edition, date: copy.date, sha256: copy.sha256, ...(copy.rowsRoot && { rowsRoot: copy.rowsRoot }) },
    });
  }
  const { bytes } = buildCatalog(records);
  fs.mkdirSync(path.dirname(catalogPathFor(agentDir)), { recursive: true });
  fs.writeFileSync(editionsRecordPath(agentDir), JSON.stringify(editionsToRemember(agentDir, validateCatalog(bytes).datasets, now)));
  fs.writeFileSync(catalogPathFor(agentDir), bytes);
}

// ── the hire ────────────────────────────────────────────────────────────────

/** The text that a buyer signs: the backend's generateJobRequestMessage. */
function hireText({ to, description = 'SovData', amount, currency = 'VRSCTEST', fee = amount * 0.05, termsHash, deadline = 'None', ts = Math.floor(Date.now() / 1000), payment = 'prepay' }) {
  const agree = { prepay: 'pay upfront before work begins.', postpay: 'pay upon delivery.', split: 'split payment (50% upfront, 50% on delivery).' }[payment];
  return `J41-JOB|To:${to}|Desc:${description}|Amt:${Number(amount).toFixed(4)} ${currency}|Fee:${fee.toFixed(4)} ${currency}|Pay:${payment}|SovGuard:no`
    + `|Retain:none|Train:no|3rdParty:no|DelAttest:yes${termsHash ? `|DataFilter:${termsHash}` : ''}|Deadline:${deadline}|Ts:${ts}|I request this job and agree to ${agree}`;
}

/** The hash of a job: the backend's generateJobHash, for a hire with terms. */
const jobHash = (buyer, seller, { description = 'SovData', amount, ts, termsHash }) => sha256(`${buyer}:${seller}:${description}:${amount}:${ts}:${termsHash}`).slice(0, 32);

/** An identity's `signdata` over a text, as Verus Mobile signs. */
const signdata = ({ wif, iAddress }, text) => signDatahashOffline({ wif, signerIAddress: iAddress, datahashHex: sha256(text), blockHeight: CHAIN.blocks, network: NETWORK });

/**
 * A buyer's hire, as Junction41 has it when it is new. `signed` changes the text's parts before it is signed, `terms` the
 * terms, `spell(canonical)` their spelling, and `change(view)` what Junction41 says.
 */
async function hire(world, { dataset = 'apples', question = { buy: 'rows', where: [] }, signed = {}, terms: own = {}, form = 'signmessage', signer, change = () => {}, spell = (canonical) => canonical, record, currency = 'VRSCTEST', buyer = world.buyer } = {}) {
  const { agent, agentDir, j41 } = world;
  const from = record || recordsOnSale(agentDir, dataset)[0];
  const copy = readEdition(agentDir, dataset, from.edition.number);
  const asked = checkQuestion(question, from.fields);
  const { rows, bytes } = await runQuestion({ edition: copy, question: asked.question, fields: from.fields });
  const sale = (world.sales = (world.sales || 0) + 1);
  const lib = await sharedVerusLib();
  const key = lib.zGetEncryptionAddress(buyer.seed, iAddressHash(buyer.iAddress), iAddressHash(agent.iAddress), sale);
  const input = {
    v: 2, dataset, edition: from.edition.number, editionSha256: from.edition.sha256, ...asked.question, ...(asked.question.buy === 'rows' && { rows }),
    price: (asked.question.buy === 'whole' ? from.wholePrice : from.pricing).amount, sale, sealTo: toHex(key.address), ...own,
  };
  const made = saleTerms(input, from, hashes);
  if (!made.ok) throw new Error(made.message);
  const canonical = spell(made.canonical);
  const hash = sha256(canonical);
  const amount = Number(saleAmount(made.terms));
  const facts = { to: agent.iAddress, amount, currency, termsHash: hash, ts: Math.floor(Date.now() / 1000), ...signed };
  const text = hireText(facts);
  const by = signer || buyer;
  const id = crypto.randomUUID();
  const view = {
    id, jobHash: jobHash(buyer.iAddress, agent.iAddress, facts), buyerVerusId: buyer.iAddress, sellerVerusId: agent.iAddress, serviceType: 'dataset', status: 'requested',
    amount, currency, description: 'SovData', timestamps: { created: new Date().toISOString() }, payment: { address: null, txid: null, verified: false, platformFeeTxid: null },
    datasetTerms: { v: 2, datasetId: dataset, canonical, hash },
    sale: {
      stage: 'hired', sale, sealTo: made.terms.sealTo, edition: made.terms.edition, editionSha256: made.terms.editionSha256, buy: made.terms.buy, rows, bytes, price: made.terms.price,
      hire: { text, form, signature: form === 'signdata' ? signdata(by, text) : signMessage(by.wif, text, NETWORK) }, manifestHash: null, declineReason: null, declineNote: null,
    },
  };
  change(view);
  const job = { view, parts: new Map(), expected: { jobHash: view.jobHash, termsHash: made.hash, terms: made.terms, rows, bytes }, record: from, ivk: key.ivk };
  j41.jobs.set(id, job);
  return job;
}

/** The same job once more under another number: what the buyer signed once, Junction41 asks for twice. */
function again(world, { view, ...job }) {
  const { sale, ...same } = structuredClone(view);
  const twin = { ...job, view: { ...same, id: crypto.randomUUID(), sale: { ...sale, stage: 'hired' } }, parts: new Map() };
  world.j41.jobs.set(twin.view.id, twin);
  return twin;
}

/** What the buyer gets when they open the stored parts: {content, proof, manifest}. */
async function openSale(job) {
  const parts = [...job.parts].sort(([a], [b]) => a - b).map(([, p]) => new Uint8Array(p.bytes));
  return { ...openDelivery(await sharedVerusLib(), job.ivk, job.manifest, parts, hashes), manifest: job.manifest };
}

// ── the world ───────────────────────────────────────────────────────────────

/** What createSaleSeller is given in the program, for one agent. */
function sellerOptions({ agent, agentDir, j41Url, chainUrl, maxRetries = 1 }) {
  const client = new J41Client({ apiUrl: j41Url, sessionToken: 'test-session', maxRetries });
  const keyChecker = createKeyChecker({ j41: j41Source(client), chainvue: rpcChainSource({ url: chainUrl, network: NETWORK }), client, state: null, network: NETWORK });
  return {
    agents: () => [agent], agentDir: () => agentDir, client: () => client, keyChecker: () => keyChecker,
    sign: ({ wif }, message) => signMessage(wif, message, NETWORK), network: NETWORK, scanGate: createScanGate(),
  };
}

async function createWorld(root) {
  const identities = createIdentities();
  const agent = { id: 'agent-1', ...newIdentity('shop') };
  const buyer = newBuyer('buyer');
  for (const who of [agent, buyer]) identities.add(who);
  const agentDir = path.join(root, agent.id);
  fs.mkdirSync(agentDir, { recursive: true });
  const [chain, j41] = [await serveChain(identities), await serveJunction41(identities)];
  return {
    agent, buyer, agentDir, identities, chain, j41,
    options: () => sellerOptions({ agent, agentDir, j41Url: j41.url, chainUrl: chain.url }),
    close: () => Promise.all([chain.close(), j41.close()]),
  };
}

module.exports = {
  createWorld, createSaleRoutes, sellerOptions, publish, hire, again, hireText, jobHash, openSale, rowsTo, newIdentity, newBuyer, sha256, FIELDS, NETWORK,
};
