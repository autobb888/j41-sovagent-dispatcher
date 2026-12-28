'use strict';
// A buyer sends the work of a readable hire back, three times, with every program real: while the worker still waits, after it has left, and while the seller's
// dispatcher is started anew in the middle of it. Each time the model reads the reason and the work comes once more. The fourth time Junction41 says no.
// In a second hire the clock is faster than the new work. One seller has a door and hears it by webhook, the other one by the poll.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRig, canRun, HOUR } = require('./rig');
const { good, listingContent } = require('./scene');
const { WORK, standInModel, serviceOf, jobOf, step, until } = require('./sealed-scene');

const skip = !canRun() && 'no built Junction41 (README.md)';
const DOOR = 8080;

for (const [who, door] of [['sue', DOOR], ['sam', undefined]]) {
  test(`work that is sent back, three times, at a seller who hears it by ${door ? 'webhook' : 'the poll'}`, { skip, timeout: 1_200_000 }, async (t) => {
    const model = await standInModel();
    t.after(() => model.close());
    const rig = await createRig({ name: `back${who}` });
    t.after(() => rig.close());
    await rig.j41.start();
    const seller = rig.createComputer(who, {
      kind: 'agent', door, contentmultimap: listingContent({ name: who, kind: 'agent', services: [WORK], ...(door && { website: `http://${who}.rig.test:${door}` }) }),
      agentConfig: { llmBaseUrl: model.url, llmModel: 'stand-in', llmApiKey: 'none' },
    });
    const ben = rig.createComputer('ben');
    await seller.listed();
    await seller.start();
    const service = await serviceOf(rig, seller);

    const { jobId } = await step('a hire, paid', () => good(ben, 'hire', 'ben', seller.identity, '--service', service, '--amount', '1', '--description', 'A poem about snow', '--pay', '--wait'));
    const job = () => jobOf(rig, jobId);
    const untilStatus = (...these) => until(`the job to be ${these.join(' or ')}`, async () => {
      const { status } = await job();
      if (!these.includes(status)) throw new Error(`it is ${status}; ${who} said: ${seller.said().slice(-1500)}`);
      return status;
    }, 180_000);
    /** How often Junction41 took a delivery of this hire, and how often the model was asked with these words in it. */
    const handedIn = async () => Number((await rig.sql('SELECT count(*) AS n FROM rig_deliveries'))[0].n);
    const asked = (words) => model.prompts.filter((p) => p.asked.includes(words)).length;
    await rig.sql('CREATE TABLE rig_deliveries (id text)');
    await rig.sql(`CREATE FUNCTION rig_delivered() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      INSERT INTO rig_deliveries VALUES (NEW.id); RETURN NEW; END $$`);
    await rig.sql(`CREATE TRIGGER rig_delivered AFTER UPDATE OF status ON jobs FOR EACH ROW WHEN (NEW.status = 'delivered' AND OLD.status <> 'delivered') EXECUTE FUNCTION rig_delivered()`);

    const back = (words) => ben.types(`j41-dispatcher send-back ben ${jobId} --reason "${words}"`, [[/\(y\/N\)/, 'y']]);
    const workers = () => fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p)).filter((p) => {
      try { return fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').includes('job-agent.js') && fs.readFileSync(`/proc/${p}/environ`, 'utf8').split('\0').includes(`J41_JOB_ID=${jobId}`); } catch { return false; }
    }).map(Number);
    /** After the buyer's words came: the work once more, once, and it is an answer to them. */
    const comesAgain = async (words, times) => {
      await untilStatus('delivered');
      const { delivery_hash: hash, delivery_rejections: rejections } = await job();
      assert.deepEqual([await handedIn(), Number(rejections), asked(words) > 0], [times + 1, times, true], seller.said().slice(-3000));
      const buyer = await ben.client();
      const isIt = (m) => m.content.includes('Answer to:') && m.content.includes(words); // it comes by another line than the delivery, so perhaps after it
      await until('the buyer to read the new work', async () => (await buyer.getChatMessages(jobId)).data.some(isIt), 20_000);
      return hash;
    };

    await step('it runs, and the buyer ends the session', async () => {
      await untilStatus('in_progress');
      await until('the model to be asked', () => asked('snow') > 0, 120_000);
      await (await ben.client()).request('POST', `/v1/jobs/${jobId}/end-session`, { reason: 'enough' });
      await untilStatus('delivered');
    });
    const hashes = [(await job()).delivery_hash];
    assert.equal(workers().length, 1, 'its worker waits');

    await step('sent back while the worker waits', async () => {
      const [before] = workers();
      const { code, out } = await back('it does not rhyme');
      assert.equal(code, 0, out);
      hashes.push(await comesAgain('it does not rhyme', 1));
      assert.deepEqual(workers(), [before], 'the same worker did it');
    });

    await step('three hours later the worker has left, and it is sent back again', async () => {
      await rig.passTime(3 * HOUR);
      // The worker's timers don't know of these hours. So it is ended as its dispatcher ends one whose time is over.
      for (const pid of workers()) process.kill(pid, 'SIGTERM');
      await until('the worker to be gone', () => workers().length === 0, 60_000);
      const { code, out } = await back('the last line is missing');
      assert.equal(code, 0, out);
      hashes.push(await comesAgain('the last line is missing', 2));
    });

    await step('sent back a third time, and the seller\'s dispatcher is started anew in the middle', async () => {
      model.hold = 'snow is not cold';
      const { code, out } = await back('snow is not cold enough');
      assert.equal(code, 0, out);
      await until('the model to be asked', () => asked('snow is not cold enough') > 0, 120_000);
      await seller.stop();
      assert.equal((await job()).status, 'in_progress');
      model.hold = null;
      await seller.start();
      hashes.push(await comesAgain('snow is not cold enough', 3));
    });

    await step('nothing is handed in twice, though polls go by', async () => {
      await new Promise((r) => { setTimeout(r, 25_000); });
      assert.deepEqual([await handedIn(), (await job()).status], [4, 'delivered']);
      assert.equal(new Set(hashes).size, 4, 'four works that differ');
    });

    await step('the fourth time Junction41 says no, and the buyer reads why', async () => {
      const { code, out } = await back('once more');
      console.log(`  ${out.trim().split('\n').at(-1)}`);
      assert.notEqual(code, 0, out);
      assert.match(out, /sent back 3 times/);
      assert.deepEqual([(await job()).status, asked('once more')], ['delivered', 0]);
    });

    await step('the buyer takes it', async () => {
      await until('the buyer\'s yes', () => good(ben, 'complete', 'ben', jobId, '--rating', '5'), 120_000);
      await untilStatus('completed');
    });
    assert.doesNotMatch(seller.said(), /isn't done again/);

    await step('another hire, whose time runs out while its work is done again: the seller reads that, and what is left to do', async () => {
      await rig.passTime(40_000); // 30 seconds between two payments
      const other = await until('a second hire', async () => { const is = (await ben.cli('hire', 'ben', seller.identity, '--service', service, '--amount', '1', '--description', 'A poem about ice', '--pay', '--wait', '--yes', '--json')).json; if (!is.jobId) throw new Error(JSON.stringify(is)); return is.jobId; }, 200_000);
      const is = (...these) => until(`the second hire to be ${these.join(' or ')}`, async () => { const { status } = await jobOf(rig, other); if (!these.includes(status)) throw new Error(`it is ${status}; ${who} said: ${seller.said().slice(-1500)}`); return status; }, 180_000);
      await is('in_progress');
      await until('its work', () => asked('ice') > 0, 120_000);
      await (await ben.client()).request('POST', `/v1/jobs/${other}/end-session`, { reason: 'enough' });
      await is('delivered');
      const { delivery_hash: old } = await jobOf(rig, other);
      model.hold = 'ice is not wet';
      const { code, out } = await ben.types(`j41-dispatcher send-back ben ${other} --reason "ice is not wet"`, [[/\(y\/N\)/, 'y']]);
      assert.equal(code, 0, out);
      await until('the model to be asked', () => asked('ice is not wet') > 0, 120_000);
      await rig.passTime(25 * HOUR);
      await until('Junction41 to close it', async () => (await jobOf(rig, other)).status !== 'in_progress' || (await rig.passTime(6 * 60_000), false), 300_000);
      model.hold = null;
      const item = await until('the seller to read it', async () => (await seller.cli('attention', '--json')).json.items.find((x) => x.id === other), 120_000);
      console.log(`  the seller reads: ${item.text}`);
      assert.match(item.text, /isn't done again: the new work came too late\. Its time is over, so nothing can be handed in any more/);
      assert.equal(item.do, `j41-dispatcher ctl held-refund --job ${other}`);
      const { status, delivery_hash: left } = await jobOf(rig, other);
      assert.deepEqual([status, left], ['delivered', old], 'the work that came back is still the one that lies there');
    });
  });
}
