'use strict';
/**
 * Broken and odd data has one right answer in every program: a value, or refused. The examples of the rules (`rules/odd/` of the SDK) run here
 * through what this program itself reads offers, hosted sovagents and skill packages with.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { contentIn, entriesOf, offerAdditions, offersOf } = require('../src/offers');
const { payeesOf } = require('../src/hosting/runner');
const { checkNeeds, lookAt, openPackage } = require('../src/skills/package');

const ODD = path.join(path.dirname(require.resolve('@junction41/sovagent-sdk')), '..', 'rules', 'odd');
const NETWORK = 'verustest';
/** The examples of one folder that have this field, with their file's name. There are at least `least`, so an empty folder isn't a pass. */
function examples(folder, field, least) {
  const all = fs.readdirSync(path.join(ODD, folder)).sort().map((name) => ({ name: `${folder}/${name}`, ...JSON.parse(fs.readFileSync(path.join(ODD, folder, name), 'utf8')) })).filter((o) => field in o);
  assert.ok(all.length >= least, `${folder}: ${all.length} with ${field}`);
  return all;
}
const hex = (text) => Buffer.from(text, 'utf8').toString('hex');
const key = (name) => keyAddress(name, NETWORK);

test('every kind of odd data that the rules know is run here', () => {
  assert.deepEqual(fs.readdirSync(ODD).sort(), ['hosting', 'offers', 'skills']);
});

test('one offer: taken as it is, or closed with the field that is wrong; and what is taken is never written again as something else', () => {
  for (const { name, what, text, read } of examples('offers', 'read', 55)) {
    const content = { since: 1, block: 200, refused: null, values: [{ key: 'listing.offer', item: 'it', value: hex(text), block: 100 }] };
    const data = { identity: { systemid: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq', contentmultimap: { [key('listing.since')]: [hex('1')] } }, content };
    const [offer] = offersOf(data);
    assert.deepEqual(offer.offer ? { ok: true } : { field: offer.field }, read.ok ? { ok: true } : { field: read.field }, `${name}: ${what}`);
    if (!read.ok) { assert.deepEqual(entriesOf(data), [], name); continue; }
    assert.deepEqual(offer.offer, JSON.parse(text), name);
    offer.id = offer.offer.id;
    data.content.values[0].item = offer.id;
    if (offer.offer.status !== 'retired') assert.deepEqual(offerAdditions(entriesOf(data), data), {}, `${name}: read and written back it is the same`);
  }
});

test('the offers of a history: which of them count, and which are closed', () => {
  for (const { name, what, since = 1, values, counts } of examples('offers', 'counts', 15)) {
    // Oldest first, and only what is in a block: so Junction41 and a node give it.
    const heights = [...new Set(values.map((v) => v.height).filter((h) => h !== null))].sort((a, b) => a - b);
    const updates = [
      { height: 1, identity: { contentmultimap: { [key('listing.since')]: [hex(since === null ? 'soon' : String(since))] } } },
      ...heights.map((height) => ({ height, identity: { contentmultimap: { [key('listing.offer')]: values.filter((v) => v.height === height).map((v) => hex(v.text)) } } })),
    ];
    let is;
    try { is = offersOf({ content: contentIn(updates, NETWORK) }); } catch (e) { assert.equal(e.code, 'MOVE_OPEN', name); is = []; }
    assert.deepEqual(is.map((o) => (o.offer
      ? { id: o.id, name: o.offer.name, ...(o.offer.status === 'active' ? {} : { status: o.offer.status }) } : { id: o.id, closed: o.field })), counts, `${name}: ${what}`);
  }
});

test('who runs a sovagent and who is paid for it', () => {
  for (const { name, what, identity: { status, identity }, agreement, runs, pays } of examples('hosting', 'runs', 40)) {
    const is = payeesOf({ state: { revoked: status === 'revoked', minimumsignatures: identity.minimumsignatures }, identity }, NETWORK);
    assert.deepEqual(is.runs ?? null, typeof runs === 'string' ? null : runs, `${name}: ${what}`);
    // Whether an agreement still holds is Junction41's to say: this program asks for the owner's address when it hires.
    if (!agreement) assert.deepEqual(is.pay, pays, `${name}: ${what}`);
    if (runs) assert.ok(!is.pay.includes(identity.identityaddress) && !is.pay.includes(identity.primaryaddresses[0]) && !is.pay.includes(runs.host), `${name}: never the sovagent itself, nor who runs it`);
  }
});

test('the package of a skill: opened, or refused with its reason', () => {
  for (const { name, what, zip, format, read } of examples('skills', 'zip', 90)) {
    const open = openPackage(new Uint8Array(Buffer.from(zip, 'base64')), format ? { format } : {});
    if (read.refused) assert.equal(open.code, read.refused, `${name}: ${what}`);
    else assert.deepEqual({ files: open.list?.files, filesSha256: open.list?.sha256 }, { files: read.files, filesSha256: read.filesSha256 }, `${name}: ${what}`);
  }
});

test('what the texts of a skill show beyond what it says that it needs, and what acts by itself', () => {
  for (const { name, what, texts, needs, found, orders } of examples('skills', 'texts', 20)) {
    assert.equal(checkNeeds(needs).ok, true, name);
    const seen = lookAt({ texts: new Map(Object.entries(texts)), list: { files: [] } }, needs);
    assert.deepEqual(seen.found.map(({ need, value, file, line }) => ({ need, value, file, line })), found, `${name}: ${what}`);
    assert.deepEqual(seen.orders.map(({ code, file, line, text }) => ({ code, file, line, text })), orders, `${name}: ${what}`);
  }
});
