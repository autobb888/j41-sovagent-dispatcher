'use strict';
/**
 * A buyer whose program is killed: at each file that it puts in its place, and before and after each request that counts. The same
 * command again goes on: one hire, one payment, each message and each step once, and nothing was paid before the seller's answer was checked.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createCliScene } = require('./helpers/sealed-cli-scene');

const FILES = '/(sealed-hires|hire-requests|payments|ordered)/|/wallet-pending';

/**
 * Runs a command that is killed at one point, for each point: `requests` before and after, and at each file until it isn't killed any
 * more. `again(name)` has to put right what the killed one left.
 */
async function killedAt(x, { requests, args, how = {}, prepare = async () => {}, again }) {
  const points = requests.flatMap((r) => [`${r} before`, `${r} after`]);
  let killed = 0;
  for (let n = 1, isMore = true; points.length || isMore; n++) {
    const kill = points.shift() ?? `write ${n - 2 * requests.length} after`;
    const name = `k-${n}`;
    await prepare(name);
    x.block();
    fs.rmSync(path.join(x.dir, 'send-history.json'), { force: true }); // the limits for an hour have tests of their own
    const is = await x.run(args(name), { ...how, kill, files: FILES });
    if (kill.startsWith('write')) isMore = Boolean(is.killed);
    else assert.ok(is.killed, `${kill}: ${JSON.stringify(is.out)}`);
    if (is.killed) killed += 1;
    await again(name, kill, is);
  }
  return killed;
}

test('killed while it orders and pays', async (t) => {
  const x = await createCliScene(t);
  x.sellsAtOnce = true;
  const args = (name) => ['hire', 'one', x.SELLER, '--service', 'svc-1', '--amount', '1', '--currency', 'VRSCTEST', '--description', `Order ${name}`, '--request-id', name, '--pay'];
  let count = 0;
  const killed = await killedAt(x, {
    requests: ['/v1/jobs', '/v1/tx/broadcast', '/payment-combined'], args,
    async again(name, kill) {
      count += 1;
      const { out } = await x.run(args(name));
      assert.deepEqual([out.code, out.sealed, x.j41.jobs.size, new Set(x.broadcasts).size, x.job(out.jobId).txid], ['HIRED', true, count, count, out.txid], `${kill}: ${JSON.stringify(out)}`);
      assert.ok(x.job(out.jobId).accepted);
    },
  });
  assert.ok(killed > 10, `only ${killed} points`);
});

test('killed while it writes, sends back, asks for more and disputes', async (t) => {
  const x = await createCliScene(t);
  const { id, job } = await x.hired();
  const kinds = (kind) => job.entries.filter((e) => e.header?.kind === kind && e.by === job.buyer).length;

  const chat = (name) => ['job-chat', 'one', id, '--message', `Message ${name}`, '--request-id', name];
  let count = 0;
  await killedAt(x, {
    requests: ['/frames'], args: chat,
    async again(name, kill) {
      count += 1;
      const { out } = await x.run(chat(name));
      assert.deepEqual([out.code, kinds('chat')], ['JOB_CHAT', count], `${kill}: ${JSON.stringify(out)}`);
      await x.program.poll();
      assert.equal(x.worker.texts().at(-1), `Message ${name}`);
    },
  });

  x.sellsAtOnce = true;
  const more = (name) => ['extend', 'one', id, '--amount', '0.1', '--reason', `More, ${name}`, '--request-id', name, '--pay'];
  count = 0;
  const paid = new Set(x.broadcasts).size;
  await killedAt(x, {
    requests: ['/extensions', '/v1/tx/broadcast', '/payment'], args: more,
    async again(name, kill) {
      count += 1;
      const { out } = await x.run(more(name));
      assert.deepEqual([out.ok, job.extensions.length, kinds('extension_reason'), new Set(x.broadcasts).size - paid], [true, count, count, count], `${kill}: ${JSON.stringify(out)}`);
    },
  });

  const back = (name) => ['send-back', 'one', id, '--reason', `Not good, ${name}`];
  count = 0;
  await killedAt(x, {
    requests: ['/reject-delivery'], args: back, prepare: async (name) => { await x.worker.desk.deliver({ text: `Work ${name}` }); },
    async again(name, kill) {
      count += 1;
      if (job.status === 'delivered') assert.equal((await x.run(back(name))).out.code, 'SENT_BACK', kill);
      assert.deepEqual([job.status, kinds('rejection_reason')], ['in_progress', count], kill);
      await x.program.poll();
    },
  });

  await x.worker.desk.deliver({ text: 'The last one.' });
  const dispute = ['dispute', 'one', id, '--reason', 'Still not good.'];
  assert.ok((await x.run(dispute, { kill: '/dispute before' })).killed);
  assert.equal(job.status, 'delivered');
  assert.equal((await x.run(dispute)).out.code, 'DISPUTED');
  assert.deepEqual([job.status, kinds('dispute_reason')], ['disputed', 1]);
});
