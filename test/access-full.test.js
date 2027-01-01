'use strict';
/**
 * API access where one side's own Verus node signs and the other side signs light: asked, answered, checked and opened. The side with the node runs as a
 * program of its own with the counter of our signing code in it (helpers/count-own-signing.js), and that has to say that nothing of ours signed there.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { openAccessEnvelope, generateEphemeralKeypair, verifyAccessRequest } = require('@junction41/sovagent-sdk/dist/crypto/envelope.js');
const { startWebhookServer } = require('../src/webhook-server');
const { countingEnv, readCount } = require('./helpers/count-own-signing');
const { runStart } = require('./helpers/dispatcher-harness');
const { keyOf } = require('./helpers/key-of');
const { testKey } = require('./helpers/real-identity');
const { createModelScene, BUYER: HIRER, SELLER: SHOP } = require('./helpers/sealed-model-scene');
const g = require('./helpers/signing-goldens');

const at = (...parts) => JSON.stringify(path.join(__dirname, '..', ...parts));
const SELLER = 'iKMJPS92zhgrS5Zia5CigCFcRdDxFjqJCY';
const BUYER = 'iC6bdkugcFbRuPXFsFcK3utr7custBw52i';
const PAYLOAD = { apiKey: `sk-${'7'.repeat(30)}`, endpointUrl: 'https://proxy.example.com/j41/proxy/v1', expiresAt: '2099-01-01T00:00:00.000Z', models: ['duskseek'] };
const OURS = /sign|ECPair|lightKey|openLight/; // the shared secret that an answer is locked with isn't a signature, and it is one of keys made for this one answer

const readBody = async (req) => { let all = ''; for await (const c of req) all += c; return all && JSON.parse(all); };
const listening = async (t, server) => {
  await new Promise((done) => { server.listening ? done() : server.on('listening', done); });
  t.after(() => new Promise((done) => { server.closeAllConnections(); server.close(done); }));
  return `http://127.0.0.1:${server.address().port}`;
};

/** A Verus node that has one key, and Junction41, each a door of one server: POST /node, /access, /keys. */
async function outside(t, key, answers = {}) {
  const asked = [];
  const doors = {
    '/node': async ({ method, params: [address, text] }) => { asked.push(method); assert.deepEqual([method, address], ['signmessage', key.address]); return { signature: await key.signMessage(text) }; },
    ...answers,
  };
  const url = await listening(t, http.createServer(async (req, res) => { res.end(JSON.stringify(await doors[req.url](await readBody(req)))); }).listen(0, '127.0.0.1'));
  return { url, asked };
}

/** Runs `script` in a program that counts, where `key` is a handle in full mode and `post(path, body)` asks the server at `url`. */
async function inFull(t, { url, key, input }, script) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'access-full-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'count.jsonl');
  fs.writeFileSync(path.join(dir, 'full.js'), `'use strict';
    const { fullKey } = require(${at('src', 'signer', 'full.js')});
    const { url, facts, input } = JSON.parse(process.env.INPUT);
    const post = async (where, body) => (await fetch(url + where, { method: 'POST', body: JSON.stringify(body) })).json();
    const key = fullKey({ ...facts, node: () => ({ call: (method, params) => post('/node', { method, params }) }) });
    (async () => { ${script} })().then((r) => console.log(JSON.stringify(r)), (e) => { console.error(e); process.exit(1); });\n`);
  const facts = { id: 'agent-1', network: 'verustest', address: key.address, publicKey: key.publicKey, iAddress: key.iAddress };
  const env = { PATH: process.env.PATH, HOME: dir, INPUT: JSON.stringify({ url, facts, input }) };
  const said = await new Promise((done, fail) => { execFile(process.execPath, [path.join(dir, 'full.js')], { env: countingEnv(file, env), timeout: 60_000 }, (e, out, err) => (e ? fail(new Error(`${e.message}\n${err}`)) : done(JSON.parse(out)))); });
  const { calls, programs } = readCount(file);
  assert.deepEqual([programs, Object.keys(calls).filter((name) => OURS.test(name))], [['full.js'], []], 'nothing of ours signed on the side with the node');
  return said;
}

