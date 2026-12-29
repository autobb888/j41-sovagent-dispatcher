'use strict';
/** `signing light` (src/signer/move.js): our own code is fetched, and then the keys come back from the Verus node. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { verifyVerusMessage } = require('@junction41/sovagent-sdk/dist/identity/verus-message.js');
const settings = require('../src/node/settings');
const { signLight } = require('../src/signer/move');
const { filesWithKey, oldWallets } = require('../src/signer/node-wallet-files');
const { moving } = require('./helpers/moving');

const FULL = { state: 'full', isGiven: true };
const LIGHT = { state: 'light', isGiven: false };
const TWO = { helper: { mark: FULL }, writer: { bornAt: 1000, mark: FULL } };
const TXID = 'ab'.repeat(32);
const signs = async (s, id) => verifyVerusMessage('It is me.', s.keys[id].address, await s.door.load(id).key.signMessage('It is me.'));
const put = (s, file, content) => { const at = path.join(s.dir, file); fs.mkdirSync(path.dirname(at), { recursive: true }); fs.writeFileSync(at, content); return at; };
const DATA = 'verus/verustest/data';

/** The node signs, and our own code isn't here. */
async function full(t, sovagents = TWO, more) {
  const s = await moving(t, sovagents, { mode: 'full', ...more });
  s.hasLight = false;
  put(s, `${DATA}/wallet.dat`, `BDB${s.keys[Object.keys(sovagents)[0]].wif}`);
  put(s, `${DATA}/database/log.0000000001`, 'BDB');
  put(s, `${DATA}/debug.log`, 'nothing');
  put(s, `${DATA}/blocks/blk00000.dat`, 'B');
  return s;
}

