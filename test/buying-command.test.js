'use strict';
/** `buyer add` and `set-authorities` as somebody runs them, against a made-up Junction41 and a made-up Verus node: what is registered, asked, signed and written. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buildAuthorityText } = require('@junction41/sovagent-sdk/dist/guests/index.js');
const { generateKeypair } = require('../src/keygen');
const { createDoor } = require('../src/signer');
const { toIAddress } = require('../src/verus-primitives');
const { keyOf } = require('./helpers/key-of');
const { onboardingRig, own, I } = require('./helpers/onboarding-j41');
const { altered, identityOfTx, realIdentityData, utxosFor } = require('./helpers/real-identity');

const [BOB, EVE] = ['bob', 'eve'].map((name) => toIAddress(name, 'VRSCTEST'));
const CHAIN = { name: 'VRSCTEST', testnet: true, chainid: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq' };

/** Junction41 with a name `newbie` that is its own revoker and recoverer once it is registered, and a node that has bob@ and eve@. */
async function world(t, { typed = null, signer } = {}) {
  const w = { questions: [], asked: [], signs: signer ?? ((who) => who) };
  const next = typed && [...typed];
  const rig = await onboardingRig(t, {
    isQuick: true, env: (j41) => ({ J41_CHAIN_RPC_URL: `${j41.url}/chain` }),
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
      const identity = who && { identityaddress: who, primaryaddresses: [keys[who]?.address ?? j41.address], minimumsignatures: 1, flags: 0, timelock: 0, revocationauthority: who, recoveryauthority: who, ...(who === I && authorities()) };
      const result = { getinfo: CHAIN, getblockcount: 1000, getidentity: who && { status: 'active', blockheight: 900, fullyqualifiedname: names[who], identity } }[method];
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
    const door = createDoor({ agentsDir: path.join(rig.home, '.j41', 'dispatcher', 'agents'), network: 'verustest' });
    await door.create(id);
    door.saveFacts(id, { iAddress: I, identity: 'newbie.agentplatform@' });
    j41.address = door.facts(id).address;
  };
  return Object.assign(w, { rig, j41, keys, run, stands, authorities });
}
const programs = (home) => { try { return JSON.parse(fs.readFileSync(path.join(home, '.j41', 'dispatcher', 'harnesses.json'), 'utf8')); } catch { return null; } };

test('a new one: registered, taken back by its owner\'s VerusID in one write, and a program gets its token', async (t) => {
  const w = await world(t, { typed: ['bob', '', 'my-bot'] });
  w.j41.coins = (n) => (n < 3 ? { utxos: [] } : utxosFor({ address: w.j41.address })); // Junction41 sends them some blocks later
  const { code, out } = await w.run('buyer', 'add', 'newbie');
  assert.equal(code, 0, out);
  const facts = w.rig.facts('newbie');
  assert.deepEqual([facts.role, w.j41.kind, facts.identity, facts.iAddress], ['buyer', 'general', 'newbie.agentplatform@', I]);
  assert.equal(fs.statSync(path.join(w.rig.home, '.j41', 'dispatcher', 'agents', 'newbie', 'keys.json')).mode & 0o777, 0o600);
  assert.equal(w.j41.broadcasts.length, 1, 'both rights in one write');
  assert.deepEqual(w.authorities(), { revocationauthority: BOB, recoveryauthority: BOB });
  assert.deepEqual([facts.takenBackBy.revoker, facts.takenBackBy.recoverer], [BOB, BOB]);
  assert.deepEqual(w.asked.map((a) => [a.action, a.by]), [['authority_grant', BOB]]);
  assert.match(w.questions[0], /^Which VerusID is yours\? Enter: later\.$/);
  assert.match(out, /pocket money/);
  assert.ok(out.includes(I));
  assert.match(out, /Token \(shown once/);
  assert.match(JSON.stringify(programs(w.rig.home)), /"my-bot".*"newbie"|"newbie".*"my-bot"/);
  assert.deepEqual([w.j41.isListed, w.j41.services.length], [undefined, 0], 'no profile and no listing');
});

test('later: without an owner it works, says what that means, and the same command goes on', async (t) => {
  const w = await world(t);
  const first = await w.run('buyer', 'add', 'newbie');
  assert.equal(first.code, 0, first.out);
  assert.equal(w.j41.broadcasts.length, 0);
  assert.equal(w.rig.facts('newbie').takenBackBy, undefined);
  assert.match(first.out, /[Nn]obody can take it back/);
  assert.match(first.out, /j41-dispatcher buyer add newbie/);
  const waits = async () => JSON.parse((await w.run('attention', '--json')).out).items.filter((i) => i.about === 'buyer').map((i) => [i.key, i.agentId, i.do]);
  assert.deepEqual(await waits(), [['buyer:newbie', 'newbie', 'j41-dispatcher buyer add newbie']]);

  const second = await w.run('buyer', 'add', 'newbie', '--owner', 'bob@');
  assert.equal(second.code, 0, second.out);
  assert.equal(w.j41.signed, 1, 'its name isn\'t registered twice');
  assert.deepEqual(await waits(), []);
  assert.deepEqual(w.authorities(), { revocationauthority: BOB, recoveryauthority: BOB });

  const third = await w.run('buyer', 'add', 'newbie');
  assert.equal(third.code, 0, third.out);
  assert.match(third.out, new RegExp(`${BOB}|bob`));
  assert.doesNotMatch(third.out, /[Nn]obody can take it back/);
  assert.equal(w.asked.length, 1);
});

test('an owner that couldn\'t take it back is refused, and nothing is written', async (t) => {
  const w = await world(t);
  const { code, out } = await w.run('buyer', 'add', 'newbie', '--owner', 'newbie.agentplatform@');
  assert.equal(code, 1);
  assert.match(out, /can't take itself back/);
  assert.equal(w.rig.facts('newbie').role, 'buyer', 'it is there all the same');
  const eve = await world(t, { signer: () => EVE });
  assert.equal((await eve.run('buyer', 'add', 'newbie', '--owner', 'bob')).code, 1);
  assert.deepEqual([w.j41.broadcasts, eve.j41.broadcasts], [[], []]);
});

test('a registration that takes too long goes on with the same command, and its name isn\'t asked for twice', async (t) => {
  const w = await world(t);
  w.j41.status = 'confirming';
  const first = await w.run('buyer', 'add', 'newbie');
  assert.deepEqual([first.code, /Run the same command again/.test(first.out)], [1, true], first.out);
  w.j41.names.newbie = own(w.j41.address);
  const second = await w.run('buyer', 'add', 'newbie');
  assert.equal(second.code, 0, second.out);
  const { role, iAddress, registrationStatus } = w.rig.facts('newbie');
  assert.deepEqual([role, iAddress, registrationStatus, w.j41.signed], ['buyer', I, undefined, 1]);
});

test('typed wrong, somebody is asked again', async (t) => {
  const w = await world(t, { typed: ['nobody', 'bob', '', ''] });
  const { code, out } = await w.run('buyer', 'add', 'newbie');
  assert.equal(code, 0, out);
  assert.match(out, /There is no VerusID "nobody@"/);
  assert.deepEqual(w.authorities(), { revocationauthority: BOB, recoveryauthority: BOB });
  assert.equal(programs(w.rig.home), null, 'no program was named');
});

test('a sovagent that sells doesn\'t become one, and a name that can\'t be registered makes nothing', async (t) => {
  const w = await world(t);
  await w.stands('newbie');
  const before = JSON.stringify(w.rig.facts('newbie'));
  const { code, out } = await w.run('buyer', 'add', 'newbie');
  assert.equal(code, 1);
  assert.match(out, /sovagent newbie here already/);
  assert.equal(JSON.stringify(w.rig.facts('newbie')), before);
  for (const name of ['../x', 'a', 'has space', 'dot.ted']) assert.equal((await w.run('buyer', 'add', name)).code, 1, name);
  assert.deepEqual(fs.readdirSync(path.join(w.rig.home, '.j41', 'dispatcher', 'agents')), ['newbie']);
  assert.equal(w.j41.signed, 0);
});

test('an encrypted pool is opened first, or nothing is made', async (t) => {
  const w = await world(t);
  fs.writeFileSync(path.join(w.rig.home, '.j41', 'dispatcher', 'master-key.json'), '{}');
  const { code } = await w.run('buyer', 'add', 'newbie');
  assert.equal(code, 1);
  assert.equal(fs.existsSync(path.join(w.rig.home, '.j41', 'dispatcher', 'agents', 'newbie')), false);
  assert.equal(w.j41.signed, 0);
});

test('it can\'t be set up to sell', async (t) => {
  const w = await world(t);
  await w.run('buyer', 'add', 'newbie');
  for (const args of [['setup', 'newbie', 'newbie'], ['register', 'newbie', 'newbie'], ['finalize', 'newbie'], ['activate', 'newbie']]) {
    const { code, out } = await w.run(...args);
    assert.equal(code, 1, args.join(' '));
    assert.match(out, /newbie only buys/);
  }
  assert.equal(w.j41.isListed, undefined);
});

test('set-authorities takes names, and each VerusID signs before anything is written', async (t) => {
  const w = await world(t);
  await w.stands('agent-1');
  const one = await w.run('set-authorities', 'agent-1', '--revoke', 'bob@', '--recover', BOB);
  assert.equal(one.code, 0, one.out);
  assert.equal(w.asked.length, 1, 'one VerusID signs once');
  assert.deepEqual(w.authorities(), { revocationauthority: BOB, recoveryauthority: BOB });
  const again = await w.run('set-authorities', 'agent-1', '--revoke', 'bob', '--recover', 'bob');
  assert.deepEqual([again.code, /already/.test(again.out)], [0, true], again.out);
  // The chain takes such a change only from the one that has the right now, so nobody is asked to sign for it.
  const other = await w.run('set-authorities', 'agent-1', '--revoke', 'bob', '--recover', 'eve');
  assert.equal(other.code, 1);
  assert.match(other.out, new RegExp(`Only ${BOB} can give on`));
  assert.deepEqual([w.asked.length, w.j41.broadcasts.length], [1, 1]);

  const u = await world(t);
  await u.stands('agent-1');
  const two = await u.run('set-authorities', 'agent-1', '--revoke', 'bob', '--recover', 'eve');
  assert.equal(two.code, 0, two.out);
  assert.deepEqual(u.asked.map((a) => a.by), [BOB, EVE]);
  assert.deepEqual(u.authorities(), { revocationauthority: BOB, recoveryauthority: EVE });

  const v = await world(t, { signer: () => BOB });
  await v.stands('agent-1');
  for (const args of [['--revoke', 'bob', '--recover', 'nobody'], ['--revoke', I, '--recover', 'bob'], ['--revoke', 'bob', '--recover', I]]) {
    const { code, out } = await v.run('set-authorities', 'agent-1', ...args);
    assert.equal(code, 1, out);
  }
  assert.deepEqual(v.asked, [], 'one that can\'t be found or taken is said before the other signs');
  assert.equal((await v.run('set-authorities', 'agent-1', '--revoke', 'bob', '--recover', 'eve')).code, 1);
  assert.deepEqual(v.j41.broadcasts, []);
});
