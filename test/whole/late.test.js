'use strict';
// Run 3: an order that nobody pays ends, and its data goes. Who pays too late is owed the money: the seller's queue has it once, and pays it once.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRig, canRun, until, HOUR } = require('./rig');
const { step, rowOf, rowsTo, dataset, CATCHES_UP, openShop, saleOf, untilStage, hire, pay, open, payByPhone, partsOf, rowsIn } = require('./scene');

test('unpaid, paid within the extra day, and paid too late', { skip: !canRun() && 'no built Junction41 (README.md)', timeout: 900_000 }, async (t) => {
  const rig = await createRig({ name: 'late' });
  t.after(() => rig.close());
  const [seller, never, slow, late] = await openShop(rig, [{ ...dataset('apples'), content: rowsTo(500) }], 'nat', 'sam', 'ben');
  const [unpaid, inTheDay, tooLate] = await step('three orders', () => Promise.all([
    hire(rig, never, seller, 'apples', '--where', 'n:lt:5'.replace('lt', 'lte')), hire(rig, slow, seller, 'apples', '--where', 'n:lte:6'), hire(rig, late, seller, 'apples', '--where', 'n:lte:7'),
  ]));
  assert.ok(partsOf(rig, unpaid.jobId).length > 0, 'its data is stored');

  await step('the hour to pay is over', () => rig.passTime(HOUR + 60_000));
  const expired = await step('the orders end', () => Promise.all([unpaid, inTheDay, tooLate].map((o) => untilStage(rig, o.jobId, 'expired'))));
  assert.deepEqual(expired.map((s) => s.status), ['cancelled', 'cancelled', 'cancelled']);

  await step('paid within the extra day: it is completed', async () => { await pay(slow, inTheDay.jobId); await untilStage(rig, inTheDay.jobId, 'released', 5000); });
  assert.deepEqual(rowsIn((await step('open', () => open(slow, inTheDay.jobId))).file), Array.from({ length: 7 }, (_, n) => rowOf(n)));

  await step('the extra day is over', () => rig.passTime(24 * HOUR));
  await step('the orders are closed', () => Promise.all([unpaid, tooLate].map((o) => untilStage(rig, o.jobId, 'closed', CATCHES_UP))));
  await step('their data is gone', () => until('the parts to be deleted', () => partsOf(rig, unpaid.jobId).length === 0 && partsOf(rig, tooLate.jobId).length === 0));

  await step('`pay` refuses now, and pays nothing', async () => {
    const { json } = await late.cli('pay', 'ben', tooLate.jobId, '--yes', '--json');
    assert.equal(json.ok, false, JSON.stringify(json));
    assert.deepEqual(rig.node.paidTo(seller.iAddress).filter((p) => p.from === late.address), []);
  });
  const txid = await step('the phone pays all the same', () => { const id = payByPhone(rig, late, seller, tooLate); rig.node.mine(); return id; });
  await step('Junction41 finds it, and the seller owes it', () => until('a refund that is owed', async () => (await rig.sql("SELECT * FROM stranded_refunds WHERE job_id = $1", [tooLate.jobId])).some((l) => l.paid_txid === txid), 120_000));
  // It asks what it owes when it starts, and every 5 minutes; Junction41 only names a payment that has its confirmations.
  await step('the seller\'s dispatcher starts again', async () => { await seller.stop(); rig.node.mine(10); await seller.start(); });
  await step('the seller\'s queue has it, once', () => until('the refund in the queue', async () => {
    const { out } = await seller.cli('refunds', 'list');
    const lines = out.split('\n').filter((l) => l.includes(tooLate.jobId.slice(0, 8)));
    if (lines.length === 0) throw new Error(out.slice(-600));
    return true;
  }, 180_000));
  const queue = Object.entries(seller.read('pending-refunds.json') ?? {}).filter(([key, e]) => key.includes(tooLate.jobId) || e.jobId === tooLate.jobId);
  assert.equal(queue.length, 1, JSON.stringify(queue));

  const { out } = await step('the owner approves it', () => seller.cli('refunds', 'approve', queue[0][0], '--yes'));
  const back = () => rig.node.paidTo(late.address).filter((p) => p.from === seller.iAddress || p.from === seller.address);
  await step('it is paid back', () => until('the refund on the chain', () => back().length > 0 || (() => { throw new Error(out.slice(-800)); })()));
  await step('a second approval pays nothing', () => seller.cli('refunds', 'approve', queue[0][0], '--yes'));
  assert.deepEqual(back().map((p) => p.sats), [Math.round(tooLate.amount * 1e8)], 'the price, once');
  // The seller's dispatcher reports it once it is confirmed, beside the same question.
  await step('the seller\'s dispatcher starts again', async () => { await seller.stop(); rig.node.mine(10); await seller.start(); });
  await step('Junction41 knows that it is settled', () => until('the leg to be settled', async () => (await rig.sql('SELECT * FROM stranded_refunds WHERE job_id = $1', [tooLate.jobId])).some((l) => l.status === 'refunded' && l.refund_txid === back()[0].txid), 60_000));
  assert.equal((await saleOf(rig, tooLate.jobId)).stage, 'closed');
});
