'use strict';
/**
 * What the node may be asked for signing (src/node/wallet-calls.js). Each call that lets the node choose something is refused before anything goes
 * out: which coins it takes, where change goes, whether it sends by itself, and with whose key it signs.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createNode, METHODS } = require('../src/node');
const { createConnection } = require('../src/node/connection');
const settings = require('../src/node/settings');
const { WALLET_CALLS } = require('../src/node/wallet-calls');
const { daemon } = require('./helpers/node-daemon');
const g = require('./helpers/signing-goldens');

const R = g.GOLDEN_ADDRESS;
const I = 'i5WpjyEsnU1W93JezQTkL7SqXGHbe2ZZGg';
const TXID = 'ab'.repeat(32);
const HEX = '0400008085202f89';
const COIN = { txid: TXID, voutnum: 0 };
const IDENTITY = { name: 'writer', parent: I };

/** How each of them is called by us. */
const GOOD = {
  signmessage: [R, 'J41-…|ü €'],
  signdata: [{ address: I, datahash: TXID }],
  validateaddress: [R],
  listidentities: [],
  listlockunspent: [],
  lockunspent: [false, [{ txid: TXID, vout: 1 }]],
  importprivkey: [g.goldenWif(), 'writer', false],
  rescanfromheight: [1_100_000],
  createrawtransaction: [[], { [R]: '1.23456789', [I]: '0.25000000' }, 0, 1_155_300],
  fundrawtransaction: [HEX, [COIN], R, '0.00010000'],
  signrawtransaction: [HEX],
  sendrawtransaction: [HEX],
  updateidentity: [IDENTITY, true, false, '0.00020000', R],
  getidentityhistory: ['writer@', 0, 0],
};

