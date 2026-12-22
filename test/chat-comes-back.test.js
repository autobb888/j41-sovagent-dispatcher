'use strict';
/**
 * A hire whose chat was cut off for longer than the SDK tries to reach it again. The worker still fetches the buyer's messages
 * (every 8 seconds, without the socket), so the model answers; the answer has to get out too.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { sendChatChunked, keepChatAlive } = require('../src/job-agent.js');

/** A sovagent of the SDK whose chat is down, with Junction41 back only after `failures` tries. */
function offline({ failures = 0 } = {}) {
  const agent = new EventEmitter();
  Object.assign(agent, {
    chatClient: { isConnected: false, joinedRooms: new Set() }, sent: [], connects: 0,
    authenticate: async () => {},
    connectChat: async () => {
      agent.connects += 1;
      if (agent.connects <= failures) throw new Error('away');
      agent.chatClient = { isConnected: true, joinedRooms: new Set() };
    },
    joinJobChat: (id) => { agent.chatClient.joinedRooms.add(id); },
    sendChatMessage: (id, text) => {
      if (!agent.chatClient.isConnected) throw new Error('Chat not connected');
      agent.sent.push({ id, text, inRoom: agent.chatClient.joinedRooms.has(id) });
    },
  });
  return agent;
}
const settle = () => new Promise((r) => { setImmediate(r); });

test('an answer connects the chat again before it is sent, into the room of its job', async () => {
  const agent = offline();
  await sendChatChunked(agent, 'job-1', 'the answer');
  assert.deepEqual(agent.sent, [{ id: 'job-1', text: 'the answer', inRoom: true }]);
  await sendChatChunked(agent, 'job-1', 'one more');
  assert.equal(agent.connects, 1);
});

test('an answer that finds nobody fails, so that the message stays open', async () => {
  const agent = offline({ failures: 9 });
  await assert.rejects(sendChatChunked(agent, 'job-1', 'the answer'), /away/);
  assert.deepEqual(agent.sent, []);
});

test('two answers at once share one new connection: a second one would cut off the first', async () => {
  const agent = offline();
  await Promise.all([sendChatChunked(agent, 'job-1', 'one'), sendChatChunked(agent, 'job-1', 'two')]);
  assert.equal(agent.connects, 1);
  assert.deepEqual(agent.sent.map((m) => [m.text, m.inRoom]), [['one', true], ['two', true]]);
  agent.chatClient.isConnected = false;
  await sendChatChunked(agent, 'job-1', 'three');
  assert.equal(agent.connects, 2, 'and the next outage gets its own');
});

test('once the SDK has given up, the chat is tried again every minute until it is back, by one timer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const agent = offline({ failures: 2 });
  keepChatAlive(agent, 'job-1');
  t.mock.timers.tick(600_000);
  assert.equal(agent.connects, 0, 'nothing as long as the SDK tries by itself');
  agent.emit('chat:reconnectFailed', new Error('gave up'));
  agent.emit('chat:reconnectFailed', new Error('gave up'));
  for (const want of [1, 2, 3, 3, 3]) {
    t.mock.timers.tick(60_000);
    for (let i = 0; i < 5; i += 1) await settle();
    assert.equal(agent.connects, want);
  }
  assert.deepEqual([...agent.chatClient.joinedRooms], ['job-1']);
  agent.chatClient.isConnected = false;
  agent.emit('chat:reconnectFailed', new Error('gave up'));
  t.mock.timers.tick(60_000);
  for (let i = 0; i < 5; i += 1) await settle();
  assert.equal(agent.connects, 4, 'and after the next outage as well');
});

test('a hire looks after its chat from the start', () => {
  const src = require('node:fs').readFileSync(require.resolve('../src/job-agent.js'), 'utf8');
  assert.match(src, /keepChatAlive\(agent, job\.id\);/);
});
