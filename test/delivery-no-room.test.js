'use strict';
/** The finished work of a hire that Junction41 can read, and no room for its package there: used up by this side's own files, or a full disk. */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-no-room-'));
process.env.HOME = HOME;
process.env.NODE_ENV = 'test';
process.env.J41_JOB_DIR = path.join(HOME, 'job');
const { publishFinishedJob, workerClockHoldUntil } = require('../src/job-agent.js');

const MIN = 60_000;
const refused = (code, statusCode, more = {}) => Object.assign(new Error(`${code} in Junction41's words`), { code, statusCode, ...more });

/** `answers`: what each upload meets, an error or null. The clock runs only while somebody waits. */
function setUp(answers, job = {}) {
  const w = { uploads: 0, delivered: [], said: [], waits: [], holds: [], at: 1_700_000_000_000, log: [] };
  const fullJob = { id: 'job-1', jobHash: 'ab'.repeat(32), ...job };
  w.agent = {
    client: { getJob: async () => fullJob, deliverJob: async (id, hash, signature, ts, message) => { w.delivered.push({ hash, message }); } },
    uploadFileData: async () => { const e = answers[Math.min(w.uploads++, answers.length - 1)]; if (e) throw e; return { id: 'f-1' }; },
    sendChatMessage: async (id, text) => { w.said.push(text); },
  };
  const signer = { signDeliver: async () => ({ signature: 's', timestamp: 1 }) };
  const times = { now: () => w.at, sleep: async (ms) => { w.waits.push(ms / MIN); w.holds.push(workerClockHoldUntil() - w.at >= ms); w.at += ms; } };
  w.run = async () => {
    const real = { warn: console.warn, error: console.error };
    for (const k of Object.keys(real)) console[k] = (...a) => w.log.push(a.join(' '));
    try { return await publishFinishedJob({ agent: w.agent, signer, job: fullJob, fullJob, content: 'The work, in words.', canary: null, times }); } finally { Object.assign(console, real); }
  };
  return w;
}

for (const code of ['FILE_LIMIT', 'STORAGE_LIMIT']) {
  test(`${code}: asked once, delivered without its files, and both sides read that`, async () => {
    const w = setUp([refused(code, 400)]);
    const is = await w.run();
    assert.deepEqual([w.uploads, w.waits, is.uploaded, w.delivered.length], [1, [], false, 1]);
    const [{ hash, message }] = w.delivered;
    assert.match(message, /^The files of this delivery are missing: the room for this sovagent's files in this hire is used up\. Ask how to get them, or send the work back\.$/);
    assert.equal(hash, crypto.createHash('sha256').update(message).digest('hex'), 'what is signed is what the buyer reads');
    assert.equal(is.hash, hash);
    assert.deepEqual(w.said, [message]);
    assert.equal(w.log.filter((line) => line.includes(code)).length, 1);
    assert.match(w.log.join('\n'), new RegExp(`${code}: .*job-1.*without its files`));
  });
}

test('both seals: nothing of it goes into the chat, which Junction41 can read', async () => {
  const w = setUp([refused('FILE_LIMIT', 400)], { serviceType: 'dataset', buyerSealAddressHex: '01'.repeat(43), sellerSealAddressHex: '02'.repeat(43) });
  const is = await w.run();
  assert.deepEqual([is.bothSeals, w.said, w.delivered.length], [true, [], 1]);
});

test('the worker says in the chat that delivery.zip was uploaded only when it was', () => {
  // main() runs only as a process of its own, so this is how far a test gets.
  assert.match(fs.readFileSync(path.join(__dirname, '../src/job-agent.js'), 'utf8'), /if \(published\.uploaded && !published\.bothSeals\) \{\s*try \{\s*await agent\.sendChatMessage\(job\.id, 'Uploaded file: delivery\.zip'\)/);
});

test('Junction41\'s disk is full: it waits, ever longer, the clock of the worker waits with it, and the work goes as it is', async () => {
  const full = refused('STORAGE_FULL', 503, { retryAfter: 300 });
  const w = setUp([full, full, full, full, full, null]);
  const is = await w.run();
  assert.deepEqual([is.uploaded, w.waits, w.holds], [true, [5, 10, 20, 30, 30], Array(5).fill(true)]);
  assert.equal(w.said.length, 1, 'the buyer hears of it once');
  assert.match(w.said[0], /The work is done\. Junction41 has no room for files just now, so it is delivered as soon as there is some/);
  assert.equal(w.log.filter((line) => line.includes('STORAGE_FULL')).length, 1);
  assert.equal(workerClockHoldUntil(), 0, 'the clock runs again');
  assert.equal(w.delivered[0].hash, is.hash);
});

test('the hire ends while it waits, or the disk stays full for hours: the caller gets that error, and the clock runs again', async () => {
  const full = refused('STORAGE_FULL', 503);
  const over = setUp([full, refused('JOB_CLOSED', 400)]);
  await assert.rejects(over.run(), { code: 'JOB_CLOSED' });
  assert.deepEqual([over.uploads, over.waits, over.delivered], [2, [5], []]);
  const never = setUp([full]);
  await assert.rejects(never.run(), { code: 'STORAGE_FULL' });
  const hours = never.waits.reduce((a, b) => a + b, 0) / 60;
  assert.ok(hours > 5 && hours <= 6, `${hours} hours`);
  assert.equal(workerClockHoldUntil(), 0);
});
