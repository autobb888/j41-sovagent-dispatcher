'use strict';
/** docs/config.toml.example shows what a setting is when nobody sets it: each value there is the one that the program takes without a file. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const TOML = require('@iarna/toml');
const { loadDispatcherConfig, CONFIG_FILE } = require('../src/config-loader');

const leaves = (table, at = '') => Object.entries(table).flatMap(([key, value]) => (
  value && typeof value === 'object' && !Array.isArray(value) ? leaves(value, `${at}${key}.`) : [[at + key, value]]));

test('the example has the values that the program takes without a file', () => {
  assert.equal(fs.existsSync(CONFIG_FILE), false, 'this test needs a HOME of its own');
  // Not in the loader: the code that uses them says what they are without a setting (src/signer/index.js, cli.js where the sweep starts). No key is ''.
  const elsewhere = { 'signing.mode': 'light', 'fee_sweep.enabled': true, 'fee_sweep.floor_writes': 100, 'fee_sweep.interval_ms': 1800000 };
  const own = new Map([...Object.entries(elsewhere), ...leaves(loadDispatcherConfig())]);
  const example = leaves(TOML.parse(fs.readFileSync(path.join(__dirname, '../docs/config.toml.example'), 'utf8')));
  assert.ok(example.length > 60, `${example.length} settings read`);
  assert.deepEqual(example.filter(([key, value]) => !(key.startsWith('provider_keys.') && value === '') && JSON.stringify(own.get(key)) !== JSON.stringify(value)).map(([key, value]) => `${key}: ${JSON.stringify(value)}, the program takes ${JSON.stringify(own.get(key))}`), []);
});
