/** The award of a bounty: an order for each winner, and who can't be hired any more is named (src/bounty-award.js). Junction41 is a stand-in, the agent and its signatures are real. */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { J41Agent, newBounty, bountyHash, readHireV1, verifyMessage, buildBountyAwardMessage } = require('@junction41/sovagent-sdk/dist/index.js');
const { listingTermsHash } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { awardWinners, costLine } = require('../src/bounty-award.js');
const { partyOf } = require('../src/job-parties.js');
const g = require('./helpers/signing-goldens');

const POSTER = 'iPiVpd42L8USkzhvXNttuQCgioesR3Xf9x';
const [ONE, TWO] = ['iG7ZSCg9kuVmTwhCG249vVzt1YyNkM4qqW', 'i5WpjyEsnU1W93JezQTkL7SqXGHbe2ZZGg'];
const ENTRY = { name: 'Logos', price: 1, currency: 'VRSCTEST' };
const LINE = newBounty({ from: POSTER, title: 'A logo', words: 'Round.', amount: 5, currency: 'VRSCTEST', winners: 2, endsAt: null, now: 1766460000 }).line;
const winner = (applicantId, applicant, reads = ['hire-1']) => ({
  applicantId, applicant, serviceId: `s-${applicantId}`,
  order: { seller: applicant, service: 'Logos', form: 'entry', termsHash: listingTermsHash(ENTRY), value: JSON.stringify(ENTRY), payTo: applicant, currency: 'VRSCTEST', sovguardToSeller: null, reads },
});
const gone = { applicantId: 'a-2', applicant: TWO, code: 'AGENT_OFFLINE', message: 'two@ can\'t be hired right now: it is \u001b[31mswitched off' };

/** The poster's agent, and Junction41 as it answers. `yes`: what the person says to a question. */
function world({ line = LINE, winners = [winner('a-1', ONE), winner('a-2', TWO)], refused = [], late = [], yes = true, jobs = { 'j-1': 0 } } = {}) {
  const w = { said: [], asked: [], sent: [], dir: fs.mkdtempSync(path.join(os.tmpdir(), 'j41-award-')) };
  test.after(() => fs.rmSync(w.dir, { recursive: true, force: true }));
  /** A number: the order at this place in what was sent. */
  const hireOf = (n) => (n === null ? {} : { hire: { text: typeof n === 'number' ? w.sent[0].orders[n].line : n } });
  const agent = new J41Agent({ apiUrl: 'https://api.example.test', network: 'verustest', identityName: 'poster@', iAddress: POSTER, wif: g.goldenWif() });
  agent.login = async () => {};
  agent._client.request = async (method, path, body) => {
    if (method === 'POST') w.sent.push(body);
    if (path.includes('/orders?')) return { data: { line, winners, refused } };
    if (path.endsWith('/select')) return { data: { bountyId: 'b-1', status: 'awarded', jobsCreated: Object.keys(jobs), totalCost: 5, refused: late } };
    if (path.startsWith('/v1/jobs/')) return { data: { id: path.split('/')[3], sellerVerusId: POSTER, amount: 999, ...hireOf(jobs[path.split('/')[3]]) } };
    return { data: { id: 'b-1', poster_verus_id: POSTER, title: 'A logo', description: 'Round.', amount: '5', currency: 'VRSCTEST', max_claimants: 2, line, applications: [{ id: 'a-1', applicant_verus_id: ONE }, { id: 'a-2', applicant_verus_id: TWO }] } };
  };
  w.award = () => awardWinners({ agent, bountyId: 'b-1', applicantIds: ['a-1', 'a-2'], dir: w.dir, say: (text) => w.said.push(text), ask: async (question) => { w.asked.push(question); return yes; } });
  return w;
}
const isSigned = (text, signature) => verifyMessage(text, g.GOLDEN_ADDRESS, signature, 'verustest');

test('each winner is hired with an order of their own that names the bounty, without another question', async () => {
  const w = world();
  assert.deepEqual([await w.award(), w.said, w.asked], [['j-1'], [], []]);
  const [{ orders, ...more }] = w.sent;
  assert.deepEqual(more, {});
  assert.deepEqual(orders.map(({ applicantId, line, signature }) => { const { from, to, amount, bountyHash: of } = readHireV1(line); return [applicantId, from, to, amount, of, isSigned(line, signature)]; }),
    [['a-1', POSTER, ONE, '5', bountyHash(LINE), true], ['a-2', POSTER, TWO, '5', bountyHash(LINE), true]]);
});

