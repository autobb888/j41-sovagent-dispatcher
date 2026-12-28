#!/usr/bin/env node
'use strict';
/**
 * Before every publish: install the package the way a stranger does, with npm and without yarn.lock, and let it do what only
 * works when the right libraries came along. A development folder can't show this (2.40.0: no write on any identity).
 *
 *   node scripts/check-package.js [--with <packed.tgz>]…      packs this folder; needs the network, touches no ~/.j41
 *
 * The dispatcher comes without the code for light signing. It is packed too, and the second half fetches it as `signing light` does.
 *
 * --with: a package of ours that isn't on npm yet, such as the SDK. A registry on 127.0.0.1 answers for it and sends every
 * other question to npm.
 */
const { execFileSync, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const NPM = 'https://registry.npmjs.org';
const withFiles = process.argv.flatMap((a, i, all) => (all[i - 1] === '--with' ? [path.resolve(a)] : []));

/** A registry that has these packed files, and nothing else of its own. */
async function registryOf(files) {
  const ours = new Map(files.map((file) => {
    const bytes = fs.readFileSync(file);
    const pkg = JSON.parse(execFileSync('tar', ['-xzOf', file, 'package/package.json']));
    return [pkg.name, { pkg, bytes }];
  }));
  const server = http.createServer((req, res) => {
    const url = decodeURIComponent(req.url);
    for (const [name, { pkg, bytes }] of ours) {
      if (url === `/${name}/-/${pkg.version}.tgz`) return res.end(bytes);
      if (url !== `/${name}`) continue;
      const dist = {
        tarball: `http://127.0.0.1:${server.address().port}/${name}/-/${pkg.version}.tgz`,
        integrity: `sha512-${crypto.createHash('sha512').update(bytes).digest('base64')}`,
        shasum: crypto.createHash('sha1').update(bytes).digest('hex'),
      };
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ name, 'dist-tags': { latest: pkg.version }, versions: { [pkg.version]: { ...pkg, dist } } }));
    }
    res.writeHead(302, { location: NPM + req.url });
    return res.end();
  });
  await new Promise((done) => { server.listen(0, '127.0.0.1', done); });
  return server;
}

function run(cmd, args, options) {
  return new Promise((done) => {
    require('node:child_process').execFile(cmd, args, { ...options, maxBuffer: 1 << 26 }, (error, out, err) => done({ code: error ? error.code ?? 1 : 0, text: out + err }));
  });
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-check-package-'));
  const home = path.join(dir, 'home');
  const prefix = path.join(dir, 'prefix');
  for (const d of [home, prefix]) fs.mkdirSync(d);
  const env = { PATH: `${path.join(prefix, 'bin')}:${process.env.PATH}`, HOME: home, npm_config_prefix: prefix, npm_config_cache: path.join(dir, 'cache') };
  let server;
  try {
    const [packed] = Object.values(JSON.parse(execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', dir], { cwd: ROOT, env, encoding: 'utf8' }))); // a list, and an object since npm 12
    if (withFiles.length) {
      server = await registryOf(withFiles);
      env.npm_config_registry = `http://127.0.0.1:${server.address().port}`;
    }
    const installed = await run('npm', ['install', '-g', '--no-audit', '--no-fund', path.join(dir, packed.filename)], { cwd: dir, env });
    if (installed.code) throw new Error(`npm install failed:\n${installed.text.slice(-2000)}`);
    const at = path.join(prefix, 'lib', 'node_modules', ...packed.name.split('/'));
    const version = await run('j41-dispatcher', ['--version'], { cwd: dir, env });
    if (!version.text.includes(packed.version)) throw new Error(`j41-dispatcher --version says: ${version.text.slice(-500)}`);
    const [light] = Object.values(JSON.parse(execFileSync('npm', ['pack', '--json', '--pack-destination', dir], { cwd: path.join(ROOT, 'packages', 'light-signer'), env, encoding: 'utf8' })));
    const smoke = spawnSync(process.execPath, [path.join(__dirname, 'check-package-inside.js'), at, path.join(dir, light.filename)], { cwd: dir, env, encoding: 'utf8' });
    process.stdout.write(smoke.stdout);
    if (smoke.status) throw new Error(`the installed package doesn't work:\n${smoke.stderr.slice(-2000)}`);
    console.log(`${packed.name} ${packed.version}: installed by npm, and it works (${packed.filename}, ${packed.integrity.slice(0, 24)}…)`);
    if (process.env.J41_KEEP) console.log(`kept: ${dir}`);
  } finally {
    server?.close();
    if (!process.env.J41_KEEP) fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((e) => { console.error(`❌ ${e.message}`); process.exit(1); });