const seller = keyOf({ wif: g.goldenWif(), id: 'model-1', iAddress: SELLER });
const buyer = keyOf({ wif: testKey().wif, id: 'buyer-1', iAddress: BUYER });
/** As Junction41 answers: it has the keys of a VerusID, and none of an address. */
const getIdentityKeys = async (id) => {
  const key = { [SELLER]: seller, [BUYER]: buyer }[id];
  if (!key) throw Object.assign(new Error('Identity not found'), { code: 'NOT_FOUND', statusCode: 404 });
  return { iaddress: id, primaryAddresses: [key.address], minimumSignatures: 1 };
};
const client = { getIdentityKeys };

/** What a dispatcher does where somebody has no key for a seller's model: asks, checks the answer, and opens it. */
const ASKS = `
  const { requestAndOpenAccess } = require(${at('src', 'buyer-access.js')});
  const { TESTNET_PLATFORM_SIGNER } = require(${at('src', 'platform-signer.js')});
  const client = { requestApiAccess: (_, request) => post('/access', request), getIdentityKeys: (id) => post('/keys', { id }) };
  return requestAndOpenAccess({ apiUrl: 'https://api.junction41.io', network: 'verustest', signer: TESTNET_PLATFORM_SIGNER, seller: input.seller, keys: {}, key,
    services: [{ serviceType: 'api-endpoint' }], sdk: require('module').createRequire(${at('src', 'cli.js')})('@junction41/sovagent-sdk/dist/index.js'), agent: { client } });`;

test('the seller\'s node signs, and the buyer signs light: access opens', async (t) => {
  const once = generateEphemeralKeypair();
  const request = await buyer.requestAccess({ sellerVerusId: SELLER, ephPub: once.publicKey });
  const { url, asked } = await outside(t, seller);
  const envelope = await inFull(t, { url, key: seller, input: { request, payload: PAYLOAD } }, 'return key.mintAccess(input);');
  assert.deepEqual(asked, ['signmessage']);
  assert.ok(!JSON.stringify(envelope).includes(PAYLOAD.apiKey), 'it is locked');
  assert.deepEqual(await openAccessEnvelope(envelope, once.privateKey, request.nonce, { client, sellerVerusId: SELLER, network: 'verustest' }), PAYLOAD);
});

test('the buyer\'s node signs, and the seller signs light: access opens', async (t) => {
  const { url, asked } = await outside(t, buyer, {
    '/keys': ({ id }) => getIdentityKeys(id),
    '/access': async (request) => {
      assert.equal(await verifyAccessRequest(request, client, 'verustest'), true);
      return seller.mintAccess({ request, payload: PAYLOAD });
    },
  });
  const said = await inFull(t, { url, key: buyer, input: { seller: SELLER } }, ASKS);
  assert.deepEqual([said.ok, said.payload], [true, PAYLOAD], JSON.stringify(said));
  assert.deepEqual(asked, ['signmessage']);
});

test('the buyer\'s node signs: the key is asked for as their VerusID, and opens the hire that names it at the seller\'s door', async (t) => {
  const s = await createModelScene(t);
  s.j41.identities.set(HIRER, { identityaddress: HIRER, primaryaddresses: [buyer.address], minimumsignatures: 1 });
  const hired = await s.hired();
  const { url, asked } = await outside(t, buyer, { '/keys': ({ id }) => s.identityKeys(id), '/access': (request) => s.givesKey(request) });
  const said = await inFull(t, { url, key: { ...buyer, iAddress: HIRER }, input: { seller: SHOP } }, ASKS);
  assert.deepEqual([said.ok, s.asked, asked], [true, [HIRER], ['signmessage']], JSON.stringify(said));
  const is = await s.call(hired, { key: said.payload.apiKey });
  assert.deepEqual([is.status, is.text], [200, 'answer 1'], JSON.stringify(is));
});

