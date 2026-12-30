'use strict';
/** A VerusID that only buys, with money, for `buyer empty` (buying-empty.test.js, buying-empty-waits.test.js), and what went out of its wallet. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buildP2IDScript } = require('@junction41/sovagent-sdk/dist/tx/payment.js');
const { generateKeypair } = require('../../src/keygen');
const { Transaction, address, networks } = require('../../src/verus-utxo-lib');
const { world, BOB, EVE, I } = require('./buying-world');

const FEE = 10_000;
const R = generateKeypair('verustest').address;
const places = { [BOB]: 'bob', [EVE]: 'eve', [I]: 'itself', [R]: 'R' };
const scriptOf = (to) => (to.startsWith('i') ? buildP2IDScript(to) : address.toOutputScript(to, networks.verustest)).toString('hex');
/** A signed transaction: { txid, in: how many coins, to: [[who, satoshis]], last: the last block that can have it }. */
function read(rawhex) {
  const tx = Transaction.fromHex(rawhex, networks.verustest);
  const who = (script) => places[Object.keys(places).find((to) => scriptOf(to) === script.toString('hex'))] ?? 'somebody else';
  return { txid: tx.getId(), in: tx.ins.length, to: tx.outs.map((o) => [who(o.script), o.value]), last: tx.expiryHeight };
}
let n = 0;
/** Coins at an address, in satoshis each. */
const at = (to, ...sats) => sats.map((satoshis) => { n += 1; return { txid: n.toString(16).padStart(64, '0'), vout: 0, satoshis, address: to, height: 900, script: scriptOf(to) }; });

/** `newbie` only buys, holds `coins`, and `owner` can take it back by the chain and by what is noted here; null: nobody can. */
async function shop(t, { typed, owner = BOB, coins = [500_000_000] } = {}) {
  const w = await world(t, { typed });
  await w.stands('newbie');
  const dir = path.join(w.rig.home, '.j41', 'dispatcher');
  const own = path.join(dir, 'agents', 'newbie');
  const keep = (more) => fs.writeFileSync(path.join(own, 'keys.json'), JSON.stringify({ ...w.rig.facts('newbie'), ...more }), { mode: 0o600 });
  keep({ role: 'buyer', ...(owner && { takenBackBy: { revoker: owner, recoverer: owner } }) });
  if (owner) w.onChain[I] = { revocationauthority: owner, recoveryauthority: owner };
  Object.assign(w, { dir, own, keep, sent: [], jobs: [], coins: at(I, ...coins), stamp: () => { try { return JSON.parse(fs.readFileSync(path.join(own, 'wallet-pending.json'), 'utf8')); } catch { return null; } } });
  Object.assign(w.j41.more, {
    'GET /v1/tx/utxos': () => [200, { data: { address: w.j41.address, utxos: w.coins } }],
    'GET /v1/me/jobs': (_, req) => {
      const asked = new URL(req.url, 'http://x').searchParams;
      return !w.jobs ? (w.jobs === null ? [500, { error: { code: 'X', message: 'no' } }] : [200, {}]) : [200, { data: w.jobs.filter((j) => asked.get('role') === 'buyer' && asked.get('status').split(',').includes(j.status)) }];
    },
    'POST /v1/tx/broadcast': ({ rawhex }) => { const is = read(rawhex); w.sent.push(is); return [200, { data: { txid: is.txid } }]; },
  });
  return w;
}
/** A purchase of a program, as the door keeps it. */
function bought(w, id, more) {
  fs.mkdirSync(path.join(w.dir, 'purchases'), { recursive: true });
  const name = `pur_${id.repeat(32)}`;
  fs.writeFileSync(path.join(w.dir, 'purchases', `${name}.json`), JSON.stringify({ v: 1, id: name, version: 1, createdAt: 'x', buyerAgent: 'newbie', state: 'working', ...more }));
  return name;
}
/**
 * A hire that `newbie` paid and got, and complained about: what Junction41 lists, and its answer about the dispute, with `more` of a test's own. The seller's time to answer is over.
 * @returns {object} the job, for `w.jobs`
 */
function disputed(w, id, { job, ...more } = {}) {
  w.j41.more[`GET /v1/jobs/${id}/dispute`] = () => [200, { dispute: { id: `d-${id}`, raised_by: I, action: 'pending', outcome: null, ...more }, deadline_owner: 'seller', deadline_at: '2026-12-20T10:00:00.000Z', deadline_passed: true, ...more }];
  return { id, status: 'disputed', amount: 2, currency: 'VRSCTEST', sellerVerusId: EVE, buyerVerusId: I, delivery: { hash: 'h' }, payment: { verified: true }, ...job };
}
const refused = async (w, why, ...more) => {
  const { code, out } = await w.run('buyer', 'empty', 'newbie', ...more);
  assert.deepEqual([code, w.sent], [1, []], out);
  assert.match(out, why);
  assert.match(out, /Nothing was sent/);
  return out;
};

module.exports = { shop, bought, disputed, refused, read, at, FEE, R };
