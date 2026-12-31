'use strict';
/**
 * What the worker of a guest gets. A guest is a text of its owner that runs on this dispatcher, with the host's own model. So its worker is always the
 * built-in one, and it gets none of what this dispatcher is set up with for its own sovagents: no outside program, no tools, no access to a buyer's
 * files. A setting that isn't in one of the two lists goes to no guest (test/hosted-settings.test.js holds them against what the workers read).
 */
const { LLM_PRESETS } = require('../executors/llm-presets');

const GIVEN = new Set([
  // the hire
  'J41_API_URL', 'J41_NETWORK', 'J41_PUBLIC_URL', 'J41_PLATFORM_IADDRESS', 'J41_PLATFORM_SIGNER', 'J41_AGENT_ID', 'J41_IDENTITY', 'J41_JOB_ID', 'J41_JOB_DIR',
  'J41_KEYS_FILE', 'J41_SOUL_FILE', 'J41_CANARY_TOKEN', 'J41_SET_ASIDE_AT', 'JOB_TIMEOUT_MS', 'IDLE_TIMEOUT_MS', 'PAUSE_TTL_MS', 'SESSION_ENDS_AT', 'J41_DISPUTE_HOLD_MAX_MS',
  // the model that the host pays for
  'J41_LLM_PROVIDER', 'J41_LLM_BASE_URL', 'J41_LLM_MODEL', 'J41_LLM_API_KEY', 'J41_LLM_MAX_TOKENS', 'J41_LLM_CALL', 'J41_RATE_LIMIT_BACKOFF_MULTIPLIER',
  'J41_VRSC_USD_RATE', 'J41_VRSC_USD_RATE_AT', 'J41_VRSC_RATE_MAX_AGE_MS', 'J41_BUDGET_SPEND_FRACTION', 'J41_FALLBACK_TOKEN_BUDGET', 'J41_HIRE_TOKENS', 'J41_BUDGET_WARNING_PERCENT', 'J41_BUDGET_EXTENSION_WAIT_MS',
  ...Object.values(LLM_PRESETS).map((preset) => preset.envKey).filter(Boolean),
]);

/** Never for a guest: other programs, tools, a buyer's files, and what writes a buyer's words into this machine's logs. */
const KEPT = new Set([
  'J41_EXECUTOR_URL', 'J41_EXECUTOR_AUTH', 'J41_EXECUTOR_TIMEOUT', 'J41_EXECUTOR_ASSISTANT', 'J41_MCP_COMMAND', 'J41_MCP_URL', 'J41_MCP_MAX_ROUNDS',
  'JAILBOX_ENABLED', 'J41_DEBUG_CHAT', 'J41_DEBUG_POLL',
]);

/** The worker's settings, as a guest gets them. */
const guestEnv = (env) => ({ ...Object.fromEntries(Object.entries(env).filter(([name]) => GIVEN.has(name))), J41_EXECUTOR: 'local-llm' });

module.exports = { GIVEN, KEPT, guestEnv };
