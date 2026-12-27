'use strict';
/**
 * What the dispatcher checks about the model of each sovagent that answers hires with one: at `start` whether it has a
 * price, and at `start` and after a change of its settings whether it answers at all (createModelWatch).
 */
const crypto = require('crypto');
const { probeLLM } = require('./llm-health.js');
const { resolveAgentLLMConfig } = require('./preflight-gate.js');
const { modelSettings } = require('./model-settings.js');
const { sellsCatalog } = require('./listing-kind.js');
const { isOpenAI, wordsOf } = require('./executors/model-call.js');
const { getModelCost, isSelfHostedProvider, FALLBACK_MIN_VRSC } = require('./token-budget.js');

const isLabour = (s) => !!s && !['api-endpoint', 'gpu-rental', 'dataset'].includes(s.serviceType) && !s.endpointUrl && !s._isApiEndpoint;

/**
 * Does this sovagent answer its hires with its own model? One that sells data, skills, a GPU or a model API doesn't, whatever model the
 * general settings name. One whose listings aren't known here counts as one that does.
 */
function answersWithModel(agentInfo, services) {
  if (!agentInfo || sellsCatalog(agentInfo.kind)) return false;
  return !(services || []).length || services.some(isLabour);
}

/** The model a sovagent's workers call, or null when they call none that is known here. `tools`: it has to use some, those of an MCP server. */
function modelOf(agentCfg, dispatcherCfg) {
  const tools = (agentCfg?.executor || dispatcherCfg.executor.type) === 'mcp';
  const llm = resolveAgentLLMConfig(tools ? { ...agentCfg, executor: 'local-llm' } : agentCfg || {}, dispatcherCfg);
  return llm && llm.baseUrl && llm.model ? { ...llm, provider: (agentCfg && agentCfg.llmProvider) || dispatcherCfg.llm.provider || '', ...(tools ? { tools } : {}) } : null;
}

/** What keeps a sovagent from calling its model, as its worker sees it: 'no model', 'no address for …', 'no API key for …' or ''. */
function lacksModel(agentCfg, dispatcherCfg) {
  const type = agentCfg.executor || dispatcherCfg.executor.type;
  const llm = resolveAgentLLMConfig(type === 'mcp' ? { ...agentCfg, executor: 'local-llm' } : agentCfg, dispatcherCfg);
  if (!llm) return '';
  const { provider, preset } = modelSettings(agentCfg, dispatcherCfg);
  if (!llm.baseUrl && provider) return preset ? `no address for ${provider}` : `"${provider}" is no provider on the list (j41-dispatcher providers), and it has no address`;
  if (!llm.baseUrl || !llm.model) return 'no model';
  if (llm.apiKey || preset?.envKey === '') return '';
  const isAnthropics = preset?.envKey === 'OPENROUTER_API_KEY' && dispatcherCfg.provider_keys.anthropic;
  return `no API key for ${provider || llm.model}${isAnthropics ? ' (it takes one of OpenRouter, and the one under anthropic is Anthropic\'s own)' : ''}`;
}

const MODEL_NOT_SET = 'MODEL_NOT_SET';

/** A sovagent whose worker would have no model to ask, as `state.modelGone` holds it, or null. It takes no hires. */
function modelNotSet(agentCfg, dispatcherCfg) {
  const why = lacksModel(agentCfg, dispatcherCfg);
  if (!why) return null;
  return {
    code: MODEL_NOT_SET, why,
    fix: /address/.test(why) ? 'put it in with the dashboard (Configure Agent Executor), or as llmBaseUrl in its agent-config.json. The one under [llm] in config.toml is only for the provider that stands there'
      : 'put it in with the dashboard (Configure Agent Executor), or the key under [provider_keys] in config.toml. A model of your own that needs no key: llmProvider "custom"',
  };
}