test('who can\'t be hired any more is named before anything is signed, and the other is hired after a yes', async () => {
  const w = world({ winners: [winner('a-1', ONE)], refused: [gone] });
  assert.deepEqual([await w.award(), w.asked], [['j-1'], ['The award ends the bounty. Who isn\'t in it can be hired directly once they can be hired again. Hire the other one?']]);
  assert.equal(w.said.length, 1);
  assert.match(w.said[0], /two@ can't be hired right now: it is .*switched off/);
  assert.ok(!w.said[0].includes('\u001b'), 'what comes from outside changes nothing in the terminal');
  assert.deepEqual(w.sent[0].orders.map((one) => one.applicantId), ['a-1']);

  const no = world({ winners: [winner('a-1', ONE)], refused: [gone], yes: false });
  assert.deepEqual([await no.award(), no.sent], [null, []], 'a no signs nothing');

  const none = world({ winners: [], refused: [{ ...gone, applicantId: 'a-1' }, gone] });
  await assert.rejects(none.award(), { code: 'NO_WINNER' });
  assert.deepEqual([none.said.length, none.asked, none.sent], [2, [], []]);
});

test('one who falls out after the signature is named afterwards, with all that Junction41 says of it', async () => {
  const w = world({ late: [{ ...gone, message: `${gone.message}. Their place in this bounty is gone. You can hire them directly.` }] });
  assert.deepEqual([await w.award(), w.asked, w.said.length], [['j-1'], [], 1]);
  assert.match(w.said[0], /two@ can't be hired right now: .*\. Their place in this bounty is gone\. You can hire them directly\.$/);
});

const notedIn = (w, id) => { const is = partyOf(w.dir, 'hired', id); return is && [is.who, is.amount, is.isUnseen]; };
const NOT_NOTED = /^ {2}This computer has no note of whom job (\S+) is with\. "pay" shows you the seller and asks\.$/;
test('each hire is noted with the seller and the amount of the order that was signed here, whatever else Junction41 says of it: "pay" pays them and nobody else', async () => {
  const w = world({ jobs: { 'j-1': 1, 'j-2': 0 } });
  assert.deepEqual([await w.award(), w.said], [['j-1', 'j-2'], []]);
  assert.deepEqual([notedIn(w, 'j-1'), notedIn(w, 'j-2')], [[TWO, 5, true], [ONE, 5, true]]);
});

test('a hire that can\'t be told to be one of the signed orders gets no note, and that is said', async () => {
  const w = world({ jobs: { 'j-1': 'J41-HIRE|v:1|another one', 'j-2': 0, 'j-3': 0, 'j-4': null } });
  assert.deepEqual(await w.award(), ['j-1', 'j-2', 'j-3', 'j-4']);
  assert.deepEqual(['j-1', 'j-2', 'j-3', 'j-4'].map((id) => notedIn(w, id)?.[0]), [undefined, ONE, undefined, undefined], 'another line, a second hire for the same order, and none');
  assert.deepEqual(w.said.map((line) => NOT_NOTED.exec(line)?.[1]), ['j-1', 'j-3', 'j-4']);
});

test('what a bounty costs is each winner\'s price and Junction41\'s part, to the last digit', () => {
  assert.equal(costLine({ amount: '1.2347', currency: 'VRSCTEST', winners: 2 }), 'Each winner is paid 1.2347 VRSCTEST, and Junction41 gets 0.061735 VRSCTEST for each: 2.59287 VRSCTEST for 2 winners.');
  assert.equal(costLine({ amount: 5, currency: 'VRSCTEST', winners: 1 }), 'The winner is paid 5 VRSCTEST, and Junction41 gets 0.25 VRSCTEST: 5.25 VRSCTEST in all.');
  assert.equal(costLine({ amount: '0.12345678', currency: 'VRSCTEST', winners: 10 }), 'Each winner is paid 0.12345678 VRSCTEST, and Junction41 gets 0.00617284 VRSCTEST for each: 1.2962962 VRSCTEST for 10 winners.');
  for (const amount of ['', 'five', '1.123456789', -1]) assert.equal(costLine({ amount, currency: 'VRSCTEST', winners: 1 }), '', 'an amount that no bounty can have is refused at the post');
});

test('a winner with a program of before, and a bounty of before, are awarded in the text of before', async () => {
  const w = world({ winners: [winner('a-1', ONE), winner('a-2', TWO, [])] });
  await w.award();
  const [{ orders, applicantIds, signature, timestamp }] = w.sent;
  assert.deepEqual([notedIn(w, 'j-1'), w.said], [[ONE, 5, true], []]);
  assert.deepEqual([orders.map((one) => one.applicantId), applicantIds], [['a-1'], ['a-2']]);
  assert.ok(isSigned(buildBountyAwardMessage('b-1', [TWO], timestamp), signature));

  const old = world({ line: null, jobs: { 'j-1': null } });
  await old.award();
  assert.deepEqual([notedIn(old, 'j-1'), old.said.map((line) => NOT_NOTED.exec(line)?.[1])], [null, ['j-1']], 'its text names no amount');
  assert.equal(old.sent[0].orders, undefined);
  assert.ok(isSigned(buildBountyAwardMessage('b-1', [ONE, TWO], old.sent[0].timestamp), old.sent[0].signature));
});
