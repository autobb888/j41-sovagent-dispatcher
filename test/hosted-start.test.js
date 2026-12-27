'use strict';
/** A dispatcher with sovagents of others: whom it works for from the start, one that begins while it runs, one that its owner took back, and so many hires at once. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runStart } = require('./helpers/dispatcher-harness');
const { isFull, stands, hasGuests } = require('../src/hosting/running');

const OWNER = 'iC6bdkugcFbRuPXFsFcK3utr7custBw52i';
const agent = (n, over = {}) => ({ id: `agent-${n}`, identity: `agent${n}@`, iAddress: `iAgent${n}`, chainStatus: 'active', platformStatus: 'active', ...over });
const guest = (n, step, over = {}, more = {}) => agent(n, {
  files: {
    'agent-config.json': { guest: { owner: OWNER, agreement: `agreement-${n}`, ...(more.endedAt && { endedAt: more.endedAt }) } },
    'guest.json': { step, name: `agent${n}@`, host: 'agent-1', hostId: 'iAgent1', owner: OWNER, ownerName: 'ann@', agreement: `agreement-${n}` },
  }, ...over,
});
const noteOf = (home, id) => path.join(home, '.j41', 'dispatcher', 'agents', id, 'guest.json');
const lines = (r) => r.output.map((o) => o.text ?? o).join('\n');

async function started(t, scenario) {
  const r = await runStart({ env: { J41_CHAIN_RPC_URL: 'http://127.0.0.1:1', J41_REQUIRE_FINALIZE: '1' }, ...scenario });
  t.after(() => r.teardown());
  if (r.startError) throw r.startError;
  assert.deepEqual([r.timedOut, r.exits], [false, []], lines(r).slice(-3000));
  return r;
}

test('a guest that takes hires is there without `finalize`, one that is over only finishes, and the others wait', async (t) => {
  const over = new Date().toISOString();
  const r = await started(t, {
    agents: [agent(1), guest(2, 'live'), guest(3, 'ended', { chainStatus: 'inactive' }, { endedAt: over }), guest(4, 'asked'), guest(5, 'gone'), guest(6, 'live', { platformStatus: 'inactive' }), guest(7, 'ended', {}, { endedAt: '2026-01-01T00:00:00.000Z' })],
    beforeStart: (home) => { for (const n of [2, 3, 6]) fs.rmSync(path.join(path.dirname(noteOf(home, `agent-${n}`)), 'finalize-state.json')); },
  });
  assert.deepEqual(r.state.agents.map((a) => [a.id, a.availabilityOff]), [['agent-1', false], ['agent-2', false], ['agent-3', true], ['agent-6', true]]);
  const activated = r.sdk.byAgent('activate');
  assert.deepEqual([activated.get('agent-3'), activated.get('agent-6'), r.sdk.byAgent('setOnChainStatus').get('agent-3')], [undefined, undefined, undefined], 'nobody lifts what the owner did');
  for (const line of [/agent-4: waits for the yes of its owner/, /agent-5: ann@ has taken it back/, /agent-7: the hosting is over/]) assert.match(lines(r), line);
});

test('one whose owner said yes begins without a restart, and one that was taken back goes', async (t) => {
  const views = [];
  const r = await started(t, { agents: [agent(1), guest(2, 'asked'), guest(3, 'live')], sdk: { responses: { myGuests: () => views } } });
  assert.deepEqual(r.state.agents.map((a) => a.id), ['agent-1', 'agent-3']);
  const write = (id, more) => { const file = noteOf(r.home, id); fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), ...more })); };
  write('agent-2', { step: 'live' });
  const announced = [];
  r.state.sealedHires.announce = async (a, o) => { announced.push([a?.id, o]); };
  await r.state.guests.look(true);
  assert.deepEqual([r.state.agents.map((a) => a.id), r.state.available.map((a) => a.id)], [['agent-1', 'agent-3', 'agent-2'], ['agent-1', 'agent-3', 'agent-2']]);
  assert.deepEqual(announced, [['agent-2', { isListingNew: true }]], 'its listing is there a block later, and is looked for');
  assert.equal(r.sdk.byAgent('activate').get('agent-2'), 1);
  assert.deepEqual(r.sdk.calls('activate').at(-1).args, [{ onChain: false }]);
  assert.ok(r.state.capabilities.has('agent-2'));
  const asked = r.sdk.count('myGuests');
  await r.state.guests.look();
  assert.equal(r.sdk.count('myGuests'), asked, 'nobody is on the way, so nothing is asked every minute');
  const config = path.join(path.dirname(noteOf(r.home, 'agent-3')), 'agent-config.json');
  fs.writeFileSync(config, JSON.stringify({ guest: { owner: OWNER, agreement: 'agreement-3', endedAt: new Date().toISOString() } }));
  write('agent-3', { step: 'ended' });
  await r.state.guests.look(true);
  assert.deepEqual(r.state.agents.filter((a) => a.id === 'agent-3').map((a) => a.availabilityOff), [true], 'no new hires, and those that are there go on');
  write('agent-2', { step: 'gone' });
  await r.state.guests.look(true);
  assert.deepEqual(r.state.agents.map((a) => a.id), ['agent-1', 'agent-3']);
});

test('one that joins twice at the same time is there once, one that couldn\'t be heard joins at the next look, and one that left doesn\'t come back with its last hire', async (t) => {
  const r = await started(t, { agents: [agent(1), guest(2, 'asked')], sdk: { responses: { myGuests: () => [] } } });
  const { state } = r;
  const { joinGuest, returnAgentToPool } = require('../src/cli.js');
  const ids = () => [state.agents, state.available].map((l) => l.map((a) => a.id));
  const heard = [];
  let isAway = true;
  state.hearFrom = async (a) => { heard.push(a.id); if (isAway) throw new Error('no answer'); };
  const file = noteOf(r.home, 'agent-2');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), step: 'live' }));
  await state.guests.look(true);
  assert.deepEqual([ids(), heard], [[['agent-1'], ['agent-1']], ['agent-2']], 'half of it isn\'t left there');
  isAway = false;
  const [one, two] = await Promise.all([joinGuest(state, 'agent-2'), joinGuest(state, 'agent-2')]);
  const three = await joinGuest(state, 'agent-2');
  assert.deepEqual([ids(), heard], [[['agent-1', 'agent-2'], ['agent-1', 'agent-2']], ['agent-2', 'agent-2']]);
  assert.ok(one === two && two === three && one === state.agents[1]);
  assert.equal(r.sdk.byAgent('activate').get('agent-2'), 2, 'the one that failed, and one more');
  state.agents.splice(1, 1);
  state.available.splice(1, 1);
  assert.equal(returnAgentToPool(state, one), false, 'its last hire is over after it left');
  const again = await joinGuest(state, 'agent-2');
  assert.deepEqual([ids(), again === one, state.available[1] === again], [[['agent-1', 'agent-2'], ['agent-1', 'agent-2']], false, true]);
});

test('one that was taken back: its workers are stopped, and those of the others go on', async (t) => {
  const r = await started(t, { agents: [agent(1), guest(2, 'live'), guest(3, 'live')], sdk: { responses: { myGuests: () => [] } } });
  const { state } = r;
  const left = [];
  const worker = (id) => { const { agentInfo = state.agents.find((a) => a.id === id) } = {}; return { agentId: id, agentInfo, agentInfoId: id, startedAt: Date.now(), container: { stop: async () => { left.push([id, 'container']); } } }; };
  state.active.set('job-2', worker('agent-2'));
  state.active.set('job-3', worker('agent-3'));
  state.queue.push({ id: 'job-4', assignedAgent: state.agents[1] }, { id: 'job-5', assignedAgent: state.agents[2] });
  state.sealedHires.leave = async (id) => { left.push([id, 'sealed']); };
  const write = (step) => { const file = noteOf(r.home, 'agent-2'); fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), step })); };
  write('gone');
  await state.guests.look(true);
  assert.deepEqual([[...state.active.keys()], state.queue.map((j) => j.id)], [['job-3'], ['job-5']]);
  assert.deepEqual(left, [['agent-2', 'container'], ['agent-2', 'sealed']]);
  assert.deepEqual([state.agents, state.available].map((l) => l.map((a) => a.id)), [['agent-1', 'agent-3'], ['agent-1', 'agent-3']]);
});

test('a hire of a guest that couldn\'t be done here is told to Junction41 by the running dispatcher, once', async (t) => {
  const refunds = (home) => path.join(home, '.j41', 'dispatcher', 'pending-refunds.json');
  const entry = { status: 'owner_pays', ownerName: 'ann@', abandoned: true, enqueuedAt: new Date().toISOString() };
  const r = await started(t, {
    agents: [agent(1), guest(2, 'live')], sdk: { responses: { myGuests: () => [], getJob: (id) => ({ id, jobHash: 'ab'.repeat(32), status: 'in_progress' }), disputeJob: () => ({}) } },
    beforeStart: (home) => fs.writeFileSync(refunds(home), JSON.stringify({ 'job-2': { ...entry, agentInfoId: 'agent-2' }, 'job-9': { ...entry, agentInfoId: 'agent-2', isOwnerTold: true } })),
  });
  r.state.agents.find((a) => a.id === 'agent-2').key = { signMessage: async () => 'signed' }; // the key of this rig signs nothing
  const round = async () => { r.clock.advance(5 * 60_000); for (let i = 0; i < 200; i++) await new Promise((go) => { setImmediate(go); }); };
  await round();
  assert.deepEqual(r.sdk.calls('disputeJob').map((c) => c.args[0]), ['job-2']);
  assert.equal(JSON.parse(fs.readFileSync(refunds(r.home)))['job-2'].isOwnerTold, true);
  await round();
  assert.equal(r.sdk.count('disputeJob'), 1, 'also where Junction41 still shows the hire as under way');
});

test('a dispatcher that only waits for an owner stays, and one that rents out a computer runs no guest', async (t) => {
  const r = await started(t, { agents: [guest(2, 'asked')] });
  assert.deepEqual(r.state.agents, []);
  assert.equal(r.state.buysOnly, false);
  const dir = path.dirname(noteOf(r.home, 'agent-2'));
  fs.writeFileSync(noteOf(r.home, 'agent-2'), JSON.stringify({ step: 'live', ownerName: 'ann@' }));
  assert.deepEqual(stands(dir), { isIn: true, isOver: false });
  assert.match(stands(dir, { rentsOut: () => 'box' }).why, /rents out a computer \(box\)/);
  assert.equal(hasGuests(path.dirname(dir)), true);
  fs.writeFileSync(path.join(dir, 'agent-config.json'), JSON.stringify({ guest: { owner: OWNER } }));
  assert.deepEqual([stands(dir).isIn, stands(dir).why], [false, 'whose it is can\'t be read here, so nothing is done for it']);
});

test('so many hires of one guest at once as [guests] says, those that Junction41 can\'t read among them', () => {
  const state = { active: new Map([['j-1', { agentId: 'g' }], ['j-2', { agentId: 'other' }]]), sealedHires: { workingOn: (id) => (id === 'g' ? ['j-3'] : ['j-4', 'j-5']) } };
  const full = (at_once, but) => isFull(state, 'g', { config: { guests: { at_once } }, but });
  assert.deepEqual([full(3), full(2), full(2, 'j-1'), full(2, 'j-3'), full(1, 'j-1')], [false, true, false, false, true]);
  assert.deepEqual([full(0), full('x'), full(-1), full(1.5)], [true, true, true, true], 'two, where it says nothing that can be meant');
});
