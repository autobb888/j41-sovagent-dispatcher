'use strict';
/**
 * What more time costs on top: the percent that Junction41 told the buyer at the hire, and never one of ours. A real dispatcher and its real workers
 * (helpers/standin-j41.js), and a model that uses up the budget with its first answer. The same for a sealed hire is in sealed-hires-wired.test.js.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { estimateJobCost } = require('@junction41/sovagent-sdk/dist/pricing/calculator.js');
const { createStandin, until } = require('./helpers/standin-j41');

const MODEL = 'gpt-4.1';
const jobId = (n) => `aaaaaaaa-1111-4111-8111-00000000000${n}`;

test('the seller says 0, says nothing, or says 7: the buyer is asked for the model\'s cost and that much on top, whatever the VerusID says by now', async (t) => {
  // What the server said at each hire. The last two are from a server that says nothing of it: then what the VerusID says counts, or nothing.
  const said = [{ extensionPercent: 0 }, { extensionPercent: null }, { extensionPercent: 7 }, null, null];
  const percents = [0, 0, 7, 9, 0];
  const s = await createStandin({
    agents: percents.map((_, i) => ({ id: `agent-${i + 1}`, config: { llmModel: MODEL }, ...(i < 4 && { markup: 9 }) })),
    maxConcurrent: percents.length, toml: ['[budget]', 'vrsc_usd_rate = 1'],
  });
  t.after(() => s.close());
  s.st.modelSays = () => ({ tokens: 400_000 });
  const d = await s.start();
  for (const [i, terms] of said.entries()) s.addJob(jobId(i), { sellerVerusId: s.recs[i].iAddress, ...(terms && { terms: { form: 'entry', ruleVersion: '0', offerId: null, sha256: null, text: null, ...terms } }) });
  const asked = (i) => s.calls('requestMore', jobId(i)).map((c) => c.args[1]);
  await until('every seller to ask for more', () => said.every((_, i) => asked(i).length > 0), 90_000).catch((e) => assert.fail(`${e.message}\n${d.out.slice(-4000)}`));
  for (const [i, percent] of percents.entries()) {
    const [{ what, amount, estimatedTokens: tokens }, ...more] = asked(i);
    assert.deepEqual([what, more], ['time', []]);
    const cost = estimateJobCost(MODEL, Math.round(tokens / 2), tokens - Math.round(tokens / 2));
    assert.equal(amount, Math.round(cost * (1 + percent / 100) * 1e6) / 1e6, `hire ${i}: ${percent} % on top of ${cost}`);
  }
});
