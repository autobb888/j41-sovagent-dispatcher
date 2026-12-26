'use strict';
/**
 * The setup's try: what the seller typed is asked one small question, with the seller's own key, before it is saved. So a wrong key, a
 * wrong name or a wrong address is said while they are still sitting there, and not by the first buyer.
 */
const { probeLLM } = require('./llm-health.js');
const { modelVerdict, saysNoSuchModel } = require('./model-check.js');
const { loopback, validateExecutorUrl } = require('./container-reach.js');
const { forget } = require('./model-learned.js');

const ADDRESS_ASKED = 'Type the address of its API, as your provider\'s help shows it: https://…';

/** An address as the settings need it: { url }, or { no }: why it can't be. It may be typed as the provider's own help shows it, with the end of a call on it. */
function addressOf(typed) {
  const text = String(typed ?? '').trim();
  if (!text) return { no: ADDRESS_ASKED };
  let u;
  try { u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`); } catch { return { no: `That is no address. ${ADDRESS_ASKED}` }; }
  if (!u.hostname.includes('.') && !loopback(u.href)) return { no: `That is no address. ${ADDRESS_ASKED}` };
  const url = `${u.origin}${u.pathname}`.replace(/\/+$/, '').replace(/\/(chat\/)?completions$/, '').replace(/\/+$/, '');
  try { validateExecutorUrl(url, 'the address'); } catch (e) { return { no: e.message }; }
  return { url };
}

/** Was it an address, typed where a provider's name was asked for? */
const looksLikeAddress = (typed) => /:\/\/|^[\w-]+(\.[\w-]+)+(:\d+)?(\/|$)/.test(String(typed ?? '').trim());

const NOT_THERE = new Set([404, 405]);

/**
 * Asks the model once. `isTyped`: the address is one that the seller typed. Where nothing is there and it has no /v1, it is tried once with that.
 * @returns {Promise<{is: 'ok'|'key'|'model'|'tools'|'address'|'unsure', why: string, baseUrl: string}>}
 */
async function tryModel({ isTyped = false, ...llm }, opts) {
  const look = async (baseUrl) => {
    try { forget(baseUrl, llm.model); } catch { /* what was learned before is only a worse start */ }
    const health = await probeLLM({ ...llm, baseUrl }, opts);
    const v = modelVerdict(health);
    const isElsewhere = isTyped && !health.ok && !saysNoSuchModel(health.detail) && (NOT_THERE.has(health.status) || health.status === 200);
    return { is: v.is === 'ok' ? 'ok' : isElsewhere ? 'address' : v.is === 'unsure' ? 'unsure' : v.key ? 'key' : v.tools ? 'tools' : 'model', why: v.why, baseUrl, isThere: health.status !== null };
  };
  const first = await look(llm.baseUrl);
  if (first.is !== 'address' || /\/v\d/.test(new URL(llm.baseUrl).pathname)) return first;
  const second = await look(`${llm.baseUrl}/v1`);
  return second.is === 'address' || !second.isThere ? first : second;
}

const REFUSED = { model: 'The provider doesn\'t have that model for you, or doesn\'t take our calls to it: ', tools: 'This sovagent works with tools, and with that model it can\'t: ', address: 'No model answers at that address: ' };

/**
 * Tries it, and asks again for the one thing that was refused, until it answers or the seller keeps what they typed (Enter).
 *
 * @param {object} llm                     { baseUrl, model, apiKey, headers, isTyped, tools }; `headers(key)`: how this provider wants its key, if not as all do
 * @param {object} o
 * @param {{key: Function, model: Function, address?: Function}} o.ask   each asks again and gives what was typed; '' keeps it
 * @param {boolean} [o.canTry]             is somebody there to answer?
 * @returns {Promise<{baseUrl, model, apiKey}>} what to save
 */
async function settleModel(llm, { ask, say = console.log, canTry = Boolean(process.stdin.isTTY), probe }) {
  const is = { ...llm };
  const kept = () => ({ baseUrl: is.baseUrl, model: is.model, apiKey: is.apiKey });
  // One on this computer itself can't be used yet, whatever it answers here.
  if (!canTry || !is.baseUrl || loopback(is.baseUrl)) return kept();
  for (;;) {
    say(`\n  Asking ${is.model} one small question …`);
    const tried = await tryModel({ ...is, customHeaders: is.headers?.(is.apiKey) ?? null }, probe);
    if (tried.is === 'ok') {
      is.baseUrl = tried.baseUrl;
      say(`  ✓ ${is.model} answers${tried.baseUrl === llm.baseUrl ? '' : ` at ${tried.baseUrl}`}.`);
      return kept();
    }
    if (tried.is === 'unsure') {
      say(`  It gave no clear answer (${tried.why}). It is saved as it is, and \`start\` asks again.`);
      return kept();
    }
    say(`  ✗ ${REFUSED[tried.is] ?? ''}${tried.why}`);
    if (tried.is === 'key') is.baseUrl = tried.baseUrl; // somebody is there who looks at keys
    const what = tried.is === 'tools' ? 'model' : tried.is;
    const typed = String(await (ask[what] ?? ask.model)() ?? '').trim();
    if (!typed) {
      say('  It stays as you typed it. No hire is taken with it until it answers.');
      return kept();
    }
    is[{ key: 'apiKey', address: 'baseUrl' }[what] ?? 'model'] = what === 'address' ? addressOf(typed).url ?? is.baseUrl : typed;
  }
}

module.exports = { addressOf, looksLikeAddress, tryModel, settleModel };
