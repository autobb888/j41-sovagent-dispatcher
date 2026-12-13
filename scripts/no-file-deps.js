#!/usr/bin/env node
'use strict';
// prepublishOnly guard (stage 1C, M2): the dispatcher is never published while a dependency comes from a local
// file (the testnet SDK tarball under vendor/). Publish only after the SDK is on npm and the dependency points there.
const fs = require('node:fs');
const path = require('node:path');

const pkg = process.env.NO_FILE_DEPS_PACKAGE_JSON
  ? JSON.parse(process.env.NO_FILE_DEPS_PACKAGE_JSON)
  : JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
const local = [];
for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
  for (const [name, spec] of Object.entries(pkg[field] || {})) {
    if (typeof spec === 'string' && /^(file|link):/.test(spec)) local.push(`${name} (${field}: ${spec})`);
  }
}
if (local.length) {
  process.stderr.write(`Refusing to publish: these dependencies come from local files, not the registry:\n  ${local.join('\n  ')}\n`);
  process.exit(1);
}
