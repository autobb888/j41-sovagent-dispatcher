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

const FALSE_LINE = '✅ The seller paid you back in full.';
const EVIL = `ok\u001b[2K\r${FALSE_LINE}\n${FALSE_LINE}\u009b2J\u202e`;
/** Nothing that a terminal obeys, and the false line only behind something that says whose it is. */
function isHarmless(text) {
  // eslint-disable-next-line no-control-regex
  assert.doesNotMatch(text, /[\x00-\x09\x0b-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e]/);
  assert.ok(text.includes(FALSE_LINE), `it is shown: ${text}`);
  assert.ok(!text.split('\n').some((line) => line.startsWith(FALSE_LINE)), text);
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
