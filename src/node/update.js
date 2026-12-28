'use strict';
/**
 * A newer release of Verus: looked for every 6 hours, fetched and checked by itself, and installed when the person says so. In December 2026
 * there were four urgent ones in 18 days, and a node that misses one can end up on a branch of its own.
 */
const fs = require('node:fs');
const path = require('node:path');
const { getRelease } = require('./get');
const refuse = require('./refuse');
const release = require('./release');
const settings = require('./settings');
const { untilReady } = require('./setup');
const { RELEASES } = require('./signers');

const LOOK_MS = 6 * 60 * 60_000;
const FIRST_MS = 60_000;
const ANSWERS_MS = 30 * 60_000; // a release that breaks down is known sooner; a slow disk takes its time

const binOf = (root, version) => path.join(root, 'bin', version);
const isHere = (root, version) => fs.existsSync(path.join(binOf(root, version), release.DAEMON));

/** Looks for a newer one, and has it beside the old one afterwards, checked. Returns its version, or null. */
async function findUpdate(d, { file = null, sha256 = null } = {}) {
  const { root } = d;
  const note = settings.readNote(root);
  if (!note?.version) throw refuse('NODE_NOT_SET_UP', 'There is no Verus node here. j41-dispatcher node setup');
  const version = file ? null : await release.newest(`${(d.from ?? require('./get').FROM).github}/releases/latest`);
  if (!file) {
    if (!release.isNewer(version, note.version)) return null;
    if (note.next?.version === version && isHere(root, version)) return version;
  }
  const got = await getRelease({ ...d, signer: d.signers?.release ?? RELEASES, ask: d.askVerus, version, file, sha256, installed: note.height ?? 0, inUse: note.version });
  settings.writeNote(root, { next: { version: got.version, height: got.height } });
  return got.version;
}

/** Removes the version before, once the new one is ready. */
function forgetPrevious(root) {
  const note = settings.readNote(root);
  if (!note?.previous) return;
  if (note.previous !== note.version) fs.rmSync(binOf(root, note.previous), { recursive: true, force: true });
  settings.writeNote(root, { previous: null });
}

/**
 * Installs what `findUpdate` got: the node is off for about a minute. The old version stays until the new one is ready. If the new one doesn't
 * answer at all, the old one runs again.
 */
async function installUpdate(d, { node, answersMs = ANSWERS_MS }) {
  const { root, say } = d;
  const note = settings.readNote(root);
  const { next } = note;
  if (!next || !isHere(root, next.version)) throw refuse('NODE_NO_UPDATE', 'There is no newer version of Verus to install.');
  const wasOn = note.isWanted;
  if (wasOn) await node.stop();
  settings.writeNote(root, { version: next.version, height: next.height ?? note.height, previous: note.version, next: null });
  if (!wasOn) return node.look();
  await node.start();
  const s = await untilReady(node, { ms: answersMs, say, everyMs: d.everyMs, isEnough: (is) => is.isUp || ['NODE_OTHER_BRANCH', 'NODE_WRONG_CHAIN'].includes(is.code) });
  if (s.height !== null) {
    if (s.isReady) forgetPrevious(root);
    return s;
  }
  await node.stop();
  settings.writeNote(root, { version: note.version, height: note.height, previous: null, next: null });
  await node.start();
  throw refuse('NODE_UPDATE_FAILED', `Verus ${next.version} didn't start here, so ${note.version} runs again. ${s.line}`);
}

/** In the running dispatcher. Returns what ends it. */
function watchUpdates(d, { firstMs = FIRST_MS, everyMs = LOOK_MS } = {}) {
  let timer = null;
  let isOver = false;
  let said = null;
  const round = async () => {
    let letGo = null;
    try {
      const isSetUp = settings.readNote(d.root)?.isSetUp;
      if (isSetUp) letGo = await settings.hold(d.root);
      const version = isSetUp ? await findUpdate({ ...d, say: () => {} }) : null;
      if (version && version !== said) { said = version; d.say(`Verus ${version} is here, checked, and waits for your yes: j41-dispatcher node update`); }
    } catch (e) { d.say(`Looking for a newer version of Verus failed: ${e.message}`); } finally { letGo?.(); }
    if (isOver) return;
    timer = setTimeout(round, everyMs);
    timer.unref();
  };
  timer = setTimeout(round, firstMs);
  timer.unref();
  return () => { isOver = true; clearTimeout(timer); };
}

module.exports = { findUpdate, forgetPrevious, installUpdate, watchUpdates };
