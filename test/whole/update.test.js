'use strict';
// A release over open hires: Junction41 and the dispatchers are those of before, with a hire that is being worked on, a rented box, bought data that isn't
// open yet and an order that isn't paid yet. Then Junction41's tables get their new form while requests come in, it starts as the new version, and the
// dispatchers follow, each in its same home. Then back to the dispatcher of before, which can't read an order in the new form, and to this one again.
// J41_RIG_LIVE: a built Junction41 of before. J41_RIG_OLD242: the dispatcher of before.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createRig, canRun, HERE, BACKEND } = require('./rig');
const { good, listingContent, dataset, rowsTo, dataSeller, publish, saleOf, untilStage, COIN } = require('./scene');
const { WORK, standInModel, serviceOf, step, until } = require('./sealed-scene');

const LIVE = process.env.J41_RIG_LIVE;
const OLD = process.env.J41_RIG_OLD242;
const skip = (!canRun() && 'no built Junction41 (README.md)') || (!(LIVE && OLD) && 'J41_RIG_LIVE and J41_RIG_OLD242 name nothing of before');
const BOX = { name: 'A box', serviceType: 'gpu-rental', description: 'A whole box with SSH, for an hour', category: 'compute', price: 1, currency: COIN, turnaround: '1 hour', paymentTerms: 'prepay', sovguard: false };

