'use strict';
/**
 * A sealed hire between two programs, over the stand-in for Junction41: each side with its own folder and its own signed-in
 * client. Signatures of VerusIDs are made up, in the right form (`signedBy`); everything else is the real thing.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { generateSealKeys } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/index.js');
const { J41Client } = require('@junction41/sovagent-sdk');
const keystore = require('../../src/keystore');
const { APP } = require('../../src/app-id');
const { createSealedHires } = require('../../src/sealed-hires');
const { createSealedJ41 } = require('./sealed-j41');

const BUYER = 'i7xKUpKQDSriYFfgHYfRpFc2uzRKWLDkjW';
const SELLER = 'iG7ZSCg9kuVmTwhCG249vVzt1YyNkM4qqW';
/** What stands in the line beside the sealed parts. */
const LINE = { service: 'translate', termsHash: 'a'.repeat(64), amount: 1, fee: 0.05, currency: 'VRSCTEST', payment: 'prepay', payTo: SELLER, sovguardToBuyer: 'j41', sovguardToSeller: 'j41', deadline: null };

const signedBy = (who, text) => Buffer.concat([Buffer.from([2, 1, 0, 0, 0, 0, 1, 65, 31]), crypto.createHash('sha512').update(`${who} ${text}`).digest()]).toString('base64');
const checkSigned = async ({ by, text, signature }) => signature === signedBy(by, text);

function sideOf({ root, name, iAddress, url, lookAt = async () => 'off', now, lines, ...more }) {
  const agentDir = path.join(root, name);
  const client = new J41Client({ app: APP, apiUrl: url, sessionToken: iAddress, maxRetries: 1 });
  return createSealedHires({
    agentDir, me: { id: name, iAddress }, keystore, client: () => client, sign: async (text) => signedBy(iAddress, text), checkSigned, lookAt, now,
    log: (line) => { lines.push(line); }, ...more,
  });
}

function unlock(root, { hasPassphrase = true } = {}) {
  const file = path.join(root, 'master-key.json');
  keystore.lock();
  keystore.setMasterKeyPath(file);
  if (!hasPassphrase) return;
  if (!fs.existsSync(file)) keystore.initMasterKey('a passphrase for a test', file);
  else if (!keystore.isUnlocked()) keystore.unlock('a passphrase for a test', file);
}

/**
 * Both sides, the stand-in, and `hire()`: an order that was taken. `buyer` and `seller` can be made anew over the same
 * folders (`again('seller')`), as after a restart. `hasPassphrase: false`: nobody ran encrypt-keys here.
 */
async function createScene(t, { now = Date.now, buyerLooks, sellerLooks, sellerSigns, line: more = {}, hasPassphrase = true, ...o } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sealed-'));
  unlock(root, { hasPassphrase });
  const j41 = await createSealedJ41({ now, checkSigned, ...o });
  t.after(async () => {
    await j41.close();
    keystore.lock();
    keystore.setMasterKeyPath(null);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const lines = [];
  const make = (name) => sideOf({ root, name, iAddress: name === 'buyer' ? BUYER : SELLER, url: j41.url, now, lines, lookAt: name === 'buyer' ? buyerLooks : sellerLooks, ...(o.checkSigned && { checkSigned: o.checkSigned }), ...(sellerSigns && name === 'seller' && { sign: sellerSigns }) });
  const intake = await generateSealKeys(crypto.randomBytes(32), { fromIAddr: SELLER, toIAddr: SELLER, index: 0 });
  const scene = { root, j41, lines, now, intake, buyer: make('buyer'), seller: make('seller'), again(name) { scene[name] = make(name); return scene[name]; } };

  scene.order = async (text = 'Translate this into Dutch.') => {
    const mine = await scene.buyer.order({ text, to: SELLER, intakeKey: intake.pub, line: { ...LINE, ...more, ts: Math.floor(now() / 1000) } });
    await mine.keep({ signature: signedBy(BUYER, mine.line) });
    const { line, signature, v, ...order } = mine.order();
    const job = j41.addJob({ ref: mine.ref, buyer: BUYER, seller: SELLER, order });
    await mine.setJob(job.id);
    return { mine, job, line, order };
  };
  scene.hire = async (text) => {
    const { mine, job, line, order } = await scene.order(text);
    const opened = await scene.seller.openOrder({ line, order, intakeKeys: [intake] });
    const theirs = await opened.take({ jobId: job.id });
    const { v, signature, ...accept } = theirs.answer();
    j41.accept(job.id, accept);
    await mine.accepted(accept);
    return { job, text: opened.text, buyer: mine, seller: theirs };
  };
  return scene;
}

/** Handlers that write down what they get. `onMessage` may throw. */
function reader(onMessage = async () => {}) {
  const got = { messages: [], events: [], notices: [] };
  return {
    ...got,
    texts: () => got.messages.map((m) => m.text),
    codes: () => got.notices.map((n) => n.code),
    async message(m) { await onMessage(m); got.messages.push(m); },
    async event(e) { got.events.push(e); },
    async notice(n) { got.notices.push(n); },
  };
}

module.exports = { BUYER, SELLER, LINE, createScene, sideOf, unlock, reader, signedBy, checkSigned };
