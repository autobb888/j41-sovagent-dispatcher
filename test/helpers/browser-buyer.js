'use strict';
/**
 * A buyer on the website, against a seller's program of this repo: the page is the SDK's `browser-hire`, the key is out of a wallet, and the phone
 * signs the hash of each text (signdata). Both sides have keys of their own, and every signature is a real one, checked as the seller's program does it
 * (hire-signature.js) with what a Verus node and Junction41 say of the two.
 */
const { createHash, randomBytes } = require('node:crypto');
const { READS } = require('../../src/app-id');
const page = require('@junction41/sovagent-sdk/dist/browser-hire/index.js');
const { signDatahashOffline } = require('@junction41/sovagent-sdk/dist/identity/witness-verify.js');
const { signMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');
const { listingTermsHash } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { createHireChecks } = require('../../src/hire-signature');
const { createBuyerScene, BUYER, HEIGHT, LISTING, NETWORK, SELLER } = require('./sealed-buyer-scene');
const { testKey } = require('./real-identity');

/** A browser's notes, and its lock over all tabs. */
function memoryStore() {
  let saved = null;
  return { async update(change) { const { state, result } = change(saved === null ? null : JSON.parse(saved)); saved = JSON.stringify(state); return result; } };
}
function memoryLock() {
  let last = Promise.resolve();
  return (_name, work) => { const mine = last.then(work, work); last = mine.catch(() => {}); return mine; };
}

async function createBrowserScene(t, o = {}) {
  const person = testKey();
  let checks = null;
  const s = await createBuyerScene(t, {
    isRealTime: true, sign: async (text) => signMessage(s.keys.wif, text, NETWORK), checkSigned: (is) => checks.signedBy({ id: 'seller' }, is), checkBuyer: (job) => checks.ofBuyer({ id: 'seller' }, job), ...o,
  });
  checks = createHireChecks({ dir: s.root, network: NETWORK, chain: () => s.node, client: () => s.client, log: () => {} });
  s.chain[BUYER] = { identityaddress: BUYER, name: 'buyer', primaryaddresses: [person.address], minimumsignatures: 1, flags: 0, contentmultimap: {} };
  s.j41.identities.set(BUYER, s.chain[BUYER]);
  s.j41.signedSteps = true;
  s.person = person;
  const sha256 = (what) => createHash('sha256').update(what).digest('hex');
  s.phoneOf = ({ wif }) => (text) => signDatahashOffline({ wif, signerIAddress: BUYER, datahashHex: sha256(text), blockHeight: HEIGHT, network: NETWORK });
  s.phone = s.phoneOf(person);
  /** What Junction41 answers the page. */
  s.site = async (path, { method = 'GET', body, headers = {} } = {}) => {
    const isBytes = body instanceof Uint8Array;
    const r = await fetch(`${s.j41.url}${path}`, { method, headers: { cookie: `verus_session=${BUYER}`, ...headers, ...(body && { 'content-type': isBytes ? 'application/octet-stream' : 'application/json' }) }, body: body && !isBytes ? JSON.stringify(body) : body });
    if (r.headers.get('content-type')?.includes('octet-stream')) return Buffer.from(await r.arrayBuffer());
    const is = await r.json();
    if (!r.ok) throw Object.assign(new Error(is.error.code), { code: is.error.code });
    return is.data ?? is; // a dispute comes without `data`
  };
  s.sellerKeys = () => ({ iaddress: SELLER, name: 'shop@', primaryAddresses: [s.keys.address], minimumSignatures: 1 });
  const derive = page.deriveFromIvk(randomBytes(32));
  const seconds = () => Math.floor(s.clock.at / 1000);
  /** What the page knows of the seller before the order. */
  s.readSeller = async () => page.readSeller({
    network: NETWORK, seller: SELLER, service: LISTING.name, binding: await s.site(`/v1/keys/bindings/${SELLER}`), keys: s.sellerKeys(), seen: null, isMarked: true, now: seconds(),
    order: { seller: SELLER, service: LISTING.name, form: 'entry', termsHash: listingTermsHash(LISTING), value: JSON.stringify(LISTING), payTo: SELLER, currency: 'VRSCTEST', sovguardToSeller: null, reads: s.j41.programs.has(SELLER) ? s.j41.programs.get(SELLER) : READS },
  });
  /** Ordered on the website, and signed on the phone. `bounty`: the award of it. */
  s.ordersOnSite = async ({ text = 'Vertaal dit gedicht, bitte.', bounty = null } = {}) => {
    const made = await page.makeOrder({ derive, keyNumber: page.personKeyNumber(seconds()), buyer: BUYER, from: await s.readSeller(), ...(bounty ? { bounty } : { text }), sovguardToBuyer: null, sovguardToSeller: null, now: seconds() });
    const { line, v, ...order } = made.body;
    const job = s.j41.addJob({ ref: made.ref, buyer: BUYER, seller: SELLER, order, text: line, signature: s.phone(line), form: 'signdata', bountyId: bounty?.id ?? null });
    return { ...made, job };
  };
  /** The hire in a browser that has the person's key: any one, also a new one. */
  s.opensInBrowser = async (job, ref) => {
    const at = `/v1/jobs/${job.id}`;
    const hire = await page.openBuyerHire({ network: NETWORK, derive, job: await s.site(at), store: memoryStore(), lock: memoryLock(), now: seconds, ref });
    const b = {
      hire, seen: [],
      job: () => s.site(at),
      look: async () => hire.look(await b.job(), s.sellerKeys()),
      /** Everything that is new, as the page shows it. */
      async news() {
        for (let after = 0; ;) {
          const some = await s.site(`${at}/frames?after=${after}`);
          if (!some.length) break;
          for (const item of await hire.take(some, s.sellerKeys())) if (!b.seen.some((x) => x.no === item.no)) b.seen.push(item);
          after = some.at(-1).no;
        }
        return b.seen;
      },
      theirs: () => b.seen.filter((x) => x.type === 'message' && !x.isMine).map((x) => [x.kind, x.text]),
      flush: () => hire.flush((frame) => s.site(`${at}/frames`, { method: 'POST', body: { frame } })),
      async says(kind, text, about) { const is = await hire.say({ kind, text, about }); const out = await b.flush(); if (out.code) throw new Error(out.code); return is; },
      /** A later step: the text that the page made, signed on the phone. */
      step: async (path, { text, more }, fields = (signature) => ({ text, signature, ...more })) => s.site(`${at}/${path}`, { method: 'POST', body: fields(`dp1:${s.phone(text)}`) }),
      async sendsFile(name, content) {
        const { sealed, file } = hire.sealFile([content], { name });
        const parts = [];
        for await (const p of sealed) parts.push(p);
        const bytes = Buffer.concat(parts);
        const is = file();
        const { partBytes } = await s.site(`${at}/sealed-files`, { method: 'POST', body: { stored: is.stored, bytes: bytes.length, sha256: sha256(bytes) } });
        for (let i = 0; i * partBytes < bytes.length; i++) {
          const part = bytes.subarray(i * partBytes, (i + 1) * partBytes);
          await s.site(`${at}/sealed-files/${is.stored}/parts/${i + 1}`, { method: 'PUT', body: part, headers: { 'x-part-sha256': sha256(part) } });
        }
        await hire.listFiles([is]);
        const out = await b.flush();
        if (out.code) throw new Error(out.code);
      },
      async opensFile(file) {
        const got = [];
        await hire.openFile(file, [await s.site(`${at}/sealed-files/${file.stored}`)], { write: (p) => { got.push(p); }, finish: () => null, discard() { got.length = 0; } });
        return Buffer.concat(got).toString();
      },
    };
    return b;
  };
  return s;
}

module.exports = { createBrowserScene, BUYER, SELLER, LISTING };
