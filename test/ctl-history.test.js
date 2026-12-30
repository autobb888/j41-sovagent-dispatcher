'use strict';
/** `ctl history`: the sealed hires that this computer's sovagents sold stand in it, with their state at Junction41, and none of their words. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { handleCommand } = require('../src/control');
const { historyLines } = require('../src/sealed-hires/history');
const { dispatcher, until } = require('./helpers/sealed-dispatcher');
const { BUYER } = require('./helpers/sealed-scene');

test('sealed hires are listed, the newest first: number, kind, sovagent, buyer, state and day', async (t) => {
  const d = await dispatcher(t);
  const [one, two] = d.sovagents;
  const jobs = [await d.buy(one, 'Translate my divorce papers.'), await d.buy(two, 'Another secret.')];
  await d.poll();
  await until(() => jobs.every((job) => job.accepted));
  jobs[0].status = 'completed';
  const state = { sealedHires: d.service };
  const statesOf = async (a) => new Map([...d.j41.jobs.values()].filter((j) => j.seller === a.iAddress).map((j) => [j.id, j.status]));
  const ask = (cmd = {}, handlers = { statesOf }) => handleCommand({ action: 'history', ...cmd }, state, handlers, Date.now());

  const { sealed, jobs: readable } = await ask();
  assert.deepEqual(readable, []);
  assert.deepEqual(sealed.map(({ at, ...h }) => h), [
    { jobId: jobs[1].id, kind: 'work', agentId: 'two', buyer: BUYER, state: jobs[1].status },
    { jobId: jobs[0].id, kind: 'work', agentId: 'one', buyer: BUYER, state: 'completed' },
  ]);
  assert.ok(sealed.every(({ at }) => Math.abs(Date.now() - Date.parse(at)) < 60_000));
  const text = historyLines(sealed).join('\n');
  assert.match(text, new RegExp(`${sealed[1].at.slice(0, 10)} \\d\\d:\\d\\d UTC +work +one +done +${BUYER} +${jobs[0].id}`));
  assert.doesNotMatch(JSON.stringify(sealed) + text, /divorce|secret/);

  assert.deepEqual((await ask({ limit: 1 })).sealed.map((h) => h.jobId), [jobs[1].id]);
  const away = (await ask({}, { statesOf: async () => { throw new Error('away'); } })).sealed;
  assert.deepEqual(away.map((h) => h.state), [null, null]);
  assert.match(historyLines(away)[0], / not known now /);
  const began = Date.now();
  assert.equal((await ask({}, { statesOf: () => new Promise(() => {}) })).sealed.length, 2, 'and one that says nothing at all');
  assert.ok(Date.now() - began < 4500, 'before the socket gives up, after 5 seconds');
  assert.deepEqual((await handleCommand({ action: 'history' }, {}, {}, 0)).sealed, []);
});
