'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { canBeDeclined, declineScreen, openHires } = require('../src/tui/decline-screen');

const job = (over) => ({ id: 'aaaaaaaa-1111-4111-8111-111111111111', status: 'requested', amount: 2, currency: 'VRSCTEST', description: 'Translate a page', ...over });
/** Answers the questions in turn, by the name of the answer. */
async function screen(jobs, answers) {
  const [asked, ran, said] = [[], [], []];
  const prompt = async (question) => { asked.push(question); return { [question.name]: answers.shift() }; };
  await declineScreen({ prompt, run: async (args) => { ran.push(args); }, print: (line) => said.push(line), clear: () => {}, agentId: 'agent-1', jobs });
  return { asked, ran, said: said.join('\n') };
}

test('a hire is picked from those that can be declined, and the command gets the reason and the sentence', async () => {
  const jobs = [job(), job({ id: 'b', status: 'accepted' }), job({ id: 'c', status: 'in_progress' }), job({ id: 'd', status: 'completed' })];
  assert.deepEqual(jobs.filter(canBeDeclined).map((j) => j.id), [jobs[0].id, 'b']);
  const { asked, ran } = await screen(jobs, [jobs[0].id, 'no_time', '  Back in a week. ', true, '']);
  assert.deepEqual(asked[0].choices.map((c) => c.value), [jobs[0].id, 'b', '__back']);
  assert.deepEqual(asked[1].choices.map((c) => c.value), ['invite_only', 'no_time', 'not_mine', 'other', '__back']);
  assert.deepEqual(ran, [['decline', 'agent-1', jobs[0].id, '--reason', 'no_time', '--note', 'Back in a week.']]);
});

test('without a sentence, and in a sealed hire without the question for it', async () => {
  assert.deepEqual((await screen([job()], [job().id, 'other', '', true, ''])).ran, [['decline', 'agent-1', job().id, '--reason', 'other']]);
  const sealed = await screen([job({ sealed: true, description: null })], [job().id, 'not_mine', true, '']);
  assert.deepEqual(sealed.ran, [['decline', 'agent-1', job().id, '--reason', 'not_mine']]);
  assert.equal(sealed.asked.some((q) => q.name === 'note'), false);
});

test('one that is paid says before the yes that it is owed back; a no changes nothing', async () => {
  const paid = job({ payment: { verified: true } });
  const { asked, ran } = await screen([paid], [paid.id, 'other', '', false]);
  assert.match(asked.at(-1).message, /owe/);
  assert.deepEqual(ran, []);
  assert.doesNotMatch((await screen([job()], [job().id, 'other', '', false])).asked.at(-1).message, /owe/);
});

test('what is noted about the buyer stands above the question', async () => {
  const marked = await screen([job({ warning: [{ text: 'Owes a refund.' }] })], [job().id, '__back']);
  assert.match(marked.said, /The buyer: .*Owes a refund\./);
  assert.match((await screen([job({ warningUnknown: true })], [job().id, '__back'])).said, /didn't say whether anything is noted about this buyer/);
  assert.doesNotMatch((await screen([job({ warning: null })], [job().id, '__back'])).said, /buyer:/);
});

test('an older hire is found too: those that aren\'t begun are asked for, and without an answer the known ones stay', async () => {
  const asked = [];
  const client = (answer) => ({ getMyJobs: async (o) => { asked.push(o); return answer(); } });
  assert.deepEqual(await openHires(client(() => ({ data: [job({ id: 'old' })] })), [job()]), [job({ id: 'old' })]);
  assert.deepEqual(asked, [{ role: 'seller', status: 'requested,accepted', limit: 100 }]);
  assert.deepEqual(await openHires(client(() => { throw new Error('away'); }), [job()]), [job()]);
  assert.deepEqual(await openHires(client(() => ({})), [job()]), [job()]);
});

test('nothing to decline is said, and Back asks nothing more', async () => {
  const none = await screen([job({ status: 'completed' })], ['']);
  assert.match(none.said, /No hire/);
  assert.deepEqual(none.ran, []);
  assert.equal((await screen([job()], ['__back'])).asked.length, 1);
  assert.equal((await screen([job()], [job().id, '__back'])).asked.length, 2);
});

test('what a buyer wrote can\'t draw on the terminal', async () => {
  const { asked } = await screen([job({ description: 'a\u001b[2Jb\nc' })], ['__back']);
  assert.doesNotMatch(asked[0].choices[0].name, /[\u001b\n]/);
});
