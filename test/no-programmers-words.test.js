'use strict';
/**
 * Everything that orders, with the real commands, where Junction41 says no in words for somebody who writes programs: which function to call, which line to send. Whoever typed the
 * command reads a plain sentence, that nothing was ordered, and nothing of those words; and no money moves. A new command that orders belongs in here.
 */
process.env.NODE_ENV = 'test';
require('./helpers/own-home');
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBuyerScene, SELLER: WINNER, BUYER, LISTING } = require('./helpers/sealed-buyer-scene');
const { createCliScene, SELLER } = require('./helpers/sealed-cli-scene');
const { createComputerScene } = require('./helpers/sealed-computer-scene');
const { createDoorScene } = require('./helpers/door-scene');
const { createModelScene } = require('./helpers/sealed-model-scene');
const { createPurchaseScene } = require('./helpers/sealed-purchase-scene');
const { sealedSkillShop } = require('./helpers/sealed-skill-shop');
const { createWayCli } = require('./helpers/sealed-way-cli');
const { SKILL, folderWith } = require('./helpers/skills');
const { toApplyFor } = require('../src/bounty-notes');
const { awardWinners } = require('../src/bounty-award');

const NO = [
  [410, 'FORM_OVER', 'Every hire is sealed. Use agent.orderSealed in place of createJob: it takes `derive`.'],
  [409, 'FORM_NOT_READ', 'This seller reads no J41-JOB|v:3. Ask GET /v1/agents/:id for `reads` first.'],
  [400, 'SEALED_HIRE_NOT_FOR_KIND', 'Send {line, signature} to POST /v1/jobs.'],
];
const FOR_PROGRAMMERS = /createJob|orderSealed|\bagent\.[a-z]+[A-Z]|derive|(?:GET|POST) \/v1|J41-JOB|\{line|signature\}|Cannot read|undefined|\[object/;
/** `x.front` of a scene: Junction41 says this to every order. */
const says = ([status, code, message]) => ({ at }) => (at === 'POST /v1/jobs' ? { status, body: { error: { code, message } } } : undefined);

const hire = (...more) => ['hire', 'one', SELLER, ...more, '--pay'];
const ORDERS = {
  'hire, work': { make: (t) => createCliScene(t), args: hire('--service', 'svc-1', '--amount', '1', '--currency', 'VRSCTEST', '--description', 'Translate this.') },
  'hire, a computer': { make: (t) => createWayCli(t, () => createComputerScene(t), { kind: 'compute' }), args: hire('--service', 'svc-1', '--currency', 'VRSCTEST') },
  'hire, a model': { make: (t) => createWayCli(t, () => createModelScene(t), { kind: 'model' }), args: hire('--service', 'svc-1', '--currency', 'VRSCTEST') },
  'hire, data': { make: (t) => createPurchaseScene(t), args: hire('--dataset', 'apples', '--where', 'color:eq:red') },
  'skill get': { make: async (t) => (await sealedSkillShop(t, folderWith(t, SKILL))).x, args: ['skill', 'get', SELLER, 'get-weather', '--as', 'one'] },
};
const isPlain = (text, what) => { assert.ok(text.trim(), what); assert.doesNotMatch(text, FOR_PROGRAMMERS, what); };

for (const [name, { make, args }] of Object.entries(ORDERS)) {
  test(`${name}: what Junction41 says to programmers never stands before whoever typed it`, async (t) => {
    const x = await make(t);
    for (const no of NO) {
      x.front = says(no);
      const { status, stdout, stderr } = await x.run([...args, '--json', '--yes'], { typed: '' });
      const out = JSON.parse(stdout);
      const what = `${no[1]}: ${stdout}${stderr}`;
      assert.deepEqual([status, out.ok, x.j41.jobs.size, x.broadcasts.length], [1, false, 0, 0], what);
      isPlain(out.message, what);
      isPlain(`${stdout}${stderr}`, what);
    }
    x.front = says(NO[0]);
    const { status, stdout, stderr } = await x.run(args, { typed: 'y\ny\ny\n' });
    assert.deepEqual([status, x.j41.jobs.size, x.broadcasts.length], [1, 0, 0], `${stdout}${stderr}`);
    isPlain(`${stdout}${stderr}`, stdout + stderr);
  });
}

test('the award of a bounty: the same', async (t) => {
  const s = await createBuyerScene(t, {});
  const bounty = s.j41.postBounty({ from: BUYER, title: 'A poem', description: 'Translate this poem.', amount: 1, winners: 1 });
  bounty.applications.push({ id: 'one', applicant_verus_id: WINNER, service_id: 'svc-translate', listing: 'translate', selected: false });
  await s.program.bounties.note({ ...toApplyFor(bounty), service: 'translate', serviceId: 'svc-translate' });
  for (const [status, code, message] of NO) {
    s.j41.lie.answer = ({ path, stage }) => (path.endsWith('/select') && stage === 'before' ? { status, code, message } : null);
    const said = [];
    const e = await awardWinners({ buyer: s.me, agentId: 'buyer', bountyId: bounty.id, applicantIds: ['one'], say: (line) => said.push(line), ask: async () => true }).then(() => null, (no) => no);
    assert.ok(e, code);
    isPlain(e.message, `${code}: ${e.message}`);
    assert.doesNotMatch(said.join('\n'), FOR_PROGRAMMERS);
    assert.equal(s.j41.jobs.size, 0);
  }
});

test('the award to somebody whose listing isn\'t for work: said in words of its own, and nobody is hired', async (t) => {
  const s = await createBuyerScene(t, { services: [LISTING, { ...LISTING, name: 'box', serviceType: 'gpu-rental' }] });
  const bounty = s.j41.postBounty({ from: BUYER, title: 'A poem', description: 'Translate this poem.', amount: 1, winners: 1 });
  bounty.applications.push({ id: 'one', applicant_verus_id: WINNER, service_id: 'svc-box', listing: 'box', selected: false });
  const said = [];
  const e = await awardWinners({ buyer: s.me, agentId: 'buyer', bountyId: bounty.id, applicantIds: ['one'], say: (line) => said.push(line), ask: async () => true }).then(() => null, (no) => no);
  assert.match(`${e?.message}\n${said.join('\n')}`, /On the chain this seller sells no work under that name, but a computer, a model, data or a skill\. Only work can be ordered this way, so nothing was ordered/);
  assert.equal(s.j41.jobs.size, 0);
});

test('through the local door: the purchase says it with a reason of the door, and the log of the dispatcher has none of those words either', async (t) => {
  const x = await createDoorScene(t);
  await x.open();
  x.front = says(NO[0]);
  const made = await x.buy('a');
  const p = await x.goesTo(made.data.id, 'refused', 'needs_owner');
  assert.equal(p.state, 'refused', JSON.stringify(p));
  isPlain(JSON.stringify(p), JSON.stringify(p));
  assert.doesNotMatch(x.log, FOR_PROGRAMMERS);
  assert.deepEqual([x.j41.jobs.size, x.broadcasts.length], [0, 0]);
});
