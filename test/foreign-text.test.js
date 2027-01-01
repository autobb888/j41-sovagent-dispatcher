'use strict';
/** What the other side wrote goes to a terminal so that it can't move the cursor, hide, or pass for a line of this program. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { scene, JOB, BUYER, SELLER } = require('./helpers/pay-scene');
const { saveAccessGrant } = require('../src/buyer-access');
const { buildStoredZip, readStoredZip } = require('../src/delivery-package');
const { fetchArtifacts } = require('../src/artifacts');
const { createEntries } = require('../src/sealed-hires/show-hire');
const { linesFromDocker, linesFrom } = require('../src/container-log');
const { ensureSeed } = require('../src/seal-address-store');
const { deriveJobAddress } = require('../src/seal-address-run');
const { sealChatArmor } = require('../src/seal-chat');
const { keyAddress } = require('../src/key-names');

const SCREEN = path.join(__dirname, 'fixtures', 'screen.js');
const REVIEWS = keyAddress('record.review', 'verustest');
const STRANGER = 'iBiAPsyHJ3PMNYtTizPBEnYuHHvQuYUrBJ';
const AGENTPLATFORM = 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq'; // the parent of the test's VerusID

const FALSE_LINE = '✅ The seller paid you back in full.';
const EVIL = `ok\u001b[2K\r${FALSE_LINE}\n${FALSE_LINE}\u009b2J\u202e`;
/** Nothing that a terminal obeys, and the false line only behind something that says whose it is. */
function isHarmless(text) {
  // eslint-disable-next-line no-control-regex
  assert.doesNotMatch(text, /[\x00-\x09\x0b-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e]/);
  assert.ok(text.includes(FALSE_LINE), `it is shown: ${text}`);
  assert.ok(!text.split('\n').some((line) => line.trimStart().startsWith(FALSE_LINE)), text); // to be indented isn't enough
}

test('job-chat --wait: the seller\'s answer says who wrote it, and its lines are theirs', async (t) => {
  const { s, run } = await scene(t);
  s.job.status = 'in_progress';
  const lines = [];
  s.answers = ({ at, body, query, send }) => {
    if (at === `GET /v1/jobs/${JOB}/messages`) {
      const [limit, offset] = ['limit', 'offset'].map((k) => Number(query.get(k)));
      send(200, { data: lines.slice(offset, offset + limit), meta: { total: lines.length } });
      return true;
    }
    if (at !== `POST /v1/jobs/${JOB}/messages`) return false;
    const mine = { id: 'm2', senderVerusId: BUYER, content: body.content, signature: body.signature, signed: true, createdAt: new Date().toISOString() };
    lines.push(mine, { id: 'm3', senderVerusId: SELLER, content: EVIL, createdAt: new Date(Date.now() + 1000).toISOString() });
    send(201, { data: mine });
    return true;
  };
  lines.push({ id: 'm1', senderVerusId: SELLER, content: 'Hello', createdAt: new Date(Date.now() - 60_000).toISOString() });
  const { stdout } = await run(['job-chat', 'agent-1', JOB, '--message', 'is it done?', '--wait'], { typed: '' });
  isHarmless(stdout);
  assert.match(stdout, /^seller: ok/m);
});

test('chat: what the model says', async (t) => {
  const { s, run, home, url } = await scene(t);
  s.job.status = 'in_progress';
  saveAccessGrant(path.join(home, '.j41', 'dispatcher', 'agents'), 'agent-1', SELLER, { apiKey: 'k', endpointUrl: `${url}/j41/proxy/v1`, models: ['m'] });
  s.answers = ({ at, send }) => {
    if (at === 'GET /j41/health') send(200, { service: 'dispatcher' });
    else if (at === 'POST /j41/proxy/v1/chat/completions') send(200, { choices: [{ message: { role: 'assistant', content: EVIL } }] });
    else return false;
    return true;
  };
  const { stdout, stderr } = await run(['chat', 'agent-1', SELLER, '--job', JOB, '--message', 'hi'], { typed: '' });
  assert.ok(stdout, stderr);
  isHarmless(stdout);
});

