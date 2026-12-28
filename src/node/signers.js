'use strict';
/**
 * Who signs what we take from Verus, as their VerusIDs stood on the chain on 28 December 2026 (`getidentity` on
 * api.verus.services and api.verustest.net). A download that isn't signed by one of these keys isn't opened.
 *
 * If Verus changes a key, setup and update stop until a new version of this program knows it. The way round is by hand: `--file`.
 */

/** `Verus Coin Foundation Releases@`, on Verus' main chain. `minHeight`: v1.3.0-3, the oldest that we ever take. */
const RELEASES = {
  name: 'Verus Coin Foundation Releases@',
  identity: 'iDgthkrZ1BeF7rKRrPRYoPVe1UCvu8fioi',
  chain: 'i5w5MuNik5NtLcYmNzcvaoixooEebB6MGV',
  keys: ['RWBqfUr95HyiZR4MXm2sKcTaizw9KtDPQt', 'RSzuvXkhNQsb2GAKike3SbLb5ATXkVqz9i'],
  minSigs: 1,
  minHeight: 4371979,
};

/** `Bootstrap Release@`, on Verus' test network. */
const TESTNET_BOOTSTRAP = {
  name: 'Bootstrap Release@',
  identity: 'iGfiYubNH8vYL9fVqeDPj18vSDKZYsiduT',
  chain: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq',
  keys: ['RFyKPihFHjvM5dVMERyCt8y2nVWDNsSd5U'],
  minSigs: 1,
};

/** Files that every Verus node needs once, with the hashes that Verus' own program checks (params.cpp). */
const PARAMS = [
  { name: 'sapling-spend.params', bytes: 47958396, sha256: '8e48ffd23abb3a5fd9c5589204f32d9c31285a04b78096ba40a79b75677efc13' },
  { name: 'sapling-output.params', bytes: 3592860, sha256: '2f0ebbcbb9bb0bcffe95a397e7eba89c29eb4dde6191c339db88570e3f3fb0e4' },
  { name: 'sprout-groth16.params', bytes: 725523612, sha256: 'b685d700c60328498fbde589c8c7c484c722b788b265b72af448a5bf0ee55b50' },
];

module.exports = { RELEASES, TESTNET_BOOTSTRAP, PARAMS };