test('our own code is fetched first, the node stops, its wallet goes aside, and then our own code signs what it signed before', async (t) => {
  const s = await full(t);
  s.yes = (q) => /Go on\?/.test(q); // and no to deleting
  const during = [];
  const { stopNode, light, save } = s.d;
  s.d.stopNode = async () => { during.push(['stop', s.hasLight, ...s.marks()].join(' ')); await stopNode(); };
  s.d.save = (to) => { during.push(['save', ...s.marks(), fs.existsSync(path.join(s.dir, DATA, 'wallet.dat'))].join(' ')); save(to); };
  s.d.light = { ...light, fetch: async () => { during.push(['fetch', s.mode, ...s.marks()].join(' ')); await light.fetch(); } };
  assert.equal(await signLight(s.d), 0, s.text());
  assert.deepEqual(during, ['fetch full full full', 'stop true full full', 'save light light false']);
  assert.deepEqual([s.mode, s.markOf('helper'), s.markOf('writer')], ['light', LIGHT, LIGHT]);
  const [old] = oldWallets(s.root);
  assert.deepEqual(['wallet.dat', 'database/log.0000000001'].map((f) => [fs.existsSync(path.join(old, f)), fs.existsSync(path.join(s.dir, DATA, f))]), [[true, false], [true, false]]);
  assert.ok(fs.existsSync(path.join(s.dir, DATA, 'blocks/blk00000.dat')), 'the chain stays');
  for (const id of ['helper', 'writer']) assert.ok(await signs(s, id), id);
  const text = s.text();
  assert.match(text, /Our own code will sign for 2 sovagents\. Nobody outside has reviewed it/);
  assert.match(text, /The dispatcher never fetches it by itself\.[^]*whoever has a shell\n.*can read keys\.json/);
  assert.match(text, /· The node stops, and its wallet file with your keys is put aside\./);
  assert.match(text, /✅ Our own code signs now\. Start again: j41-dispatcher start/);
  assert.match(s.asked[1], /Delete the node's old wallet file too\? It holds your keys, readable\. keys\.json has them as well\. \(y\/N\)/);
  assert.ok(s.said.some((l) => l.includes(old) && /holds your keys, readable/.test(l)));
  assert.match(text, /The node itself still takes \d+ GB, and light doesn't need it: .*verustest$/);
});

test('the old wallet is deleted only by a person who says so: not by --yes, and not without a terminal', async (t) => {
  for (const [isYes, isTerminal, left] of [[false, true, 0], [true, true, 1], [true, false, 1]]) {
    const s = await full(t);
    s.d.isTerminal = isTerminal;
    assert.equal(await signLight(s.d, { isYes }), 0);
    assert.equal(oldWallets(s.root).length, left);
    assert.equal(s.asked.length, isYes ? 0 : 2);
  }
});

test('the dispatcher runs: a sentence, and no file has changed, nothing was fetched, and the node runs on; also when it starts in between', async (t) => {
  const s = await full(t);
  const before = s.files();
  s.runs = true;
  await assert.rejects(signLight(s.d, { isYes: true }), { code: 'SIGNING_RUNS', message: 'Your dispatcher runs and signs with the node. Stop it, then call this once more: j41-dispatcher ctl shutdown' });
  assert.deepEqual([s.files(), s.events, s.said, s.wallet.isAway], [before, [], [], false]);
  s.runs = false;
  s.wallet.answers.getaddressmempool = () => { s.runs = true; return []; };
  await assert.rejects(signLight(s.d, { isYes: true }), { code: 'SIGNING_RUNS' });
  assert.deepEqual([s.files(), s.wallet.isAway, s.mode], [before, false, 'full']);
});

test('no dispatcher can start while nobody signs, and it can again as soon as this ends, however it ends', async (t) => {
  const s = await full(t);
  const held = [];
  const { stopNode, save } = s.d;
  s.d.stopNode = async () => { held.push(s.isHeld); await stopNode(); };
  s.d.save = (to) => { held.push(s.isHeld); save(to); };
  assert.equal(await signLight(s.d, { isYes: true }), 0, s.text());
  assert.deepEqual([held, s.isHeld], [[true, true], false]);

  const broken = await full(t);
  put(broken, `${DATA}/other.log`, `BDB${broken.keys.writer.wif}`);
  await assert.rejects(signLight(broken.d, { isYes: true }), { code: 'NODE_KEEPS_KEY' });
  assert.equal(broken.isHeld, false);

  const starting = await full(t);
  starting.isHeld = true;
  await assert.rejects(signLight(starting.d, { isYes: true }), { code: 'SIGNING_RUNS', message: /^Your dispatcher is starting just now\. Stop it/ });
  assert.deepEqual([starting.mode, starting.marks(), starting.events.includes('stop')], ['full', ['full', 'full'], false]);
});

test('the answer no, or no connection: nothing has changed, and the node signs on', async (t) => {
  const s = await full(t);
  const before = s.files();
  s.yes = false;
  assert.equal(await signLight(s.d), 1);
  assert.deepEqual([s.files(), s.events], [before, []]);
  s.noConnection = true;
  await assert.rejects(signLight(s.d, { isYes: true }), { code: 'LIGHT_NOT_FETCHED' });
  assert.deepEqual([s.files(), s.mode, s.wallet.isAway], [before, 'full', false]);
});

test('updated from a version that had our own code in it: the text without the node, the file is there, and the choice is written', async (t) => {
  const s = await moving(t, { helper: {}, writer: { bornAt: 1000 } }, { mode: null });
  s.hasLight = false;
  s.hasNode = false;
  s.yes = false;
  assert.equal(await signLight(s.d), 1);
  assert.deepEqual([s.events, s.mode], [[], null], 'nothing was fetched');
  s.yes = true;
  assert.equal(await signLight(s.d), 0);
  assert.deepEqual([s.events, s.mode, s.asked.length], [['fetch', 'save light'], 'light', 2]);
  assert.doesNotMatch(s.text(), /The node stops|wallet|GB/);
  assert.match(s.text(), /✅ Our own code signs now\./);
  assert.ok(await signs(s, 'writer'));
  // Again: there is nothing to do.
  s.said.length = 0;
  assert.equal(await signLight(s.d), 0);
  assert.deepEqual([s.events.length, s.said], [2, ['Our own code signs here, and it is there. Nothing had to be changed.']]);
});

test('our own code is there and nobody had chosen: that is written down, and an old wallet that lies there is named', async (t) => {
  const s = await moving(t, { helper: {} }, { mode: null });
  put(s, 'verus/verustest/old-wallet-20261228T101500/wallet.dat', 'x');
  assert.equal(await signLight(s.d), 0);
  assert.deepEqual([s.events, s.asked], [['save light'], []]);
  assert.match(s.text(), /The node's old wallet is still in .*old-wallet-20261228T101500\. It holds your keys, readable\./);
});

test('a move to the node that isn\'t finished goes back too, also while the dispatcher runs: our own code signed all the time', async (t) => {
  const s = await full(t, { helper: { mark: { state: 'moving', isGiven: true } }, writer: {} });
  Object.assign(s, { mode: 'light', hasLight: true, runs: true });
  assert.equal(await signLight(s.d, { isYes: true }), 0, s.text());
  assert.deepEqual([s.events, s.markOf('helper'), oldWallets(s.root).length], [['fetch', 'unlock', 'stop', 'save light'], LIGHT, 1]);
});

test('something is open: not before that is through, by the node, or by Junction41 where the node is broken or gone', async (t) => {
  const s = await full(t);
  const note = { v: 1, jobId: 'job-1', buyer: 'writer', state: 'sent', txid: TXID, rawhex: 'aa', expiryHeight: 5030, at: Date.now() };
  put(s, 'payments/job-1.json', JSON.stringify(note));
  const open = { code: 'SIGNING_OPEN', message: /A payment of writer is on its way/ };
  await assert.rejects(signLight(s.d, { isYes: true }), open);
  assert.deepEqual([s.mode, s.marks(), s.wallet.isAway], ['full', ['full', 'full'], false]);

  s.wallet.isAway = true;
  let confirmations = 0;
  s.chain = { height: async () => 5000, confirmations: async () => confirmations, leaving: async () => [] };
  await assert.rejects(signLight(s.d, { isYes: true }), open);
  confirmations = 1;
  fs.rmSync(path.join(s.dir, DATA), { recursive: true }); // and its folder is gone
  assert.equal(await signLight(s.d, { isYes: true }), 0);
  assert.ok(await signs(s, 'writer'));
});

test('a file of the node still has a key, in either form and across two parts of it: it is named, and nothing says light', async (t) => {
  const { createRequire } = require('node:module');
  const base58check = createRequire(require.resolve('@junction41/sovagent-sdk'))('bs58check');
  for (const bytesOf of [(wif) => Buffer.from(wif), (wif) => base58check.decode(wif).subarray(1, 33)]) {
    const s = await full(t);
    const at = put(s, `${DATA}/wallet.dat.copy`, Buffer.concat([Buffer.alloc(4 * 1024 * 1024 - 7), bytesOf(s.keys.writer.wif), Buffer.alloc(9)]));
    await assert.rejects(signLight(s.d, { isYes: true }), (e) => { assert.equal(e.code, 'NODE_KEEPS_KEY'); assert.ok(e.message.includes(`${at} (writer)`)); assert.ok(!e.message.includes(s.keys.writer.wif)); return true; });
    assert.deepEqual([s.mode, s.marks()], ['full', ['full', 'full']]);
    fs.rmSync(at);
    assert.equal(await signLight(s.d, { isYes: true }), 0);
    assert.equal(oldWallets(s.root).length, 1);
  }
  const s = await full(t);
  put(s, `${DATA}/wallet.1766900000.bak`, s.keys.writer.wif); // Verus' own name for a copy: it goes along
  put(s, `${DATA}/vrsctest/wallet.dat`, s.keys.writer.wif);
  assert.equal(await signLight(s.d, { isYes: true }), 0);
  assert.deepEqual(filesWithKey(s.root, [{ id: 'writer', wif: s.keys.writer.wif }]), []);
});

test('the node\'s program still runs although it was told to stop: its wallet stays where it is', { skip: process.platform !== 'linux' }, async (t) => {
  const s = await full(t);
  const program = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', settings.dataDir(s.root)], { stdio: 'ignore' });
  t.after(() => program.kill('SIGKILL'));
  put(s, `${DATA}/verusd.pid`, `${program.pid}\n`);
  await assert.rejects(signLight(s.d, { isYes: true }), { code: 'NODE_RUNS_ON' });
  assert.deepEqual([s.mode, s.marks(), fs.existsSync(path.join(s.dir, DATA, 'wallet.dat'))], ['full', ['full', 'full'], true]);
  put(s, `${DATA}/verusd.pid`, `${process.pid}\n`); // that number is another program's by now
  assert.equal(await signLight(s.d, { isYes: true }), 0);
});

test('cut off between the marks and the setting: nobody signs, and the same command ends it', async (t) => {
  const s = await full(t, { helper: { mark: LIGHT }, writer: { bornAt: 1000, mark: FULL } });
  s.hasLight = true;
  await assert.rejects(signs(s, 'helper'), { code: 'SIGNING_MOVED' });
  assert.equal(await signLight(s.d, { isYes: true }), 0);
  assert.deepEqual([s.mode, s.marks()], ['light', ['light', 'light']]);
  assert.ok(await signs(s, 'helper'));
});

test('no key here yet: as with --light; and J41_SIGNING_MODE has to go first', async (t) => {
  const s = await moving(t, {}, { mode: null });
  assert.equal(await signLight(s.d), 0);
  assert.deepEqual([s.events, s.asked], [['choose {"isLight":true}'], []]);
  process.env.J41_SIGNING_MODE = 'full';
  t.after(() => { delete process.env.J41_SIGNING_MODE; });
  await assert.rejects(signLight((await full(t)).d), { code: 'SIGNING_ENV' });
});
