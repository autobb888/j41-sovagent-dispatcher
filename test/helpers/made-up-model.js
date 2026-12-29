'use strict';
/**
 * A model over loopback that answers with what it was asked. `prompts`: every call, with the names of the `tools` that it had. `hold`: what contains this waits until
 * it is null again. Where `answer` gives { tool, args } and not a text, the model uses that tool.
 */
const http = require('node:http');

async function madeUpModel(t, { listenAt = [0, '127.0.0.1'] } = {}) {
  const m = { prompts: [], tokens: 10, hold: null, isAway: false, answer: (asked) => `Answer to: ${asked}` };
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const { messages, tools = [] } = JSON.parse(body || '{"messages":[{"content":""}]}');
    const asked = messages.at(-1).content;
    m.prompts.push({ asked, messages, tools: tools.map((x) => x.function.name) });
    while (m.hold && asked.includes(m.hold)) await new Promise((go) => { setTimeout(go, 10); });
    if (m.isAway) { res.writeHead(503); res.end('{}'); return; }
    const is = m.answer(asked, messages, tools);
    const message = typeof is === 'string' ? { content: is } : { content: null, tool_calls: [{ id: `call-${m.prompts.length}`, type: 'function', function: { name: is.tool, arguments: JSON.stringify(is.args) } }] };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', ...message }, finish_reason: 'stop' }], usage: { prompt_tokens: m.tokens - 3, completion_tokens: 3, total_tokens: m.tokens } }));
  });
  server.keepAliveTimeout = 600_000; // else a request of a busy machine meets a connection that is just being closed
  await new Promise((go) => { server.listen(...listenAt, go); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  m.url = typeof server.address() === 'object' ? `http://127.0.0.1:${server.address().port}/v1` : null;
  m.asked = (text) => m.prompts.filter((p) => p.asked.includes(text)).length;
  return m;
}

module.exports = { madeUpModel };
