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
const { HireError } = require('../src/sealed-hires/errors');
const { createSovguardCommand, setupSays } = require('../src/sealed-hires/sovguard-command');
const { madeUpSovguard, asOurs, noneOfOurs } = require('./helpers/made-up-sovguard');

const KEY = 'A'.repeat(43);
const put = (toml) => { fs.mkdirSync(path.dirname(CONFIG_FILE()), { recursive: true }); fs.writeFileSync(CONFIG_FILE(), toml); };
const own = (address, key = KEY) => ({ kind: 'own', address, key });
const refuses = (code, work, words) => assert.throws(work, (e) => e.code === code && (!words || words.test(e.message)));
assert.ok(CONFIG_FILE().startsWith(TEST_HOME));
test.beforeEach(() => fs.rmSync(CONFIG_FILE(), { force: true }));

test('nothing entered: the listing counts for a seller, and what the account says for a buyer; one whose choice is gone is asked', () => {
  const none = readSettings();
  assert.deepEqual([none.selling, none.buying, none.onDown, none.otherSide], [null, null, 'hold', 'any']);
  const buys = (last, isAsked) => { try { return buyersChoice(none, 'one', { last, isAsked }).kind; } catch (e) { return e.code; } };
  assert.deepEqual([buys(null, true), buys(null, false)], ['j41', 'off'], 'the account asks for it, or not');
  // `last` is what was entered with the last order. Where the account gives the same nobody has to be asked.
  assert.deepEqual([buys('j41', true), buys('off', false)], ['j41', 'off']);
  assert.deepEqual([buys('own', true), buys('own', false), buys('off', true), buys('j41', false)], Array(4).fill('SOVGUARD_BUYING_NEEDED'));
  const says = (last, isListed, wasEntered) => { try { return sellersChoice(none, 'one', { last, isListed, wasEntered }).kind; } catch (e) { return e.code; } };
  for (const was of [true, null, undefined]) { // null: a version that didn't note it said this
    assert.deepEqual([says(null, false, was), says(null, true, was), says('j41', true, was), says('j41', false, was), says('off', false, was)], ['off', 'j41', 'j41', 'off', 'off']);
    assert.deepEqual([says('own', false, was), says('own', true, was), says('off', true, was)], Array(3).fill('SOVGUARD_CHOICE_NEEDED'));
  }
  // Nobody entered it, or they took it back: then it was no choice, and the listing may change it.
  for (const last of [null, 'off', 'own', 'j41']) assert.deepEqual([says(last, true, false), says(last, false, false)], ['j41', 'off'], String(last));
});

