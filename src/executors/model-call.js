'use strict';
/**
 * The one place that builds a call to a model, for every provider that speaks the form of OpenAI's chat, and that learns what
 * a provider doesn't take. A refusal names the parameter: the same call goes again without it, or with its other name, until
 * it is taken or nothing is left to change. What was learned holds for that address and model.
 *
 * In `learned`, and nothing else counts there:
 *   limit             'max_tokens' or 'max_completion_tokens': under this name; false: no limit goes along
 *   temperature       false: it doesn't go along
 *   reasoning_effort  'none': this goes along; false: it doesn't
 *
 * It lies in this folder because the job image copies the folder whole. A worker gets what its dispatcher learned as
 * J41_LLM_CALL (src/model-learned.js keeps it); what the worker learns itself holds for its hire.
 */

const LIMITS = ['max_tokens', 'max_completion_tokens'];
/** Without these it would be another call: they are never left out. */
const NEVER_LEFT_OUT = new Set(['model', 'messages', 'tools']);
/** A call and at most this many more. */
const MORE_CALLS = 4;

function isOpenAI(baseUrl) {
  try { return new URL(baseUrl).hostname === 'api.openai.com'; } catch { return false; }
}

/** How the first call to this model looks, before anything was learned. */
function startingForm(baseUrl, model) {
  if (!isOpenAI(baseUrl)) return { limit: 'max_tokens' };
  // OpenAI's reference: max_tokens is deprecated and its thinking models refuse it, as they do a temperature. gpt-6-luna uses tools here only without thinking.
  return { limit: 'max_completion_tokens', temperature: false, ...(/^gpt-6-luna/.test(model) ? { reasoning_effort: 'none' } : {}) };
}

/** What was written down, as text or as it was; what isn't of the form above doesn't count. */
function readLearned(value) {
  let from = value;
  if (typeof value === 'string') { try { from = JSON.parse(value); } catch { return {}; } }
  if (!from || typeof from !== 'object') return {};
  const learned = {};
  if (from.limit === false || LIMITS.includes(from.limit)) learned.limit = from.limit;
  if (from.temperature === false) learned.temperature = false;
  if (from.reasoning_effort === false || from.reasoning_effort === 'none') learned.reasoning_effort = from.reasoning_effort;
  return learned;
}

/** The body of a call. The order of its fields is part of it: who took the calls of before gets the same bytes. */
function chatBody({ baseUrl, model, messages, tools = [], maxTokens, temperature, learned }) {
  const form = { ...startingForm(baseUrl, model), ...learned };
  return {
    model,
    messages,
    ...(form.temperature === false ? {} : { temperature }),
    ...(form.limit ? { [form.limit]: maxTokens } : {}),
    ...(form.reasoning_effort ? { reasoning_effort: form.reasoning_effort } : {}),
    ...(tools.length > 0 ? { tools } : {}),
  };
}

const NAMING = new Set(['param', 'parameter', 'loc', 'field', 'path']);
const SAYING = new Set(['message', 'msg', 'detail', 'error', 'description', 'title', 'reason']);

/** What an error in JSON names (`param`, `detail[].loc`, …) and what it says in words. */
function readRefusal(text) {
  const names = [];
  const words = [];
  let said;
  try { said = JSON.parse(text); } catch { return { names, words: String(text).replace(/<[^>]*>/g, ' ') }; }
  (function look(at, key, depth) {
    if (depth > 6) return;
    if (typeof at === 'string') {
      if (NAMING.has(key)) names.push(at);
      if (SAYING.has(key) || !key) words.push(at);
    } else if (Array.isArray(at)) {
      if (key === 'loc') names.push(at.join('.')); else for (const part of at) look(part, key, depth + 1);
    } else if (at && typeof at === 'object') for (const [k, v] of Object.entries(at)) look(v, k, depth + 1);
  }(said, '', 0));
  return { names, words: words.join('\n') };
}

/**
 * The parameter that a 400 or 422 refuses, or null. Only one that is in `body` counts, and `reasoning_effort`, which some models want
 * to be told. What the error names in a field of its own goes before what stands in its sentence.
 */
function refusedField(status, text, body) {
  if (status !== 400 && status !== 422) return null;
  const { names, words } = readRefusal(text || '');
  const ours = [...new Set([...Object.keys(body), 'reasoning_effort'])];
  const mayGo = ours.filter((f) => !NEVER_LEFT_OUT.has(f));
  const named = names.map((n) => n.split(/[^\w-]+/).find((part) => ours.includes(part))).filter(Boolean);
  if (named.length) return named.find((f) => mayGo.includes(f)) ?? named[0];
  const at = (f) => words.search(new RegExp(`(?<![\\w-])${f}(?![\\w-])`, 'i'));
  const inWords = mayGo.filter((f) => at(f) >= 0).sort((a, b) => at(a) - at(b));
  if (inWords.length) return inWords[0];
  return body.tools && /(?<!\w)tools?(?!\w)|function.?call/i.test(words) ? 'tools' : null;
}

