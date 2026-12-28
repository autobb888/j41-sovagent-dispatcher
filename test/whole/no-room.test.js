'use strict';
// A finished work whose files have no room at Junction41, in hires that it can read and in sealed ones: its disk is full, or the room of this hire
// or of this seller is used up. What was paid for reaches the buyer, or they read what is missing, and nothing is done twice.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createRig, canRun, HOUR } = require('./rig');
const { assertNowhere } = require('./places');
const { good, listingContent } = require('./scene');
const { WORK, standInModel, worker, buyerOf, encrypts, serviceOf, step, until } = require('./sealed-scene');

const skip = !canRun() && 'no built Junction41 (README.md)';
const MB = 1024 * 1024;
const MINUTE = 60_000;
const YES = [/\(y\/N\)/, 'y'];
const said = (c, line, out) => { if (process.env.J41_RIG_SAID) fs.appendFileSync(process.env.J41_RIG_SAID, `\n$ ${c.who}: ${line}\n${out}\n`); };
const statusOf = async (rig, jobId) => (await rig.sql('SELECT status FROM jobs WHERE id = $1', [jobId]))[0].status;
const untilStatus = (rig, seller, jobId, status, ms) => until(`${seller.who}'s job to be ${status}`, async () => {
  const is = await statusOf(rig, jobId);
  if (is !== status) throw new Error(`it is ${is}; ${seller.who} said: ${seller.said().slice(-1500)}`);
  return true;
}, ms);

