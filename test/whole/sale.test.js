'use strict';
// Run 1: price → order → sealed → fee and price paid → one confirmation → released → fetched → opened, checked and saved.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRig, canRun } = require('./rig');
const { step, rowOf, rowsTo, sha256, dataset, fileDataset, dataSeller, publish, untilStage, savedIn, COIN } = require('./scene');

const ROWS = 500;
const MANY = 2_000_001; // one more than a dataset with a root may have
const book = Buffer.from(Array.from({ length: 9000 }, (_, i) => `Line ${i}: Äpfel, 苹果 and 🍎.\r\n`).join(''));

const SALES = [
  { name: 'rows with a root', id: 'apples', flags: ['--where', 'color:eq:red', '--sort', 'n:desc', '--limit', '20'], rows: Array.from({ length: 20 }, (_, i) => rowOf(ROWS - 1 - 2 * i)) },
  { name: 'rows without a root', id: 'many', flags: ['--where', 'n:gte:1999990'], rows: Array.from({ length: 11 }, (_, i) => ({ n: 1_999_990 + i })) },
  { name: 'the whole', id: 'apples', flags: ['--whole'], rows: Array.from({ length: ROWS }, (_, i) => rowOf(i)) },
  { name: 'a file', id: 'notes', flags: ['--whole'], file: book },
];

test('four sales from the price to the opened data', { skip: !canRun() && 'no built Junction41 (README.md)', timeout: 600_000 }, async (t) => {
  const rig = await createRig({ name: 'sale' });
  t.after(() => rig.close());
  await step('Junction41 starts', () => rig.j41.start());
  const seller = dataSeller(rig, 'sue', [
    { ...dataset('apples'), content: rowsTo(ROWS) },
    { ...dataset('many', { fields: [{ name: 'n', type: 'number' }] }), content: Array.from({ length: MANY }, (_, i) => `{"n":${i}}\n`).join('') },
    { ...fileDataset('notes'), content: book },
  ]);
  const buyer = rig.createComputer('ben');
  await step('the seller is listed', () => seller.listed());
  await step('the seller\'s dispatcher starts', () => seller.start());
  await step('datasets publish, and Junction41 verifies the catalog', () => publish(rig, seller));
  const catalog = seller.read('agents/sue/datasets/catalog.json').datasets;
  assert.equal(catalog.find((d) => d.datasetId === 'many').edition.rowsRoot, undefined, 'the many have no root');
  assert.match(catalog.find((d) => d.datasetId === 'apples').edition.rowsRoot, /^[0-9a-f]{64}$/);

  for (const sale of SALES) {
    await t.test(sale.name, async () => {
      const ordered = await step(`${sale.name}: hire`, async () => {
        const { code, out, json } = await buyer.cli('hire', 'ben', seller.identity, '--dataset', sale.id, ...sale.flags, '--yes', '--json');
        assert.equal(code, 0, out);
        return json;
      });
      assert.deepEqual([ordered.code, ordered.step], ['DATA_READY', 'sealed']);
      assert.equal(rig.node.paidTo(seller.iAddress).some((p) => p.txid === ordered.txid), false, 'nobody has paid yet');

      const paid = await step(`${sale.name}: pay`, async () => {
        const { code, out, json } = await buyer.cli('pay', 'ben', ordered.jobId, '--yes', '--json');
        assert.equal(code, 0, out);
        return json;
      });
      const onChain = rig.node.tx(paid.txid);
      const to = (address) => onChain.vout.filter((o) => o.scriptPubKey.addresses?.[0] === address).reduce((s, o) => s + o.valueSat, 0);
      assert.deepEqual([to(seller.iAddress), to(rig.fee.address)], [Math.round(ordered.amount * 1e8), Math.round(ordered.fee * 1e8)], 'the price and the fee, as ordered');
      assert.ok(onChain.confirmations >= 1);

      const opened = await step(`${sale.name}: open`, async () => {
        await untilStage(rig, ordered.jobId, 'released', 1000);
        const { code, out, json } = await buyer.cli('data-open', 'ben', ordered.jobId, '--yes', '--json');
        assert.equal(code, 0, out);
        return json;
      });
      if (process.env.J41_RIG_SHOW) console.log(opened);
      const saved = savedIn(opened.dir ?? opened.out ?? opened.folder, sale.file && 'notes.txt');
      if (sale.file) assert.equal(sha256(saved), sha256(sale.file));
      else assert.deepEqual(saved.toString().trim().split('\n').map((l) => JSON.parse(l)), sale.rows);
    });
  }
  assert.deepEqual([rig.node.unknown, rig.node.faults], [undefined, undefined], 'the stand-in node knew every call');
  assert.deepEqual(rig.j41.troubles(/ERROR|FATAL/), [], 'Junction41 logged no error');
});
