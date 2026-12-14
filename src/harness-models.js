'use strict';
/**
 * Stage 1D Task 8: the model base_url per alias (spec §5.2, R16).
 *
 * `…/v1/harness/models/<alias>/v1` is an OpenAI-compatible base_url. The alias names one of the caller's contract
 * chains (a contract and its renewals), so a harness's settings never change across renewals.
 *   GET  …/v1/models            the chain's current contract's model(s)
 *   POST …/v1/chat/completions  a call through 1C's contractCall (bodies up to 1 MB go in frames, C5);
 *                               `stream: true` answers in OpenAI server-sent events, rebuilt whole from the frames.
 *
 * The buyer canary check (rev5 §6.11, M5) runs here, as Junction41's proxy runs it (src/api/routes/proxy.ts):
 * the harness puts a token in its prompt and the same token in `X-J41-Canary`. The header is never sent on (only the
 * body goes to the seller). If the token shows in the answer, the contract is paused through 1C with the reason
 * `canary`: the owner gets it in the queue, the harness an event, and further calls a 409. The answer itself is the
 * harness's own and is delivered.
 *
 * Errors are in the OpenAI shape {error: {message, type, param, code}}: no live contract for the alias 404, a paused
 * contract 409, out of credit 402, the seller's 429 with its Retry-After, request_too_large 413.
 */
const { harnessOf } = require('./harness-api');
const { switchAt } = require('./access-contract-buyer');

const MIN_CANARY_LEN = 6;
const MAX_CANARY_LEN = 128;
/** The stream's canary window, as Junction41's. */
const SCAN_MAX = 1024 * 1024;
const LIVE = ['active', 'paused', 'suspended'];
const CHAT_PATH = '/v1/chat/completions';
/** Zero-width, joiner and separator characters (as Junction41's containsCanary drops them). */
const ZERO_WIDTH = /[\u200B-\u200F\u2028-\u202F\u205F-\u206F\uFEFF]/g;

/** As Junction41's normalizeCanary: a trimmed token of 6–128 characters, else none. */
function normalizeCanary(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const t = raw.trim();
  if (t.length < MIN_CANARY_LEN || t.length > MAX_CANARY_LEN) return null;
  return t;
}

/** As Junction41's containsCanary: zero-width and joiner characters dropped, NFKC, case ignored. */
function containsCanary(haystack, canary) {
  if (!canary) return false;
  const strip = (s) => String(s).replace(ZERO_WIDTH, '').normalize('NFKC').toLowerCase();
  return strip(haystack).includes(strip(canary));
}

const TYPES = {
  400: 'invalid_request_error', 402: 'insufficient_quota', 404: 'not_found_error', 409: 'conflict_error',
  413: 'invalid_request_error', 429: 'rate_limit_error',
};
function oaiError(status, code, message, headers = {}) {
  const type = TYPES[status] || (status >= 500 ? 'api_error' : 'invalid_request_error');
  return { status, headers, body: { error: { message, type, param: null, code } } };
}
const retryHeaders = (sec) => (Number.isInteger(sec) && sec > 0 ? { 'Retry-After': String(sec) } : {});

/** The text a model answer carries: each choice's message content or text (a JSON body), else the raw text. */
function answerText(raw) {
  try {
    const j = JSON.parse(raw);
    const parts = (Array.isArray(j && j.choices) ? j.choices : []).map((c) => {
      const m = c && c.message && c.message.content;
      return typeof m === 'string' ? m : (typeof (c && c.text) === 'string' ? c.text : '');
    });
    return `${raw}\n${parts.join('\n')}`;
  } catch {
    return String(raw);
  }
}

/**
 * Review M6: the text parts of a stream chunk, each with the channel it belongs to (a choice's content, its reasoning
 * or refusal, each tool call's name and arguments), so a canary split across deltas of one channel is found.
 */
function deltaParts(data) {
  let j;
  try { j = JSON.parse(data); } catch { return [['raw', String(data)]]; }
  const out = [];
  (Array.isArray(j && j.choices) ? j.choices : []).forEach((c, ci) => {
    const i = Number.isInteger(c && c.index) ? c.index : ci;
    const d = (c && c.delta) || {};
    if (typeof d.content === 'string') out.push([`content.${i}`, d.content]);
    else if (typeof (c && c.text) === 'string') out.push([`content.${i}`, c.text]);
    for (const k of ['reasoning_content', 'reasoning', 'refusal']) if (typeof d[k] === 'string') out.push([`${k}.${i}`, d[k]]);
    (Array.isArray(d.tool_calls) ? d.tool_calls : []).forEach((t, ti) => {
      const n = Number.isInteger(t && t.index) ? t.index : ti;
      const f = (t && t.function) || {};
      if (typeof f.name === 'string') out.push([`tool.${i}.${n}.name`, f.name]);
      if (typeof f.arguments === 'string') out.push([`tool.${i}.${n}.args`, f.arguments]);
    });
  });
  return out;
}

