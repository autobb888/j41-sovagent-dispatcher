'use strict';
/** Nothing here advises a seller to pass on access to a provider's models: many providers forbid it, and the seller would lose the account. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { homeOf, runWrites } = require('./helpers/write-run');
const { OWN_MODEL } = require('../src/listing-kind');

const ROOT = path.join(__dirname, '..');

test('each way to sell calls to a model says whose model it can be', async (t) => {
  const home = homeOf(t);
  const menus = [
    ['configureServicesScreen', { agentId: ['a'], action: ['add_api', '__back'], apiName: ['x'], apiUrl: [''] }],
    ['apiEndpointSetupScreen', { agentId: ['a'], serverType: ['custom'], cont: [false] }],
  ];
  for (const [name, answers] of menus) {
    const { said } = await runWrites(home, ['screen', name, JSON.stringify(answers)]);
    assert.ok(said.includes(OWN_MODEL), `${name}\n${said}`);
  }
  const help = await runWrites(home, ['api-setup', '--help']);
  assert.ok(help.said.replace(/\s+/g, ' ').includes(OWN_MODEL), help.said);
});

test('no text that ships advises to resell', () => {
  for (const file of ['README.md', 'CLAUDE.md', 'src/dashboard.js', 'src/cli.js']) assert.doesNotMatch(fs.readFileSync(path.join(ROOT, file), 'utf8'), /resell/i, file);
});
