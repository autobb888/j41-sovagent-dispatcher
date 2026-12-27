'use strict';
/** A Verus node with a sovagent that somebody runs for its owner. Every answer goes through the real reader of a node's answers. */
const { keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { writeListingHost } = require('@junction41/sovagent-sdk/dist/index.js');
const { rpcChainSource } = require('../../src/access-contract-keycheck');

const at = (name) => `i${name.replace(/[0OIl]/g, 'x').padEnd(33, 'A')}`;
const [HELPER, HOST, OWNER, OTHER, SHOP] = ['Helper', 'Hostx', 'Owner', 'Other', 'Shop'].map(at);
const [HELPER_KEY, HOST_KEY, OWNER_KEY, SHOP_KEY] = ['RHelperKey', 'RHostKey', 'RownerKey', 'RShopKey'].map((name) => name.replace(/l/g, 'x').padEnd(34, 'A'));
const NAMES = { [HELPER]: 'helper', [HOST]: 'cloud', [OWNER]: 'maria', [OTHER]: 'other', [SHOP]: 'shop' };
const nameOf = (who) => `${NAMES[who]}.agentplatform.VRSCTEST@`;
const CHAIN = { name: 'VRSCTEST', testnet: true, chainid: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq' };
const HOST_AT = keyAddress('listing.host', 'verustest');

/** An identity as `getidentity` gives it. */
const identityOf = (who, over = {}) => ({
  identityaddress: who, primaryaddresses: [{ [HELPER]: HELPER_KEY, [HOST]: HOST_KEY, [OWNER]: OWNER_KEY, [SHOP]: SHOP_KEY }[who] ?? 'ROtherKey'], minimumsignatures: 1, flags: 0,
  revocationauthority: who, recoveryauthority: who, contentmultimap: {}, ...over,
});
/** The sovagent of OWNER, run by HOST. */
const hosted = (over = {}) => identityOf(HELPER, { revocationauthority: OWNER, recoveryauthority: OWNER, contentmultimap: { [HOST_AT]: [writeListingHost(HOST)] }, ...over });

/**
 * @param {object} [identities] - by i-address, instead of the usual ones; null: the node doesn't know it
 * @param {{height?: number, down?: boolean}} [is]
 * @returns {{chain: object, asked: string[], identities: object, is: object}} `asked`: every identity that it was asked for
 */
function hostedChain(identities = {}, is = {}) {
  const all = { [HELPER]: hosted(), ...Object.fromEntries([HOST, OWNER, OTHER, SHOP].map((who) => [who, identityOf(who)])), ...identities };
  const asked = [];
  const fetchImpl = async (_url, { body }) => {
    if (is.down) throw new Error('no answer');
    const { id, method, params } = JSON.parse(body);
    const who = Object.keys(NAMES).find((i) => params[0] === i || params[0] === `${NAMES[i]}.agentplatform@`);
    if (method === 'getidentity') asked.push(NAMES[who] ?? params[0]);
    const known = all[who] && { status: Number(all[who].flags) & 0x8000 ? 'revoked' : 'active', blockheight: 900, fullyqualifiedname: nameOf(who), identity: all[who] };
    const result = { getinfo: CHAIN, getblockcount: is.height ?? 1000, getidentity: known }[method];
    const error = result ? null : { code: -5, message: 'Identity not found' };
    return new Response(JSON.stringify({ id, result: result ?? null, error }), { status: error ? 500 : 200 });
  };
  return { asked, identities: all, is, chain: rpcChainSource({ url: 'http://127.0.0.1:1', network: 'verustest', fetchImpl }) };
}

module.exports = { HELPER, HOST, OWNER, OTHER, SHOP, HELPER_KEY, HOST_KEY, OWNER_KEY, SHOP_KEY, HOST_AT, nameOf, identityOf, hosted, hostedChain };