/** A seller's own program that says nothing in the chat and hands its work in at the end. */
async function quietBackend(t, work) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const { event } = JSON.parse(body || '{}');
    calls.push(event);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ job_started: { sessionId: 's-1', message: 'Good day.' }, job_complete: { deliverable: work } }[event] ?? {}));
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}/`, calls };
}

test('a hire that Junction41 can read: the disk is full until the hire ends, or for some minutes, or 50 files are used up', { skip, timeout: 2_400_000 }, async (t) => {
  const model = await standInModel();
  t.after(() => model.close());
  const POEM = 'The work of a quiet program, in words.';
  const quiet = await quietBackend(t, POEM);
  const rig = await createRig({ name: 'noroom' });
  t.after(() => rig.close());
  await step('Junction41 starts', () => rig.j41.start());
  const sells = (who, agentConfig) => rig.createComputer(who, { kind: 'agent', contentmultimap: listingContent({ name: who, kind: 'agent', services: [WORK] }), agentConfig });
  const sam = sells('sam', { llmBaseUrl: model.url, llmModel: 'stand-in', llmApiKey: 'none' });
  const wes = sells('wes', { executor: 'webhook', executorUrl: quiet.url });
  const ben = rig.createComputer('ben');
  await step('they are listed, and start', async () => { for (const s of [sam, wes]) { await s.listed(); await s.start(); } });

  const hire = async (seller, description, file) => {
    const { jobId } = await good(ben, 'hire', 'ben', seller.identity, '--service', await serviceOf(rig, seller), '--amount', '1', '--description', description, '--pay', '--wait');
    await untilStatus(rig, seller, jobId, 'in_progress', 150_000);
    if (seller === sam) await until('the work', () => model.prompts.some((p) => p.asked.includes(description)), 120_000);
    if (file) { const out = path.join(seller.dir, 'jobs', jobId, 'out'); fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(path.join(out, file), `the bytes of ${file}`); }
    await rig.passTime(40_000); // a buyer's dispatcher waits 30 seconds between two payments
    return jobId;
  };
  const asBuyer = await ben.client();
  const chatOf = async (jobId) => (await asBuyer.getChatMessages(jobId)).data.map((m) => m.content).join('\n');
  const deliveryOf = async (jobId) => { const job = await asBuyer.getJob(jobId); return job.delivery?.message ?? job.deliveryMessage; };
  const filesOf = async (jobId) => (await rig.sql('SELECT filename FROM job_files WHERE job_id = $1', [jobId])).map((f) => f.filename);
  const read = async (...line) => { const { out } = await ben.types(`j41-dispatcher ${line.join(' ')}`); said(ben, line.join(' '), out); return out; };

  const drawn = await step('a hire with a file', () => hire(sam, 'A drawing of snow', 'drawing.svg'));
  const quietOne = await step('a hire whose words come at the end', () => hire(wes, 'A poem about snow'));
  await step('the disk is full, and both hires reach their end', async () => {
    rig.diskIsFull(true);
    const ends = await until('the end of both, which Junction41 writes down in its next round', async () => {
      const rows = await rig.sql('SELECT session_ends_at AS at FROM jobs');
      return rows.every((r) => r.at) && Math.max(...rows.map((r) => new Date(r.at).getTime()));
    });
    await rig.passTime(ends - rig.now() + 1000);
    for (const jobId of [drawn, quietOne]) await until('the buyer to read that it waits', async () => /The work is done\. Junction41 has no room for files just now/.test(await chatOf(jobId)), 180_000);
  });
  await step('it stays full: both are delivered before Junction41 closes the hire', async () => {
    for (const [seller, jobId] of [[sam, drawn], [wes, quietOne]]) await untilStatus(rig, seller, jobId, 'delivered', 10 * MINUTE);
  });
  assert.match(await deliveryOf(drawn), /^The files of this delivery are missing: Junction41 has no room for files just now\. Ask how to get them/);
  assert.match(await deliveryOf(quietOne), new RegExp(`^${POEM}\n\n\\(There is no delivery\\.zip: Junction41 has no room`), 'its words are in no other place');
  assert.match(await chatOf(drawn), /Answer to: .*A drawing of snow/);
  for (const jobId of [drawn, quietOne]) { await read('inspect', 'ben', jobId); await read('job-chat', 'ben', jobId); assert.deepEqual(await filesOf(jobId), []); }
  assert.match(sam.said(), new RegExp(`STORAGE_FULL: Junction41 still has no room for files, and job ${drawn} doesn't wait longer`));

  rig.diskIsFull(false);
  const later = await step('the next hire', () => hire(sam, 'A drawing of rain', 'rain.svg'));
  await step('full once more, and then there is room: the work goes as it is, by itself', async () => {
    rig.diskIsFull(true);
    await asBuyer.request('POST', `/v1/jobs/${later}/end-session`, { reason: 'enough' });
    await until('the buyer to read that it waits', async () => /Junction41 has no room for files just now/.test(await chatOf(later)), 120_000);
    rig.diskIsFull(false);
    await untilStatus(rig, sam, later, 'delivered', 8 * MINUTE);
  });
  assert.deepEqual(await filesOf(later), ['delivery.zip']);
  await read('artifacts', 'ben', later, '--out', 'rain');
  const got = fs.readdirSync(path.join(ben.home, 'rain'), { recursive: true }).map(String);
  assert.ok(got.some((f) => f.endsWith('rain.svg')), got.join(' '));

  const many = await step('a hire in which 50 files were sent', async () => {
    const jobId = await hire(sam, 'Fifty drawings', 'last.svg');
    await rig.sql(`INSERT INTO job_files (id, job_id, uploader_verus_id, filename, mime_type, size_bytes, storage_path, checksum)
      SELECT gen_random_uuid()::text, $1, $2, 'n' || n || '.txt', 'text/plain', 10, '/none/' || n, 'none' FROM generate_series(1, 50) n`, [jobId, sam.iAddress]);
    return jobId;
  });
  await step('its work is delivered at once, without its file', async () => {
    await asBuyer.request('POST', `/v1/jobs/${many}/end-session`, { reason: 'enough' });
    await untilStatus(rig, sam, many, 'delivered', 2 * MINUTE);
  });
  assert.match(await deliveryOf(many), /^The files of this delivery are missing: the room for this sovagent's files in this hire is used up\./);

  for (const text of ['A drawing of snow', 'A drawing of rain', 'Fifty drawings']) assert.equal(model.prompts.filter((p) => p.asked.includes(text)).length, 1, `${text}: the work is done once`);
  assert.equal(quiet.calls.filter((c) => c === 'job_complete').length, 1);
  // Junction41 looks at its disk when it starts, and every 10 minutes: this run can be over before that.
  rig.diskIsFull(true);
  await rig.j41.stop();
  await rig.j41.start();
  await until('Junction41 to look at its disk', () => rig.j41.troubles(/ERROR/).length > 0, 60_000);
  const [told, ...others] = rig.j41.troubles(/ERROR|FATAL/);
  assert.match(told?.text ?? '', /OPERATOR: The disk is nearly full/, 'and who runs Junction41 can read it');
  assert.deepEqual(others.filter((o) => !/The disk is nearly full/.test(o.text)), []);
});

