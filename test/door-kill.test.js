'use strict';
/**
 * The dispatcher is killed in the middle of a purchase: before and after each request that counts, and at each file that it puts in its
 * place. It starts again and goes on by itself: one hire, one payment, all files, and the same key is the same purchase.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createDoorScene } = require('./helpers/door-scene');
const { killAtEveryStep } = require('./helpers/kill-points');

// What the hire and the payment write down for themselves has its own test (sealed-buyer-kill.test.js).
const FILES = '/(purchases|payments)/.*|/buylist-spend.json';

test('killed at every step, and started again: one hire, one payment, all files', async (t) => {
  await killAtEveryStep({
    least: 18,
    async makeWorld() {
      const x = await createDoorScene(t, { rules: [{ effect: 'allow', kind: 'agent', modes: ['once'], maxTotal: '5', dailyCap: '1000' }] });
      let count = 0;
      return async (kill, no) => {
        const key = `k-${no}`;
        x.block();
        fs.rmSync(path.join(x.dir, 'send-history.json'), { force: true }); // the limits for an hour have tests of their own
        await x.open({ kill, files: FILES });
        const id = (await x.buy(key).catch(() => null))?.data?.id ?? null; // it may be killed before it answers
        await x.until(async () => x.dead || (id && (await x.get(id).catch(() => null))?.state === 'delivered'), () => kill);
        await x.shut(); // the last of its files may be written just now
        const { wasKilled } = x;
        await x.open();
        const again = await x.does('POST /v1/harness/purchases', x.wish(key));
        if (id) assert.equal(again.id, id, kill);
        const p = await x.goesTo(again.id, 'delivered');
        count += 1;
        assert.deepEqual([x.j41.jobs.size, new Set(x.broadcasts).size, x.job(p.jobId).txid !== undefined, p.spent, p.files.map((f) => f.name)], [count, count, true, '1.05000000', ['brief.txt', 'bijlage.csv', 'notice.txt']], kill);
        assert.equal((await x.call(`GET /v1/harness/purchases/${p.id}/files/2`)).body.toString(), 'a,b\n1,2\n');
        await x.shut();
        assert.equal(fs.readdirSync(path.join(x.dir, 'purchases')).filter((f) => f.endsWith('.json')).length, count);
        return wasKilled;
      };
    },
  });
});
