'use strict';
/** Who may take a VerusID back (src/buying/authority.js): only one that signed for it, and that could do it also when this computer is in the wrong hands. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildAuthorityText } = require('@junction41/sovagent-sdk/dist/guests/index.js');
const { platformIAddressOf } = require('@junction41/sovagent-sdk/dist/identity/platform-identity.js');
const { rpcChainSource } = require('../src/access-contract-keycheck');
const { proveAuthority } = require('../src/buying/authority');
const { generateKeypair } = require('../src/keygen');
const { createDoor } = require('../src/signer');
const { keyOf } = require('./helpers/key-of');

const [SHOP, BOB, EVE, MINE] = ['iMS16yPS3RcNv5jr9yQrJR1Lii6QrnP5eA', 'iKtoihpBpbnHp6kZdwPtSbX4ETJUaKRG1z', 'iCo8Ld2j4aSKyRWb4AMHYYLEz4wESR35KN', 'iC6bdkugcFbRuPXFsFcK3utr7custBw52i'];
const CHAIN = { name: 'VRSCTEST', testnet: true, chainid: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq' };
const LINK = `verus://1/${'x'.repeat(840)}`;

/** This computer with the buyer `shop` and the sovagent `mine`, a Verus node with bob@ and eve@, and what somebody types, one after another. */
async function world(t, { typed = [], columns = 200, chainIs = {}, signs, answers = {} } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'authority-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const door = createDoor({ agentsDir: home, network: 'verustest', config: { signing: { mode: 'light' } } });
  for (const [id, iAddress] of [['shop', SHOP], ['mine', MINE]]) { await door.create(id); door.saveFacts(id, { iAddress, identity: `${id}.agentplatform@` }); }
  const keys = { [BOB]: generateKeypair('verustest'), [EVE]: generateKeypair('verustest') };
  const names = { [BOB]: 'bob.VRSCTEST@', [EVE]: 'eve.VRSCTEST@', [MINE]: 'mine.agentplatform.VRSCTEST@', [SHOP]: 'shop.agentplatform.VRSCTEST@', [platformIAddressOf('verustest')]: 'agentplatform.VRSCTEST@' };
  const w = { home, door, keys, said: [], asked: [], questions: [], slept: 0, isDown: false, height: 1000, more: { ...chainIs } };
  const fetchImpl = async (_url, { body }) => {
    if (w.isDown) throw new Error('no answer');
    const { id, method, params } = JSON.parse(body);
    const who = Object.keys(names).find((i) => params[0] === i || params[0] === names[i] || params[0] === names[i].replace('.VRSCTEST', ''));
    const address = keys[who]?.address ?? { [MINE]: door.facts('mine').address, [SHOP]: door.facts('shop').address }[who] ?? 'RSomebody';
    const known = who && { status: 'active', blockheight: 900, fullyqualifiedname: names[who], identity: { identityaddress: who, primaryaddresses: [address], minimumsignatures: 1, flags: 0, timelock: 0, revocationauthority: who, recoveryauthority: who, ...w.more[who] } };
    const result = { getinfo: CHAIN, getblockcount: w.height, getidentity: known }[method];
    return new Response(JSON.stringify({ id, result: result ?? null, error: result ? null : { code: -5, message: 'Identity not found' } }), { status: result ? 200 : 500 });
  };
  const text = (more = {}) => buildAuthorityText({ network: 'verustest', of: SHOP, by: BOB, ts: Math.floor(Date.now() / 1000), ...more });
  const signedBy = (who, what) => keyOf({ wif: keys[who].wif, iAddress: who }).signMessage(what);
  Object.assign(w, { text, signedBy });
  const client = {
    askAuthority: async (by) => { w.asked.push(by); w.text1 = answers.text?.(w) ?? text(); return { id: 'c1', deeplink: LINK, expiresAt: new Date(Date.now() + 600_000).toISOString(), text: w.text1, by: BOB, byName: 'bob@', needsTwoKeys: false, ...answers.asked }; },
    takeAuthority: async () => { const is = await (signs ?? (async () => ({ text: w.text1, signature: await signedBy(BOB, w.text1) })))(w); if (is instanceof Error) throw is; return is; },
  };
  w.prove = (who = 'bob@') => proveAuthority(who, { id: 'shop', iAddress: SHOP, identity: 'shop.agentplatform@' }, {
    client, door, network: 'verustest', chain: rpcChainSource({ url: 'http://127.0.0.1:1', network: 'verustest', fetchImpl }), columns,
    say: (line) => w.said.push(line), ask: async (question) => { w.questions.push(question); const is = typed.length ? typed.shift() : null; return typeof is === 'function' ? is(w) : is; },
    sleep: async (ms) => { w.slept += ms; }, now: () => Date.now() + w.slept,
  });
  return w;
}

