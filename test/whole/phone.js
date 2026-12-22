'use strict';
/**
 * A stand-in for Verus Mobile: it reads the wallet link behind a QR code, and does what a person does who approves it.
 *
 *   scan(rig, person, link, how)  → { did: 'signed in' | 'signed' | 'made a key' | 'paid', … }
 *
 * It reads and answers with the wallet's own classes (verus-typescript-primitives, the copy that Junction41 is built with), with
 * the person's real key, and posts to the address in the request. Its answers have the shape that Verus Mobile v1.1.1 was read to
 * send: the same as in Junction41's goldens (test/helpers/phone-wallet.ts, sale-keyreq-loop.golden.ts). Not shown by it: that the
 * code can be read by a camera, that the wallet takes the request's signature, and what the wallet puts on its screen.
 */
const crypto = require('node:crypto');
const path = require('node:path');
const { buildMultiPayment } = require('@junction41/sovagent-sdk/dist/tx/payment.js');
const { loadVendoredRaw } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/verus-lib.js');
const { BACKEND } = require('./rig');
const { signAs, CHAIN_ID } = require('./node');

const P = require(path.join(BACKEND, 'node_modules/verus-typescript-primitives'));
const { fromBase58Check, toBase58Check } = require(path.join(BACKEND, 'node_modules/verus-typescript-primitives/dist/utils/address.js'));

const SIGNATURE_DATA = 'i7PcVF9wwPtQ6p6jDtCVpohX65pTZuP2ah'; // vrsc::data.signaturedata
const [SIGN_IN, SIGN_TEXTS, INVOICE] = ['AuthenticationRequestOrdinalVDXFObject', 'DataPacketRequestOrdinalVDXFObject', 'VerusPayInvoiceDetailsOrdinalVDXFObject'];
const sha256 = (b) => crypto.createHash('sha256').update(b).digest();
const id = (iAddress) => P.CompactIAddressObject.fromAddress(iAddress);
const hashOf = (iAddress) => new Uint8Array(fromBase58Check(iAddress).hash);
const from = (Type, bytes) => { const o = new Type(); o.fromBuffer(Buffer.from(bytes)); return o; };
const sats = (n) => Number(n.toString()) / 1e8;

/** What the wallet's Z seed is for this person; `otherWallet`: the one of another wallet profile. */
const seedOf = (person, otherWallet) => new Uint8Array(sha256(`${otherWallet ? 'another wallet of' : 'the wallet of'} ${person.wif}`));

/** The key for one sale, as the wallet makes it: for whoever signed the request (`askedBy`) at the sale's number, then from that for the seller. */
function deriveKey(lib, person, { askedBy, seller, sale, second = 0, spending = false }, otherWallet) {
  const buyer = hashOf(person.iAddress);
  const scope = lib.z_get_encryptionaddress(seedOf(person, otherWallet), undefined, undefined, sale, buyer, hashOf(askedBy), true);
  return lib.z_get_encryptionaddress(undefined, scope.spendingKey, undefined, second, buyer, hashOf(seller), spending);
}
function keyFor(person, request, asked, otherWallet) {
  const lib = loadVendoredRaw();
  const key = deriveKey(lib, person, {
    askedBy: request.signature.identityID.toIAddress(), seller: asked.derivationID.toIAddress(),
    sale: asked.derivationNumber.toNumber(), second: asked.secondaryDerivationNumber.toNumber(), spending: asked.returnESK(),
  }, otherWallet);
  const plain = new P.AppEncryptionResponseDetails({
    requestID: asked.requestID, incomingViewingKey: Buffer.from(key.ivk),
    extendedViewingKey: from(P.SaplingExtendedViewingKey, key.extfvk), address: from(P.SaplingPaymentAddress, key.address),
    extendedSpendingKey: key.spendingKey ? from(P.SaplingExtendedSpendingKey, key.spendingKey) : undefined,
  }).toBuffer();
  const sealed = lib.encrypt_v_data(new Uint8Array(asked.encryptResponseToAddress.toBuffer()), new Uint8Array(plain), false);
  return new P.DataDescriptor({ flags: P.DataDescriptor.FLAG_ENCRYPTED_DATA, objectdata: Buffer.from(sealed.encryptedData), epk: Buffer.from(sealed.ephemeralPublicKey) });
}

/** The person's signature over each text, in one descriptor. */
function signTexts(rig, person, texts) {
  const signed = texts.map((text) => {
    const hash = sha256(Buffer.from(text, 'utf8'));
    return { [SIGNATURE_DATA]: P.SignatureData.fromJson({
      version: 1, systemid: CHAIN_ID, hashtype: 1, signaturehash: hash.toString('hex'), identityid: person.iAddress, signaturetype: 1,
      signature: signAs(person.iAddress, person.wif, 2, hash, rig.node.methods.getblockcount()),
    }).toJson() };
  });
  return new P.DataDescriptor({ objectdata: P.VdxfUniValue.fromJson(signed).toBuffer(), flags: new P.BigNumber(0) });
}

