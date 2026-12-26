'use strict';
/**
 * Preloaded by the setup's tests: a terminal, and one provider that nobody has to pay. MODEL_AT says what it is: { at, key, models, says },
 * `says` being what it answers whatever is asked: [status, body], or 'nothing' for no connection. What it was asked goes to the file MODEL_ASKED.
 */
const fs = require('node:fs');

process.stdin.isTTY = true;
const is = JSON.parse(process.env.MODEL_AT);
const no = (status, message, code) => [status, { error: { message, code } }];

globalThis.fetch = async (url, o = {}) => {
  const body = JSON.parse(o.body);
  const key = o.headers['api-key'] ?? o.headers.Authorization?.replace('Bearer ', '') ?? '';
  fs.appendFileSync(process.env.MODEL_ASKED, `${JSON.stringify({ url: String(url), key, model: body.model, tools: Boolean(body.tools) })}\n`);
  if (is.says === 'nothing') throw new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND') });
  const [status, answer] = is.says
    ?? (String(url) !== `${is.at}/chat/completions` ? [404, '<html><body>Not found</body></html>']
      : key !== is.key ? no(401, `Incorrect API key provided: ${key}`, 'invalid_api_key')
        : !is.models.includes(body.model) ? no(404, `The model ${body.model} does not exist`, 'model_not_found')
          : [200, { choices: [{ message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }] }]);
  return new Response(typeof answer === 'string' ? answer : JSON.stringify(answer), { status });
};
