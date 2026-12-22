'use strict';
/**
 * Somebody updates in the middle of a payment. 2.38.0 kept what Junction41 hadn't recorded in unrecorded-payments.json; the
 * commands of this version take that over, and none of them pays for the same thing a second time. The real commands, each in
 * its own process with a throwaway HOME, against the fake Junction41 of pay-cli.test.js.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { scene, JOB, BUYER } = require('./helpers/pay-scene');

const SENT = 'c4'.repeat(32);
const HOUR = 60 * 60 * 1000;
const GONE = `999999999:1:b0123456789abcdef:s${require('../src/steal-gate').PID_NS || '-'}:aaaaaaaaaaaa`; // a process that isn't there any more
const REWORK = 'rw-1';
/** What it wrote: with the transaction, or only that it was about to send. */
const recorded = (kind, over = {}) => ({ kind, amount: 1, fee: 0.05, jobId: JOB, startedAt: Date.now() - 1000, sentAt: Date.now() - 500, txid: SENT, inflight: false, ...over });
const cutOff = (kind, over = {}) => ({ kind, amount: 1, fee: 0.05, jobId: JOB, startedAt: Date.now() - 1000, at: Date.now() - 1000, txid: null, inflight: true, owner: GONE, ...over });

/** Every command that pays: what 2.38.0 called its payment, and where its note is now. */
const COMMANDS = [
  { name: 'pay', args: ['pay', 'agent-1', JOB], key: JOB, kind: 'hire-pay', note: `${JOB}.json` },
  { name: 'extend', args: ['extend', 'agent-1', JOB, '--amount', '1'], key: `ext:${JOB}`, kind: 'extension', note: `extensions-${JOB}/ext-1.json`, more: { extensionId: 'ext-1' } },
  { name: 'pay-rework', args: ['pay-rework', 'agent-1', JOB], key: `rw:${JOB}`, kind: 'rework', note: `rework-${JOB}/${REWORK}.json`, more: { extensionId: REWORK, legs: { agent: true, fee: true } } },
  { name: 'pay-jobs.js', key: JOB, kind: 'hire-pay', note: `${JOB}.json` },
];

async function updated(t, c, entry, { folder = 'agents/agent-1', ...over } = {}) {
  const w = await scene(t, { looks: true, ...over });
  const { s, home } = w;
  const row = { amount: 1, status: 'approved', requester: BUYER, agentTxid: null, feeTxid: null };
  if (c.name === 'extend') { s.job.status = 'in_progress'; s.extensions.push({ ...row, id: 'ext-1', kind: 'extension' }); }
  if (c.name === 'pay-rework') {
    Object.assign(s.job, { status: 'rework', reworkInvoice: { extensionId: REWORK, amount: 1, fee: 0.05 } });
    s.extensions.push({ ...row, id: REWORK, kind: 'rework' });
  }
  const dispatcher = path.join(home, '.j41', 'dispatcher');
  const old = path.join(dispatcher, folder, 'unrecorded-payments.json');
  fs.mkdirSync(path.dirname(old), { recursive: true });
  const write = (text) => fs.writeFileSync(old, text, { mode: 0o600 });
  if (entry !== undefined) write(typeof entry === 'string' ? entry : JSON.stringify({ [c.key]: { ...entry, ...c.more }, 'another-job': recorded('hire-pay', { txid: 'dd'.repeat(32) }) }));
  const go = async (...more) => {
    if (c.args) { const { out, ...r } = await w.run([...c.args, ...more]); return { ...r, ok: out.ok, code: out.code, text: JSON.stringify(out), txid: out.txid }; }
    const text = await w.script();
    return { ok: /✅ [0-9a-f]{64}/.test(text), code: (/❌ ([A-Z_]+):/.exec(text) || [])[1], text };
  };
  const has = () => JSON.parse(fs.readFileSync(old, 'utf8'));
  const note = () => JSON.parse(fs.readFileSync(path.join(dispatcher, 'payments', c.note), 'utf8'));
  const reported = () => s.reported.map((x) => [x].flat().at(-1));
  return { ...w, go, old, has, note, reported, write, dispatcher };
}

