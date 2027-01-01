'use strict';
/**
 * A seller of a model's calls in sealed hires: the service of the sealed hires, the real door for calls (../../src/proxy-handler.js), and a model behind it that counts what it is
 * asked. Over the stand-in for Junction41, which can read nothing of an order or of a call.
 */
const http = require('node:http');
const { orderText } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { verifyAccessRequest } = require('@junction41/sovagent-sdk/dist/crypto/envelope.js');
const { mintApiKey } = require('../../src/api-key-manager');
const { handleProxyRequest } = require('../../src/proxy-handler');
const { createModelWay } = require('../../src/sealed-hires/model-way');
const { createModels } = require('../../src/sealed-hires/models');
const { readSession } = require('../../src/session-allowance');
const { createWayScene, BUYER, SELLER } = require('./sealed-way-scene');
const { keyOf } = require('./key-of');

const LISTING = {
  name: 'small model', description: 'Answers questions.', price: '1', currency: 'VRSCTEST', status: 'active', paymentTerms: 'prepay', serviceType: 'api-endpoint',
  modelPricing: [{ model: 'small', inputTokenRate: '0.00001', outputTokenRate: '0.00001' }],
};
/** What one call costs, in satoshis: 3 + 2 tokens. */
const ONE = 5_000;
const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
const read = (req) => new Promise((r) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => r(b)); });

/** @param {{listing?: object, door?: object, models?: object, service?: object, program?: Function}} [o] - `door`: other values of its door; `models`: what is put in the place of theirs */
async function createModelScene(t, { listing = LISTING, door = {}, ...o } = {}) {
  for (const how of ['log', 'warn', 'error']) if (!console[how].mock) t.mock.method(console, how, () => {});
  const model = { asked: 0, got: [], isDown: false };
  const upstream = http.createServer(async (req, res) => {
    const body = await read(req);
    if (model.isDown) { res.destroy(); return; }
    model.asked += 1;
    model.got.push(body);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content: `answer ${model.asked}` } }], usage: { prompt_tokens: 3, completion_tokens: 2 } }));
  });
  const upstreamPort = await listen(upstream);
  const id = `model-${upstreamPort}`; // each test has a folder of its own for the files of its hires
  const configs = new Map();
  const front = http.createServer(async (req, res) => {
    if (req.url === '/j41/health') { res.setHeader('content-type', 'application/json'); res.end('{"service":"dispatcher","status":"ok"}'); return; }
    await handleProxyRequest(req, res, configs, await read(req));
  });
  const port = await listen(front);
  t.after(() => { for (const server of [front, upstream]) { server.closeAllConnections(); server.close(); } });
  let s = null;
  configs.set(id, {
    endpointUrl: `http://127.0.0.1:${upstreamPort}/v1`, publicUrl: `http://localhost:${port}`, allowPrivate: true, identity: SELLER, iAddress: SELLER, upstreamModelAlias: {},
    modelPricing: listing.modelPricing, getJob: (jobId) => s.program.client.getJob(jobId), getIdentityKeys: (who) => s.identityKeys(who),
    cameEarly: (jobId) => { s.program.service.heard(s.program.sovagent, 'job.updated', jobId, { sealed: true }); }, ...door,
  });
  const about = { id, model, door: configs, port };
  s = await createWayScene(t, {
    kind: 'model', type: 'api-endpoint', listing, id, service: o.service, program: o.program && ((scene) => o.program(Object.assign(scene, about))), orderOf: ({ note }) => ({ text: orderText('model', note) }),
    parts(scene, p) {
      p.models = { ...createModels({ doorOf: (of) => configs.get(of) ?? null }), ...o.models };
      return { ways: { model: createModelWay(p.models) } };
    },
  });
  Object.assign(s, about);
  /** As Junction41's GET /v1/identity/:idOrName/keys: it has the keys of a VerusID, and none of an address. */
  s.identityKeys = async (who) => {
    if (who.startsWith('R')) throw Object.assign(new Error('Identity not found'), { code: 'NOT_FOUND', statusCode: 404 });
    return { iaddress: who, primaryAddresses: s.j41.identities.get(who)?.primaryaddresses ?? [], minimumSignatures: 1 };
  };
  s.asked = []; // whom each request for a key named
  s.doorUrl = `http://localhost:${port}/j41/proxy/v1`; // as the key says it
  /** The seller's program hears that somebody asks for a key: checked, made for their VerusID, and locked, as `start` does it (api-agent-door.test.js). */
  s.givesKey = async (request) => {
    s.asked.push(request.buyerVerusId);
    if (!await verifyAccessRequest(request, { getIdentityKeys: s.identityKeys }, 'verustest')) throw new Error('Buyer signature verification failed');
    return s.locked(request, mintApiKey(id, request.buyerVerusId));
  };
  s.locked = (request, { key, expiresAt }) => keyOf({ ...s.keys, iAddress: SELLER }).mintAccess({ request, payload: { apiKey: key, endpointUrl: s.doorUrl, expiresAt, models: ['small'] } });
  await s.start();
  const keys = {};
  /** One call of the buyer's, with the key that the seller's program gave them, or with one that is made here for their VerusID. */
  s.call = async ({ job }, { text = 'What is the weather?', buyer = BUYER, name = null, key = (keys[buyer] ??= mintApiKey(id, buyer).key) } = {}) => {
    const res = await fetch(`http://localhost:${port}/j41/proxy/v1/chat/completions`, {
      method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(name && { 'idempotency-key': name }) },
      body: JSON.stringify({ model: 'small', j41JobId: job.id, max_tokens: 100, messages: [{ role: 'user', content: text }] }),
    });
    const said = await res.json();
    return { status: res.status, code: said.code ?? null, text: said.choices?.[0].message.content ?? null, left: res.headers.get('x-j41-session-remaining') };
  };
  /** As `taken`, paid, and what follows from that. */
  s.hired = async (its) => { const hired = await s.taken(its); s.j41.pay(hired.job.id); await s.until(() => s.book(hired)?.sealed.isOpen || s.said(hired).code); return hired; };
  /** The hire's file, which the door goes by. */
  s.book = ({ job }) => readSession(id, job.id);
  return s;
}

module.exports = { createModelScene, LISTING, ONE, BUYER, SELLER };
