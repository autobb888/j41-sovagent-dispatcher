'use strict';
/**
 * A whole sealed hire with the real worker as a program of its own, a made-up model and a buyer's program: from the order to the
 * attestation at the end. Junction41 is a stand-in, and it is searched for every word that was said.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { answerDispute } = require('../src/sealed-hires/disputes');
const { createWorkScene, printed, nap } = require('./helpers/sealed-work-scene');
const { BUYER, SELLER, signedBy } = require('./helpers/sealed-seller-scene');

const stateOf = (s, h) => s.program.seller.list().find((x) => x.jobId === h.job.id);
/** All files below a folder, with what is in them. */
function filesIn(folder) {
  return fs.readdirSync(folder, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));
}
/** The worker goes on while the test looks: what is gone by then holds nothing. */
const textOf = (file) => { try { return fs.readFileSync(file, 'latin1'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } };

test('a whole hire: the order, a question, a file, the work, sent back, done again, accepted, and nothing left', async (t) => {
  const s = await createWorkScene(t);
  const h = await s.works('Translate MARKER-ORDER.');
  await h.hears('Answer to: Translate MARKER-ORDER.');

  await h.buyer.say({ id: '1', kind: 'chat', text: 'Which tone? MARKER-CHAT' });
  await h.hears('Answer to: Which tone? MARKER-CHAT');
  const file = path.join(s.root, 'notes.txt');
  fs.writeFileSync(file, 'MARKER-FILE: use the short form.');
  await h.buyer.sendFiles({ id: 'f', files: [{ path: file, name: 'notes.txt', type: 'text/plain' }] });
  await s.goes(() => s.model.asked('MARKER-FILE'), 'the model never read the file');

  // What the worker has on its disk and in its environment, while it works.
  const [box] = s.boxes;
  assert.deepEqual(Object.keys(box.env).filter((k) => /URL|KEY|IDENTITY|SIGN|TOKEN|IADDR|NETWORK/.test(k)).sort(), ['J41_FALLBACK_TOKEN_BUDGET', 'J41_LLM_API_KEY', 'J41_LLM_BASE_URL']);
  const secrets = s.secrets(h);
  for (const name of [...filesIn(box.work), ...filesIn(box.way)]) {
    const is = textOf(name);
    for (const [at, secret] of secrets) assert.equal(is.includes(secret), false, `${path.basename(name)} holds ${at}`);
    assert.doesNotMatch(is, /verus_session|"wif"/i, name);
  }

  await h.ends();
  await s.goes(() => h.job.status === 'delivered', 'it never delivered');
  const [first] = await h.delivered();
  assert.match(first.text, /MARKER/);
  await s.goes(() => box.isEnded && s.program.seller.workingOn().length === 0, 'it stayed after its delivery');
  assert.deepEqual([stateOf(s, h).stage, stateOf(s, h).code], ['delivered', null]);

  await h.buyer.say({ id: 'no', kind: 'rejection_reason', text: 'Too short, MARKER-WHY.', about: { delivery: first.hash } });
  await s.asBuyer(h.job, 'reject-delivery');
  await s.goes(() => h.job.deliveries === 2, 'it was never done again');
  const second = (await h.delivered()).at(-1);
  assert.match(second.text, /Answer to: [\s\S]*MARKER-WHY/);
  const last = s.model.prompts.at(-1).messages.map((m) => m.content).join('\n');
  for (const word of ['MARKER-ORDER', 'MARKER-CHAT', 'MARKER-WHY']) assert.ok(last.includes(word), `the second round knows of ${word}`);
  await s.goes(() => s.boxes.length === 2 && s.boxes[1].isEnded);

  h.job.status = 'completed';
  await s.goes(() => stateOf(s, h).stage === 'over' && s.j41.attestations.length === 1);
  for (const name of ['worker', 'for-worker', 'to-send']) assert.equal(fs.existsSync(path.join(h.hire.dir, name)), false, name);
  const { by, jobId, usage, box: kind } = s.j41.attestations[0];
  assert.deepEqual([by, jobId, kind, usage.llmCalls], [SELLER, h.job.id, 'process', s.model.prompts.length]);
  assert.equal(h.job.usage.llmCalls, usage.llmCalls, 'and Junction41 counted the same, each call once');

  // Not a word of it at Junction41 or in the dispatcher's log.
  assert.equal(s.j41.seen.some((x) => /MARKER|short form|notes\.txt/.test(x)), false);
  assert.doesNotMatch(s.lines.join('\n'), /MARKER|short form|notes\.txt/);
  const texts = await h.texts();
  assert.equal(texts.length, new Set(texts).size, `nothing was said twice: ${texts.join(' / ')}`);
});

test('a program of the seller\'s own does the work instead of a model: the same way, also when the work comes back', async (t) => {
  const asked = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const is = JSON.parse(body);
    asked.push(is);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(is.event === 'job_started' ? { message: 'Hello from the program.', sessionId: 's1' } : { message: `Done: ${is.message?.content ?? is.event}` }));
  });
  await new Promise((go) => { server.listen(0, '127.0.0.1', go); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const s = await createWorkScene(t, { env: { J41_EXECUTOR: 'webhook', J41_EXECUTOR_URL: `http://127.0.0.1:${server.address().port}/`, J41_EXECUTOR_AUTH: 'Bearer of-the-program' } });
  const h = await s.works('Translate this.');
  await h.hears('Hello from the program.');
  await h.hears('Done: Translate this.');
  await h.ends();
  await s.goes(() => h.job.status === 'delivered');
  const [first] = await h.delivered();
  await h.buyer.say({ id: 'no', kind: 'rejection_reason', text: 'Too short.', about: { delivery: first.hash } });
  await s.asBuyer(h.job, 'reject-delivery');
  await s.goes(() => h.job.deliveries === 2, 'it was never done again');
  assert.match((await h.delivered()).at(-1).text, /Too short\./);
  assert.equal(asked.filter((x) => x.message?.content === 'Translate this.').length, 1);
  assert.equal(JSON.stringify(asked).includes(SELLER), false, 'who the seller is isn\'t known to the worker');
  assert.doesNotMatch(s.lines.join('\n'), /Too short|Translate|of-the-program/);
});