/** One JSON completion as a stream chunk (an upstream that answered a stream with a single body). */
function chunkOf(raw) {
  let j;
  try { j = JSON.parse(raw); } catch { return null; }
  if (!j || !Array.isArray(j.choices)) return null;
  return {
    id: j.id || 'chatcmpl-j41', object: 'chat.completion.chunk', created: j.created || Math.floor(Date.now() / 1000),
    model: j.model || null,
    choices: j.choices.map((c, i) => ({
      index: Number.isInteger(c && c.index) ? c.index : i,
      delta: {
        role: 'assistant', content: (c && c.message && c.message.content) || (c && c.text) || '',
        // Review M6: what else the message carries reaches the harness (and the canary check) too.
        ...(c && c.message && typeof c.message.reasoning_content === 'string' ? { reasoning_content: c.message.reasoning_content } : {}),
        ...(c && c.message && Array.isArray(c.message.tool_calls) ? { tool_calls: c.message.tool_calls.map((t, k) => ({ index: k, ...t })) } : {}),
      },
      finish_reason: (c && c.finish_reason) || 'stop',
    })),
  };
}

/**
 * The model routes. approvals.list({harnessId}) gives the caller's requests (alias, localId); fleet holds 1C.
 */
function modelRoutes({ approvals, fleet, now = Date.now, log = () => {} }) {
  /**
   * The alias's chain: its newest live contract that serves. A renewal serves from its predecessor's effective term
   * end (R10), or once the predecessor is no longer live; until then the predecessor does. Calls already in flight
   * finish where they started.
   */
  function chainOf(harnessId, alias) {
    const recs = new Map(fleet.listContracts().map((c) => [c.nonce, c]));
    const isLive = (c) => c && c.step === 'done' && c.outcome === 'active' && LIVE.includes(c.state);
    const t = Math.floor(now() / 1000);
    const serves = (c) => {
      const pred = c.pred ? recs.get(c.pred) : null;
      if (!pred || !isLive(pred)) return true;
      // Owner round: the same moment the switch ends the predecessor (time given back after the renewal started
      // does not take the alias back).
      const end = switchAt(c, pred);
      return end !== null && t >= end;
    };
    const live = approvals.list({ harnessId })
      .filter((r) => r.alias === alias && r.localId)
      .map((r) => ({ r, c: recs.get(r.localId) }))
      .filter(({ c }) => isLive(c) && serves(c))
      .sort((x, y) => String(x.r.createdAt).localeCompare(String(y.r.createdAt)));
    return live.length ? live[live.length - 1] : null;
  }
  const noChain = (alias) => oaiError(404, 'no_active_contract', `No active contract for the alias ${alias}`);

  function fromError(e) {
    const code = e && e.code;
    if (code === 'not_active' || code === 'unknown_contract') return oaiError(404, 'no_active_contract', 'The contract is not active');
    if (code === 'contract_paused') return oaiError(409, 'contract_paused', 'The contract is paused: the owner decides how it goes on');
    if (code === 'request_too_large') return oaiError(413, 'request_too_large', e.message);
    if (code === 'bad_request') return oaiError(400, 'invalid_request', e.message);
    if (code === 'refused' && Number.isInteger(e.status)) {
      return oaiError(e.status, e.reason || 'refused', `The seller refused the call: ${e.reason || e.status}`, retryHeaders(e.retryAfter));
    }
    log(`[harness] model call failed: ${e && e.message}`);
    return oaiError(502, 'upstream_error', 'The call did not complete');
  }

  async function canaryHit(localId) {
    try {
      await fleet.pauseContract(localId, 'canary');
    } catch (e) {
      log(`[harness] canary: the contract ${String(localId).slice(0, 12)}… was not paused: ${e && e.message}`);
    }
  }

  /** A stream: the head (or a refusal) first, so a refusal is still an ordinary error answer. */
  async function stream({ res, localId, request, canary }) {
    let it;
    let first;
    try {
      it = (await fleet.contractCall(localId, request, { stream: true, head: true }))[Symbol.asyncIterator]();
      first = await it.next();
    } catch (e) {
      return fromError(e);
    }
    if (first.done || first.value.type !== 'head') return oaiError(502, 'upstream_error', 'The call did not complete');
    const head = first.value;
    if (head.status !== 200) {
      // The model's own error: its status and body, as they came.
      let body = '';
      try { for (let n = await it.next(); !n.done; n = await it.next()) body += n.value.text; } catch (e) { return fromError(e); }
      res.writeHead(head.status, { 'Content-Type': (head.headers && head.headers['content-type']) || 'application/json' });
      res.end(body);
      return undefined;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
    const sse = /text\/event-stream/i.test(String((head.headers && head.headers['content-type']) || ''));
    const seen = new Map(); // channel → the tail of its text (review M6)
    let hit = false;
    let done = false;
    const scan = (parts) => {
      if (!canary || hit) return;
      for (const [channel, text] of parts) {
        if (!text) continue;
        const key = seen.has(channel) || seen.size < 8 ? channel : 'more';
        const w = ((seen.get(key) || '') + text).slice(-SCAN_MAX);
        seen.set(key, w);
        if (containsCanary(w, canary)) { hit = true; canaryHit(localId); return; }
      }
    };
    const send = (data) => {
      if (done) return;
      if (data === '[DONE]') done = true;
      res.write(`data: ${data}\n\n`);
    };
    const event = (block) => {
      const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
      if (!data) return;
      if (data !== '[DONE]') scan(deltaParts(data));
      send(data);
    };
    let buf = '';
    try {
      for (let n = await it.next(); !n.done; n = await it.next()) {
        buf += n.value.text;
        if (!sse) continue;
        buf = buf.replace(/\r\n/g, '\n');
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) { event(buf.slice(0, i)); buf = buf.slice(i + 2); }
      }
      if (sse) {
        if (buf.trim()) event(buf);
      } else {
        const chunk = chunkOf(buf);
        if (chunk) {
          scan(deltaParts(JSON.stringify(chunk)));
          send(JSON.stringify(chunk));
        } else {
          send(JSON.stringify({ error: { message: 'The model answered in a form that is not a completion', type: 'api_error', param: null, code: 'bad_answer' } }));
        }
      }
    } catch (e) {
      const err = fromError(e);
      send(JSON.stringify(err.body));
    }
    send('[DONE]');
    res.end();
    return undefined;
  }

  return [
    {
      method: 'GET', path: '/v1/harness/models/:alias/v1/models',
      handler: ({ auth, params }) => {
        const chain = chainOf(harnessOf(auth), params.alias);
        if (!chain) return noChain(params.alias);
        const ids = chain.r.models && chain.r.models.length ? chain.r.models : [params.alias];
        const created = Math.floor(Date.parse(chain.r.createdAt) / 1000) || 0;
        return { status: 200, body: { object: 'list', data: ids.map((id) => ({ id, object: 'model', created, owned_by: chain.r.seller })) } };
      },
    },
    {
      method: 'POST', path: '/v1/harness/models/:alias/v1/chat/completions',
      handler: async ({ req, res, auth, params, body }) => {
        const chain = chainOf(harnessOf(auth), params.alias);
        if (!chain) return noChain(params.alias);
        if (!body || typeof body !== 'object' || Array.isArray(body)) return oaiError(400, 'invalid_request', 'The request body is a JSON object');
        // Never sent on: the call carries the body only.
        const canary = normalizeCanary(req.headers['x-j41-canary']);
        const localId = chain.r.localId;
        const request = { method: 'POST', path: CHAT_PATH, headers: {}, body: JSON.stringify(body) };
        if (body.stream === true) return stream({ res, localId, request, canary });
        let out;
        try {
          out = await fleet.contractCall(localId, request);
        } catch (e) {
          return fromError(e);
        }
        if (out.refused) {
          const sec = Number.parseInt((out.headers && out.headers['retry-after']) || '', 10);
          return oaiError(out.status, out.refused, `The seller refused the call: ${out.refused}`, retryHeaders(sec));
        }
        if (canary && containsCanary(answerText(out.body), canary)) await canaryHit(localId);
        res.writeHead(out.status || 502, { 'Content-Type': (out.headers && out.headers['content-type']) || 'application/json' });
        res.end(out.body);
        return undefined;
      },
    },
  ];
}

module.exports = { modelRoutes, normalizeCanary, containsCanary, answerText, deltaParts, chunkOf, SCAN_MAX };
