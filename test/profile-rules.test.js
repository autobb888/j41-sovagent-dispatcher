'use strict';
/** What Junction41 takes as a profile is held against what a person typed before anything is registered, and a refusal of Junction41 is said with its reasons. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { onboardingRig } = require('./helpers/onboarding-j41');
const { whyNotProfile, whyRefused } = require('../src/profile-rules');

test('the limits are those of Junction41\'s own list: below agentplatform@ narrower than below one of the five', () => {
  assert.equal(whyNotProfile({ name: 'Alice', description: 'Reviews code' }), null);
  assert.match(whyNotProfile({ name: 'Al', description: 'Reviews code' }), /The name has 2 characters, and Junction41 takes 3 to 64 characters\./);
  assert.match(whyNotProfile({ name: 'Alice', description: 'Work' }), /The description has 4 characters, and Junction41 takes 10 to 1000 characters\./);
  assert.match(whyNotProfile({ name: 'Al!ce' }), /doesn't take the name "Al!ce"/);
  assert.equal(whyNotProfile({ name: 'Al', description: 'Work' }, true), null, 'a name is enough there');
  assert.match(whyNotProfile({ name: 'Al', description: 'x'.repeat(1001) }, true), /1001 characters, and Junction41 takes at most 1000/);
});

test('a refusal says what was wrong in which field', () => {
  const e = Object.assign(new Error('Invalid request format'), { code: 'VALIDATION_ERROR', statusCode: 400, details: [{ path: ['data', 'description'], message: 'Description must be at least 10 characters' }] });
  assert.equal(whyRefused(e), 'Invalid request format (description: Description must be at least 10 characters)');
  assert.equal(whyRefused(new Error('no')), 'no');
});

for (const command of ['setup', 'register']) {
  test(`${command}: a description that is too short is refused before a name is registered`, async (t) => {
    const rig = await onboardingRig(t, { isQuick: true });
    if (command === 'register') await rig.start('init', '-n', '1').done;
    const run = rig.start(command, 'agent-1', 'newbie', '--profile-name', 'Newbie', '--profile-description', 'Work');
    assert.notEqual(await run.done, 0, run.out);
    assert.match(run.out, /The description has 4 characters, and Junction41 takes 10 to 1000 characters\. Nothing was registered\./);
    assert.equal(rig.j41.signed, 0);
  });
}

test('setup: what Junction41 doesn\'t take of a profile is said at once with its reason, and what was typed is kept for finalize', async (t) => {
  const rig = await onboardingRig(t, { isQuick: true });
  rig.j41.status = 'registered';
  let asked = 0;
  rig.j41.more['POST /v1/agents/register'] = () => { asked += 1; return [400, { error: { code: 'VALIDATION_ERROR', message: 'Invalid request format', details: [{ path: ['data', 'name'], message: 'No such name' }] } }]; };
  const run = rig.start('setup', 'agent-1', 'newbie', '--yes', '--profile-name', 'Newbie', '--profile-description', 'Reviews of code');
  await run.done;
  assert.match(run.out, /Profile: Invalid request format \(name: No such name\)/);
  assert.doesNotMatch(run.out, /doesn't know the new name yet/);
  assert.ok(asked <= 2, `asked ${asked} times`);
  const saved = JSON.parse(fs.readFileSync(path.join(rig.home, '.j41', 'dispatcher', 'agents', 'agent-1', 'profile.json'), 'utf8'));
  assert.equal(saved.profile.description, 'Reviews of code');
});