for (const c of COMMANDS) {
  test(`${c.name}: what 2.38.0 sent and Junction41 hadn't recorded is reported, and never paid again`, async (t) => {
    const w = await updated(t, c, recorded(c.kind));
    w.s.network.add(SENT);
    const first = await w.go();
    assert.ok(first.ok && first.text.includes(SENT), first.text);
    assert.deepEqual([w.reported(), w.s.broadcasts.length], [[SENT], 0]);
    assert.deepEqual(Object.keys(w.has()), ['another-job'], 'taken out of the old file, and nothing else is');
    assert.deepEqual([w.note().txid, Boolean(w.note().reportedAt)], [SENT, true]);
  });

  test(`${c.name}: the network doesn't know that transaction: nothing is paid, whatever is asked, however long ago it was`, async (t) => {
    const w = await updated(t, c, recorded(c.kind, { startedAt: Date.now() - 30 * HOUR, sentAt: Date.now() - 30 * HOUR }));
    for (const more of c.args ? [[], ['--force'], ['--pay-again'], ['--pay-again', '--force']] : [[], []]) {
      const r = await w.go(...more);
      assert.deepEqual([r.ok, r.code, w.s.broadcasts.length], [false, 'PAY_UNKNOWN', 0], `${more}: ${r.text}`);
      assert.ok(r.text.includes(SENT), r.text);
      // Why it isn't paid again, and what the person can do.
      assert.match(r.text, /has no last block, so it can still go through/);
      assert.match(r.text, /Run this again later: .*--txid <id>.*show support this transaction/s);
    }
    w.s.network.add(SENT);
    const later = await w.go();
    assert.deepEqual([later.ok, w.reported(), w.s.broadcasts.length], [true, [SENT], 0], later.text);
  });

  test(`${c.name}: a send of 2.38.0 that was cut off may have gone out: nothing is paid before its owner says so, two hours later`, async (t) => {
    const w = await updated(t, c, cutOff(c.kind));
    for (const more of c.args ? [[], ['--force'], ['--pay-again', '--force']] : [[], []]) {
      const r = await w.go(...more);
      assert.deepEqual([r.ok, r.code, w.s.broadcasts.length], [false, 'PAY_UNKNOWN', 0], `${more}: ${r.text}`);
      assert.match(r.text, /may have gone out/);
    }
    assert.deepEqual(Object.keys(w.has()), ['another-job']);
    if (!c.args) return;
    const old = await updated(t, c, cutOff(c.kind, { startedAt: Date.now() - 3 * HOUR, at: Date.now() - 3 * HOUR }));
    assert.equal((await old.go()).code, 'PAY_UNKNOWN');
    assert.equal(old.s.broadcasts.length, 0);
    const again = await old.go('--pay-again');
    assert.deepEqual([again.ok, old.s.broadcasts.length], [true, 1], again.text);
  });

  test(`${c.name}: while 2.38.0 is still sending it, nothing happens, and its entry stays`, async (t) => {
    const w = await updated(t, c, cutOff(c.kind, { owner: `${process.pid}:${Date.now()}:aa` }));
    const r = await w.go();
    assert.deepEqual([r.ok, r.code, w.s.broadcasts.length], [false, 'PAY_BUSY', 0], r.text);
    assert.ok(!r.text.includes('delete'), 'nobody is told to delete the only thing that names it');
    assert.ok(w.has()[c.key]);
  });

  test(`${c.name}: an old file that can't be read, or that an older version put aside, stops the payment and is named`, async (t) => {
    const w = await updated(t, c, '{"torn');
    const torn = await w.go();
    assert.deepEqual([torn.ok, torn.code, w.s.broadcasts.length], [false, 'PAY_OLD_NOTES', 0], torn.text);
    assert.ok(torn.text.includes('unrecorded-payments.json'));
    fs.renameSync(w.old, `${w.old}.unreadable-1700000000000`);
    const aside = await w.go();
    assert.deepEqual([aside.ok, aside.code, w.s.broadcasts.length], [false, 'PAY_OLD_NOTES', 0], aside.text);
    assert.ok(aside.text.includes('unreadable-1700000000000'));
    for (const nonsense of ['[]', JSON.stringify({ [c.key]: 7 })]) {
      fs.rmSync(`${w.old}.unreadable-1700000000000`, { force: true });
      w.write(nonsense);
      assert.equal((await w.go()).code, 'PAY_OLD_NOTES', nonsense);
    }
    assert.equal(w.s.broadcasts.length, 0);
  });

  if (c.args) {
    test(`${c.name}: killed while it takes the old entry over, before or after any write: the next one still doesn't pay`, async (t) => {
      let reached = 0;
      for (const entry of [recorded(c.kind), cutOff(c.kind)]) {
        for (const at of ['write 1 before', 'write 1 after', 'write 2 before', 'write 2 after']) {
          const w = await updated(t, c, entry);
          w.s.network.add(SENT);
          const cut = await w.run(c.args, { at, env: { KILL_FILES: '(/payments/.*|/unrecorded-payments)\\.json$' } });
          reached += cut.killed ? 1 : 0;
          const r = await w.go();
          assert.deepEqual([r.ok, w.s.broadcasts.length], [Boolean(entry.txid), 0], `${at}: ${r.text}`);
          if (entry.txid) assert.deepEqual([...new Set(w.reported())], [SENT]);
          else assert.equal(r.code, 'PAY_UNKNOWN');
        }
      }
      assert.equal(reached, 8, 'our note is written, and then the old entry is taken away');
    });
  }
}

