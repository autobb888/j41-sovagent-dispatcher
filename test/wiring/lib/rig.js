'use strict';
// The wiring rig (from the 2B wiring audit): builds a dispatcher home, starts the REAL `cli.js start` as a child process
// against a fake Junction41, Verus node and model server on 127.0.0.1 (fj41.js), and drives it through its control API
// and its owner CLI. preload.js blocks every connection that is not loopback and stubs Docker and secure-setup. Every key
// is made here, per run. DISP=<tree> runs another source tree (default: this one); J41_WIRING_KEEP=1 keeps the homes.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const DISP = process.env.DISP || path.join(__dirname, '..', '..', '..');
const F = require('./fj41.js')(DISP);
const { testKey } = require(path.join(DISP, 'test/helpers/real-identity.js'));
const { buildLocalCatalog } = require(path.join(DISP, 'src/datasets-cli.js'));
const I = { model: 'iL8d9bavSDDCMTm8UDY2NrkbWCo5DDvvvH', buyer: 'iG711VyeYrRLBWoH88yMQuB6XFrB6TY2Km', data: 'iPiVpd42L8USkzhvXNttuQCgioesR3Xf9x' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// W3 (M8): a port is one rig's until it closes, in every run on this machine: a file named after it is made first (made
// once, whoever is first). The range is below the ports the system gives to outgoing connections. A file an hour old was
// left by a run that was killed.
// Not in os.tmpdir(): a run with a TMPDIR of its own would see nobody else's.
const PORTS = path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'j41-wiring-ports');
const [PORT_LOW, PORT_HIGH] = [20000, 32000];
const free = (port) => new Promise((r) => { const s = net.createServer(); s.once('error', () => r(false)); s.listen(port, '127.0.0.1', () => s.close(() => r(true))); });
async function freePort() {
  fs.mkdirSync(PORTS, { recursive: true });
  for (let i = 0; i < 2000; i += 1) {
    const port = PORT_LOW + crypto.randomInt(PORT_HIGH - PORT_LOW);
    const file = path.join(PORTS, String(port));
    try { if (Date.now() - fs.statSync(file).mtimeMs > 3_600_000) fs.rmSync(file, { force: true }); } catch { /* not taken */ }
    try { fs.writeFileSync(file, String(process.pid), { flag: 'wx' }); } catch { continue; }
    if (await free(port)) return port; // one in use by something else stays marked: nobody asks for it again
  }
  throw new Error('no free port for the wiring rig');
}
const releasePorts = (ports) => { for (const p of ports) fs.rmSync(path.join(PORTS, String(p)), { force: true }); };
/** One connection per call: a kept one would be the old process's after a restart. */
const httpCall = (port, method, p, token, body) => new Promise((resolve, reject) => {
  const d = body === undefined ? null : JSON.stringify(body);
  const rq = http.request({ host: '127.0.0.1', port, method, path: p, agent: false, headers: { Authorization: `Bearer ${token}`, ...(d ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(d) } : {}) } }, (rs) => {
    let s = ''; rs.on('data', (c) => { s += c; }); rs.on('end', () => { let b = s; try { b = JSON.parse(s); } catch { /* text */ } resolve({ status: rs.statusCode, headers: rs.headers, body: b }); }); });
  rq.on('error', reject); if (d) rq.write(d); rq.end();
});
const MODEL_TERMS = { modes: ['per_request', 'metered_term', 'pass'], termOptions: [{ days: 30, passPrice: '2' }], minDeposit: '0.001', capacity: { maxContracts: 5, maxConcurrent: 2 },
  unitPrice: '0.0001', tokenizer: 'j41-utf8-4', fairUse: { rps: 100, concurrent: 64, dailyUnits: 100000000 } };
const DATA_TERMS = { modes: ['per_request', 'metered_term', 'pass'], unit: 'query', unitPrice: '0.0001', minDeposit: '0', termOptions: [{ days: 30, passPrice: '1' }],
  fairUse: { rps: 100, concurrent: 64, dailyUnits: 1000 }, capacity: { maxContracts: 5, maxConcurrent: 2 } };
// Every contract mode is sold in these runs: with nothing named, none is (src/contract-modes.js).
const MODES = 'per_request,metered_term,pass';
const ROWS = [{ id: 1, color: 'red' }, { id: 2, color: 'green' }, { id: 3, color: 'red' }];

