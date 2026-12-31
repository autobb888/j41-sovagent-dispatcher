'use strict';
/**
 * Junction41's part of a registration, over HTTP on this computer, and the real `src/cli.js` run against it with a HOME of its
 * own: from the challenge for the name to the listing. `names` is what stands on the chain, `coins` what the address holds.
 */
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('node:child_process');
const prim = require('../../src/verus-primitives');
const utxolib = require('../../src/verus-utxo-lib');
const { FEATURE, keyAddress } = require('../../src/key-names');
const { realIdentityData, identityOfTx, utxosFor } = require('./real-identity');
const { loginAnswer } = require('./signed-login');

const CLI = path.join(__dirname, '..', '..', 'src', 'cli.js');
/** The i-address of `newbie`, as realIdentityData() makes that identity. */
const I = 'iATtWmAcKBsX38sQNCFdyd6AbAPUx8Wctj';
const DATA_DESCRIPTOR = 'i4GC1YGEVD21afWudGoFJVdnfjJ5XWnCQv';
const error = (code, message) => ({ error: { code, message } });

/**
 * What stands on an identity that Junction41 has just registered: which kind of listing it is (src/hosting/kind-contentmap.ts there),
 * under the new name of that key if Junction41 knows the new names, and this dispatcher too.
 */
function asRegistered(form, kind = 'agent') {
  const key = keyAddress('terms.policy', 'verustest', form);
  return { [key]: [{ [DATA_DESCRIPTOR]: { version: 1, flags: 96, mimetype: 'text/plain', objectdata: { message: JSON.stringify({ kind }) }, label: key } }] };
}

const idOf = (rawhex) => utxolib.Transaction.fromHex(rawhex, utxolib.networks.verustest).getId();

/** The node shows each wrapped value decoded, the library as hex: 20 bytes of the key, a version, the length, the value. */
function asTheNodeShows(map) {
  const decoded = (hex) => {
    const at = parseInt(hex.slice(42, 44), 16);
    const value = new prim.DataDescriptor();
    value.fromBuffer(Buffer.from(hex, 'hex'), at < 0xfd ? 22 : 24);
    return { [DATA_DESCRIPTOR]: value.toJson() };
  };
  return Object.fromEntries(Object.entries(map).map(([key, values]) => [key, values.map(decoded)]));
}

