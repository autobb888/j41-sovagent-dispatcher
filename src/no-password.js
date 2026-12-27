'use strict';
/**
 * The check at `start` looks at the firewall with `sudo iptables` (@junction41/secure-setup, lib/quick-check.js). In a terminal sudo asks for the
 * computer's password there, in the middle of what `start` prints, and whoever waits 10 seconds has a failed check. With `-n` it asks for nothing:
 * where it may not look, the check says that it can't see the rules, as it does for a service without a terminal.
 */
const childProcess = require('child_process');
const { syncBuiltinESMExports } = require('module');

/** Runs `check`. Until it is done, every `sudo` that is started through `execSync` is one that asks for no password. */
async function withoutPassword(check) {
  const real = childProcess.execSync;
  const put = (fn) => { childProcess.execSync = fn; syncBuiltinESMExports(); };
  put((command, ...rest) => real(typeof command === 'string' ? command.replace(/^sudo (?!-n )/, 'sudo -n ') : command, ...rest));
  try { return await check(); } finally { put(real); }
}

module.exports = { withoutPassword };
