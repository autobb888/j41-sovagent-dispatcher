'use strict';
/**
 * What the dispatcher may ask its node for with the wallet: to sign, to build a payment or a write, to send one, to take a key in.
 *
 * The wallet holds the keys of every sovagent here, and most of these commands pick for themselves what they aren't told: which coins, whose, where the
 * change goes, whether it is sent at once. So each has a check of its parameters, before anything goes out, and what names less than everything is refused.
 * Commands that always choose (sendcurrency, z_sendmany, …), and those that give a key out, aren't here at all.
 */
const { fromBase58Check } = require('../verus-primitives');
const refuse = require('./refuse');

const VERSIONS = { R: 60, i: 102 };
/** One R-address or i-address, with its own checksum: no name, no `*`, `R*` or `i*`, no private address. */
function isPlain(a) {
  if (typeof a !== 'string' || !/^[Ri][1-9A-HJ-NP-Za-km-z]{33}$/.test(a)) return false;
  try { return fromBase58Check(a).version === VERSIONS[a[0]]; } catch { return false; }
}
/** An amount as we write it, as text: `0.1 + 0.2` never gets there as a number. */
const isAmount = (v) => typeof v === 'string' && /^\d{1,10}\.\d{8}$/.test(v) && /[1-9]/.test(v);
const isHex = (v) => typeof v === 'string' && /^(?:[0-9a-f]{2})+$/i.test(v);
const isHash = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/i.test(v);
const isCount = (v) => Number.isSafeInteger(v) && v >= 0;
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** An object with exactly these fields, and each as it should be. */
const has = (v, fields) => isObject(v) && Object.keys(v).length === Object.keys(fields).length && Object.entries(fields).every(([k, isOk]) => Object.hasOwn(v, k) && isOk(v[k]));

const must = (isOk, what) => { if (!isOk) throw refuse('NODE_CALL_REFUSED', `The node wasn't asked: ${what}.`, { wasSent: false }); };
const count = (p, n) => must(p.length === n, `this needs exactly ${n} ${n === 1 ? 'value' : 'values'}`);
const onlyHex = (p) => { count(p, 1); must(isHex(p[0]), 'a transaction is hex'); };
const anything = () => {};

/** Methods that touch the wallet: {needs: 'up'|'ready', check(params)}. `check` throws NODE_CALL_REFUSED, before anything is sent. */
const WALLET_CALLS = {
  signmessage: { needs: 'up', check(p) { count(p, 2); must(isPlain(p[0]), 'a text is signed for one address'); must(typeof p[1] === 'string', 'a text is a text'); } },
  // With `message` it signs in another way than everybody here checks, and with `filename` it reads a file of this computer.
  signdata: { needs: 'ready', check(p) { count(p, 1); must(has(p[0], { address: isPlain, datahash: isHash }), 'it signs one hash for one address, and nothing else'); } },
  validateaddress: { needs: 'up', check: anything },
  listidentities: { needs: 'up', check: anything },
  getidentityhistory: { needs: 'up', check: anything },
  // Without the `false` it reads the whole chain again, for hours.
  importprivkey: { needs: 'up', check(p) { count(p, 3); must(typeof p[0] === 'string' && typeof p[1] === 'string' && p[2] === false, 'a key goes in without looking back at the chain'); } },
  rescanfromheight: { needs: 'up', check(p) { count(p, 1); must(isCount(p[0]), 'it has to be said from which block'); } },
  createrawtransaction: {
    needs: 'up',
    check(p) {
      count(p, 4);
      must(Array.isArray(p[0]) && p[0].every((c) => has(c, { txid: isHash, vout: isCount })), 'each coin is named by its transaction and its place');
      must(isObject(p[1]) && Object.keys(p[1]).length > 0 && Object.entries(p[1]).every(([to, amount]) => isPlain(to) && isAmount(amount)), 'who is paid is an address, and each gets an amount');
      must(p[2] === 0 && isCount(p[3]) && p[3] > 0, 'a payment has a last block');
    },
  },
  fundrawtransaction: {
    needs: 'ready',
    check(p) {
      count(p, 4);
      must(isHex(p[0]), 'a transaction is hex');
      must(Array.isArray(p[1]) && p[1].length > 0 && p[1].every((c) => has(c, { txid: isHash, voutnum: isCount })), 'it has to be said which coins may be spent');
      must(isPlain(p[2]), 'it has to be said where the change goes');
      must(isAmount(p[3]), 'it has to be said what the fee is');
    },
  },
  // For itself it picks only among the coins that aren't locked. It forgets which at a restart.
  listlockunspent: { needs: 'ready', check(p) { count(p, 0); } },
  lockunspent: {
    needs: 'ready',
    check(p) {
      count(p, 2);
      must(typeof p[0] === 'boolean', 'coins are locked or let go');
      must(Array.isArray(p[1]) && p[1].length > 0 && p[1].every((c) => has(c, { txid: isHash, vout: isCount })), 'each coin is named by its transaction and its place'); // without one it lets all of them go
    },
  },
  // The node takes keys here too, and other ways to sign than "all of it".
  signrawtransaction: { needs: 'ready', check: onlyHex },
  sendrawtransaction: { needs: 'up', check: onlyHex },
  updateidentity: {
    needs: 'ready',
    check(p) {
      count(p, 5);
      must(isObject(p[0]), 'an identity is written as a whole');
      must(p[1] === true && p[2] === false, 'the write comes back to be checked, and isn\'t sent');
      must(isAmount(p[3]), 'it has to be said what the fee is'); // without one it works out none, and no node takes the result
      must(isPlain(p[4]), 'it has to be said whose coins pay the fee');
    },
  },
};

module.exports = { WALLET_CALLS, isPlain };
