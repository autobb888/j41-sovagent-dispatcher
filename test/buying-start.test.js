'use strict';
/** A dispatcher with a VerusID that only buys (src/buying/role.js), beside a sovagent that sells: what it asks and writes for each, from its start on. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runStart } = require('./helpers/dispatcher-harness');

const SELLS = { id: 'agent-1', identity: 'agent1@', iAddress: 'iAgent1', chainStatus: 'active', platformStatus: 'active' };
const BUYS = { id: 'shop', identity: 'shop.agentplatform@', iAddress: 'iShop', chainStatus: 'inactive', platformStatus: 'inactive', role: 'buyer' };
/** `buyer add` publishes nothing, so there is no finalize-state.json for it. */
const unpublished = (home) => fs.rmSync(path.join(home, '.j41', 'dispatcher', 'agents', 'shop', 'finalize-state.json'));

async function start(t, agents) {
  const r = await runStart({ agents, beforeStart: unpublished, env: { J41_REQUIRE_FINALIZE: '1' } });
  t.after(() => r.teardown());
  assert.deepEqual([r.startError, r.exits, r.timedOut], [null, [], false], r.output.slice(-15).join('\n'));
  return r;
}
const callsOf = (r, id) => [...new Set(r.sdk.audit.filter((c) => c.agent === id).map((c) => c.call.replace(/^unstubbed:/, '')))];

test('it is there to buy, and nobody looks for its jobs, its listing or its switch', async (t) => {
  const r = await start(t, [SELLS, BUYS]);
  assert.deepEqual(r.state.agents.map((a) => [a.id, a.role]), [['agent-1', undefined], ['shop', 'buyer']]);
  const asked = r.sdk.audit.filter((c) => c.agent === 'shop');
  const did = callsOf(r, 'shop');
  assert.ok(callsOf(r, 'agent-1').includes('client.getMyJobs'), 'the one that sells is looked after');
  for (const call of ['client.getMyJobs', 'activate', 'setOnChainStatus', 'client.getAgentServices', 'client.getAgent']) assert.ok(!did.includes(call), `${call}: ${JSON.stringify(asked.find((c) => c.call.endsWith(call)))}`);
  assert.ok(did.includes('authenticate'), 'its session is there to buy with');
  assert.match(r.stdout, /Ready agents: 1\n/);
  assert.match(r.stdout, /shop \(shop\.agentplatform@\): buys only/);
  assert.doesNotMatch(r.stdout + r.stderr, /shop: (not finalized|its model|availability|takes no)/);
});

test('a command hears from it that it runs with this one, and not with another', async (t) => {
  const r = await start(t, [SELLS, BUYS]);
  const { agents } = require('../src/control').buildAgents(r.state);
  assert.deepEqual(agents.map((a) => a.id), ['agent-1', 'shop']);
});

test('alone it is enough to start, and what is said then is for a buyer', async (t) => {
  const r = await start(t, [BUYS]);
  assert.match(r.stdout, /Programs can buy through this dispatcher now/);
  assert.doesNotMatch(r.stdout, /Your fleet is live/);
});

test('it answers no hires, so nobody asks after its model', async (t) => {
  const files = { 'agent-config.json': { llmProvider: 'openai', llmModel: 'made-up-9' } }; // no price is known for it, and no key is set
  const r = await start(t, [{ ...SELLS, files }, { ...BUYS, files }]);
  assert.match(r.stdout, /agent-1: made-up-9/, 'the one that sells is told of it');
  assert.doesNotMatch(r.stdout, /shop: made-up-9/);
  assert.deepEqual([...r.state.modelGone.keys()], [], 'it isn\'t held back for want of one');
});

test('who can take it back is noted as the chain has it, and nothing of a profile is sent', async (t) => {
  const r = await start(t, [BUYS]);
  assert.equal(r.agentFile('shop', 'keys.json').takenBackBy, undefined);
  const { identityRaw } = r.chain;
  let map = {};
  r.chain.identityRaw = (...args) => {
    const is = identityRaw.apply(r.chain, args);
    Object.assign(is.data.identity, { revocationauthority: 'iBob', recoveryauthority: 'iBob', contentmultimap: map });
    return is;
  };
  for (const next of [{}, { iKey: ['00'] }]) { map = next; r.clock.advance(300_000); for (let i = 0; i < 200; i++) await new Promise((go) => { setImmediate(go); }); }
  const { revoker, recoverer } = r.agentFile('shop', 'keys.json').takenBackBy;
  assert.deepEqual([revoker, recoverer], ['iBob', 'iBob']);
  assert.ok(!callsOf(r, 'shop').some((call) => /updateAgent|refreshAgent/.test(call)));
});

test('a stop turns off nothing of it', () => { // `start` runs until the process ends, so the line itself is read here
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');
  const stop = src.slice(src.indexOf('async function gracefulShutdown(signal, '));
  assert.ok(stop.slice(0, stop.indexOf('setInactiveAtStop(state, agentInfo)')).includes('for (const agentInfo of sellersOf(state.agents)) {'));
});
