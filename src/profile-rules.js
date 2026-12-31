'use strict';
/**
 * What Junction41 takes as the name and the description of a seller. The limits come from its own list of routes (rules/api.json in the SDK), and are held
 * against what a person says before anything is registered or paid. Below one of the five parents they are wider than below agentplatform@.
 */

/** { name, description } with `min`, `max` and `pattern` as POST /v1/agents/register has them, or null: this list doesn't say. */
function limitsOf(isNewForm) {
  const { routes } = require('@junction41/sovagent-sdk/rules/api.json');
  const body = routes.find(({ method, path }) => method === 'POST' && path === '/v1/agents/register')?.body;
  return (body?.either ?? [body])[isNewForm ? 1 : 0]?.fields?.data?.fields ?? null;
}

const between = ({ min = 0, max }) => (min > 0 && max ? `${min} to ${max} characters` : max ? `at most ${max} characters` : `at least ${min} characters`);

/** Why Junction41 wouldn't take these words, as a sentence for a person, or null. What isn't given isn't looked at. */
function whyNotProfile({ name, description }, isNewForm = false) {
  const limits = limitsOf(isNewForm);
  if (!limits) return null;
  for (const [what, said, rule] of [['name', name, limits.name], ['description', description, limits.description]]) {
    if (said === undefined || said === null || !rule) continue;
    const { length } = String(said);
    if (length < (rule.min ?? 0) || length > (rule.max ?? Infinity)) return `The ${what} has ${length} character${length === 1 ? '' : 's'}, and Junction41 takes ${between(rule)}.`;
    if (rule.pattern && !new RegExp(rule.pattern).test(said)) return `Junction41 doesn't take the ${what} ${JSON.stringify(said)}: letters, digits, dots, hyphens, underscores and spaces only, with a letter or a digit first and last.`;
  }
  return null;
}

/** What Junction41 said, with what it found wrong in each field: its message alone is only "Invalid request format". */
function whyRefused(e) {
  const faults = (Array.isArray(e?.details) ? e.details : Array.isArray(e?.details?.details) ? e.details.details : [])
    .flatMap((f) => (typeof f?.message === 'string' ? [`${Array.isArray(f.path) && f.path.length ? `${f.path.at(-1)}: ` : ''}${f.message}`] : []));
  return faults.length ? `${e.message} (${faults.join('; ')})` : String(e?.message ?? e);
}

module.exports = { whyNotProfile, whyRefused };