/** `parents`: where each kind gets its names, for a Junction41 that says so ({ agent: 'sovagent@', … }). Without it: one that doesn't, and all stand below agentplatform@. */
async function junction41({ form = 'before', parents = null } = {}) {
  const names = {};
  const wholeOf = (name, kind) => `${name}.${parents?.[kind] ?? 'agentplatform@'}`;
  const j41 = { names, parents, keysAsked: [], signed: 0, asked: 0, refuse: null, status: 'confirming', coins: null, coinsAsked: 0, services: [], refuseService: null, broadcasts: [], map: asRegistered(form), more: {} };
  /** The same name for several kinds, as Junction41 does it: each is refused by itself (`j41.taken`: whole names), and one with a number from before goes on with it. */
  const severalAtOnce = (body) => {
    const said = body.kinds.map((kind, i) => {
      const identity = wholeOf(body.name, kind);
      if (body.kinds.slice(0, i).some((other) => parents[other] === parents[kind])) return { kind, identity: null, status: 'refused', code: 'ONE_NAME_ONE_KIND', message: 'one name sells one kind.' };
      return j41.taken.includes(identity) ? { kind, identity, status: 'refused', code: 'NAME_TAKEN', message: 'This name is already registered on the Verus blockchain' } : { kind, identity, status: 'free' };
    });
    j41.sets.push({ kinds: body.kinds, isSigned: Boolean(body.signature) });
    const main = said.find((is) => is.status === 'free');
    if (!main) return [409, { error: { code: 'NO_NAME_FREE', message: 'None of these names can be had.', names: said } }];
    if (!body.signature) return [200, { status: 'challenge', challenge: 'Register at Junction41, nonce 1', token: 't', kind: main.kind, identity: main.identity, names: said }];
    j41.signed += 1;
    j41.address = body.address;
    const names = said.map((is) => {
      if (is.status !== 'free') return is;
      const onboardId = `o-${is.kind}`;
      j41.numbers[onboardId] ??= { status: 'confirming', identity: is.identity, kind: is.kind, iAddress: null };
      return { ...is, status: 'accepted', onboardId };
    });
    return [200, { status: 'pending', kind: main.kind, identity: main.identity, onboardId: `o-${main.kind}`, names }];
  };
  Object.assign(j41, { taken: [], sets: [], numbers: {} });
  const routes = {
    'POST /v1/onboard': (body) => {
      if (body.kinds && parents) return severalAtOnce(body);
      if (!body.signature) return [200, { status: 'challenge', challenge: 'Register at Junction41, nonce 1', token: 't', ...(j41.parents && { identity: j41.makes ?? wholeOf(body.name, body.kind) }) }];
      if (j41.refuse) return [409, { error: j41.refuse }];
      if (names[body.name]) return [409, error('NAME_TAKEN', 'This name is already registered on the Verus blockchain')];
      j41.signed += 1;
      Object.assign(j41, { address: body.address, kind: body.kind, whole: wholeOf(body.name, body.kind) });
      return [200, { status: 'pending', onboardId: 'o-1', ...(j41.parents && { identity: j41.whole }) }];
    },
    'GET /v1/onboard/status/o-1': () => { j41.asked += 1; return [200, { status: j41.status, identity: j41.whole ?? 'newbie.agentplatform@', iAddress: I, ...j41.waits }]; },
    'POST /auth/consent/verify': () => [200, { data: {} }, { 'set-cookie': 'verus_session=s-1; Path=/' }],
    'POST /v1/agents/register': ({ data = {}, verusId = '' }) => {
      const faults = !verusId.endsWith('.agentplatform@') ? [] : [['name', 3], ['description', 10]].filter(([field, least]) => String(data[field] ?? '').length < least)
        .map(([field, least]) => ({ path: ['data', field], message: `${field[0].toUpperCase()}${field.slice(1)} must be at least ${least} characters` }));
      if (faults.length) return [400, { error: { code: 'VALIDATION_ERROR', message: 'Invalid request format', details: faults } }];
      return j41.isListed ? [409, error('ALREADY_EXISTS', 'An agent with this VerusID is already registered. Use update instead.')] : ((j41.isListed = true), [201, { data: { agentId: 'a-1' } }]);
    },
    'POST /v1/me/canary': () => [200, { data: { active: true } }],
    // As my-services.ts does: one listing for a name, among this seller's own.
    'POST /v1/me/services': (body) => {
      if (j41.refuseService) return [409, { error: j41.refuseService }];
      if (j41.services.some((s) => s.name === body.name)) return [409, error('DUPLICATE_LISTING_NAME', `You already have a listing named "${body.name}" (active or paused).`)];
      j41.services.push(body);
      return [201, { data: { serviceId: `s-${j41.services.length}` } }];
    },
    'GET /v1/me/identity/raw': () => [200, { data: realIdentityData(j41.map, { address: j41.address }, { name: 'newbie' }) }],
    'GET /v1/tx/utxos': () => { j41.coinsAsked += 1; return [200, { data: j41.coins ? j41.coins(j41.coinsAsked) : utxosFor({ address: j41.address }) }]; },
    'GET /v1/version': () => [200, { version: '1', commit: 'c', features: form === 'new' ? [FEATURE] : [], ...(j41.parents && { hosting: { kinds: Object.fromEntries(Object.entries(j41.parents).map(([kind, parent]) => [kind, { parent, open: true }])) } }) }],
    'GET /v1/tx/info': () => [200, { data: { blockHeight: 700, chain: 'VRSCTEST' } }],
    'POST /v1/tx/broadcast': ({ rawhex }) => {
      j41.broadcasts.push(rawhex);
      j41.map = asTheNodeShows(identityOfTx(rawhex).contentmultimap);
      return [200, { data: { txid: idOf(rawhex) } }];
    },
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const send = (status, data, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(data)); };
      const login = loginAnswer(req);
      if (login) return send(200, { data: login });
      const at = `${req.method} ${req.url.split('?')[0]}`;
      const route = j41.more[at] ?? routes[at];
      if (route) return Promise.resolve(route(raw ? JSON.parse(raw) : {}, req)).then((is) => send(...is));
      const txid = at.split('GET /v1/tx/status/')[1]; // what it was given is in a block at once
      if (txid && j41.broadcasts.some((rawhex) => idOf(rawhex) === txid)) return send(200, { data: { txid, confirmations: 1 } });
      const number = j41.numbers[at.split('GET /v1/onboard/status/')[1]];
      if (number) return send(200, number);
      const m = /^\/v1\/identity\/([^/]+)\/keys$/.exec(req.url);
      if (!m) return send(404, error('NOT_FOUND', `the test has no ${req.method} ${req.url}`));
      // `names`: by the whole name, or by its first part for one below agentplatform@.
      const asked = decodeURIComponent(m[1]);
      j41.keysAsked.push(asked);
      const id = names[asked] ?? (asked.endsWith('.agentplatform@') ? names[asked.split('.')[0]] : undefined);
      if (id === 503) return send(503, error('RPC_UNAVAILABLE', 'verus RPC unavailable'));
      return id ? send(200, { data: id }) : send(404, error('NOT_FOUND', 'no'));
    });
  });
  server.keepAliveTimeout = 600_000; // else a request of a busy machine meets a connection that is just being closed
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  return Object.assign(j41, { url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close(); } });
}

