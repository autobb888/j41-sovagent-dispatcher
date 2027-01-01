'use strict';
/** What the buyer's commands say to a person and give to a program (buyer-commands.js), over whole hires; and where the seller's files land. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createBuyerCommands, orderLines } = require('../src/sealed-hires/buyer-commands');
const { createSealedCommands } = require('../src/sealed-hires/commands');
const { answerDispute } = require('../src/sealed-hires/disputes');
const { nameOf, saveFiles } = require('../src/sealed-hires/save-files');
const { createBuyerScene } = require('./helpers/sealed-buyer-scene');

/** The commands over a scene. `s.lines` is what a person reads. */
function commandsOf(s, { json = false, warnings = null } = {}) {
  s.said = [];
  s.commands = createBuyerCommands({
    buyer: s.me, agentId: 'one', warnings, say: (line) => { if (!json) s.said.push(line); }, now: () => s.clock.at, sleep: async (ms) => { s.clock.at += ms; await s.onSleep?.(); },
  });
  return s.commands;
}
async function hired(t, o = {}) {
  const s = await createBuyerScene(t, o);
  const h = await s.hires();
  commandsOf(s);
  return { s, ...h };
}
const put = (s, name, text) => { const file = path.join(s.root, name); fs.writeFileSync(file, text); return file; };