test('what 2.38.0 paid or may have paid was for an extension that is over, or for an earlier invoice: nothing new is asked for or paid before that is settled', async (t) => {
  for (const c of [COMMANDS[1], COMMANDS[2]]) {
    for (const entry of [recorded(c.kind), cutOff(c.kind)]) {
      const w = await updated(t, c, entry);
      w.s.extensions[0].status = 'expired';
      if (c.name === 'pay-rework') {
        w.s.extensions.push({ ...w.s.extensions[0], id: 'rw-later', status: 'approved' });
        w.s.job.reworkInvoice = { extensionId: 'rw-later', amount: 1, fee: 0.05 };
      }
      const before = w.s.extensions.length;
      const r = await w.go();
      assert.deepEqual([r.ok, w.s.broadcasts.length, w.s.extensions.length], [false, 0, before], `${c.name}: ${r.text}`);
    }
  }
});

test('the job is paid with another transaction: nothing is sent, and the owner hears of the one that 2.38.0 sent as well', async (t) => {
  for (const c of [COMMANDS[0], COMMANDS[3]]) {
    const w = await updated(t, c, recorded('hire-pay'));
    const other = 'ee'.repeat(32);
    w.s.network.add(SENT).add(other);
    Object.assign(w.s.job.payment, { verified: true, txid: other });
    const r = await w.go();
    assert.deepEqual([w.s.broadcasts.length, w.reported()], [0, []], c.name);
    assert.ok(r.text.includes(SENT), `${c.name}: ${r.text}`);
  }
});

test('--txid names another transaction than the one that 2.38.0 sent: that one is reported, and the other isn\'t', async (t) => {
  for (const c of COMMANDS.slice(0, 3)) {
    const w = await updated(t, c, recorded(c.kind));
    const other = 'ee'.repeat(32);
    w.s.network.add(SENT).add(other);
    const r = await w.go('--txid', other);
    assert.deepEqual([r.ok, r.txid, [...new Set(w.reported())], w.s.broadcasts.length], [true, SENT, [SENT], 0], `${c.name}: ${r.text}`);
  }
});

test('--txid while the network doesn\'t know the one that 2.38.0 sent: what the owner found is reported, nothing is ever sent, and a wrong id changes nothing', async (t) => {
  for (const c of COMMANDS.slice(0, 3)) {
    const w = await updated(t, c, recorded(c.kind));
    const other = 'ee'.repeat(32);
    const wrong = await w.go('--txid', other);
    assert.deepEqual([wrong.code, w.note().txid, w.reported()], ['PAY_UNKNOWN', SENT, []], `${c.name}: ${wrong.text}`);
    const still = await w.go('--pay-again', '--force');
    assert.deepEqual([still.code, still.text.includes(SENT)], ['PAY_UNKNOWN', true], `${c.name}: ${still.text}`);
    w.s.network.add(other);
    const r = await w.go('--txid', other);
    assert.deepEqual([r.ok, r.txid, [...new Set(w.reported())]], [true, other, [other]], `${c.name}: ${r.text}`);
    assert.ok(r.text.includes(SENT), 'the first one is named, for it can still arrive');
    assert.equal(w.s.broadcasts.length, 0);
  }
});

