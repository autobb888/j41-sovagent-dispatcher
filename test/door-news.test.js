'use strict';
// When the door may trust that somebody tells it: a purchase is asked about every five minutes then, and every 30 seconds otherwise (src/door/follower.js).
const HOME = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'j41-door-news-'));
process.env.HOME = HOME;
require('node:os').homedir = () => HOME;
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const cli = require('../src/cli.js');

test.after(() => require('node:fs').rmSync(HOME, { recursive: true, force: true }));

test('only webhooks tell a buyer of a hire: the chat says nothing of a hire whose room it isn\'t in, and it is in those of hires that are sold', () => {
  const { hasNews } = cli.doorPartsOf({ agents: [], webhooksOn: new Set(['with-webhooks']), chats: new Map([['with-a-chat', { isConnected: true }]]) });
  assert.deepEqual(['with-webhooks', 'with-a-chat', 'with-nothing'].map(hasNews), [true, false, false]);
  assert.equal(cli.doorPartsOf({ agents: [] }).hasNews('with-nothing'), false);
});
