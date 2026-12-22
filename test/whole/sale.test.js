'use strict';
// Run 1: price → order → sealed → fee and price paid → one confirmation → released → fetched → opened, checked and saved.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRig, canRun } = require('./rig');
const { step, rowOf, rowsTo, sha256, dataset, fileDataset, dataSeller, publish, untilStage, hire, pay, open, rowsIn } = require('./scene');

const ROWS = 500;
const MANY = 2_000_001; // one more than a dataset with a root may have
const book = Buffer.from(Array.from({ length: 9000 }, (_, i) => `Line ${i}: Äpfel, 苹果 and 🍎.\r\n`).join(''));

const SALES = [
  { name: 'rows with a root', id: 'apples', flags: ['--where', 'color:eq:red', '--sort', 'n:desc', '--limit', '20'], isProved: true, rows: Array.from({ length: 20 }, (_, i) => rowOf(ROWS - 1 - 2 * i)) },
  { name: 'rows without a root', id: 'many', flags: ['--where', 'n:gte:1999990'], isProved: false, rows: Array.from({ length: 11 }, (_, i) => ({ n: 1_999_990 + i })) },
  { name: 'the whole', id: 'apples', flags: ['--whole'], isProved: true, rows: Array.from({ length: ROWS }, (_, i) => rowOf(i)) },
  { name: 'a file', id: 'notes', flags: ['--whole'], isProved: true, file: book },
];

const OPTIONS = { skip: !canRun() && 'no built Junction41 (README.md)', timeout: 600_000 };

async function sell(t, name, datasets, sales) {
  const rig = await createRig({ name });
  t.after(() => rig.close());
  await step('Junction41 starts', () => rig.j41.start());
  const seller = dataSeller(rig, 'sue', datasets());
  const buyer = rig.createComputer('ben');
  await step('the seller is listed', () => seller.listed());
  await step('the seller\'s dispatcher starts', () => seller.start());
  await step('datasets publish, and Junction41 verifies the catalog', () => publish(rig, seller));
  for (const { datasetId, edition } of seller.read('agents/sue/datasets/catalog.json').datasets) assert.equal(edition.rowsRoot !== undefined, datasetId === 'apples', `${datasetId}: a root`);

  for (const sale of sales) {
    await t.test(sale.name, async () => {
      const ordered = await step(`${sale.name}: hire`, () => hire(rig, buyer, seller, sale.id, ...sale.flags));
      assert.deepEqual([ordered.code, ordered.step], ['DATA_READY', 'sealed']);

      const paid = await step(`${sale.name}: pay`, () => pay(buyer, ordered.jobId));
      const { vout, confirmations } = rig.node.tx(paid.txid);
      const to = (address) => vout.filter((o) => o.scriptPubKey.addresses?.[0] === address).reduce((s, o) => s + o.valueSat, 0);
      assert.deepEqual([to(seller.iAddress), to(rig.fee.address)], [Math.round(ordered.amount * 1e8), Math.round(ordered.fee * 1e8)], 'the price and the fee, as ordered');
      assert.ok(confirmations >= 1);

      const opened = await step(`${sale.name}: open`, async () => {
        await untilStage(rig, ordered.jobId, 'released', 1000);
        return open(buyer, ordered.jobId);
      });
      if (sale.file) assert.equal(sha256(fs.readFileSync(opened.file)), sha256(sale.file));
      else assert.deepEqual(rowsIn(opened.file), sale.rows);
      assert.equal(opened.isProved, sale.isProved);
    });
  }
  assert.deepEqual([rig.node.unknown, rig.node.faults], [undefined, undefined], 'the stand-in node knew every call');
  assert.deepEqual(rig.j41.troubles(/ERROR|FATAL/), [], 'Junction41 logged no error');
}

const FEW = [{ ...dataset('apples'), content: rowsTo(ROWS) }, { ...fileDataset('notes'), content: book }];
test('rows with a root, the whole, and a file: from the price to the opened data', OPTIONS, (t) => sell(t, 'sale', () => FEW, SALES.filter((s) => s.id !== 'many')));
test('rows without a root: from the price to the opened data', OPTIONS, (t) => sell(t, 'many', () => [
  { ...dataset('many', { fields: [{ name: 'n', type: 'number' }] }), content: Array.from({ length: MANY }, (_, i) => `{"n":${i}}\n`).join('') },
], SALES.filter((s) => s.id === 'many')));