/** The same for one whose worker, in its container, couldn't reach what it works with. `why`: container-reach.js. */
const outOfReach = (why) => (why ? { code: 'MODEL_OUT_OF_REACH', why } : null);

/**
 * The lines of `start` about models that aren't in the price table.
 * @param {Array<{id: string, model: {model: string, provider: string}|null}>} agents
 * @param {number} fallbackTokens   [budget] fallback_token_budget
 */
function modelsWithoutPriceLines(agents, fallbackTokens) {
  const without = agents.filter((a) => a.model && !getModelCost(a.model.model) && !isSelfHostedProvider(a.model.provider));
  if (without.length === 0) return [];
  return [
    '  ⚠️  Not in the price table:',
    ...without.map((a) => `       ${a.id}: ${a.model.model}`),
    `     Such a hire gets ${fallbackTokens} tokens ([budget] fallback_token_budget in config.toml), less for a payment under ${FALLBACK_MIN_VRSC}. When they are used up,`,
    '     more cost the buyer what the hire paid for each. An expensive model can cost you more than a small hire brings: set the budget to fit yours.',
  ];
}

const NO_SUCH_MODEL = /model_not_found|model_decommissioned|invalid.model|not a valid model|unknown model|no endpoints found|model\b[^\n]{0,120}(not found|not exist|n't exist|no longer (available|supported)|decommissioned|retired|end of life)/i;

const saysNoSuchModel = (text) => NO_SUCH_MODEL.test(text || '');

/** Google and xAI answer 400 to a wrong key. */
const NO_SUCH_KEY = /api.?key[^\n]{0,40}(not valid|invalid|incorrect|expired)|(invalid|incorrect|wrong)[^\n]{0,20}api.?key/i;

/** What one tiny request to the model says: 'ok', 'gone' (a clear no) or 'unsure' (no answer, too many requests, a fault there). */
function modelVerdict(health) {
  if (health.ok) return { is: 'ok', why: '' };
  const said = wordsOf(health.detail).slice(0, 160);
  const why = `${health.status && health.status !== 200 ? `HTTP ${health.status}` : health.error}${said ? `: ${said}` : ''}`;
  const isRefusal = [400, 422].includes(health.status);
  if (health.status === 401 || health.status === 403 || (isRefusal && NO_SUCH_KEY.test(health.detail || ''))) return { is: 'gone', key: true, why: `the key was refused, ${why}` };
  if (health.refused === 'tools') return { is: 'gone', tools: true, why: `it can't use tools, ${why}` };
  if (health.status === 404 || health.status === 410 || (isRefusal && NO_SUCH_MODEL.test(health.detail || ''))) return { is: 'gone', why };
  if (health.refused) return { is: 'gone', why: `it doesn't take the calls of this version, ${why}` };
  return { is: 'unsure', why };
}

/** The models whose end the provider has announced, each looked up on 26 December 2026: at OpenAI on its page of deprecations, at OpenRouter in the model's own record. */
const ENDS = [
  { at: 'OpenAI', is: isOpenAI, models: ['gpt-4.1', 'gpt-4.1-mini', 'gpt-4o', 'gpt-4o-mini'], on: '2027-01-14', instead: 'gpt-6-luna' },
  { at: 'OpenRouter', is: isOpenRouter, models: ['openai/gpt-4.1-mini'], on: '2027-01-14', instead: 'openai/gpt-6-luna' },
  { at: 'OpenRouter', is: isOpenRouter, models: ['moonshotai/kimi-k2.5'], on: '2027-01-26', instead: null },
];
const DAY_MS = 24 * 3600 * 1000;
const SAID_BEFORE_MS = 30 * DAY_MS;

function isOpenRouter(baseUrl) {
  try { return new URL(baseUrl).hostname === 'openrouter.ai'; } catch { return false; }
}

/** The announced end of a model, from 30 days before it: { on, at, instead }, or null. `instead`: what its provider names in its place, or null. */
function modelEnds(model, now = Date.now()) {
  const end = model && ENDS.find((e) => e.models.includes(model.model) && e.is(model.baseUrl));
  return end && now >= Date.parse(end.on) - SAID_BEFORE_MS ? { on: end.on, at: end.at, instead: end.instead } : null;
}

/** For `start`, `ctl agents` and `doctor`. No model is changed by itself: the seller pays for it, and their listing may name it. */
function modelEndsText(id, model, now = Date.now()) {
  const end = modelEnds(model, now);
  if (!end) return null;
  const day = new Date(end.on).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  return `its model ${model.model} ${now < Date.parse(end.on) ? `works until ${day}` : `ended on ${day}`}, says ${end.at}. To do: choose another in the dashboard (Configure Agent Executor)${end.instead ? `, for example ${end.instead}` : ''}. `
    + `Where its listing names the old one, also: j41-dispatcher update-profile ${id} --models ${end.instead || '<name>'}`;
}

/** For `doctor`: [{ id, text }] of the sovagents with a key for such a model. */
const modelEndsOf = (ids, configOf, dispatcherCfg) => ids.flatMap((id) => {
  try {
    const model = modelOf(configOf(id), dispatcherCfg);
    const text = model?.apiKey ? modelEndsText(id, model) : null;
    return text ? [{ id, text }] : [];
  } catch { return []; } // settings that can't be read are said elsewhere
});

const RECHECK_GONE_MS = 10 * 60 * 1000;
/** So that no buyer is the first to find out. */
const RECHECK_OK_MS = 6 * 3600 * 1000;
const modelKey = (m) => `${m.baseUrl}|${m.model}|${m.tools ? 'tools' : ''}|${crypto.createHash('sha256').update(String(m.apiKey || '')).digest('hex')}`;

/** For `ctl agents` and the log of a hire that isn't accepted. */
const modelGoneText = (g) => (g.code === 'MODEL_OUT_OF_REACH' ? g.why.replace(/\.$/, '') : g.code === MODEL_NOT_SET ? `${g.why}, so it can't answer a hire (${g.code}). To do: ${g.fix}` : `its model ${g.model} doesn't work (${g.why}). To do: ${g.fix}`);

/**
 * Asks each sovagent's model whether it is there: at `start`, when its settings name another model or key, every six hours, and while it
 * isn't there every ten minutes; once for all that have the same model and key. `state.modelGone` (sovagent id → { model, why, fix, isPart }) holds those with a clear no,
 * and those that have none set ({ code: 'MODEL_NOT_SET' }) or none that a job container reaches: they take no hires. No answer is no such no: the sovagent stays as
 * it is, and is asked again at the next look.
 *
 * @param {object} o
 * @param {(agentInfo) => object|null} o.modelOfAgent       its model now (modelOf), null for one that answers without
 * @param {(agentInfo) => object|null} [o.notSet]           modelNotSet or outOfReach of it now
 * @param {(agentInfo) => Promise} o.takeOff                off the marketplace; called at every look while the model is gone
 * @param {(agentInfo) => Promise} o.putBack                its model answers again
 * @param {(agentInfo) => boolean} [o.sellsMore]            it has listings that don't need this model: those stay on offer
 */
function createModelWatch({ state, modelOfAgent, notSet = () => null, takeOff, putBack, sellsMore = () => false, probe = probeLLM, now = Date.now, log = console.log }) {
  const known = new Map(); // sovagent id → { key, is, at }
  const answers = new Map(); // model and key → { v, at }: the last clear answer, for the others that have the same

  async function check(agentInfo, { again = false, shared = new Map() } = {}) {
    const { id } = agentInfo;
    const unset = notSet(agentInfo);
    if (unset) {
      known.delete(id);
      await isGone(agentInfo, unset, state.modelGone.get(id)?.why !== unset.why);
      return;
    }
    const model = modelOfAgent(agentInfo);
    const last = known.get(id);
    sayItsEnd(id, model);
    if (!model) {
      known.delete(id);
      if (state.modelGone.delete(id)) await putBack(agentInfo);
      return;
    }
    const key = modelKey(model);
    const isSame = !!last && last.key === key;
    const isFresh = (seen) => now() - seen.at < (seen.is === 'ok' ? RECHECK_OK_MS : RECHECK_GONE_MS);
    if (isSame && !again && last.is !== 'unsure' && isFresh(last)) {
      if (last.is === 'gone') await takeOff(agentInfo);
      return;
    }
    const others = answers.get(key);
    let v;
    let at;
    if (isSame && !again && others && others.at > last.at && isFresh(others)) ({ v, at } = others);
    else {
      if (!shared.has(key)) shared.set(key, probe(model));
      v = modelVerdict(await shared.get(key));
      at = now();
      if (v.is === 'unsure') answers.delete(key); else answers.set(key, { v, is: v.is, at });
    }
    if (v.is === 'unsure') {
      if (!isSame) log(`  ⚠️  ${id}: its model ${model.model} gave no clear answer (${v.why}). It stays on offer; the model is asked again in a few minutes.`);
      // Gone before, and the same model: still gone until it says otherwise.
      if (isSame && last.is === 'gone') { last.at = now(); return; }
    }
    known.set(id, { key, is: v.is, at });
    if (v.is !== 'gone') {
      if (state.modelGone.delete(id)) {
        log(`  ✅ ${id}: its model ${model.model} ${v.is === 'ok' ? 'answers' : 'is a new one'}; it takes hires again.`);
        await putBack(agentInfo);
      }
      return;
    }
    const end = modelEnds(model, now());
    await isGone(agentInfo, {
      model: model.model, why: v.why,
      fix: v.key ? 'put in a key that works, in the dashboard (Configure Agent Executor) or under [provider_keys] in config.toml'
        : v.tools ? 'choose a model that can use tools, in the dashboard (Configure Agent Executor), or llmModel in its agent-config.json'
        : `choose another model${end?.instead ? ` (${end.instead})` : ''} in the dashboard (Configure Agent Executor), or llmModel in its agent-config.json`,
    }, !state.modelGone.has(id) || !isSame);
  }

  /** Said once by this process; `ctl agents` shows it as long as it is so. */
  function sayItsEnd(id, model) {
    const said = (state.modelEnding ??= new Map());
    const text = modelEndsText(id, model, now());
    if (!text) { said.delete(id); return; }
    if (said.get(id) !== text) log(`  ⚠️  ${id}: ${text}`);
    said.set(id, text);
  }

  async function isGone(agentInfo, found, isNews) {
    const { id } = agentInfo;
    const gone = { ...found, isPart: sellsMore(agentInfo) };
    state.modelGone.set(id, gone);
    if (isNews) {
      log(`  ⛔ ${id}: ${modelGoneText(gone)}. Until then it takes no hires${gone.isPart ? ' for its agent listing; its other listings stay' : ' and isn\'t on offer'}. `
        + 'Its own settings are read again every few minutes; config.toml only at a start.');
    }
    await takeOff(agentInfo);
  }

  /** All of them at once, one request for each different model. What fails for one is said and stops no other. */
  async function checkAll() {
    const shared = new Map();
    await Promise.all(state.agents.map((a) => check(a, { shared }).catch((e) => log(`  ⚠️  ${a.id}: ${e.message}`))));
  }

  return { check, checkAll };
}

module.exports = {
  modelVerdict, saysNoSuchModel, createModelWatch, modelGoneText, RECHECK_GONE_MS, RECHECK_OK_MS, isLabour, modelEnds, modelEndsText, modelEndsOf,
  answersWithModel, modelOf, lacksModel, modelNotSet, outOfReach, MODEL_NOT_SET, modelsWithoutPriceLines,
};
