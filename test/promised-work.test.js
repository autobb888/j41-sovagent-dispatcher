'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { promisedUntil, isLate, promisedLine } = require('../src/promised-work');
const { scene, JOB, SELLER } = require('./helpers/pay-scene');
const { TELL } = require('./helpers/promised-work');

const AT = '2026-12-30T10:00:00.000Z';
const NOW = Date.parse(AT);

test('the seller\'s time for the work that they promised: only where it is theirs that runs', () => {
  assert.equal(promisedUntil({ deadline_owner: 'seller', deadline_at: '2026-12-30T10:00:00Z' }), AT);
  for (const is of [null, {}, { deadline_owner: 'buyer', deadline_at: AT }, { deadline_owner: 'seller', deadline_at: null }, { deadline_owner: 'seller', deadline_at: 'soon' }]) assert.equal(promisedUntil(is), null, JSON.stringify(is));
});

test('it is late from that moment on, and never while it hasn\'t begun', () => {
  assert.deepEqual([isLate(AT, NOW - 1), isLate(AT, NOW), isLate(null, NOW)], [false, true, false]);
});

test('a person reads from when they can complain anew, and with which command', () => {
  const o = { complain: 'j41-dispatcher dispute one 1234 --reason "..."' };
  assert.match(promisedLine(AT, { ...o, now: NOW - 1 }), /has until 2026-12-30 10:00 UTC for it\. If it isn't there then, you can complain anew\.$/);
  assert.match(promisedLine(AT, { ...o, now: NOW }), /it isn't there\. You can complain anew: j41-dispatcher dispute one 1234 --reason "\.\.\."$/);
  assert.match(promisedLine(null, o), /begins once it is paid/);
});

test('inspect, job-chat and dispute say from when a hire that Junction41 can read can be complained about anew', async (t) => {
  const { s, run } = await scene(t);
  const lines = [{ id: 'm1', senderVerusId: SELLER, content: 'I do it again', createdAt: '2026-12-01T10:00:00.000Z' }];
  const until = new Date(Date.now() + 3600_000).toISOString();
  const deadline = { deadline_owner: 'seller', deadline_at: until };
  let isAway = false;
  Object.assign(s.job, { status: 'rework' });
  s.answers = ({ at, body, send }) => {
    if (at === `GET /v1/jobs/${JOB}/dispute`) send(isAway ? 503 : 200, isAway ? { error: { code: 'AWAY', message: 'away' } } : { dispute: { action: 'rework', rework_accepted: true }, ...deadline });
    else if (at === `POST /v1/jobs/${JOB}/dispute`) send(409, { error: { code: 'INVALID_STATUS', message: 'The work is being done again.' } });
    else if (at === `GET /v1/jobs/${JOB}/messages`) send(200, { data: lines, meta: { total: lines.length } });
    else if (at === `POST /v1/jobs/${JOB}/messages`) send(201, { data: { id: 'm2', content: body.content } });
    else return false;
    return true;
  };
  const [INSPECT, CHAT] = [['inspect', 'agent-1', JOB], ['job-chat', 'agent-1', JOB]];
  const show = async (args) => (await run(args, { typed: '' })).stdout;
  const data = async (args) => JSON.parse(await show([...args, '--json']));
  const inTime = `has until ${until.slice(0, 16).replace('T', ' ')} UTC for it. If it isn't there then, you can complain anew.`;
  for (const args of [INSPECT, CHAT, [...CHAT, '--message', 'thanks']]) assert.ok((await show(args)).includes(inTime), args.join(' '));
  assert.deepEqual([(await data(INSPECT)).dispute_from, (await data(CHAT)).disputeFrom, (await data([...CHAT, '--message', 'more thanks'])).disputeFrom], [until, until, until]);
  const no = await data(['dispute', 'agent-1', JOB, '--reason', 'Where is it?', '--yes']);
  assert.deepEqual([no.ok, no.message.includes('The work is being done again.'), no.message.includes(inTime)], [false, true, true], JSON.stringify(no));

  deadline.deadline_at = new Date(Date.now() - 1000).toISOString();
  assert.ok((await show(INSPECT)).includes(`it isn't there. You can complain anew: j41-dispatcher dispute agent-1 ${JOB} --reason "..."`));
  isAway = true;
  assert.doesNotMatch(await show(INSPECT), /complain anew|once it is paid/);
  assert.equal('dispute_from' in await data(INSPECT), false, 'what nobody could ask isn\'t said');
  isAway = false;
  s.job.sale = { stage: 'released' };
  assert.doesNotMatch(await show(INSPECT), /complain anew/, 'data isn\'t made again');
});

test('dispute-withdraw on the seller\'s own complaint: Junction41\'s sentence says what the buyer can do instead', async (t) => {
  const { s, run } = await scene(t);
  Object.assign(s.job, { status: 'disputed' });
  s.answers = ({ at, send }) => {
    if (at !== `POST /v1/jobs/${JOB}/dispute/withdraw`) return false;
    send(409, { error: { code: 'SELLERS_COMPLAINT', message: TELL.SELLERS_COMPLAINT } });
    return true;
  };
  const args = ['dispute-withdraw', 'agent-1', JOB, '--yes'];
  const no = JSON.parse((await run([...args, '--json'], { typed: '' })).stdout);
  assert.deepEqual([no.ok, no.message.includes(TELL.SELLERS_COMPLAINT)], [false, true], JSON.stringify(no));
  const person = await run(args, { typed: '' });
  assert.ok((person.stdout + person.stderr).includes(TELL.SELLERS_COMPLAINT), person.stderr);
});
