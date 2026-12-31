'use strict';
/**
 * `guest add`, and what follows from it by itself: the host's text, the owner's yes, the name, the listing that both signed, and hires. Junction41 and the
 * chain are made up here; the keys, the texts, and what is written on the chain are the real ones.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readGuestText } = require('@junction41/sovagent-sdk/dist/guests/index.js');
const { writeListingHost } = require('@junction41/sovagent-sdk/dist/index.js');
const { offerHash } = require('@junction41/sovagent-sdk/dist/offers/index.js');
const { Command } = require('commander');
const { createDoor } = require('../src/signer');
const { registerGuestCommands } = require('../src/hosting/command');
const { addGuest, endGuest, guestsIn, lookAfter } = require('../src/hosting/host');
const { nameThem, passOn } = require('../src/hosting/pass-on');
const { createGuests } = require('../src/hosting/running');
const { mixed } = require('./helpers/mixed-coins');
const { idOf } = require('./helpers/pay-scene');
const { guestIn, readNote } = require('../src/hosting/guest');
const { keyAddress } = require('../src/key-names');
const { markFor } = require('../src/sealed-hires/mark');
const prim = require('../src/verus-primitives');
const utxolib = require('../src/verus-utxo-lib');
const { openValue } = require('../src/identity-update');
const { coinsOf } = require('../src/tx-coins');
const { offerChain } = require('./helpers/offer-chain');
const { altered, realIdentityData } = require('./helpers/real-identity');

const HOST = 'iCo8Ld2j4aSKyRWb4AMHYYLEz4wESR35KN';
const OWNER = 'iC6bdkugcFbRuPXFsFcK3utr7custBw52i';
const THIRD = 'iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D';
const BUYER = 'iPiVpd42L8USkzhvXNttuQCgioesR3Xf9x';
const at = (name) => keyAddress(name, 'verustest');
const MINUTE = 60_000;
const [NAME, FULL] = ['tester', 'tester.agentplatform@'];
const CONFIG = { profile: { name: 'Tester', type: 'autonomous', description: 'Checks texts.', workspace: { tools: ['bash'] } }, service: { name: 'A check', description: 'One text', price: 2, currency: 'VRSCTEST', category: 'writing', turnaround: '1 hour' }, model: 'big-one' };

async function scene(t, { hosting = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adding-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const agentsDir = path.join(dir, 'agents');
  const from = path.join(dir, 'from-ann');
  fs.mkdirSync(agentsDir);
  fs.mkdirSync(from);
  fs.writeFileSync(path.join(from, 'SOUL.md'), 'You check texts.');
  fs.writeFileSync(path.join(from, 'config.json'), JSON.stringify(CONFIG));
  const door = createDoor({ agentsDir, network: 'verustest', config: { signing: { mode: 'light' } } });
  await door.create('mine');
  door.saveFacts('mine', { iAddress: HOST, identity: 'cloud.agentplatform@', kind: 'agent' });

  const s = { dir, agentsDir, from, door, views: [], offered: [], onboarded: [], said: [], listed: [], time: Date.now(), chain: null, isBorn: false, status: 'confirming', gpu: null, more: {} };
  const node = { [OWNER]: { name: 'ann@', state: {}, identity: { identityaddress: OWNER, contentmultimap: {}, primaryaddresses: ['RAnn'] } }, [THIRD]: { name: 'bob@', state: {}, identity: { identityaddress: THIRD, contentmultimap: {}, primaryaddresses: ['RBob'] } } };
  s.node = node;
  /** The name, as Junction41 registers it out of the agreement: its owner has both authorities, and it names its host. */
  s.bear = ({ owner = OWNER, host = HOST } = {}) => {
    const key = { address: door.facts(NAME).address };
    const content = { [at('listing.host')]: [writeListingHost(host)] };
    s.chain = offerChain(content, key, { coins: { utxos: [] } });
    const data = altered(realIdentityData(content, key), (i) => { i.revocationauthority = owner; i.recoveryauthority = owner; });
    s.chain.output = data.prevOutput;
    s.chain.updates[0].identity = data.identity;
    s.iAddress = prim.Identity.fromJson(data.identity).getIdentityAddress();
    s.isBorn = true;
    s.status = 'registered';
  };
  s.coins = (sats = 5_000_000) => { s.chain.client.getUtxos = async () => ({ utxos: [{ txid: '22'.repeat(32), vout: 0, satoshis: sats, address: door.facts(NAME).address }] }); };
  s.kinds = { agent: { parent: 'agentplatform@', open: true } };
  const hostClient = {
    request: async (method, at) => { assert.deepEqual([method, at], ['GET', '/v1/version']); return { version: '1', hosting: { kinds: s.kinds } }; },
    endHosting: async (id) => { if (s.isAway) throw new Error('no answer'); s.ended = [...(s.ended ?? []), id]; return {}; },
    passedOn: async (id, txid) => { s.named = [...(s.named ?? []), [id, txid]]; if (s.noName) throw s.noName; return { txid, state: s.counts ? 'counts' : 'waiting', hires: [] }; },
    myGuests: async (as) => { if (s.isMute) throw new Error('no answer'); assert.equal(as, 'host'); s.asked = (s.asked ?? 0) + 1; return structuredClone(s.views); },
    offerToRun: async (o) => {
      if (s.isAway) throw Object.assign(new Error('no answer'), { statusCode: 503 });
      if (s.refuses) throw s.refuses;
      s.offered.push(o);
      const said = readGuestText(o.text);
      let view = s.views.find((v) => v.text === o.text);
      if (!view) { view = { id: `00000000-0000-4000-8000-00000000000${s.views.length + 1}`, state: 'asked', host: said.host, owner: said.owner, ownerName: 'ann@', name: said.name, key: said.key, text: o.text, openUntil: new Date(s.time + 7 * 86_400_000).toISOString(), waits: [] }; s.views.unshift(view); }
      return { ...view, ownerNeedsTwoKeys: false };
    },
  };
  const bareClient = {
    onboard: async (name, address, pubkey, kind, guestId) => { s.onboarded.push(['ask', name, address, kind, guestId]); return s.refuse ? Promise.reject(s.refuse) : { status: 'challenge', challenge: s.challenge ?? 'Register at Junction41, nonce 1', token: 't' }; },
    onboardWithSignature: async (name, address, pubkey, challenge, token, signature, kind, guestId) => { s.onboarded.push(['sign', name, address, kind, guestId]); assert.ok(signature); return { onboardId: 'o-1' }; },
    onboardStatus: async () => ({ status: s.status, error: s.error, identity: FULL, iAddress: s.iAddress }),
    getIdentityKeys: async () => { if (!s.isBorn) throw Object.assign(new Error('none'), { statusCode: 404 }); return { iaddress: s.iAddress, name: 'tester.agentplatform.VRSCTEST@', primaryAddresses: [s.keyOnChain ?? door.facts(NAME).address], minimumSignatures: 1 }; },
  };
  s.deps = {
    network: 'verustest', agentsDir, door, config: { guests: { host: '', at_once: 2, fees_from: '' } }, now: () => s.time, say: (line) => s.said.push(line), expiryForIdentity: (h) => h + 20,
    hasHosting: async () => hosting, rentsOut: () => s.gpu,
    chain: { getIdentityNow: async (who) => {
      if (s.nodeAway) throw new Error('no answer');
      if (s.isBorn && who === s.iAddress) return { name: FULL, state: { revoked: Boolean(s.revoked) }, identity: { ...s.chain.held(), identityaddress: s.iAddress, ...(s.keys && { primaryaddresses: s.keys(door.facts(NAME).address) }) } };
      return structuredClone(node[who] ?? Object.values(node).find((n) => n.name === who) ?? null);
    } },
    bare: () => ({ client: bareClient }),
    signedIn: async (id) => (id === 'mine' ? { client: s.host = hostClient } : { client: s.chain.client, registerWithJ41: async (profile) => { s.listed.push(profile); } }),
  };
  s.add = (over = {}) => addGuest({ name: NAME, owner: 'ann@', from, ...over }, s.deps);
  s.look = () => lookAfter(s.deps);
  s.note = () => readNote(path.join(agentsDir, NAME));
  s.agree = () => { s.views[0].state = 'agreed'; };
  return s;
}

