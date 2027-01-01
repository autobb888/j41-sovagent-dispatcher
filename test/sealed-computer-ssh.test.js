'use strict';
/**
 * What the buyer of a computer gets, against a real ssh server on this computer, directly and through a relay as Junction41's: the command works as it is, and `ssh` refuses a
 * computer that shows another key. Where no OpenSSH server is installed there is nothing to try it with.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { promisify } = require('node:util');
const { extraKey, readOrderText, sshFiles } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { attachAndDial, buildAttachMessage } = require('../src/compute-edge');
const { newSshKey } = require('../src/providers/ssh-keys');
const { sshConfig } = require('../src/sealed-hires/ssh-line');
const { computerOrder, saveWayIn } = require('../src/sealed-hires/way-in');
const { USER, createSshd, skip } = require('./helpers/real-sshd');

const run = promisify(execFile);
/** A computer whose user may come in with the key of this order, and which shows `hostKey`. */
const computer = (t, { ssh, hostKey }) => createSshd(t, { ssh, hostKey: hostKey.privateKey });
/** The buyer's side: their order, the files that `ssh` needs, and the command, given as a person gives it, with one for the computer behind it. */
function buyer() {
  const jobSecret = crypto.randomBytes(32);
  const order = computerOrder('A day of rendering.');
  const secret = extraKey(jobSecret, 'ssh');
  assert.equal(order.keepToo({ jobSecret }).sshSeed, Buffer.from(secret).toString('hex'));
  const ref = crypto.randomBytes(32).toString('hex');
  return {
    ssh: readOrderText('computer', order.text({ jobSecret })).ssh,
    async goIn(access, relay) {
      const files = sshFiles({ secret, ref, access, ...(relay && { relay }) });
      const { into } = saveWayIn(fs.mkdtempSync(path.join(process.env.HOME, 'way in ')), files, (folder) => sshConfig({ files, folder, ask: [] }));
      return run('/bin/sh', ['-c', `cd '${into}' && ${files.command} 'echo in as $(id -un)' < /dev/null`], { timeout: 20_000 }).then(({ stdout }) => ({ stdout }), ({ stderr }) => ({ stderr }));
    },
  };
}

test('the command that the buyer gets goes in with the hire\'s own key, and to no computer that shows another key than the seller said', { skip }, async (t) => {
  const [hostKey, other] = [newSshKey('computer'), newSshKey('computer')];
  const me = buyer();
  const port = await computer(t, { ssh: me.ssh, hostKey });
  const access = { at: { host: '127.0.0.1', port }, hostKey: hostKey.line, user: USER };
  assert.deepEqual(await me.goIn(access), { stdout: `in as ${USER}\n` });
  assert.match((await me.goIn({ ...access, hostKey: other.line })).stderr, /Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/);
  assert.match((await buyer().goIn(access)).stderr, /Permission denied/, 'nobody else comes in');
});

test('through a relay it is the same: the seller\'s program holds the line, and whoever is between can\'t put another computer there', { skip }, async (t) => {
  const [hostKey, other] = [newSshKey('computer'), newSshKey('computer')];
  const me = buyer();
  const [port, wrong] = [await computer(t, { ssh: me.ssh, hostKey }), await computer(t, { ssh: me.ssh, hostKey: other })];
  const token = 'ab'.repeat(32);
  const waiting = [];
  process.env.J41_ALLOW_LAN_RENTAL = '1'; // the relay stands on this computer here
  t.after(() => { delete process.env.J41_ALLOW_LAN_RENTAL; });
  const relay = net.createServer((socket) => { // the seller comes with their word first, the buyer with stock ssh
    socket.on('error', () => {});
    socket.once('data', (first) => {
      if (first.toString('latin1').startsWith(token)) { waiting.push(socket); socket.pause(); return; }
      const seller = waiting.shift();
      if (!seller) { socket.destroy(); return; }
      seller.write(first);
      seller.pipe(socket); socket.pipe(seller);
    });
  });
  await new Promise((go) => { relay.listen(0, '127.0.0.1', go); });
  const at = { host: '127.0.0.1', port: relay.address().port };
  const client = { request: async (method) => (method === 'GET' ? { timestamp: 1700000000, message: buildAttachMessage('job-1', 1700000000) } : { ...at, dial: `tcp://${at.host}:${at.port}`, token }) };
  const lines = [];
  t.after(() => { for (const l of lines) { l.stopHold(); l.remote.destroy(); } relay.close(); });
  const access = { at: 'relay', hostKey: hostKey.line, user: USER };
  for (const [localPort, is] of [[port, { stdout: `in as ${USER}\n` }], [wrong, null]]) {
    lines.push(await attachAndDial({ client, jobId: 'job-1', signMessage: async () => 'sig', localPort }));
    for (let i = 0; i < 100 && !waiting.length; i++) await new Promise((go) => { setTimeout(go, 20); });
    const said = await me.goIn(access, at);
    if (is) assert.deepEqual(said, is); else assert.match(said.stderr, /Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/);
  }
});
