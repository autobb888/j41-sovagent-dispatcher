'use strict';
/**
 * Data ordered, paid for and opened with one command, `hire --pay`, which is killed (SIGKILL) somewhere on the way and given again. Whatever was in between: there is one
 * order at Junction41, one payment, and the data.
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { rowsTo } = require('./helpers/sealed-sale-scene');
const { createPurchaseScene, SELLER } = require('./helpers/sealed-purchase-scene');

const ROWS = rowsTo(40).split('\n').filter(Boolean);
/** `KILL_EVERY=1` for each file that is written; as it is every ninth, so that it takes two minutes. */
const EVERY = Number(process.env.KILL_EVERY) || 9;
/** Everything of the buyer's that is put in its place: the purchase, the sealed hire, the payment. */
const FILES = '/agents/one/|/payments/';
/** What leaves this computer, before it goes and once the answer is there. */
const CALLS = ['/question', '/v1/jobs', '/v1/tx/broadcast', '/payment-combined'].flatMap((at) => [`${at} before`, `${at} after`]);

test('killed anywhere between the question and the file, and started again', { timeout: 5_400_000 }, async (t) => {
  const x = await createPurchaseScene(t);
  fs.writeFileSync(path.join(x.dir, 'config.toml'), '[refund_limits]\nmax_sends_per_hour = 100\n');
  let no = 0;
  /** Another purchase each time: so many rows of one colour, from one end. */
  const asked = (n) => ({ color: n % 2 ? 'red' : 'green', isBack: n % 4 > 1, count: 1 + Math.floor(n / 4) });
  const buy = (n, o) => {
    const { color, isBack, count } = asked(n);
    return x.run(['hire', 'one', SELLER, '--dataset', 'apples', '--where', `color:eq:${color}`, '--sort', `n:${isBack ? 'desc' : 'asc'}`, '--limit', String(count), '--pay'], o);
  };
  const rowsOf = (n) => {
    const { color, isBack, count } = asked(n);
    const all = ROWS.filter((l) => l.includes(`"${color}"`));
    return (isBack ? all.reverse() : all).slice(0, count).map((l) => `${l}\n`).join('');
  };
  async function killedAt(kill) {
    no += 1;
    const [jobs, payments] = [x.j41.jobs.size, x.payments().length];
    const one = await buy(no, { kill, files: FILES });
    const is = one.killed ? await buy(no) : one;
    const why = `${kill}\n${one.stderr}\n${is.stdout}\n${is.stderr}`;
    assert.equal(is.out?.ok, true, why);
    assert.deepEqual([x.j41.jobs.size - jobs, x.payments().length - payments], [1, 1], why);
    assert.equal(x.job(is.out.jobId).status, 'delivered', why);
    assert.equal(fs.readFileSync(is.out.file, 'utf8'), rowsOf(no), why);
    assert.equal(x.states().filter((s) => s.jobId === is.out.jobId).length, 1, why);
    return one.killed;
  }
  for (const kill of CALLS) assert.equal(await killedAt(kill), true, `nothing was killed at ${kill}`);
  let killed = 0;
  let at = 1;
  while (await killedAt(`write ${at} ${at % 2 ? 'before' : 'after'}`)) { killed += 1; at += EVERY; }
  t.diagnostic(`killed at ${killed} of ${at} files`);
  assert.ok(killed > 2);
  assert.equal(x.files().length, x.j41.jobs.size, 'no purchase is left that was never ordered');
});
