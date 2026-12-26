'use strict';
/**
 * Asks a model one small question: is it there, and does it take our calls? It is asked the way a hire asks (executors/model-call.js),
 * so what a provider doesn't take is learned here, before a buyer waits for it. Anything but an answer in the form of OpenAI's chat is
 * ok: false.
 */
const { callLearning, endedAtLimit, isSizeRefused } = require('./executors/model-call.js');
const { learnedOf, remember } = require('./model-learned.js');

/** For a sovagent that works with tools: does its model take any at all? */
const TINY_TOOL = { type: 'function', function: { name: 'look', description: 'Looks something up.', parameters: { type: 'object', properties: {} } } };
/** Enough for a word. A model that thinks first isn't broken because it needs more: an answer that ends at the limit counts too. */
const FEW_TOKENS = 16;
const MOST_BYTES = 64 * 1024;

/**
 * @param {{baseUrl: string, model: string, apiKey?: string, customHeaders?: object, tools?: boolean}} llmConfig   `tools`: it is to use some
 * @returns {Promise<{ok, latencyMs, status, error, detail, refused}>} `detail`: what its server says to a refusal; `refused`: what it still
 *   refuses after all that was tried, 'tools' where it takes none
 */
async function probeLLM(llmConfig, opts = {}) {
  const { baseUrl, model, apiKey, customHeaders, tools } = llmConfig || {};
  const timeoutMs = opts.timeoutMs ?? 15000;
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (!baseUrl || !model) return { ok: false, latencyMs: 0, status: null, error: 'missing baseUrl/model' };
  const headers = { 'Content-Type': 'application/json', 'User-Agent': 'j41-agent/1.0' };
  if (customHeaders) Object.assign(headers, customHeaders);
  else if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;

  const send = async (body) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`${baseUrl}/chat/completions`, { method: 'POST', headers, signal: controller.signal, body: JSON.stringify(body) });
      let text = null;
      try { text = String(await res.text()).slice(0, MOST_BYTES); } catch (e) { if (res.ok && typeof res.text === 'function') throw e; /* the status says it */ }
      const isAnswer = res.ok ? text === null || isChatAnswer(text) : endedAtLimit(text);
      return { ok: isAnswer, status: res.status ?? null, text: text ?? '', error: isAnswer ? null : res.ok ? 'no answer of a model came back from this address' : `http ${res.status}` };
    } catch (e) {
      const why = e?.cause?.message; // "fetch failed" alone says nothing
      return { ok: false, status: null, text: '', error: e && e.message ? `${e.message}${why ? ` (${why})` : ''}` : String(e) };
    } finally {
      clearTimeout(timer);
    }
  };

  const start = Date.now();
  const answer = await callLearning(send, {
    baseUrl, model, messages: [{ role: 'user', content: 'ping' }], tools: tools ? [TINY_TOOL] : [], maxTokens: FEW_TOKENS, temperature: 0.6, learned: learnedOf(baseUrl, model),
  }, { mayGuess: true });
  if (answer.learned) remember(baseUrl, model, answer.learned);
  if (isSizeRefused(answer)) answer.refused = null; // this question's few tokens don't suit it: that is no word about the calls of a hire
  // Some say the wrong key back.
  const said = apiKey && apiKey.length > 4 ? answer.text.split(apiKey).join('…') : answer.text;
  const isAboutTools = !answer.ok && tools && [400, 404, 422].includes(answer.status) && (['tools', 'reasoning_effort'].includes(answer.refused) || /(?<!\w)tools?(?!\w)|function.?call/i.test(answer.text));
  return { ok: answer.ok, latencyMs: Date.now() - start, status: answer.status, error: answer.error, detail: answer.ok ? '' : said.slice(0, 2000), refused: isAboutTools ? 'tools' : answer.refused ?? null };
}

/** A web page answers 200 too. */
function isChatAnswer(text) {
  try { return Array.isArray(JSON.parse(text)?.choices); } catch { return false; }
}

module.exports = { probeLLM };
