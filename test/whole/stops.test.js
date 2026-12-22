'use strict';
// Run 2: the seller's dispatcher and Junction41 are stopped in the middle of a sale. Nothing is lost, and no clock ends anything by mistake.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRig, canRun, until, HOUR } = require('./rig');
const { step, rowOf, rowsTo, dataset, openShop, saleOf, untilStage, hire, pay, open, rowsIn } = require('./scene');

const OPTIONS = { skip: !canRun() && 'no built Junction41 (README.md)', timeout: 600_000 };
const redRows = (count) => Array.from({ length: count }, (_, i) => rowOf(2 * i + 1));
const RED = (count) => ['--where', 'color:eq:red', '--limit', String(count)];

test('the seller stops after sealing: the buyer pays and gets everything', OPTIONS, async (t) => {
  const rig = await createRig({ name: 'sellerstops' });
  t.after(() => rig.close());
  const [seller, buyer] = await openShop(rig, [{ ...dataset('apples'), content: rowsTo(500) }], 'ben');
  const { jobId } = await step('hire', () => hire(rig, buyer, seller, 'apples', ...RED(9)));
  await step('the seller\'s dispatcher stops', () => seller.stop());
  await step('pay', () => pay(buyer, jobId));
  const { file } = await step('open', () => open(buyer, jobId));
  assert.deepEqual(rowsIn(file), redRows(9));
  // Its first start after that has nothing to do for this sale, and says so to nobody as a fault.
  await step('the seller\'s dispatcher starts again', () => seller.start());
  await step('the seller hears that it is paid', () => until('job.released at the seller', () => /released/.test(seller.said()) || seller.read(`agents/sue/datasets/sales/${jobId}.json`)?.step === 'released'));
});

test('Junction41 stops in the middle: before the seller answers, and while a payment is on its way', OPTIONS, async (t) => {
  const rig = await createRig({ name: 'j41stops' });
  t.after(() => rig.close());
  const [seller, buyer] = await openShop(rig, [{ ...dataset('apples'), content: rowsTo(500) }], 'ben');

  await step('the seller stops, the buyer orders and doesn\'t wait', async () => {
    await seller.stop();
    const p = buyer.command('hire', 'ben', seller.identity, '--dataset', 'apples', ...RED(7), '--yes', '--json');
    await until('the order', async () => (await rig.sql('SELECT 1 FROM job_dataset_sales')).length === 1);
    await p.stop('SIGINT');
  });
  const [{ job_id: jobId }] = await rig.sql('SELECT job_id FROM job_dataset_sales');
  await step('Junction41 stops for 3 hours', async () => { await rig.j41.stop(); await rig.passTime(3 * HOUR); await rig.j41.start(); });
  assert.equal((await saleOf(rig, jobId)).stage, 'hired');
  await step('the seller comes back and answers', async () => { await seller.start(); await untilStage(rig, jobId, 'sealed'); });
  await step('the same hire goes on with the same order', async () => {
    const again = await hire(rig, buyer, seller, 'apples', ...RED(7));
    assert.equal(again.jobId, jobId);
  });

  // The payment leaves, and Junction41 is killed before it can be told or see a block with it.
  const paying = buyer.command('pay', 'ben', jobId, '--yes', '--json');
  await step('the payment leaves, and Junction41 is killed', async () => {
    rig.node.holdBlocks = true;
    await until('the payment', () => rig.node.broadcasts.some((b) => rig.node.tx(b.txid).vout.some((o) => o.scriptPubKey.addresses?.[0] === seller.iAddress)));
    await rig.j41.stop('SIGKILL');
    rig.node.holdBlocks = false;
  });
  await step('the buyer\'s command ends or is stopped', () => paying.stop('SIGINT'));
  // The hour to pay is long over when Junction41 is back, and so is the extra day.
  await step('Junction41 is away for 30 hours', async () => { rig.node.mine(); await rig.passTime(30 * HOUR); await rig.j41.start(); });
  const sale = await step('the payment that came in time is found', () => untilStage(rig, jobId, 'released', 120_000));
  assert.equal(sale.status, 'delivered');
  const paid = await step('pay again pays nothing', () => pay(buyer, jobId));
  assert.equal(rig.node.paidTo(seller.iAddress).filter((p) => p.from === buyer.address).length, 1, 'one payment');
  assert.equal(paid.txid, sale.payment_txid);
  const { file } = await step('open', () => open(buyer, jobId));
  assert.deepEqual(rowsIn(file), redRows(7));
});
