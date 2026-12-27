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
const { createDoor } = require('../src/signer');
const { addGuest, endGuest, guestsIn, lookAfter } = require('../src/hosting/host');
const { passOn } = require('../src/hosting/pass-on');
const { createGuests } = require('../src/hosting/running');
const { guestIn, readNote } = require('../src/hosting/guest');
const { keyAddress } = require('../src/key-names');
const prim = require('../src/verus-primitives');
const utxolib = require('../src/verus-utxo-lib');
const { openValue } = require('../src/identity-update');
const { offerChain } = require('./helpers/offer-chain');
const { altered, realIdentityData } = require('./helpers/real-identity');

const HOST = 'iCo8Ld2j4aSKyRWb4AMHYYLEz4wESR35KN';
const OWNER = 'iC6bdkugcFbRuPXFsFcK3utr7custBw52i';
const THIRD = 'iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D';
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
  const door = createDoor({ agentsDir, network: 'verustest' });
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
  const hostClient = {
    endHosting: async (id) => { if (s.isAway) throw new Error('no answer'); s.ended = [...(s.ended ?? []), id]; return {}; },
    myGuests: async (as) => { assert.equal(as, 'host'); s.asked = (s.asked ?? 0) + 1; return structuredClone(s.views); },
    offerToRun: async (o) => {
      if (s.isAway) throw Object.assign(new Error('no answer'), { statusCode: 503 });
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
    signedIn: async (id) => (id === 'mine' ? { client: hostClient } : { client: s.chain.client, registerWithJ41: async (profile) => { s.listed.push(profile); } }),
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
  s.coins();
  assert.deepEqual(await s.look(), { live: [NAME], ended: [], gone: [], open: 0 });
  s.chain.mine();
  const { contentmultimap: map, revocationauthority } = s.chain.held();
  assert.equal(revocationauthority, OWNER);
  assert.deepEqual(map[at('listing.host')], [writeListingHost(HOST)]);
  assert.deepEqual(map[at('listing.offer')], [s.offered[0].listing], 'byte for byte what both signed');
  assert.deepEqual(Object.values(s.chain.offers()).map((o) => o.name), ['A check']);
  assert.equal(s.listed[0].name, 'Tester');
  assert.equal(s.note().step, 'live');
  assert.deepEqual(await s.look(), { live: [], ended: [], gone: [], open: 0 }, 'it is taken in once');
  assert.equal(s.chain.sent.length, 1);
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

/** A payment that landed at the sovagent itself, and what leaves. */
async function landedAt(t, sats = 2e8) {
  const s = await live(t);
  const { address } = s.door.facts(NAME);
  const script = `76a914${utxolib.address.fromBase58Check(address).hash.toString('hex')}88ac`;
  Object.assign(s, { sent: [], yes: true, asked: [], released: 0 });
  s.chain.client.getUtxos = async () => ({ utxos: [{ txid: '33'.repeat(32), vout: 0, satoshis: sats, address: s.iAddress, script }, { txid: '44'.repeat(32), vout: 1, satoshis: 7e8, address, script }] });
  s.chain.client.broadcast = async (hex) => { s.sent.push(hex); return { txid: 'f'.repeat(64) }; };
  s.pass = () => passOn(theOne(s), { ...s.deps, coin: 'VRSCTEST', confirm: async (q) => { s.asked.push(q); return s.yes; }, hold: async () => (s.busy ? { no: 'busy' } : { no: null, stamp: (id) => { s.stamp = id; }, release: () => { s.released += 1; } }) });
  return s;
}

test('guest pass-on: all that landed at its address goes to its owner after one yes, and the host\'s own coins stay', async (t) => {
  const s = await landedAt(t);
  const is = await s.pass();
  assert.deepEqual([is.sats, is.txid, s.stamp, s.released], [2e8 - 10_000, 'f'.repeat(64), 'f'.repeat(64), 1]);
  assert.match(s.asked[0], new RegExp(`1\\.9999 VRSCTEST .*ann@ \\(${OWNER}\\)`));
  const tx = utxolib.Transaction.fromHex(s.sent[0], utxolib.networks.verustest);
  assert.deepEqual(tx.ins.map((i) => Buffer.from(i.hash).reverse().toString('hex')), ['33'.repeat(32)]);
  assert.equal(tx.outs.length, 1);
  assert.equal(tx.outs[0].value, 2e8 - 10_000);
  assert.ok(tx.outs[0].script.toString('hex').includes(utxolib.address.fromBase58Check(OWNER).hash.toString('hex')));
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
  assert.deepEqual([none.sent, none.asked], [[], []]);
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
