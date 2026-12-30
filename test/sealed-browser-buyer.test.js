'use strict';
/**
 * The website's buyer (the SDK's `browser-hire`, with a key out of a wallet and a phone that signs) against this program as the seller: a whole hire and
 * the award of a bounty, each to its end, over a Junction41 that keeps everything it gets. Of the words nothing may be found there.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { answerDispute } = require('../src/sealed-hires/disputes');
const { toApplyFor } = require('../src/bounty-notes');
const { createBrowserScene, BUYER, SELLER } = require('./helpers/browser-buyer');
const { testKey } = require('./helpers/real-identity');

const only = (s) => s.program.seller.list()[0];
/** What Junction41 got and keeps, all of it. */
const known = (s, job) => `${s.j41.seen.join('\n')}\n${JSON.stringify(job, (_k, v) => (v instanceof Map ? [...v].map(([k, x]) => [k, Buffer.isBuffer(x) ? x.toString('latin1') : x]) : Buffer.isBuffer(v) ? v.toString('latin1') : v))}`;

/** Ordered on the website, taken here, paid by the phone, and begun. */
async function running(t, order = {}, o = {}) {
  const s = await createBrowserScene(t, o);
  const { job, ref, ...made } = await s.ordersOnSite(order);
  const b = await s.opensInBrowser(job, ref);
  assert.equal(await b.look(), 'waiting');
  await s.program.poll();
  assert.equal(job.status, 'accepted', JSON.stringify(only(s)));
  assert.equal(await b.look(), 'taken');
  assert.deepEqual(await b.hire.toPay(await b.job(), s.sellerKeys()), { payTo: SELLER, amount: '1', fee: '0.05', currency: 'VRSCTEST' });
  s.j41.pay(job.id);
  await s.program.poll();
  assert.equal(s.worker.starts.length, 1);
  return { s, b, job, ref, made };
}

test('a whole hire: ordered in the browser, talked about, with files both ways, delivered, sent back, delivered again and accepted', async (t) => {
  const { s, b, job, ref } = await running(t);
  const theirs = s.seller.open(ref);
  assert.equal(theirs.orderText(), 'Vertaal dit gedicht, bitte.');

  await b.says('chat', 'Mit Reim, bitte: pflaume.');
  await b.sendsFile('gedicht.txt', Buffer.from('Ein pflaumenbaum'));
  await s.program.poll();
  assert.deepEqual(s.worker.texts().filter(Boolean), ['Mit Reim, bitte: pflaume.']);
  const [{ files: [file] }] = s.worker.got.filter(([what, m]) => what === 'message' && m.files?.length).map(([, m]) => m);
  const into = fs.mkdtempSync(path.join(s.root, 'got-'));
  const got = await s.worker.desk.getFile({ stored: file.stored, into });
  assert.equal(fs.readFileSync(typeof got === 'string' ? got : got.path, 'utf8'), 'Ein pflaumenbaum');

  await s.worker.desk.answer({ id: '1', text: 'Een pruimenboom, met rijm.' });
  const work = path.join(s.root, 'werk.txt');
  fs.writeFileSync(work, 'De pruimenboom');
  await s.worker.desk.deliver({ text: 'Het gedicht.', files: [{ path: work, name: 'werk.txt' }] });
  await s.program.poll();
  assert.equal(job.status, 'delivered');
  await b.news();
  assert.deepEqual(b.theirs().filter(([, text]) => text), [['chat', 'Een pruimenboom, met rijm.'], ['delivery', 'Het gedicht.']]);
  const has = b.hire.delivery(await b.job(), s.sellerKeys());
  assert.deepEqual([has.text, has.files.map((f) => f.name), await b.opensFile(has.files[0])], ['Het gedicht.', ['werk.txt'], 'De pruimenboom']);

  await b.says('rejection_reason', 'Ohne Reim war es besser.', { delivery: has.hash });
  await s.site(`/v1/jobs/${job.id}/reject-delivery`, { method: 'POST', body: {} });
  await b.hire.sentBack(has.hash);
  await s.program.poll();
  await s.worker.desk.deliver({ text: 'Zonder rijm.' });
  await s.program.poll();
  await b.news();
  assert.equal(b.hire.delivery(await b.job(), s.sellerKeys()).text, 'Zonder rijm.');

  const done = b.hire.complete(await b.job(), s.sellerKeys());
  await b.step('complete', done, (signature) => ({ timestamp: Number(/\|Ts:(\d+)/.exec(done.text)[1]), signature }));
  assert.equal(job.status, 'completed');
  await s.program.poll();
  assert.equal(s.program.seller.list().filter((h) => h.stage !== 'over').length, 0);
  const words = /gedicht|pflaume|pruimen|(?<![\w-])(?:Reim|rijm)(?![\w-])/i; // four letters stand by chance inside of what is encrypted, in one run of eight
  assert.match('"text":"Mit Reim, bitte"', words);
  assert.doesNotMatch(known(s, job), words, 'Junction41 has the words, or the name of a file');

  // Another browser with the same key opens all of it anew.
  const other = await s.opensInBrowser(job);
  assert.equal(await other.look(), 'taken');
  await other.news();
  assert.deepEqual(other.theirs().filter(([, text]) => text).map(([, text]) => text), ['Een pruimenboom, met rijm.', 'Het gedicht.', 'Zonder rijm.']);
});

