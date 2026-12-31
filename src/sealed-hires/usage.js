'use strict';
/** What a hire used of a model, for Junction41: counts only, and never the same twice. */
const COUNTS = ['promptTokens', 'completionTokens', 'totalTokens', 'llmCalls'];

/**
 * `all`: from the start of the hire, { promptTokens, completionTokens, totalTokens, llmCalls }. The model isn't named to Junction41. That one adds up what it gets, so it gets
 * what is new since the last time: written down before it goes, so what gets lost on its way is missing there, and nothing is there twice.
 */
async function tellUsage(client, hire, all) {
  let more = null;
  await hire.change((kept) => {
    const was = kept.usage ?? {};
    const is = Object.fromEntries(COUNTS.map((k) => [k, Math.max(was[k] ?? 0, all[k])]));
    more = Object.fromEntries(COUNTS.map((k) => [k, is[k] - (was[k] ?? 0)]));
    kept.usage = is;
  });
  if (COUNTS.every((k) => more[k] === 0)) return;
  await client().request('POST', `/v1/jobs/${hire.jobId}/token-usage`, more).catch(() => {});
}

module.exports = { tellUsage };
