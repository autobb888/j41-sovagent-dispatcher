'use strict';
// Run 2: the seller's dispatcher and Junction41 are stopped in the middle of a sale. Nothing is lost, and no clock ends anything by mistake.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRig, canRun, until, HOUR } = require('./rig');
const { step, rowOf, rowsTo, dataset, listingContent, CATCHES_UP, openShop, saleOf, untilStage, good, hire, hireAndKill, pay, open, rowsIn } = require('./scene');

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
  // It hears so from Junction41's webhook or from its own poll, whichever comes first, and has nothing to do.
  await step('the seller\'s dispatcher starts again', () => seller.start());
  await step('the seller hears that it is sold', () => until('its log to say so', () => seller.said().includes(`[Sale] ${jobId}: sold for `)));
});

test('Junction41 stops in the middle: before the seller answers, and while a payment is on its way', OPTIONS, async (t) => {
  const rig = await createRig({ name: 'j41stops' });
  t.after(() => rig.close());
  const [seller, buyer] = await openShop(rig, [{ ...dataset('apples'), content: rowsTo(500) }], 'ben');

  const jobId = await step('the buyer orders, the seller\'s computer dies, and the buyer doesn\'t wait', async () => {
    const order = await hireAndKill(rig, buyer, seller, 'apples', ...RED(7));
    await order.command.stop('SIGINT');
    return order.jobId;
  });
  await step('Junction41 stops for 3 hours', async () => { await rig.j41.stop(); await rig.passTime(3 * HOUR); await rig.j41.start(); });
  assert.equal((await saleOf(rig, jobId)).stage, 'hired');
  await step('the seller comes back and answers', async () => { await seller.start(); await untilStage(rig, jobId, 'sealed'); });
  await step('the same hire goes on with the same order', async () => {
    const again = await hire(rig, buyer, seller, 'apples', ...RED(7));
    assert.equal(again.jobId, jobId);
  });

  // The payment leaves, and Junction41 is killed before it can be told or see a block with it.
  const paidBy = () => rig.node.paidTo(seller.iAddress).filter((p) => p.from === buyer.address);
  const paying = buyer.command('pay', 'ben', jobId, '--yes', '--json');
  await step('the payment leaves, and Junction41 is killed', async () => {
    rig.node.holdBlocks = true;
    await until('the payment', () => paidBy().length === 1);
    await rig.j41.stop('SIGKILL');
    rig.node.holdBlocks = false;
  });
  await step('the buyer\'s command ends or is stopped', () => paying.stop('SIGINT'));
  // The hour to pay is long over when Junction41 is back, and so is the extra day.
  await step('Junction41 is away for 30 hours', async () => { rig.node.mine(); await rig.passTime(30 * HOUR); await rig.j41.start(); });
  const sale = await step('the payment that came in time is found', () => untilStage(rig, jobId, 'released', CATCHES_UP));
  assert.equal(sale.status, 'delivered');
  const paid = await step('pay again pays nothing', () => pay(buyer, jobId));
  assert.equal(paidBy().length, 1, 'one payment');
  assert.equal(paid.txid, sale.payment_txid);
  const { file } = await step('open', () => open(buyer, jobId));
  assert.deepEqual(rowsIn(file), redRows(7));
});

test('the buyer\'s dispatcher is killed while it opens what was bought: it is open after the next start, and nothing half lies about', OPTIONS, async (t) => {
  const rig = await createRig({ name: 'openerstops' });
  t.after(() => rig.close());
  const [seller] = await openShop(rig, [{ ...dataset('apples'), content: rowsTo(20_000) }]);
  const ben = rig.createComputer('ben', { kind: 'agent', contentmultimap: listingContent({ name: 'ben', kind: 'agent' }), env: { J41_RIG_OPENER: '1' } });
  await step('the buyer is listed', () => ben.listed());
  const purchases = path.join(ben.agentDir, 'data-purchases');
  const under = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)).sort();
  const files = [];
  const lists = async () => (await ben.cli('data-purchases', 'ben', '--json')).json.purchases;

  for (const [i, moment] of ['fetching', 'saving', 'saved'].entries()) {
    const count = 6000 + i; // another order each time
    const { jobId } = await step(`${moment}: hire`, () => hire(rig, ben, seller, 'apples', ...RED(count)));
    const paying = ben.command('pay', 'ben', jobId, '--yes', '--json');
    await step(`${moment}: the payment leaves, and the command that waits for it is stopped`, async () => {
      rig.node.holdBlocks = true;
      await until('the payment', () => rig.node.paidTo(seller.iAddress).filter((p) => p.from === ben.address).length === i + 1);
      await paying.stop('SIGINT');
      rig.node.holdBlocks = false;
      await untilStage(rig, jobId, 'released');
    });
    fs.writeFileSync(path.join(ben.home, 'kill-at'), moment);
    await step(`${moment}: the dispatcher opens it in the background, and is killed`, async () => {
      await ben.start().catch(() => {});
      await until('it to be gone', () => ben.proc.exited);
      assert.equal(ben.proc.exited.signal, 'SIGKILL');
    });
    const { step: far, storedIn } = (await lists()).find((p) => p.jobId === jobId);
    assert.equal(far, 'released');
    const { parts } = JSON.parse(fs.readFileSync(path.join(storedIn, 'delivery.json'), 'utf8')).manifest;
    const isWhole = () => parts.every(({ bytes }, no) => fs.statSync(path.join(storedIn, String(no + 1)), { throwIfNoEntry: false })?.size === bytes);
    assert.equal(isWhole(), moment !== 'fetching');
    if (moment !== 'fetching') {
      const child = Number(fs.readFileSync(path.join(ben.home, 'opening'), 'utf8'));
      await until('the program that checks to be gone', () => { try { process.kill(child, 0); return false; } catch { return true; } }, 5000);
    }
    await step(`${moment}: after the next start it is open`, async () => {
      await ben.start();
      await until('it to say so', () => ben.said().includes('[Data] ben:'));
      await ben.stop();
    });
    const row = (await lists()).find((p) => p.jobId === jobId);
    assert.equal(row.step, 'opened');
    assert.deepEqual(rowsIn(row.files[0]), redRows(count));
    files.push(...row.files);
    assert.deepEqual(under(path.join(ben.agentDir, 'data')), [...files].sort(), 'one file for each order, and nothing beside it');
    assert.equal(isWhole(), true);
    assert.deepEqual(under(purchases).filter((file) => !/\/[^/]+-\d+(\.json|\/delivery\.json|\/\d+)$/.test(file)), []);
  }
});