test('more time that the browser\'s buyer offers is taken with a signed yes, and what the seller asks for can be agreed to in the browser', async (t) => {
  const { s, b, job } = await running(t);
  const at = `/v1/jobs/${job.id}`;
  const lists = async () => ({ extensions: await s.site(`${at}/extensions`), budgets: await s.site(`${at}/budget-requests`) });
  const { commit } = await b.says('extension_reason', 'Noch eine Seite.', { amount: '0.5', currency: 'VRSCTEST', tokens: null });
  const asked = b.hire.askMore(await b.job(), { what: 'time', commit, minutes: (await s.site(`${at}/extension-invoice?amount=0.5`)).minutes });
  await b.step('extensions', asked, (signature) => ({ amount: 0.5, text: asked.text, signature }));
  await s.program.poll();
  await s.program.poll();
  assert.equal(job.extensions[0].status, 'approved', JSON.stringify(only(s)));
  assert.match(job.extensions[0].signedYes.text, /^J41-/);

  await s.worker.desk.askMore({ id: '1', amount: '0.25', why: 'Een woordenboek.' });
  await b.news();
  const [ask] = b.hire.asks(await lists());
  assert.deepEqual([ask.amount, ask.text, ask.code], ['0.25', 'Een woordenboek.', null]);
  const yes = await b.hire.sayYes(await b.job(), ask.id, await lists(), s.sellerKeys());
  await b.step(`extensions/${ask.id}/approve`, yes, (signature) => ({ text: yes.text, signature }));
  assert.deepEqual(await b.hire.toPayMore(await b.job(), ask.id, await lists()), { payTo: SELLER, amount: '0.25', fee: '0.0125', currency: 'VRSCTEST' });
});

test('a complaint out of the browser: the seller reads why, and the answer that they sign counts in the browser', async (t) => {
  const { s, b, job } = await running(t);
  await s.worker.desk.deliver({ text: 'Half werk.' });
  await s.program.poll();
  await b.news();
  const { commit } = await b.says('dispute_reason', 'Die Hälfte fehlt.');
  const said = b.hire.dispute(await b.job(), { commit });
  await b.step('dispute', said, (signature) => ({ v: 2, text: said.text, signature }));
  assert.equal(job.status, 'disputed');
  await s.program.poll();
  assert.equal(job.entries.at(-1).event, 'dispute_opened');
  const answered = await answerDispute({ seller: s.program.seller, job: await b.job(), action: 'refund', refundPercent: 50, words: 'De helft terug.' });
  assert.deepEqual([answered.isDone, answered.code], [true, null]);
  await b.news();
  const { action, refundPercent, code } = b.hire.answer((await s.site(`/v1/jobs/${job.id}/dispute`)).dispute);
  assert.deepEqual([action, refundPercent, code], ['refund', 50, null]);
  assert.doesNotMatch(known(s, job), /Hälfte|helft|(?<![\w-])werk(?![\w-])/i); // on its own: four letters stand by chance inside of what is encrypted
});

test('the award of a bounty on the website is a sealed hire here, with the bounty\'s words, and is delivered like any other', async (t) => {
  const s = await createBrowserScene(t);
  const bounty = s.j41.postBounty({ from: BUYER, title: 'A poem', description: 'Translate this poem.', amount: 1 });
  bounty.applications.push({ id: 'application-1', applicant_verus_id: SELLER, service_id: 'svc-translate', listing: 'translate' });
  const without = await s.ordersOnSite({ bounty });
  await s.program.poll();
  assert.deepEqual([only(s).code, without.job.status], ['HIRE_BOUNTY_NOT_OURS', 'requested'], 'it never applied for this one');
  s.j41.jobs.delete(without.job.id);

  await s.program.bounties.note({ ...toApplyFor(bounty), service: 'translate', serviceId: 'svc-translate' });
  const { job, ref, line } = await s.ordersOnSite({ bounty });
  assert.match(line, /^J41-JOB\|v:4\|.*\|Bounty:[0-9a-f]{64}\|/);
  await s.program.poll();
  assert.equal(job.status, 'accepted', JSON.stringify(only(s)));
  assert.equal(s.seller.open(ref).orderText(), '[Bounty] A poem\n\nTranslate this poem.');
  const b = await s.opensInBrowser(job, ref);
  assert.equal(await b.look(), 'taken');
  s.j41.pay(job.id);
  await s.program.poll();
  await s.worker.desk.deliver({ text: 'Het gedicht.' });
  await s.program.poll();
  await b.news();
  assert.equal(b.hire.delivery(await b.job(), s.sellerKeys()).text, 'Het gedicht.');
});

test('a signature of somebody else\'s phone: the order isn\'t taken, and a complaint with one changes nothing', async (t) => {
  const s = await createBrowserScene(t);
  const { job, ref } = await s.ordersOnSite();
  const phone = s.phoneOf(testKey());
  job.signature = phone(job.text);
  await s.program.poll();
  assert.deepEqual([job.status, job.accept, s.seller.open(ref)], ['requested', null, null]);
  assert.match(only(s).code, /^HIRE_SIGNATURE_/);

  const r = await running(t);
  const text = `J41-DISPUTE|v:2|${r.ref}|Reason:-|Ts:${Math.floor(Date.now() / 1000)}`;
  r.s.j41.event(r.job.id, BUYER, 'dispute_opened', text, `dp1:${phone(text)}`);
  await r.s.program.poll();
  assert.ok(r.s.lines.some((l) => l.includes('HIRE_EVENT_UNPROVEN')), r.s.lines.join('\n'));
  assert.ok(!r.s.lines.some((l) => l.includes('the buyer opened a dispute')));
});