test('sealed hires: no room for this seller, or for this hire; and hires that cost nothing don\'t take the room of a paid one', { skip, timeout: 2_400_000 }, async (t) => {
  const model = await standInModel();
  t.after(() => model.close());
  const rig = await createRig({ name: 'noroomsealed', isBetween: true });
  t.after(() => rig.close());
  await step('Junction41 starts', () => rig.j41.start());
  const CHEAP = { ...WORK, name: 'One line', price: 0.05 };
  const sue = worker(rig, 'sue', model, { isReady: true, listing: [WORK, CHEAP] });
  const ben = buyerOf(rig, 'ben');
  await step('the seller and the buyer get ready, without SovGuard', async () => {
    await sue.listed();
    for (const c of [sue, ben]) await encrypts(c);
    await sue.types('j41-dispatcher sovguard off');
    await ben.types('j41-dispatcher sovguard off --buying');
    await sue.start();
    await until('the key of a seller who is ready', () => /sue takes sealed hires\. /.test(sue.said()), 600_000);
  });
  const service = async (name) => until('the service', async () => (await rig.sql("SELECT id FROM services WHERE name = $1 AND status = 'active'", [name]))[0]?.id);
  const types = async (c, line, answers = [YES]) => { const is = await c.types(line, answers, { mayAsk: true }); said(c, line, is.out); assert.equal(is.code, 0, `${line}: ${is.out.slice(-1500)}`); return is.out; };
  let asked = 0;
  /** A hire whose worker has a file of so many MB. */
  const hire = async (listing, text, size) => {
    const out = await types(ben, `j41-dispatcher hire ben ${sue.iAddress} --service ${await service(listing.name)} --amount ${listing.price} --description "${text}" --request-id ${++asked} --pay`);
    const jobId = /✅ Job (\S+) created/.exec(out)[1];
    await until('the work', () => model.prompts.some((p) => p.asked.includes(text)), 240_000);
    const [folder] = fs.readdirSync(path.join(sue.agentDir, 'sealed-hires')).map((f) => path.join(sue.agentDir, 'sealed-hires', f)).filter((f) => fs.existsSync(path.join(f, 'worker')) && !fs.existsSync(path.join(f, 'worker', 'out')) && fs.statSync(f).birthtimeMs > (hire.last ?? 0));
    hire.last = fs.statSync(folder).birthtimeMs;
    fs.mkdirSync(path.join(folder, 'worker', 'out'));
    fs.writeFileSync(path.join(folder, 'worker', 'out', 'large.bin'), crypto.randomBytes(size * MB));
    await rig.passTime(40_000);
    return jobId;
  };
  const end = (jobId) => types(ben, `j41-dispatcher end-session ben ${jobId} --reason "That is all."`);
  const folderOf = (jobId) => { (ben.texts ??= new Set()).add(`of-${jobId.slice(0, 8)}`); return `of-${jobId.slice(0, 8)}`; };
  const delivered = async (jobId, ms = 180_000) => { await untilStatus(rig, sue, jobId, 'delivered', ms); return types(ben, `j41-dispatcher artifacts ben ${jobId} --out ${folderOf(jobId)}`, []); };
  const filesOf = async (jobId) => (await rig.sql('SELECT bytes::float AS bytes FROM job_sealed_files WHERE job_id = $1 AND completed_at IS NOT NULL', [jobId])).map((f) => Math.round(f.bytes / MB));
  /** What the seller has at Junction41 from elsewhere: `mb` in the files of this hire. */
  const fills = async (jobId, mb, { isFreeIn = null } = {}) => { await rig.sql(`INSERT INTO job_sealed_files (job_id, stored, sender_verus_id, bytes, sha256, completed_at, touched_at) VALUES ($1, $2, $3, $4, $5, ${isFreeIn ? `NULL, now() - interval '24 hours' + interval '${isFreeIn}'` : 'now(), now()'})`, [jobId, crypto.randomBytes(16).toString('hex'), sue.iAddress, mb * MB, '00'.repeat(32)]); };
  const empty = (jobId) => rig.sql("DELETE FROM job_sealed_files WHERE job_id = $1 AND sha256 = $2", [jobId, '00'.repeat(32)]);

  const cheap = await step('a hire for 0.05, with 30 MB', () => hire(CHEAP, 'One line about snow', 30));
  await step('its text comes, and both sides read why its file doesn\'t', async () => {
    await end(cheap);
    assert.match(await delivered(cheap), /Answer to: [^]*The files of this work are missing here: each side can send 25 MB of files in this hire\. Ask how to get them\./);
    assert.match(sue.said(), /FILES_FULL: [^\n]*25 MB/);
    assert.deepEqual(await filesOf(cheap), []);
  });

  const open = await step('a paid hire that goes on', () => hire(WORK, 'A letter that takes long', 1));
  const never = await step('a paid hire with 20 MB', () => hire(WORK, 'A letter with a map', 20));
  await step('the seller\'s room is full, and nobody can say when it isn\'t: the text comes', async () => {
    await fills(open, 495);
    await end(never);
    assert.match(await delivered(never), /Answer to: [^]*The files of this work are missing here: Junction41 has no room for them before this hire ends\. Ask how to get them\./);
    assert.match(sue.said(), /STORAGE_ALLOWANCE: /);
    assert.deepEqual(await filesOf(never), []);
    await empty(open);
  });
  const late = await step('another one with 20 MB, and there is room only tomorrow', () => hire(WORK, 'A letter with a late map', 20));
  await step('which is after the end of this hire: the text comes at once', async () => {
    await fills(open, 495, { isFreeIn: '20 hours' });
    await end(late);
    assert.match(await delivered(late), /The files of this work are missing here: Junction41 has no room for them before this hire ends/);
    assert.deepEqual(await filesOf(late), []);
    await empty(open);
  });
  const soon = await step('another one with 20 MB', () => hire(WORK, 'A letter with a second map', 20));
  await step('there is room soon: it waits, and all of it comes', async () => {
    const was = (sue.said().match(/STORAGE_ALLOWANCE: /g) ?? []).length;
    await fills(open, 495, { isFreeIn: '90 seconds' });
    await end(soon);
    await until('the seller to read that it waits', () => (sue.said().match(/STORAGE_ALLOWANCE: /g) ?? []).length > was, 120_000);
    assert.equal(await statusOf(rig, soon), 'in_progress');
    await rig.passTime(2 * MINUTE);
    await empty(open); // as Junction41 does with an upload that nobody goes on with
    await delivered(soon, 10 * MINUTE);
    assert.deepEqual(await filesOf(soon), [20]);
  });

  const free = await step('two more, one for 0.05', () => hire(CHEAP, 'One line about rain', 10));
  const paid = await step('and one for 1', () => hire(WORK, 'A letter with a third map', 20));
  await step('the hires that cost less than 0.1 have used up their half: the paid work goes whole', async () => {
    await fills(cheap, 245);
    await end(free);
    assert.match(await delivered(free), /The files of this work are missing here: Junction41 has no room for them before this hire ends/);
    await end(paid);
    assert.doesNotMatch(await delivered(paid), /missing/);
    assert.deepEqual([await filesOf(free), await filesOf(paid)], [[], [20]]);
  });
  const texts = ['One line about snow', 'A letter that takes long', 'A letter with a map', 'A letter with a late map', 'A letter with a second map', 'A letter with a third map', 'One line about rain'];
  await step('nothing of them is readable anywhere', () => assertNowhere({ rig, seller: sue, buyer: ben }, [...texts, 'That is all.', 'The files of this work are missing here']));
  for (const text of ['One line about snow', 'A letter with a map', 'A letter with a late map', 'A letter with a second map', 'A letter with a third map', 'One line about rain']) assert.equal(model.prompts.filter((p) => p.asked.includes(text) && !p.asked.startsWith('[SYSTEM')).length, 1, `${text}: the work is done once`);
  assert.deepEqual(rig.j41.troubles(/ERROR|FATAL/), []);
});
