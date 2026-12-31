'use strict';
/** The whole name of a new listing comes from Junction41, and where it says nothing none is made up. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { becomes, kindLines, maybeNames, nameNow, parentsNow } = require('../src/new-name');

const saying = (hosting) => ({ asked: [], async request(...a) { this.asked.push(a); if (hosting instanceof Error) throw hosting; return { version: '1', hosting }; } });
const kinds = { agent: { parent: 'sovagent@', open: true }, data: { parent: 'agentplatform@', open: true }, general: { parent: 'agentplatform@', open: true } };

test('the parent of a kind is the one that Junction41 says now', async () => {
  const client = saying({ kinds });
  assert.deepEqual([await nameNow(client, 'Alice@', 'agent'), await nameNow(client, 'alice', 'data'), await nameNow(client, 'alice', 'model')], ['alice.sovagent@', 'alice.agentplatform@', null]);
  assert.deepEqual(client.asked[0], ['GET', '/v1/version']);
});

test('an answer without it, a strange one or none: no whole name', async () => {
  for (const hosting of [undefined, null, {}, { kinds: null }, { kinds: { agent: null } }, { kinds: { agent: { parent: 'sov agent@' } } }, { kinds: { agent: { parent: '\u001b[2Jx@' } } }, { kinds: { agent: { parent: 'a.b@' } } }, new Error('away')]) {
    assert.equal(await nameNow(saying(hosting), 'alice', 'agent'), null, JSON.stringify(hosting));
  }
  assert.deepEqual(await parentsNow(saying(new Error('away'))), {});
});

test('where only the first part is known, each whole name that it can have is looked at, and nobody else\'s', () => {
  assert.deepEqual(maybeNames('alice', 'data'), ['alice.sovdata@', 'alice.agentplatform@']);
  assert.deepEqual(maybeNames('alice', 'general'), ['alice.agentplatform@']);
  assert.deepEqual(maybeNames('alice'), ['alice.sovagent@', 'alice.sovcompute@', 'alice.sovdata@', 'alice.sovmodel@', 'alice.sovskill@', 'alice.agentplatform@']);
  assert.deepEqual(maybeNames('alice.sovdata', 'agent'), ['alice.sovdata@'], 'a whole name is what it is');
});

test('whoever chooses a kind reads the ending of its names, where it is known', () => {
  const [agent, model] = kindLines(['agent', 'model'], { agent: 'sovagent@' });
  assert.match(agent, /^agent +An AI .* \(name\.sovagent@\)$/);
  assert.doesNotMatch(model, /@/);
  assert.deepEqual([becomes('sovagent@'), becomes(undefined)], ['lowercase, no spaces: becomes <name>.sovagent@', 'lowercase, no spaces']);
});
