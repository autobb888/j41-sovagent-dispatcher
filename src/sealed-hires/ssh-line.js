'use strict';
/**
 * One command for `ssh` that stays the same for the whole rental. The relay opens another port for each connection, so a command with a port in it is good for one time only. So the
 * buyer's folder has a file for `ssh -F` too, and what stands in it asks for the place of now whenever somebody connects: also for scp, sftp, rsync and an editor.
 *
 * The relay lets one connection at a time through to a computer. With this file the first one is shared: as long as it is open, every further ssh and scp goes through it.
 */
const net = require('node:net');
const path = require('node:path');
const { HireError } = require('./errors');

const CONFIG = 'config';
/** What the system takes as the name of a socket, on a Mac too, less what ssh puts behind it while it makes one. */
const SOCKET_MAX = 103 - 17;
const AGAIN_MS = 3000;
/** The seller's program is back within seconds after somebody left, and within about a minute after a restart. */
const AWAY_MS = 75_000;
/** Somebody else has the one place, or the last one hasn't gone yet. */
const TAKEN_MS = 15_000;
/** The seller's program hangs up within seconds where the computer itself doesn't answer. So it is that program, or the way to it, that is gone without a word. */
const SILENT_MS = 20_000;

/** Junction41 or the relay doesn't answer just now, which passes. */
const isMomentary = (e) => e.code === 'WAY_IN_AWAY' || [0, 408, 429].includes(e.statusCode) || e.statusCode >= 500 || e.cause !== undefined;
const shell = (word) => `'${word.replaceAll('\'', '\'\\\'\'')}'`;
/** A % would name something of ssh's own. */
const forSsh = (text) => text.replaceAll('%', '%%');

/** Where the one connection is shared, or null where no name for that is short enough, or this system's ssh can't. */
function shareAt(folder, name) {
  const at = path.join(folder, name);
  return process.platform !== 'win32' && Buffer.byteLength(at) <= SOCKET_MAX && !/["\\\r\n]|\$\{/.test(at) ? at : null;
}

/**
 * The file for `ssh -F`, and the command with it. Everything that the SDK's command says stands in it, with the whole paths.
 * @param {object} o
 * @param {{command: string, keyFile: object, hostFile: object, host: string, port: number, user: string}} o.files - sshFiles of the SDK
 * @param {string} o.folder - where the files lie
 * @param {string[]} o.ask - the command that joins ssh with the computer where it is now. Empty: it has an address of its own, that stays
 * @param {string} [o.shareIn] - a folder for what the connections share
 */
function sshConfig({ files, folder, ask, shareIn }) {
  if (/["\\\r\n]|\$\{/.test(folder)) throw new HireError('WAY_IN_FOLDER');
  const { command, keyFile, hostFile, host, port, user } = files;
  const name = keyFile.name.replace(/\.key$/, '');
  const isHere = new Set([keyFile.name, hostFile.name]);
  const share = ask.length && shareIn ? shareAt(shareIn, name) : null;
  const lines = [
    `User ${user}`,
    ...[...command.matchAll(/ -o (\w+)=(\S+)/g)].map(([, what, value]) => `${what} ${isHere.has(value) ? `"${forSsh(path.join(folder, value))}"` : value}`),
    ...(ask.length ? [`ProxyCommand ${forSsh(ask.map(shell).join(' '))}`] : [`HostName ${host}`, `Port ${port}`]),
    // Something that works for long without a word isn't idle: the relay closes a line on which nothing goes for half an hour.
    ...(ask.length ? ['ServerAliveInterval 60'] : []),
    ...(share ? ['ControlMaster auto', `ControlPath "${forSsh(share)}"`, 'ControlPersist no'] : []),
  ];
  const file = path.join(folder, CONFIG);
  return {
    name, file, shareIn: share && shareIn, command: `ssh -F ${shell(file)} ${name}`, copy: `scp -F ${shell(file)}`,
    text: `# The way into a computer that you rent. It is for ssh, scp, sftp and editors, and is written again by: j41-dispatcher rental-access\nHost ${name}\n${lines.map((line) => `  ${line}\n`).join('')}`,
  };
}

/**
 * Joins `ssh` (input, output) with the computer. Ends when the connection does, and throws where there is none.
 *
 * ssh says its first line at once, and the relay knows by it that a buyer comes. Until the computer answers nothing is lost by a new try: the relay hangs up on whoever comes while
 * somebody is in, and on a port that has just been closed. So that line is kept and said again at the next place.
 * @param {object} o
 * @param {() => Promise<{host: string, port: number}|null>} o.place - where it is now, or null while the seller's program isn't there
 * @param {import('node:stream').Readable} o.input - what ssh says
 * @param {import('node:stream').Writable} o.output - what ssh hears
 * @param {() => boolean} [o.isShared] - does the file have a place that the connections share? Then who finds one open can go through it
 */
async function joinSsh({ place, input, output, isShared = () => false, connect = net.connect, sleep = (ms) => new Promise((go) => { setTimeout(go, ms); }), now = () => performance.now(), silentMs = SILENT_MS }) {
  const first = await new Promise((go, no) => {
    const left = () => no(new HireError('WAY_IN_LEFT'));
    if (input.isTTY) { left(); return; }
    input.once('data', (said) => { input.pause(); go(said); });
    input.once('end', left);
  });
  let socket;
  for (const side of [input, output]) side.on('error', () => socket?.destroy()); // ssh has gone
  const since = now();
  let takenSince = null;
  let away = new HireError('WAY_IN_AWAY');
  for (;;) {
    const at = await place().catch((e) => {
      if (!isMomentary(e)) throw e;
      away = e;
      return null;
    });
    if (at) {
      if (await join(at)) return;
      takenSince ??= now();
      if (now() - takenSince >= TAKEN_MS) throw new HireError(isShared() ? 'WAY_IN_SHARED' : 'WAY_IN_TAKEN');
    } else if (now() - since >= AWAY_MS) throw away;
    await sleep(AGAIN_MS);
  }

  /** false: it ended before the computer said anything. */
  function join({ host, port }) {
    return new Promise((go, no) => {
      let isIn = false;
      socket = connect({ host, port, keepAlive: true, keepAliveInitialDelay: 15_000, noDelay: true, timeout: silentMs }, () => socket.write(first));
      socket.on('timeout', () => { no(new HireError('WAY_IN_SILENT')); socket.destroy(); });
      socket.on('error', () => {});
      socket.once('data', (said) => {
        isIn = true;
        socket.setTimeout(0);
        output.write(said);
        socket.pipe(output, { end: false });
        input.pipe(socket);
      });
      socket.on('close', () => { if (isIn) output.write('', () => go(true)); else go(false); }); // ssh has all of it then
    });
  }
}

module.exports = { joinSsh, sshConfig };
