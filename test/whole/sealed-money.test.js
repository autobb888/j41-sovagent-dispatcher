'use strict';
// A sealed hire of an uneven price that is extended, disputed and paid back whole. Until the end of 2026 Junction41 added an extension to a float, and hires
// from before still have such sums: 0.7 and 0.1 are 0.7999999999999999 there. After it a second dispute, which has to be reached too.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRig, canRun } = require('./rig');
const { assertNowhere } = require('./places');
const { WORK, standInModel, worker, buyerOf, encrypts, serviceOf, step, until } = require('./sealed-scene');

const skip = !canRun() && 'no built Junction41 (README.md)';
const YES = [/\(y\/N\)/, 'y'];
const said = (c, line, out) => { if (process.env.J41_RIG_SAID) fs.appendFileSync(process.env.J41_RIG_SAID, `\n$ ${c.who}: ${line}\n${out}\n`); };

test('a sealed hire of 0.7 that was extended by 0.1 is paid back to the satoshi, and the dispute after it too', { skip, timeout: 2_400_000 }, async (t) => {
  const model = await standInModel();
  t.after(() => model.close());
  const rig = await createRig({ name: 'sealedmoney', isBetween: true });
  t.after(() => rig.close());
  await step('Junction41 starts', () => rig.j41.start());
  const sue = worker(rig, 'sue', model, { isReady: true, listing: { ...WORK, price: 0.7 } });
  const ben = buyerOf(rig, 'ben');
  const types = async (c, line, answers = [YES]) => { const is = await c.types(line, answers, { mayAsk: true }); said(c, line, is.out); assert.equal(is.code, 0, `${line}: ${is.out.slice(-1500)}`); return is.out; };
  await step('the seller and the buyer get ready, without SovGuard', async () => {
    await sue.listed();
    for (const c of [sue, ben]) await encrypts(c);
    await sue.types('j41-dispatcher sovguard off');
    await ben.types('j41-dispatcher sovguard off --buying');
    await sue.start();
    await until('the key of a seller who is ready', () => /sue takes sealed hires\. /.test(sue.said()), 600_000);
  });
  const service = await serviceOf(rig, sue);
  const rowOf = async (id) => (await rig.sql('SELECT status, amount FROM jobs WHERE id = $1', [id]))[0];
  const order = async (no, text) => {
    const id = /✅ Job (\S+) created/.exec(await types(ben, `j41-dispatcher hire ben ${sue.iAddress} --service ${service} --amount 0.7 --description "${text}" --request-id ${no} --pay`))[1];
    await until('the work', () => model.prompts.some((p) => p.asked.includes(text)), 240_000);
    await rig.passTime(40_000); // a buyer's dispatcher waits 30 seconds between two payments
    return id;
  };
  const extend = async (id, amount) => {
    const line = `j41-dispatcher extend ben ${id} --amount ${amount} --reason "One page more."`;
    await until(`the extension of ${amount}`, async () => {
      const is = await ben.types(line, [YES], { mayAsk: true });
      said(ben, line, is.out);
      if (is.code === 0) return true;
      const waits = /sealed approve (\S+ \S+)/.exec((await sue.types('j41-dispatcher sealed list')).out); // a busy computer doesn't approve by itself
      if (waits) await types(sue, `j41-dispatcher sealed approve ${waits[1]}`);
      throw new Error(is.out.slice(-1200));
    }, 300_000);
    await rig.passTime(40_000);
  };
  const refuses = async (id) => {
    await types(ben, `j41-dispatcher end-session ben ${id} --reason "That is all."`);
    await until('the work to come', async () => (await rowOf(id)).status === 'delivered', 240_000).catch((e) => { throw new Error(`${e.message}\n${sue.said().slice(-2500)}`); });
    await types(ben, `j41-dispatcher dispute ben ${id} --reason "It is about something else."`);
    await until('the answer', async () => { const is = await sue.types(`j41-dispatcher respond-dispute ${id} --agent sue --action refund --refund-percent 100 --message "You are right."`, [YES], { mayAsk: true }); said(sue, 'respond-dispute', is.out); return is.code === 0; }, 240_000);
  };

  const first = await step('a hire for 0.7', () => order(1, 'A letter about snow'));
  await step('extended by 0.1', () => extend(first, '0.1'));
  const { amount } = await until('it to count', async () => { const row = await rowOf(first); return row.amount > 0.75 && row; }, 120_000);
  assert.equal(amount, 0.8);
  await rig.sql('UPDATE jobs SET amount = $2 WHERE id = $1', [first, 0.7 + 0.1]);
  assert.equal((await rowOf(first)).amount, 0.7999999999999999, 'as in a hire that was extended before the update');
  const second = await step('another hire for 0.7', () => order(2, 'A letter about rain'));
  await step('both are disputed, and the seller gives all of it back', async () => { await refuses(first); await refuses(second); });
  const queue = await step('both refunds are in the seller\'s list, with the sums that were paid', () => until('both refunds', () => {
    const all = sue.read('pending-refunds.json') ?? {};
    return all[first] && all[second] && all;
  }, 400_000).catch((e) => { throw new Error(`${e.message}\n${sue.said().split('\n').filter((l) => /DisputeSweep/.test(l)).slice(-8).join('\n')}`); }));
  for (const [id, sum] of [[first, 0.8], [second, 0.7]]) assert.deepEqual([queue[id].status, queue[id].refundAmount, queue[id].buyerAddress], ['pending_approval', sum, ben.iAddress], queue[id].reason);
  await step('they go out', async () => {
    for (const id of [first, second]) {
      await until('the refund to go out', async () => { const line = `j41-dispatcher refunds approve ${id.slice(0, 8)}`; const is = await sue.types(line, [YES], { mayAsk: true }); said(sue, line, is.out); return /txid|refunded|sent/i.test(is.out) && !/HELD/.test(is.out); }, 300_000);
      await rig.passTime(40_000);
    }
  });
  await step('the buyer sees them', async () => {
    for (const id of [first, second]) await until('its transaction', async () => { const { out } = await ben.types(`j41-dispatcher inspect ben ${id}`); return /refund_txid[^\n]*[0-9a-f]{64}/.test(out) && out; }, 300_000).then((out) => said(ben, 'inspect', out));
  });
  await step('nothing of it is readable anywhere', () => assertNowhere({ rig, seller: sue, buyer: ben }, ['A letter about snow', 'A letter about rain', 'One page more.', 'That is all.', 'It is about something else.', 'You are right.']));
  assert.ok(!/DisputeSweep\][^\n]*(sweep failed|needs_review)/.test(sue.said()));
  assert.deepEqual(rig.j41.troubles(/ERROR|FATAL/), []);
});
