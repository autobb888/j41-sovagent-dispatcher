'use strict';
// Run 5: an ordinary hire from this Junction41 with the dispatcher that is out there now, 2.38.0, as the seller, and with the
// one of this folder; with contracts on sale and without. J41_RIG_OLD: the folder of 2.38.0, with its node_modules.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { VDXF_KEYS } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { createRig, canRun, until, HERE, HOUR } = require('./rig');
const { step, good, listingContent, COIN, dataset, rowsTo, CATCHES_UP, openShop, saleOf, untilStage } = require('./scene');

const OLD = process.env.J41_RIG_OLD || '/dev/shm/j41-rig/dispatcher-2.38.0';
const skip = (!canRun() && 'no built Junction41 (README.md)') || (!fs.existsSync(path.join(OLD, 'node_modules')) && 'no dispatcher 2.38.0 (README.md)');

/** Faults that these runs have found and that are in the report (block 3a). Take a line out when its fault is mended. */
const KNOWN = {
  'Junction41 can\'t note that a review is on the chain: inbox_status_check doesn\'t know "completed"': /inbox_status_check/,
  // Without a broker the job's own process of 2.38.0 writes to the identity right after the review did, from the same output.
  'a worker of 2.38.0 in local mode writes to its identity twice in one block, and the second is refused': /Broadcast failed[^]*bad-txns-inputs-missingorspent/,
};

