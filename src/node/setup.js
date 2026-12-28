'use strict';
/**
 * `node setup`: from nothing to a node that is ready. Each step looks first whether it is done, so the same command goes on wherever it was cut
 * off. Nothing of a download is unpacked or run before its hash and Verus' signature are checked (get.js, release.js).
 */
const fs = require('node:fs');
const path = require('node:path');
const { noteSetup } = require('./background');
const { createNode } = require('./index');
const { chainHave, getChain, getParams, getRelease } = require('./get');
const refuse = require('./refuse');
const { DAEMON } = require('./release');
const { insistOnRoom, lookHere, needs } = require('./room');
const service = require('./service');
const settings = require('./settings');
const { PARAMS, RELEASES, TESTNET_BOOTSTRAP } = require('./signers');
const files = require('../disk-files');

const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** What it costs, before the question. */
function costs(network, kind) {
  const n = needs(network);
  const memory = n.memory[0] === n.memory[1] ? n.memory[0] : `${n.memory[0]} to ${n.memory[1]}`;
  return [
    `A Verus node of your own, for ${network === 'verus' ? 'mainnet' : 'the test network'}. It gets Verus' own program, checks that Verus signed it, and runs it beside the dispatcher.`,
    '',
    `  On the disk      ${n.stays} GB for good, ${n.setup} GB free during the setup`,
    `  Memory           ${memory} GB, at times ${n.peak}`,
    `  Time             ${n.time}. It can be cut off and called again.`,
    kind === 'systemd'
      ? '  It keeps running after you log out, and starts with the computer. For that, services of yours stay on when you are logged out.'
      : '  It keeps running when the dispatcher ends. After a restart of the computer it comes back with the dispatcher.',
    '',
    '  It is for this dispatcher alone: a second one needs a folder and a node of its own.',
    '  If you have a Verus node already, name it under [chain] in config.toml. It is asked for facts only, and never signs here: its login would be worth every coin in its wallet.',
  ];
}

/** Services of the user end with their last login, unless the system was told otherwise. */
async function stayOn({ kind, svc = service }) {
  if (kind !== 'systemd' || await svc.lingers() !== false) return;
  try { await svc.makeLinger(); } catch { /* looked at below */ }
  if (await svc.lingers() === false) {
    throw refuse('NODE_LINGER', 'This computer ends your services when you log out, and the node with them. Only an administrator can change that here: sudo loginctl enable-linger "$USER". Then call the same command again. Nothing was fetched.');
  }
}

const SAY_MS = 30_000;

/** Waits until the node is ready, and says how it is when that changes, and every half minute. Returns the last state. */
async function untilReady(node, { ms, say, everyMs = 5000, isEnough = (s) => s.isReady }) {
  let said = { code: null, at: 0 };
  for (const end = Date.now() + ms; ;) {
    const s = await node.look();
    if (isEnough(s) || Date.now() >= end || ['NODE_GAVE_UP', 'NODE_WRONG_CHAIN', 'NODE_OTHER_BRANCH', 'NODE_OFF'].includes(s.code)) return s;
    if (s.code !== said.code || Date.now() - said.at >= SAY_MS) { said = { code: s.code, at: Date.now() }; say(`  ${s.line}`); }
    await wait(everyMs);
  }
}

/**
 * @param {object} d - {root, network, say, onProgress, signal, askVerus, askChain, junction41}, and for tests {from, signers, params, here, kind, node}
 * @param {object} o - {file, sha256}: a release given by hand. {isNewChain}: the chain anew, with the wallet kept
 */
async function allOf(d, { file = null, sha256 = null, isNewChain = false } = {}) {
  const { root, network, say, onProgress, signal } = d;
  const signers = { release: RELEASES, chain: TESTNET_BOOTSTRAP, ...d.signers };
  files.makeFolder(root);
  let note = settings.readNote(root) ?? {};
  const node = d.node ?? createNode(d);
  const isMoved = note.folder !== undefined && settings.isMoved(root, note);
  if (isMoved) { // its login, name and port belong to the folder that it was copied from. So does the service, which stays that one's
    note = settings.writeNote(root, { port: null, isWanted: false, isSetUp: false });
    settings.writeConf(root, network, settings.firstPort(root), { isNew: true });
  }
  if (isNewChain && note.hasChain) {
    await node.stop();
    note = settings.writeNote(root, { hasChain: false, isSetUp: false });
    if (network === 'verus') for (const f of ['blocks', 'chainstate']) fs.rmSync(path.join(settings.dataDir(root), f), { recursive: true, force: true });
  }
  for (const w of insistOnRoom({ network, hasChain: note.hasChain, have: chainHave(root) }, d.here ?? lookHere(root))) say(`  ⚠️  ${w}`);

  const kind = d.kind ?? await service.pickKind();
  await stayOn({ kind, svc: d.service });
  note = settings.writeNote(root, { network, service: kind });

  const isThere = note.version && fs.existsSync(path.join(root, 'bin', note.version, DAEMON));
  if (!isThere || file) {
    if (note.isWanted) await node.stop();
    const got = await getRelease({ ...d, signer: signers.release, ask: d.askVerus, file, sha256, installed: note.height ?? 0 });
    note = settings.writeNote(root, { version: got.version, height: got.height ?? note.height ?? 0, next: null });
  }
  await getParams({ ...d, dir: settings.paramsDir(root), params: d.params ?? PARAMS });
  if (!note.hasChain && network === 'verustest') await getChain({ ...d, signer: signers.chain, ask: d.askChain, onThere: () => { note = settings.writeNote(root, { hasChain: true }); } });
  signal?.throwIfAborted();
  onProgress(null);
  note = settings.writeNote(root, { isSetUp: true, hasChain: true });
  say('  Starting the node.');
  await node.start();
  // On mainnet the chain comes from the network now, for hours. Nobody waits for that at a terminal.
  return untilReady(node, { ms: 60 * 60_000, say, everyMs: d.everyMs, isEnough: network === 'verus' ? (s) => s.isUp : undefined });
}

/** As allOf, and other commands see how far it is. */
const setUp = (d, o) => noteSetup(d, (noted) => allOf(noted, o));

module.exports = { costs, setUp, stayOn, untilReady };
