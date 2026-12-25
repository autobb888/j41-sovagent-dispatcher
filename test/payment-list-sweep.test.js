'use strict';
/**
 * The check of the payment list, every 10 minutes: entries of hires that are over go, and half an hour without any answer of
 * Junction41 stops all payments. The list is shared with the MCP server, which puts `fee-<job>` beside a hire's own entry.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPaymentListSweep } = require('../src/payment-list-sweep');

const MIN = 60_000;
const refused = (statusCode, code) => Object.assign(new Error('refused'), { statusCode, code });

/** A list, what Junction41 answers for each job, and the switch that stops all payments. */
function world({ entries = [], jobs = {}, suspended = false, chain = async () => ({}) } = {}) {
  const w = { entries: entries.map((jobId) => ({ jobId, address: 'R…' })), asked: [], suspended, at: 0, lines: [] };
  w.sweep = createPaymentListSweep({
    load: () => ({ active_jobs: w.entries }),
    remove: (jobId) => { w.entries = w.entries.filter((e) => e.jobId !== jobId); },
    isSuspended: () => w.suspended,
    suspend: (on) => { w.suspended = on; },
    client: {
      getJob: async (id) => { w.asked.push(id); const a = jobs[id]; if (a instanceof Error) throw a; return { status: a }; },
      getChainInfo: chain,
    },
    now: () => w.at,
    log: (line) => w.lines.push(line),
  });
  w.left = () => w.entries.map((e) => e.jobId);
  w.after = async (minutes) => { w.at += minutes * MIN; await w.sweep(); };
  return w;
}

test('the entries of a hire that is over go together, and the job is asked for once, by its own id', async () => {
  const w = world({ entries: ['a', 'fee-a', 'b', 'fee-b'], jobs: { a: 'completed', b: 'in_progress' } });
  await w.sweep();
  assert.deepEqual(w.asked, ['a', 'b']);
  assert.deepEqual(w.left(), ['b', 'fee-b']);
});

test('a fee\'s entry that was left alone goes, and stops nobody\'s payments', async () => {
  const w = world({ entries: ['fee-gone'], jobs: { gone: refused(404, 'NOT_FOUND') } });
  for (const minutes of [0, 10, 10, 10, 10]) await w.after(minutes);
  assert.deepEqual(w.left(), []);
  assert.equal(w.suspended, false);
});

test('whoever may still have to be paid stays on the list', async () => {
  const open = ['requested', 'accepted', 'in_progress', 'paused', 'delivered', 'rework', 'disputed', 'a_state_of_tomorrow'];
  const over = ['completed', 'resolved', 'resolved_rejected', 'cancelled', 'defaulted', 'attach_failed', 'failed', 'refunded'];
  const w = world({ entries: [...open, ...over], jobs: Object.fromEntries([...open, ...over].map((s) => [s, s])) });
  await w.sweep();
  assert.deepEqual(w.left(), open);
});

test('a failed hire may be paid once more: what the MCP server noted for it stays, and this program\'s own entry goes', async () => {
  const w = world({ jobs: { a: 'failed', b: 'failed', c: 'completed' } });
  w.entries = [{ jobId: 'a', amount: 5 }, { jobId: 'fee-a', amount: 0.25 }, { jobId: 'b' }, { jobId: 'c', amount: 5 }];
  await w.sweep();
  assert.deepEqual(w.left(), ['a', 'fee-a']);
  assert.deepEqual(w.lines.map((l) => l.slice(0, 27)), ['[allowlist-sweep] Removed b', '[allowlist-sweep] Removed c']);
});

test('half an hour without any answer stops all payments, and the first answer lets them go on', async () => {
  for (const away of [new Error('ECONNREFUSED'), refused(502), refused(503), refused(522)]) {
    const jobs = { a: away };
    const w = world({ entries: ['a'], jobs });
    await w.after(0);
    await w.after(20);
    assert.equal(w.suspended, false);
    await w.after(10);
    assert.equal(w.suspended, true, away.message);
    assert.deepEqual(w.left(), ['a']);
    jobs.a = 'in_progress';
    await w.after(10);
    assert.equal(w.suspended, false);
  }
});

test('a refusal is an answer: too many requests or a page that is not there stop nothing and delete nothing', async () => {
  for (const said of [refused(429, 'RATE_LIMITED'), refused(500, 'INTERNAL_ERROR'), refused(404, undefined)]) {
    const w = world({ entries: ['a'], jobs: { a: said } });
    for (const minutes of [0, 10, 10, 10, 10]) await w.after(minutes);
    assert.equal(w.suspended, false);
    assert.deepEqual(w.left(), ['a']);
  }
});

test('an answer without a status is none', async () => {
  const w = world({ entries: ['a'], jobs: { a: undefined } });
  for (const minutes of [0, 10, 10, 10]) await w.after(minutes);
  assert.deepEqual([w.left(), w.suspended], [['a'], true]);
});

test('with nothing on the list a stop is lifted only by an answer', async () => {
  let isAway = true;
  const w = world({ suspended: true, chain: async () => { if (isAway) throw new Error('away'); return {}; } });
  await w.sweep();
  assert.equal(w.suspended, true);
  isAway = false;
  await w.sweep();
  assert.equal(w.suspended, false);
});

test('an outage before the list was empty doesn\'t count for a later one', async () => {
  const jobs = { a: new Error('away'), b: new Error('away') };
  const w = world({ entries: ['a'], jobs });
  await w.after(0);
  w.entries = [];
  await w.after(20);
  w.entries = [{ jobId: 'b' }];
  await w.after(20);
  assert.equal(w.suspended, false);
});

test('the dispatcher runs it, with the real SDK client and the real list', async (t) => {
  const http = require('node:http');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { spawn } = require('node:child_process');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, '.j41', 'financial-allowlist.json');
  fs.mkdirSync(path.join(home, '.j41', 'dispatcher'), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ permanent: [], operator: [], active_jobs: ['gone', 'fee-gone', 'open', 'fee-open'].map((jobId) => ({ jobId, address: 'R…', amount: jobId === 'gone' ? 1 : undefined })), contracts: [{ nonce: 'n' }] }));
  const asked = [];
  const server = http.createServer((req, res) => {
    asked.push(`${req.url}${req.headers.cookie ? ' signed in' : ''}`);
    const isOpen = req.url === '/v1/jobs/open';
    res.writeHead(isOpen ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(isOpen ? { data: { id: 'open', status: 'disputed' } } : { error: { code: 'NOT_FOUND', message: 'Job not found' } }));
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  t.after(() => server.close());
  // One tick of its 10 minutes, in a process of its own.
  const code = `const real = setInterval; globalThis.setInterval = (fn, ms) => { if (ms === 600000) setImmediate(fn); return real(() => {}, ms); };
    require(${JSON.stringify(require.resolve('../src/cli.js'))}).startDispatcherSweep(); setTimeout(() => process.exit(0), 3000);`;
  const child = spawn(process.execPath, ['-e', code], {
    env: { ...process.env, HOME: home, NODE_ENV: 'test', J41_API_URL: `http://127.0.0.1:${server.address().port}`, J41_ALLOW_INSECURE: '1' }, stdio: 'ignore',
  });
  await new Promise((r) => { child.on('exit', r); });
  const list = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(asked, ['/v1/jobs/gone', '/v1/jobs/open']);
  assert.deepEqual(list.active_jobs.map((e) => e.jobId), ['open', 'fee-open']);
  assert.deepEqual(list.contracts, [{ nonce: 'n' }]);
});
