'use strict';
/**
 * Full signing: the Verus node of this dispatcher signs (src/node/), and our own code doesn't. What the node gives is checked before anybody gets it: a
 * signature against the address, a payment and a write against what was asked (node-payment.js, node-identity.js).
 *
 * A key handle with exactly the names of light.js's. Its address and public key are the public fields of keys.json: no key is decoded for them, so an
 * encrypted pool stays locked. Whatever it can't do is an error with `isSignerAway`: nothing was signed, nothing left, and nothing is wrong with what
 * was to be signed. There is no way from here back to our own code.
 */
const { sealAccessEnvelope, signAccessRequest } = require('@junction41/sovagent-sdk/dist/crypto/envelope.js');
const { verifyVerusMessage } = require('@junction41/sovagent-sdk/dist/identity/verus-message.js');
const { verifySigndataOffline } = require('@junction41/sovagent-sdk/dist/identity/witness-verify.js');
const { isBuyer } = require('../buying/role');
const { namesToWrite } = require('../key-names');
const refuse = require('../node/refuse');
const { lastBlockAfter } = require('../payment-expiry');
const { addressOfName } = require('../verus-primitives');
const { AWAY, asking, noKey, satsOf } = require('./ask-node');
const { writeThroughNode } = require('./node-identity');
const { payThroughNode } = require('./node-payment');
const { NOT } = require('./not-with-node');
const { createPermits } = require('./permits');

/** How long the node may take for a text, and for a payment or a write, with all that is asked for it. */
const LIMITS = { text: 5_000, money: 30_000 };
const KEY_NOT_AVAILABLE = -4;
const USUAL_FEE_SATS = 10_000; // the SDK's, where none is named

const away = (code, message) => refuse(code, `${message} Nothing was signed.`, { isSignerAway: true });
const wrongAnswer = (id) => away('NODE_WRONG_ANSWER', `Your Verus node gave a signature that isn't one of ${id}, and it wasn't used.`);
const noPrivate = () => refuse(NOT.private.code, NOT.private.message, { isSignerAway: true });

/**
 * @param {{id: string, address?: string, publicKey?: string, network: 'verus'|'verustest', iAddress?: string, identity?: string, role?: string, node: () => object|null,
 *   giveKey?: (put: (wif: string) => Promise<any>) => Promise<any>, newNames?: () => Promise<boolean>, guestOf?: () => object|null, said?: (what: string|null) => void,
 *   limits?: {text: number, money: number}}} o
 *   `node`: this dispatcher's (src/node/index.js), asked for at each use. `giveKey` comes from the door: it notes that a node may have the key, and hands it to
 *   `put`. `newNames`, `guestOf`: as lightKey's. `said`: hears that Junction41 gave another state of this VerusID than the chain has, or null when it is the same
 * @returns {object} the key handle, frozen
 */
