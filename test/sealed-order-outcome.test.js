'use strict';
/** `hire` of a sealed hire that breaks off says whether there is a job, as every other one does: `ordered` is true, false or "unknown". */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createCliScene } = require('./helpers/sealed-cli-scene');

test('a sealed order that breaks off says whether there is a job', async (t) => {
  const x = await createCliScene(t);
  const hire = async () => { const { out } = await x.hire(['--request-id', 'r-1']); return [out.code, out.ordered, out.jobId, out.requestId]; };
  const at = (wanted, say) => ({ path, stage }) => (path === wanted && stage === 'before' ? say : null);

  x.j41.lie.answer = at('/v1/jobs', { status: 409, code: 'SELLER_AWAY' });
  assert.deepEqual(await hire(), ['HIRE_ORDER_NOT_TAKEN', false, undefined, 'r-1']);
  x.j41.lie.answer = ({ path, stage }) => (path === '/v1/jobs' && stage === 'after' ? 'cut' : null);
  assert.deepEqual(await hire(), ['HIRE_ORDER_WAITS', 'unknown', undefined, 'r-1']);
  assert.equal(x.j41.jobs.size, 1);
  x.nodeIsDown = true; // it breaks off before the order goes out again
  assert.equal((await hire())[1], 'unknown', 'an earlier run may have ordered');
  x.nodeIsDown = false;
  x.j41.lie.answer = null;
  const [jobId] = x.j41.jobs.keys();
  assert.deepEqual(await hire(), ['HIRED', undefined, jobId, 'r-1']);
  x.j41.lie.answer = at(`/v1/jobs/${jobId}`, { status: 503, code: 'UNAVAILABLE' });
  assert.deepEqual((await hire()).slice(1), [true, jobId, 'r-1']);
  assert.equal(x.j41.jobs.size, 1);
});
