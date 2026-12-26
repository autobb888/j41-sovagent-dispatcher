'use strict';
/** The real `job-chat`, in its own process, against a fake Junction41 that loses answers. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { scene, JOB, BUYER, SELLER } = require('./helpers/pay-scene');

/** A chat in the scene. `how` is what becomes of the next message: null, 'cut' (it arrives, its answer doesn't), 'refused'. */
async function chatScene(t) {
  const x = await scene(t);
  const chat = { lines: [], how: null, posts: 0, unreadable: false };
  x.s.job.status = 'in_progress';
  x.s.answers = ({ at, body, query, send, req }) => {
    if (at === `GET /v1/jobs/${JOB}/messages`) {
      if (chat.unreadable) { req.socket.destroy(); return true; }
      const [limit, offset] = ['limit', 'offset'].map((k) => Number(query.get(k)));
      send(200, { data: chat.lines.slice(offset, offset + limit), meta: { total: chat.lines.length } });
      return true;
    }
    if (at !== `POST /v1/jobs/${JOB}/messages`) return false;
    chat.posts += 1;
    if (chat.how === 'refused') { send(403, { error: { code: 'FORBIDDEN', message: 'no' } }); return true; }
    const line = { id: `m${chat.lines.length + 1}`, senderVerusId: BUYER, content: body.content, signature: body.signature, signed: true, createdAt: new Date().toISOString() };
    chat.lines.push(line);
    if (chat.how === 'cut') { chat.unreadable = true; req.socket.destroy(); } else send(201, { data: line });
    return true;
  };
  /** `job-chat` has no --yes. */
  const run = async (args) => {
    const r = await x.run([...args, '--json'], { typed: '' });
    return { ...r, out: JSON.parse(r.stdout) };
  };
  return { ...x, chat, run, plain: (args) => x.run(args, { typed: '' }) };
}

test('job-chat --json: every answer says whether the message was sent, and one that is unknown isn\'t sent twice', async (t) => {
  const { run, chat } = await chatScene(t);
  const say = ['job-chat', 'agent-1', JOB, '--message', 'five more, please'];
  chat.how = 'refused';
  const refused = await run(say);
  assert.deepEqual([refused.status, refused.out.code, refused.out.sent, refused.out.jobId], [1, 'JOB_CHAT_FAILED', false, JOB]);
  chat.how = 'cut';
  const lost = await run(say);
  assert.deepEqual([lost.status, lost.out.code, lost.out.sent, lost.out.jobId], [1, 'JOB_CHAT_UNKNOWN', 'unknown', JOB], JSON.stringify(lost.out));
  Object.assign(chat, { how: null, unreadable: false });
  const again = await run(say);
  assert.deepEqual([again.status, again.out.code, again.out.sent, again.out.alreadySent, chat.posts], [0, 'JOB_CHAT', true, true, 2], JSON.stringify(again.out));
  const more = await run(say);
  assert.deepEqual([more.out.sent, more.out.alreadySent, chat.lines.length, more.out.readers], [true, undefined, 2, ['Junction41 can read this hire']]);
});

test('job-chat without --message shows the chat, and nothing in it can move the cursor', async (t) => {
  const { run, plain: show, chat } = await chatScene(t);
  chat.lines.push(
    { id: 'm1', senderVerusId: SELLER, content: 'hello\nthere \u001b[2Jagain', createdAt: '2026-12-01T10:00:00.000Z' },
    { id: 'm2', senderVerusId: BUYER, content: 'thanks', createdAt: '2026-12-01T10:01:00.000Z' },
  );
  const { out, status } = await run(['job-chat', 'agent-1', JOB]);
  assert.deepEqual([status, out.code, out.total, out.lines.map((l) => [l.from, l.text])], [0, 'JOB_CHAT_LINES', 2, [['seller', 'hello\nthere \u001b[2Jagain'], ['buyer', 'thanks']]]);
  const plain = await show(['job-chat', 'agent-1', JOB]);
  assert.match(plain.stdout, /10:00:00\.000Z seller: hello\n│ there {2}\[2Jagain\n.*buyer: thanks/);
  assert.ok(!plain.stdout.includes('\u001b[2J'));
  assert.equal(chat.posts, 0);
});