/** Does a refusal say that the parameter itself isn't known or taken, and not that its value is wrong? */
const isAboutName = (text) => /(?:not|n't) (?:be )?(?:support|permitted|allowed|recogni[sz]ed|accept)|unsupported|unknown|unrecogni[sz]ed|unexpected|forbidden|deprecated|instead|together|at the same time/i.test(text);

/** Is the number too high for this model or this conversation? Another name doesn't help then. */
const isAboutSize = (text) => !isAboutName(text) && /too (?:large|long|high|many|big)|at most|maximum|exceed|less than|context (?:length|window|size)/i.test(text);

/**
 * What to do from now on, once `field` was refused, or null if nothing is left to change.
 * `refused`: the names of the limit that were refused in this very call, this one among them.
 */
function learn({ baseUrl, model, learned = {} }, field, { refused = new Set([field]), text = '' } = {}) {
  const now = { ...startingForm(baseUrl, model), ...learned };
  if (LIMITS.includes(field)) return now.limit ? { ...learned, limit: (!isAboutSize(text) && LIMITS.find((name) => !refused.has(name))) || false } : null;
  if (field === 'temperature') return now.temperature === false ? null : { ...learned, temperature: false };
  if (field === 'reasoning_effort') return now.reasoning_effort === false ? null : { ...learned, reasoning_effort: now.reasoning_effort ? false : 'none' };
  return null;
}

const WORDS_ONLY = { limit: false, temperature: false, reasoning_effort: false };

/**
 * Makes the call, and again without what was refused.
 *
 * @param {(body: object) => Promise<{ok: boolean, status?: number, text?: string}>} send   one call; `text`: what a refusal says
 * @param {object} ask              what chatBody takes; `learned`: what is known already
 * @param {object} [o]
 * @param {boolean} [o.mayGuess]    a refusal that names nothing is tried once more with model and words alone. Only for the small
 *                                  question that asks whether a model is there: in a hire such a refusal can mean "too long"
 * @returns the last answer, with `learned` where the call was taken and something is new, and `refused`: what it refuses for good
 */
async function callLearning(send, ask, { mayGuess = false } = {}) {
  let learned = readLearned(ask.learned);
  let isNew = false;
  let hasGuessed = !mayGuess;
  const refused = new Set();
  for (let more = MORE_CALLS; ; more--) {
    const body = chatBody({ ...ask, learned });
    const answer = await send(body);
    if (answer.ok) return isNew ? { ...answer, learned } : answer;
    const field = refusedField(answer.status, answer.text, body);
    if (field) refused.add(field);
    let next = more > 0 && field ? learn({ ...ask, learned }, field, { refused, text: answer.text }) : null;
    if (!next && !hasGuessed && !field && [400, 422].includes(answer.status)) {
      hasGuessed = true;
      if (JSON.stringify(chatBody({ ...ask, learned: WORDS_ONLY })) !== JSON.stringify(body)) next = { ...WORDS_ONLY };
    }
    if (!next) return { ...answer, refused: field };
    learned = next;
    isNew = true;
  }
}

/** What was learned, for a line in the log. */
function learnedText(learned) {
  const without = [learned.temperature === false && 'temperature', learned.reasoning_effort === false && 'reasoning_effort'].filter(Boolean);
  return [
    learned.limit && `the limit of an answer goes as ${learned.limit}`,
    learned.limit === false && 'no limit of an answer goes along (the token budget of a hire still ends it)',
    learned.reasoning_effort && `reasoning_effort goes along as "${learned.reasoning_effort}"`,
    without.length && `${without.join(' and ')} ${without.length > 1 ? 'are' : 'is'} left out`,
  ].filter(Boolean).join(', ');
}

// ── for a worker, which has one model ───────────────────────────────────────

let known = null;

/** callLearning, with what the dispatcher knew at the start of this hire and what was learned in it. */
async function askInHire(send, ask) {
  known ??= readLearned(process.env.J41_LLM_CALL);
  const answer = await callLearning(send, { ...ask, learned: known });
  if (answer.learned) {
    known = answer.learned;
    console.log(`[LLM] ${ask.model} doesn't take every parameter that we send. From now on: ${learnedText(known)}.`);
  }
  if (known.limit !== false && (answer.ok ? isCutOff(answer.data) : endedAtLimit(answer.text))) sayCutOff(ask.maxTokens);
  return answer;
}

/** A model that thinks can use up its limit before the first word. OpenAI answers 400 to that, in these words; others with an empty answer. */
const endedAtLimit = (text) => /max_tokens or model output limit was reached/i.test(text || '');
function isCutOff(data) {
  const choice = data?.choices?.[0];
  const { content, tool_calls: calls } = choice?.message ?? {};
  return choice?.finish_reason === 'length' && !String(content ?? '').trim() && !calls?.length;
}

/** What a server said, in its own words and on one line: without the JSON or the HTML around them. */
// eslint-disable-next-line no-control-regex
const wordsOf = (text) => (readRefusal(text || '').words || String(text || '')).replace(/[\x00-\x1f\x7f-\x9f\s]+/g, ' ').trim();

/** The buyer sees what they see for no answer; the seller reads why. */
function sayCutOff(maxTokens) {
  console.log(`[LLM] The model used up its ${maxTokens} tokens before it said anything; one that thinks first does that. ${maxTokens > 2048 ? 'Choose one that thinks less'
    : "llmMaxTokens in the sovagent's agent-config.json sets how many it gets (up to 2048)"}.`);
}

module.exports = { LIMITS, isOpenAI, startingForm, readLearned, chatBody, refusedField, isAboutName, learn, callLearning, learnedText, askInHire, endedAtLimit, wordsOf };
