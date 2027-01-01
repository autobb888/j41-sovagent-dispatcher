'use strict';
/** A made-up Junction41 and a made-up Verus node with `newbie`, `bob@` and `eve@`, for the commands of a VerusID that only buys (buying-command.test.js, buying-empty.test.js). */
const fs = require('node:fs');
const path = require('node:path');
const { buildAuthorityText } = require('@junction41/sovagent-sdk/dist/guests/index.js');
const { generateKeypair } = require('../../src/keygen');
const { createDoor } = require('../../src/signer');
const { toIAddress } = require('../../src/verus-primitives');
const { keyOf } = require('./key-of');
const { onboardingRig, I } = require('./onboarding-j41');
const { altered, identityOfTx, realIdentityData } = require('./real-identity');

const [BOB, EVE] = ['bob', 'eve'].map((name) => toIAddress(name, 'VRSCTEST'));
const CHAIN = { name: 'VRSCTEST', testnet: true, chainid: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq' };

/**
 * Junction41 with a name `newbie` that is its own revoker and recoverer once it is registered, and a node that has bob@ and eve@. `w.onChain`: what the node says
 * otherwise of one of the three, by i-address. `w.tipAge`: how old its newest block is, in seconds; null: it doesn't say.
 */
async function world(t, { typed = null, signer } = {}) {
  const w = { questions: [], asked: [], signs: signer ?? ((who) => who), onChain: {}, tipAge: 60 };
  const next = typed && [...typed];
  const rig = await onboardingRig(t, {
    isQuick: true, env: (j41) => ({ J41_CHAIN_RPC_URL: `${j41.url}/chain`, ...(w.awayAt && { J41_API_URL: `http://127.0.0.1:${w.awayAt}` }) }), // `w.awayAt`: a port where nobody answers
    ...(typed && { answer: (question) => { w.questions.push(question.trim()); const is = next.shift() ?? ''; return typeof is === 'function' ? is() : is; } }),
  });
  const { j41 } = rig;
  j41.status = 'registered';
  const keys = { [BOB]: generateKeypair('verustest'), [EVE]: generateKeypair('verustest') };
  const names = { [BOB]: 'bob.VRSCTEST@', [EVE]: 'eve.VRSCTEST@', [I]: 'newbie.agentplatform.VRSCTEST@' };
  const authorities = () => {
    const last = j41.broadcasts.at(-1);
    const { revocationauthority = I, recoveryauthority = I } = last ? identityOfTx(last) : {};
    return { revocationauthority, recoveryauthority };
  };
  const signedText = async (id) => { const { by, text } = w.asked[Number(id)]; return keyOf({ wif: keys[w.signs(by)].wif, iAddress: w.signs(by) }).signMessage(text); };
  Object.assign(j41.more, {
    'GET /v1/me/identity/raw': () => [200, { data: altered(realIdentityData(j41.map, { address: j41.address }, { name: 'newbie' }), (is) => { Object.assign(is, authorities()); }) }],
    'POST /chain': ({ id, method, params }) => {
      const who = Object.keys(names).find((i) => params[0] === i || params[0] === names[i] || params[0] === names[i].replace('.VRSCTEST', ''));
      const identity = who && { identityaddress: who, primaryaddresses: [keys[who]?.address ?? j41.address], minimumsignatures: 1, flags: 0, timelock: 0, revocationauthority: who, recoveryauthority: who, ...(who === I && authorities()), ...w.onChain[who] };
      const result = { getinfo: { ...CHAIN, tiptime: w.tipAge === null ? undefined : Math.floor(Date.now() / 1000) - w.tipAge }, getblockcount: 1000, getidentity: who && { status: 'active', blockheight: 900, fullyqualifiedname: names[who], identity } }[method];
      return [result ? 200 : 500, { id, result: result ?? null, error: result ? null : { code: -5, message: 'Identity not found' } }];
    },
    'POST /v1/action-consent/challenge': ({ action, by }) => {
      const id = String(w.asked.length);
      const text = buildAuthorityText({ network: 'verustest', of: I, by, ts: Math.floor(Date.now() / 1000) });
      w.asked.push({ action, by, text });
      Object.assign(j41.more, {
        [`GET /v1/action-consent/status/${id}`]: () => [200, { data: { status: 'awaiting_confirm' } }],
        [`POST /v1/action-consent/confirm/${id}`]: async () => [200, { data: { status: 'completed', text, signature: await signedText(id) } }],
      });
      return [200, { data: { challengeId: id, deeplink: `verus://1/${'x'.repeat(60)}`, expiresAt: new Date(Date.now() + 60_000).toISOString(), message: text, by, byName: names[by], needsTwoKeys: false } }];
    },
  });
  const run = async (...args) => { const is = rig.start(...args); if (process.env.LIVE) is.child.stdout.on('data', (c) => fs.appendFileSync(process.env.LIVE, c)); const code = await is.done; if (process.env.SHOW) fs.appendFileSync(process.env.SHOW, `--- ${args.join(' ')}: ${code}\n${is.out}\n`); return { code, out: is.out }; };
  /** `newbie` stands on the chain with the key of this folder. */
  const stands = async (id) => {
    const door = createDoor({ agentsDir: path.join(rig.home, '.j41', 'dispatcher', 'agents'), network: 'verustest', config: { signing: { mode: 'light' } } });
    await door.create(id);
    door.saveFacts(id, { iAddress: I, identity: 'newbie.agentplatform@' });
    j41.address = door.facts(id).address;
  };
  return Object.assign(w, { rig, j41, keys, run, stands, authorities });
}

module.exports = { world, BOB, EVE, I };