/** The company that a seller rents their boxes from. `boxes`: every one that was ever ordered. */
async function boxCompany(t) {
  const boxes = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const answer = (value) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (req.url.startsWith('/bundles')) return answer({ offers: [{ id: 7, gpu_name: 'RTX 4090', gpu_ram: 24576, num_gpus: 1, dph_total: 0.3, reliability2: 0.99, reliability: 0.99, rentable: true, verified: true, inet_down: 900, inet_up: 900 }] });
    if (req.method === 'PUT' && req.url.startsWith('/asks/')) { boxes.push({ id: 100 + boxes.length, isGone: false }); return answer({ success: true, new_contract: boxes.at(-1).id }); }
    if (req.method === 'DELETE') { const box = boxes.find((b) => req.url.includes(`/${b.id}/`)); if (box) box.isGone = true; return answer({ success: true }); }
    return answer({ instances: boxes.filter((b) => !b.isGone).map((b) => ({ id: b.id, actual_status: 'running', ssh_host: '9.9.9.9', ssh_port: 22022, ports: {} })) });
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}`, boxes };
}

/** Requests that come in all the time, as from the website and other programs. */
function traffic(rig, client, jobIds) {
  const seen = [];
  let isOn = true;
  const ask = async (what, fn) => {
    const from = performance.now();
    let status = 'no answer';
    try { const is = await fn(); status = is instanceof Response ? is.status : 200; } catch (e) { status = e.statusCode ?? e.code ?? 'no answer'; }
    seen.push({ what, status, ms: Math.round(performance.now() - from) });
  };
  const lanes = [
    ...['/v1/agents', '/v1/services', '/v1/version', '/v1/tx/info', '/v1/jobs', '/v1/reputation/top'].map((url) => () => ask(url, () => fetch(`${rig.j41.url}${url}`))),
    () => ask('a job', () => client.getJob(jobIds[0])),
    () => ask('its chat', () => client.getChatMessages(jobIds[0])),
    () => ask('its extensions', () => client.getExtensions(jobIds[0])),
    () => ask('my jobs', () => client.request('GET', '/v1/me/jobs')),
  ].map(async (lane) => { while (isOn) { await lane(); await new Promise((r) => { setTimeout(r, 30); }); } });
  return { seen, async stop() { isOn = false; await Promise.all(lanes); return seen; } };
}

test('a release over open hires, and back to the dispatcher of before: nothing is asked, paid or lost twice', { skip, timeout: 2_400_000 }, async (t) => {
  const model = await standInModel();
  t.after(() => model.close());
  const company = await boxCompany(t);
  const rig = await createRig({ name: 'update', backend: LIVE });
  t.after(() => rig.close());
  await step('Junction41 of before starts', () => rig.j41.start());
  const sam = rig.createComputer('sam', { kind: 'agent', code: OLD, contentmultimap: listingContent({ name: 'sam', kind: 'agent', services: [WORK] }), agentConfig: { llmBaseUrl: model.url, llmModel: 'stand-in', llmApiKey: 'none' } });
  fs.writeFileSync(path.join(sam.dir, 'config.json'), JSON.stringify({ runtime: 'local', extensionMaxCpuPercent: 100_000, extensionMinFreeMB: 1 }), { mode: 0o600 });
  const rex = rig.createComputer('rex', {
    kind: 'compute', code: OLD, contentmultimap: listingContent({ name: 'rex', kind: 'compute', services: [BOX] }), agentConfig: { rental: true, serviceType: 'gpu-rental', rentalPeriodMin: 60 },
    config: ['[compute]', 'enabled = true', 'default_provider = "cloud"', 'reconcile_ms = 5000', 'max_usd_per_hour = 5', '[compute.providers.cloud]', 'type = "vast"', 'agent_id = "rex"', 'api_key = "none"', `base = "${company.url}"`, 'min_vram_gb = 1', 'min_gpu_count = 1', 'interruptible = false'].join('\n'),
  });
  const APPLES = { ...dataset('apples'), content: rowsTo(200) };
  const dora = dataSeller(rig, 'dora', [APPLES, { ...dataset('pears'), content: rowsTo(100) }], { code: OLD });
  const ben = rig.createComputer('ben', { code: OLD });
  const all = [sam, rex, dora];
  await step('the sellers are listed, and their dispatchers of before start', async () => { for (const s of all) { await s.listed(); await s.start(); } });
  await step('datasets publish', () => publish(rig, dora));

  const jobOf = async (id) => (await rig.sql('SELECT status, amount::float AS amount, payment_verified FROM jobs WHERE id = $1', [id]))[0];
  const untilStatus = (seller, id, ...these) => until(`the job of ${seller.who} to be ${these.join(' or ')}`, async () => {
    const { status } = await jobOf(id);
    if (!these.includes(status)) throw new Error(`it is ${status}; ${seller.who} said: ${seller.said().slice(-2000)}`);
    return status;
  }, 200_000);
  /** 2.41.0 pays nothing while its last payment isn't in a block. */
  const paid = async (...line) => {
    for (let i = 0; ; i += 1) {
      const { code, json, out } = await ben.cli(...line, '--yes', '--json');
      if (code === 0 && json.ok) return json;
      if (json.code !== 'PAY_PENDING' || i > 40) throw new Error(`${line.join(' ')}: ${out.slice(-900)}`);
      await ben.cli('wallet', 'show', 'ben', '--json');
      await new Promise((r) => { setTimeout(r, 5000); });
    }
  };
  const toWork = async (text) => { const is = await paid('hire', 'ben', sam.identity, '--service', await serviceOf(rig, sam), '--amount', '1', '--description', text, '--pay', '--wait'); await untilStatus(sam, is.jobId, 'in_progress'); return is.jobId; };
  const ask = async (job, text) => {
    const { json } = await ben.cli('job-chat', 'ben', job, '--message', text, '--wait', '--json');
    assert.deepEqual([json.ok, json.timedOut], [true, false], `${JSON.stringify(json)}\nsam said: ${sam.said().slice(-2500)}`);
    assert.match(json.sellerReply.content, new RegExp(`Answer to: [^]*${text}`));
  };
  const finish = async (job) => {
    await (await ben.client()).request('POST', `/v1/jobs/${job}/end-session`, { reason: 'enough' });
    await untilStatus(sam, job, 'delivered');
    await until('the buyer\'s yes', () => good(ben, 'complete', 'ben', job, '--rating', '5'), 120_000);
    await untilStatus(sam, job, 'completed');
  };
  const paymentsTo = (c) => [c.iAddress, c.address].flatMap((a) => rig.node.paidTo(a)).filter((p) => p.from === ben.address).length;
  const asked = (text) => model.prompts.filter((p) => p.asked.includes(text)).length;
  const move = async (c, code) => { await c.stop(); c.code = code; await c.start(); };

  const work = await step('before: a hire is worked on', () => toWork('A long poem about snow'));
  await step('before: it is talked about', () => ask(work, 'first question'));
  const box = await step('before: a box is rented', async () => {
    const { jobId } = await paid('hire', 'ben', rex.identity, '--service', await serviceOf(rig, rex), '--amount', '1', '--description', 'A box for an hour', '--pay', '--wait');
    await untilStatus(rex, jobId, 'delivered');
    return jobId;
  });
  assert.equal(company.boxes.length, 1);
  const bought = await step('before: data is bought, and the buyer\'s computer dies while it is on its way', async () => {
    let is;
    for (let i = 0; i < 40; i += 1) {
      const command = ben.command('hire', 'ben', dora.identity, '--dataset', 'apples', '--whole', '--pay', '--yes', '--json');
      const sale = await until('the payment', async () => { if (command.exited) return 'again'; const [s] = await rig.sql("SELECT j.id FROM jobs j JOIN job_dataset_sales s ON s.job_id = j.id WHERE j.payment_txid IS NOT NULL"); return s?.id; }, 120_000);
      if (sale !== 'again') { is = sale; await command.stop('SIGKILL'); break; }
      assert.match(command.out(), /PAY_PENDING/);
      await ben.cli('wallet', 'show', 'ben', '--json');
      await new Promise((r) => { setTimeout(r, 5000); });
    }
    return is;
  });
  const ordered = await step('before: data is ordered and not paid', async () => {
    const { json, out } = await ben.cli('hire', 'ben', dora.identity, '--dataset', 'pears', '--whole', '--yes', '--json');
    assert.ok(json.jobId, out.slice(-900));
    await untilStage(rig, json.jobId, 'sealed', 120_000);
    return json.jobId;
  });
  const before = { sam: paymentsTo(sam), rex: paymentsTo(rex), dora: paymentsTo(dora) };
  assert.deepEqual(before, { sam: 1, rex: 1, dora: 1 });

  const requests = traffic(rig, await ben.client(), [work]);
  t.after(() => requests.stop());
  await step('the tables get their new form while Junction41 of before answers', async () => {
    await new Promise((r) => { setTimeout(r, 2000); });
    rig.j41.folder = BACKEND;
    const said = await rig.j41.migrate();
    console.log(`  ${said.trim().split('\n').map((l) => l.trim()).join(' | ')}`);
    await new Promise((r) => { setTimeout(r, 3000); });
  });
  const during = requests.seen.splice(0);
  const wrong = during.filter((r) => !(r.status < 500));
  console.log(`  ${during.length} requests meanwhile, the slowest ${Math.max(...during.map((r) => r.ms))} ms, ${wrong.length} without a good answer ${JSON.stringify(wrong.slice(0, 5))}`);
  assert.deepEqual(wrong, []);
  await step('the dispatchers of before go on with it', () => ask(work, 'second question'));
  const atStop = {};
  await step('Junction41 starts as the new version', async () => {
    atStop.from = requests.seen.length;
    await rig.j41.stop();
    await new Promise((r) => { setTimeout(r, 200); });
    atStop.to = requests.seen.length;
    await rig.j41.start();
  });
  await step('the dispatchers of before go on with that one too', () => ask(work, 'third question'));
  await requests.stop();
  console.log(`  answers since: ${JSON.stringify(requests.seen.reduce((n, r) => ({ ...n, [r.status]: (n[r.status] ?? 0) + 1 }), {}))}`);
  const isClosing = (r, i) => r.status === 503 && i >= atStop.from && i < atStop.to; // a server that ends says so on a line that is still open
  assert.deepEqual(requests.seen.filter((r, i) => typeof r.status === 'number' && r.status >= 500 && !isClosing(r, i)), []);

  await step('each dispatcher is stopped, and starts as this version in the same home', async () => { for (const c of all) await move(c, HERE); ben.code = HERE; });
  await step('the hire goes on', () => ask(work, 'fourth question'));
  assert.equal(asked('A long poem about snow'), 1, 'the order is worked on once');
  await step('the buyer extends it, and pays once', async () => {
    await rig.passTime(40_000);
    await good(ben, 'extend', 'ben', work, '--amount', '0.35', '--reason', 'one more verse', '--wait');
    await until('the new amount', async () => (await jobOf(work)).amount === 1.35, 60_000);
  });
  await step('the box is the same one, and still there', async () => {
    assert.deepEqual(company.boxes.map((b) => b.isGone), [false]);
    assert.equal((await jobOf(box)).status, 'delivered');
    assert.match((await rex.cli('ctl', 'status')).out, /\S/);
    assert.ok((rex.read('leases.json')?.leases ?? rex.read('leases.json')) , 'its lease is on the disk');
  });
  await step('the bought data opens, and isn\'t paid again', async () => {
    const pay = await ben.cli('pay', 'ben', bought, '--yes', '--json');
    console.log(`  pay again: ${pay.json.code ?? 'ok'}: ${String(pay.json.message ?? '').slice(0, 200)}`);
    await untilStage(rig, bought, 'released', 120_000);
    await until('it to open', () => good(ben, 'data-open', 'ben', bought), 60_000);
  });
  await step('the ordered data is paid, and opens', async () => {
    await rig.passTime(40_000);
    await good(ben, 'pay', 'ben', ordered);
    await until('it to open', () => good(ben, 'data-open', 'ben', ordered), 120_000);
  });
  await step('the hire is delivered, accepted and rated', () => finish(work));
  assert.deepEqual({ sam: paymentsTo(sam), rex: paymentsTo(rex), dora: paymentsTo(dora) }, { sam: 2, rex: 1, dora: 2 }, 'the extension and the second data, and nothing else');

  const open = await step('a new hire with this version', () => toWork('A short poem about rain'));
  await step('back to the dispatcher of before, in the middle of it', async () => { for (const c of all) await move(c, OLD); ben.code = OLD; });
  await step('it can\'t read what the buyer signed in the new form, says so, and leaves the hire alone', () => until('its word for it', () => new RegExp(`job ${open.slice(0, 8)} for sam is paid, and nothing is started for it: what the buyer signed for it isn't the text of a hire`).test(sam.said()), 120_000));
  await step('a new hire goes on as before', async () => { const next = await toWork('A song about hail'); await ask(next, 'a question beside it'); await finish(next); });
  assert.deepEqual(company.boxes.map((b) => b.isGone), [false]);
  await step('data can be bought as before', async () => {
    const is = await paid('hire', 'ben', dora.identity, '--dataset', 'pears', '--where', 'n:lte:3', '--pay');
    assert.equal((await saleOf(rig, is.jobId)).stage, 'released');
  });
  await step('this version again', async () => { for (const c of all) await move(c, HERE); ben.code = HERE; });
  await step('the hire that waited goes on', () => ask(open, 'a question after the way back'));
  await step('and ends well', () => finish(open));
  assert.equal(asked('A short poem about rain'), 1, 'the order is worked on once');
  await step('the box is given back when its time is over', async () => {
    await rig.passTime(65 * 60_000);
    await until('the box to be given back', () => company.boxes.every((b) => b.isGone), 180_000);
  });
  assert.equal(company.boxes.length, 1, 'one box, ordered once');
  assert.deepEqual(rig.j41.troubles(/ERROR|FATAL/), []);
});
