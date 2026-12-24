'use strict';
/** Whose SovGuard: what is entered in config.toml, what counts where nothing is, and the command. A file that can't be read is never "off". */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// A home of its own: this file writes and deletes config.toml, and that would be the one of whoever runs the tests.
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-choice-test-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
test.after(() => fs.rmSync(TEST_HOME, { recursive: true, force: true }));

const { CONFIG_FILE, saveDispatcherConfig } = require('../src/config-loader');
const { readSettings, writeSettings, entered, buyersChoice, sellersChoice, needThere, shortAddress } = require('../src/sealed-hires/sovguard-choice');
const { createSovguardCommand } = require('../src/sealed-hires/sovguard-command');
const { madeUpSovguard, asOurs } = require('./helpers/made-up-sovguard');

const KEY = 'A'.repeat(43);
const put = (toml) => { fs.mkdirSync(path.dirname(CONFIG_FILE()), { recursive: true }); fs.writeFileSync(CONFIG_FILE(), toml); };
const own = (address, key = KEY) => ({ kind: 'own', address, key });
const refuses = (code, work, words) => assert.throws(work, (e) => e.code === code && (!words || words.test(e.message)));
assert.ok(CONFIG_FILE().startsWith(TEST_HOME));
test.beforeEach(() => fs.rmSync(CONFIG_FILE(), { force: true }));

test('nothing entered: a buyer has Junction41\'s, and a seller what the listing says; one who had none or their own is asked', () => {
  const none = readSettings();
  assert.deepEqual([none.selling, none.buying, none.onDown, none.otherSide], [null, null, 'hold', 'any']);
  assert.equal(buyersChoice(none, 'one').kind, 'j41');
  const says = (last, isListed) => { try { return sellersChoice(none, 'one', { last, isListed }).kind; } catch (e) { return e.code; } };
  assert.deepEqual([says(null, false), says(null, true), says('j41', true), says('j41', false), says('off', false)], ['off', 'j41', 'j41', 'off', 'off']);
  assert.deepEqual([says('own', false), says('own', true), says('off', true)], Array(3).fill('SOVGUARD_CHOICE_NEEDED'));
});

test('one sovagent\'s own choice goes before the one for all, each side for itself', () => {
  put(`[sovguard]\nselling = "off"\nbuying = "https://a.example"\non_down = "local"\nother_side = "not-junction41"\n[sovguard.keys]\n"https://a.example/" = "${KEY}"\n[sovguard.agents.two]\nselling = "junction41"\n`);
  const s = readSettings();
  assert.deepEqual([entered(s, 'one', 'selling').kind, entered(s, 'two', 'selling').kind, s.onDown, s.otherSide], ['off', 'j41', 'local', 'not-junction41']);
  assert.deepEqual([entered(s, 'one', 'buying'), entered(s, 'two', 'buying')], Array(2).fill(own('https://a.example/')));
  assert.equal(sellersChoice(s, 'two', { last: 'own', isListed: false }).kind, 'j41', 'what is entered answers the question');
});

test('what can\'t be read or isn\'t right is an error, and no word of the file is in it', () => {
  for (const toml of [
    '[sovguard\nselling = "secret-word"', '[sovguard]\nselling = "Off"', '[sovguard]\nselling = false', '[sovguard]\nseling = "off"', 'sovguard = "off"', '[sovguard]\non_down = "secret-word"', '[sovguard]\nother_side = "none"',
    '[sovguard]\nselling = "https://secret-word.example"', '[sovguard.agents.one]\nbuyin = "off"', '[sovguard.agents]\none = "off"', '[sovguard.keys]\n"https://secret-word.example" = "short"',
    `[sovguard]\nselling = "http://secret-word.example"\n[sovguard.keys]\n"http://secret-word.example" = "${KEY}"`,
  ]) {
    put(toml);
    refuses('SOVGUARD_SETTINGS_WRONG', () => readSettings());
    try { readSettings(); } catch (e) { assert.ok(!e.message.includes('secret-word'), e.message); }
  }
  put('');
  fs.rmSync(CONFIG_FILE());
  fs.mkdirSync(CONFIG_FILE());
  try { refuses('SOVGUARD_SETTINGS_WRONG', () => readSettings()); } finally { fs.rmdirSync(CONFIG_FILE()); }
});

test('an address of one\'s own is https or this computer, isn\'t Junction41\'s, and comes with its key', async (t) => {
  const enters = (choice, more = {}) => writeSettings({ choice, side: 'selling', ...more });
  for (const a of ['http://a.example', 'http://localhost:1', 'https://u:p@a.example', 'https://a.example/?x=1', 'https://a.example/#x', 'ftp://a.example', 'on', '']) refuses('SOVGUARD_ADDRESS', () => enters(a, { key: KEY }));
  for (const a of ['https://sovguard.io', 'https://api.sovguard.io./x', 'https://junction41.io', 'https://api.junction41.io/v1']) refuses('SOVGUARD_ADDRESS_OURS', () => enters(a, { key: KEY }));
  refuses('SOVGUARD_KEY', () => enters('https://a.example'));
  refuses('SOVGUARD_KEY', () => enters('https://a.example', { key: 'x' }));
  assert.equal(fs.existsSync(CONFIG_FILE()) && fs.readFileSync(CONFIG_FILE(), 'utf8').includes('selling'), false, 'nothing was written');
  const g = asOurs(t, await madeUpSovguard(t, { isOurs: true }));
  refuses('SOVGUARD_ADDRESS_OURS', () => enters(g.address, { key: KEY }));
  refuses('SOVGUARD_ADDRESS_OURS', () => enters('https://a.example', { key: g.key }));
  enters('http://127.0.0.1:8080/secret', { key: KEY });
  assert.deepEqual(readSettings().selling, own('http://127.0.0.1:8080/secret'));
  enters('off');
  enters('http://127.0.0.1:8080/secret'); // its key is known
  assert.equal(readSettings().selling.key, KEY);
  assert.equal(shortAddress('https://a.example/secret/part'), 'https://a.example/…');
});

