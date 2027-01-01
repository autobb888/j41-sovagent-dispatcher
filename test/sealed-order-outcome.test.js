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

test('an order that Junction41 doesn\'t take: a person reads why, with the code after it, and a program gets the code as before', async (t) => {
  const x = await createCliScene(t);
  const says = (code) => { x.j41.lie.answer = ({ path, stage }) => (path === '/v1/jobs' && stage === 'before' ? { status: 409, code } : null); };
  const NOT_TAKEN = 'Junction41 didn\'t take the order, so there is no hire, and nothing is paid';
  says('OWNER_STOPPED');
  const { out } = await x.hire(['--request-id', 'r-1']);
  assert.deepEqual([out.code, out.why, out.message], ['HIRE_ORDER_NOT_TAKEN', 'OWNER_STOPPED', `${NOT_TAKEN} (OWNER_STOPPED).`]);
  const read = await x.hire([], { typed: ['y'] });
  assert.equal(read.status, 1);
  assert.equal(read.stderr.trim().split('\n').at(-1), `❌ ${NOT_TAKEN}. The owner of this sovagent takes no new hires now. Nothing was ordered: take another one, or try again later (OWNER_STOPPED).`);
  for (const [code, words] of [['FORM_NOT_READ', /\. The seller's program can't read an order as this program makes it\. .+ \(FORM_NOT_READ\)\.$/], ['FORM_OVER', /\. Every order is sealed now, and this version of the program can't make one for this\. .+ \(FORM_OVER\)\.$/], ['SELLER_PROGRAM_TOO_OLD', /\. This seller can't take an order for this at the moment\. Nothing was ordered: .+ \(SELLER_PROGRAM_TOO_OLD\)\.$/]]) {
    says(code);
    const last = (await x.hire([], { typed: ['y'] })).stderr.trim().split('\n').at(-1);
    assert.ok(last.startsWith(`❌ ${NOT_TAKEN}. `), last);
    assert.match(last, words);
  }
  says('SOMETHING_NEW'); // a code that the SDK here has no sentence for
  assert.equal((await x.hire([], { typed: ['y'] })).stderr.trim().split('\n').at(-1), `❌ ${NOT_TAKEN} (SOMETHING_NEW).`);
  assert.equal(x.j41.jobs.size, 0);
});
