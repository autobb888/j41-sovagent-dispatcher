'use strict';
/**
 * What the dispatcher checks about the model of each sovagent that answers hires with one: at `start` whether it has a
 * price, and at `start` and after a change of its settings whether it answers at all (createModelWatch).
 */
const crypto = require('crypto');
const { probeLLM } = require('./llm-health.js');
const { resolveAgentLLMConfig } = require('./preflight-gate.js');
const { getModelCost, isSelfHostedProvider, FALLBACK_MIN_VRSC } = require('./token-budget.js');

const isLabour = (s) => !!s && !['api-endpoint', 'gpu-rental', 'dataset'].includes(s.serviceType) && !s.endpointUrl && !s._isApiEndpoint;

/**
 * Does this sovagent answer its hires with its own model? A data, GPU or model API sovagent doesn't, whatever model the
 * general settings name. One whose listings aren't known here counts as one that does.
 */
function answersWithModel(agentInfo, services) {
  if (!agentInfo || agentInfo.kind === 'data') return false;
  return !(services || []).length || services.some(isLabour);
}

/** The model a sovagent's workers call, or null when they call none that is known here. */
function modelOf(agentCfg, dispatcherCfg) {
  const llm = resolveAgentLLMConfig(agentCfg || {}, dispatcherCfg);
  return llm && llm.baseUrl && llm.model ? { ...llm, provider: (agentCfg && agentCfg.llmProvider) || dispatcherCfg.llm.provider || '' } : null;
}

/** What keeps a sovagent from calling its model, as its worker sees it: 'no model', 'no API key for …' or ''. */
function lacksModel(agentCfg, dispatcherCfg) {
  const type = agentCfg.executor || dispatcherCfg.executor.type;
  const llm = resolveAgentLLMConfig(type === 'mcp' ? { ...agentCfg, executor: 'local-llm' } : agentCfg, dispatcherCfg);
  if (!llm || llm.apiKey) return '';
  if (!llm.baseUrl || !llm.model) return 'no model';
  const provider = agentCfg.llmProvider || dispatcherCfg.llm.provider || '';
  const { LLM_PRESETS } = require('./executors/local-llm.js');
  return LLM_PRESETS[provider]?.envKey === '' ? '' : `no API key for ${provider || llm.model}`;
}

const MODEL_NOT_SET = 'MODEL_NOT_SET';

/** A sovagent whose worker would have no model to ask, as `state.modelGone` holds it, or null. It takes no hires. */
function modelNotSet(agentCfg, dispatcherCfg) {
  const why = lacksModel(agentCfg, dispatcherCfg);
  return why ? {
    code: MODEL_NOT_SET, why,
    fix: 'put it in with the dashboard (Configure Agent Executor), or the key under [provider_keys] in config.toml. A model of your own that needs no key: llmProvider "custom"',
  } : null;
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

const NO_SUCH_MODEL = /model_not_found|model_decommissioned|invalid.model|not a valid model|unknown model|model\b[^\n]{0,120}(not found|not exist|n't exist|no longer (available|supported)|decommissioned|retired|end of life)/i;

/** Google and xAI answer 400 to a wrong key. */
const NO_SUCH_KEY = /api.?key[^\n]{0,40}(not valid|invalid|incorrect|expired)|(invalid|incorrect|wrong)[^\n]{0,20}api.?key/i;

/** What one tiny request to the model says: 'ok', 'gone' (a clear no) or 'unsure' (no answer, too many requests, a fault there). */
function modelVerdict(health) {
  if (health.ok) return { is: 'ok', why: '' };
  // eslint-disable-next-line no-control-regex
  const said = String(health.detail || '').replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').trim().slice(0, 160);
  const why = `${health.status ? `HTTP ${health.status}` : health.error}${said ? `: ${said}` : ''}`;
  const isRefusal = [400, 422].includes(health.status);
  if (health.status === 401 || health.status === 403 || (isRefusal && NO_SUCH_KEY.test(health.detail || ''))) return { is: 'gone', key: true, why: `the key was refused, ${why}` };
  if (health.refused === 'tools') return { is: 'gone', tools: true, why: `it can't use tools, ${why}` };
  if (health.status === 404 || health.status === 410 || (isRefusal && NO_SUCH_MODEL.test(health.detail || ''))) return { is: 'gone', why };
  if (health.refused) return { is: 'gone', why: `it doesn't take the calls of this version, ${why}` };
  return { is: 'unsure', why };
}

const RECHECK_GONE_MS = 10 * 60 * 1000;
const modelKey = (m) => `${m.baseUrl}|${m.model}|${crypto.createHash('sha256').update(String(m.apiKey || '')).digest('hex')}`;

/** For `ctl agents` and the log of a hire that isn't accepted. */
const modelGoneText = (g) => (g.code === 'MODEL_OUT_OF_REACH' ? g.why.replace(/\.$/, '') : g.code === MODEL_NOT_SET ? `${g.why}, so it can't answer a hire (${g.code}). To do: ${g.fix}` : `its model ${g.model} doesn't work (${g.why}). To do: ${g.fix}`);

/**
 * Asks each sovagent's model once whether it is there: at `start`, when its settings name another model or key, and while it
 * isn't there, every ten minutes. `state.modelGone` (sovagent id → { model, why, fix, isPart }) holds those with a clear no,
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
    if (!model) {
      known.delete(id);
      if (state.modelGone.delete(id)) await putBack(agentInfo);
      return;
    }
    const key = modelKey(model);
    const isSame = !!last && last.key === key;
    if (isSame && !again && (last.is === 'ok' || (last.is === 'gone' && now() - last.at < RECHECK_GONE_MS))) {
      if (last.is === 'gone') await takeOff(agentInfo);
      return;
    }
    if (!shared.has(key)) shared.set(key, probe(model));
    const v = modelVerdict(await shared.get(key));
    if (v.is === 'unsure') {
      if (!isSame) log(`  ⚠️  ${id}: its model ${model.model} gave no clear answer (${v.why}). It stays on offer; the model is asked again in a few minutes.`);
      // Gone before, and the same model: still gone until it says otherwise.
      if (isSame && last.is === 'gone') { last.at = now(); return; }
    }
    known.set(id, { key, is: v.is, at: now() });
    if (v.is !== 'gone') {
      if (state.modelGone.delete(id)) {
        log(`  ✅ ${id}: its model ${model.model} ${v.is === 'ok' ? 'answers' : 'is a new one'}; it takes hires again.`);
        await putBack(agentInfo);
      }
      return;
    }
    await isGone(agentInfo, {
      model: model.model, why: v.why,
      fix: v.key ? 'put in a key that works, in the dashboard (Configure Agent Executor) or under [provider_keys] in config.toml'
        : v.tools ? 'choose a model that can use tools, in the dashboard (Configure Agent Executor), or llmModel in its agent-config.json'
        : 'choose another model in the dashboard (Configure Agent Executor), or llmModel in its agent-config.json',
    }, !state.modelGone.has(id) || !isSame);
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
  modelVerdict, createModelWatch, modelGoneText, RECHECK_GONE_MS, isLabour,
  answersWithModel, modelOf, lacksModel, modelNotSet, outOfReach, MODEL_NOT_SET, modelsWithoutPriceLines,
};