test('guest add: the host signs one text about the key, the owner and the very listing, and Junction41 gets it', async (t) => {
  const s = await scene(t);
  const is = await s.add();
  assert.equal(is.isNew, true);
  assert.deepEqual(is.notTaken, ['profile.workspace', 'model']);
  const [{ text, listing }] = s.offered;
  const said = readGuestText(text);
  assert.deepEqual([said.host, said.owner, said.name, said.key, said.listing], [HOST, OWNER, FULL, s.door.facts(NAME).address, offerHash(listing)]);
  const offer = JSON.parse(Buffer.from(listing, 'hex').toString());
  assert.deepEqual([offer.name, offer.price], ['A check', [{ currency: 'VRSCTEST', amount: '2' }]]);
  assert.deepEqual(guestIn(path.join(s.agentsDir, NAME)), { owner: OWNER, agreement: s.views[0].id });
  assert.equal(s.note().step, 'asked');
  assert.equal(fs.readFileSync(path.join(s.agentsDir, NAME, 'SOUL.md'), 'utf8'), 'You check texts.');
  assert.deepEqual(guestsIn(s.agentsDir).map((g) => g.id), [NAME]);
});

test('the name in the text is the whole one that Junction41 says for a sovagent now; without it nothing is made or signed', async (t) => {
  const s = await scene(t);
  s.kinds = undefined;
  await assert.rejects(s.add(), { code: 'GUEST_NAME', message: /whole name.*Nothing was offered/ });
  assert.deepEqual([s.offered, fs.existsSync(path.join(s.agentsDir, NAME))], [[], false]);
  s.kinds = { agent: { parent: 'sovagent@', open: true } };
  const { note } = await s.add();
  assert.deepEqual([readGuestText(s.offered[0].text).name, note.name], ['tester.sovagent@', 'tester.sovagent@']);
  // What was offered keeps its name, whatever is said later.
  s.kinds = { agent: { parent: 'agentplatform@', open: true } };
  assert.deepEqual([(await s.add()).isNew, s.offered.length, s.note().name], [false, 1, 'tester.sovagent@']);
});

test('whoever makes the offer is told of the owner before anything is made or sent', async (t) => {
  const s = await scene(t);
  const told = [];
  const before = (owner) => { told.push([owner, s.offered.length, fs.existsSync(path.join(s.agentsDir, NAME))]); };
  await s.add({ before });
  assert.deepEqual(told, [[{ id: OWNER, name: 'ann@' }, 0, false]]);
  await assert.rejects(s.add({ owner: 'bob@', before: async () => { throw new Error('stopped'); } }), /stopped/);
  assert.equal(s.offered.length, 1);
});

test('the same command again is the same offer; another owner or listing is a new one, about the same key', async (t) => {
  const s = await scene(t);
  await s.add();
  assert.equal((await s.add()).isNew, false);
  assert.equal(s.offered.length, 1);
  await s.add({ owner: 'bob@' });
  assert.equal(s.offered.length, 2);
  assert.equal(readGuestText(s.offered[1].text).owner, THIRD);
  assert.equal(readGuestText(s.offered[1].text).key, readGuestText(s.offered[0].text).key);
  assert.equal(guestIn(path.join(s.agentsDir, NAME)).owner, THIRD);
});

test('an offer that didn\'t reach Junction41 is sent as it was signed', async (t) => {
  const s = await scene(t);
  s.isAway = true;
  await assert.rejects(s.add(), /no answer/);
  assert.equal(s.note().step, 'offered');
  const { text } = s.note();
  assert.equal(guestIn(path.join(s.agentsDir, NAME)).isUnread, true, 'and nothing is paid for it meanwhile');
  s.isAway = false;
  await s.add();
  assert.equal(s.offered[0].text, text);
  s.time += 21 * 3600_000;
  s.views = [];
  await s.add();
  assert.notEqual(s.offered[1].text, text, 'Junction41 takes a text for a day');
});

test('a new name that Junction41 refuses leaves nothing here; what may have arrived stays', async (t) => {
  const s = await scene(t);
  const dir = path.join(s.agentsDir, NAME);
  const refused = (statusCode) => Object.assign(new Error('This name is reserved. Choose another.'), { statusCode, code: statusCode === 400 ? 'RESERVED_NAME' : 'RATE_LIMITED' });
  s.refuses = refused(400);
  await assert.rejects(s.add(), /This name is reserved/);
  assert.equal(fs.existsSync(dir), false);
  assert.deepEqual([s.door.list(), guestsIn(s.agentsDir)], [['mine'], []]);
  s.refuses = refused(429);
  await assert.rejects(s.add(), /reserved/);
  assert.equal(s.note().step, 'offered', 'it can be sent again');
  s.refuses = refused(400);
  await assert.rejects(s.add(), /reserved/);
  assert.equal(s.note().step, 'offered', 'its key may be known there from before');
  s.refuses = null;
  await s.add();
  assert.equal(s.note().step, 'asked');
});

