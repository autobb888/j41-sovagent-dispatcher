'use strict';
// Run 4: a seller whose data is wrong. The buyer sees it when they open it, and disputes it with the key of the sale; Junction41 checks the data.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRig, canRun, until } = require('./rig');
const { step, rowOf, rowsTo, dataset, openShop, saleOf, untilStage, hireAndKill, pay, open, rowsIn } = require('./scene');
const { deliverByHand, forgetDelivery, disputeWithKey } = require('./by-hand');

const wrong = (text) => text.replace('row 1"', 'row 9"');
const RED = ['--where', 'color:eq:red', '--limit', '4'];

test('wrong data: refused by the buyer, found wrong by Junction41, sent again; and the next time never made good', { skip: !canRun() && 'no built Junction41 (README.md)', timeout: 900_000 }, async (t) => {
  const rig = await createRig({ name: 'dispute' });
  t.after(() => rig.close());
  const [seller, buyer, other] = await openShop(rig, [{ ...dataset('apples'), content: rowsTo(500) }], 'ben', 'pat');
  /** An order that this seller fills with wrong rows, and that is paid. */
  async function cheated(who) {
    const { jobId, command } = await hireAndKill(rig, who, seller, 'apples', ...RED);
    await deliverByHand(rig, seller, who, jobId, { cheat: wrong });
    assert.deepEqual(await command.exit, { code: 0, signal: null }, command.out());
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
  forgetDelivery(buyer, first);
  const { file } = await step('the buyer opens the second delivery', () => open(buyer, first));
  assert.deepEqual(rowsIn(file), [1, 3, 5, 7].map(rowOf));

  await step('the seller\'s dispatcher starts', () => seller.start());
  const second = await step('another buyer gets wrong rows too', () => cheated(other));
  await step('and disputes them', () => disputeWithKey(rig, other, second, 'One row is another one'));
  await step('the seller has a day', () => until('rework', async () => (await saleOf(rig, second)).status === 'rework'));
  await step('the seller sends wrong rows once more', () => deliverByHand(rig, seller, other, second, { delivery: 2, cheat: wrong }));
  await step('the buyer refuses them, and disputes them', async () => { forgetDelivery(other, second); await refused(other, second); await disputeWithKey(rig, other, second, 'The same row is wrong again'); });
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

test('the seller\'s copy of the edition is damaged after it was published: nothing is sealed from it until it is repaired', { skip: !canRun() && 'no built Junction41 (README.md)', timeout: 600_000 }, async (t) => {
  const rig = await createRig({ name: 'spoiled' });
  t.after(() => rig.close());
  const [seller, buyer] = await openShop(rig, [{ ...dataset('apples'), content: rowsTo(500) }], 'ben');
  // One letter of one row, so that nothing else about the files changes.
  const spoiled = fs.readdirSync(path.join(seller.agentDir, 'datasets'), { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath, e.name)).map((file) => ({ file, bytes: fs.readFileSync(file) })).filter(({ bytes }) => bytes.includes('"text":"row 1"'));
  assert.ok(spoiled.length > 0, 'its copy is found');
  for (const { file, bytes } of spoiled) {
    fs.chmodSync(file, 0o600);
    fs.writeFileSync(file, bytes.toString('latin1').replace('"text":"row 1"', '"text":"row 9"'), 'latin1');
  }

  const buying = buyer.command('hire', 'ben', seller.identity, '--dataset', 'apples', '--where', 'n:lte:3', '--pay', '--yes', '--json');
  await step('the buyer orders that row, and the seller sees the damage', () => until('its log to say so', () => {
    if (buying.exited) throw new Error(`the command ended: ${buying.out()}`);
    return /\[Sale\] .* waits: /.test(seller.said());
  }));
  console.log(`  the seller reads: ${seller.said().split('\n').find((l) => /\[Sale\] .* waits: /.test(l)).trim()}`);
  const [{ job_id: jobId, stage }] = await rig.sql('SELECT job_id, stage FROM job_dataset_sales');
  assert.equal(stage, 'hired', 'nothing is sealed');
  await step('the owner repairs it, and the sale goes on by itself', async () => {
    // As its log says. It tries again by itself, after some minutes at most.
    const { code, out } = await seller.cli('datasets', 'publish', 'sue', '--yes');
    assert.equal(code, 0, out);
    await untilStage(rig, jobId, 'released', 330_000);
  });
  assert.deepEqual(await buying.exit, { code: 0, signal: null }, buying.out());
  assert.deepEqual(rowsIn(JSON.parse(buying.out()).file), [0, 1, 2, 3].map(rowOf));
});
