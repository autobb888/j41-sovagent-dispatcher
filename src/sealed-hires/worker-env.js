'use strict';
/**
 * What the worker of a sealed hire is told in its environment: the model or the program that does the work, how long and how much it
 * may use, and where its folders are. It is a list of what may go, so a new setting stays away until somebody puts it here.
 *
 * What a readable hire's worker has besides, this one hasn't: the address of Junction41, the VerusID, a way to sign.
 */

const ALLOWED = [
  'J41_EXECUTOR', 'J41_EXECUTOR_URL', 'J41_EXECUTOR_AUTH', 'J41_EXECUTOR_TIMEOUT', 'J41_EXECUTOR_ASSISTANT', 'J41_MCP_COMMAND', 'J41_MCP_URL', 'J41_MCP_MAX_ROUNDS',
  'J41_LLM_PROVIDER', 'J41_LLM_BASE_URL', 'J41_LLM_MODEL', 'J41_LLM_API_KEY', 'J41_LLM_MAX_TOKENS', 'J41_LLM_CALL', 'J41_RATE_LIMIT_BACKOFF_MULTIPLIER',
  'J41_VRSC_USD_RATE', 'J41_VRSC_USD_RATE_AT', 'J41_VRSC_RATE_MAX_AGE_MS', 'J41_BUDGET_SPEND_FRACTION', 'J41_FALLBACK_TOKEN_BUDGET', 'J41_BUDGET_WARNING_PERCENT', 'J41_BUDGET_EXTENSION_WAIT_MS',
  'JOB_TIMEOUT_MS', 'IDLE_TIMEOUT_MS', 'SESSION_ENDS_AT', 'J41_DISPUTE_HOLD_MAX_MS',
];

/**
 * @param {object} all - what a readable hire's worker would get
 * @param {{jobId: string, agentId: string, work: string, way: string}} at - as the worker sees its folders
 */
function sealedEnv(all, { jobId, agentId, work, way }) {
  const { LLM_PRESETS } = require('../executors/local-llm'); // here: loaded, it says something about this machine's own model key
  const ownKey = LLM_PRESETS[all.J41_LLM_PROVIDER]?.envKey; // the name under which this provider's own programs look for the key
  const env = {};
  for (const name of [...ALLOWED, ...(ownKey ? [ownKey] : [])]) if (all[name] !== undefined && all[name] !== '') env[name] = String(all[name]);
  return { ...env, J41_JOB_ID: jobId, J41_AGENT_ID: agentId, J41_JOB_DIR: work, J41_SEALED_HIRE: way, J41_SOUL_FILE: `${way}/SOUL.md` };
}

module.exports = { sealedEnv };
