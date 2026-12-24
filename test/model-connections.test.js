'use strict';
/**
 * The calls to a model over https, with the real connections: through the proxy of an isolated job container, and past it for a buyer
 * of access. A new version of undici comes with everything here.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let hasOpenssl = true;
try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); } catch { hasOpenssl = false; }

/** Three certificates: one that fits, one of the same authority for another name, and one that nobody signed. */
function certificates(dir) {
  const run = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
  const key = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes'];
  run('req', '-x509', ...key, '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '2', '-subj', '/CN=test authority');
  run('req', '-x509', ...key, '-keyout', 'own.key', '-out', 'own.pem', '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost');
  for (const [name, host] of [['good', 'localhost'], ['other', 'other.example']]) {
    run('req', ...key, '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=${host}`);
    fs.writeFileSync(path.join(dir, 'names'), `subjectAltName=DNS:${host}`);
    run('x509', '-req', '-in', `${name}.csr`, '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '2', '-extfile', 'names', '-out', `${name}.pem`);
  }
}

test('a model over https: HTTP/1.1, answers as they come, limits of time, and a server that changes its certificate', { skip: !hasOpenssl && 'openssl isn\'t here' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-connections-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  certificates(dir);
  const child = spawn(process.execPath, [path.join(__dirname, 'fixtures', 'model-connections.js'), dir], { env: { ...process.env, HOME: dir, NODE_EXTRA_CA_CERTS: path.join(dir, 'ca.pem') } });
  const out = { stdout: '', stderr: '' };
  for (const how of ['stdout', 'stderr']) child[how].on('data', (c) => { out[how] += c; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 90_000);
  const status = await new Promise((go) => { child.on('close', go); });
  clearTimeout(timer);
  assert.equal(status, 0, `${out.stdout.slice(-600)}\n${out.stderr.slice(-1500)}`);
  const said = JSON.parse(out.stdout.trim().split('\n').at(-1));

  const fine = ['HTTP/1.1', 'HTTP/1.1'];
  assert.deepEqual(said.answers, fine);
  assert.deepEqual(said.streams, [['data: one', 'data: two'], ['data: one', 'data: two']], 'the first part is there before the second is written');
  for (const [first, end] of said.breaks) assert.deepEqual([first, /^TypeError/.test(end)], ['data: one', true], end);
  assert.deepEqual(said.upload, { version: '1.1', type: 'multipart/form-data', hasFile: true });
  assert.deepEqual([said.limits, said.isInTime], [['TimeoutError', 'AbortError'], true]);
  for (const x of said.other) assert.match(x, /altnames|ERR_TLS_CERT_ALTNAME_INVALID/);
  for (const x of said.own) assert.match(x, /self-signed certificate|DEPTH_ZERO_SELF_SIGNED_CERT/);
  assert.deepEqual([said['other, and back'], said['own, and back']], [fine, fine], 'and it goes on once the certificate is right again');
  assert.equal(said.isRefusedByTheProxy, true);
});
