'use strict';
/** What keys.json says about who can take a VerusID back (noteAuthority), and what the owner's list makes of it. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { nobodyTakesBack } = require('../src/buying/attention');
const { noteAuthority } = require('../src/buying/authority');
const { createDoor } = require('../src/signer');

const NOW = Date.parse('2026-12-27T12:00:00Z');
const at = (minutes) => new Date(NOW - minutes * 60_000).toISOString();
const is = (revocationauthority, recoveryauthority = revocationauthority) => ({ identityaddress: 'iShop', revocationauthority, recoveryauthority });

async function folder(t, facts) {
  const agentsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'who-'));
  t.after(() => fs.rmSync(agentsDir, { recursive: true, force: true }));
  const door = createDoor({ agentsDir, network: 'verustest', config: { signing: { mode: 'light' } } });
  await door.create('shop');
  door.saveFacts('shop', { role: 'buyer', identity: 'shop.agentplatform@', iAddress: 'iShop', ...facts });
  return { door, agentsDir, waits: () => nobodyTakesBack({ agentsDir, ids: door.list() }) };
}

test('the chain says who can take it back, and one right alone isn\'t enough', async (t) => {
  const f = await folder(t);
  for (const self of [is('iShop'), is('iShop', 'iBob'), is('iBob', 'iShop')]) {
    assert.equal(noteAuthority(f.door, 'shop', self, () => NOW), null);
    assert.equal(f.waits().items.length, 1);
  }
  assert.deepEqual(noteAuthority(f.door, 'shop', is('iBob', 'iEve'), () => NOW), { revoker: 'iBob', recoverer: 'iEve', at: at(0) });
  assert.deepEqual(f.waits(), { items: [], notAsked: [] });
  assert.equal(noteAuthority(f.door, 'shop', is('iShop'), () => NOW), null, 'taken away again');
  assert.equal(f.door.facts('shop').takenBackBy, undefined);
  assert.equal(f.waits().items.length, 1);
});

test('a write that is on its way stays noted for an hour, and an answer that says nothing changes nothing', async (t) => {
  const f = await folder(t, { takenBackBy: { revoker: 'iBob', recoverer: 'iBob', txid: 'ab', at: at(59) } });
  assert.equal(noteAuthority(f.door, 'shop', is('iShop'), () => NOW).revoker, 'iBob');
  assert.equal(noteAuthority(f.door, 'shop', undefined, () => NOW).revoker, 'iBob');
  assert.equal(noteAuthority(f.door, 'shop', is('iShop'), () => NOW + 2 * 60_000), null, 'it never got there');
});

test('only one that buys and has its name is in the list, and what can\'t be read is named', async (t) => {
  const f = await folder(t, { iAddress: undefined });
  assert.deepEqual(f.waits(), { items: [], notAsked: [] }, 'no name yet, so no money');
  f.door.saveFacts('shop', { iAddress: 'iShop', role: undefined });
  assert.deepEqual(f.waits(), { items: [], notAsked: [] }, 'one that sells');
  fs.writeFileSync(path.join(f.agentsDir, 'shop', 'keys.json'), '{');
  assert.equal(f.waits().notAsked.length, 1);
});