/** A node that is up, or ready, with a made-up connection that notes what is sent. */
function place({ isReady = true, isUp = true, answer = 'ok' } = {}) {
  const sent = [];
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'wallet-calls-'));
  settings.writeNote(root, { version: 'v1.3.0-3', height: 1, port: 1, isWanted: true, isSetUp: true });
  const block = Math.floor(Date.now() / 1000) - (isReady ? 60 : 86_400);
  const node = createNode({
    root, network: 'verustest', runningArgs: () => null, freeBytes: () => 100e9, service: { is: async () => ({ isActive: true }) },
    junction41: async () => ({ blockHeight: 5001, settledBlock: { height: 4991, hash: 'a'.repeat(64) } }),
    tell: async (method, params) => {
      if (method === 'getinfo') {
        if (!isUp) throw Object.assign(new Error('The node doesn\'t answer.'), { code: 'NODE_AWAY' });
        return { name: 'VRSCTEST', testnet: true, chainid: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq', blocks: 5000, longestchain: 5000, connections: 8, tiptime: block, errors: '', VRSCversion: '1.3.0-3' };
      }
      if (method === 'getblockhash') return 'a'.repeat(64);
      sent.push([method, params]);
      return answer;
    },
  });
  return { node, sent, end: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('every call the way that we make it goes out as it is', async (t) => {
  const p = place();
  t.after(p.end);
  assert.deepEqual(Object.keys(WALLET_CALLS).sort(), Object.keys(GOOD).sort());
  for (const [method, params] of Object.entries(GOOD)) assert.equal(await p.node.call(method, params), 'ok', method);
  assert.deepEqual(p.sent, Object.entries(GOOD));
  for (const params of [[R], [I]]) await p.node.call('validateaddress', params);
  await p.node.call('createrawtransaction', [[{ txid: TXID, vout: 1 }], { [R]: '1.00000000' }, 0, 1_155_300]);
  await p.node.call('updateidentity', [IDENTITY, true, false, '0.00020000', I]);
});

const BAD_SOURCES = ['*', 'R*', 'i*', '', undefined, null, 'writer@', `${R} `, R.slice(0, -1), 'zs1qqqq', [R], { address: R }, R.replace(/.$/, (c) => (c === 'a' ? 'b' : 'a'))];

test('whatever would let the node choose is refused, and nothing goes out', async (t) => {
  const p = place();
  t.after(p.end);
  const bad = {
    // The wallet would choose the coins, or where the change goes.
    fundrawtransaction: [
      [HEX], [HEX, []], [HEX, null, R, '0.00010000'], [HEX, [], R, '0.00010000'], [HEX, [{}], R, '0.00010000'], [HEX, [{ txid: TXID, vout: 0 }], R, '0.00010000'], [HEX, [COIN]],
      ...BAD_SOURCES.map((a) => [HEX, [COIN], a, '0.00010000']), [HEX, [COIN], R], [HEX, [COIN], R, 0], [HEX, [COIN], R, 0.00012345], [HEX, [COIN], R, '0.00000000'], [HEX, [COIN], R, '-0.00010000'], [HEX, [COIN], R, '1e-4'], ['', [COIN], R, '0.00010000'],
      [HEX, [COIN], R, '0.00010000', 1],
    ],
    // It would send at once, or work out no fee, or take the coins of others.
    updateidentity: [
      [IDENTITY], ...[false, undefined, null, 'true', 1].map((v) => [IDENTITY, v, false, '0.00020000', R]), ...[true, undefined, null].map((v) => [IDENTITY, true, v, '0.00020000', R]),
      ...[undefined, null, 0, '0', '0.00000000', '-0.00020000', 0.0002, 0.00012345, '', 'NaN'].map((v) => [IDENTITY, true, false, v, R]),
      [IDENTITY, true, false, '0.00020000'], ...BAD_SOURCES.map((a) => [IDENTITY, true, false, '0.00020000', a]), ['writer', true, false, '0.00020000', R], [null, true, false, '0.00020000', R],
    ],
    // It would read the whole chain again, for hours.
    importprivkey: [[g.goldenWif()], [g.goldenWif(), 'writer'], ...[true, undefined, null, 0, 'false'].map((v) => [g.goldenWif(), 'writer', v]), [undefined, 'writer', false]],
    rescanfromheight: [[], [undefined], [-1], ['5'], [1.5]],
    // It would sign something else than this hash, read a file of this computer, or keep something in the open.
    signdata: [
      [], [{}], [{ address: I }], [{ datahash: TXID }], [{ address: I, message: 'x' }], [{ address: I, datahash: TXID, filename: '/etc/passwd' }], [{ address: I, filename: '/etc/passwd' }],
      [{ address: I, datahash: TXID, prefixstring: '' }], [{ address: I, datahash: TXID, vdxfkeys: [] }], [{ address: I, datahash: TXID.slice(2) }], [{ address: I, datahash: 5 }], [{ address: 'writer@', datahash: TXID }],
      [{ address: I, datahash: TXID }, 1], [[I, TXID]], [null],
    ],
    signmessage: [[], [R], ['*', 'x'], ['writer@', 'x'], [R, 5], [R, 'x', 'sig'], [undefined, 'x']],
    // With a key that comes along, or as something else than all of it.
    signrawtransaction: [[], [''], [HEX, []], [HEX, null, [g.goldenWif()]], [HEX, null, null, 'NONE'], [5]],
    sendrawtransaction: [[], [''], [HEX, true], [HEX, false], ['xyz']],
    listlockunspent: [[1]],
    // Without a list the node lets every coin go.
    lockunspent: [[], [true], [true, []], [true, null], ['true', [{ txid: TXID, vout: 1 }]], [true, [{ txid: TXID }]], [true, [{ txid: 'x', vout: 1 }]], [true, [{ txid: TXID, vout: -1 }]], [true, [{ txid: TXID, vout: 1, n: 1 }]], [true, [{ txid: TXID, vout: 1 }], 1]],
    createrawtransaction: [
      [[], { [R]: '1.00000000' }], [[], { [R]: '1.00000000' }, 0], ...[0, undefined, null, -5, '1155300', 1.5].map((h) => [[], { [R]: '1.00000000' }, 0, h]), [[], {}, 0, 1_155_300], [[], null, 0, 1_155_300], [null, { [R]: '1.00000000' }, 0, 1_155_300],
      [[], { [R]: 1 }, 0, 1_155_300], [[], { [R]: 1.23456789 }, 0, 1_155_300], [[], { [R]: { VRSCTEST: 1 } }, 0, 1_155_300], [[], { data: '00' }, 0, 1_155_300], [[], { [R]: '0.00000000' }, 0, 1_155_300], [[], { 'writer@': '1.00000000' }, 0, 1_155_300], [[], { [R]: '1.00000000' }, 5, 1_155_300],
      [[{ txid: TXID, vout: 0, sequence: 1 }], { [R]: '1.00000000' }, 0, 1_155_300], [[{ txid: 'x', vout: 0 }], { [R]: '1.00000000' }, 0, 1_155_300],
    ],
  };
  for (const [method, all] of Object.entries(bad)) {
    for (const params of all) await assert.rejects(p.node.call(method, params), (e) => e.code === 'NODE_CALL_REFUSED' && e.wasSent === false && !e.message.includes(g.goldenWif()), `${method} ${JSON.stringify(params).replaceAll(g.goldenWif(), '<key>')}`);
  }
  assert.deepEqual(p.sent, []);
});

test('what sends by itself, gives a key out or makes a name isn\'t asked at all', async (t) => {
  const p = place();
  t.after(p.end);
  for (const m of ['sendcurrency', 'z_sendmany', 'sendtoaddress', 'dumpprivkey', 'registeridentity', 'sendmany', 'z_mergetoaddress', 'recoveridentity', 'revokeidentity', 'z_exportkey', 'z_getencryptionaddress', 'dumpwallet', 'encryptwallet', 'importwallet', 'keypoolrefill']) {
    await assert.rejects(p.node.call(m, []), { code: 'NODE_METHOD', wasSent: false }, m);
  }
  assert.deepEqual(p.sent, []);
  for (const name of Object.keys(WALLET_CALLS)) assert.equal(METHODS[name], WALLET_CALLS[name]);
});

test('money and the chain need a node that is ready, a text one that is up', async (t) => {
  const behind = place({ isReady: false });
  const away = place({ isUp: false });
  t.after(() => { behind.end(); away.end(); });
  const ready = ['signdata', 'listlockunspent', 'lockunspent', 'fundrawtransaction', 'signrawtransaction', 'updateidentity'];
  for (const [method, params] of Object.entries(GOOD)) {
    if (ready.includes(method)) await assert.rejects(behind.node.call(method, params), { code: 'NODE_SYNCING', wasSent: false }, method);
    else assert.equal(await behind.node.call(method, params), 'ok', method);
    await assert.rejects(away.node.call(method, params), { wasSent: false }, method);
  }
  assert.deepEqual(behind.sent.map(([m]) => m), Object.keys(GOOD).filter((m) => !ready.includes(m)));
  assert.deepEqual(away.sent, []);
});

test('no error has the key in it, also when the node says it again', async (t) => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'wallet-calls-'));
  const wif = g.goldenWif();
  const no = (key, label) => { throw Object.assign(new Error(`Invalid private key ${key} (${key.slice(0, 20)}) for ${label}`), { rpcCode: -5 }); };
  settings.writeConf(root, 'verustest', 1);
  const is = await daemon({ password: settings.readLogin(root, 'verustest').password, on: { importprivkey: no } });
  settings.writeConf(root, 'verustest', is.port);
  t.after(async () => { await is.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const tell = createConnection({ root, network: 'verustest' });
  await assert.rejects(tell('importprivkey', [wif, 'writer', false]), (e) => e.code === 'NODE_SAID_NO' && !e.message.includes(wif) && !e.message.includes(wif.slice(0, 20)) && !JSON.stringify(e).includes(wif.slice(0, 20)));
  is.raw = `{"result": "${wif}`;
  await assert.rejects(tell('importprivkey', [wif, 'writer', false]), (e) => e.code === 'NODE_ANSWER' && !e.message.includes(wif.slice(0, 20)));
});
