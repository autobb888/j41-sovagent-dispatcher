'use strict';
// A paid extension raises what a job costs, and the line that the buyer signed has the first amount. The hire still has to
// start again after that: with the dispatcher killed while it works, and with one that took the hire before the update.
// J41_RIG_BEFORE: the folder of the dispatcher that is out there now, with its node_modules.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createRig, canRun, until, HERE } = require('./rig');
const { step, good, listingContent, COIN } = require('./scene');

const BEFORE = process.env.J41_RIG_BEFORE || '/dev/shm/j41-rig/dispatcher-before';
const WORK = { name: 'Haiku', serviceType: 'agent', description: 'Writes a haiku', category: 'writing', price: 1, currency: COIN, turnaround: '1 hour', paymentTerms: 'prepay', sovguard: false };

/** A model that says what it was asked. */
async function standInModel(t) {
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const asked = body ? JSON.parse(body).messages?.at(-1)?.content : '';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: `Answer to: ${asked}` }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}/v1`;
}

for (const [which, code] of [['taken by this dispatcher', HERE], ['taken by the one before it', BEFORE]]) {
  const skip = (!canRun() && 'no built Junction41 (README.md)') || (!fs.existsSync(path.join(code, 'node_modules')) && 'no dispatcher of before (README.md)');
  test(`a hire that was extended starts again: ${which}`, { skip, timeout: 900_000 }, async (t) => {
    const rig = await createRig({ name: code === HERE ? 'extended' : 'extendedbefore' });
    t.after(() => rig.close());
    const llmBaseUrl = await standInModel(t);
    await step('Junction41 starts', () => rig.j41.start());
    const seller = rig.createComputer('sam', { kind: 'agent', code, contentmultimap: listingContent({ name: 'sam', kind: 'agent', services: [WORK] }), agentConfig: { llmBaseUrl, llmModel: 'stand-in', llmApiKey: 'none' } });
    // A dispatcher refuses an extension on a busy computer, and the one that runs this test may be busy.
    fs.writeFileSync(path.join(seller.dir, 'config.json'), JSON.stringify({ runtime: 'local', extensionMaxCpuPercent: 100_000, extensionMinFreeMB: 1 }), { mode: 0o600 });
    const buyer = rig.createComputer('ben');
    await step('listed', () => seller.listed());
    await step('starts', () => seller.start());
    const jobOf = async (jobId) => (await rig.sql('SELECT status, amount::float AS amount FROM jobs WHERE id = $1', [jobId]))[0];
    const untilStatus = (jobId, ...these) => until(`the job to be ${these.join(' or ')}`, async () => {
      const { status } = await jobOf(jobId);
      if (!these.includes(status)) throw new Error(`it is ${status}; sam said: ${seller.said().slice(-1500)}`);
      return status;
    }, 150_000);
    const serviceId = await until('the service', async () => (await rig.sql("SELECT s.id FROM services s JOIN agents a ON a.id = s.agent_id WHERE a.verus_id = $1 AND s.status = 'active'", [seller.iAddress]))[0]?.id);
    const { jobId } = await step('hire and pay', () => good(buyer, 'hire', 'ben', seller.identity, '--service', serviceId, '--amount', '1', '--description', 'A haiku about snow', '--pay', '--wait'));
    await step('the job runs', () => untilStatus(jobId, 'in_progress'));
    const ask = async (text) => {
      const { json } = await buyer.cli('job-chat', 'ben', jobId, '--message', text, '--wait', '--json');
      assert.deepEqual([json.ok, json.timedOut], [true, false], `${JSON.stringify(json)}\nsam said: ${seller.said().slice(-2500)}`);
      assert.match(json.sellerReply.content, new RegExp(`Answer to: [^]*${text}`));
    };
    await step('chat', () => ask('first question'));
    // Not more: after 120 seconds without a look at the chain Junction41 reports that its worker stands still.
    await step('40 seconds pass: a buyer\'s dispatcher waits 30 between two payments', () => rig.passTime(40_000));
    await step('extended and paid', () => good(buyer, 'extend', 'ben', jobId, '--amount', '0.35', '--reason', 'one more verse', '--wait'));
    await step('the job costs more now', () => until('the new amount', async () => { const { amount } = await jobOf(jobId); if (amount !== 1.35) throw new Error(`it is ${amount}`); return true; }, 60_000));
    await step('the seller\'s dispatcher is killed', () => seller.stop('SIGKILL'));
    seller.code = HERE;
    await step('it starts, as the new version', () => seller.start());
    await step('chat after the start', () => ask('second question'));
    assert.doesNotMatch(seller.said(), /HIRE_|HELD/, 'the hire is held');
    await step('the buyer ends the session', async () => { await (await buyer.client()).request('POST', `/v1/jobs/${jobId}/end-session`, { reason: 'enough' }); });
    await step('delivered', () => untilStatus(jobId, 'delivered', 'completed'));
    await step('completed, once the extension\'s payment is in a block', async () => {
      await until('the buyer\'s yes', () => good(buyer, 'complete', 'ben', jobId, '--rating', '5'), 120_000);
      await untilStatus(jobId, 'completed');
    });
    assert.deepEqual(rig.j41.troubles(/ERROR|FATAL/), []);
  });
}
