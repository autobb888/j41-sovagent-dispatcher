'use strict';
// Fix batch W3, through real dispatcher processes: a payment Junction41 reports and the Verus node that the seller's computer asks does not
// show (no money goes back on Junction41's word alone), and an activation whose webhook the seller never got (M3).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { rig, sleep, I } = require('./lib/rig.js');

async function two(t, name) {
  const s = await rig(`${name}-s`, { who: ['model'] });
  t.after(() => s.close());
  const b = await rig(`${name}-b`, { who: ['buyer'], join: s });
  t.after(() => b.close());
  await s.start(); await b.start();
  await b.harness([b.rule('model')]); await sleep(1000);
  return { s, b, j: s.j };
}

test('a seller whose node never showed the payment ends the contract and sends no refund, until its node shows the money', async (t) => {
  const { s, b, j } = await two(t, 'neverpaid');
  j.opts.nodeTx = 'unseen';
  const { contract } = await b.bought('model', { alias: 'm1' });
  assert.equal((await b.chat()).body.error.code, 'payment_unconfirmed');
  const end = await s.cli('contracts', 'end', contract.id, '--sold');
  assert.equal(contract.state, 'ended', end.out);
  j.settle(contract, '0.5');
  const before = j.broadcasts.length;
  const key = `stranded:contract:${contract.id}`;
  await s.kill('SIGTERM');
  await s.start();
  const filed = path.join(s.dir, 'pending-refunds.json');
  await s.until(() => fs.existsSync(filed) && JSON.parse(fs.readFileSync(filed, 'utf8'))[key], 20000, 'the refund is filed');
  const list = await s.cli('refunds', 'list');
  const approve = await s.cli('refunds', 'approve', key, '--yes');
  await s.cli('refunds', 'approve', '--all', '--yes');
  assert.equal(j.broadcasts.length, before, `money has left on Junction41's word alone\n${approve.out}`);
  assert.equal(j.legs[0].status, 'owed');
  assert.match(approve.out, /is held\. No funds sent/);
  assert.match(list.out, /HELD[^]*--pay-unconfirmed/);
  assert.match(end.out, /holds up no new contract any more[^]*refund of that payment is still held/);
  // The node catches up: the same refund goes out, once.
  j.opts.nodeTx = null;
  Object.assign(j.txs.get(contract.credited[0].txid), { confirmations: 10, blockhash: 'b'.repeat(64), blocktime: Math.floor(Date.now() / 1000) });
  const paid = await s.cli('refunds', 'approve', key, '--yes');
  assert.equal(j.broadcasts.length, before + 1, paid.out);
  const { txid } = j.broadcasts.at(-1);
  assert.equal(j.legs[0].refundTxid, undefined, 'Junction41 says that a block has it, and the node doesn\'t show that yet');
  assert.match(paid.out, new RegExp(`Junction41 shows ${txid} in a block, and your Verus node doesn't, since`));
  await s.cli('refunds', 'approve', key, '--yes');
  assert.equal(j.broadcasts.length, before + 1);
  Object.assign(j.txs.get(txid), { confirmations: 1, blockhash: 'c'.repeat(64) });
  const noted = await s.cli('refunds', 'report', key, txid);
  assert.equal(j.legs[0].refundTxid, txid, noted.out);
  await s.cli('refunds', 'approve', key, '--yes');
  assert.equal(j.broadcasts.length, before + 1);
});

test('M3: a seller that never got the activation\'s webhook serves the buyer\'s calls within seconds', async (t) => {
  const { s, b, j } = await two(t, 'nonews');
  j.opts.deliver = (event, to) => !(event === 'contract.active' && to === I.model);
  const { contract } = await b.bought('model', { alias: 'm1' });
  assert.equal(s.disk('model', contract.nonce).state, 'accepted');
  const first = await b.chat();
  assert.equal(first.status === 200 ? null : first.body.error.code, 'contract_accepted', JSON.stringify(first.body));
  const ok = await b.until(async () => { const c = await b.chat(); return c.status === 200 ? c : null; }, 5000, 'an answered call');
  assert.equal(ok.status, 200);
});