test('before the order: one line about who can read it', () => {
  const say = (o) => orderLines({ sovguard: { toBuyer: null, toSeller: null }, ...o }).join('\n');
  assert.match(say({ isSealed: false }), /Who reads it: Junction41 can read this hire/);
  assert.match(say({ isSealed: true }), /No server of Junction41 can read this hire[^]*either side can show single messages/i);
  assert.match(say({ isSealed: true, sovguard: { toBuyer: null, toSeller: 'j41' } }), /SovGuard reads what comes in to the seller/);
  assert.match(say({ isSealed: true, sovguard: { toBuyer: 'j41', toSeller: 'j41' } }), /reads what comes in to both\./);
  assert.match(say({ isSealed: true, sovguard: { toBuyer: 'j41', toSeller: null, mine: 'j41', theirs: 'own' } }), /Junction41's SovGuard reads what comes in to the buyer\. .*The seller's own SovGuard reads what you send\./);
  assert.match(say({ isSealed: true, sovguard: { toBuyer: null, toSeller: null, mine: 'own', theirs: 'off' } }), /No server of Junction41 can read this hire\. If the other side uses the website, .*\. Your own SovGuard reads what comes in to you\./);
  assert.match(say({ isSealed: true, isSovguardOther: true }), /listing says something else about SovGuard than the key that they signed\. The key counts/);
  assert.doesNotMatch(say({ isSealed: true }), /sovguard off|listing says yes/);
  assert.match(say({ isSealed: true, isListedOnly: true }), /Your listing says yes to SovGuard\. That is for what buyers send you, so nobody checks what the seller sends you\. To have it checked: j41-dispatcher account sovguard <account> junction41/);
  assert.match(say({ isSealed: true, sovguard: { toBuyer: 'j41', toSeller: null, mine: 'j41' }, isFirstByAccount: true }), /because your account says so on its VerusID: Junction41's server checks it, and can read it then\. Not wanted: j41-dispatcher account sovguard <account> none/);
});

test('the answer to a dispute is told as the seller\'s only where they signed it', async (t) => {
  const { s, hire, job } = await hired(t);
  await s.worker.desk.deliver({ text: 'Here it is.' });
  await s.me.openDispute(hire, 'Half of it is missing.');
  await s.program.poll();
  await answerDispute({ seller: s.program.seller, job: await s.program.core.junction41().job(job.id), words: 'You are right.', action: 'refund', refundPercent: 40 });
  await s.commands.state(hire);
  assert.match(s.said.join('\n'), /The seller's answer to your dispute: 40 % of the money back\./);
  s.said.length = 0;
  job.dispute.refund_percent = 10;
  await s.commands.state(hire);
  assert.match(s.said.join('\n'), /isn't what the seller wrote to you[^]*What Junction41 shows as their answer: 10 % of the money back\./);
  assert.doesNotMatch(s.said.join('\n'), /The seller's answer to your dispute/);
});

test('job-chat: what is noted about the seller, and a program is told where that isn\'t known', async (t) => {
  const { s, hire } = await hired(t);
  const { createWarnings } = require('../src/warning-mark');
  const noted = [{ kind: 'stopped', text: 'Stopped by Junction41' }];
  for (const [answer, fields, isSaid] of [[async () => { throw new Error('away'); }, [null, true], false], [async () => [], [null, undefined], false], [async ([account]) => [{ account, warning: noted }], [noted, undefined], true]]) {
    const { warning, warningUnknown } = await commandsOf(s, { warnings: createWarnings({ client: () => ({ getWarnings: answer }) }) }).chat(hire, {});
    assert.deepEqual([warning, warningUnknown, s.said.includes('The seller: [!] Warning: Stopped by Junction41')], [...fields, isSaid]);
  }
});

test('job-chat with a sovagent that somebody runs for its owner: who runs it can read it too, and what is noted about them', async (t) => {
  const { s, hire, job } = await hired(t);
  const { state } = await s.commands.chat(hire, {});
  assert.ok(s.said.some((l) => /^Who reads this hire: No server of Junction41 can read this hire\. If the other side uses the website, [^.]*\.$/.test(l)) && !('runBy' in state), s.said.join('\n'));
  s.said.length = 0;
  job.runBy = { host: 'iHost', hostName: 'cloud@', owner: 'iOwner', ownerName: 'ann@', warning: [{ kind: 'not_passed_on', text: 'Kept what was the owner\'s' }], ownerWarning: null };
  const is = await s.commands.chat(hire, {});
  assert.match(s.said[0], /^Who reads this hire: No server of Junction41 can read this hire\. cloud@ runs this sovagent for ann@ and can read everything in this hire\./);
  assert.match(s.said[1], /cloud@.*\[!\] Warning: Kept what was the owner's/);
  assert.equal(is.state.runBy.host, 'iHost');
});

test('job-chat before the hire is paid: the words go, the file waits here and goes by itself after that', async (t) => {
  const { s, hire, job } = await hired(t);
  job.status = 'accepted';
  const file = put(s, 'plan.txt', 'the plan');
  const is = await s.commands.chat(hire, { text: 'The plan comes with this.', files: [{ path: file, name: 'plan.txt', type: 'text/plain' }] });
  assert.deepEqual([is.code, is.filesWait, is.messages.map((m) => m.text)], ['JOB_CHAT', 'HIRE_NOT_PAID', ['The plan comes with this.']]);
  assert.match(s.said.join('\n'), /The files wait here\. Files go once the hire is paid[^]*Pay: j41-dispatcher pay one /);
  job.status = 'in_progress';
  assert.equal((await hire.push()).code, null);
  assert.deepEqual([...job.files.values()].map((f) => f.complete), [true]);
});

test('job-chat: it sends once, waits for the answer, shows what is new and saves the seller\'s files', async (t) => {
  const { s, hire } = await hired(t);
  const question = put(s, 'question.txt', 'a file of the buyer');
  s.onSleep = async () => {
    s.onSleep = null;
    await s.program.poll();
    await s.worker.desk.sendFiles({ id: 'f1', files: [{ path: put(s, 'plan.txt', 'the plan'), name: 'a plan?.txt', type: 'text/plain' }] });
    await s.worker.desk.answer({ id: 'a1', text: 'Friday.\x1b[2J' });
  };
  const send = { text: 'When?', files: [{ path: question, name: 'question.txt' }], requestId: 'q-1' };
  const out = path.join(s.root, 'out');
  const is = await s.commands.chat(hire, { ...send, wait: true, out });
  assert.deepEqual([is.code, is.sealed, is.status, is.timedOut, is.sent.no > 0, is.sellerReply.content], ['JOB_CHAT', true, 'in_progress', false, true, 'Friday.\x1b[2J']);
  assert.deepEqual(is.messages.filter((m) => m.kind === 'chat').map((m) => [m.by, m.text]).at(-1), ['seller', 'Friday.\x1b[2J']);
  assert.deepEqual(fs.readdirSync(out), ['a plan_.txt']);
  assert.equal(fs.readFileSync(is.saved[0].path, 'utf8'), 'the plan');
  assert.doesNotMatch(s.said.join('\n'), /\x1b/); // eslint-disable-line no-control-regex
  assert.match(s.said.join('\n'), /the seller: chat ──\n│ Friday/);
  assert.match(s.said.join('\n'), /the seller: file ──\n {3}file: a plan/, 'a file without words shows none');
  const last = is.next;
  assert.equal((await s.commands.chat(hire, send)).sent.no, is.sent.no, 'the same request again sends nothing');
  assert.deepEqual((await s.commands.chat(hire, { after: last })).messages, []);
  assert.equal(s.worker.texts().filter((x) => x === 'When?').length, 1);
  assert.doesNotMatch(JSON.stringify(is), /"key"|fileKey/);
});

test('job-chat --wait with no answer says so; and a Junction41 that takes nothing: the message waits here', async (t) => {
  const { s, hire } = await hired(t);
  const is = await s.commands.chat(hire, { text: 'Hello?', wait: true });
  assert.deepEqual([is.timedOut, is.messages.at(-1).text], [true, 'Hello?']);
  s.j41.lie.answer = ({ method, path: p }) => (method === 'POST' && p.endsWith('/frames') ? { status: 503, code: 'DOWN' } : null);
  await assert.rejects(s.commands.chat(hire, { text: 'Still there?', requestId: 'q-2' }), (e) => e.code === 'HIRE_NOT_SENT_YET');
  s.j41.lie.answer = null;
  s.pass(120_000);
  await s.commands.chat(hire, { text: 'Still there?', requestId: 'q-2' });
  await s.program.poll();
  assert.deepEqual(s.worker.texts().filter((x) => x === 'Still there?'), ['Still there?']);
});

test('while the seller works again it is said until when, and after that how to complain anew', async (t) => {
  const { s, hire, job } = await hired(t);
  Object.assign(job, { status: 'rework', dispute: { by: job.buyer, action: 'rework', rework_cost: 0, rework_accepted: true, dispute_cycle: 1, deadline_owner: 'seller', deadline_at: new Date(s.clock.at + 3_600_000).toISOString() } });
  const until = job.dispute.deadline_at;
  assert.equal((await s.commands.chat(hire, {})).state.disputeFrom, until);
  assert.ok(s.said.some((line) => line === `The seller does the work again, and has until ${until.slice(0, 16).replace('T', ' ')} UTC for it. If it isn't there then, you can complain anew.`), s.said.join('\n'));
  s.pass(3_600_000);
  await s.commands.chat(hire, {});
  assert.ok(s.said.some((line) => line.endsWith(`You can complain anew: j41-dispatcher dispute one ${job.id} --reason "..."`)), s.said.join('\n'));
});

test('after a delivery nobody answers: that is said, nobody waits for it, and what was written is read once the work is sent back', async (t) => {
  const { s, hire, job } = await hired(t);
  await s.worker.desk.deliver({ text: 'Here it is.' });
  const since = s.clock.at;
  job.reviewWindowExpiresAt = new Date(since + 3_600_000).toISOString();
  const is = await s.commands.chat(hire, { text: 'And the title?', wait: true });
  assert.equal(is.state.reviewUntil, job.reviewWindowExpiresAt);
  assert.ok(s.said.some((line) => line.startsWith(`Until ${job.reviewWindowExpiresAt.slice(0, 16).replace('T', ' ')} UTC you can send the work back or open a dispute.`)), s.said.join('\n'));
  assert.deepEqual([is.state.isSellerAway, is.timedOut, is.sent.no > 0, s.clock.at - since], [true, true, true, 0]);
  assert.match(s.said.join('\n'), /Nobody answers in the chat now[^]*send-back one/);
  s.said.length = 0;
  await s.commands.sendBack(hire, 'The title is missing.');
  assert.equal((await s.commands.chat(hire, {})).state.isSellerAway, false);
  assert.doesNotMatch(s.said.join('\n'), /Nobody answers/);
});

test('artifacts, send-back, complete and the private note', async (t) => {
  const { s, hire, job } = await hired(t);
  const into = path.join(s.root, 'work');
  await assert.rejects(s.commands.artifacts(hire, { out: into }), { code: 'DELIVERY_NONE' });
  await s.worker.desk.deliver({ text: 'Here it is.', files: [{ path: put(s, 'r.txt', 'one'), name: 'vertaling.txt', type: 'text/plain' }] });
  const one = await s.commands.artifacts(hire, { out: into });
  assert.deepEqual([one.code, one.text, one.files.map((f) => [f.name, fs.readFileSync(f.path, 'utf8')])], ['ARTIFACTS_WRITTEN', 'Here it is.', [['vertaling.txt', 'one'], ['notice.txt', 'Here it is.']]]);
  await s.commands.artifacts(hire, { out: into });
  assert.deepEqual(fs.readdirSync(into).sort(), ['notice.txt', 'vertaling.txt'], 'the same file again is the same file');
  assert.deepEqual(one.files.map((f) => f.sha256), ['one', 'Here it is.'].map((x) => createHash('sha256').update(x).digest('hex')));
  await s.commands.sendBack(hire, 'The last page is missing.');
  await s.program.poll();
  assert.ok(s.worker.steps().length > 0);
  await s.worker.desk.deliver({ text: 'With the last page.', files: [{ path: put(s, 'r2.txt', 'two'), name: 'vertaling.txt', type: 'text/plain' }] });
  await s.commands.artifacts(hire, { out: into });
  assert.equal(fs.readFileSync(path.join(into, 'vertaling.txt'), 'utf8'), 'one', 'a file that is there stays');
  assert.equal(fs.readdirSync(into).length, 4);
  assert.equal((await s.commands.accept(hire)).code, 'COMPLETED');
  assert.equal(job.status, 'completed');
  await assert.rejects(s.commands.note(hire, 'x'.repeat(501)), { code: 'HIRE_NOTE_LONG' });
  assert.equal((await s.commands.note(hire, 'Kind and fast.')).code, 'NOTE_SENT');
  await assert.rejects(s.commands.note(hire, 'And another.'));
  assert.ok(!s.j41.seen.join('\n').includes('Kind and fast'));
  assert.equal(s.j41.reviews?.length ?? 0, 0, 'nothing public goes with it');
});

test('the running dispatcher fetches the files of a delivery, sealed: they are there also when Junction41 has deleted them', async (t) => {
  const { s, hire, job } = await hired(t);
  await s.worker.desk.deliver({ text: 'Here.', files: [{ path: put(s, 'a', 'MARKER the work'), name: 'a.txt', type: 'text/plain' }] });
  const now = async () => s.me.goOn({ ...await s.me.view(hire), jobHash: hire.ref });
  const looked = [];
  s.sovguard.readsIn = () => { looked.push(1); return { toBuyer: null, toSeller: null, mine: 'off' }; };
  await now();
  const down = path.join(hire.dir, 'down');
  const [stored] = fs.readdirSync(down);
  assert.match(stored, /^[0-9a-f]{32}$/);
  assert.ok(!fs.readFileSync(path.join(down, stored)).includes('MARKER'), 'as it came');
  assert.match(s.lines.join('\n'), /the files of the delivery are here, sealed as they came\. Open them: j41-dispatcher artifacts/);
  const loads = () => s.j41.hits.filter((r) => r.method === 'GET' && r.path.endsWith(stored)).length;
  await now();
  assert.equal(loads(), 1, 'once');
  await s.commands.accept(hire);
  job.files.clear();
  const out = path.join(s.root, 'later');
  assert.deepEqual((await s.commands.artifacts(hire, { out })).files.map((f) => f.name), ['a.txt', 'notice.txt']);
  assert.equal(fs.readFileSync(path.join(out, 'a.txt'), 'utf8'), 'MARKER the work');
  await now();
  assert.deepEqual([loads(), fs.readdirSync(down)], [1, []], 'what was handed on isn\'t fetched again');
});

test('a file that can\'t be had doesn\'t hold up the others, and is said', async (t) => {
  const { s, hire } = await hired(t);
  await s.worker.desk.deliver({ text: 'Two.', files: [{ path: put(s, 'a', 'aaa'), name: 'a.txt', type: 'text/plain' }, { path: put(s, 'b', 'bbb'), name: 'b.txt', type: 'text/plain' }] });
  const { files } = await s.me.delivery(hire, await s.me.view(hire));
  s.j41.lie.bytes = (all, { stored }) => (stored === files[0].stored ? Buffer.alloc(all.length, 7) : all);
  const out = path.join(s.root, 'two');
  await assert.rejects(s.commands.artifacts(hire, { out }), (e) => /^[A-Z_]+$/.test(e.code));
  assert.deepEqual(fs.readdirSync(out).filter((f) => f.endsWith('.txt')).sort(), ['b.txt', 'notice.txt']);
  assert.match(s.said.join('\n'), /⚠️ {2}a\.txt: /);
});

test('a name that the other side made up is a plain name in the folder, or none', () => {
  const stored = 'ab'.repeat(16);
  assert.deepEqual(['../../etc/passwd', '.bashrc', '', '…', 'a\nb.txt', 'Übersicht 2.pdf', 'x\u202Etxt.exe', '-rf', 'CON. '].map((n) => nameOf(n, stored)),
    ['etc_passwd', 'bashrc', stored, stored, 'a_b.txt', 'Übersicht 2.pdf', 'x_txt.exe', 'rf', 'CON']);
  assert.ok(nameOf(`${'n'.repeat(400)}.pdf`, stored).length <= 120);
});

test('on a disk where a file has only one name it is copied, and never takes the place of another one', async (t) => {
  const { s, hire } = await hired(t);
  await s.worker.desk.deliver({ text: 'x', files: [{ path: put(s, 'a', 'aaa'), name: 'a.txt', type: 'text/plain' }] });
  const { files } = await s.me.delivery(hire, await s.me.view(hire));
  const out = path.join(s.root, 'fat');
  fs.mkdirSync(out);
  t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' }); });
  const [first] = await saveFiles(hire, files, out);
  assert.deepEqual([path.basename(first.path), fs.readFileSync(first.path, 'utf8'), fs.readdirSync(out)], ['a.txt', 'aaa', ['a.txt']]);
  fs.writeFileSync(first.path, 'mine');
  const [second] = await saveFiles(hire, files, out);
  assert.deepEqual([fs.readFileSync(first.path, 'utf8'), fs.readFileSync(second.path, 'utf8')], ['mine', 'aaa']);
});

test('a link that stands in the folder isn\'t followed', async (t) => {
  const { s, hire } = await hired(t);
  await s.worker.desk.deliver({ text: 'x', files: [{ path: put(s, 'a', 'aaa'), name: 'a.txt', type: 'text/plain' }] });
  const { files } = await s.me.delivery(hire, await s.me.view(hire));
  const out = path.join(s.root, 'links');
  fs.mkdirSync(out);
  for (const text of ['mine', 'aaa']) { // also where it has the very same in it now
    const mine = put(s, 'mine', text);
    fs.symlinkSync(mine, path.join(out, 'a.txt'));
    const [saved] = await saveFiles(hire, files, out);
    assert.equal(fs.readFileSync(mine, 'utf8'), text);
    assert.match(path.basename(saved.path), /^[0-9a-f]{8}-a\.txt$/);
    fs.rmSync(path.join(out, 'a.txt'));
  }
});

test('a step that Junction41 hasn\'t taken yet isn\'t said to be done, and the same command again goes on', async (t) => {
  const { s, hire, job } = await hired(t);
  await s.worker.desk.deliver({ text: 'Here.' });
  s.j41.lie.answer = ({ method, path: p }) => (method === 'POST' && p.endsWith('/complete') ? { status: 503, code: 'DOWN' } : null);
  await assert.rejects(s.commands.accept(hire), (e) => e.code === 'HIRE_STEP_LATER' && e.why === 'DOWN');
  s.j41.lie.answer = null;
  s.pass(300_000);
  assert.equal((await s.commands.accept(hire)).code, 'COMPLETED');
  assert.equal(job.status, 'completed');
});

test('a dispute: opened, answered, and what the seller asks for is shown', async (t) => {
  const { s, hire, job } = await hired(t);
  await s.commands.dispute(hire, 'It is in German.');
  assert.match(s.said.at(-1), new RegExp(`^ *If the seller never answers, it can stay open\\. You can take it back until they have answered\\. After that this job can't be disputed again: j41-dispatcher dispute-withdraw one ${hire.jobId}$`));
  assert.ok(!s.said.join('\n').includes('German'));
  await s.program.poll();
  await answerDispute({ seller: s.program.seller, job: await s.program.core.junction41().job(job.id), words: 'You are right.', action: 'refund', refundPercent: 60 });
  s.said.length = 0;
  const is = await s.commands.chat(hire, {});
  assert.deepEqual([is.state.dispute.action, is.state.dispute.refundPercent, is.state.dispute.code], ['refund', 60, null]);
  assert.match(s.said.join('\n'), /answer to your dispute: 60 % of the money back/);
});

test('without the keys of the hire: the steps that need no words go, and the others say why not', async (t) => {
  const { s, hire, job } = await hired(t);
  await s.worker.desk.deliver({ text: 'Here.' });
  fs.rmSync(path.join(s.root, 'buyer', 'sealed-hires', hire.ref), { recursive: true });
  s.me = s.makeBuyer();
  const commands = commandsOf(s);
  await assert.rejects(s.me.find(job.id, await s.client.getJob(job.id)), { code: 'HIRE_FOLDER_NONE' });
  const is = await commands.withoutKeys('dispute', job.id);
  assert.deepEqual([is.code, is.isWordless, job.status], ['DISPUTED', true, 'disputed']);
  await commands.withoutKeys('withdraw', job.id);
  assert.equal(job.status, 'resolved_rejected');
});

test('sealed keys-lost: only when a person says so, only for a hire that was bought here, and the seller hears it', async (t) => {
  const { s, hire, job } = await hired(t);
  const out = [];
  let answer = false;
  const run = createSealedCommands({
    sendCommand: async () => { throw new Error('not running'); }, agentIds: () => ['one'], askYes: async () => answer, out: (line) => out.push(line),
    partsOf: () => ({ agentInfo: { id: 'one' }, sovguard: s.sovguard, sealed: s.buyer, buyer: s.me, seller: { me: s.buyer.me }, announcer: { state: () => ({ isAnnounced: false, code: null }) } }),
  });
  const told = () => job.entries.filter((e) => e.event === 'keys_lost').length;
  fs.rmSync(path.join(s.root, 'buyer', 'sealed-hires', hire.ref), { recursive: true });
  await assert.rejects(run('keys-lost', { id: job.id }), { code: 'HIRE_VALUE' });
  await run('keys-lost', { id: job.id, agent: 'one' });
  assert.deepEqual([out.at(-1), told()], ['Nothing was sent.', 0]);
  answer = true;
  await run('keys-lost', { id: job.id, agent: 'one' });
  assert.equal(told(), 1);
  job.buyer = job.seller;
  await assert.rejects(run('keys-lost', { id: job.id, agent: 'one' }), { code: 'HIRE_UNKNOWN' });
});

test('sealed reject: a buyer says no to more money, and nothing is approved', async (t) => {
  const { s, hire, job } = await hired(t);
  await s.worker.desk.askMore({ id: 'more', amount: 0.5, why: 'It is longer.' });
  const out = [];
  const run = createSealedCommands({
    sendCommand: async () => { throw new Error('not running'); }, agentIds: () => ['one'], askYes: async () => true, out: (line) => out.push(line),
    partsOf: () => ({ agentInfo: { id: 'one' }, sovguard: s.sovguard, sealed: s.buyer, buyer: s.me, seller: { me: s.buyer.me }, announcer: { state: () => ({ isAnnounced: false, code: null }) } }),
  });
  s.said.length = 0;
  await s.commands.chat(hire, {});
  // As the docs show it: each command is a line of its own, so whoever copies the line has the command and nothing else.
  assert.deepEqual(s.said.join('\n').split('\n').filter((l) => l.includes(job.extensions[0].id)), [
    `The seller asks for 0.5 VRSCTEST more. Agree and pay: j41-dispatcher extend one ${hire.jobId} --request ${job.extensions[0].id}`, `No: j41-dispatcher sealed reject ${hire.jobId} ${job.extensions[0].id} --agent one`,
  ]);
  await run('reject', { id: hire.jobId, row: job.extensions[0].id });
  assert.equal(job.extensions[0].status, 'rejected');
  assert.match(out.at(-1), /^Rejected/);
  await assert.rejects(run('approve', { id: hire.jobId, row: job.extensions[0].id }), { code: 'HIRE_ASK_NONE' });
});

test('sealed show and list: the buyer reads their hire and gets its files; the seller\'s words move no cursor', async (t) => {
  const { s, hire } = await hired(t);
  await s.worker.desk.deliver({ text: 'Here it is.\x1b]0;x\x07', files: [{ path: put(s, 'r', 'one'), name: 'vertaling.txt', type: 'text/plain' }] });
  const out = [];
  const run = createSealedCommands({
    sendCommand: async () => { throw new Error('not running'); }, agentIds: () => ['one'], askYes: async () => true, out: (line) => out.push(line),
    partsOf: () => ({ agentInfo: { id: 'one' }, sovguard: s.sovguard, sealed: s.buyer, buyer: s.me, seller: { me: s.buyer.me }, announcer: { state: () => ({ isAnnounced: false, code: null }) } }),
  });
  await run('list', {});
  assert.match(out.join('\n'), new RegExp(`Bought from here \\(1\\):\\n {2}${hire.jobId} {2}buyer=one`));
  out.length = 0;
  const files = path.join(s.root, 'shown');
  await run('show', { id: hire.jobId, files });
  const text = out.join('\n');
  assert.match(text, /ordered from i\w+[^]*── the order ──\n│ Translate this into Dutch\.[^]*the seller: delivery ──\n│ Here it is\.[^]*Saved .*vertaling\.txt/);
  assert.doesNotMatch(text, /[\x00-\x09\x0b-\x1f\x7f]/); // eslint-disable-line no-control-regex
  assert.equal(fs.readFileSync(path.join(files, 'vertaling.txt'), 'utf8'), 'one');
  out.length = 0;
  await run('show', { id: hire.jobId, json: true });
  const is = JSON.parse(out.join('\n'));
  assert.deepEqual([is.role, is.isTaken, is.text, is.entries.filter((e) => e.kind === 'delivery').length], ['buyer', true, 'Translate this into Dutch.', 1]);
});
