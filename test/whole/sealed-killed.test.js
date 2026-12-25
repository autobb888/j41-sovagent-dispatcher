'use strict';
// Each program is killed once in the middle of a sealed hire: Junction41, the seller's dispatcher, the worker, the buyer's commands and their dispatcher.
// Nothing is paid twice, nothing is answered twice, nothing is lost.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createRig, canRun } = require('./rig');
const { assertNowhere } = require('./places');
const { standInModel, worker, buyerOf, encrypts, serviceOf, put, step, until } = require('./sealed-scene');

const skip = !canRun() && 'no built Junction41 (README.md)';
const YES = [/\(y\/N\)/, 'y'];
const rest = (ms) => new Promise((r) => { setTimeout(r, ms); });

test('every program is killed once in the middle of a sealed hire', { skip, timeout: 3_000_000 }, async (t) => {
  const model = await standInModel();
  t.after(() => model.close());
  const rig = await createRig({ name: 'sealedkilled', isBetween: true });
  t.after(() => rig.close());
  await rig.j41.start();
  const seller = worker(rig, 'sue', model, { isReady: true });
  const buyer = buyerOf(rig, 'ben');
  await seller.listed();
  for (const c of [seller, buyer]) { await encrypts(c); for (const buying of ['', ' --buying']) await c.types(`j41-dispatcher sovguard off${buying}`); }
  await seller.start();
  await until('it takes sealed hires', () => /sue takes sealed hires\./.test(seller.said()), 400_000);
  const service = await serviceOf(rig, seller);
  const jobs = async () => rig.sql('SELECT id, status FROM jobs ORDER BY created_at');
  const statusOf = async (id) => (await jobs()).find((j) => j.id === id).status;
  const workers = () => fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p)).filter((p) => {
    try { return fs.readFileSync(`/proc/${p}/environ`, 'utf8').includes(rig.home) && /job-agent\.js/.test(fs.readFileSync(`/proc/${p}/cmdline`, 'utf8')); } catch { return false; }
  }).map(Number);
  const heard = (text) => model.prompts.filter((p) => p.asked.includes(text)).length;
  const chat = async (job) => (await buyer.cli('job-chat', 'ben', job, '--json')).json;
  const answersTo = (is, text) => is.messages.filter((m) => m.by === 'seller' && m.by !== 'buyer' && String(m.text).includes(`Answer to: ${text}`)).length;
  const say = async (job, text) => { put(buyer, 'q.txt', text); const is = await buyer.cli('job-chat', 'ben', job, '--message-file', 'q.txt', '--json'); assert.equal(is.json.ok, true, is.out.slice(-800)); };
  const answered = (job, text, ms = 300_000) => until(`one answer to "${text}"`, async () => answersTo(await chat(job), text) >= 1, ms);
  const line = (n) => ['hire', 'ben', seller.iAddress, '--service', service, '--amount', '1', '--currency', 'VRSCTEST', '--description-file', 'order.txt', '--request-id', `r${n}`, '--yes', '--pay', '--json'];

  const job = await step('the buyer\'s hire is killed again and again, and the same line again ends with one order and one payment', async () => {
    put(buyer, 'order.txt', 'Translate the letter.');
    const before = rig.node.broadcasts.length;
    let done = null;
    for (let ms = 700; !done && ms < 60_000; ms += ms < 6000 ? 500 : 1500) {
      const p = buyer.command(...line(1));
      const timer = setTimeout(() => p.child.kill('SIGKILL'), ms);
      const { code } = await p.exit;
      clearTimeout(timer);
      if (code === null) continue; // killed
      const is = JSON.parse(p.out());
      if (is.ok) done = is; else console.log(`  after ${ms} ms: ${is.code}: ${String(is.message).slice(0, 160)}`);
    }
    assert.ok(done, 'one of them gets through');
    assert.equal((await jobs()).length, 1, 'one order');
    assert.equal(new Set(rig.node.broadcasts.slice(before).map((b) => b.txid)).size, 1, 'one payment');
    await answered(done.jobId, 'Translate the letter.');
    return done.jobId;
  });
  await step('Junction41 is killed after a message', async () => {
    await say(job, 'First question.');
    await rig.j41.stop('SIGKILL');
    await rest(3000);
    const away = await buyer.cli('job-chat', 'ben', job, '--json');
    console.log(`  meanwhile: ${away.json.code}`);
    assert.equal(away.json.ok, false);
    await rig.j41.start();
    await answered(job, 'First question.');
    assert.equal(answersTo(await chat(job), 'First question.'), 1);
  });
  await step('the seller\'s dispatcher is killed while the model works', async () => {
    model.hold = 'Second question.';
    await say(job, 'Second question.');
    await until('the model to be asked', () => heard('Second question.') >= 1, 120_000);
    await seller.stop('SIGKILL');
    await rest(2000);
    model.hold = null;
    await rest(3000);
    await seller.start();
    await answered(job, 'Second question.');
    await rest(5000);
    assert.equal(answersTo(await chat(job), 'Second question.'), 1, 'one answer');
    console.log(`  the model was asked ${heard('Second question.')} times`);
  });
  await step('the worker is killed while the model works', async () => {
    model.hold = 'Third question.';
    await say(job, 'Third question.');
    await until('the model to be asked', () => heard('Third question.') >= 1, 120_000);
    const is = workers();
    assert.equal(is.length, 1, 'one worker');
    process.kill(is[0], 'SIGKILL');
    model.hold = null;
    await answered(job, 'Third question.');
    await rest(5000);
    assert.equal(answersTo(await chat(job), 'Third question.'), 1, 'one answer');
    console.log(`  the model was asked ${heard('Third question.')} times`);
  });
  const big = crypto.randomBytes(100 * 1024 * 1024);
  await step('the buyer\'s command is killed while a file of 100 MB goes up, and Junction41 too', async () => {
    fs.writeFileSync(path.join(buyer.home, 'big.bin'), big);
    const args = ['job-chat', 'ben', job, '--file', 'big.bin', '--json'];
    const first = buyer.command(...args);
    await rest(6000);
    await first.stop('SIGKILL');
    const second = buyer.command(...args);
    await rest(2500);
    await rig.j41.stop('SIGKILL');
    await second.exit;
    console.log(`  with Junction41 gone: ${second.out().slice(0, 200).replace(/\s+/g, ' ')}`);
    await rig.j41.start();
    // On a quick computer all of it was up before that. Then the command said so, and the same line again would be a new sending.
    const isThere = /"ok": true/.test(second.out());
    let is = isThere ? null : await buyer.cli(...args);
    for (let i = 0; i < 4 && is && !is.json.ok; i += 1) { console.log(`  ${is.json.code}`); await rest(10_000); is = await buyer.cli(...args); }
    if (is) assert.equal(is.json.ok, true, is.out.slice(-800));
    const files = await until('the seller to have it', async () => { const { json } = await seller.cli('sealed', 'show', job, '--json'); const all = json.entries.flatMap((e) => e.files ?? []); return all.length && all; }, 300_000);
    assert.equal(files.length, 1, 'the same line again goes on with the file that waited');
    assert.equal((await seller.types(`j41-dispatcher sealed show ${job} --files incoming`)).code, 0);
    const got = fs.readdirSync(path.join(seller.home, 'incoming'), { recursive: true }).map(String).filter((f) => f.endsWith('big.bin'));
    for (const f of got) assert.ok(fs.readFileSync(path.join(seller.home, 'incoming', f)).equals(big), 'the same bytes');
    assert.ok(got.length >= 1);
  });
  await step('the seller\'s dispatcher and Junction41 are killed at the delivery', async () => {
    const asked = await buyer.types(`j41-dispatcher end-session ben ${job} --reason "That is all."`, [YES]);
    assert.equal(asked.code, 0, asked.out.slice(-600));
    await rest(1500);
    await seller.stop('SIGKILL');
    await rig.j41.stop('SIGKILL');
    await rig.j41.start();
    await seller.start();
    await until('the work', async () => (await statusOf(job)) === 'delivered', 400_000);
  });
  await step('the buyer\'s dispatcher is killed while it fetches', async () => {
    await buyer.start();
    await rest(4000);
    await buyer.stop('SIGKILL');
    await buyer.start();
    await rest(20_000);
    await buyer.stop();
    const is = await buyer.types(`j41-dispatcher artifacts ben ${job} --out work`);
    assert.equal(is.code, 0, is.out.slice(-800));
    const all = fs.readdirSync(path.join(buyer.home, 'work'), { recursive: true }).map((f) => path.join(buyer.home, 'work', String(f))).filter((f) => fs.statSync(f).isFile()).map((f) => fs.readFileSync(f, 'utf8')).join('\n') + is.out;
    for (const text of ['Translate the letter.', 'First question.', 'Second question.', 'Third question.']) assert.ok(all.includes(`Answer to: ${text}`), text);
  });
  await step('the acceptance is killed, and the same line again completes it once', async () => {
    const p = buyer.command('complete', 'ben', job, '--yes', '--json');
    await rest(1200);
    await p.stop('SIGKILL');
    const is = await buyer.cli('complete', 'ben', job, '--yes', '--json');
    console.log(`  the second one says ${is.json.code}`);
    assert.equal(await statusOf(job), 'completed');
  });
  await step('Junction41\'s key is another one now: the job records of both sides, which the old one signed, still go to the chain', async () => {
    const records = async () => rig.sql("SELECT type, status, recipient_verus_id AS who FROM inbox WHERE job_hash = (SELECT job_hash FROM jobs WHERE id = $1) AND type LIKE '%job_record%'", [job]);
    await until('both records to wait or to be done', async () => (await records()).length >= 2, 120_000);
    console.log(`  before: ${JSON.stringify((await records()).map((r) => [r.type, r.status]))}`);
    const other = await step('another hire is completed while the seller is away', async () => {
      put(buyer, 'order.txt', 'Translate another one.');
      const is = await buyer.cli(...line(2));
      assert.equal(is.json.ok, true, is.out.slice(-600));
      await answered(is.json.jobId, 'Translate another one.');
      await buyer.types(`j41-dispatcher end-session ben ${is.json.jobId} --reason "That is all."`, [YES]);
      await until('the work', async () => (await statusOf(is.json.jobId)) === 'delivered', 400_000);
      await seller.stop();
      await until('it to be completed', async () => { // the payment has to be mined first
        const done = await buyer.cli('complete', 'ben', is.json.jobId, '--yes', '--json');
        if (!done.json.ok) { assert.match(done.json.message, /not mined yet/); await rest(8000); }
        return done.json.ok;
      }, 240_000);
      return is.json.jobId;
    });
    const has = (await rig.node.identity('agentplatform')).contentmultimap;
    rig.node.addIdentity('agentplatform', { root: true, isOurs: true, contentmultimap: has });
    await seller.start();
    // For a minute, and 15 seconds in caches, Junction41 still says that its old key is the one, and no program signs in with that.
    const { code, out } = await until('the buyer to sign in, with the new key', async () => { const is = await buyer.types('j41-dispatcher inbox ben --yes'); return !/isn't signed by Junction41's identity/.test(is.out) && is; }, 120_000);
    assert.equal(code, 0, out.slice(-800));
    console.log(`  inbox ben: ${code} ${out.split('\n').slice(-4).join(' / ').slice(0, 400)}`);
    const { job_hash: hash } = (await rig.sql('SELECT job_hash FROM jobs WHERE id = $1', [other]))[0];
    const onChain = async (c) => { const all = JSON.stringify(rig.node.methods.getidentityhistory(c.iAddress)); return all.includes(hash) || all.includes(Buffer.from(hash).toString('hex')); };
    await until('the seller\'s record on the chain', () => onChain(seller), 400_000);
    await until('the buyer\'s record on the chain', () => onChain(buyer), 60_000);
  });
  await step('nothing of it is readable anywhere, also not in what was said at the crashes', () => assertNowhere({ rig, seller, buyer }, ['Translate the letter.', 'First question.', 'Second question.', 'Third question.', 'Translate another one.', 'That is all.']));
  const troubles = rig.j41.troubles(/ERROR|FATAL/);
  console.log(`  errors in Junction41's log: ${troubles.length}${troubles.length ? `: ${[...new Set(troubles.map((x) => x.text.split('\n')[0].slice(0, 160)))].join(' / ')}` : ''}`);
});