test('nobody is asked to sign who couldn\'t take it back, or whom a thief of this computer would hold too', async (t) => {
  const platform = platformIAddressOf('verustest');
  const cases = [
    ['nobody@', {}, 'AUTHORITY_NOT_FOUND', /no VerusID/], ['shop.agentplatform@', {}, 'AUTHORITY_CANT', /itself/], [SHOP, {}, 'AUTHORITY_CANT', /itself/],
    ['mine.agentplatform@', {}, 'AUTHORITY_CANT', /on this computer/], ['bob@', { [BOB]: 'mine' }, 'AUTHORITY_CANT', /on this computer/],
    ['bob@', { [BOB]: { revocationauthority: MINE } }, 'AUTHORITY_CANT', /on this computer/], ['bob@', { [BOB]: { recoveryauthority: SHOP } }, 'AUTHORITY_CANT', /on this computer/],
    ['bob@', { [BOB]: { flags: 0x8000 } }, 'AUTHORITY_CANT', /revoked/], ['bob@', { [BOB]: { timelock: 1001 } }, 'AUTHORITY_CANT', /locked/], ['bob@', { [BOB]: { flags: 2, timelock: 10 } }, 'AUTHORITY_CANT', /locked/],
    [platform, {}, 'AUTHORITY_CANT', /Junction41/], ['bob@', { [BOB]: { recoveryauthority: platform } }, 'AUTHORITY_CANT', /Junction41/],
  ];
  for (const [who, chainIs, code, words] of cases) {
    const w = await world(t, { chainIs });
    if (chainIs[BOB] === 'mine') w.more = { [BOB]: { primaryaddresses: [w.keys[BOB].address, w.door.facts('mine').address] } };
    await assert.rejects(w.prove(who), (e) => e.code === code && words.test(e.message), `${who} ${JSON.stringify(chainIs)}`);
    assert.deepEqual(w.asked, []);
  }
  const w = await world(t);
  w.isDown = true;
  await assert.rejects(w.prove(), { code: 'AUTHORITY_NOT_CHECKED' });
  assert.deepEqual(w.asked, []);
});

test('by phone: the code is shown, and what the phone signed is looked at here before it counts', async (t) => {
  let looks = 0;
  const w = await world(t, { typed: [''], signs: async (is) => { looks += 1; if (looks === 1) return null; if (looks === 2) return Object.assign(new Error('fetch failed')); return { text: is.text1, signature: await is.signedBy(BOB, is.text1) }; } });
  assert.deepEqual(await w.prove('bob'), { iAddress: BOB, name: 'bob.VRSCTEST@', needsTwoKeys: false });
  assert.deepEqual(w.asked, [BOB], 'asked by the address that the node gave, not by the name');
  assert.ok(w.slept >= 6000);
  assert.ok(w.said.some((line) => /█|▀|▄/.test(line)) && w.said.some((line) => line.includes(LINK)));
});

test('a window that is too narrow for the code: how wide it has to be, and the link', async (t) => {
  const w = await world(t, { typed: [''], columns: 80 });
  await w.prove();
  assert.ok(!w.said.some((line) => /▀▄|▄▀/.test(line)));
  assert.ok(w.said.some((line) => /1\d\d columns/.test(line)) && w.said.some((line) => line.includes(LINK)));
});