test('the job was cancelled meanwhile: what 2.38.0 paid for it is still reported, so that it is owed back', async (t) => {
  for (const c of [COMMANDS[0], COMMANDS[3]]) {
    const w = await updated(t, c, recorded('hire-pay'));
    w.s.network.add(SENT);
    w.s.job.status = 'cancelled';
    const r = await w.go();
    assert.deepEqual([r.ok, w.reported(), w.s.broadcasts.length], [true, [SENT], 0], `${c.name}: ${r.text}`);
  }
});

test('pay finds what scripts/pay-jobs.js of 2.38.0 paid, and that script finds what `pay` had', async (t) => {
  for (const c of [COMMANDS[0], COMMANDS[3]]) {
    const w = await updated(t, c, recorded('hire-pay'), { folder: 'pay-jobs' });
    w.s.network.add(SENT);
    const r = await w.go();
    assert.deepEqual([r.ok, w.reported(), w.s.broadcasts.length], [true, [SENT], 0], `${c.name}: ${r.text}`);
  }
});

test('the stamp of 2.38.0 in the wallet names the payment too, when its entry is gone', async (t) => {
  const w = await updated(t, COMMANDS[0]);
  w.s.network.add(SENT);
  fs.writeFileSync(path.join(w.dispatcher, 'agents', 'agent-1', 'wallet-pending.json'), JSON.stringify({ txid: SENT, at: Date.now(), kind: 'hire-pay', amount: 2, jobId: JOB }));
  const r = await w.go('--force');
  assert.deepEqual([r.ok, w.reported(), w.s.broadcasts.length], [true, [SENT], 0], r.text);
});

test('hire --pay makes no job while an old file can\'t be read', async (t) => {
  const w = await updated(t, COMMANDS[0], '{"torn');
  const { out } = await w.run(['hire', 'agent-1', w.s.job.sellerVerusId, '--service', 'svc-1', '--amount', '2', '--pay']);
  assert.deepEqual([out.ok, out.code, w.s.broadcasts.length], [false, 'PAY_OLD_NOTES', 0], JSON.stringify(out));
  assert.ok(!w.s.hits.includes('POST /v1/jobs'));
});

test('cancel and pay-shielded ask about the payment: a job with one that Junction41 hasn\'t recorded is neither cancelled nor paid in another way', async (t) => {
  const cancel = ['cancel', 'agent-1', JOB];
  for (const entry of [recorded('hire-pay'), cutOff('hire-pay'), '{"torn']) {
    const w = await updated(t, COMMANDS[0], entry);
    w.s.job.status = 'requested';
    for (const args of [cancel, ['pay-shielded', 'agent-1', JOB]]) {
      const { out } = await w.run(args);
      assert.deepEqual([out.ok, out.code], [false, typeof entry === 'string' ? 'PAY_OLD_NOTES' : 'PAY_PENDING'], `${args[0]}: ${JSON.stringify(out)}`);
      assert.match(out.message, typeof entry === 'string' ? /unrecorded-payments\.json/ : /pay agent-1/);
    }
    assert.ok(!w.s.hits.some((h) => /cancel$/.test(h)));
  }
  // One that a kill of this version left, too.
  const mine = await updated(t, COMMANDS[0]);
  mine.s.job.status = 'requested';
  await mine.run(COMMANDS[0].args, { kill: true });
  assert.equal((await mine.run(cancel)).out.code, 'PAY_PENDING');
  assert.ok(!mine.s.hits.some((h) => /cancel$/.test(h)));
  // Refused for good: that money is the owner's to ask for, and the job may end.
  const refused = await updated(t, COMMANDS[0], recorded('hire-pay', { status: 'refused', refusedCode: 'INSUFFICIENT_PAYMENT' }));
  refused.s.job.status = 'requested';
  assert.equal((await refused.run(['pay-shielded', 'agent-1', JOB])).out.code, 'PAY_PENDING');
  assert.equal((await refused.run(cancel)).out.ok, true);
  const none = await updated(t, COMMANDS[0]);
  none.s.job.status = 'requested';
  assert.equal((await none.run(cancel)).out.ok, true);
});