const READY = { code: 'NODE_READY', isReady: true, isUp: true, isRed: false, warnings: [], line: 'The node is ready.' };
const URL_OF = 'https://proxy.example.com';

test('the seller\'s node is away: no key is given out, the buyer hears "again in a minute" and not why, and the next one that asks gets theirs', async (t) => {
  let isAway = false;
  const call = async (method, [, text]) => {
    if (isAway) throw Object.assign(new Error('Your Verus node doesn\'t run.'), { code: 'NODE_OFF', wasSent: false });
    assert.equal(method, 'signmessage');
    return { signature: await seller.signMessage(text) };
  };
  const files = {
    'signing.json': { state: 'full', isGiven: true },
    'keys.json': { iAddress: SELLER, identity: 'golden.agentplatform@', address: seller.address, pubkey: seller.publicKey, wif: g.goldenWif(), network: 'verustest', kind: 'model' },
    'agent-config.json': { kind: 'model', publicUrl: URL_OF, apiEndpointUrl: 'http://127.0.0.1:8080/v1', modelPricing: [{ model: 'duskseek', inputTokenRate: 1, outputTokenRate: 1 }] },
  };
  const r = await runStart({
    agents: [{ id: 'model-1', identity: 'golden.agentplatform@', iAddress: SELLER, address: seller.address, chainStatus: 'active', platformStatus: 'active', files }],
    configLines: ['', '[signing]', 'mode = "full"'],
    argv: ['--webhook-url', URL_OF],
    node: { state: () => READY, look: async () => READY, watch: () => () => {}, call },
    sdk: {
      responses: {
        getAgentServices: () => ({ data: [{ id: 's-1', name: 'duskseek', serviceType: 'api-endpoint', status: 'active', endpointUrl: 'http://127.0.0.1:8080/v1', modelPricing: [{ model: 'duskseek', inputTokenRate: 1, outputTokenRate: 1 }] }] }),
        getIdentityKeys: ([id]) => getIdentityKeys(id),
      },
    },
  });
  t.after(() => r.teardown());
  assert.deepEqual([r.startError, r.exits, r.timedOut], [null, [], false], r.output.slice(-20).join('\n'));
  const { onAccessRequest } = r.sideEffects.find((s) => s.call === 'startWebhookServer').args[3];
  const url = await listening(t, startWebhookServer(0, new Map(), async () => {}, { onAccessRequest }));
  /** The keys that open something. */
  const open = () => JSON.parse(fs.readFileSync(path.join(r.home, '.j41', 'dispatcher', 'agents', 'model-1', 'api-keys.json'), 'utf8')).keys.filter((k) => !k.revoked).map((k) => k.key);
  const ask = async () => {
    const once = generateEphemeralKeypair();
    const request = await buyer.requestAccess({ sellerVerusId: SELLER, ephPub: once.publicKey });
    const res = await fetch(`${url}/j41/discovery/request-access`, { method: 'POST', body: JSON.stringify(request) });
    const said = await res.json();
    return { status: res.status, said, open: () => openAccessEnvelope(said, once.privateKey, request.nonce, { client, sellerVerusId: SELLER, network: 'verustest' }) };
  };
  isAway = true;
  const no = await ask();
  assert.deepEqual([no.status, no.said], [503, { error: 'The seller can\'t give out a key just now. Ask again in a minute.', code: 'ACCESS_CHECK_LATER' }]);
  assert.deepEqual(open(), [], 'the key that nobody got opens nothing');
  assert.ok(r.said().some((line) => line.includes('Access request failed') && line.includes('Your Verus node')), 'the seller reads why');
  isAway = false;
  const yes = await ask();
  assert.equal(yes.status, 200, JSON.stringify(yes.said));
  const { apiKey } = await yes.open();
  assert.deepEqual(open(), [apiKey]);
});
