'use strict';
/** A dispatcher whose sovagents Junction41 has no listing of: that is said once, and looked for all the same. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { runStart } = require('./helpers/dispatcher-harness');

const NEW = { id: 'agent-1', identity: 'agent1@', iAddress: 'iAgent1', chainStatus: 'active', platformStatus: 'active' };
const BUYS = { id: 'shop', identity: 'shop.agentplatform@', iAddress: 'iShop', chainStatus: 'inactive', platformStatus: 'inactive', role: 'buyer' };
const noAgent = () => Object.assign(new Error('Agent not found'), { statusCode: 404, code: 'NOT_FOUND' });
const minutes = async (r, n) => { for (let m = 0; m < n; m++) { r.clock.advance(60_000); for (let i = 0; i < 100; i++) await new Promise((go) => { setImmediate(go); }); } };

async function start(t, answers) {
  const asks = [];
  const r = await runStart({ agents: [NEW, BUYS], sdk: { responses: { getAgentServices: (_args, { agentRec }) => { asks.push(agentRec.id); return answers.next(); } } } });
  t.after(() => r.teardown());
  assert.deepEqual([r.startError, r.exits, r.timedOut], [null, [], false], r.output.slice(-15).join('\n'));
  const asked = (id) => asks.filter((who) => who === id).length;
  const lines = (pattern) => r.said().filter((line) => pattern.test(line));
  return { r, asked, lines };
}

test('Junction41 has no listing of a sovagent: said once, asked again each minute, and taken as soon as it is there', async (t) => {
  const answers = { next: () => { throw noAgent(); } };
  const { r, asked, lines } = await start(t, answers);
  const before = asked('agent-1');
  const [first, ...more] = lines(/no listing of it/);
  assert.match(first, /agent-1: Junction41 has no listing of it yet/);
  assert.deepEqual([more, lines(/could not load|retry/i)], [[], []], 'nothing failed');
  const about = /^ .*agent-1|\[Capabilities\]/;
  const were = lines(about).length;
  await minutes(r, 5);
  assert.ok(asked('agent-1') >= before + 4, `asked ${asked('agent-1') - before} times`);
  assert.deepEqual(lines(about).slice(were), []);
  assert.equal(asked('shop'), 0, 'one that only buys has none, and nobody asks');

  answers.next = () => ({ data: [{ id: 'svc-1', name: 'Letters', serviceType: 'agent', price: 1 }] });
  await minutes(r, 2);
  assert.equal(r.state.capabilities.get('agent-1').services[0].id, 'svc-1');
  assert.equal(lines(/agent-1: Junction41 has its listings now/).length, 1);
  const then = asked('agent-1');
  await minutes(r, 3);
  assert.equal(asked('agent-1'), then, 'and nobody looks any more');
});

test('Junction41 can\'t be asked for the listings: that is a failure, and each try says so', async (t) => {
  const { r, lines } = await start(t, { next: () => { throw Object.assign(new Error('Service unavailable'), { statusCode: 503, code: 'HTTP_ERROR' }); } });
  assert.equal(lines(/agent-1: could not load its J41 listings \(Service unavailable\)/).length, 1);
  await minutes(r, 2);
  assert.ok(lines(/could not load its J41 listings/).length >= 2);
  assert.ok(lines(/Retrying 1 agent/).length >= 1);
  assert.equal(lines(/no listing of it/).length, 0);
});
