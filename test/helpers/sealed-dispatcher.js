'use strict';
/** One dispatcher with two sovagents, `one` and `two`, that sell the same: the service over both, a stand-in for Junction41, and a buyer. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { listingTermsHash } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { J41Client } = require('@junction41/sovagent-sdk');
const { APP } = require('../../src/app-id');
const keystore = require('../../src/keystore');
const { createSealedService } = require('../../src/sealed-hires/service');
const { createSealedJ41 } = require('./sealed-j41');
const { sideOf, unlock, signedBy, checkSigned, BUYER } = require('./sealed-scene');
const { identityOf, LISTING } = require('./sealed-seller-scene');
const { keyOf } = require('./key-of');
const { testKey } = require('./real-identity');
const { clearFolder } = require('./clear-folder');

const NETWORK = 'verustest';
const TWO = ['iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq', 'i84T3MWcb6zWcwgNZoU3TXtrUn9EqM84A4'];
const until = async (is) => { for (let i = 0; i < 400; i++) { if (await is()) return; await new Promise((go) => { setTimeout(go, 25); }); } assert.fail('it never came'); };

/** @param {object} [o] - goes to the service; `isMarked`: the mark is on the chain already; `sealedKinds`: what Junction41 says that it takes sealed; `looks`: what SovGuard says to an order or a message, when the listing has it on */
async function dispatcher(t, { listing = LISTING, isMarked = true, sealedKinds, ...o } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sealed-two-'));
  unlock(root);
  const j41 = await createSealedJ41({ perHire: 1e6, inAll: 1e6, reads: 1e6 });
  j41.sealedKinds = sealedKinds;
  const chain = new Map(TWO.map((i) => [i, identityOf([listing], { iAddress: i, isMarked })]));
  const sovagents = TWO.map((iAddress, i) => {
    const { wif, address } = testKey();
    j41.identities.set(iAddress, chain.get(iAddress));
    return { id: ['one', 'two'][i], iAddress, address, identity: `${i}@`, key: keyOf({ wif, id: ['one', 'two'][i], iAddress, identity: `${i}@` }) };
  });
  const d = { root, j41, chain, sovagents, lines: [], starts: [], stopped: [], place: 9, ahead: 0 };
  const clients = new Map(TWO.map((i) => [i, Object.assign(new J41Client({ app: APP, apiUrl: j41.url, sessionToken: i, maxRetries: 1 }), { getChainInfo: async () => ({ blockHeight: 5000 }) })]));
  d.make = () => createSealedService({
    sovagents: () => sovagents, agentDir: (id) => path.join(root, id), keystore, network: NETWORK, clientOf: (a) => clients.get(a.iAddress),
    chain: () => ({ describe: () => ({ state: 'configured' }), getIdentityNow: async (who) => ({ iAddress: who, identity: chain.get(who) }) }),
    checks: () => ({ ofBuyer: async () => ({ ok: true }), signedBy: async (_, x) => (x.by === BUYER ? checkSigned(x) : true) }),
    rules: async () => null, hasRoom: () => d.starts.length - d.stopped.length < d.place, mayExtend: () => 'yes', takes: ['work'],
    startWork: async (hire) => { d.starts.push(hire); return { message: async (m) => { d.onMessage?.(m); }, step: async () => {}, stop: async (why) => { d.stopped.push([hire.jobId, why]); } }; },
    log: (line) => { d.lines.push(line); }, now: () => Date.now() + d.ahead, isOn: true, announcedIn: { dir: root }, ways: { data: () => () => () => { throw new Error('these two do work'); } }, ...o,
  });
  for (const { id } of sovagents) fs.mkdirSync(path.join(root, id), { recursive: true });
  d.service = d.make();
  await d.service.announce();
  const buyer = sideOf({ root, name: 'buyer', iAddress: BUYER, url: j41.url, now: Date.now, lines: d.lines });
  d.buy = async (sovagent, text, line = {}) => (await d.order(sovagent, text, line)).job;
  d.order = async (sovagent, text, { kind, ...more } = {}) => {
    const { iAddress } = sovagent;
    const [key] = await d.service.of(sovagent).announcer.keys();
    const mine = await buyer.order({ kind, text, to: iAddress, intakeKey: key.pub, line: {
      service: 'translate', termsHash: listingTermsHash(listing), amount: 1, fee: 0.05, currency: 'VRSCTEST', payment: 'prepay', payTo: iAddress, sovguardToBuyer: null, sovguardToSeller: null, deadline: null, ts: Math.floor(Date.now() / 1000), ...more,
    } });
    const { line, signature, v, ...order } = mine.order();
    const job = j41.addJob({ ref: mine.ref, buyer: BUYER, seller: iAddress, order, text: line, signature: signedBy(BUYER, line) });
    await mine.setJob(job.id);
    return { mine, job };
  };
  /** A job as it stands in a list. */
  d.viewOf = (job) => ({ id: job.id, jobHash: job.ref, status: job.status, amount: job.amount, sellerVerusId: job.seller, payment: { verified: job.paid }, sealed: { last: 0, accepted: Boolean(job.accept) } });
  d.poll = async () => {
    for (const a of sovagents) d.service.poll(a, [...j41.jobs.values()].filter((job) => job.seller === a.iAddress).map(d.viewOf));
  };
  t.after(async () => {
    await d.service.stop();
    await j41.close();
    keystore.lock();
    keystore.setMasterKeyPath(null);
    await clearFolder(root);
  });
  return d;
}

module.exports = { dispatcher, until, NETWORK, BUYER, LISTING };
