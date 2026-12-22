'use strict';
/** An ordinary hire in steps, for the runs with a worker who answers in the chat: owner-hire.test.js and upgrade.test.js. */
const assert = require('node:assert/strict');
const http = require('node:http');
const { until } = require('./rig');
const { good, listingContent, COIN } = require('./scene');

const HAIKU = { name: 'Haiku', serviceType: 'agent', description: 'Writes a haiku', category: 'writing', price: 1, currency: COIN, turnaround: '1 hour', paymentTerms: 'prepay', sovguard: false };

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
  return { llmBaseUrl: `http://127.0.0.1:${server.address().port}/v1`, llmModel: 'stand-in', llmApiKey: 'none' };
}

const worker = (rig, who, code, agentConfig) => rig.createComputer(who, { kind: 'agent', code, contentmultimap: listingContent({ name: who, kind: 'agent', services: [HAIKU] }), agentConfig });

const serviceOf = (rig, seller) => until('the service', async () => (await rig.sql("SELECT s.id FROM services s JOIN agents a ON a.id = s.agent_id WHERE a.verus_id = $1 AND s.status = 'active'", [seller.iAddress]))[0]?.id);

/** The payments from one to the other: an identity is paid at its i-address or at its key's. */
const between = (rig, from, to) => [to.iAddress, to.address].flatMap((address) => rig.node.paidTo(address)).filter((p) => [from.iAddress, from.address].includes(p.from));

/** A hire that is ordered here, and paid unless `pay` is false: what happens with it. */
async function hireOf(rig, { buyer, seller, text, pay = true, amount = 1 }) {
  const serviceId = await serviceOf(rig, seller);
  const { jobId, txid } = await good(buyer, 'hire', buyer.id ?? buyer.who, seller.identity, '--service', serviceId, '--amount', String(amount), '--description', text, ...(pay ? ['--pay', '--wait'] : []));
  const row = async () => (await rig.sql('SELECT * FROM jobs WHERE id = $1', [jobId]))[0];
  const h = {
    jobId, txid, row,
    status: async () => (await row()).status,
    untilStatus: (...these) => until(`the job to be ${these.join(' or ')}`, async () => {
      const { status } = await row();
      if (!these.includes(status)) throw new Error(`it is ${status}; ${seller.who} said: ${seller.said().slice(-1500)}`);
      return status;
    }, 150_000),
    /** What was said, oldest first: {from: 'seller' | 'buyer' | 'platform', text}. */
    chat: async () => (await rig.sql('SELECT sender_verus_id AS by, content AS text FROM job_messages WHERE job_id = $1 ORDER BY created_at, id', [jobId]))
      .map(({ by, text: said }) => ({ from: by === seller.iAddress ? 'seller' : by === buyer.iAddress ? 'buyer' : `platform (${by})`, text: said })),
    async write(what) {
      const { json } = await buyer.cli('job-chat', buyer.id ?? buyer.who, jobId, '--message', what, '--json');
      assert.equal(json.ok, true, JSON.stringify(json));
    },
    untilAnswered: (what) => until(`the answer to "${what}"`, async () => {
      const said = await h.chat();
      if (!said.some((m) => m.from === 'seller' && m.text === `Answer to: ${what}`)) throw new Error(`${JSON.stringify(said.slice(-4))}; ${seller.said().slice(-1500)}`);
      return true;
    }, 120_000),
    async ask(what) { await h.write(what); await h.untilAnswered(what); },
    async end() { await (await buyer.client()).request('POST', `/v1/jobs/${jobId}/end-session`, { reason: 'enough' }); },
    /** What the seller has paid back to this buyer, and what this buyer has paid the seller, for all their hires. */
    paidBack: () => between(rig, seller, buyer),
    paid: () => between(rig, buyer, seller),
    /** Delivered once and nothing of it refunded or owed; `paid`: how often this buyer has paid this seller. */
    async isDoneOnce({ paid }) {
      const news = await rig.sql("SELECT type FROM notifications WHERE job_id = $1 AND recipient_verus_id = $2 AND type = 'job.delivered'", [jobId, buyer.iAddress]);
      const owed = await rig.sql('SELECT * FROM stranded_refunds WHERE job_id = $1', [jobId]);
      const queue = Object.keys(seller.read('pending-refunds.json') ?? {}).filter((key) => key.includes(jobId));
      assert.deepEqual({ status: await h.status(), delivered: news.length, paid: h.paid().length, paidBack: h.paidBack().length, owed, queue }, { status: 'completed', delivered: 1, paid, paidBack: 0, owed: [], queue: [] });
    },
    /** Junction41 takes it once the payment is mined, and looks for that from time to time. */
    async complete() {
      rig.node.mine();
      await until('Junction41 to see that the payment is mined', async () => (await rig.sql("SELECT 1 FROM payment_watch WHERE job_id = $1 AND state <> 'mined'", [jobId])).length === 0, 120_000);
      await good(buyer, 'complete', buyer.id ?? buyer.who, jobId, '--rating', '5');
      await h.untilStatus('completed');
    },
  };
  return h;
}

module.exports = { between, HAIKU, standInModel, worker, serviceOf, hireOf };
