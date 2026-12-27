'use strict';
/** A file of a purchase through the door on this computer: it is closed again, however its download ends. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { doorRoutes } = require('../src/door/routes');

test('a download that is broken off, and one that is read to its end, keep no file open', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'door-file-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'big.bin');
  fs.writeFileSync(file, Buffer.alloc(8 * 1024 * 1024, 7));
  const { size, ino } = fs.statSync(file);
  const fds = [];
  const door = {
    files: { list: () => [] },
    fileOf: async () => { fds.push(fs.openSync(file, 'r')); return { name: 'big.bin', size, sha256: 'ab'.repeat(32), fd: fds.at(-1) }; },
    program: {}, owner: {}, ofProgram: () => ({}), kinds: () => [], spend: { today: () => ({}) }, book: {},
  };
  const { handler } = doorRoutes({ door, registry: { get: () => ({}) }, buylists: { get: () => [] }, buyerAgentOf: () => null, identityOf: () => null, version: 'x', coin: 'VRSCTEST' })
    .find((r) => r.path === '/v1/harness/purchases/:id/files/:no');
  const server = http.createServer((req, res) => handler({ auth: { role: 'harness', harnessId: 'h' }, params: { id: 'p', no: '1' }, res }));
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const isOpen = (fd) => { try { return fs.fstatSync(fd).ino === ino; } catch { return false; } };
  const allClosed = async () => { for (let i = 0; i < 200 && fds.some(isOpen); i += 1) await new Promise((r) => { setTimeout(r, 20); }); return !fds.some(isOpen); };
  const get = (onAnswer) => new Promise((done) => { const req = http.get({ host: '127.0.0.1', port: server.address().port }, (res) => onAnswer(res, () => { req.destroy(); done(); }, done)); req.on('error', () => done()); });

  let bytes = 0;
  await get((res, stop, done) => { res.on('data', (part) => { bytes += part.length; }); res.on('end', done); });
  assert.deepEqual([bytes, await allClosed()], [size, true]);
  for (let i = 0; i < 3; i += 1) await get((res, stop) => res.once('data', stop));
  assert.equal(fds.length, 4);
  assert.equal(await allClosed(), true, 'the program is gone, and so is what it had open');
});
