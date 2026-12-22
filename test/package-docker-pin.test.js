'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const pkg = require(path.join(__dirname, '..', 'package.docker.json'));

test('package.docker.json pins json-canonicalize 2.0.0 three ways', () => {
  assert.equal(pkg.dependencies['json-canonicalize'], '2.0.0');
  assert.equal(pkg.resolutions['json-canonicalize'], '2.0.0');
  assert.equal(pkg.overrides['json-canonicalize'], '2.0.0');
});

test('the job image has the same SDK as the dispatcher: both sign and check the same messages', () => {
  const spec = require('../package.json').dependencies['@junction41/sovagent-sdk']; // a version, or the packed file in vendor/ until it is on npm
  const [ours] = /\d+\.\d+\.\d+/.exec(spec);
  assert.equal(pkg.dependencies['@junction41/sovagent-sdk'], ours);
  assert.equal(JSON.parse(fs.readFileSync(path.join(__dirname, '../node_modules/@junction41/sovagent-sdk/package.json'), 'utf8')).version, ours, 'and that one is installed');
});