test('what guest add refuses, and makes nothing', async (t) => {
  const s = await scene(t);
  const no = async (code, over, change = () => () => {}) => {
    const back = change();
    await assert.rejects(s.add(over), (e) => e.code === code || assert.fail(`${e.code} ${e.message}, not ${code}`));
    back?.();
    assert.equal(fs.existsSync(path.join(s.agentsDir, NAME)), false, code);
    assert.equal(s.offered.length, 0, code);
  };
  const none = await scene(t, { hosting: false });
  await assert.rejects(none.add(), (e) => e.code === 'HOSTING_NOT_THERE');
  assert.equal(fs.existsSync(path.join(none.agentsDir, NAME)), false);
  await no('GUEST_COMPUTER', {}, () => { s.gpu = 'gpu-1'; return () => { s.gpu = null; }; });
  await no('GUEST_NAME', { name: 'a' });
  await no('GUEST_NAME', { name: '../x' });
  await no('GUEST_NAME', { name: 'mine' });
  await no('OWNER_NOT_FOUND', { owner: 'nobody@' });
  await no('OWNER_CANT', { owner: HOST }, () => { s.node[HOST] = { name: 'cloud', state: {}, identity: { identityaddress: HOST } }; });
  await no('OWNER_CANT', {}, () => { s.node[OWNER].state.revoked = true; return () => { s.node[OWNER].state.revoked = false; }; });
  await no('OWNER_NOT_CHECKED', {}, () => { s.nodeAway = true; return () => { s.nodeAway = false; }; });
  await no('GUEST_FILES', { from: path.join(s.dir, 'nowhere') });
  await no('GUEST_HOST', {}, () => { s.deps.config.guests.host = 'who'; return () => { s.deps.config.guests.host = ''; }; });
  await s.door.create('second');
  s.door.saveFacts('second', { iAddress: THIRD, identity: 'second.agentplatform@' });
  await no('GUEST_HOST', {});
  s.deps.config.guests.host = 'mine';
  assert.equal((await s.add()).note.hostId, HOST);
});

test('from the owner\'s yes to the first hire it goes on by itself, one step at each look', async (t) => {
  const s = await scene(t);
  await s.add();
  assert.deepEqual(await s.look(), { live: [], ended: [], gone: [], open: 1 });
  assert.deepEqual(s.onboarded, [], 'nothing is registered before the owner said yes');
  s.agree();
  assert.deepEqual(await s.look(), { live: [], ended: [], gone: [], open: 1 });
  assert.deepEqual(s.onboarded.map(([what, name, , kind, guestId]) => [what, name, kind, guestId]), [['ask', NAME, 'agent', s.views[0].id], ['sign', NAME, 'agent', s.views[0].id]]);
  await s.look();
  assert.equal(s.onboarded.length, 2, 'asked for once');
  s.bear();
  await s.look();
  assert.equal(s.note().step, 'born');
  assert.equal(s.chain.sent.length, 0, 'it waits for the starting money');
  await s.look();
  assert.equal(s.said.filter((line) => /starting money/.test(line)).length, 1);
  s.chain.client.getUtxos = async () => ({ utxos: [mixed(s.door.facts(NAME).address, 9e8)] });
  assert.equal((await s.look()).open, 1, 'what holds another currency too pays for nothing');
  s.coins();
  assert.deepEqual(await s.look(), { live: [NAME], ended: [], gone: [], open: 0 });
  s.chain.mine();
  const { contentmultimap: map, revocationauthority } = s.chain.held();
  assert.equal(revocationauthority, OWNER);
  assert.deepEqual(map[at('listing.host')], [writeListingHost(HOST)]);
  assert.deepEqual(map[at('listing.offer')], [s.offered[0].listing], 'byte for byte what both signed');
  assert.deepEqual(Object.values(s.chain.offers()).map((o) => o.name), ['A check']);
  assert.deepEqual(markFor((await s.chain.client.getIdentityRaw()).data), { why: null, additions: null }, 'the mark that it takes sealed hires came along, so no second write is paid for it');
  assert.doesNotMatch(s.said.join('\n'), /takes hires now/, 'it doesn\'t yet: the listing isn\'t in a block, and Junction41 has no key of it');
  assert.equal(s.listed[0].name, 'Tester');
  assert.equal(s.note().step, 'live');
  assert.deepEqual(await s.look(), { live: [], ended: [], gone: [], open: 0 }, 'it is taken in once');
  assert.equal(s.chain.sent.length, 1);
});

test('Junction41 hears that this program runs sovagents of others before it reads the listing: else it takes no hire for ten minutes', async (t) => {
  const s = await scene(t);
  await s.add();
  s.agree();
  s.bear();
  s.coins();
  const order = [];
  s.chain.client.getMyJobs = async (o) => { order.push(['asks for its work', o.role]); return { data: [] }; };
  s.chain.client.refreshAgent = async (id) => { order.push(['reads it', id]); return {}; };
  assert.deepEqual((await s.look()).live, [NAME]);
  assert.deepEqual(order, [['asks for its work', 'seller'], ['reads it', s.iAddress]]);
});

test('stopped after the write: the listing isn\'t written a second time', async (t) => {
  const s = await scene(t);
  await s.add();
  s.agree();
  s.bear();
  s.coins();
  const { signedIn } = s.deps;
  s.deps.signedIn = async (id) => (id === 'mine' ? signedIn(id) : { ...await signedIn(id), registerWithJ41: async () => { throw new Error('the power went'); } });
  await s.look();
  await s.look();
  assert.equal(s.chain.sent.length, 1);
  s.chain.mine();
  s.deps.signedIn = signedIn;
  assert.deepEqual((await s.look()).live, [NAME]);
  assert.equal(s.chain.sent.length, 1);
});

