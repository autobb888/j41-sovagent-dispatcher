'use strict';
/**
 * Free ports for the programs that a test starts. A port is one test's until its process ends, in every run on this computer: a file named after it is made
 * first, and only one can make it. The range is below the ports that the system gives to outgoing connections, or one of those has it by the time that the
 * program opens it. A file that is an hour old was left by a run that was killed.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

// Not in os.tmpdir(): a run with a TMPDIR of its own would see nobody else's.
const PORTS = path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'j41-wiring-ports');
const [LOW, HIGH] = [20000, 32000];
const mine = new Set();

const isFree = (port) => new Promise((r) => { const s = net.createServer(); s.once('error', () => r(false)); s.listen(port, '0.0.0.0', () => s.close(() => r(true))); });

async function freePort() {
  fs.mkdirSync(PORTS, { recursive: true });
  for (let i = 0; i < 2000; i += 1) {
    const port = LOW + crypto.randomInt(HIGH - LOW);
    const file = path.join(PORTS, String(port));
    try { if (Date.now() - fs.statSync(file).mtimeMs > 3_600_000) fs.rmSync(file, { force: true }); } catch { /* not taken */ }
    try { fs.writeFileSync(file, String(process.pid), { flag: 'wx' }); } catch { continue; }
    mine.add(port);
    if (await isFree(port)) return port; // one in use by something else stays marked: nobody asks for it again
  }
  throw new Error('no free port for a test');
}

async function freePorts(count) {
  const ports = [];
  while (ports.length < count) ports.push(await freePort());
  return ports;
}

const releasePorts = (ports) => { for (const p of ports) { mine.delete(p); fs.rmSync(path.join(PORTS, String(p)), { force: true }); } };
process.on('exit', () => releasePorts([...mine]));

module.exports = { freePort, freePorts, releasePorts, PORTS };