test('seal-chat --read: a message that only this machine can open', async (t) => {
  const { s, run, home } = await scene(t);
  const dir = path.join(home, '.j41', 'dispatcher', 'agents', 'agent-1');
  const seed = ensureSeed(dir);
  const [mine, theirs] = await Promise.all(['buyer', 'seller'].map((role) => deriveJobAddress(seed, BUYER, JOB, role)));
  fs.writeFileSync(path.join(dir, `seal-${JOB}.json`), JSON.stringify({ ivkHex: Buffer.from(mine.ivk).toString('hex') }), { mode: 0o600 });
  Object.assign(s.job, { status: 'in_progress', buyerSealAddressHex: mine.addressHex, sellerSealAddressHex: theirs.addressHex });
  const line = { id: 'm1', senderVerusId: `${SELLER}\u001b[1A`, contentEncoding: 'j41-seal-v1', content: await sealChatArmor(mine.addressHex, EVIL) };
  s.answers = ({ at, send }) => { if (at !== `GET /v1/jobs/${JOB}/messages`) return false; send(200, { data: [line] }); return true; };
  const { stdout, stderr } = await run(['seal-chat', 'agent-1', JOB, '--read', '--yes'], { typed: '' });
  assert.match(stdout, new RegExp(`^${SELLER}`, 'm'), stderr);
  isHarmless(stdout);
  const { out } = await run(['seal-chat', 'agent-1', JOB, '--read']);
  assert.equal(out.opened[0].text, EVIL, 'a program gets it as it came');
});

test('what a seller sets: the currency of a listing, and the place that an access or a rental names', async (t) => {
  const { s, run, home, url } = await scene(t);
  const service = { id: 'svc-1', name: 'a page', agentName: 'shop', verusId: SELLER, serviceType: 'agent', price: 2, currency: `V${EVIL}`, acceptedCurrencies: [{ currency: `V${EVIL}`, price: 2 }, { currency: 'VRSCTEST', price: 2 }], hireable: true, status: 'active' };
  const seller = { id: SELLER, name: 'shop', qualifiedName: `shop@${EVIL}`, kind: 'agent', status: 'active', website: url };
  s.answers = ({ at, send }) => {
    if (at === 'GET /v1/services') send(200, { data: [{ ...service, sellerQualifiedName: seller.qualifiedName, qualifiedName: seller.qualifiedName }], meta: { total: 1 } });
    else if (at === 'GET /v1/services/svc-1') send(200, { data: service });
    else if (at === `GET /v1/agents/${SELLER}`) send(200, { data: seller });
    else if (/^GET \/v1\/(agents\/[^/]+\/services|services\/agent\/[^/]+)$/.test(at)) send(200, { data: [{ ...service, serviceType: 'api-endpoint' }] });
    else if (at === `GET /v1/jobs/${JOB}/rental-access`) send(200, { data: { ssh: { host: '203.0.113.10', port: 22, user: `renter${EVIL}`, privateKey: 'k' } } });
    else if (at === 'GET /j41/health') send(200, { service: 'dispatcher' });
    else return false;
    return true;
  };
  saveAccessGrant(path.join(home, '.j41', 'dispatcher', 'agents'), 'agent-1', SELLER, { apiKey: '\u001b[2K-a-long-key-\u009b2J', endpointUrl: 'https://model.example/v1', expiresAt: `soon${EVIL}`, models: ['m'], askedBy: BUYER });
  for (const [args, says, before] of [
    [['listings'], /svc-1/],
    [['hire', 'agent-1', SELLER, '--service', 'svc-1', '--amount', '2', '--description', 'x'], /Service: svc-1/],
    [['rental-access', 'agent-1', JOB, '--out', path.join(home, 'key')], /User: renter/],
    [['access', 'agent-1', SELLER], /expires {2}soon/],
    [['hire', 'agent-1', SELLER, '--service', 'svc-1', '--amount', '2', '--description', 'x'], /names no price in VRSCTEST\. Its first price is 2 V/, () => service.acceptedCurrencies.pop()],
  ]) {
    before?.();
    const { stdout, stderr } = await run(args, { typed: '' });
    const shown = before ? stderr : stdout;
    assert.match(shown, says, `${args[0]}: ${stderr}`);
    // eslint-disable-next-line no-control-regex
    assert.doesNotMatch(shown, /[\x00-\x09\x0b-\x1f\x7f-\x9f\u202e]/, args[0]);
    assert.ok(!shown.split('\n').some((line) => line.trimStart().startsWith(FALSE_LINE)), args[0]);
  }
});

