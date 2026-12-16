'use strict';
// Stage 1C Task 8, review focus 2 (I5): a seller killed with kill -9 mid-contract. Every frame it accepted is refused if
// replayed; the buyer's next call succeeds after one resync; the totals match the buyer's last receipt; nothing pauses.
const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/all-contract-modes'); // these contracts are metered
const crypto = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { sealFrame, openFrame, ReplayWindow, deriveDirectionKeys } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/index.js');
const { encodeFrame, decodeFrame } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/wire.js');
const { keyConfirm } = require('@junction41/sovagent-sdk/dist/contracts/keys.js');
const { world, tmpDir } = require('./helpers/seller-world');

const TX = 'cc'.repeat(32);

function startSeller(dir) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'helpers', 'serve-child.js'), dir], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (c) => {
      out += c;
      const m = /PORT (\d+)/.exec(out);
      if (m) resolve({ child, port: Number(m[1]) });
    });
    child.on('error', reject);
    child.on('exit', (code) => reject(new Error(`seller exited ${code}`)));
  });
}

function killHard(child) {
  return new Promise((resolve) => { child.removeAllListeners('exit'); child.on('exit', resolve); child.kill('SIGKILL'); });
}

test('kill -9 mid-contract: replays refused, one resync, totals equal the last receipt, no pause', async () => {
  const dir = tmpDir();
  const w = await world({ maxContracts: 5, storeDir: dir, listingOver: { terms: { capacity: { maxContracts: 5, maxConcurrent: 2 },
    unitPrice: '0.0001', tokenizer: 'j41-utf8-4', fairUse: { rps: 1000, concurrent: 64, dailyUnits: null } } } });
  const req = await w.request({ mode: 'metered_term' });
  await w.engine.onContractRequested(req.record.id);
  w.records.set(req.record.id, { ...w.records.get(req.record.id), state: 'active', credited: [{ txid: TX, kind: 'initial', amount: '5' }] });
  await w.engine.onContractEvent('contract.active', req.record.id);
  w.store.flush();
  const nonce = req.nonce;
  const kContract = w.store.key(nonce, 'kContract');
  const keys = deriveDirectionKeys(kContract);
  const sellerPub = Buffer.from(w.store.get(nonce).sellerSigPk, 'hex');
  const buyerSeed = Buffer.from(req.edPriv.export({ format: 'jwk' }).d, 'base64url');
  const window = new ReplayWindow(4096);
  let seq = 0;
  let confirmed = false;
  const seal = (path_, chunk) => {
    const reqId = crypto.randomBytes(8).toString('hex');
    const pt = { reqId, part: 0, last: true, method: 'POST', path: path_, headers: {}, chunk };
    if (!confirmed) pt.kc = Buffer.from(keyConfirm(kContract, nonce, 'buyer')).toString('hex');
    return sealFrame({ key: keys.b2s, signSecret: buyerSeed, header: { channel: nonce, dir: 'b2s', seq: seq++, requestId: reqId }, plaintext: Buffer.from(JSON.stringify(pt)) });
  };
  const chat = (content) => seal('/v1/chat/completions', JSON.stringify({ model: 'm', messages: [{ role: 'user', content }] }));
  const post = (port, frames) => new Promise((resolve, reject) => {
    const body = `${frames.map(encodeFrame).join('\n')}\n`;
    const r = http.request({ host: '127.0.0.1', port, path: `/${nonce}`, method: 'POST', headers: { 'content-length': Buffer.byteLength(body) } }, (res) => {
      let t = '';
      res.on('data', (c) => { t += c; });
      res.on('end', () => {
        const lines = t.split('\n').filter((l) => l !== '' && l !== '{}');
        const outcome = JSON.parse(lines.pop()).o;
        const opened = lines.map((l) => {
          const f = decodeFrame(l);
          const o = openFrame(f, { key: keys.s2b, senderPub: sellerPub, window, expect: { channel: nonce, dir: 's2b' } });
          return { f, kf: o.kf, plaintext: o.plaintext, msg: JSON.parse(Buffer.from(o.plaintext).toString()) };
        });
        if (opened.length) confirmed = true;
        resolve({ outcome, opened, msgs: opened.map((x) => x.msg) });
      });
    });
    r.on('error', reject);
    r.end(body);
  });

  let seller = await startSeller(dir);
  const sent = [];
  let last = null;
  try {
    for (const content of ['hi there', 'abcdefgh', 'abcd']) {
      const f = chat(content);
      sent.push(f);
      const r = await post(seller.port, [f]);
      assert.equal(r.outcome, 'ok');
      last = r.opened.at(-1);
    }
    const lastReceipt = last.msg.receipt;
    assert.equal(lastReceipt.cumUnits, 5 + 5 + 4);
    await killHard(seller.child);

    seller = await startSeller(dir);
    for (const f of sent) {
      const r = await post(seller.port, [f]);
      assert.deepEqual([r.outcome, r.msgs[0].reason], ['error', 'replay'], 'a frame accepted before the kill');
    }
    const floor = (await post(seller.port, [sent[0]])).msgs[0].resync.floor;
    assert.ok(floor >= seq, 'the floor is above every sequence the buyer used');
    seq = floor;
    const resync = await post(seller.port, [seal('/j41/resync', JSON.stringify({ frame: encodeFrame(last.f), kf: Buffer.from(last.kf).toString('hex'),
      plaintext: Buffer.from(last.plaintext).toString('base64') }))]);
    assert.equal(resync.outcome, 'ok', `resync answered ${JSON.stringify(resync.msgs[0])}`);
    const restored = JSON.parse(resync.msgs[0].chunk);
    assert.deepEqual([restored.cumUnits, restored.cumPrice, restored.balance], [lastReceipt.cumUnits, lastReceipt.cumPrice, lastReceipt.balance]);
    const next = await post(seller.port, [chat('hi there')]);
    assert.equal(next.outcome, 'ok', `the next call: ${JSON.stringify(next.msgs[0])}`);
    assert.equal(next.msgs.at(-1).receipt.cumUnits, lastReceipt.cumUnits + 5, 'the totals continue from the last receipt');
  } finally {
    await killHard(seller.child);
  }
  const { createContractStore } = require('../src/access-contract-store');
  const { plainKeystore } = require('./helpers/seller-world');
  assert.equal(createContractStore(dir, { keystore: plainKeystore }).get(nonce).state, 'active', 'no contract paused');
});
