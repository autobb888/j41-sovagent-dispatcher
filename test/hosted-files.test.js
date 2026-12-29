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
/** A template of this program, with the numbers that its owner has to say. */
const template = (name) => {
  const its = JSON.parse(fs.readFileSync(path.join(TEMPLATES, name, 'config.json'), 'utf8'));
  return { ...its, profile: { ...its.profile, markup: 15 }, service: { ...its.service, price: '0.005', turnaround: '1 hour' } };
};
function folder(config, soul = '# Helper\nYou help.') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-owner-'));
  if (soul !== null) fs.writeFileSync(path.join(dir, 'SOUL.md'), soul);
  if (config !== undefined) fs.writeFileSync(path.join(dir, 'config.json'), typeof config === 'string' ? config : JSON.stringify(config));
  return dir;
}
const read = (config, soul) => readOwnersFolder(folder(config, soul), 'verustest');

test('a template of this program is such a folder once it says a price and a length: its text, its profile and its listing are taken', () => {
  assert.throws(() => readOwnersFolder(path.join(TEMPLATES, 'character-roleplay'), 'verustest'), { code: 'GUEST_FILES', message: /service\.price/ });
  const got = read(template('character-roleplay'), fs.readFileSync(path.join(TEMPLATES, 'character-roleplay', 'SOUL.md'), 'utf8'));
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

test('what the listing promises: the names, words and limits of an offer, and what an offer of its kind doesn\'t have is named', () => {
  const with_ = (terms) => { const c = template('character-roleplay'); c.service.terms = terms; return read(c); };
  assert.equal(with_(undefined).offer.terms, undefined, 'none, where the owner\'s folder has none');
  const terms = { refundPercent: 50, refundHours: 96, complainHours: 48, rework: 2, away: 'time' };
  const got = with_(terms);
  assert.deepEqual([got.offer.terms, readOffer(got.listing).offer.terms], [terms, terms]);
  assert.deepEqual(with_({ refundPercent: '0', rework: '' }).offer.terms, { refundPercent: 0 }, 'no money back is a promise too, and an empty one is none');
  assert.deepEqual(with_({ refundPercent: 50, stopped: 'unused', redoHours: 3, refund: 50 }).notTaken.sort(), ['profile.network', 'service.terms.redoHours', 'service.terms.refund', 'service.terms.stopped']);
  assert.deepEqual(with_('all of it').notTaken, ['profile.network', 'service.terms']);
  for (const [wrong, says] of [
    [{ refundPercent: 101 }, /service\.terms\.refundPercent takes 0 to 100/], [{ refundPercent: '50%' }, /service\.terms\.refundPercent takes/], [{ refundPercent: 12.5 }, /refundPercent takes/], [{ refundHours: 24 }, /service\.terms\.refundHours takes 72 to 168/],
    [{ complainHours: 1 }, /complainHours takes 24 to 168/], [{ rework: 11 }, /rework takes 0 to 10/], [{ away: 'all' }, /away takes nothing or time/],
  ]) assert.throws(() => with_(wrong), (e) => e.code === 'GUEST_FILES' && says.test(e.message) && /config\.json/.test(e.message), JSON.stringify(wrong));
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
