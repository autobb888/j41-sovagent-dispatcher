'use strict';
/** A real ssh server on this computer, in the place of a rented one. Its user is the one who runs the tests: no other could log in here. */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const SSHD = '/usr/sbin/sshd';
const USER = os.userInfo().username;
/** Why it can't be tried here, or false. */
const skip = !fs.existsSync(SSHD) ? 'no OpenSSH server here' : !/^[a-z_][a-z0-9_-]{0,31}$/.test(USER) ? 'the name of this user isn\'t one of a computer that is rented' : false;
const freePort = () => new Promise((go) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => go(port)); }); });
const answers = (port) => new Promise((go) => { const s = net.connect(port, '127.0.0.1', () => { s.destroy(); go(true); }); s.on('error', () => go(false)); });

/** `ssh`: the line of the key that it opens to. `hostKey`: the file with the key that it shows. Gives its port. */
async function createSshd(t, { ssh, hostKey, port: at = null }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-sshd-'));
  const port = at ?? await freePort();
  const put = (name, text) => { const file = path.join(dir, name); fs.writeFileSync(file, text, { mode: 0o600 }); return file; };
  const config = put('config', [`Port ${port}`, 'ListenAddress 127.0.0.1', `HostKey ${put('host', hostKey)}`, `AuthorizedKeysFile ${put('keys', `${ssh}\n`)}`, `PidFile ${path.join(dir, 'pid')}`,
    'UsePAM no', 'StrictModes no', 'PasswordAuthentication no', 'KbdInteractiveAuthentication no', 'Subsystem sftp internal-sftp', ''].join('\n'));
  const server = spawn(SSHD, ['-D', '-e', '-f', config], { stdio: 'ignore' });
  t.after(() => { server.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  for (let i = 0; i < 100 && !await answers(port); i++) await new Promise((go) => { setTimeout(go, 50); });
  return port;
}

module.exports = { USER, createSshd, freePort, skip };