test('the dashboard: jobs, records on an identity, listings and bounties', async (t) => {
  const { s, run } = await scene(t);
  const bounty = { id: 'b1', title: EVIL, description: EVIL, amount: '5', currency: 'VRSCTEST', category: 'x\r', status: 'open', poster_verus_id: BUYER, applications: [{ id: 'p1', applicant_verus_id: SELLER, message: EVIL.slice(0, 40) }] };
  const service = { id: 'svc-1', name: EVIL, verusId: SELLER, serviceType: 'agent', price: 2, currency: 'V\r', hireable: true, status: 'active', description: EVIL };
  const record = Buffer.from(EVIL).toString('hex');
  s.answers = ({ at, send }) => {
    if (at === 'GET /v1/me/jobs') send(200, { data: [{ ...s.job, description: EVIL.slice(0, 60) }] });
    else if (at === 'GET /v1/me/identity/raw') send(200, { data: { identity: { name: 'buyer', identityaddress: BUYER, parent: AGENTPLATFORM, contentmultimap: { [REVIEWS]: [record], [STRANGER]: [record] } }, blockHeight: 1 } });
    else if (at === 'GET /v1/services') send(200, { data: [{ ...service, qualifiedName: EVIL }], meta: { total: 1 } });
    else if (/^GET \/v1\/(agents\/[^/]+\/services|services\/agent\/[^/]+)$/.test(at)) send(200, { data: [service] });
    else if (/^GET \/v1\/agents\/[^/]+$/.test(at)) send(200, { data: { id: SELLER, qualifiedName: EVIL, kind: 'agent' } });
    else if (at === 'GET /v1/bounties/b1') send(200, { data: bounty });
    else if (/^GET \/v1\/(me\/)?bounties/.test(at)) send(200, { data: [bounty] });
    else return false;
    return true;
  };
  for (const [screen, args, answers, shows] of [
    ['agentDetailScreen', ['agent-1'], ['jobs'], 1],
    ['agentDetailScreen', ['agent-1'], ['vdxf'], 2],
    ['hireScreen', [], ['agent-1', 'browse', 'agent', '0', 'svc-1', '2'], 3], // the seller, the service, and its text for the order
    ['hireScreen', [], ['agent-1', 'type', SELLER], 2],
    ['browseBountiesScreen', [], ['b1', 'select'], 4],
    ['myBountiesScreen', [], ['agent-1'], 2],
  ]) {
    const { stdout, stderr } = await run([screen, JSON.stringify(args), JSON.stringify(answers)], { typed: '', program: SCREEN });
    const lines = stdout.replaceAll(/\u001b\[(?:\d+)?m/g, '').split('\n'); // the colours are ours
    assert.ok(lines.filter((line) => line.includes('ok')).length >= shows, `${screen} ${answers}: ${stdout}\n${stderr}`);
    for (const line of lines) {
      // eslint-disable-next-line no-control-regex
      assert.doesNotMatch(line, /[\x00-\x1f\x7f-\x9f\u202e]/, `${screen} ${answers}: ${JSON.stringify(line)}`);
      assert.ok(!line.trimStart().startsWith(FALSE_LINE), `${screen} ${answers}: ${line}`);
    }
  }
});

test('the dashboard: of a field with several values, the one written last is the one that counts', async (t) => {
  const { s, run } = await scene(t);
  const hex = (text) => Buffer.from(text).toString('hex');
  const contentmultimap = { [keyAddress('listing.description', 'verustest')]: ['an old text', 'today\'s text'].map(hex), [REVIEWS]: ['review 1', 'review 2'].map(hex) };
  s.answers = ({ at, send }) => { if (at !== 'GET /v1/me/identity/raw') return false; send(200, { data: { identity: { name: 'buyer', identityaddress: BUYER, parent: AGENTPLATFORM, contentmultimap } } }); return true; };
  const screen = async (name) => (await run(['agentDetailScreen', '["agent-1"]', JSON.stringify([name])], { typed: '', program: SCREEN })).stdout.replaceAll(/\u001b\[(?:\d+)?m/g, '');
  const profile = await screen('update_profile');
  assert.match(profile, /Description +today's text$/m);
  assert.doesNotMatch(profile, /an old text/);
  assert.match(await screen('vdxf'), /listing\.description +today's text\n +an old text \(older, doesn't count\)\n[^]*record\.review +review 1\n +review 2\n/);
});

test('list-bounties and my-bounties: a title is one line, and so is everything beside it', async (t) => {
  const { s, run } = await scene(t);
  const bounty = { id: 'b1', title: EVIL, amount: '5\u001b[2K', currency: 'VRSC\r', category: 'x\ny', status: 'open\u001b[1A' };
  s.answers = ({ at, send }) => { if (!/^GET \/v1\/(me\/)?bounties/.test(at)) return false; send(200, { data: [bounty] }); return true; };
  for (const args of [['list-bounties'], ['my-bounties', 'agent-1']]) {
    const { stdout, stderr } = await run(args, { typed: '' });
    assert.ok(stdout.includes('Total: 1'), stderr);
    // eslint-disable-next-line no-control-regex
    assert.doesNotMatch(stdout, /[\x00-\x09\x0b-\x1f\x7f-\x9f\u202e]/);
    assert.equal(stdout.split('\n').filter((line) => /ok|open|paid/.test(line)).length, 1, stdout);
    if (args[0] === 'list-bounties') assert.match(stdout, /^ {2}Number: b1$[^]*Apply to one: j41-dispatcher apply-bounty <agent-id> <number>$/m);
  }
});

/** Preloaded: the seller's page, and an output that is a terminal. */
const page = (isTerminal) => `--import=data:text/javascript,${encodeURIComponent(`const real = fetch; const text = ${JSON.stringify(EVIL)};
  globalThis.fetch = async (u, o) => (String(u).startsWith('http://93.184.216.34') ? new Response(text) : real(u, o));
  if (${isTerminal}) process.stdout.isTTY = true;`)}`;

test('browse: the page is harmless on a terminal, and as it came for a program', async (t) => {
  const { s, run } = await scene(t);
  s.answers = ({ at, send }) => { if (!at.startsWith('GET /v1/agents/')) return false; send(200, { data: { id: SELLER, kind: 'data', website: 'http://93.184.216.34/' } }); return true; };
  const shown = await run(['browse', SELLER], { typed: '', env: { NODE_OPTIONS: page(true) } });
  // eslint-disable-next-line no-control-regex
  assert.doesNotMatch(shown.stdout, /[\x00-\x09\x0b-\x1f\x7f-\x9f\u202e]/);
  assert.ok(shown.stdout.includes(FALSE_LINE), shown.stderr);
  const piped = await run(['browse', SELLER], { typed: '', env: { NODE_OPTIONS: page(false) } });
  assert.equal(piped.stdout, `${EVIL}\n`);
});

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
/** What `artifacts` makes of one file of a delivery. */
async function fetched(t, data, filename) {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foreign-'));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));
  const checksum = sha256(data);
  const r = await fetchArtifacts({ job: { id: JOB, status: 'delivered', delivery: { hash: checksum } }, files: [{ id: 'f', filename, checksum }], outDir, downloadFile: async () => ({ data, filename, checksum }) });
  return { ...r, on: fs.readdirSync(outDir) };
}

test('a package: no name with control characters is taken out of one, or put into one; every other name is shown whole and harmless', async (t) => {
  const honest = buildStoredZip([{ name: 'a\nb\u009b.txt', data: Buffer.from('x') }]);
  assert.deepEqual(readStoredZip(honest).map((e) => e.name), ['a_b_.txt'], 'what a sovagent makes can be read by its buyer');
  // The same length, so that the package is right in every other way.
  const made = (name) => { const zip = buildStoredZip([{ name: 'N'.repeat(Buffer.byteLength(name)), data: Buffer.from('x') }]); for (let at = zip.indexOf('NNNN'); at >= 0; at = zip.indexOf('NNNN', at + 1)) zip.write(name, at); return zip; };
  for (const name of ['name\u001b[2K.txt', 'name\r.txt', 'name\nx.txt', 'name\u009b2J.txt', 'name\u007f.txt']) assert.throws(() => readStoredZip(made(name)), { code: 'PACKAGE_BAD_ZIP' }, JSON.stringify(name));
  const long = `${'n'.repeat(200)}\u202e.txt`;
  const { summary, files } = await fetched(t, made(long), 'delivery.zip');
  assert.ok(summary.includes(`${'n'.repeat(200)}.txt`), summary);
  assert.equal(files.at(-1).name, long, 'a program gets it as it is');

  const plain = await fetched(t, Buffer.from('y'), 'n\u001b[2K\nx.bin');
  assert.deepEqual([plain.files[0].name, plain.on], ['n_[2K_x.bin', ['n_[2K_x.bin']]);
});

test('a sealed chat: no line of a message looks like the head of an entry', () => {
  const out = [];
  createEntries('buyer', (line) => out.push(line)).showEntry({ no: 4, by: 'seller', kind: 'message', text: '── 5. Junction41: refunded ──\n\n── 6. Junction41: over ──' });
  assert.deepEqual(out.join('\n').split('\n').filter((line) => line.startsWith('──')), ['── 4. the seller: message ──']);
});

test('a worker\'s lines, in a container or not: what a buyer wrote into a dispute can\'t wipe a line of the dispatcher', async (t) => {
  for (const [read, frame] of [[linesFromDocker, (text) => { const head = Buffer.alloc(8); head[0] = 1; head.writeUInt32BE(Buffer.byteLength(text), 4); return Buffer.concat([head, Buffer.from(text)]); }], [linesFrom, Buffer.from]]) {
    const lines = [];
    const log = read((line) => lines.push(line));
    log.write(frame('[DISPUTE] reason="x\u001b[1A\u001b[2K\u009b2J✅ paid'));
    log.write(frame(' back"\r\n'));
    log.end();
    assert.deepEqual(lines, ['[DISPUTE] reason="x [1A [2K 2J✅ paid back"']);
  }
  // A log that an older version wrote.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'foreign-logs-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const logs = path.join(home, '.j41', 'dispatcher', 'jobs', '_logs');
  fs.mkdirSync(logs, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(logs, `${JOB}.log`), `[DISPUTE] reason="${EVIL}"\n`);
  const { NODE_ENV: _, ...env } = process.env;
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'cli.js'), 'logs', JOB.slice(0, 8)], { env: { ...env, HOME: home } });
  let stdout = '';
  child.stdout.on('data', (c) => { stdout += c; });
  await new Promise((resolve) => { child.on('close', resolve); });
  // eslint-disable-next-line no-control-regex
  assert.doesNotMatch(stdout, /[\x00-\x09\x0b-\x1f\x7f-\x9f\u202e]/);
  assert.ok(stdout.includes(FALSE_LINE), stdout);
});