/** The agent's datasets as `datasets publish` leaves them: the copies of their editions, and the catalog that names them. */
async function publishData(agentDir) {
  const built = await buildLocalCatalog({ agentDir });
  if (!built.ok) throw new Error(`${built.code}: ${built.message}`);
  fs.writeFileSync(path.join(agentDir, 'datasets', 'catalog.json'), built.bytes);
}

async function rig(name, { who = ['model', 'data', 'buyer'], webhook = true, drainMin = 1, tune = () => {}, join = null, env = {}, allowStatus = false } = {}) {
  // join: another rig whose fake Junction41 this dispatcher shares (a second machine).
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `j41-wiring-${name}-`));
  const dir = path.join(home, '.j41', 'dispatcher');
  fs.mkdirSync(path.join(dir, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(home, '.j41', 'dispatcher-security-initialized'), '');
  const ports = { webhook: await freePort(), api: await freePort(), health: await freePort(), egress: await freePort() };
  const endpoint = `http://127.0.0.1:${ports.webhook}`;
  const mt = F.parseContractTerms(MODEL_TERMS, 'model'); const dt = F.parseContractTerms(DATA_TERMS, 'data');
  if (!mt || !dt) throw new Error('terms do not parse');
  const agents = who.map((w) => ({ w, id: `agent-${w}`, iAddress: I[w], identity: `${w}er.agentplatform@`, ...testKey(), endpoint: w === 'buyer' ? null : endpoint }));
  const A = Object.fromEntries(agents.map((a) => [a.w, a]));
  const services = join ? join.services : []; const datasets = join ? join.datasets : [];
  const entry = (n, type, over) => ({ name: n, description: n, price: 0.0001, currency: 'VRSCTEST', category: 'x', turnaround: '', serviceType: type, sovguard: false, ...over });
  if (A.model) {
    const e = entry('Model one', 'api-endpoint', { contractTerms: mt });
    A.model.cmm = { [F.VK.services]: F.dd(F.VK.services, [e]), [F.VK.networkEndpoints]: F.dd(F.VK.networkEndpoints, [endpoint]) };
    services.push({ id: 'svc-model-1', verusId: I.model, ...e, termsHash: F.termsHash(mt), status: 'active', agentName: 'modeler' });
  }
  if (A.data) {
    const e = entry('Fruit data', 'dataset', { price: 0 });
    A.data.cmm = { [F.VK.services]: F.dd(F.VK.services, [e]), [F.VK.networkEndpoints]: F.dd(F.VK.networkEndpoints, [endpoint]) };
    services.push({ id: 'svc-data-1', verusId: I.data, ...e, status: 'active', agentName: 'dataer' });
    datasets.push({ seller: I.data, sellerName: 'dataer', datasetId: 'apples', title: 'Apples', description: 'Apples by colour', rows: 3, bytes: 100, fields: [{ name: 'id', type: 'number' }, { name: 'color', type: 'string' }],
      pricing: { currency: 'VRSCTEST', amount: '0.0001' }, contractTerms: dt, contractTermsHash: F.termsHash(dt), serviceId: 'svc-data-1', catalogState: 'verified' });
  }
  if (A.buyer) A.buyer.cmm = {};
  if (join) join.allAgents.push(...agents);
  const allAgents = join ? join.allAgents : agents.slice();
  const j = join ? join.j : await F.start({ agents: allAgents, services, datasets, log: (l) => console.log(l) });
  if (join) for (const a of agents) j.byI.set(a.iAddress, a);
  for (const a of agents) {
    const ad = path.join(dir, 'agents', a.id);
    fs.mkdirSync(ad, { recursive: true });
    fs.writeFileSync(path.join(ad, 'keys.json'), JSON.stringify({ identity: a.identity, iAddress: a.iAddress, address: a.address, wif: a.wif, network: 'verustest', ...(a.w === 'data' ? { kind: 'data' } : {}) }), { mode: 0o600 });
    fs.writeFileSync(path.join(ad, 'finalize-state.json'), JSON.stringify({ stage: 'ready' }));
    if (a.w === 'model') fs.writeFileSync(path.join(ad, 'agent-config.json'), JSON.stringify({ apiEndpointUrl: j.modelUrl, publicUrl: endpoint, modelPricing: [{ model: 'm', inputTokenRate: 0.0001, outputTokenRate: 0.0001 }] }));
    if (a.w === 'data') {
      fs.writeFileSync(path.join(ad, 'rows.json'), JSON.stringify({ items: ROWS }));
      fs.writeFileSync(path.join(ad, 'agent-config.json'), JSON.stringify({ website: 'https://fruit.example.com', datasets: [{ id: 'apples', file: 'rows.json', title: 'Apples', edition: 1, fields: datasets[0].fields, price: { currency: 'VRSCTEST', amount: '0.0001' }, contract_terms: DATA_TERMS }] }));
      await publishData(ad);
    }
  }
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ runtime: 'local', drainTimeoutMin: drainMin }));
  fs.writeFileSync(path.join(dir, 'config.toml'), `[platform]\napi_url = "${j.url}"\nnetwork = "verustest"\n[runtime]\nhealth_port = ${ports.health}\ncontrol_api_port = ${ports.api}\nrequire_finalize = false\nallow_local_upstream = true\n[fee_sweep]\nenabled = false\n[refund_limits]\ncooldown_ms = 1000\n[chain]\nrpc_url = "${j.nodeUrl}"\n`, { mode: 0o600 });
  const r = { j, A, services, datasets, allAgents, env, home, dir, ports, name, out: '', child: null, endpoint, F };
  tune(r);
  r.start = async ({ until = true } = {}) => {
    r.out = '';
    r.child = spawn(process.execPath, ['-r', path.join(__dirname, 'preload.js'), path.join(DISP, 'src/cli.js'), 'start', '--dev-unsafe', ...(webhook ? ['--webhook-url', endpoint, '--webhook-port', String(ports.webhook)] : [])], {
      cwd: home, env: { PATH: `${path.join(__dirname, 'bin')}:${process.env.PATH}`, HOME: home, J41_EGRESS_PROXY_PORT: String(ports.egress), J41_SIGNING_BROKER: '0', J41_CONTRACT_MODES: MODES, ...(allowStatus ? {} : { J41_NO_STATUS_TOGGLE: '1' }), J41_ALLOW_INSECURE: '1', ...(r.env || {}) }, stdio: ['ignore', 'pipe', 'pipe'] });
    const add = (c) => { r.out += c; };
    r.child.stdout.on('data', add); r.child.stderr.on('data', add);
    r.child.on('exit', (code, sig) => { r.exited = { code, sig, at: Date.now() }; });
    r.exited = null;
    if (until) await r.until(() => /Startup complete/.test(r.out), 60000, 'boot');
  };
  r.until = async (fn, ms = 20000, what = 'condition') => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (r.exited && what === 'boot') throw new Error(`dispatcher exited ${JSON.stringify(r.exited)}\n${r.out.slice(-3000)}`); if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}\n${r.out.slice(-2500)}`); await sleep(50); } };
  r.kill = async (sig = 'SIGKILL') => { if (!r.child || r.exited) return; r.child.kill(sig); await r.until(() => r.exited, 180000, 'exit'); };
  /** Nobody listens: that is a dispatcher that has ended (it says so at the start if its port is taken). Killed for want of memory it leaves no word. */
  r.call = (method, p, token, body) => httpCall(ports.api, method, p, token, body).catch(async (e) => {
    for (let i = 0; i < 20 && !r.exited; i += 1) await sleep(50);
    e.message += `; the dispatcher ${r.exited ? `has ended: ${JSON.stringify(r.exited)}` : 'still runs'}\n${r.out.slice(-2500)}`;
    throw e;
  });
  r.cli = (...args) => new Promise((resolve) => {
    const c = spawn(process.execPath, ['-r', path.join(__dirname, 'preload.js'), path.join(DISP, 'src/cli.js'), ...args], { cwd: home, env: { PATH: `${path.join(__dirname, 'bin')}:${process.env.PATH}`, HOME: home, J41_ALLOW_INSECURE: '1', J41_SIGNING_BROKER: '0', J41_CONTRACT_MODES: MODES }, stdio: ['ignore', 'pipe', 'pipe'] });
    let o = ''; c.stdout.on('data', (x) => { o += x; }); c.stderr.on('data', (x) => { o += x; });
    const t = setTimeout(() => c.kill('SIGKILL'), 25000);
    c.on('exit', (code) => { clearTimeout(t); resolve({ code, out: o }); });
  });
  r.owner = () => fs.readFileSync(path.join(dir, 'control.token'), 'utf8').trim();
  r.harness = async (rules) => {
    const h = await r.call('POST', '/v1/owner/harnesses', r.owner(), { name: 'probe', buyerAgent: 'agent-buyer' });
    if (h.status !== 200) throw new Error(`harness ${JSON.stringify(h.body)}`);
    const { harness, token } = h.body.data;
    const b = await r.call('PUT', `/v1/owner/harnesses/${harness.id}/buylist`, r.owner(), { rules });
    if (b.status !== 200) throw new Error(`buylist ${JSON.stringify(b.body)}`);
    r.token = token; return token;
  };
  r.rule = (kind, over = {}) => ({ effect: 'allow', kind, seller: 'any', listing: 'any', modes: ['metered_term', 'per_request', 'pass'], maxTotal: '5', dailyCap: '20', ...over });
  let key = 0;
  r.buy = (kind, over = {}) => r.call('POST', '/v1/harness/requests', r.token, { idempotencyKey: `k${++key}-${Date.now()}`, kind, seller: I[kind], listingId: `svc-${kind}-1`, mode: 'metered_term', term: 30, deposit: kind === 'data' ? '0.01' : '0.5', budget: '2', ...(kind === 'data' ? { datasetId: 'apples' } : {}), ...over });
  r.req = async (id) => (await r.call('GET', `/v1/harness/requests/${id}`, r.token)).body.data;
  r.settled = (id, ms = 30000) => r.until(async () => { const q = await r.req(id); return q && !['in_progress', 'pending_approval'].includes(q.state) ? q : null; }, ms, `request ${id}`);
  /** The data agent's one dataset, retired in its config and its published catalog (as `datasets retire` leaves them). */
  r.retireData = async () => {
    const ad = path.join(dir, 'agents', 'agent-data');
    const cfg = path.join(ad, 'agent-config.json');
    const c = JSON.parse(fs.readFileSync(cfg, 'utf8'));
    for (const d of c.datasets) d.status = 'retired';
    fs.writeFileSync(cfg, JSON.stringify(c));
    await publishData(ad);
  };
  r.chat = (alias = 'm1') => r.call('POST', `/v1/harness/models/${alias}/v1/chat/completions`, r.token, { model: 'm', messages: [{ role: 'user', content: 'hi there' }] });
  r.query = (nonce, where = [{ field: 'color', op: 'eq', value: 'red' }]) => r.call('POST', `/v1/harness/contracts/${nonce}/query`, r.token, { where });
  r.contract = async (nonce) => (await r.call('GET', `/v1/harness/contracts/${nonce}`, r.token)).body.data;
  r.end = (nonce) => r.call('POST', `/v1/owner/contracts/${nonce}/end`, r.owner(), {});
  /** Buy and wait for the request to be settled: {request, contract (Junction41's record)}. */
  r.bought = async (kind, over, ms) => {
    const b = await r.buy(kind, over);
    if (!b.body.data) throw new Error(`request refused ${JSON.stringify(b)}`);
    const request = await r.settled(b.body.data.requestId, ms);
    return { request, contract: [...j.contracts.values()].filter((c) => c.kind === kind).pop() || null };
  };
  /** A contract's record as it is on this dispatcher's disk. */
  r.disk = (w, nonce) => JSON.parse(fs.readFileSync(path.join(dir, 'agents', `agent-${w}`, 'contracts', `${nonce}.json`), 'utf8'));
  r.grep = (re) => r.out.split('\n').filter((l) => re.test(l));
  r.close = async () => {
    await r.kill();
    if (!join) j.close();
    releasePorts(Object.values(ports));
    if (process.env.J41_WIRING_KEEP !== '1') fs.rmSync(home, { recursive: true, force: true });
  };
  return r;
}
module.exports = { rig, sleep, I, F, DISP, freePort, releasePorts, httpCall, PORTS };
