'use strict';
/**
 * `datasets publish` and `skill publish` for a seller who has offers: a new name below sovdata@ or sovskill@, from nothing, and one who has moved. The catalog's
 * hash stands in the offer then, and the built update is held against it before it is sent.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PARENTS, keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { runDatasetsPublish } = require('../src/datasets-cli');
const { catalogPathFor } = require('../src/data-setup');
const { runSkillPublish } = require('../src/skills/publish');
const { keyOf } = require('./helpers/key-of');
const { movedChain, offerChain } = require('./helpers/offer-chain');
const { testKey } = require('./helpers/real-identity');
const { SKILL, folderWith, needsOf } = require('./helpers/skills');

const OFFER = keyAddress('listing.offer', 'verustest');
const under = (kind) => PARENTS.find((p) => p.kind === kind).verustest;
const ORCHARD = { id: 'orchard-2026', file: 'data/orchard.json', title: 'Orchard 2026', description: 'Apples of 2026.', edition: 1, fields: [{ name: 'name', type: 'string' }], price: { currency: 'VRSCTEST', amount: '0.0001' } };
const GIVEN = { id: 'get-weather', title: 'Get the weather', description: 'Says the weather of a place.', price: '0.5', licence: 'MIT', needs: needsOf({ programs: ['python3'], websites: ['api.example.com'] }) };

/** A seller of `kind` with a folder of their own on a small chain. `publish()` puts it into a block; `alters(offer)` is a builder that does something else to it. */
function seller(t, kind, { isMoved = false } = {}) {
  const key = testKey();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-offers-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'data'));
  fs.writeFileSync(path.join(dir, 'data', 'orchard.json'), JSON.stringify({ items: [{ name: 'Elstar' }] }));
  fs.writeFileSync(path.join(dir, 'agent-config.json'), JSON.stringify({ kind, ...(kind === 'data' && { datasets: [ORCHARD] }) }));
  const chain = isMoved ? movedChain([], key, { kind }) : offerChain({}, key, { kind, name: 'ada', parent: under(kind) });
  const client = { ...chain.client, checkMyDatasetCatalog: async () => ({ ok: true }) };
  const publish = async ({ alters } = {}) => {
    const buildIdentityUpdate = (args) => keyOf(key).buildIdentityUpdate({ ...args, vdxfAdditions: { ...args.vdxfAdditions, [OFFER]: alters(args.vdxfAdditions[OFFER]) } });
    const o = { client, key: keyOf(key, alters && { buildIdentityUpdate }), verusId: 'iTesterAAAAAAAAAAAAAAAAAAAAAAAAAAA', agentDir: dir, listingType: 'dataset', sellerKind: kind, hasSkills: async () => true, expiryForIdentity: (height) => height + 200 };
    const is = kind === 'skill' ? await runSkillPublish({ ...o, folder: folderWith(t, SKILL), given: GIVEN }) : await runDatasetsPublish(o);
    chain.mine();
    return is;
  };
  return { dir, chain, publish, onSale: () => Object.values(chain.offers()).map((o) => (o.data ?? o.skill)?.catalog) };
}
const hashOf = (dir) => require('node:crypto').createHash('sha256').update(fs.readFileSync(catalogPathFor(dir))).digest('hex');
const changed = (change) => (offers) => offers.map((hex) => { const offer = JSON.parse(Buffer.from(hex, 'hex')); change(offer); return Buffer.from(JSON.stringify(offer)).toString('hex'); });

for (const [who, kind, isMoved] of [['a new name below sovdata@', 'data', false], ['a new name below sovskill@', 'skill', false], ['a seller of data who has moved', 'data', true], ['a seller of skills who has moved', 'skill', true]]) {
  test(`${who} publishes: the hash of the catalog stands in the offer on the chain, and the same again writes nothing`, async (t) => {
    const s = seller(t, kind, { isMoved });
    const is = await s.publish();
    assert.equal(is.ok, true, is.message);
    assert.deepEqual(s.onSale(), [hashOf(s.dir)]);
    const again = await s.publish();
    assert.equal(again.ok, true, again.message);
    assert.equal(s.chain.sent.length, 1);
  });
}

for (const kind of ['data', 'skill']) {
  test(`${kind}: an update whose offer has another hash, none, another name or nobody can read, or that has no offer, is refused before it is sent`, async (t) => {
    for (const alters of [
      changed((o) => { o[kind].catalog = 'b'.repeat(64); }), changed((o) => { delete o[kind].catalog; }), changed((o) => { o.name = 'Something else'; }), changed((o) => { o.v = 99; }),
      changed((o) => { o[kind === 'data' ? 'skill' : 'data'] = o[kind]; delete o[kind]; }), () => [],
    ]) {
      const s = seller(t, kind);
      const is = await s.publish({ alters });
      assert.deepEqual([is.code, s.chain.sent.length, fs.existsSync(catalogPathFor(s.dir))], ['CATALOG_WRITE_MISMATCH', 0, false], String(alters));
    }
  });
}
