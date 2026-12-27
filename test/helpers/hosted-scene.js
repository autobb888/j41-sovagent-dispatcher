'use strict';
/**
 * The seller of a scene (sealed-cli-scene.js), run by HOST for OWNER: `hostedIn(x)` makes it so on the chain, at Junction41 and in what Junction41 says of
 * the hires that it can read (`j` of order-scene.js). `x.host({...})` changes what stands on the seller's identity.
 */
const { writeListingHost } = require('@junction41/sovagent-sdk/dist/index.js');
const { HOST_AT } = require('./hosted-chain');
const { iAddress } = require('./pay-scene');
const { SELLER } = require('./sealed-cli-scene');

const [HOST, OWNER, OTHER] = [31, 32, 33].map(iAddress);
const [HOST_NAME, OWNER_NAME] = ['cloud.agentplatform.VRSCTEST@', 'maria.VRSCTEST@'];
const SAYS = `${HOST_NAME} runs this sovagent for ${OWNER_NAME} and can read everything in this hire. Your payment goes straight to ${OWNER_NAME}.`;
const RUN_BY = { host: HOST, hostName: HOST_NAME, owner: OWNER, ownerName: OWNER_NAME, says: SAYS };
/** As a program gets it where Junction41 doesn't say what is noted about the two. */
const RUN_BY_NOT_SAID = { ...RUN_BY, warning: null, ownerWarning: null, warningUnknown: true };
/** For `front` of a scene: Junction41 says what it notes. `noted`: account → its warning; nothing is noted about anybody else. */
const noting = (noted) => async ({ at, url }) => (at === 'GET /v1/warnings'
  ? { status: 200, body: { data: url.searchParams.get('accounts').split(',').map((account) => ({ account, warning: noted[account] ?? null })) } } : undefined);

function hostedIn(x, j = null) {
  const own = x.s.chain[SELLER];
  const both = (is) => { x.s.chain[SELLER] = is; x.s.j41.identities.set(SELLER, is); x.s.program.published.forget(); };
  x.host = (more = {}) => both({ ...own, revocationauthority: OWNER, recoveryauthority: OWNER, ...more, contentmultimap: { ...own.contentmultimap, [HOST_AT]: [writeListingHost(HOST)], ...more.contentmultimap } });
  x.unhost = () => both(own);
  for (const [who, name] of [[HOST, HOST_NAME], [OWNER, OWNER_NAME], [OTHER, 'other.VRSCTEST@']]) {
    x.names[who] = name;
    x.s.chain[who] = { identityaddress: who, primaryaddresses: ['ROfSomebodyElse'], minimumsignatures: 1, flags: 0, revocationauthority: who, recoveryauthority: who, contentmultimap: {} };
  }
  x.host();
  if (j) j.payTo = OWNER;
  return x;
}

module.exports = { hostedIn, HOST, OWNER, OTHER, HOST_NAME, OWNER_NAME, SAYS, RUN_BY, RUN_BY_NOT_SAID, noting };
