'use strict';
/**
 * One call of a model in a sealed hire, at the seller's own address.
 *
 * The line can break when the model has answered and its answer is counted already. So each call has a name, and where no answer comes it is asked again with the same one: the seller's
 * program gives the same answer then, and counts it once (proxy-answers.js). That holds for sealed hires only. A program from before them would count it twice.
 */
const TRIES = 4;
const WAIT_MS = 1000;

const parsed = (text) => { try { return JSON.parse(text); } catch { return text; } };

/**
 * Gives { status, headers, body, sessionId } and throws what the seller refuses, as `callProxied` of the SDK does.
 * @param {{url: string, apiKey: string, body: object, callId: string}} o - `callId`: the name of this call, up to 200 letters without a space
 */
async function callModel({ url, apiKey, body, callId, timeoutMs, sleep = (ms) => new Promise((go) => { setTimeout(go, ms); }) }) {
  for (let i = 1; ; i++) {
    let res = null;
    let is = null;
    try {
      res = await fetch(url, {
        method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}`, 'idempotency-key': callId }, body: JSON.stringify(body),
        ...(timeoutMs && { signal: AbortSignal.timeout(timeoutMs) }),
      });
      is = parsed(await res.text());
    } catch { res = null; }
    // A page of the tunnel or the server in front says that the line is down. What the seller's program says itself is JSON.
    if (res && !(res.status >= 500 && typeof is === 'string')) {
      const headers = Object.fromEntries(res.headers);
      if (res.ok) return { status: res.status, headers, body: is, sessionId: headers['x-j41-session'] };
      const said = is?.message ?? is?.error?.message ?? is?.error ?? `HTTP ${res.status}`;
      throw Object.assign(new Error(typeof said === 'string' ? said : JSON.stringify(said)), { statusCode: res.status, responseBody: is });
    }
    if (i === TRIES) {
      throw Object.assign(new Error(`No answer came from the seller's program. If the model has answered, that is kept for ten minutes, and the same question isn't paid twice. Ask it again with the same --job, --message and --model, and with --request-id ${callId}`), { code: 'CHAT_NO_ANSWER', callId });
    }
    await sleep(WAIT_MS * i);
  }
}

module.exports = { callModel };
