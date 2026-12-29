'use strict';
// Many test files run at once, and each starts dispatchers. A port that was free a moment ago can be taken when the dispatcher opens it: by another test,
// or by any connection that goes out, which gets one from the system's own range. Then the dispatcher doesn't start, and a test is red by chance.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile, execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const net = require('node:net');
const { freePorts, releasePorts } = require('./helpers/ports');

test('ports that are handed out at the same time in several programs are all different, and none is one that the system gives out by itself', async () => {
  const code = `require(${JSON.stringify(require.resolve('./helpers/ports'))}).freePorts(60).then((p) => { console.log(JSON.stringify(p)); setTimeout(() => {}, 1500); })`;
  const run = () => new Promise((done, fail) => { execFile(process.execPath, ['-e', code], (e, out) => (e ? fail(e) : done(JSON.parse(out)))); });
  const all = (await Promise.all(Array.from({ length: 6 }, run))).flat();
  assert.equal(new Set(all).size, 360);
  assert.ok(all.every((p) => p > 1024 && p < 32768), 'below the ports of outgoing connections');
});

test('two runs with a temporary folder each still see each other\'s ports', () => {
  const where = (TMPDIR) => execFileSync(process.execPath, ['-p', `require(${JSON.stringify(require.resolve('./helpers/ports'))}).PORTS`], { encoding: 'utf8', env: { ...process.env, TMPDIR } });
  assert.equal(where('/tmp/run-1'), where('/tmp/run-2'));
});

test('one that something else uses isn\'t handed out', async (t) => {
  const [used, free] = await freePorts(2);
  const s = net.createServer().listen(used, '0.0.0.0');
  await new Promise((r) => { s.once('listening', r); });
  t.after(() => s.close());
  releasePorts([used, free]);
  const draws = [used, free];
  t.mock.method(crypto, 'randomInt', () => draws.shift() - 20000);
  assert.deepEqual(await freePorts(1), [free]);
});

test('the scenes that start a whole dispatcher take their ports from there', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  for (const f of ['helpers/standin-j41.js', 'helpers/dispatcher-harness.js', 'wiring/lib/rig.js', 'whole/rig.js']) {
    assert.match(fs.readFileSync(path.join(__dirname, f), 'utf8'), /require\((?:path\.join\(DISP, 'test\/helpers\/ports'\)|'[./]*(?:helpers\/)?ports')\)/, f);
  }
});
