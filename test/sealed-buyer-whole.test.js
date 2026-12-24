'use strict';
/**
 * Whole sealed hires with nothing made up between a person and the model: the real commands with real signatures on the buyer's side, the
 * seller's program with the real worker on the other. Junction41 is a stand-in, and it is searched for every word.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createCliScene } = require('./helpers/sealed-cli-scene');
const { answerDispute } = require('../src/sealed-hires/disputes');

const put = (x, name, text) => { const file = path.join(x.root, name); fs.writeFileSync(file, text); return file; };
const all = (messages) => messages.map((m) => m.text ?? '').join('\n');
/** Ordered with these words and paid, with the same command as today; the seller takes it while the command waits. */
async function hired(t, words, more = {}) {
  const x = await createCliScene(t, { work: more });
  x.sellsAtOnce = true;
  const { out } = await x.run(x.hireArgs(['--description-file', '-', '--request-id', 'h', '--pay']), { input: words });
  assert.deepEqual([out.code, out.sealed, out.paid], ['HIRED', true, true], JSON.stringify(out));
  await x.paid(out.jobId);
  const h = { x, id: out.jobId, job: x.job(out.jobId) };
  h.run = (command, ...args) => x.run([command, 'one', h.id, ...args]);
  /** The buyer looks into the chat until the seller has said this. */
  h.hears = async (text) => { let is; await x.goes(async () => { is = (await h.run('job-chat')).out; return all(is.messages.filter((m) => m.by === 'seller')).includes(text); }, `never heard: ${text}`); return is; };
  h.ends = async () => {
    const end = await h.run('end-session', '--reason', 'That is all, MARKER-END.');
    assert.equal(end.out.code, 'END_ASKED', JSON.stringify(end.out));
    await x.goes(() => h.job.status === 'delivered', 'it never delivered');
  };
  return h;
}
const nobodyRead = (x) => {
  const seen = JSON.stringify([x.j41.seen, [...x.j41.jobs.values()].map(({ files, ...job }) => job), x.j41.reviews ?? null]);
  assert.doesNotMatch(seen, /MARKER/);
  assert.doesNotMatch(x.lines.join('\n'), /MARKER/);
};

test('a whole hire: the order, a question, a file, the end, the work, sent back, done again, accepted', async (t) => {
  const h = await hired(t, 'Translate MARKER-ORDER.\n');
  const { x, job } = h;
  await h.hears('Answer to: Translate MARKER-ORDER.');

  const asked = h.run('job-chat', '--message-file', put(x, 'q', 'Which tone? MARKER-CHAT'), '--wait', '--request-id', 'q');
  await x.goes(() => x.model.asked('Which tone? MARKER-CHAT') === 1, 'the model never read the question');
  await x.program.poll();
  const { out: is } = await asked;
  assert.deepEqual([is.timedOut, is.state.isSellerAway], [false, false]);
  assert.match(is.sellerReply.content, /Answer to: [^]*MARKER-CHAT/);
  await h.run('job-chat', '--file', put(x, 'MARKER-NAME.txt', 'MARKER-FILE: use the short form.'));
  await x.goes(() => x.model.asked('MARKER-FILE') === 1, 'the model never read the file');

  await h.ends();
  const late = await h.run('job-chat', '--message', 'And the title? MARKER-LATE', '--wait');
  assert.deepEqual([late.out.state.isSellerAway, late.out.timedOut, late.out.sellerReply], [true, true, null], 'nobody waits for somebody who left');
  const into = path.join(x.root, 'work');
  const got = await h.run('artifacts', '--out', into);
  assert.deepEqual([got.out.code, got.out.sealed, got.out.noticeFile], ['ARTIFACTS_WRITTEN', true, 'notice.txt'], JSON.stringify(got.out));
  assert.match(fs.readFileSync(path.join(into, 'notice.txt'), 'utf8'), /MARKER/);

  assert.equal((await h.run('send-back', '--reason-file', put(x, 'why', 'Too short, MARKER-WHY.'))).out.code, 'SENT_BACK');
  await x.goes(() => job.deliveries === 2, 'it was never done again');
  const last = x.model.prompts.at(-1).messages.map((m) => m.content).join('\n');
  for (const word of ['MARKER-ORDER', 'MARKER-CHAT', 'MARKER-LATE', 'MARKER-WHY']) assert.ok(last.includes(word), `the second round knows of ${word}`);
  const done = await h.run('complete');
  assert.deepEqual([done.out.sealed, done.out.status, job.status], [true, 'completed', 'completed'], JSON.stringify(done.out));
  await x.goes(() => x.j41.attestations.length === 1, 'the seller never signed that all is deleted');
  assert.equal((await h.run('review', '--private-note-file', put(x, 'note', 'MARKER-NOTE: kind and fast.'))).out.code, 'NOTE_SENT');
  await x.goes(async () => { let has = false; for (const e of (await x.program.core.byJob(h.id).history({ after: 0, limit: 100 })).entries) has ||= e.kind === 'review_note' && e.text.includes('MARKER-NOTE'); return has; }, 'the seller never got the note');
  nobodyRead(x);
});

