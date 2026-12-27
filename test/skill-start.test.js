'use strict';
/** A dispatcher that starts looks whether a skill in an AI's folder was withdrawn, and asks nobody where there is none. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runStart } = require('./helpers/dispatcher-harness');

const AGENTS = [{ id: 'agent-1', identity: 'agent1@', iAddress: 'iAgent1', chainStatus: 'active', platformStatus: 'active' }];
const SHA = 'ab'.repeat(32);
/** A skill that was added to a folder which is there. */
const withSkill = (home) => {
  const ai = path.join(home, 'ai', 'get-weather');
  const own = path.join(home, '.j41', 'dispatcher', 'skills', SHA);
  for (const folder of [ai, own]) fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(own, 'about.json'), JSON.stringify({ v: 1, id: 'get-weather', seller: 'iSeller', sha256: SHA, edition: 1, at: '2026-12-20T00:00:00.000Z', added: [{ folder: ai, at: '2026-12-20T00:00:00.000Z' }] }));
};

test('with a skill in an AI\'s folder the list is asked at the start, and what came of it is said', async (t) => {
  const r = await runStart({ agents: AGENTS, beforeStart: withSkill });
  t.after(() => r.teardown());
  assert.equal(r.sdk.calls('getWithdrawnSkills').length, 1);
  assert.match(r.output.join('\n'), /\[Skills\] /);
});

test('without one nobody is asked', async (t) => {
  const r = await runStart({ agents: AGENTS });
  t.after(() => r.teardown());
  assert.equal(r.sdk.calls('getWithdrawnSkills').length, 0);
});
