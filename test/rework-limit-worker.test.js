'use strict';
/** The limit of the policy's reworks, in the worker: one counts once it is delivered. Real dispatcher and worker, with a model that is away. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createStandin, until } = require('./helpers/standin-j41');

const A = 'aaaaaaaa-1111-4111-8111-222222222222';

test('a rework that never came doesn\'t count, and the one that is promised for it is done; after that the buyer hears that there is none left', async (t) => {
  const s = await createStandin({ agents: [{ id: 'agent-1', disputePolicy: { maxReworkCycles: 1 } }] });
  t.after(() => s.close());
  const job = s.addJob(A);
  const d = await s.start();
  const deliveries = () => s.calls('deliverJob', A).length;
  const complains = (reason) => Object.assign(job, { status: 'disputed', dispute: { reason, action: 'pending', deadline_at: new Date(Date.now() + 3600_000).toISOString() } });
  const isYes = () => Object.assign(job, { status: 'rework', dispute: { ...job.dispute, action: 'rework' } });
  const isHeard = (reason) => until('the dispute to be heard', () => d.out.includes(`reason=${reason.length} letters`));
  await until('the first work', () => s.seller(A).some((x) => x === 'Answer to: Write a haiku about rain'), 45000);
  job.status = 'delivered';
  await until('the delivery', () => deliveries() === 1);

  complains('it does not rhyme');
  await isHeard('it does not rhyme');
  s.st.modelCut = true;
  isYes();
  await until('that rework to fail', () => /Rework failed/.test(d.out), 60000);
  assert.equal(deliveries(), 1);

  s.st.modelCut = false;
  complains('nothing came'); // its time is over
  await isHeard('nothing came');
  isYes();
  await until('the second one to be delivered', () => deliveries() === 2, 60000);
  assert.equal(s.seller(A).some((x) => /not able to take/.test(x)), false);

  complains('too short');
  await isHeard('too short');
  isYes();
  await until('the buyer to be told', () => s.seller(A).some((x) => /not able to take another rework on this job — my published dispute policy allows 1, and 1 has been delivered\./.test(x)));
  assert.equal(deliveries(), 2);
});
