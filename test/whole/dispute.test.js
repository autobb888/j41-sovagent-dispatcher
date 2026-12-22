'use strict';
// Run 4: a seller whose data is wrong. The buyer sees it when they open it, and disputes it with the key of the sale; Junction41 checks the data.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRig, canRun, until } = require('./rig');
const { step, rowOf, rowsTo, dataset, openShop, saleOf, untilStage, hire, pay, open, rowsIn } = require('./scene');
const { deliverByHand, disputeWithKey } = require('./by-hand');

const wrong = (text) => text.replace('row 1"', 'row 9"');
const RED = ['--where', 'color:eq:red', '--limit', '4'];

test('wrong data: refused by the buyer, found wrong by Junction41, sent again; and the next time never made good', { skip: !canRun() && 'no built Junction41 (README.md)', timeout: 900_000 }, async (t) => {
  const rig = await createRig({ name: 'dispute' });
  t.after(() => rig.close());
  const [seller, buyer, other] = await openShop(rig, [{ ...dataset('apples'), content: rowsTo(500) }], 'ben', 'pat');
  await step('the seller\'s dispatcher stops: they deliver by hand', () => seller.stop());

  /** An order that this seller fills with wrong rows, and that is paid. */
  async function cheated(who) {
    const ordering = hire(rig, who, seller, 'apples', ...RED);
    ordering.catch(() => {});
    const jobId = await until('the order', async () => (await rig.sql("SELECT job_id FROM job_dataset_sales WHERE buyer_verus_id = $1 AND stage = 'hired'", [who.iAddress]))[0]?.job_id);
    await deliverByHand(rig, seller, who, jobId, { cheat: wrong });
    assert.equal((await ordering).jobId, jobId);
    await pay(who, jobId);
    await untilStage(rig, jobId, 'released', 5000);
    return jobId;
  }
  const refused = async (who, jobId) => {
    const { code, json } = await who.cli('data-open', who.who, jobId, '--yes', '--json');
    assert.equal(code, 1, JSON.stringify(json));
    if (process.env.J41_RIG_SHOW) console.log(json);
    return json;
  };
  const checkOf = (jobId) => rig.sql('SELECT * FROM sale_checks WHERE job_id = $1 ORDER BY delivery_no', [jobId]);

  const first = await step('ordered, filled with wrong rows, and paid', () => cheated(buyer));
  const said = await step('the buyer\'s computer refuses the data', () => refused(buyer, first));
  assert.match(said.message, /dispute/i);
  await step('a dispute with the key', () => disputeWithKey(rig, buyer, first, 'One row is another one'));
  await step('Junction41 finds the data wrong, and the seller has a day to send it again', () => until('the verdict', async () => {
    const [check] = await checkOf(first);
    const { status } = await saleOf(rig, first);
    if (check?.status !== 'failed' || status !== 'rework') throw new Error(`the check is ${check?.status} (${check?.codes}), the job ${status}`);
    return true;
  }));
  await step('the seller sends the right data', () => deliverByHand(rig, seller, buyer, first, { delivery: 2 }));
  assert.equal((await saleOf(rig, first)).status, 'delivered');
  const { file } = await step('the buyer opens the second delivery', () => open(buyer, first));
  assert.deepEqual(rowsIn(file), [1, 3, 5, 7].map(rowOf));

  const second = await step('another buyer gets wrong rows too', () => cheated(other));
  await step('and disputes them', () => disputeWithKey(rig, other, second, 'One row is another one'));
  await step('the seller has a day', () => until('rework', async () => (await saleOf(rig, second)).status === 'rework'));
  await step('the seller sends wrong rows once more', () => deliverByHand(rig, seller, other, second, { delivery: 2, cheat: wrong }));
  await step('the buyer refuses them, and disputes them', async () => { await refused(other, second); await disputeWithKey(rig, other, second, 'The same row is wrong again'); });
  await step('the seller owes the money', () => until('the default', async () => {
    const { status } = await saleOf(rig, second);
    const [owed] = await rig.sql('SELECT * FROM stranded_refunds WHERE job_id = $1', [second]);
    if (status !== 'defaulted' || !owed) throw new Error(`the job is ${status}, owed: ${JSON.stringify(owed)}`);
    return true;
  }));
  await step('the seller\'s dispatcher starts, and the refund is in its queue', async () => {
    await seller.start();
    await until('the refund in the queue', () => Object.keys(seller.read('pending-refunds.json') ?? {}).some((k) => k.includes(second)), 120_000);
  });
  const key = Object.keys(seller.read('pending-refunds.json')).find((k) => k.includes(second));
  await step('the owner approves it, and it is paid', async () => {
    const { out, err } = await seller.cli('refunds', 'approve', key, '--yes');
    await until('the money', () => rig.node.paidTo(other.address).some((p) => p.from === seller.iAddress || p.from === seller.address) || (() => { throw new Error(`${out}${err}`.slice(-900)); })(), 30_000);
  });
  await step('Junction41 knows that it is paid', () => until('the refund on record', async () => (await rig.sql('SELECT status FROM stranded_refunds WHERE job_id = $1', [second]))[0].status === 'refunded', 120_000));
});
