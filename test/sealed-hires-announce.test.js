'use strict';
/** Who announces sealed hires, with which key and which words, and when not. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { SEALED_HIRES_ANNOUNCED, areOn, KEY_KEPT_S } = require('../src/sealed-hires/announce');
const { dueWith, markFor, noteAnnounced } = require('../src/sealed-hires/mark');
const { announcedLines } = require('../src/sealed-hires/show');
const { createSellerScene, identityOf, LISTING, SELLER, signedBy } = require('./helpers/sealed-seller-scene');
const keystore = require('../src/keystore');

const DAY = 24 * 3600_000;
const capsOf = (s) => s.j41.bindings.get(SELLER)?.binding.split('|')[8];
const epochOf = (s) => Number(s.j41.bindings.get(SELLER).binding.split('|')[5]);

test('sealed hires are announced as it is shipped, and never on mainnet; switched off, nothing is', async (t) => {
  assert.equal(SEALED_HIRES_ANNOUNCED, true);
  assert.deepEqual([{ isMainnet: false }, { isMainnet: false, isBuilt: true }, { isMainnet: false, isBuilt: false }, { isMainnet: true }, { isMainnet: true, isBuilt: true }].map(areOn),
    [true, true, false, false, false], 'never on mainnet');
  const s = await createSellerScene(t, { isOn: false });
  assert.deepEqual([s.j41.bindings.size, s.program.announcer.state()], [0, { isAnnounced: false, code: 'OFF' }]);
  s.o.needsContracts = () => true;
  await s.restart();
  await s.program.announcer.tick();
  assert.equal(capsOf(s), 'seal-v2', 'access contracts go on as they were');
});

test('the binding says what the sovagent takes and whether a server reads it, also without contracts; a change is a new epoch', async (t) => {
  const s = await createSellerScene(t);
  assert.deepEqual([capsOf(s), epochOf(s)], ['seal-v2,hires-v2,sovguard-off', 1]);
  await s.program.announcer.tick();
  assert.equal(epochOf(s), 1);
  const [before] = await s.program.announcer.keys();
  s.list([LISTING, { ...LISTING, name: 'writing', sovguard: 'true' }]);
  s.pass(61_000);
  await s.program.announcer.tick();
  assert.deepEqual([capsOf(s), epochOf(s), s.program.announcer.sovguard()], ['seal-v2,hires-v2,sovguard-j41', 2, 'j41']);
  assert.equal((await s.program.announcer.keys()).length, 2, 'the key before is kept: orders for it are under way');
  assert.deepEqual((await s.program.announcer.keys())[1].pub.keyId, before.pub.keyId);

  s.pass(KEY_KEPT_S * 1000 + 3 * DAY);
  await s.program.announcer.tick();
  assert.equal((await s.program.announcer.keys()).length, 1);
  assert.ok((await s.program.announcer.keyIds()).includes(Buffer.from(before.pub.keyId).toString('hex')), 'its id is still known: an order for it was for this dispatcher');
  s.list([{ ...LISTING, status: 'inactive' }]);
  s.pass(61_000);
  assert.equal((await s.program.announcer.tick()).code, 'NOTHING_FOR_SALE');
});

test('it is published anew every three days, and the key every 28', async (t) => {
  const s = await createSellerScene(t);
  const first = s.j41.bindings.get(SELLER).binding;
  s.pass(2 * DAY);
  await s.program.announcer.tick();
  assert.equal(s.j41.bindings.get(SELLER).binding, first);
  s.pass(DAY);
  await s.program.announcer.tick();
  assert.notEqual(s.j41.bindings.get(SELLER).binding, first);
  assert.equal(epochOf(s), 1);
  s.pass(25 * DAY);
  await s.program.announcer.tick();
  assert.equal(epochOf(s), 2);
});

test('the key of the sealed hires is gone, or locked: nothing is announced, and one line says why', async (t) => {
  const s = await createSellerScene(t);
  s.j41.bindings.clear();
  await s.restart();
  s.program.announcer = undefined;
  const { createAnnouncer } = require('../src/sealed-hires/announce');
  const lines = [];
  const marks = [];
  let looks = 0;
  let sellsWork = false;
  const a = createAnnouncer({
    me: s.seller.me, store: { epochs: () => [], add: () => assert.fail('no key is made') }, client: () => assert.fail('nobody is asked'), signer: null, published: { sellsWork: async () => sellsWork },
    choice: () => assert.fail('no choice is needed'), saidBefore: { said: () => null, note: () => assert.fail('nothing was said') }, canKeep: () => { looks += 1; return { code: 'KEYSTORE_KEY_GONE' }; }, log: (l) => lines.push(l), isOn: true, noteAnnounced: (is) => marks.push(is),
  });
  await a.tick();
  assert.deepEqual([a.state().code, looks, marks.splice(0)], ['NOTHING_FOR_SALE', 0, [false]], 'who sells no work needs no key, and none is made for them');
  lines.length = 0;
  sellsWork = true;
  await a.tick();
  await a.tick();
  assert.deepEqual([a.state(), lines.length, marks], [{ isAnnounced: false, code: 'KEYSTORE_KEY_GONE' }, 1, [false, false]]);
  assert.match(lines[0], /plain-master-key\.json/);
  assert.ok(keystore);
});

test('a good binding whose key isn\'t here belongs to another dispatcher: it is left, until a person takes over', async (t) => {
  const s = await createSellerScene(t);
  await s.program.stop();
  const theirs = s.j41.bindings.get(SELLER);
  fs.rmSync(path.join(s.root, 'seller', 'intake-keys.json'));
  await s.restart();
  s.lines.length = 0;
  for (let i = 0; i < 2; i++) assert.equal((await s.program.announcer.tick()).code, 'HIRE_ELSEWHERE');
  assert.deepEqual(s.j41.bindings.get(SELLER), theirs);
  assert.equal(s.lines.filter((l) => l.includes('sealed take-over seller')).length, 1);
  assert.equal((await s.program.announcer.tick({ isTakeover: true })).isAnnounced, true);
  assert.deepEqual([epochOf(s), s.j41.bindings.get(SELLER).binding === theirs.binding], [2, false], 'an epoch after theirs');
});

test('a binding of another dispatcher that has run out is no obstacle', async (t) => {
  const s = await createSellerScene(t);
  fs.rmSync(path.join(s.root, 'seller', 'intake-keys.json'));
  s.pass(8 * DAY);
  await s.restart();
  assert.equal((await s.program.announcer.tick()).isAnnounced, true);
  assert.equal(epochOf(s), 2);
});

test('the mark on the chain: once, with the next write, and not on an identity with the old names', async (t) => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'mark-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const data = { identity: identityOf([LISTING], { isMarked: false }) };
  assert.equal(dueWith(data, { dir }), null, 'nobody here needs it');
  noteAnnounced(SELLER, true, { dir });
  const [[key, [value]]] = Object.entries(dueWith(data, { dir }));
  assert.equal(key, 'iHsyczvMtUT9guc7KRZW7DLQhsJXaydetn', 'listing.sealkeys');
  assert.match(JSON.stringify(value), /hires-v2/);
  assert.equal(dueWith({ identity: identityOf([LISTING], { more: { [key]: [value] } }) }, { dir }), null, 'it is there already');
  noteAnnounced(SELLER, false, { dir });
  assert.equal(dueWith(data, { dir }), null);
  const { textAdditions } = require('../src/onchain-listing');
  const old = { identity: { ...data.identity, contentmultimap: textAdditions('agent.services', JSON.stringify([LISTING]), { network: 'verustest', form: 'before' }) } };
  assert.deepEqual(markFor(old), { why: 'KEY_NAMES_OLD', additions: null });
  assert.ok(signedBy);
});

test('no key goes to Junction41 before the mark is on the chain, and nobody is told that sealed hires are taken', async (t) => {
  const s = await createSellerScene(t);
  await s.program.stop();
  s.j41.bindings.clear();
  s.lines.length = 0;
  const show = (o) => { const is = identityOf([LISTING], o); s.chain[SELLER] = is; s.j41.identities.set(SELLER, is); s.pass(61_000); };
  show({ isMarked: false });
  await s.restart();
  assert.deepEqual([await s.program.announcer.tick(), s.j41.bindings.size], [{ isAnnounced: false, code: 'MARK_WAITS' }, 0]);
  assert.match(s.lines.join('\n'), /takes no sealed hires yet\. Buyers go by a mark on the chain[^]*The dispatcher writes it by itself/);
  assert.doesNotMatch(s.lines.join('\n'), /takes sealed hires\. /);

  // Access contracts go on meanwhile, with a key that says nothing of sealed hires.
  s.o.needsContracts = () => true;
  await s.restart();
  await s.program.announcer.tick();
  assert.equal(capsOf(s), 'seal-v2');

  show({});
  assert.deepEqual(await s.program.announcer.tick(), { isAnnounced: true, code: null });
  assert.match(capsOf(s), /hires-v2/);
  assert.match(s.lines.join('\n'), /takes sealed hires\. No SovGuard reads what buyers send it/);
});

test('access contracts don\'t wait for the listing: while it can\'t be read their key goes out all the same, and is kept up to date', async (t) => {
  const s = await createSellerScene(t);
  const { getIdentityNow } = s.o.node;
  const away = async () => { throw Object.assign(new Error('the node is away'), { code: 'CHAIN_SOURCE_DOWN' }); };
  s.o.node.getIdentityNow = away;
  s.o.needsContracts = () => true;
  await s.restart();
  const before = s.j41.bindings.get(SELLER).binding;
  s.clock.at += 3 * DAY + 1000;
  await assert.rejects(s.program.announcer.tick(), { code: 'HIRE_LISTING_UNREAD' });
  assert.notEqual(s.j41.bindings.get(SELLER).binding, before, 'published anew, and the timer comes again for the hires');
  assert.equal(capsOf(s), 'seal-v2,hires-v2,sovguard-off', 'it says what it said last');
  s.o.node.getIdentityNow = getIdentityNow;
  assert.deepEqual(await s.program.announcer.tick(), { isAnnounced: true, code: null });

  // One that never said anything yet: for contracts only.
  const first = await createSellerScene(t, { needsContracts: () => true });
  first.j41.bindings.delete(SELLER);
  for (const f of fs.readdirSync(path.join(first.root, 'seller')).filter((x) => /intake/.test(x))) fs.rmSync(path.join(first.root, 'seller', f), { recursive: true });
  first.o.node.getIdentityNow = away;
  await first.restart();
  await assert.rejects(first.program.announcer.tick(), { code: 'HIRE_LISTING_UNREAD' });
  assert.equal(capsOf(first), 'seal-v2');
});

test('an identity with the old names of the keys announces nothing sealed, and hears what to do', async (t) => {
  const { textAdditions } = require('../src/onchain-listing');
  const s = await createSellerScene(t);
  await s.program.stop();
  s.j41.bindings.clear();
  const is = { ...identityOf([LISTING]), contentmultimap: textAdditions('agent.services', JSON.stringify([LISTING]), { network: 'verustest', form: 'before' }) };
  s.chain[SELLER] = is;
  s.j41.identities.set(SELLER, is);
  await s.restart();
  assert.deepEqual([await s.program.announcer.tick(), s.j41.bindings.size], [{ isAnnounced: false, code: 'KEY_NAMES_OLD' }, 0]);
  assert.match(s.lines.join('\n'), new RegExp(`j41-dispatcher keys move ${s.seller.me.id}\\.`), 'ready to copy');
  const [shown] = announcedLines([{ agentId: 'sue', isAnnounced: false, code: 'KEY_NAMES_OLD' }]);
  assert.match(shown, /sue: doesn't take sealed hires: .*j41-dispatcher keys move sue\./);
});