test('the greeting, an answer and a remark: what the model is told about a message, and what it isn\'t', async (t) => {
  const s = await createWorkScene(t);
  const h = await s.works('Translate this.', {});
  await h.hears('Answer to: Translate this.');
  await h.buyer.say({ id: '1', kind: 'chat', text: 'One more.' });
  await h.hears('One more.');
  assert.match(s.model.prompts[0].messages[0].content, /You translate what you are given/);
  assert.equal(s.model.prompts.some((p) => p.messages.some((m) => /iG7ZSCg9kuVmTwhCG249vVzt1YyNkM4qqW|j41\.example/.test(m.content))), false);
});

test('SovGuard isn\'t sure about the order and about a message: the model is told to be careful, beside the words and not in the buyer\'s name', async (t) => {
  const s = await createWorkScene(t, { sellerLooks: async () => ({ result: 'flagged', code: 'suspicious' }) });
  const h = await s.works('Translate this.');
  await h.hears('Answer to: Translate this.');
  await h.buyer.say({ id: '1', kind: 'chat', text: 'One more.' });
  await h.hears('One more.');
  assert.match(s.model.prompts[0].messages[0].content, /is not sure that the text of this job is harmless/);
  assert.match(s.model.prompts.find((p) => p.asked.includes('One more.')).asked, /^\(A remark of the program, not of the buyer\. .*not sure that this message is harmless/);
});

test('more money: the worker asks when its tokens are nearly gone, and goes on when it is paid', async (t) => {
  const s = await createWorkScene(t, { env: {
    J41_LLM_MODEL: 'gpt-4.1', J41_VRSC_USD_RATE: '0.0001', J41_VRSC_USD_RATE_AT: String(Date.now()), J41_VRSC_RATE_MAX_AGE_MS: '3600000', J41_BUDGET_SPEND_FRACTION: '0.5', J41_BUDGET_WARNING_PERCENT: '50',
  } });
  s.model.tokens = 340; // the greeting, the order, one question: then they are gone
  const h = await s.works('Translate this.');
  await h.hears('Answer to: Translate this.');
  await h.buyer.say({ id: '1', kind: 'chat', text: 'And this.' });
  await s.goes(() => h.job.extensions.length === 1, 'it never asked');
  await h.buyer.say({ id: '2', kind: 'chat', text: 'And the third.' });
  await nap(500);
  assert.equal(s.model.asked('And the third.'), 0, 'no tokens, no answer');
  h.job.extensions[0].status = 'approved';
  s.j41.pay(h.job.id, h.job.extensions[0]);
  await h.hears('And the third.');
  assert.equal(h.job.extensions.length, 1);
});

test('the offer says for how many tokens its price is: that many are there, and more is asked for at the same price for each', async (t) => {
  const s = await createWorkScene(t, { terms: { tokens: 1000, agentMarkup: 10 } }); // a model without a price, and no rate of a coin
  s.model.tokens = 340;
  const h = await s.works('Translate this.');
  await h.hears('Answer to: Translate this.');
  await h.buyer.say({ id: '1', kind: 'chat', text: 'And this.' });
  await s.goes(() => h.job.extensions.length === 1, 'it never asked');
  const [{ amount, estimatedTokens }] = h.job.extensions;
  assert.ok(estimatedTokens >= 500 && estimatedTokens <= 1000, String(estimatedTokens));
  assert.ok(Math.abs(Number(amount) - 1.1 * Number(h.job.amount) * estimatedTokens / 1000) < 1e-5, `${amount} for ${estimatedTokens}`);
});

test('three hires at once, each with a worker of its own, and none hears of another', async (t) => {
  const s = await createWorkScene(t);
  const words = ['ALPHA', 'BRAVO', 'CHARLIE'];
  const hires = [];
  for (const word of words) hires.push(await s.works(`Translate ${word}.`));
  for (const [i, h] of hires.entries()) await h.hears(`Answer to: Translate ${words[i]}.`);
  assert.equal(s.program.seller.workingOn().length, 3);
  for (const [i, h] of hires.entries()) {
    const others = words.filter((w) => w !== words[i]);
    for (const file of filesIn(h.hire.dir)) for (const word of others) assert.equal(textOf(file).includes(word), false, `${word} in ${path.basename(file)}`);
    assert.equal((await h.texts()).some((x) => others.some((w) => x.includes(w))), false);
    assert.equal(s.model.prompts.some((p) => p.messages.filter((m) => words.some((w) => m.content.includes(w))).some((m) => m.content.includes(words[i])) && p.messages.some((m) => others.some((w) => m.content.includes(w)))), false);
  }
  await hires[1].ends();
  await s.goes(() => hires[1].job.status === 'delivered' && s.program.seller.workingOn().length === 2);
  assert.deepEqual([hires[0].job.status, hires[2].job.status], ['in_progress', 'in_progress']);
});

test('the dispatcher stops and starts again in the middle: the hire goes on, and nothing is done or said twice', async (t) => {
  const s = await createWorkScene(t);
  const h = await s.works('Translate this.');
  await h.hears('Answer to: Translate this.');
  s.model.hold = 'Slowly';
  await h.buyer.say({ id: '1', kind: 'chat', text: 'Slowly, please.' });
  await s.goes(() => s.model.asked('Slowly') === 1);
  setTimeout(() => { s.model.hold = null; }, 300);
  await s.restart();
  assert.equal(s.boxes[0].isEnded, true, 'its worker is gone when the dispatcher is');
  await h.buyer.say({ id: '2', kind: 'chat', text: 'While it was away.' });
  await h.hears('While it was away.');
  await h.hears('Slowly, please.');
  assert.deepEqual([s.model.asked('Slowly'), s.model.asked('Translate this.'), s.boxes.length], [1, 1, 2]);
  const texts = await h.texts();
  assert.equal(texts.length, new Set(texts).size, texts.join(' / '));
  await h.ends();
  await s.goes(() => h.job.status === 'delivered');
  assert.equal((await h.delivered()).length, 1);
});

test('stop with --finish: it delivers what there is, and then the program ends', async (t) => {
  const s = await createWorkScene(t);
  const h = await s.works('Translate this.');
  await h.hears('Answer to: Translate this.');
  let waited = 0;
  await s.program.loop.stop();
  await s.program.seller.stop({ isFinish: true, onWait: () => { waited += 1; } });
  assert.deepEqual([h.job.status, s.boxes[0].isEnded, waited > 0], ['delivered', true, true]);
  assert.match((await h.delivered())[0].text, /Answer to: Translate this\./);
});

test('paused at Junction41: the worker rests, and an answer comes when the hire goes on', async (t) => {
  const s = await createWorkScene(t);
  const h = await s.works('Translate this.');
  await h.hears('Answer to: Translate this.');
  h.job.status = 'paused';
  await s.goes(() => /Received: paused/.test(printed(h.work)));
  h.job.status = 'in_progress';
  await s.goes(() => /Received: resumed/.test(printed(h.work)));
  await h.buyer.say({ id: '1', kind: 'chat', text: 'Go on.' });
  await h.hears('Go on.');
});

test('cancelled while the model thinks: the worker ends, and what it had is deleted', async (t) => {
  const s = await createWorkScene(t);
  const h = await s.works('Translate this.');
  await h.hears('Answer to: Translate this.');
  s.model.hold = 'Never';
  await h.buyer.say({ id: '1', kind: 'chat', text: 'Never mind.' });
  await s.goes(() => s.model.asked('Never') === 1);
  h.job.status = 'cancelled';
  await s.goes(() => stateOf(s, h).stage === 'over', 'it never ended', 25_000);
  assert.deepEqual([s.boxes[0].isEnded, fs.existsSync(h.work), s.j41.attestations.length], [true, false, 1]);
  s.model.hold = null;
});

test('a dispute that ends in a rework: done once more, and at the limit of the terms the buyer is told so and a person hears of it', async (t) => {
  const s = await createWorkScene(t, { terms: { disputePolicy: { maxReworkCycles: 1, reworkBudgetPercent: 50 } } });
  const h = await s.works('Translate this.');
  await h.hears('Answer to: Translate this.');
  await h.ends();
  await s.goes(() => h.job.status === 'delivered');
  const again = async (why) => {
    s.j41.dispute(h.job.id, BUYER, 'signed');
    await h.buyer.say({ id: why.replace(/ /g, '-'), kind: 'dispute_reason', text: why });
    await s.program.poll();
    await answerDispute({ seller: s.program.seller, job: await s.program.client.getJob(h.job.id), action: 'rework', reworkCost: 0, words: 'I do it again.' });
    const ts = Math.floor(Date.now() / 1000);
    await s.asBuyer(h.job, 'dispute/rework-accept', { timestamp: ts, signature: signedBy(BUYER, `J41-REWORK-ACCEPT|Job:${h.buyer.ref}|Ts:${ts}`) });
  };
  await again('The end is missing.');
  await s.goes(() => h.job.deliveries === 2, 'the rework was never done');
  assert.match((await h.delivered()).at(-1).text, /The end is missing\./);
  await again('Now the beginning is missing.');
  await h.hears('my published dispute policy allows 1');
  await s.goes(() => s.lines.some((l) => l.includes('more reworks than the terms allow')));
  assert.deepEqual([h.job.deliveries, s.model.asked('Now the beginning')], [2, 0]);
});