test('one sovagent\'s own choice goes before the one for all, each side for itself', () => {
  put(`[sovguard]\nselling = "off"\nbuying = "https://a.example"\non_down = "local"\nother_side = "not-junction41"\n[sovguard.keys]\n"https://a.example/" = "${KEY}"\n[sovguard.agents.two]\nselling = "junction41"\n`);
  const s = readSettings();
  assert.deepEqual([entered(s, 'one', 'selling').kind, entered(s, 'two', 'selling').kind, s.onDown, s.otherSide], ['off', 'j41', 'local', 'not-junction41']);
  assert.deepEqual([entered(s, 'one', 'buying'), entered(s, 'two', 'buying')], Array(2).fill(own('https://a.example/')));
  assert.equal(sellersChoice(s, 'two', { last: 'own', isListed: false }).kind, 'j41', 'what is entered answers the question');
  assert.equal(buyersChoice(s, 'two', { last: 'off', isListed: true }).kind, 'own');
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
  noneOfOurs(t);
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

/** What the command gets of a sovagent: what its key said last, whether that was entered, what it had entered for its last order, its listing, 'yes', 'no', 'none', or the code of why that can't be read, and what its account says on its VerusID, or the code of why that can't. */
const sovagent = ({ said = null, bought = null, entered: was = null, listing = 'none', account = null } = {}) => {
  const fails = () => { throw new HireError(listing); };
  const isCode = /^[A-Z]/.test(listing);
  const is = { said, bought, was };
  return {
    said: { said: () => is.said, wasEntered: () => is.was, noteEntered: (now) => { is.was = now; }, bought: () => is.bought, noteBought: (kind) => { is.bought = kind; } },
    published: { sovguard: async () => (isCode ? fails() : listing === 'yes' ? 'j41' : null), isUnlistedAtNode: async () => listing === 'none', accountWord: async () => { if (/^[A-Z]/.test(account)) throw new HireError(account); return account; } },
  };
};
const commandFor = (agents) => {
  const out = [];
  const run = createSovguardCommand({ network: 'verustest', agentIds: () => Object.keys(agents), partsOf: (id) => agents[id], out: (line) => out.push(line) });
  return { run, says: async (o) => { out.length = 0; await run(o); return out.join('\n'); } };
};

test('without a choice the command says for each side whether it is on, and why', async (t) => {
  const { says } = commandFor({ one: sovagent({ listing: 'yes', account: 'junction41' }), two: sovagent({ listing: 'no', account: 'none' }), three: sovagent(), four: sovagent({ listing: 'HIRE_LISTING_UNSURE', account: 'ACCOUNT_UNREAD' }), five: sovagent({ said: 'j41', listing: 'HIRE_LISTING_UNREAD' }) });
  asOurs(t, await madeUpSovguard(t, { isOurs: true }));
  const first = await says({});
  assert.match(first, /  one\n    what buyers send: on, Junction41's SovGuard \(your listing on the chain says yes\)\n    what sellers send: on, Junction41's SovGuard \(your account says on its VerusID: junction41\)\n/);
  assert.match(first, /  two\n    what buyers send: off \(your listing on the chain says no\)\n    what sellers send: off \(your account says on its VerusID: none\)\n/);
  assert.match(first, /  three\n    what buyers send: off \(nothing entered here, and nothing on the chain\)\n    what sellers send: off \(nothing entered here, and nothing on the chain\)\n/);
  assert.match(first, /  four\n    what buyers send: not known now\n      HIRE_LISTING_UNSURE: [^\n]*\n    what sellers send: not known now\n      ACCOUNT_UNREAD: /);
  assert.match(first, /  five\n    what buyers send: on, Junction41's SovGuard \(its key says so; the listing can't be read now\)\n    what sellers send: off \(nothing entered here/);
  put('[sovguard]\nbuying = "off"\n[sovguard.agents.two]\nselling = "junction41"\n');
  const second = await says({});
  assert.match(second, /  one\n    what buyers send: on[^\n]*says yes\)\n    what sellers send: not known now\n      ACCOUNT_ASKS_FOR_SOVGUARD: /, 'less than the account asks for: nothing is ordered like that');
  assert.match(second, /  two\n    what buyers send: on, Junction41's SovGuard \(entered here\)\n    what sellers send: off \(entered here\)\n/);
  const { agents } = JSON.parse(await says({ json: true }));
  assert.deepEqual(agents.map((a) => [a.agentId, a.selling.is, a.selling.why, a.selling.code, a.buying.is, a.buying.why, a.buying.code]), [
    ['one', 'junction41', 'listing', null, null, null, 'ACCOUNT_ASKS_FOR_SOVGUARD'], ['two', 'junction41', 'entered', null, 'off', 'entered', null], ['three', 'off', 'nothing', null, 'off', 'entered', null],
    ['four', null, null, 'HIRE_LISTING_UNSURE', null, null, 'ACCOUNT_UNREAD'], ['five', 'junction41', 'key', null, 'off', 'entered', null],
  ]);
});

test('while Junction41\'s isn\'t there, a listing\'s yes stops no hire: off, and said why; what the account asks for stops its orders', async (t) => {
  noneOfOurs(t);
  const { says } = commandFor({ one: sovagent({ listing: 'yes' }), two: sovagent({ listing: 'HIRE_LISTING_UNREAD', account: 'junction41' }) });
  const now = await says({});
  assert.match(now, /  one\n    what buyers send: off \(your listing on the chain says yes, but Junction41's doesn't run for sealed hires yet\)\n    what sellers send: off \(nothing entered here, and nothing on the chain\)\n/);
  assert.match(now, /  two\n[^]*what sellers send: not known now\n      ACCOUNT_ASKS_FOR_SOVGUARD: [^\n]*doesn't run for sealed hires yet[^\n]*account sovguard <account> none/);
  const { agents } = JSON.parse(await says({ json: true }));
  assert.deepEqual(agents.map((a) => a.buying), [{ is: 'off', why: 'nothing', isEntered: false, code: null }, { is: null, why: null, isEntered: false, code: 'ACCOUNT_ASKS_FOR_SOVGUARD' }]);
  assert.deepEqual(agents.map((a) => [a.selling.is, a.selling.why, a.selling.code]), [['off', 'not_there', null], [null, null, 'HIRE_LISTING_UNREAD']]);
});

test('the listing is read only where nobody entered anything for what is sold', async () => {
  const never = async () => { throw new Error('nobody has to ask'); };
  const { says } = commandFor({ one: { ...sovagent(), published: { sovguard: never, isUnlistedAtNode: never, accountWord: async () => null } } });
  put('[sovguard]\nbuying = "off"\nselling = "off"\n');
  assert.equal((await says({})).match(/off \(entered here\)/g).length, 2);
});

test('the command enters a choice, in words and for a program, and shows no address whole', async (t) => {
  noneOfOurs(t);
  const { run, says } = commandFor({ one: sovagent({ said: 'own' }), two: sovagent() });
  const first = await says({});
  assert.match(first, /one\n    what buyers send: not chosen\n      SOVGUARD_CHOICE_NEEDED[^\n]*\n    what sellers send: off \(nothing entered here/);
  assert.match(await says({ choice: 'https://a.example/secret-part', key: KEY, agent: 'one' }), /What buyers send to one is checked by your own SovGuard at https:\/\/a\.example\/… in new sealed hires\.[^]*within a minute[^]*The listing stays as it is: it has no word for one of your own/);
  const sells = await says({ choice: 'junction41' });
  assert.match(sells, /checked by Junction41's SovGuard[^]*server of Junction41[^]*doesn't run on this network yet/);
  assert.match(sells, /Nothing is entered for what sellers send you, so that goes by what your account says on its VerusID \(j41-dispatcher account show <account>\)\. To choose it here: the same command with --buying/);
  assert.match(await says({ choice: 'off', buying: true }), /What sellers send to your sovagents is checked by nobody/);
  assert.doesNotMatch(await says({ choice: 'junction41' }), /Nothing is entered for what sellers send you/);
  assert.match(await says({ choice: 'off', agent: 'two' }), /The listing's SovGuard then says no\./);
  await says({ choice: 'junction41', agent: 'two' });
  assert.match(await says({}), /A kind that it can't look into, like a picture: held back until you let it through \(hold\)/);
  assert.match(await says({ onDown: 'local', otherSide: 'not-junction41', otherKinds: 'pass' }), /can't look into[^\n]*pass[^]*writes it into your offers, where a buyer reads it before they order/);
  const all = await says({ json: true });
  assert.ok(!all.includes('secret-part') && !all.includes(KEY));
  assert.deepEqual(JSON.parse(all), {
    ok: true, code: 'SOVGUARD', isOursThere: false, onDown: 'local', otherKinds: 'pass', otherSide: 'not-junction41', agents: [
      { agentId: 'one', selling: { is: 'own', why: 'entered', isEntered: true, address: 'https://a.example/…', code: null }, buying: { is: 'off', why: 'entered', isEntered: true, code: null }, said: 'own' },
      { agentId: 'two', selling: { is: 'junction41', why: 'entered', isEntered: true, code: 'SOVGUARD_NOT_THERE' }, buying: { is: 'off', why: 'entered', isEntered: true, code: null }, said: null },
    ],
  });
  // The same once there is one: nothing is missing any more.
  asOurs(t, await madeUpSovguard(t, { isOurs: true }));
  const there = await says({ choice: 'junction41' });
  assert.match(there, /checked by Junction41's SovGuard[^]*server of Junction41/);
  assert.doesNotMatch(there, /⚠️|doesn't run/);
  const { isOursThere, agents: [, two] } = JSON.parse(await says({ json: true }));
  assert.deepEqual([isOursThere, two.selling], [true, { is: 'junction41', why: 'entered', isEntered: true, code: null }]);

  await assert.rejects(run({ choice: 'off', agent: 'three' }), { code: 'HIRE_VALUE' });
  await assert.rejects(run({ buying: true }), { code: 'HIRE_VALUE' });
  await assert.rejects(run({ choice: 'off', key: KEY }), { code: 'HIRE_VALUE' });
});

test('taken back, it says what counts now; nobody is asked for a choice that they took back themselves', async (t) => {
  asOurs(t, await madeUpSovguard(t, { isOurs: true }));
  const { says } = commandFor({ one: sovagent({ listing: 'yes', account: 'junction41', bought: 'own' }), two: sovagent({ bought: 'j41', said: 'own' }) });
  assert.match(await says({}), /one[^]*what sellers send: not chosen\n      SOVGUARD_BUYING_NEEDED[^]*two[^]*what sellers send: not chosen\n      SOVGUARD_BUYING_NEEDED/);
  assert.equal(await says({ choice: 'unset', buying: true, agent: 'one' }), '✅ Taken back. What counts now:\n  one\n    what sellers send: on, Junction41\'s SovGuard (your account says on its VerusID: junction41)');
  assert.match(await says({ choice: 'unset', buying: true }), /two\n    what sellers send: off \(nothing entered here, and nothing on the chain\)$/);
  assert.match(await says({}), /  two\n    what buyers send: not chosen\n      SOVGUARD_CHOICE_NEEDED/);
  assert.equal(await says({ choice: 'unset' }), '✅ Taken back. What counts now:\n  one\n    what buyers send: on, Junction41\'s SovGuard (your listing on the chain says yes)\n  two\n    what buyers send: off (nothing entered here, and nothing on the chain)');
  assert.doesNotMatch(await says({}), /not chosen/);
});

test('one who never chose and says yes in the listing has Junction41\'s; one of whom that isn\'t known is asked, in words that are true for them too', async (t) => {
  asOurs(t, await madeUpSovguard(t, { isOurs: true }));
  const { says } = commandFor({ one: sovagent({ said: 'off', entered: false, listing: 'yes' }), two: sovagent({ said: 'off', listing: 'yes' }), three: sovagent({ said: 'own', entered: false, listing: 'HIRE_LISTING_UNREAD' }) });
  const now = await says({});
  assert.match(now, /  one\n    what buyers send: on, Junction41's SovGuard \(your listing on the chain says yes\)/);
  const [, sentence] = /  two\n    what buyers send: not chosen\n      SOVGUARD_CHOICE_NEEDED: ([^\n]*)/.exec(now);
  assert.match(sentence, /or none, and nothing is entered for it in config\.toml now[^]*sovguard off \| junction41 \| <address>[^]*your listing on the chain: j41-dispatcher sovguard unset\.$/);
  assert.doesNotMatch(sentence, /any more|again/, 'they may never have chosen');
  assert.match(now, /  three\n    what buyers send: not known now\n      HIRE_LISTING_UNREAD/, 'taken back, and the listing can\'t be read: what the key says isn\'t it');
});

test('entering a choice notes that it was entered, for whom it counts; taking the one for all back leaves one sovagent\'s own', async () => {
  const agents = { one: sovagent({ entered: false }), two: sovagent({ bought: 'own' }) };
  const { says } = commandFor(agents);
  const was = () => Object.values(agents).map((a) => a.said.wasEntered());
  await says({ choice: 'off', buying: true });
  assert.deepEqual(was(), [false, null], 'the other side is another choice');
  await says({ choice: 'off', agent: 'two' });
  assert.deepEqual(was(), [false, true]);
  await says({ choice: 'off', buying: true, agent: 'two' });
  await says({ choice: 'off', json: true });
  assert.deepEqual(was(), [true, true]);
  await says({ choice: 'unset', json: true });
  await says({ choice: 'unset', buying: true });
  assert.deepEqual([was(), agents.two.said.bought()], [[false, true], 'own'], 'two has one of its own, on both sides');
});

/** What setup says, and what it asked. `answer`: what somebody types; undefined: the terminal closes; null: there is none. */
async function setupWith({ listing = 'none', account = null, toml = null, said = sovagent().said, ...o } = {}) {
  const answer = 'answer' in o ? o.answer : null;
  if (toml === null) fs.rmSync(CONFIG_FILE(), { force: true }); else put(toml);
  const asked = [];
  let wasAsked = false;
  const is = { wasAsked: () => wasAsked, noteAsked: () => { wasAsked = true; }, ...said };
  const once = () => setupSays({ agentId: 'one', network: 'verustest', listing, account, said: is, ask: answer === null ? null : async (q) => { asked.push(q); return answer ?? null; } });
  return { asked, lines: await once(), once };
}

test('setup asks a buyer once, in plain words, and no is the default', async (t) => {
  asOurs(t, await madeUpSovguard(t, { isOurs: true }));
  const no = await setupWith({ answer: '' });
  assert.equal(no.asked.length, 1);
  assert.match(no.asked[0], /Shall Junction41's SovGuard check what sellers send you in sealed hires\?[^]*[Ii]ts server can read those texts and files then[^]*\(y\/N\) $/);
  assert.match(no.lines.join('\n'), /SovGuard is off for what sellers send you in sealed hires[^\n]*j41-dispatcher sovguard junction41 --buying/);
  assert.equal(readSettings().buying ?? entered(readSettings(), 'one', 'buying'), null, 'a no enters nothing: what the account says one day counts');
  await no.once();
  assert.equal(no.asked.length, 1, 'once');
  const yes = await setupWith({ answer: 'y' });
  assert.deepEqual([entered(readSettings(), 'one', 'buying').kind, entered(readSettings(), 'two', 'buying'), entered(readSettings(), 'one', 'selling')], ['j41', null, null], 'for this sovagent, and for what it buys');
  assert.match(yes.lines.join('\n'), /^✅ What sellers send to one is checked by Junction41's SovGuard[^]*sovguard off --buying/);
  await yes.once();
  assert.equal(yes.asked.length, 1);
});

test('setup asks nobody where there is no terminal, where a listing or an entry says it, or while Junction41\'s isn\'t there', async (t) => {
  noneOfOurs(t);
  const early = await setupWith({ answer: '' });
  assert.deepEqual([early.asked, early.lines.length, /^SovGuard is off for what sellers send you[^\n]*Junction41's doesn't run for sealed hires yet[^\n]*<address>/.test(early.lines[0])], [[], 1, true]);
  assert.match((await setupWith({ listing: 'yes' })).lines.join('\n'), /^Your listing says yes to SovGuard, and Junction41's doesn't run for sealed hires yet\. So nobody checks what buyers send you\. One of your own: [^\n]*\nSovGuard is off for what sellers send you in sealed hires: nobody checks it\. Junction41's doesn't run/);
  asOurs(t, await madeUpSovguard(t, { isOurs: true }));
  await early.once();
  assert.equal(early.asked.length, 1, 'it wasn\'t asked before, so it is now');
  const closed = await setupWith({ answer: undefined });
  await closed.once();
  assert.deepEqual([closed.asked.length, entered(readSettings(), 'one', 'buying')], [2, null], 'a terminal that closed is no answer, neither yes nor no');
  const alone = await setupWith();
  assert.match(alone.lines.join('\n'), /^SovGuard is off for what sellers send you in sealed hires/);
  const listed = await setupWith({ listing: 'yes', answer: 'y' });
  assert.deepEqual([listed.asked, listed.lines.length], [[], 2]);
  assert.match(listed.lines[0], /^SovGuard is on for what buyers send you in sealed hires, because your listing says yes: Junction41's server checks it, and can read it then\. Not wanted: j41-dispatcher sovguard off /);
  assert.match(listed.lines[1], /^SovGuard is off for what sellers send you in sealed hires: nobody checks it\. To have Junction41's: j41-dispatcher account sovguard <account> junction41/);
  const asks = await setupWith({ account: 'junction41', answer: 'y' });
  assert.deepEqual([asks.asked, asks.lines.length], [[], 1]);
  assert.match(asks.lines[0], /^SovGuard is on for what sellers send you, because your account says so on its VerusID/);
  assert.match((await setupWith({ account: 'unreadable' })).lines.join('\n'), /^⚠️  What stands on the VerusID[^\n]*Write it anew/);
  const no = await setupWith({ listing: 'no', answer: 'y' });
  assert.deepEqual([no.asked, no.lines.length, /^SovGuard is off for what buyers and sellers send you in sealed hires: nobody checks it/.test(no.lines[0])], [[], 1, true]);
  for (const toml of ['[sovguard]\nselling = "off"\nbuying = "off"\n', '[sovguard.agents.one]\nselling = "off"\nbuying = "junction41"\n']) {
    const is = await setupWith({ toml, answer: 'y', listing: 'yes' });
    assert.deepEqual([is.asked, is.lines], [[], []]);
  }
  assert.match((await setupWith({ toml: '[sovguard]\nselling = 1\n', answer: 'y' })).lines.join('\n'), /config\.toml/);
});