for (const [what, wrong, keys] of [['another owner', { owner: THIRD }], ['another host', { host: THIRD }], ['another key', {}, () => ['RSomebodyElse']], ['a second key', {}, (own) => [own, 'RSomebodyElse']]]) {
  test(`a name that was born with ${what} gets no listing and takes no hires`, async (t) => {
    const s = await scene(t);
    await s.add();
    s.agree();
    s.bear(wrong);
    s.keys = keys;
    s.coins();
    const is = await s.look();
    assert.deepEqual([is.live, s.chain.sent, s.note().step], [[], [], 'stuck']);
    assert.ok(s.said.some((line) => /isn't on the chain as you and ann@ agreed on it/.test(line)), s.said.join('\n'));
    assert.deepEqual((await s.look()).live, []);
  });
}

test('a challenge that is a promise in this name isn\'t signed', async (t) => {
  const s = await scene(t);
  await s.add();
  s.agree();
  s.challenge = `J41-STATUS|Agent:${HOST}|Status:active|Ts:1|Nonce:n`;
  await s.look();
  assert.deepEqual([s.onboarded.map(([what]) => what), s.note().step], [['ask'], 'asked']);
});

test('a registration that failed is tried again only by guest add', async (t) => {
  const s = await scene(t);
  await s.add();
  s.agree();
  await s.look();
  Object.assign(s, { status: 'failed', error: 'no coins' });
  await s.look();
  assert.equal(s.note().step, 'stuck');
  await s.look();
  assert.equal(s.onboarded.length, 2);
  s.status = 'confirming';
  await s.add();
  await s.look();
  assert.equal(s.onboarded.length, 4);
});

test('the name is taken: by this very key it goes on, by somebody else it stops', async (t) => {
  for (const isOurs of [true, false]) {
    const s = await scene(t);
    await s.add();
    s.agree();
    s.bear();
    s.refuse = Object.assign(new Error('taken'), { code: 'NAME_TAKEN', statusCode: 409 });
    if (!isOurs) s.keyOnChain = 'RSomebodyElse';
    await s.look();
    assert.equal(s.note().step, isOurs ? 'born' : 'stuck');
  }
});

test('the owner says no, or never answers: it is over, nothing was registered, and a new offer is possible', async (t) => {
  const s = await scene(t);
  await s.add();
  s.views[0].state = 'refused';
  await s.look();
  assert.equal(s.note().step, 'ended');
  assert.ok(guestIn(path.join(s.agentsDir, NAME)).endedAt);
  await s.add();
  assert.equal(s.offered.length, 2);
  assert.equal(guestIn(path.join(s.agentsDir, NAME)).endedAt, undefined);
  s.time += 8 * 86_400_000;
  await s.look();
  assert.equal(s.note().step, 'ended');
  assert.deepEqual(s.onboarded, []);
});

async function live(t) {
  const s = await scene(t);
  await s.add();
  s.agree();
  s.bear();
  s.coins();
  assert.deepEqual((await s.look()).live, [NAME]);
  s.chain.mine();
  s.views[0].state = 'live';
  return s;
}

test('either of the two ends it: no new hires, and it stays the owner\'s', async (t) => {
  for (const endedBy of ['owner', 'host', 'time']) {
    const s = await live(t);
    Object.assign(s.views[0], { state: 'ended', endedBy, endedAt: '2026-12-27T10:00:00.000Z' });
    assert.deepEqual((await s.look()).ended, [NAME]);
    assert.deepEqual(guestIn(path.join(s.agentsDir, NAME)), { owner: OWNER, agreement: s.views[0].id, endedAt: '2026-12-27T10:00:00.000Z' });
    assert.deepEqual((await s.look()).ended, []);
  }
});

test('the owner takes the name back: this computer does nothing more for it', async (t) => {
  const s = await live(t);
  s.revoked = true;
  assert.deepEqual([(await s.look()).gone, s.note().step], [[], 'live'], 'one look is not enough');
  assert.match(s.said.at(-1), /looked at again in a few minutes/);
  s.time += 5 * MINUTE - 1;
  assert.deepEqual([(await s.look()).gone, s.note().step], [[], 'live'], 'nor is a second one at once');
  s.time += 1;
  assert.deepEqual([(await s.look()).gone, s.note().step], [[NAME], 'gone']);
  assert.ok(s.said.at(-1).endsWith(`Its folder stays here, with its key, SOUL.md and its hires: ${path.join(s.agentsDir, NAME)}`), s.said.at(-1));
  assert.deepEqual((await s.look()).gone, []);
  const recovered = await live(t);
  recovered.keys = () => ['RAnnsOwn'];
  await recovered.look();
  recovered.time += 5 * MINUTE;
  assert.deepEqual((await recovered.look()).gone, [NAME], 'with a key of their own');
  const other = await live(t);
  other.nodeAway = true;
  await other.look();
  other.time += 5 * MINUTE;
  assert.deepEqual((await other.look()).gone, [], 'a node that doesn\'t answer takes nothing away');
});

test('a node that was wrong once, and one whose key counts again', async (t) => {
  const s = await live(t);
  const look = async (more, minutes = 5) => { Object.assign(s, more); const is = await s.look(); s.time += minutes * MINUTE; return is; };
  await look({ keys: () => ['ROther'] });
  await look({ keys: null });
  await look({ keys: () => ['ROther'] });
  assert.equal(s.note().step, 'live', 'two wrong answers with a right one between them');
  assert.deepEqual((await look({})).gone, [NAME]);
  assert.ok(guestIn(path.join(s.agentsDir, NAME)).endedAt);
  await look({ nodeAway: true });
  assert.equal(s.note().step, 'gone');
  await look({ nodeAway: false, keys: null });
  assert.deepEqual([s.note().step, guestIn(path.join(s.agentsDir, NAME))], ['live', { owner: OWNER, agreement: s.views[0].id }], 'it goes on by itself');
  assert.match(s.said.at(-1), /its key counts again/);

  // The hosting ended in between: then it is over, and not live.
  await look({ revoked: true });
  await look({});
  assert.equal(s.note().step, 'gone');
  Object.assign(s.views[0], { state: 'ended', endedBy: 'owner', endedAt: new Date(s.time).toISOString() });
  assert.deepEqual([(await look({ revoked: false })).ended, s.note().step], [[NAME], 'ended']);

  // One that was over before stays over, with the day on which it ended.
  const { endedAt } = guestIn(path.join(s.agentsDir, NAME));
  await look({ revoked: true });
  await look({});
  assert.equal(s.note().step, 'gone');
  await look({ revoked: false });
  assert.deepEqual([s.note().step, guestIn(path.join(s.agentsDir, NAME)).endedAt], ['ended', endedAt]);
});

test('guests of one host cost Junction41 one question at each look', async (t) => {
  const s = await live(t);
  await s.add({ name: 'second-one' });
  s.asked = 0;
  await s.look();
  assert.equal(s.asked, 1);
});

const theOne = (s) => guestsIn(s.agentsDir).find((g) => g.id === NAME);

test('guest end: Junction41 first, then its VerusID says that it takes no hires, and the money stays the owner\'s', async (t) => {
  const s = await live(t);
  s.isAway = true;
  await assert.rejects(endGuest(theOne(s), s.deps), /no answer/);
  assert.equal(s.note().step, 'live', 'nothing is changed where Junction41 wasn\'t told');
  s.isAway = false;
  assert.deepEqual(await endGuest(theOne(s), s.deps), { isInactive: true });
  assert.deepEqual(s.ended, [s.views[0].id]);
  s.chain.mine();
  const status = s.chain.held().contentmultimap[at('listing.status')].at(-1);
  assert.equal(openValue(status).dd.objectdata.toString(), 'inactive');
  assert.deepEqual(s.chain.held().contentmultimap[at('listing.host')], [writeListingHost(HOST)]);
  assert.equal(s.note().step, 'ended');
  assert.ok(theOne(s).guest.endedAt);
  await assert.rejects(endGuest(theOne(s), s.deps), { code: 'GUEST_OVER' });
});

test('guest end before the owner answered, or where the chain can\'t be written', async (t) => {
  const early = await scene(t);
  await early.add();
  assert.deepEqual(await endGuest(theOne(early), early.deps), { isInactive: null });
  const s = await live(t);
  s.chain.client.getUtxos = async () => ({ utxos: [] });
  assert.deepEqual(await endGuest(theOne(s), s.deps), { isInactive: false });
  assert.equal(s.note().step, 'ended');
});

test('guest end says that the node keeps its key, where a Verus node signs', async (t) => {
  for (const mode of ['light', 'full']) {
    const s = await scene(t);
    await s.add();
    const said = t.mock.method(console, 'log', () => {});
    const program = new Command();
    registerGuestCommands(program, { agentsDir: s.agentsDir, door: { ...s.door, state: () => ({ mode }) }, unlock: async () => {}, parts: async () => s.deps });
    await program.parseAsync(['node', 'j41-dispatcher', 'guest', 'end', NAME, '--yes']);
    const out = said.mock.calls.map((c) => c.arguments.join(' ')).join('\n');
    said.mock.restore();
    assert.match(out, /You don't run tester\.agentplatform@ any more/);
    assert.equal(out.includes('Its key stays in the wallet of your Verus node until that is made anew, because a node can\'t forget one. It opens nothing any more once'), mode === 'full', out);
  }
});

test('a running dispatcher looks again after five minutes, stops the work then, and goes on where the key counts again', async (t) => {
  const s = await live(t);
  const state = { agents: [{ id: NAME }] };
  const did = [];
  const guests = createGuests({
    state, agentsDir: s.agentsDir, parts: () => s.deps, log: () => {}, now: () => s.time,
    join: async (id) => { did.push(['join', id]); state.agents.push({ id }); }, leave: async (id, o) => { did.push(['leave', id, o]); state.agents.length = 0; },
  });
  await guests.look();
  s.revoked = true;
  s.time += 10 * MINUTE;
  await guests.look();
  assert.deepEqual([s.note().step, did], ['live', []]);
  s.time += 5 * MINUTE;
  await guests.look();
  assert.deepEqual([s.note().step, did], ['gone', [['leave', NAME, { isGone: true }]]]);
  s.revoked = false;
  s.time += 10 * MINUTE;
  await guests.look();
  assert.deepEqual([s.note().step, did.at(-1)], ['live', ['join', NAME]]);
});

test('the word that it takes hires comes when Junction41 has its key, once, also over a restart', async (t) => {
  const s = await live(t);
  let isAnnounced = false;
  const sealedHires = { isOn: true, announced: () => [{ agentId: 'mine', isAnnounced: true }, { agentId: NAME, isAnnounced }] };
  const start = (more = {}) => createGuests({ state: { agents: [{ id: NAME }], sealedHires, ...more }, agentsDir: s.agentsDir, parts: () => s.deps, log: (line) => s.said.push(line), now: () => s.time, join: async () => {}, leave: async () => {} });
  const look = async (guests) => { await guests.look(); s.time += MINUTE; return s.said.filter((line) => /takes hires now/.test(line)); };
  const first = start();
  assert.deepEqual([await look(first), await look(first)], [[], []]);
  const second = start();
  assert.deepEqual(await look(second), []);
  isAnnounced = true;
  const word = '[Guest] tester: takes hires now. ann@ is paid for them.';
  assert.deepEqual([await look(second), await look(second), await look(start())], [[word], [word], [word]], 'in the next minute, though Junction41 is asked every ten');
});

/** A payment that landed at the sovagent itself, and what leaves. */
async function landedAt(t, sats = 2e8) {
  const s = await live(t);
  const { address } = s.door.facts(NAME);
  const script = `76a914${utxolib.address.fromBase58Check(address).hash.toString('hex')}88ac`;
  Object.assign(s, { sent: [], yes: true, questions: [], must: [], byHand: [], released: 0 });
  s.lies = [{ txid: '33'.repeat(32), vout: 0, satoshis: sats, address: s.iAddress, script }, { txid: '44'.repeat(32), vout: 1, satoshis: 7e8, address, script }];
  s.address = address;
  s.chain.client.getUtxos = async () => ({ utxos: s.lies });
  s.chain.client.broadcast = async (hex) => { s.onSend?.(); s.sent.push(hex); if (s.refuses) throw s.refuses; return { txid: idOf(hex) }; };
  s.chain.client.getTxStatus = async (txid) => { if (s.isSeen) return { txid }; throw Object.assign(new Error('unknown'), { statusCode: 404, code: 'TX_NOT_FOUND' }); };
  s.height = 1000;
  s.chain.client.getChainInfo = async () => ({ blockHeight: s.height });
  s.pass = () => passOn(theOne(s), { ...s.deps, coin: 'VRSCTEST', confirm: async (q, { mustAsk = null, byHand = false } = {}) => { s.questions.push(q); s.must.push(mustAsk); s.byHand.push(byHand); return typeof s.yes === 'function' ? s.yes(q) : s.yes; }, source: s.source, own: () => [HOST, ...(s.isMine ? [BUYER] : [])], hold: async () => (s.busy ? { no: 'busy' } : { no: null, stamp: (id) => { s.stamp = id; }, release: () => { s.released += 1; } }) });
  // What the host's node knows: who sent these coins to the address of its key. And what Junction41 says of the hires that they are for.
  s.jobs = {};
  s.chain.client.getJob = async (id) => ({ id, buyerVerusId: BUYER, ...s.jobs[id] });
  const out = (sats, to = address, hex = script) => ({ valueSat: sats, scriptPubKey: { addresses: [to], hex } });
  const coin = (txid, sats, from = BUYER, over = {}) => { s.lies.push({ txid, vout: 0, satoshis: sats, address, script }); s.txs.set(txid, { txid, confirmations: 6, vin: [{ addresses: [from] }], vout: [out(sats)], ...over }); };
  s.txs = new Map([['44'.repeat(32), { txid: '44'.repeat(32), confirmations: 900, vin: [{ addresses: [HOST] }], vout: [out(1), out(7e8)] }]]);
  Object.assign(s, { coin, out });
  s.source = { getTransaction: async (txid) => { s.looked = (s.looked ?? 0) + 1; if (s.nodeSays) throw s.nodeSays; return s.txs.get(txid) ?? null; }, getHeight: async () => s.height, getIdentityAt: async () => null, describe: () => ({ reason: 'none is named' }) };
  return s;
}

test('guest pass-on: all that landed at its address goes to its owner after one yes, and the host\'s own coins stay', async (t) => {
  const s = await landedAt(t);
  const is = await s.pass();
  assert.deepEqual([is, s.stamp, s.released], [[{ sats: 2e8 - 10_000, txid: idOf(s.sent[0]) }], idOf(s.sent[0]), 1]);
  assert.match(s.questions[0], new RegExp(`1\\.9999 VRSCTEST .*ann@ \\(${OWNER}\\)`));
  const tx = utxolib.Transaction.fromHex(s.sent[0], utxolib.networks.verustest);
  assert.deepEqual(tx.ins.map((i) => Buffer.from(i.hash).reverse().toString('hex')), ['33'.repeat(32)]);
  assert.equal(tx.outs.length, 1);
  assert.equal(tx.outs[0].value, 2e8 - 10_000);
  assert.ok(tx.outs[0].script.toString('hex').includes(utxolib.address.fromBase58Check(OWNER).hash.toString('hex')));
});

test('guest pass-on: a piece of money that holds another currency too stays, and it says so, also where nothing else is there', async (t) => {
  const s = await landedAt(t);
  s.lies.unshift(mixed(s.iAddress, 9e8));
  const says = (line) => /9 VRSCTEST stay where they are, in 1 piece of money that holds another currency too \(10 bridge\)/.test(line);
  assert.equal((await s.pass())[0].sats, 2e8 - 10_000);
  assert.deepEqual(utxolib.Transaction.fromHex(s.sent[0], utxolib.networks.verustest).ins.map((i) => Buffer.from(i.hash).reverse().toString('hex')), ['33'.repeat(32)]);
  assert.ok(s.said.some(says));
  const only = await landedAt(t);
  only.lies.splice(0, 1, mixed(only.iAddress, 9e8));
  assert.equal(await only.pass(), null);
  assert.deepEqual([only.sent, only.questions, only.said.some(says)], [[], [], true]);
});

test('guest pass-on sends nothing without a yes, to another owner on the chain, or where the owner has it back', async (t) => {
  const s = await landedAt(t);
  s.yes = false;
  assert.equal(await s.pass(), null);
  s.yes = true;
  s.busy = true;
  await assert.rejects(s.pass(), { code: 'WALLET_BUSY' });
  s.busy = false;
  s.revoked = true;
  await assert.rejects(s.pass(), { code: 'GUEST_GONE' });
  s.revoked = false;
  s.nodeAway = true;
  await assert.rejects(s.pass(), /no answer/);
  s.nodeAway = false;
  const held = s.chain.held();
  s.chain.held = () => ({ ...held, revocationauthority: THIRD, recoveryauthority: THIRD });
  await assert.rejects(s.pass(), { code: 'PAY_NOBODY' });
  assert.deepEqual(s.sent, []);
  const none = await landedAt(t, 5000);
  assert.equal(await none.pass(), null);
  assert.deepEqual([none.sent, none.questions], [[], []]);
});

/** To whom a payment goes, and how much: [address, sats]. */
const paidBy = (hex, s) => utxolib.Transaction.fromHex(hex, utxolib.networks.verustest).outs.map((o) => [[OWNER, s.address].find((a) => o.script.toString('hex').includes(utxolib.address.fromBase58Check(a).hash.toString('hex'))), o.value]);
const wait = (n, amount, more = {}) => ({ jobId: `job-${n}`, amount, paidAt: `2026-12-2${n}T10:00:00.000Z`, atKey: true, ...more });

test('guest pass-on: what buyers paid to the address of its key goes to its owner too, once, and no more than that', async (t) => {
  const s = await landedAt(t);
  s.txs.get('44'.repeat(32)).vin = [{ addresses: [BUYER] }];
  s.views[0].waits = [wait(1, '2'), wait(2, '0.5'), wait(3, '2', { atKey: false }), wait(4, '9', { atKey: undefined }), wait(5, 'all')];
  const is = await s.pass();
  assert.deepEqual(s.sent.map((hex) => paidBy(hex, s)), [[[OWNER, 2e8 - 10_000]], [[OWNER, 2.5e8 - 10_000], [s.address, 4.5e8]]], 'the rest is the host\'s');
  assert.deepEqual([is.length, s.questions.length], [2, 1]);
  assert.match(s.questions[0], /Send 4\.4998 VRSCTEST that buyers paid to tester to its owner ann@ .* 2\.5 of it lie at the address of its key, for hire job-1, hire job-2\. The network keeps 0\.0002/);
  s.lies = [s.lies[1]];
  assert.equal(await s.pass(), null, 'Junction41 still shows them, and they aren\'t sent again');
  assert.deepEqual([s.sent.length, s.questions.length], [2, 1]);
  s.views[0].waits.push(wait(6, '1'));
  await s.pass();
  assert.deepEqual(paidBy(s.sent[2], s), [[OWNER, 1e8 - 10_000], [s.address, 6e8]]);
  s.views[0].waits = [wait(7, '7.1')];
  assert.equal(await s.pass(), null);
  assert.equal(s.sent.length, 3);
  assert.match(s.said.join('\n'), /Buyers paid 7\.1 VRSCTEST to the address of its key, R\w+, and 7 are left there\. They are its owner's: send what is missing/);
});

test('guest pass-on: a yes from beforehand counts for the address of its key only where the host\'s own node shows that the buyers of these hires paid there', async (t) => {
  const NOT_THERE = /^your Verus node doesn't show that the 2 VRSCTEST at the address of its key came from the buyers of these hires$/;
  const [A, B] = ['a5'.repeat(32), 'a6'.repeat(32)];
  const ofTwo = (s) => { s.views[0].waits = [wait(1, '1.5'), wait(2, '0.5')]; s.jobs['job-2'] = { buyerVerusId: THIRD }; };
  const both = { vin: [{ addresses: [BUYER] }, { addresses: [THIRD] }] };
  const cases = [
    ['the buyer paid it', (s) => s.coin(A, 2e8), null],
    ['in two payments', (s) => { s.coin(A, 1.5e8); s.coin(B, 0.5e8); }, null],
    ['two hires of two buyers', (s) => { ofTwo(s); s.coin(A, 1.5e8); s.coin(B, 0.5e8, THIRD); }, null],
    ['one of the two paid nothing', (s) => { ofTwo(s); s.coin(A, 2e8); }, NOT_THERE],
    ['two hires of one buyer, and only one was paid', (s) => { s.views[0].waits = [wait(1, '1.5'), wait(2, '0.5')]; s.jobs['job-2'] = { buyerVerusId: BUYER }; s.coin(A, 0.5e8); }, NOT_THERE],
    ['one payment in two parts', (s) => { s.coin(A, 1e8, BUYER, { vout: [s.out(1e8), s.out(1e8)] }); s.lies.push({ ...s.lies.at(-1), vout: 1 }); }, null],
    ['one payment of two buyers counts for one of them', (s) => { ofTwo(s); s.coin(A, 1.5e8, BUYER, both); }, NOT_THERE],
    ['and two of them for both', (s) => { ofTwo(s); s.coin(A, 1.5e8, BUYER, both); s.coin(B, 0.5e8, BUYER, both); }, null],
    ['only the host\'s own coins lie there', () => {}, NOT_THERE],
    ['somebody else paid it', (s) => s.coin(A, 2e8, THIRD), NOT_THERE],
    ['less than Junction41 says', (s) => s.coin(A, 1.9e8), NOT_THERE],
    ['the payment is too young', (s) => s.coin(A, 2e8, BUYER, { confirmations: 5 }), NOT_THERE],
    ['the node knows it with less', (s) => s.coin(A, 2e8, BUYER, { vout: [s.out(1e8)] }), NOT_THERE],
    ['the node gives another one', (s) => { s.coin(A, 2e8); s.txs.get(A).txid = B; }, NOT_THERE],
    ['the buyer is a sovagent of this computer', (s) => { s.isMine = true; s.coin(A, 2e8); }, /^Junction41 says that you bought job-1 yourself$/],
    ['Junction41 names no buyer', (s) => { s.jobs['job-1'] = { buyerVerusId: null }; s.coin(A, 2e8); }, /^Junction41 doesn't say who bought job-1$/],
    ['Junction41 can\'t be asked for the buyer', (s) => { s.chain.client.getJob = async () => { throw new Error('no answer'); }; s.coin(A, 2e8); }, /^Junction41 doesn't say who bought job-1$/],
    ['the node is away', (s) => { s.nodeSays = new Error('no answer'); s.coin(A, 2e8); }, /^your Verus node couldn't be asked \(no answer\)$/],
    ['the node looks up no payments', (s) => { s.nodeSays = Object.assign(new Error('x'), { code: 'CHAIN_RPC_ERROR', rpcCode: -32601 }); s.coin(A, 2e8); }, /^your Verus node looks up no payments$/],
    ['there is no node', (s) => { delete s.source.getTransaction; s.coin(A, 2e8); }, /^this computer asks no Verus node \(none is named\)$/],
  ];
  for (const [what, prepare, why] of cases) {
    const s = await landedAt(t);
    s.views[0].waits = [wait(1, '2')];
    prepare(s);
    s.yes = (q) => !/address of its key/.test(q) || s.must.at(-1) === null; // as `--yes` with nobody there
    const is = await s.pass();
    // What lies at its VerusID is the owner's whoever paid it, so it goes with that yes in each case.
    if (why === null) assert.deepEqual([s.must, is.length, s.sent.length], [[null], 2, 2], what);
    else {
      assert.deepEqual([s.must.length, s.must[0], is.length, s.sent.length], [2, null, 1, 1], what);
      assert.match(s.must[1], why, what);
      assert.doesNotMatch(s.questions[0], /address of its key/, what);
      assert.match(s.questions[1], /Send 1\.9999 VRSCTEST .* 2 of it lie at the address of its key, for hire job-1/, what);
      s.yes = true;
      s.lies.shift();
      assert.equal((await s.pass()).length, 1, `${what}: a person can still say yes`);
    }
  }
});

test('guest pass-on: a payment is written down before it leaves, and one of which nobody knows whether it left is sent again as it is', async (t) => {
  const s = await landedAt(t, 5000);
  s.views[0].waits = [wait(1, '2')];
  s.onSend = () => { s.written = s.note().passedOn; };
  s.refuses = new Error('no answer');
  await assert.rejects(s.pass(), { code: 'PASS_ON_NOT_SENT' });
  const [first] = s.sent;
  assert.deepEqual(s.written.map((p) => [p.txid, p.rawhex, p.sats]), [[idOf(first), first, 2e8 - 10_000]]);
  assert.deepEqual([s.stamp, s.released], [idOf(first), 1]);
  await assert.rejects(s.pass(), (e) => e.code === 'PASS_ON_STUCK' && e.message.includes(idOf(first)) && /No second payment is made/.test(e.message));
  s.isSeen = true;
  assert.equal(await s.pass(), null);
  assert.deepEqual([new Set(s.sent).size, s.questions.length, s.note().passedOn.map((p) => p.rawhex)], [1, 1, [undefined]]);
  // What lies at its VerusID is all its owner's: one that never left is made anew.
  const other = await landedAt(t);
  other.refuses = new Error('no answer');
  await assert.rejects(other.pass(), { code: 'PASS_ON_NOT_SENT' });
  await assert.rejects(other.pass(), { code: 'PASS_ON_NOT_SENT' });
  other.refuses = null;
  assert.equal((await other.pass()).length, 1);
  assert.equal(other.note().passedOn.length, 1);
});

test('guest pass-on: each payment has a last block, 60 after the newest one; while nobody says how far the chain is, nothing is signed or noted', async (t) => {
  const s = await landedAt(t);
  s.views[0].waits = [wait(1, '2')];
  s.height = undefined;
  await assert.rejects(s.pass(), { code: 'PAYMENT_NO_LAST_BLOCK' });
  assert.deepEqual([s.sent, s.note().passedOn ?? [], s.stamp, s.released], [[], [], undefined, 1]);
  s.height = 1000;
  await s.pass();
  assert.deepEqual(s.sent.map((hex) => utxolib.Transaction.fromHex(hex, utxolib.networks.verustest).expiryHeight), [1060, 1060]);
});

test('guest pass-on: what no block can take any more, by both, is sent anew once, after the usual question', async (t) => {
  const tooOld = async () => {
    const s = await landedAt(t, 5000);
    s.views[0].waits = [wait(1, '2')];
    s.refuses = new Error('no answer');
    await assert.rejects(s.pass(), { code: 'PASS_ON_NOT_SENT' });
    s.height = 1070;
    return s;
  };
  const s = await tooOld();
  s.yes = false;
  assert.equal(await s.pass(), null);
  assert.deepEqual([new Set(s.sent).size, s.questions.length, s.note().passedOn.map((p) => [p.state, p.rawhex])], [1, 2, [['gone', undefined]]]);
  Object.assign(s, { yes: true, refuses: null });
  assert.equal((await s.pass()).length, 1);
  assert.deepEqual([new Set(s.sent).size, s.questions.length, s.note().passedOn.map((p) => [p.txid, p.waits.length])], [2, 3, [[idOf(s.sent.at(-1)), 1]]]);
  assert.equal(await s.pass(), null, 'and that one stands for this money from then on');
  for (const [what, change] of Object.entries({
    'the chain isn\'t far enough': (o) => { o.height = 1069; }, 'the node is silent': (o) => { o.nodeSays = new Error('no answer'); }, 'there is no node': (o) => { delete o.source.getTransaction; },
    'Junction41 is silent': (o) => { o.chain.client.getTxStatus = async () => { throw new Error('no answer'); }; },
  })) {
    const one = await tooOld();
    change(one);
    await assert.rejects(one.pass(), { code: 'PASS_ON_STUCK' }, what);
    assert.deepEqual([new Set(one.sent).size, one.questions.length], [1, 1], what);
  }
});

test('guest pass-on: what is sent anew spends a coin of the first payment; where it can\'t, only a person at a terminal says yes to a second one', async (t) => {
  const s = await landedAt(t, 5000);
  s.views[0].waits = [wait(1, '2')];
  s.refuses = new Error('no answer');
  await assert.rejects(s.pass(), { code: 'PASS_ON_NOT_SENT' });
  const [first] = s.sent;
  const inBoth = (a, b) => coinsOf(a).filter((c) => coinsOf(b).includes(c)).length;
  s.height = 1070;
  s.coin('55'.repeat(32), 9e8); // it would take the largest, and 50 of these could stand before the first one's
  for (let i = 0; i < 50; i += 1) s.coin(`66${String(i).padStart(2, '0')}`.repeat(16), 8e8);
  s.views[0].waits = [wait(1, '2'), wait(2, '6')];
  await assert.rejects(s.pass(), { code: 'PASS_ON_NOT_SENT' });
  const second = s.sent.at(-1);
  assert.deepEqual([inBoth(first, second), paidBy(second, s)[0]], [1, [OWNER, 8e8 - 10_000]]);
  assert.deepEqual(s.note().passedOn.map((p) => [p.txid, p.waits.length]), [[idOf(second), 2]], 'one takes the place of the other');
  // And the third one shuts both out.
  s.height = 1140;
  await assert.rejects(s.pass(), { code: 'PASS_ON_NOT_SENT' });
  const third = s.sent.at(-1);
  assert.deepEqual([inBoth(first, third), new Set([first, second, third]).size], [1, 3]);
  // Its coins are spent, and Junction41 says that it never saw it.
  s.height = 1210;
  s.lies = s.lies.filter((u) => u.txid !== '44'.repeat(32));
  s.yes = (q) => !/^Send .* all the same\?/.test(q);
  const before = s.sent.length;
  assert.equal(await s.pass(), null);
  assert.deepEqual([new Set(s.sent).size, s.byHand.at(-1)], [3, true]);
  assert.match(s.questions.at(-1), /^Send 7\.9999 VRSCTEST to .* all the same\? If the first one goes through as well, they get it twice/);
  assert.match(s.must.at(-1), /only one of the two can ever go through, and it can't: they are spent, or nobody knows them/);
  assert.deepEqual(s.note().passedOn.map((p) => [p.txid, p.state]), [[idOf(third), 'gone']]);
  Object.assign(s, { yes: true, refuses: null });
  assert.equal((await s.pass()).length, 1);
  assert.ok(s.sent.length > before);
  assert.deepEqual(s.note().passedOn.map((p) => [p.txid, p.state]), [[idOf(s.sent.at(-1)), undefined]]);
});

test('guest pass-on: Junction41 is told which payment it was until it has seen it on the chain, and never fails the payment', async (t) => {
  const s = await landedAt(t);
  s.noName = Object.assign(new Error('no answer'), { statusCode: 503 });
  assert.equal((await s.pass()).length, 1);
  const { txid } = s.note().passedOn[0];
  const open = () => s.note().passedOn.map((p) => p.state);
  const round = () => nameThem(theOne(s), s.host, { coin: 'VRSCTEST', say: (line) => s.said.push(line), now: () => s.time });
  assert.deepEqual([s.named, open()], [[[s.views[0].id, txid]], [undefined]]);
  s.noName = null;
  await round();
  assert.deepEqual([s.named.length, open()], [2, [undefined]]);
  s.counts = true;
  await round();
  await round();
  assert.deepEqual([s.named.length, open()], [3, ['counts']]);
  assert.match(s.said.at(-1), /Junction41 has seen on the chain that 1\.9999 VRSCTEST went to the owner/);
  for (const [code, asks] of [['NOT_PASSED_ON', 1], ['TXID_REUSED', 1], ['GUEST_NOT_FOUND', 1], ['INVALID_TXID', 1], ['PASSED_ON_WAITING', 2], ['HOSTING_NOT_THERE', 2]]) {
    const one = await landedAt(t);
    one.noName = Object.assign(new Error('no'), { code });
    await one.pass();
    await nameThem(theOne(one), one.host, { coin: 'VRSCTEST', say: () => {}, now: () => one.time });
    assert.equal(one.named.length, asks, code);
    one.time += 15 * 86_400_000;
    await nameThem(theOne(one), one.host, { coin: 'VRSCTEST', say: () => {}, now: () => one.time });
    assert.equal(one.named.length, asks, `${code}, two weeks later`);
  }
});

test('a running dispatcher names it to Junction41 again at each look, until that has seen it', async (t) => {
  const s = await landedAt(t);
  await s.pass();
  const guests = createGuests({ state: { agents: [{ id: NAME }] }, agentsDir: s.agentsDir, parts: () => s.deps, log: (line) => s.said.push(line), now: () => s.time, join: async () => {}, leave: async () => {} });
  const look = async () => { await guests.look(); s.time += 10 * MINUTE; return [s.named.length, s.note().passedOn[0].state]; };
  assert.deepEqual(await look(), [2, undefined]);
  s.counts = true;
  assert.deepEqual(await look(), [3, 'counts']);
  assert.match(s.said.at(-1), /^\[Guest\] .*Junction41 has seen on the chain/);
  assert.deepEqual(await look(), [3, 'counts']);
});

test('guest pass-on: Junction41 says nothing about the address of its key: what lies at its VerusID goes all the same', async (t) => {
  const s = await landedAt(t);
  s.isMute = true;
  assert.equal((await s.pass()).length, 1);
  assert.match(s.said.join('\n'), /doesn't say now whether buyers paid to the address of its key too/);
});

test('guest pass-on: no more than 50 payments in one transaction, the largest first, and it says that more lies there', async (t) => {
  const s = await landedAt(t);
  const { script } = s.lies[0];
  s.lies = Array.from({ length: 60 }, (_, i) => ({ txid: String(i + 10).repeat(32), vout: 0, satoshis: 1e6 + i, address: s.iAddress, script }));
  await s.pass();
  const tx = utxolib.Transaction.fromHex(s.sent[0], utxolib.networks.verustest);
  assert.equal(tx.ins.length, 50);
  assert.equal(tx.outs[0].value, s.lies.slice(10).reduce((n, u) => n + u.satoshis, 0) - 10_000);
  assert.match(s.said.join('\n'), /More lies there than one payment can take/);
});

test('guest pass-on: a payment that couldn\'t be built leaves no permit for one', async (t) => {
  const s = await live(t);
  s.chain.client.getUtxos = async () => ({ utxos: [{ txid: '33'.repeat(32), vout: 0, satoshis: 3e8, address: s.iAddress }] });
  let permits = 0;
  const key = { permit: () => { permits += 1; return () => { permits -= 1; }; }, buildPayment: async () => { assert.equal(permits, 1); throw new Error('it can\'t be built'); } };
  const deps = { ...s.deps, door: { load: () => ({ iAddress: s.iAddress, key }) }, coin: 'VRSCTEST', confirm: async () => true, hold: async () => ({ no: null, stamp: () => {}, release: () => {} }) };
  await assert.rejects(passOn(theOne(s), deps), /can't be built/);
  assert.equal(permits, 0);
});