test('what doesn\'t hold isn\'t taken, whoever says that it does', async (t) => {
  const refused = async (o, words, before = () => {}) => {
    const w = await world(t, { typed: [''], ...o });
    await before(w);
    await assert.rejects(w.prove(), (e) => e.code === 'AUTHORITY_NOT_SIGNED' && words.test(e.message));
  };
  await refused({ signs: async (is) => ({ text: is.text1, signature: await is.signedBy(EVE, is.text1) }) }, /isn't signed by/);
  await refused({ signs: async (is) => ({ text: is.text1, signature: await is.signedBy(BOB, `${is.text1} `) }) }, /isn't signed by/);
  for (const more of [{ of: MINE }, { by: EVE }, { network: 'verus' }]) {
    let other;
    await refused({ answers: { text: (is) => is.text(more) } }, /another VerusID|something else/, (is) => { other = is; });
    assert.deepEqual(other.questions, [], 'nobody is asked to sign that');
    await refused({ signs: async (is) => { const other = is.text(more); return { text: other, signature: await is.signedBy(BOB, other) }; } }, /another VerusID|something else/);
  }
  await refused({ answers: { text: (is) => is.text({ ts: Math.floor(Date.now() / 1000) - 90_000 }) } }, /too old/);
});

test('its keys are looked up anew after it signed: changed or revoked meanwhile, it doesn\'t count', async (t) => {
  const meanwhile = (change) => async (is) => { const signature = await is.signedBy(BOB, is.text1); is.more = { [BOB]: change }; return { text: is.text1, signature }; };
  const w = await world(t, { typed: [''], signs: meanwhile({ primaryaddresses: ['RAnotherKey'] }) });
  await assert.rejects(w.prove(), { code: 'AUTHORITY_NOT_SIGNED' });
  const v = await world(t, { typed: [''], signs: meanwhile({ flags: 0x8000 }) });
  await assert.rejects(v.prove(), { code: 'AUTHORITY_CANT' });
});

test('a code that runs out, and one that Junction41 refuses', async (t) => {
  const w = await world(t, { typed: [''], signs: async () => null });
  await assert.rejects(w.prove(), { code: 'AUTHORITY_EXPIRED' });
  assert.ok(w.slept >= 590_000 && w.slept < 660_000);
  const v = await world(t, { typed: [''], signs: async () => Object.assign(new Error('Junction41 refused what the phone signed.'), { code: 'AUTHORITY_CANT', statusCode: 409 }) });
  await assert.rejects(v.prove(), /refused what the phone signed/);
});

test('at a computer: the text to sign, and the signature that is pasted', async (t) => {
  const w = await world(t, { typed: ['c', (is) => is.signedBy(BOB, is.text1).then((signature) => `  ${signature}\n`)] });
  assert.equal((await w.prove()).iAddress, BOB);
  assert.ok(w.said.some((line) => line.includes(`signmessage "bob.VRSCTEST@" "${w.text1}"`)));
  assert.ok(!w.said.some((line) => line.includes(LINK)));
  const nobody = await world(t, { typed: ['c'] });
  await assert.rejects(nobody.prove(), { code: 'AUTHORITY_LATER' });
  const wrong = await world(t, { typed: ['c', (is) => is.signedBy(EVE, is.text1)] });
  await assert.rejects(wrong.prove(), { code: 'AUTHORITY_NOT_SIGNED' });
});

test('one that needs two signatures signs at a computer, and is told what a phone can\'t do then', async (t) => {
  const w = await world(t, { typed: ['nonsense'], chainIs: { [BOB]: { minimumsignatures: 2, primaryaddresses: ['RAAA', 'RBBB'] } }, answers: { asked: { needsTwoKeys: true } } });
  await assert.rejects(w.prove(), { code: 'AUTHORITY_NOT_SIGNED' });
  assert.ok(w.said.some((line) => /more than one key/.test(line) && /phone/.test(line)));
  assert.ok(!w.said.some((line) => line.includes(LINK)));
  assert.equal(w.questions.length, 1, 'only for the signature');
});