test('more money: the worker asks, the buyer agrees to what it wrote and pays, and it goes on', async (t) => {
  const h = await hired(t, 'Translate this.', { env: {
    J41_LLM_MODEL: 'gpt-4.1', J41_VRSC_USD_RATE: '0.0001', J41_VRSC_USD_RATE_AT: String(Date.now()), J41_VRSC_RATE_MAX_AGE_MS: '3600000', J41_BUDGET_SPEND_FRACTION: '0.5', J41_BUDGET_WARNING_PERCENT: '50',
  } });
  const { x, job } = h;
  x.model.tokens = 340; // the greeting, the order, one question: then they are gone
  await h.hears('Answer to: Translate this.');
  await h.run('job-chat', '--message', 'And this.');
  await x.goes(() => job.extensions.length === 1, 'it never asked');
  await h.run('job-chat', '--message', 'And the third.');
  const { out } = await h.run('inspect');
  const [ask] = out.state.asks;
  assert.deepEqual([ask.rowId, ask.code, Number(ask.amount) === Number(job.extensions[0].amount)], [job.extensions[0].id, null, true], JSON.stringify(out.state));
  assert.equal(x.model.asked('And the third.'), 0, 'no tokens, no answer');
  const paid = await h.run('extend', '--request', ask.rowId, '--pay');
  assert.deepEqual([paid.out.code, paid.out.sealed, job.extensions[0].status], ['EXTENDED', true, 'paid'], JSON.stringify(paid.out));
  await h.hears('And the third.');
  assert.equal(job.extensions.length, 1);
});

test('a dispute that ends in a rework which costs something: agreed to at the price that was written, paid, and done', async (t) => {
  const h = await hired(t, 'Translate this.');
  const { x, job } = h;
  await h.hears('Answer to: Translate this.');
  await h.ends();
  assert.equal((await h.run('dispute', '--reason', 'The end is missing, MARKER-WHY.')).out.code, 'DISPUTED');
  await x.program.poll();
  await answerDispute({ seller: x.program.seller, job: await x.program.client.getJob(h.id), action: 'rework', reworkCost: 0.25, words: 'I do it again, MARKER-ANSWER.' });
  const agreed = await h.run('rework-accept');
  assert.deepEqual([agreed.out.ok, agreed.out.sealed, job.status], [true, true, 'rework'], JSON.stringify(agreed.out));
  x.block();
  const paid = await h.run('pay-rework');
  assert.deepEqual([paid.out.ok, paid.out.sealed, job.reworkInvoice.status, new Set(x.broadcasts).size], [true, true, 'paid', 2], JSON.stringify(paid.out));
  await x.goes(() => job.deliveries === 2, 'the rework was never done');
  assert.match((await h.run('artifacts', '--out', path.join(x.root, 'work'))).out.text, /MARKER-WHY/);
  assert.equal((await h.run('complete')).out.status, 'completed');
  nobodyRead(x);
});