function fullKey({ id, address, publicKey, network, iAddress, identity, role, node, giveKey, newNames = async () => false, guestOf, said, limits = LIMITS }) {
  const told = (value, name) => { if (!value) throw away('KEYS_FILE_INCOMPLETE', `The keys.json of ${id} doesn't say its ${name}.`); return value; };
  const mine = () => [told(address, 'address'), iAddress ?? addressOfName(identity, network)].filter(Boolean);
  const permits = createPermits(() => (isBuyer({ role }) ? [iAddress] : [address, iAddress]), guestOf);

  /** Does `work`, which gets the way to ask the node, and ends after `ms` whatever the node does. What goes on then sends nothing: nothing in here does. */
  async function within(ms, work) {
    const its = node();
    if (!its) throw away('SIGNER_NO_NODE', 'This program doesn\'t know your Verus node.');
    const end = Date.now() + ms;
    const tooLate = () => refuse('NODE_TIMEOUT', `Your Verus node didn't answer within ${Math.ceil(ms / 1000)} seconds. Nothing was signed.`, AWAY);
    const ask = asking((method, params) => {
      const left = end - Date.now();
      if (left <= 0) throw tooLate();
      return its.call(method, params, { timeoutMs: left });
    });
    let timer;
    const over = new Promise((_, fail) => { timer = setTimeout(() => fail(tooLate()), ms); });
    try { return await Promise.race([work(ask), over]); } finally { clearTimeout(timer); }
  }

  /**
   * Gives the node this key, which it lacks. Only for a sovagent that has no name and no money yet: for any other one it would have to look back at the
   * chain, for minutes, and a person has to know of that.
   */
  async function putIn(ask) {
    if (!giveKey || iAddress || identity || (await ask('getaddressutxos', [{ addresses: [address] }])).length > 0) throw noKey();
    try {
      await giveKey((wif) => ask('importprivkey', [wif, id, false]));
    } catch (e) { throw e.code === 'ELOCKED' ? noKey() : e; }
  }

  async function signText(ask, text) {
    const sign = () => ask('signmessage', [told(address, 'address'), text]);
    const isMissing = (e) => e.code === 'NODE_SAID_NO' && e.rpcCode === KEY_NOT_AVAILABLE;
    let said;
    try { said = await sign(); } catch (e) {
      if (!isMissing(e)) throw e;
      await putIn(ask);
      said = await sign().catch((again) => { throw isMissing(again) ? noKey() : again; });
    }
    if (!verifyVerusMessage(text, address, String(said?.signature))) throw wrongAnswer(id);
    return said.signature;
  }

  /** Bound to the block where the node is: the one that is handed in is for light, which has no chain of its own. */
  async function signHash(ask, { signerIAddress, datahashHex }) {
    let said;
    try { said = await ask('signdata', [{ address: signerIAddress, datahash: datahashHex }]); } catch (e) {
      if (e.code === 'NODE_SAID_NO' && (await ask('validateaddress', [signerIAddress]))?.ismine !== true) throw noKey();
      throw e;
    }
    // Its answer doesn't say that a signature is missing. No node that comes back changes that, so nobody tries it again by itself.
    const needs = (await ask('getidentity', [signerIAddress]))?.identity?.minimumsignatures;
    if (needs > 1) throw refuse('NODE_HALF_SIGNED', `${identity || id} needs ${needs} signatures, and this computer has one key of it. Nothing was signed.`);
    const is = verifySigndataOffline({ datahashHex, signature: String(said?.signature), signatureHeight: said?.signatureheight, signerIAddress, primaryAddresses: [told(address, 'address')], minimumSignatures: 1, network });
    if (!is.verified || needs !== 1) throw wrongAnswer(id);
    return said.signature;
  }

  /** The node has this very key, or nothing is paid. */
  async function insistOnKey(ask) {
    const is = await ask('validateaddress', [told(address, 'address')]);
    if (is?.ismine !== true) throw noKey();
    if (is.pubkey !== told(publicKey, 'public key')) throw away('NODE_OTHER_KEY', `Your Verus node has another key for ${address} than the keys.json of ${id}.`);
  }

  const paying = (outputsOf, isToOne = false) => async (p) => {
    const outputs = outputsOf(p);
    const giveBack = permits.use(outputs, { changeAddress: p.changeAddress, isToOne });
    try {
      return await within(limits.money, async (ask) => {
        await insistOnKey(ask);
        const expiryHeight = lastBlockAfter(await ask('getblockcount', [])); // what is handed in is Junction41's height and 60
        return payThroughNode({
          call: ask, outputs: outputs.map((o) => ({ address: o.address, satoshis: satsOf(o.amount) })), coins: p.utxos, spendOneOf: p.spendOneOf,
          changeAddress: p.changeAddress || address, feeSats: p.fee ?? USUAL_FEE_SATS, expiryHeight, own: mine(),
        });
      });
    } catch (e) { giveBack(); throw e; }
  };

  const handle = {
    network,
    get address() { return told(address, 'address'); },
    get publicKey() { return told(publicKey, 'public key'); },
    signMessage: (text) => within(limits.text, (ask) => signText(ask, text)),
    signDatahash: (p) => within(limits.text, (ask) => signHash(ask, p)),
    buildPayment: paying((p) => [{ address: p.toAddress, amount: p.amount }], true),
    buildMultiPayment: paying((p) => p.outputs),
    buildIdentityUpdate: (p) => within(limits.money, async (ask) => writeThroughNode({
      call: ask, address: told(address, 'address'), from: isBuyer({ role }) ? iAddress : address, said,
      params: { ...p, iAddress: p.iAddress ?? iAddress ?? addressOfName(identity, network), network, firstNames: (await namesToWrite(p.identityData?.identity, network, newNames)).form },
    })),
    id, iAddress, identity, role,
    /** The node that signs. A session sends through it first (send.js). */
    get ownNode() { return node(); },
    permit: (p) => permits.note(p),
    usePermit: () => { throw noPrivate(); },
    signShieldedInputs: async () => { const { code, message } = noPrivate(); return { ok: false, code, message }; },
    /** As in light.js. What it is locked with is made for this one answer, so the node only signs. */
    requestAccess: async ({ sellerVerusId, ephPub }) => signAccessRequest(handle, sellerVerusId, ephPub),
    mintAccess: async ({ request, payload }) => sealAccessEnvelope(handle, request, payload),
  };
  Object.defineProperty(handle, 'toJSON', { value: () => ({ id, identity, iAddress, network }) });
  return Object.freeze(handle);
}

module.exports = { fullKey };
