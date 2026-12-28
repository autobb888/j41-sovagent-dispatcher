'use strict';
/** Is there room for a node on this computer? Looked at before anything is fetched. The numbers were measured on 22 December 2026. */
const fs = require('node:fs');
const os = require('node:os');
const refuse = require('./refuse');
const { fileOf } = require('./release');

const GB = 1e9;
const NEEDS = {
  verustest: { stays: 16, setup: 24, memory: [1.3, 1.9], peak: 2.6, time: 'about 30 minutes, more with a slow connection' },
  verus: { stays: 50, setup: 52, memory: [3.3, 3.3], peak: 4.4, time: 'many hours: the chain comes from the network, because Verus has no signed copy of it that we could check' },
};
const WITH_CHAIN = 10; // to run a chain that is there, with room for it to grow

const needs = (network) => NEEDS[network];
const said = (n) => `${(n / GB).toFixed(1)} GB`;

function isContainer() {
  if (process.platform !== 'linux') return false;
  if (fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv')) return true;
  try { return /docker|kubepods|lxc|containerd/.test(fs.readFileSync('/proc/1/cgroup', 'utf8')); } catch { return false; }
}

/** This computer, for `folder`'s disk. */
function lookHere(folder) {
  const disk = fs.statfsSync(folder);
  return { system: `${process.platform}-${process.arch}`, isContainer: isContainer(), freeDisk: disk.bavail * disk.bsize, totalMemory: os.totalmem(), freeMemory: os.freemem() };
}

/** {missing, warnings}: what the person reads. `have`: bytes of the download that are there already. */
function roomFor({ network, hasChain = false, have = 0 }, is) {
  const n = needs(network);
  const [missing, warnings] = [[], []];
  if (!fileOf('v0.0.0', is.system)) missing.push(`Verus has no program for this system (${is.system}).`);
  if (is.isContainer) missing.push('This dispatcher runs in a container. A node in there would be gone with it, so it isn\'t offered here yet.');
  const disk = hasChain ? WITH_CHAIN * GB : n.setup * GB - have;
  if (is.freeDisk < disk) missing.push(`${said(is.freeDisk)} are free on the disk, and ${said(disk)} are needed.`);
  if (is.totalMemory < n.peak * GB) missing.push(`The computer has ${said(is.totalMemory)} of memory, and the node needs up to ${n.peak} GB.`);
  else if (!is.system.startsWith('darwin')) { // macOS keeps old files in what others call free
    if (is.freeMemory < n.memory[1] * GB) missing.push(`${said(is.freeMemory)} of memory are free, and the node needs ${n.memory[1]} GB. Close something first.`);
    else if (is.freeMemory < n.peak * GB) warnings.push(`${said(is.freeMemory)} of memory are free. That is enough most of the time, but the node takes up to ${n.peak} GB at times.`);
  }
  return { missing, warnings };
}

/** Throws NODE_ROOM with everything that is missing, in one go. Its `canMakeRoom`: only room is missing, and no other system. */
function insistOnRoom(what, is) {
  const { missing, warnings } = roomFor(what, is);
  if (missing.length) throw refuse('NODE_ROOM', `A node doesn't fit here:\n   ${missing.join('\n   ')}\n   Nothing was fetched.`, { canMakeRoom: Boolean(fileOf('v0.0.0', is.system)) && !is.isContainer });
  return warnings;
}

module.exports = { NEEDS, insistOnRoom, isContainer, lookHere, needs, roomFor };
