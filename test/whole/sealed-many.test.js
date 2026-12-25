'use strict';
// Many hires at the same time for one seller, sealed and readable: the order of the messages, how long it takes, memory of each program, load of the database.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRig, canRun } = require('./rig');
const { assertNowhere } = require('./places');
const { standInModel, worker, buyerOf, encrypts, serviceOf, put, step, until } = require('./sealed-scene');

const skip = !canRun() && 'no built Junction41 (README.md)';
const AT_ONCE = 5; // commands of the buyers, each its own program

/** Runs `work` for each of `all`, `AT_ONCE` at a time. */
async function each(all, work) {
  const left = [...all.entries()];
  await Promise.all(Array.from({ length: AT_ONCE }, async () => { for (let next = left.shift(); next; next = left.shift()) await work(next[1], next[0]); }));
}

/** A command of a buyer; Junction41 takes 120 sign-ins a minute from one address, so it may say that it has to be tried again. */
async function asks(buyer, ...line) {
  for (let i = 0; ; i += 1) {
    const is = await buyer.cli(...line);
    if (is.json.ok || !is.json.retryable || i === 30) return is;
    waits += 1;
    await new Promise((r) => { setTimeout(r, 5000); });
  }
}
let waits = 0;

for (const [kind, MANY] of [['sealed', 30], ['readable', 24]]) { // Junction41 lets a user have 25 chat connections, and each readable hire's worker has one
  test(`${MANY} hires at the same time for one seller, ${kind}`, { skip, timeout: 3_000_000 }, async (t) => {
    const isSealed = kind === 'sealed';
    const model = await standInModel();
    t.after(() => model.close());
    const rig = await createRig({ name: `many${kind}`, isBetween: isSealed });
    t.after(() => rig.close());
    await rig.j41.start();
    const seller = worker(rig, 'sue', model, { isReady: isSealed, atOnce: MANY + 2 });
    const buyers = ['ben', 'bob', 'bea'].map((who) => buyerOf(rig, who));
    await seller.listed();
    // A worker beside the dispatcher ("local", for development) finds no key for a readable hire once the keys are encrypted.
    for (const c of [seller, ...buyers]) { if (kind === 'sealed' || c !== seller) await encrypts(c); for (const buying of ['', ' --buying']) await c.types(`j41-dispatcher sovguard off${buying}`); }
    await seller.start();
    if (isSealed) await until('it takes sealed hires', () => /sue takes sealed hires\./.test(seller.said()), 400_000);
    const service = await serviceOf(rig, seller);
    const database = async () => (await rig.sql("SELECT xact_commit::int AS commits, tup_returned::bigint AS read, (tup_inserted + tup_updated + tup_deleted)::bigint AS written, pg_database_size(current_database())::bigint AS bytes FROM pg_stat_database WHERE datname = current_database()"))[0];
    const before = await database();
    const busy = () => ({ j41: rig.usage(rig.j41.proc.pid), seller: rig.usage(seller.proc.pid) });
    const was = busy();
    let workers = 0;
    let workerMB = 0;
    const look = setInterval(() => {
      const all = fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p)).filter((p) => { try { return fs.readFileSync(`/proc/${p}/environ`, 'utf8').includes(rig.home) && /job-agent\.js/.test(fs.readFileSync(`/proc/${p}/cmdline`, 'utf8')); } catch { return false; } });
      workers = Math.max(workers, all.length);
      for (const p of all) workerMB = Math.max(workerMB, rig.usage(p)?.peakMB ?? 0);
    }, 3000);
    t.after(() => clearInterval(look));
    const from = Date.now();
    const hires = Array.from({ length: MANY }, (_, i) => ({ i, buyer: buyers[i % buyers.length] }));
    await step('all are ordered and paid', () => each(hires, async (h) => {
      const at = Date.now();
      put(h.buyer, `order-${h.i}.txt`, `Order ${h.i}.`);
      let is;
      for (let k = 0; k < 40; k += 1) { // one wallet pays one after the other
        is = await h.buyer.cli('hire', h.buyer.who, seller.iAddress, '--service', service, '--amount', '1', '--currency', 'VRSCTEST', ...(isSealed ? ['--description-file', `order-${h.i}.txt`] : ['--description', `Order ${h.i}.`]), '--request-id', `r${h.i}`, '--yes', '--pay', '--json');
        if (is.json.ok) break;
        h.codes = [...(h.codes ?? []), is.json.code];
        await new Promise((r) => { setTimeout(r, 5000); });
      }
      assert.equal(is.json.ok, true, `${h.i}: ${is.out.slice(-600)}`);
      h.job = is.json.jobId;
      h.ordered = Date.now() - at;
    }));
    await step('an order that was sent again made no second hire, and nobody paid twice', async () => {
      assert.deepEqual((await rig.sql('SELECT id FROM jobs')).map((j) => j.id).sort(), hires.map((h) => h.job).sort());
      const paidTo = [...new Set((await rig.sql('SELECT payment_address FROM jobs')).map((j) => j.payment_address))];
      const fromBuyers = paidTo.flatMap((address) => rig.node.paidTo(address)).filter((p) => buyers.some((b) => b.address === p.from));
      assert.equal(new Set(fromBuyers.map((p) => p.txid)).size, MANY);
    });
    await step('each gets its first answer', () => until('all first answers', () => hires.every((h) => model.prompts.some((p) => p.asked.includes(`Order ${h.i}.`))), 900_000));
    await step('each buyer writes three messages and sends a small file', () => each(hires, async (h) => {
      for (const n of [1, 2, 3]) {
        const is = await asks(h.buyer, 'job-chat', h.buyer.who, h.job, '--message', `Question ${h.i}-${n}.`, '--json');
        assert.equal(is.json.ok, true, `${h.i}: ${is.out.slice(-600)}`);
      }
      if (isSealed) {
        fs.writeFileSync(path.join(h.buyer.home, `f${h.i}.txt`), `file ${h.i}\n`.repeat(2000));
        const is = await asks(h.buyer, 'job-chat', h.buyer.who, h.job, '--file', `f${h.i}.txt`, '--json');
        assert.equal(is.json.ok, true, `${h.i}: ${is.out.slice(-600)}`);
      }
    }));
    await step('every question reaches the model, in its order, and only in its own hire', async () => {
      await until('all questions', () => hires.every((h) => model.prompts.some((p) => p.messages.some((m) => String(m.content).includes(`Question ${h.i}-3.`)))), 900_000);
      for (const h of hires) {
        const [last] = model.prompts.filter((p) => p.messages.some((m) => String(m.content).includes(`Question ${h.i}-3.`))).slice(-1);
        const all = last.messages.map((m) => (m.role === 'user' ? String(m.content) : '')).join('\n');
        const places = [1, 2, 3].map((n) => all.indexOf(`Question ${h.i}-${n}.`));
        assert.ok(places.every((p, k) => p >= 0 && (k === 0 || p > places[k - 1])), `${h.i}: ${places}`);
        const others = [...all.matchAll(/Question (\d+)-\d\./g)].filter(([, i]) => Number(i) !== h.i);
        assert.deepEqual(others, [], `hire ${h.i} heard another one`);
      }
    });
    const all = Date.now() - from;
    if (isSealed) await step('nothing of them is readable anywhere', () => assertNowhere({ rig, parties: [seller, ...buyers] }, hires.flatMap(({ i }) => [`Order ${i}.`, ...[1, 2, 3].map((n) => `Question ${i}-${n}.`)])));
    const after = await database();
    const is = busy();
    const times = hires.map((h) => h.ordered).sort((a, b) => a - b);
    console.log(JSON.stringify({
      kind, hires: MANY, seconds: Math.round(all / 1000), orderSeconds: { median: Math.round(times[times.length >> 1] / 100) / 10, most: Math.round(times.at(-1) / 100) / 10 }, triedAgain: waits, refusedOnce: [...new Set(hires.flatMap((h) => h.codes ?? []))],
      junction41: { peakMB: is.j41.peakMB, cpuSeconds: Math.round(is.j41.cpuSeconds - was.j41.cpuSeconds) }, dispatcher: { peakMB: is.seller.peakMB, cpuSeconds: Math.round(is.seller.cpuSeconds - was.seller.cpuSeconds) }, workers: { most: workers, peakMB: workerMB },
      database: { commits: after.commits - before.commits, rowsRead: Number(after.read) - Number(before.read), rowsWritten: Number(after.written) - Number(before.written), MB: Math.round((Number(after.bytes) - Number(before.bytes)) / 1048576) },
      errors: rig.j41.troubles(/ERROR|FATAL/).length,
    }, null, 1));
  });
}
