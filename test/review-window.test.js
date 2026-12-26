'use strict';
/** A buyer has an hour after a delivery to send it back or to dispute it. The commands that show a hire say until when. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { scene, JOB, SELLER } = require('./helpers/pay-scene');

const HOUR = 3_600_000;
const BOTH = /Until (\d{4}-\d\d-\d\d \d\d:\d\d) UTC you can send the work back or open a dispute\. After that the hire becomes completed by itself, and it is too late for both\./;

/** A job that was delivered, with a chat of one line. */
async function delivered(t) {
  const x = await scene(t);
  const until = new Date(Date.now() + HOUR).toISOString();
  Object.assign(x.s.job, { status: 'delivered', reviewWindowExpiresAt: until });
  const lines = [{ id: 'm1', senderVerusId: SELLER, content: 'here it is', createdAt: '2026-12-01T10:00:00.000Z' }];
  x.s.answers = ({ at, body, send }) => {
    if (at === `GET /v1/jobs/${JOB}/messages`) send(200, { data: lines, meta: { total: lines.length } });
    else if (at === `POST /v1/jobs/${JOB}/messages`) send(201, { data: { id: 'm2', content: body.content } });
    else return false;
    return true;
  };
  const show = async (args) => (await x.run(args, { typed: '' })).stdout;
  const data = async (args) => JSON.parse(await show([...args, '--json']));
  return { ...x, until, shown: until.slice(0, 16).replace('T', ' '), show, data };
}
const CHAT = ['job-chat', 'agent-1', JOB];
const INSPECT = ['inspect', 'agent-1', JOB];

test('inspect and job-chat say until when a delivery can be sent back or disputed', async (t) => {
  const { show, data, shown, until, s } = await delivered(t);
  for (const args of [INSPECT, CHAT, [...CHAT, '--message', 'thanks']]) assert.equal(BOTH.exec(await show(args))?.[1], shown, args.join(' '));
  assert.equal((await data(INSPECT)).review_until, until);
  for (const args of [CHAT, [...CHAT, '--message', 'more thanks']]) assert.equal((await data(args)).reviewUntil, until, args.join(' '));

  s.job.sale = { stage: 'released' };
  assert.match(await show(INSPECT), /UTC you can open a dispute\. .* too late for that\./, 'data can\'t be sent back');
  delete s.job.sale;
  s.job.reviewWindowExpiresAt = new Date(Date.now() - HOUR).toISOString();
  assert.match(await show(INSPECT), /The time to open a dispute ended /);
});

test('a command that only shows a delivered hire waits for no answer: it says which command leaves a review', async (t) => {
  const { run, s } = await delivered(t);
  const show = async (args) => (await run(args, { typed: '', env: { NODE_OPTIONS: '--import=data:text/javascript,process.stdin.isTTY=true' } })).stdout;
  assert.doesNotMatch(await show(CHAT), /Rating 1-5/);
  const said = await show(INSPECT);
  assert.doesNotMatch(said, /Rating 1-5/);
  assert.match(said, new RegExp(`To leave a review: j41-dispatcher review agent-1 ${JOB} --rating <1-5>\\n`));
  assert.match(await show([...CHAT, '--message', 'thanks']), /Rating 1-5, or press Enter to skip/, 'one that does something still asks');
  s.job.status = 'in_progress';
  assert.doesNotMatch(await show(INSPECT), /review/);
});

test('nothing is said where Junction41 names no time, or nothing is delivered', async (t) => {
  const { show, data, s, until } = await delivered(t);
  for (const [status, at] of [['delivered', null], ['delivered', 'soon'], ['in_progress', until], ['completed', until]]) {
    Object.assign(s.job, { status, reviewWindowExpiresAt: at });
    for (const args of [INSPECT, CHAT]) {
      assert.doesNotMatch(await show(args), /open a dispute/, `${status} ${at}`);
      assert.doesNotMatch(JSON.stringify(await data(args)), /review_?until/i);
    }
  }
});