async function post(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body });
  const text = await res.text();
  if (!res.ok) throw new Error(`Junction41 refused the phone's answer (${res.status}): ${text.slice(0, 400)}`);
}

async function answer(rig, person, request, details) {
  const response = new P.GenericResponse({
    details, requestID: request.requestID, requestHash: request.getRawDataSha256(), requestHashType: new P.BigNumber(P.EHashTypes.HASH_SHA256),
    createdAt: new P.BigNumber(Math.floor(rig.now() / 1000)),
  });
  response.setIsTestnet();
  response.setSigned();
  response.signature = new P.VerifiableSignatureData({
    signatureVersion: new P.BigNumber(2), isTestnet: true, systemID: id(CHAIN_ID), identityID: id(person.iAddress),
    signatureAsVch: Buffer.from(signAs(person.iAddress, person.wif, 2, response.getRawDataSha256(), rig.node.methods.getblockcount()), 'base64'),
  });
  await post(request.responseURIs[0].getUriString(), response.toBuffer());
}

/** Coins of theirs to these addresses. An amount as the invoice says it, in whole coins. */
function pay(rig, person, outputs) {
  // The node lists a coin until a block has its payment. A wallet knows what it has already spent.
  const free = ({ txid, vout }) => !person.spentCoins?.has(`${txid}:${vout}`);
  const utxos = rig.node.methods.getaddressutxos({ addresses: [person.address] }).map((u) => ({ ...u, vout: u.outputIndex })).filter(free);
  const made = buildMultiPayment({ wif: person.wif, outputs, utxos, network: 'verustest' });
  const hex = typeof made === 'string' ? made : made.hex ?? made.rawhex;
  const txid = rig.node.methods.sendrawtransaction(hex);
  person.spentCoins ??= new Set();
  for (const { txid: from, vout } of rig.node.methods.getrawtransaction(txid, 1).vin) person.spentCoins.add(`${from}:${vout}`);
  return txid;
}

function payInvoice(rig, person, details) {
  const { type, destinationBytes } = details.destination;
  const kind = Number(type.toString()) & 15;
  const address = toBase58Check(destinationBytes, kind === 4 ? 102 : 60); // DEST_ID, or a key's hash
  const amount = sats(details.amount);
  return { did: 'paid', address, amount, txid: pay(rig, person, [{ address, amount }]) };
}

/**
 * @param {{otherWallet?: boolean}} how  `otherWallet`: the key comes from the seed of another wallet profile
 */
async function scan(rig, person, link, { otherWallet = false } = {}) {
  let request;
  try { request = P.GenericRequest.fromWalletDeeplinkUri(link); } catch (e) {
    let invoice;
    try { invoice = P.VerusPayInvoice.fromWalletDeeplinkUri(link); } catch { throw new Error(`no request that the wallet can read: ${e.message}`); }
    return payInvoice(rig, person, invoice.details);
  }
  const detail = (name) => request.details.find((d) => d instanceof P[name])?.data;
  const invoice = detail(INVOICE);
  if (invoice) return payInvoice(rig, person, invoice);
  const { requestID } = request;
  const signedIn = new P.AuthenticationResponseOrdinalVDXFObject({ data: P.AuthenticationResponseDetails.fromJson({ version: 1, flags: 0 }) });
  const asked = detail('AppEncryptionRequestOrdinalVDXFObject');
  if (asked) {
    await answer(rig, person, request, [new P.DataResponseOrdinalVDXFObject({ data: new P.DataResponseDetails({ requestID, data: keyFor(person, request, asked, otherWallet) }) })]);
    return { did: 'made a key', sale: asked.derivationNumber.toNumber() };
  }
  const packet = detail(SIGN_TEXTS);
  if (packet) {
    const lines = [...(packet.statements ?? [])];
    await answer(rig, person, request, [signedIn, new P.DataResponseOrdinalVDXFObject({ data: new P.DataResponseDetails({ data: signTexts(rig, person, [...packet.signableObjects, ...lines]) }) })]);
    return { did: 'signed', lines };
  }
  if (detail(SIGN_IN)) {
    await answer(rig, person, request, [signedIn]);
    return { did: 'signed in' };
  }
  throw new Error(`this phone doesn't know a request with ${request.details.map((d) => d.constructor.name).join(', ')}`);
}

module.exports = { scan, pay, deriveKey: (...of) => deriveKey(loadVendoredRaw(), ...of) };