/** A model that says what it was asked. */
async function standInModel(t) {
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const asked = body ? JSON.parse(body).messages?.at(-1)?.content : '';
    // No model answers at once. If one does, its answer is lost: Junction41's chat refuses a second message within 200 ms
    // ("Sending too fast"), and the worker doesn't send it again (report of block 3a).
    await new Promise((r) => { setTimeout(r, 500); });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: `Answer to: ${asked}` }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}/v1`;
}

const WORK = { name: 'Haiku', serviceType: 'agent', description: 'Writes a haiku', category: 'writing', price: 1, currency: COIN, turnaround: '1 hour', paymentTerms: 'prepay', sovguard: false };

for (const contracts of ['', 'per_request,metered_term,pass']) {
  test(`an ordinary hire, contracts ${contracts ? 'on' : 'off'}`, { skip, timeout: 900_000 }, async (t) => {
    const rig = await createRig({ name: contracts ? 'ordinaryon' : 'ordinaryoff', contracts });
    t.after(() => rig.close());
    const llmBaseUrl = await standInModel(t);
    await step('Junction41 starts', () => rig.j41.start());
    const worker = (who, code) => rig.createComputer(who, { kind: 'agent',
      code, contentmultimap: listingContent({ name: who, kind: 'agent', services: [WORK] }), agentConfig: { llmBaseUrl, llmModel: 'stand-in', llmApiKey: 'none' },
    });
    const sellers = { '2.38.0': worker('sue', OLD), 'of this folder': worker('sam', HERE) };
    const buyer = rig.createComputer('ben');
    await Promise.all(Object.entries(sellers).map(async ([which, seller]) => {
      await step(`${which}: listed`, () => seller.listed());
      await step(`${which}: starts`, () => seller.start());
    }));
    for (const [which, seller] of Object.entries(sellers)) {
      await t.test(which, async () => {
        const statusOf = async (jobId) => (await rig.sql('SELECT status FROM jobs WHERE id = $1', [jobId]))[0].status;
        const untilStatus = (jobId, ...these) => until(`the job to be ${these.join(' or ')}`, async () => {
          const status = await statusOf(jobId);
          if (!these.includes(status)) throw new Error(`it is ${status}; ${seller.who} said: ${seller.said().slice(-1500)}`);
          return status;
        }, 150_000);
        const serviceId = await until('the service', async () => (await rig.sql("SELECT s.id FROM services s JOIN agents a ON a.id = s.agent_id WHERE a.verus_id = $1 AND s.status = 'active'", [seller.iAddress]))[0]?.id);
        const { jobId } = await step('hire and pay', () => good(buyer, 'hire', 'ben', seller.identity, '--service', serviceId, '--amount', '1', '--description', 'A haiku about snow', '--pay', '--wait'));
        await step('the job runs', () => untilStatus(jobId, 'in_progress'));
        const ask = async (text) => {
          const { json } = await buyer.cli('job-chat', 'ben', jobId, '--message', text, '--wait', '--json');
          assert.deepEqual([json.ok, json.timedOut], [true, false], JSON.stringify(json));
          assert.match(json.sellerReply.content, new RegExp(`Answer to: [^]*${text}`), 'not the greeting, and not the answer to the order');
        };
        await step('chat', () => ask('first question'));
        await step('the seller\'s dispatcher stops', () => seller.stop());
        assert.equal(await statusOf(jobId), 'in_progress', 'set aside, not ended');
        await step('the seller\'s dispatcher starts', () => seller.start());
        await step('chat after the start', () => ask('second question'));
        await step('the buyer ends the session', async () => { await (await buyer.client()).request('POST', `/v1/jobs/${jobId}/end-session`, { reason: 'enough' }); });
        await step('delivered', () => untilStatus(jobId, 'delivered', 'completed'));
        await step('completed', async () => { await good(buyer, 'complete', 'ben', jobId, '--rating', '5'); await untilStatus(jobId, 'completed'); });
        if (seller.code !== HERE) return;
        await step('the job\'s record is written to the seller\'s identity, once', () => until('the record', async () => {
          const { history } = rig.node.methods.getidentityhistory(seller.iAddress);
          const records = new Set(history.flatMap(({ identity }) => [].concat(identity.contentmultimap?.[VDXF_KEYS.job.record] ?? [])).map((r) => JSON.stringify(r)));
          const inbox = await rig.sql("SELECT type, status FROM inbox WHERE recipient_verus_id = $1 AND type IN ('job_record', 'review')", [seller.iAddress]);
          if (records.size !== 1 || !inbox.length || inbox.some((i) => i.status === 'pending')) throw new Error(`${records.size} on the chain, the inbox: ${JSON.stringify(inbox)}`);
          return true;
        }, 240_000));
        assert.doesNotMatch(seller.said(), /Identity update error/);
      });
    }
    await step('no trouble at Junction41 or the node', () => {
      const troubles = rig.j41.troubles(/ERROR|FATAL/);
      for (const [name, fits] of Object.entries(KNOWN)) if (troubles.some((x) => fits.test(x.text))) console.log(`  known, not fixed yet: ${name}`);
      assert.deepEqual(troubles.filter((x) => !Object.values(KNOWN).some((fits) => fits.test(x.text))), []);
      assert.equal(rig.node.unknown, undefined);
      assert.equal(rig.node.faults, undefined);
    });
  });
}

test('a seller of data goes back to 2.38.0, which doesn\'t know these orders: nobody pays, and the order ends after a day', { skip, timeout: 600_000 }, async (t) => {
  const rig = await createRig({ name: 'goesback' });
  t.after(() => rig.close());
  const [seller, buyer] = await openShop(rig, [{ ...dataset('apples'), content: rowsTo(50) }], 'ben');
  await step('the seller stops, and starts with 2.38.0', async () => { await seller.stop(); seller.code = OLD; await seller.start(); });
  // 2.38.0 says nothing of its version, so the dataset stays on sale.
  const buying = buyer.command('hire', 'ben', seller.identity, '--dataset', 'apples', '--whole', '--pay', '--yes', '--json');
  const jobId = await step('the buyer orders', () => until('the order', async () => {
    if (buying.exited) throw new Error(`the command ended: ${buying.out()}`);
    return (await rig.sql('SELECT job_id FROM job_dataset_sales'))[0]?.job_id;
  }));
  const heard = seller.said().length;
  await step('2.38.0 polls twice with the order there', () => until('two polls', () => seller.said().slice(heard).split('[Poll] Checking').length > 2));
  console.log(`  2.38.0 says of it: ${seller.said().slice(heard).split('\n').filter((l) => l.includes(jobId.slice(0, 8))).slice(0, 6).join(' | ') || 'nothing'}`);
  assert.deepEqual([(await saleOf(rig, jobId)).stage, (await saleOf(rig, jobId)).status], ['hired', 'requested']);
  await step('the buyer stops waiting', () => buying.stop('SIGINT'));
  console.log(`  the buyer read: ${buying.out().trim().slice(-600)}`);
  await step('a day passes', () => rig.passTime(24 * HOUR + 60_000));
  const sale = await step('the order ends', () => untilStage(rig, jobId, 'unanswered', CATCHES_UP));
  assert.equal(sale.status, 'cancelled');
  assert.equal(rig.node.paidTo(seller.iAddress).filter((p) => p.from === buyer.address).length, 0);
});