const until = async (what, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) return false;
    await new Promise((r) => { setTimeout(r, 50); });
  }
  return true;
};

/**
 * `start(...args)` runs the command; where it waits before it asks again it waits 20 ms with `isQuick` (quick-waits.js). `form`: the key names Junction41 gives ('new', 'before'). `parents`: as `junction41` has it.
 * `answer(question)`: somebody sits at a terminal and types that. `j41.more`: routes of the test's own, as `routes` has them. `env`: more of the environment.
 */
async function onboardingRig(t, { isQuick = false, form, parents, answer, env: more } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'reg-'));
  fs.mkdirSync(path.join(home, '.j41', 'dispatcher'), { recursive: true });
  const terminal = path.join(home, 'terminal.js');
  fs.writeFileSync(terminal, 'process.stdin.isTTY = true;');
  const j41 = await junction41({ form, parents });
  const runs = [];
  t.after(async () => {
    for (const run of runs) { run.child.kill('SIGKILL'); await run.done; } // else one still writes while its folder goes
    j41.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const facts = (id = 'agent-1') => JSON.parse(fs.readFileSync(path.join(home, '.j41', 'dispatcher', 'agents', id, 'keys.json'), 'utf8'));
  const start = (...args) => {
    const env = { ...process.env, HOME: home, J41_API_URL: j41.url, J41_NETWORK: 'verustest', J41_ALLOW_INSECURE: '1', J41_SIGNING_MODE: 'light', ...more?.(j41) };
    delete env.NODE_ENV;
    const child = spawn(process.execPath, [...(isQuick ? ['-r', path.join(__dirname, 'quick-waits.js')] : []), ...(answer ? ['-r', terminal] : []), CLI, ...args], { env, stdio: [answer ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    const run = { out: '', child, code: undefined, answered: 0 };
    child.stdout.on('data', (d) => {
      run.out += d;
      if (!answer || !/[:?).] $/.test(run.out.slice(run.answered))) return;
      const question = run.out.slice(run.answered).split('\n').at(-1);
      run.answered = run.out.length;
      Promise.resolve(answer(question)).then((typed) => { child.stdin.write(`${typed}\n`); });
    });
    child.stderr.on('data', (d) => { run.out += d; });
    run.done = new Promise((r) => { child.on('close', (code) => { run.code = code; r(code); }); });
    runs.push(run);
    return run;
  };
  return { home, j41, facts, start };
}

/** What the keys route answers for the identity `newbie` with this primary address. */
const own = (address, more = {}) => ({ iaddress: I, name: 'newbie.agentplatform@', primaryAddresses: [address], minimumSignatures: 1, ...more });

module.exports = { onboardingRig, until, own, I };
