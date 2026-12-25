'use strict';
/**
 * A stand-in for Junction41 at a sign-in. The SDK signs only a request that comes from Junction41's identity and whose answer goes to
 * the server that it talks to. This makes such requests, signed with a key that is made up here.
 */
const { randomBytes } = require('node:crypto');
const { createRequire } = require('node:module');
const { generateKeypair, PLATFORM_IADDRESS_BY_NETWORK, signDatahashOffline } = require('@junction41/sovagent-sdk');
const { signMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');
const ofSdk = createRequire(require.resolve('@junction41/sovagent-sdk'));
const P = ofSdk('verus-typescript-primitives');
const { canonicalize } = ofSdk('json-canonicalize');

const CHAINS = { verustest: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq', verus: 'i5w5MuNik5NtLcYmNzcvaoixooEebB6MGV' };
const PLATFORM = PLATFORM_IADDRESS_BY_NETWORK.verustest;
const key = generateKeypair('verustest');
/** Its keys, signed with the time of the answer as the real one does: the SDK takes no old answer where a signer is named. */
function keysOfJunction41() {
  const said = { iaddress: PLATFORM, name: 'agentplatform.VRSCTEST@', primaryAddresses: [key.address], minimumSignatures: 1, cachedAt: new Date().toISOString() };
  return { ...said, platformSignature: signMessage(key.wif, canonicalize(said), 'verustest') };
}

/** For a program that is told to be on mainnet: there the SDK takes nobody for Junction41 who isn't named in the settings. */
const MAINNET_ENV = { J41_NETWORK: 'verus', J41_PLATFORM_IADDRESS: PLATFORM, J41_PLATFORM_SIGNER: key.address };

/** What a sign-in asks of Junction41, in this order. */
const SIGN_IN_ASKS = ['GET /auth/consent/challenge', `GET /v1/identity/${PLATFORM}/keys`, 'POST /auth/consent/verify'];

/** `server`: where the signature goes, scheme and host. */
function signedLogin(server, network = 'verustest') {
  const challengeId = P.toBase58Check(randomBytes(20), 102);
  const requestID = P.CompactIAddressObject.fromAddress(challengeId);
  const request = new P.GenericRequest({
    details: [new P.AuthenticationRequestOrdinalVDXFObject({ data: new P.AuthenticationRequestDetails({ requestID }) })],
    requestID, createdAt: new P.BigNumber(Math.floor(Date.now() / 1000)), salt: randomBytes(16),
    responseURIs: [P.ResponseURI.fromUriString(`${server}/auth/consent/callback`, P.ResponseURI.TYPE_POST)],
  });
  if (network === 'verustest') request.setIsTestnet();
  request.setSigned();
  const challengeHash = request.getRawDataSha256().toString('hex');
  request.signature = new P.VerifiableSignatureData({
    signatureVersion: new P.BigNumber(2), isTestnet: network === 'verustest', systemID: P.CompactIAddressObject.fromAddress(CHAINS[network]), identityID: P.CompactIAddressObject.fromAddress(PLATFORM),
    signatureAsVch: Buffer.from(signDatahashOffline({ wif: key.wif, signerIAddress: PLATFORM, datahashHex: challengeHash, blockHeight: 1_374_804, network }), 'base64'),
  });
  return { challengeId, challengeHash, request: request.toBuffer().toString('base64'), expiresAt: new Date(Date.now() + 60_000).toISOString() };
}

/** The `data` for the first two of them, or undefined: `req` asks something else. */
function loginAnswer(req, network) {
  const at = `${req.method} ${req.url.split('?')[0]}`;
  if (at === SIGN_IN_ASKS[0]) return signedLogin(`http://${req.headers.host}`, network);
  if (at === SIGN_IN_ASKS[1]) return keysOfJunction41();
  return undefined;
}

module.exports = { MAINNET_ENV, SIGN_IN_ASKS, loginAnswer, signedLogin };
