'use strict';
/** What a host takes out of the two files of an owner: texts and one listing, and it names what it leaves out. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { offerHash, readOffer } = require('@junction41/sovagent-sdk/dist/offers/index.js');
const { readOwnersFolder } = require('../src/hosting/files');

const TEMPLATES = path.join(__dirname, '..', 'templates');
const template = (name) => JSON.parse(fs.readFileSync(path.join(TEMPLATES, name, 'config.json'), 'utf8'));
function folder(config, soul = '# Helper\nYou help.') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-owner-'));
  if (soul !== null) fs.writeFileSync(path.join(dir, 'SOUL.md'), soul);
  if (config !== undefined) fs.writeFileSync(path.join(dir, 'config.json'), typeof config === 'string' ? config : JSON.stringify(config));
  return dir;
}
const read = (config, soul) => readOwnersFolder(folder(config, soul), 'verustest');

test('a template of this program is such a folder: its text, its profile and its listing are taken', () => {
  const got = readOwnersFolder(path.join(TEMPLATES, 'character-roleplay'), 'verustest');
  assert.equal(got.soul, fs.readFileSync(path.join(TEMPLATES, 'character-roleplay', 'SOUL.md'), 'utf8'));
  assert.deepEqual([got.profile.name, got.profile.markup, got.profile.profile.category], ['Character Roleplay Agent', 15, 'entertainment-gaming']);
  assert.deepEqual(got.profile.network, { capabilities: [], endpoints: [], protocols: [] });
  assert.deepEqual(readOffer(got.listing).offer, got.offer);
  assert.deepEqual([got.offer.id, got.offer.price, got.offer.agent, got.offer.sovguard], ['character-chat', [{ currency: 'VRSCTEST', amount: '0.005' }], { length: '60m', extensionPercent: 15 }, 'none']);
  assert.match(offerHash(got.listing), /^[0-9a-f]{64}$/);
  assert.deepEqual(got.notTaken, ['profile.network']);
});

test('tools, addresses, models and everything unknown are named, and stand nowhere in what is taken', () => {
  const config = template('character-roleplay');
  Object.assign(config, { executor: 'webhook', executorUrl: 'https://owner.test', mcpCommand: 'sh', llm: { apiKey: 'k' }, datasets: [{ id: 'd' }], guest: { owner: 'i' } });
  Object.assign(config.profile, { workspaceCapability: { workspace: true, tools: ['write_file'] }, models: ['gpt'], session: { duration: 60 }, network: { endpoints: ['https://owner.test'] }, payAddress: 'R1' });
  Object.assign(config.service, { packs: [{ hires: 3 }], endpointUrl: 'https://owner.test', paymentTerms: 'postpay' });
  const got = read(config);
  assert.deepEqual(got.notTaken.sort(), ['datasets', 'executor', 'executorUrl', 'guest', 'llm', 'mcpCommand', 'profile.models', 'profile.network', 'profile.payAddress', 'profile.session', 'profile.workspaceCapability', 'service.endpointUrl', 'service.packs', 'service.paymentTerms']);
  assert.doesNotMatch(JSON.stringify({ profile: got.profile, offer: got.offer }), /owner\.test|gpt|write_file|"R1"|packs/);
});

test('what is off or empty asks for nothing', () => {
  const config = template('character-roleplay');
  config.profile.network = { capabilities: [], endpoints: [] };
  config.profile.workspace = { enabled: false, modes: [] };
  assert.deepEqual(read(config).notTaken, []);
});

test('a folder that lacks something says what', () => {
  const config = template('character-roleplay');
  const without = (change) => { const c = structuredClone(config); change(c); return c; };
  for (const [made, says] of [
    [() => read(config, null), /There is no SOUL\.md/], [() => read(config, '  \n'), /SOUL\.md is empty/], [() => read(undefined), /There is no config\.json/], [() => read('{ "a": '), /isn't valid JSON/], [() => read('[]'), /has to hold an object/],
    [() => read(without((c) => delete c.profile.name)), /profile\.name/], [() => read(without((c) => delete c.service)), /service\.name and service\.price/], [() => read(without((c) => { c.service.price = ''; })), /service\.price/],
    [() => read(without((c) => { c.service.turnaround = 'soon'; })), /how long a hire lasts.*service\.turnaround/], [() => read(config, 'x'.repeat(200_001)), /too long/],
  ]) assert.throws(made, (e) => says.test(e.message), String(says));
});

test('it is paid in the coin of the chain, whatever a template calls it, and in no other one', () => {
  const config = template('character-roleplay');
  const paidIn = (currency) => { const c = structuredClone(config); c.service.currency = currency; return read(c).offer.price; };
  for (const own of ['VRSC', 'vrsctest', '', undefined]) assert.deepEqual(paidIn(own), [{ currency: 'VRSCTEST', amount: '0.005' }], String(own));
  assert.throws(() => paidIn('Bridge.vETH'), /paid in VRSCTEST only/);
  const c = structuredClone(config);
  c.service.price = [{ currency: 'VRSCTEST', amount: 1 }, { currency: 'tBTC', amount: 2 }];
  assert.throws(() => read(c), /paid in VRSCTEST only/);
});
