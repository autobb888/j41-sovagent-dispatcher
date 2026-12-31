'use strict';
/**
 * The keys of a rented computer. The buyer's stands in their order, and only its public half ever comes here. The computer's own, its host key, is made
 * anew for each hire: by it the buyer's `ssh` knows that it reached this computer and no other. One that came with an image would be known to whoever has that image.
 */
const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const { sshKeyBytes, sshLine } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');

const HOST_KEY = '/etc/ssh/ssh_host_ed25519_key';

const sshBuf = (buf) => {
  const b = Buffer.from(buf);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(b.length);
  return Buffer.concat([size, b]);
};

/** A new pair: the file as ssh-keygen writes one without a passphrase, and the public half as a `line`. */
function newSshKey(comment) {
  const pair = crypto.generateKeyPairSync('ed25519');
  const pub = pair.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  const seed = pair.privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32);
  const type = Buffer.from('ssh-ed25519');
  const check = crypto.randomBytes(4);
  const inner = Buffer.concat([check, check, sshBuf(type), sshBuf(pub), sshBuf(Buffer.concat([seed, pub])), sshBuf(comment)]);
  const filler = Uint8Array.from({ length: (8 - (inner.length % 8)) % 8 }, (_, i) => i + 1);
  const body = Buffer.concat([
    Buffer.from('openssh-key-v1\0'), sshBuf('none'), sshBuf('none'), sshBuf(''), Buffer.from([0, 0, 0, 1]),
    sshBuf(Buffer.concat([sshBuf(type), sshBuf(pub)])), sshBuf(Buffer.concat([inner, filler])),
  ]).toString('base64');
  return { line: sshLine(new Uint8Array(pub)), privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${body.match(/.{1,70}/g).join('\n')}\n-----END OPENSSH PRIVATE KEY-----\n` };
}

/** What a file with a public key says, as a line without its comment; null where it isn't exactly one key of this sort. */
function lineIn(text) {
  const [, line] = /^(ssh-ed25519 [A-Za-z0-9+/]{68})(?: [^\r\n]*)?\n?$/.exec(String(text ?? '')) ?? [];
  return line && sshKeyBytes(line) ? line : null;
}

/** The buyer's key as it goes into a list of keys or a start script: made anew from its bytes, never the text that came. Throws where that isn't one key. */
const lineOf = (theirs) => sshLine(sshKeyBytes(theirs));

function noHostKey(why) {
  return Object.assign(new Error(`COMPUTER_NO_HOST_KEY: the computer's own key can't be read (${why}), so the buyer couldn't tell it from another one. It isn't given to them`), { code: 'COMPUTER_NO_HOST_KEY' });
}

/** The key by which a computer elsewhere answers, asked at its own address; null while it doesn't. */
function askHostKey({ host, port }, { execFile: run = execFile } = {}) {
  if (!/^[A-Za-z0-9][A-Za-z0-9.:-]{0,252}$/.test(String(host)) || !Number.isInteger(Number(port))) return Promise.resolve(null);
  return new Promise((resolve) => {
    run('ssh-keyscan', ['-T', '5', '-t', 'ed25519', '-p', String(port), host], { timeout: 10_000 }, (error, out) => {
      if (error?.code === 'ENOENT') console.warn('[Compute] ssh-keyscan isn\'t on this computer, so nobody can ask a rented one for its key. It comes with OpenSSH.');
      const line = String(out ?? '').split('\n').find((l) => l && !l.startsWith('#'));
      resolve(lineIn(line?.slice(line.indexOf(' ') + 1)));
    });
  });
}

module.exports = { HOST_KEY, askHostKey, lineIn, lineOf, newSshKey, noHostKey };
