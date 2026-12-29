'use strict';
/** Loaded with `--require` into the real program: the names of the keys for brands are in use, as they will be once they are on the chain. */
const { KEY_ROWS } = require('@junction41/sovagent-sdk/dist/keys/index.js');

for (const row of KEY_ROWS) if (row.name.startsWith('brand.')) row.used = true;
