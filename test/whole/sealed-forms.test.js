'use strict';
// The two forms of a sealed order against a real Junction41: `J41-JOB|v:3` where the seller's program reads it, v:2 with a dispatcher 2.42 on either side, and then the day
// on which v:2 is over. J41_RIG_OLD242 is the folder of a dispatcher 2.42 with its packages.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { createRig, canRun } = require('./rig');
const { assertNowhere } = require('./places');
const { standInModel, worker, buyerOf, encrypts, serviceOf, jobOf, put, step, until } = require('./sealed-scene');

const OLD = process.env.J41_RIG_OLD242;
const skip = (!canRun() && 'no built Junction41 (README.md)') || (!OLD && 'J41_RIG_OLD242 names no 2.42');
const YES = [/\(y\/N\)/, 'y'];
const DAY = 86_400_000;
const rest = (ms) => new Promise((r) => { setTimeout(r, ms); });
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);

test('a sealed order in the form that the seller\'s program reads, with a dispatcher 2.42 on either side, and after the last day of the older form', { skip, timeout: 3_600_000 }, async (t) => {
  const model = await standInModel();
  t.after(() => model.close());
  // The older form is over 90 days after HIRE_V1_SINCE: here between 12 and 36 hours from now.
  const over = Date.parse(`${dayOf(Date.now() + DAY / 2)}T00:00:00Z`) + DAY;
  const rig = await createRig({ name: 'sealedforms', isBetween: true, env: { HIRE_V1_PHONE: 'true', HIRE_V1_SINCE: dayOf(over - 90 * DAY) } });
  t.after(() => rig.close());
  await rig.j41.start();
  const [newSeller, oldSeller] = [worker(rig, 'sue', model, { isReady: true }), worker(rig, 'old1', model, { isReady: true, code: OLD })];
  const [buyer, oldBuyer] = [buyerOf(rig, 'ben'), buyerOf(rig, 'old2', { code: OLD })];
  const all = [newSeller, oldSeller, buyer, oldBuyer];
  await step('they get ready', async () => {
    for (const c of [newSeller, oldSeller]) await c.listed();
    for (const c of all) { await encrypts(c); for (const buying of ['', ' --buying']) await c.types(`j41-dispatcher sovguard off${buying}`); }
    for (const c of [newSeller, oldSeller]) await c.start();
    for (const c of [newSeller, oldSeller]) await until(`${c.who} takes sealed hires`, () => c.said().includes(`${c.who} takes sealed hires.`), 600_000);
  });
  const services = new Map([[newSeller, await serviceOf(rig, newSeller)], [oldSeller, await serviceOf(rig, oldSeller)]]);
  let n = 0;
  const texts = [];
  const hire = async (from, seller, text) => {
    put(from, 'order.txt', text);
    texts.push(text);
    const id = `r${n += 1}`;
    const go = () => from.cli('hire', from.who, seller.iAddress, '--service', services.get(seller), '--amount', '1', '--currency', 'VRSCTEST', '--description-file', 'order.txt', '--request-id', id, '--yes', '--pay', '--json');
    let is = await go();
    for (let i = 0; is.json.retryable && i < 30; i += 1) { await rest(5000); is = await go(); } // the last payment isn't in a block yet
    return is;
  };
  /** The line that the buyer signed, as Junction41 has it. */
  const lineOf = async (from, id) => (await (await from.client()).getJob(id)).hire.text;
  /** The transactions that spend this computer's coins. */
  const { address } = createRequire(require.resolve('@junction41/sovagent-sdk/dist/index.js'))('@bitgo/utxo-lib');
  const paidBy = (c) => rig.node.broadcasts.filter((b) => b.hex.includes(address.fromBase58Check(c.address).hash.toString('hex'))).length;
  const heard = (text) => model.prompts.some((p) => p.asked.includes(text));
  const good = async (from, seller, text, form) => {
    const { json, out, err } = await hire(from, seller, text);
    assert.equal(json.ok, true, out.slice(-1200));
    assert.match(await lineOf(from, json.jobId), form);
    await until('its model hears it', () => heard(text), 300_000);
    return { id: json.jobId, err };
  };
  const V3 = /^J41-JOB\|v:3\|.*\|Svc:Letters\|Form:entry\|Terms:[0-9a-f]{64}\|/;
  const V2 = /^J41-JOB\|v:2\|.*\|Svc:Letters\|Terms:[0-9a-f]{64}\|/;
  const types = async (c, line, shows, answers = [YES]) => {
    const is = await c.types(line, answers, { mayAsk: true });
    assert.equal(is.code, 0, `${c.who}: ${line}: ${is.out.slice(-1500)}`);
    for (const what of [shows].flat()) assert.match(is.out, what, line);
    return is.out;
  };
  const delivered = async (from, id) => {
    await types(from, `j41-dispatcher end-session ${from.who} ${id} --reason "That is all."`, /./);
    await until('the work', async () => (await jobOf(rig, id)).status === 'delivered', 400_000);
  };
  const completes = async (from, id) => {
    let done;
    for (let i = 0; i < 30; i += 1) { done = await from.cli('complete', from.who, id, '--yes', '--json'); if (done.json.ok || !/not mined yet/.test(done.json.message)) break; await rest(5000); }
    assert.equal((await jobOf(rig, id)).status, 'completed', done.out.slice(-900));
  };

  await step('both of this version: v:3, delivered, disputed with the order itself as evidence, and answered', async () => {
    const { id } = await good(buyer, newSeller, 'An order of today for a seller of today.', V3);
    for (const c of [buyer, newSeller]) await types(c, `j41-dispatcher sealed show ${id}`, /An order of today for a seller of today\./);
    await delivered(buyer, id);
    await types(buyer, `j41-dispatcher artifacts ${buyer.who} ${id} --out work`, /Answer to: An order of today for a seller of today\./);
    put(buyer, 'why.txt', 'It is about something else.');
    texts.push('It is about something else.');
    await types(buyer, `j41-dispatcher dispute ben ${id} --reason-file why.txt`, /✅ Dispute opened/);
    await types(buyer, `j41-dispatcher dispute show ${id} order`, /✅ Shown: order\./);
    texts.shift(); // Junction41 may read the order from here on
    await types(newSeller, `j41-dispatcher dispute show ${id}`, [/Shown until now \(1\):/, /An order of today for a seller of today\./, /The proof holds, checked here: the buyer wrote it\./]);
    await types(newSeller, `j41-dispatcher respond-dispute ${id} --agent sue --action rejected --message "It is what you ordered."`, /./);
    texts.push('It is what you ordered.');
    await until('the answer', async () => { const { out } = await buyer.types(`j41-dispatcher inspect ben ${id}`); if (!/The seller's answer to your dispute:/.test(out)) throw new Error(out.slice(-900)); return true; }, 120_000);
  });
  await step('this buyer, a seller with 2.42: v:2, to the end; and the log says when that form is over', async () => {
    const { id, err } = await good(buyer, oldSeller, 'An order of today for a seller of before.', V2);
    const said = err.split('\n').filter((l) => l.includes('backend.form-ends')).map((l) => JSON.parse(l));
    assert.deepEqual(said.map((s) => [s.kind, s.v, s.until]), [['J41-JOB', 2, dayOf(over)]], err.slice(-600));
    await delivered(buyer, id);
    await completes(buyer, id);
  });
  await step('a buyer with 2.42, this seller: v:2, to the end', async () => {
    const { id } = await good(oldBuyer, newSeller, 'An order of before for a seller of today.', V2);
    await delivered(oldBuyer, id);
    await completes(oldBuyer, id);
  });

  await step('the day has come: only v:3 is taken, nobody pays for another one, and each reads why', async () => {
    await rig.passTime(over - rig.now() + 60_000);
    const count = async () => Number((await rig.sql('SELECT count(*) AS n FROM jobs'))[0].n);
    const [jobs, ...sent] = [await count(), paidBy(buyer), paidBy(oldBuyer)];
    for (const [from, seller, code] of [[oldBuyer, newSeller, 'FORM_OVER'], [buyer, oldSeller, 'SELLER_PROGRAM_TOO_OLD']]) {
      const { json, out } = await hire(from, seller, 'Nobody takes this one.');
      console.log(`  ${from.who} to ${seller.who}: ${json.code}: ${json.message}`);
      assert.deepEqual([json.ok, json.code, json.message.includes(code)], [false, 'HIRE_ORDER_NOT_TAKEN', true], out.slice(-900));
    }
    const read = await buyer.types(`j41-dispatcher hire ben ${oldSeller.iAddress} --service ${services.get(oldSeller)} --amount 1 --description-file order.txt --pay`, [YES], { mayAsk: true });
    assert.notEqual(read.code, 0);
    assert.match(read.out, /This seller can't be hired until they have updated the program that takes their hires\. .*\(SELLER_PROGRAM_TOO_OLD\)\./);
    assert.deepEqual([await count(), paidBy(buyer), paidBy(oldBuyer)], [jobs, ...sent]);
    assert.equal(heard('Nobody takes this one.'), false);
    await good(buyer, newSeller, 'An order after the last day.', V3);
  });
  await step('nothing of them is readable anywhere', () => assertNowhere({ rig, parties: all }, [...new Set(texts)]));
});