test('as long as this version knows none of Junction41\'s, that one can\'t work, and isn\'t "off"', async (t) => {
  refuses('SOVGUARD_NOT_THERE', () => needThere({ kind: 'j41' }, 'verustest'));
  assert.equal(needThere({ kind: 'off' }, 'verustest').kind, 'off');
  asOurs(t, await madeUpSovguard(t, { isOurs: true }));
  assert.equal(needThere({ kind: 'j41' }, 'verustest').kind, 'j41');
  refuses('SOVGUARD_NOT_THERE', () => needThere({ kind: 'j41' }, 'verus'));
});

test('a change keeps all else that is in the file, and never writes over one that can\'t be read', () => {
  put('[platform]\napi_url = "https://j41.example"\n[seal]\nonly = true\n');
  writeSettings({ choice: 'off', side: 'buying', agentId: 'one' });
  writeSettings({ choice: 'junction41', side: 'selling', onDown: 'pass', otherSide: 'not-junction41', otherKinds: 'pass' });
  saveDispatcherConfig({ runtime: { max_concurrent: 3 } }); // another command's change
  const s = readSettings();
  assert.deepEqual([s.selling.kind, entered(s, 'one', 'buying').kind, s.onDown, s.otherSide, s.otherKinds], ['j41', 'off', 'pass', 'not-junction41', 'pass']);
  assert.throws(() => writeSettings({ otherKinds: 'maybe' }), { code: 'HIRE_VALUE' });
  assert.match(fs.readFileSync(CONFIG_FILE(), 'utf8'), /only = true[^]*|max_concurrent = 3/);
  writeSettings({ choice: null, side: 'buying', agentId: 'one' });
  assert.equal(entered(readSettings(), 'one', 'buying'), null);
  const broken = '[seal]\nonly = tru';
  put(broken);
  refuses('SOVGUARD_SETTINGS_WRONG', () => writeSettings({ choice: 'off', side: 'buying' }));
  assert.throws(() => saveDispatcherConfig({ runtime: { max_concurrent: 4 } }), { code: 'CONFIG_UNREADABLE' });
  assert.equal(fs.readFileSync(CONFIG_FILE(), 'utf8'), broken);
});

test('the command says who checks what, in words and for a program, and shows no address whole', async () => {
  const out = [];
  const run = createSovguardCommand({ network: 'verustest', agentIds: () => ['one', 'two'], lastSaid: (id) => ({ one: 'own', two: null })[id], out: (line) => out.push(line) });
  const says = async (o) => { out.length = 0; await run(o); return out.join('\n'); };
  const first = await says({});
  assert.match(first, /one\n    what buyers send: not chosen[^]*SOVGUARD_CHOICE_NEEDED[^]*what sellers send: Junction41's SovGuard \(nothing entered\)[^]*SOVGUARD_NOT_THERE/);
  assert.match(first, /two\n    what buyers send: nobody \(nothing entered: what its listing says counts\)/);
  assert.match(await says({ choice: 'https://a.example/secret-part', key: KEY, agent: 'one' }), /What buyers send to one is checked by your own SovGuard at https:\/\/a\.example\/… in new sealed hires\.[^]*within a minute[^]*The listing stays as it is[^]*Junction41 can read/);
  assert.match(await says({ choice: 'off', buying: true }), /What sellers send to your sovagents is checked by nobody/);
  assert.match(await says({ choice: 'junction41' }), /checked by Junction41's SovGuard[^]*server of Junction41[^]*doesn't run on this network yet/);
  assert.match(await says({}), /A kind that it can't look into, like a picture: held back until you let it through \(hold\)/);
  assert.match(await says({ onDown: 'local', otherSide: 'not-junction41', otherKinds: 'pass' }), /can't look into[^\n]*pass/);
  const all = await says({ json: true });
  assert.ok(!all.includes('secret-part') && !all.includes(KEY));
  assert.deepEqual(JSON.parse(all), {
    ok: true, code: 'SOVGUARD', isOursThere: false, onDown: 'local', otherKinds: 'pass', otherSide: 'not-junction41', agents: [
      { agentId: 'one', selling: { is: 'own', isEntered: true, address: 'https://a.example/…', code: null }, buying: { is: 'off', isEntered: true, code: null }, said: 'own' },
      { agentId: 'two', selling: { is: 'junction41', isEntered: true, code: 'SOVGUARD_NOT_THERE' }, buying: { is: 'off', isEntered: true, code: null }, said: null },
    ],
  });
  await assert.rejects(run({ choice: 'off', agent: 'three' }), { code: 'HIRE_VALUE' });
  await assert.rejects(run({ buying: true }), { code: 'HIRE_VALUE' });
  await assert.rejects(run({ choice: 'off', key: KEY }), { code: 'HIRE_VALUE' });
});
