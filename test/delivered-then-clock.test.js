'use strict';
/**
 * A worker that has delivered only waits for what the buyer says. The job clock ends that wait: the job is done, not failed,
 * and a dispute or a rework that comes later finds a worker. Real dispatcher and workers.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createStandin, until } = require('./helpers/standin-j41');

const A = 'aaaaaaaa-1111-4111-8111-111111111111';
const CLOCK = 12; // seconds
const ENDED = /Process for job \S+ stopped \(exit (\d+)\)/g;

test('delivered, and then the job clock: done, no error, and the dispute and the rework after it find a worker', async (t) => {
  const s = await createStandin({ config: { jobTimeoutMin: CLOCK / 60 } });
  t.after(() => s.close());
  const job = s.addJob(A);
  const d = await s.start();
  const ends = () => [...d.out.matchAll(ENDED)].map((m) => m[1]);
  const deliveries = () => s.calls('deliverJob', A).length;
  const reworks = (why) => s.st.prompts.filter((p) => p.asked.includes(why)).length;
  await until('the first work', () => s.seller(A).some((x) => x === 'Answer to: Write a haiku about rain'), 45000);
  job.status = 'delivered'; // the buyer ended the session
  await until('the delivery', () => deliveries() === 1);
  await until('the clock to end the worker', () => ends().length === 1, (CLOCK + 25) * 1000);
  const health = JSON.stringify(await d.health());
  assert.deepEqual(ends(), ['0'], d.out.slice(-1500));
  assert.doesNotMatch(d.out, /Retrying job|container\.died|Job timeout!/);
  assert.doesNotMatch(health, /exited with code/);
  assert.equal(s.calls('submitAttestation').length, 1, 'one deletion is attested');
  assert.equal(s.read('pending-refunds.json'), null);

  // A rework, and nobody is there.
  Object.assign(job, { status: 'rework', dispute: { reason: 'it does not rhyme', action: 'rework' } });
  s.st.modelHold = 'it does not rhyme';
  job.resolutionWindow = -29.9; // its review window ends after 6 seconds, in the middle of the rework
  await until('the clock to run out while it works', () => /Job timeout reached, but .* a rework/.test(d.out), (CLOCK + 25) * 1000);
  s.st.modelHold = null;
  await until('the rework to be delivered', () => deliveries() === 2, 30000);
  await until('the clock to end that worker too', () => ends().length === 2, (CLOCK + 25) * 1000);
  assert.deepEqual(ends(), ['0', '0']);
  assert.equal(reworks('it does not rhyme'), 1, 'the rework is done once');
  assert.equal(deliveries(), 2);

  // A dispute, and nobody is there.
  delete job.resolutionWindow;
  Object.assign(job, { status: 'disputed', dispute: { reason: 'too short', action: 'pending', deadline_at: new Date(Date.now() + 3600_000).toISOString() } });
  await until('a worker for the dispute', () => /\[DISPUTE\] surfaced job \S+ — reason="too short"/.test(d.out), 30000);
  Object.assign(job, { status: 'rework', dispute: { ...job.dispute, action: 'rework' } });
  await until('its rework to be delivered', () => deliveries() === 3, 30000);
  await new Promise((r) => setTimeout(r, 3000));
  assert.deepEqual([reworks('too short'), deliveries(), job.status, s.workers().length], [1, 3, 'delivered', 1]);
  assert.equal(s.read('pending-refunds.json'), null);

  // The dispatcher's own clock ends a worker with SIGTERM.
  process.kill(s.workers()[0], 'SIGTERM');
  await until('it to leave', () => ends().length === 3, 30000);
  assert.deepEqual(ends(), ['0', '0', '0']);
  assert.doesNotMatch(JSON.stringify(await d.health()), /exited with code/);
});
