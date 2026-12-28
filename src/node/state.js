'use strict';
/**
 * Is the node good for money? `judge` says it from facts, `compare` gets the one fact that the node can't say of itself: whether it follows the
 * same chain as everybody else. A node that missed an urgent release has peers, a young tip and nearly the right height, and is still on another
 * branch. So the block 10 below the tip is held against Junction41's and the second source's.
 */
const { CHAINS } = require('../chain-rpc');

const MIN = 60_000;
const TIP_MS = 20 * MIN;
const MOST_BEHIND = 5;
const SETTLED = 10;
const COMPARED_MS = 60 * MIN; // a good comparison counts that long if nobody can be asked
const DISK = { warn: 10e9, red: 2e9 };
const HASH = /^[0-9a-f]{64}$/;

const gb = (n) => `${(n / 1e9).toFixed(1)} GB`;
const START = 'j41-dispatcher node start';

/** [code, line, {isUp, isRed}] */
function verdict(f, now) {
  if (!f.info) {
    if (['NODE_NOT_OURS', 'NODE_LOGIN'].includes(f.fault?.code)) return [f.fault.code, f.fault.message, { isRed: true }];
    if (!f.isWanted) return ['NODE_STOPPED', `The node is stopped. ${START}`];
    if (f.service?.hasGivenUp) return ['NODE_GAVE_UP', `The node broke down three times within an hour, and stays off now. What it said last is in debug.log in its data folder. ${START}`, { isRed: true }];
    if (f.service?.isActive || f.fault?.code === 'NODE_STARTING') return ['NODE_STARTING', 'The node is starting. That takes about a minute.'];
    return ['NODE_OFF', `The node isn't running. ${START}`, { isRed: true }];
  }
  const { info, compared } = f;
  const chain = CHAINS[f.network];
  if (info.name !== chain.name || info.testnet !== chain.testnet || info.chainid !== chain.chainid) return ['NODE_WRONG_CHAIN', `The node is on another chain, not on ${chain.name}. Nothing is signed.`, { isRed: true }];
  if (f.missing?.length) return ['NODE_SETTINGS', `The node runs without settings that it needs (${f.missing.join(' ')}). j41-dispatcher node stop, then node start.`, { isRed: true }];
  if (compared?.isSame === false) return ['NODE_OTHER_BRANCH', `The node follows another chain than ${compared.by.join(' and ')}: its block ${compared.height} is a different one. Nothing is signed. Mostly it needs an update: j41-dispatcher node update`, { isRed: true }];
  const up = { isUp: true };
  if (!(info.connections > 0)) return ['NODE_NO_PEERS', 'The node knows no other node yet. Texts can be signed, money waits.', up];
  const behind = Math.max(info.longestchain || 0, compared?.theirHeight || 0) - info.blocks;
  if (!(now - info.tiptime * 1000 < TIP_MS) || !(behind <= MOST_BEHIND)) return ['NODE_SYNCING', `The node catches up${behind > 0 ? `: ${behind} blocks are missing` : ', its newest block is old'}. Texts can be signed, money waits.`, up];
  if (!compared?.isSame || now - compared.at > COMPARED_MS) return ['NODE_UNCOMPARED', 'Neither Junction41 nor the second source has said yet whether the node follows the right chain. Texts can be signed, money waits.', up];
  return ['NODE_READY', `The node is ready: block ${info.blocks}, ${info.connections} ${info.connections === 1 ? 'peer' : 'peers'}.`, { isUp: true, isReady: true }];
}

/** {code, line, isReady (money), isUp (texts), isRed, warnings, height, peers, version}. */
function judge(f, now = Date.now()) {
  const [code, line, is = {}] = verdict(f, now);
  const warnings = [];
  const isLow = f.freeBytes != null && f.freeBytes < DISK.warn;
  if (isLow) warnings.push(`Only ${gb(f.freeBytes)} are free where the node keeps the chain. It stops itself when the disk is full.`);
  return {
    code, line, isReady: is.isReady === true, isUp: is.isUp === true, isRed: is.isRed === true || (isLow && f.freeBytes < DISK.red), warnings,
    height: f.info?.blocks ?? null, peers: f.info?.connections ?? null, version: f.info?.VRSCversion ?? null, comparedWith: f.compared?.by ?? [],
  };
}

const settled = (v) => v.catch(() => null);

/**
 * {isSame, height, theirHeight, by}, or null where nobody answered. `isSame` is null where somebody said a height, but no block that we have too.
 * `by`: who agrees, or who doesn't. `hashAt(height)`: our own block. `junction41()`: the data of /v1/tx/info. `ask(method, params)`: the second source.
 */
async function compare({ blocks, hashAt, junction41, ask }) {
  const height = blocks - SETTLED;
  const [j41, theirs, theirBlocks] = await Promise.all([
    settled(junction41()),
    ask && height > 0 ? settled(ask('getblockhash', [height])) : null,
    ask ? settled(ask('getblockcount', [])) : null,
  ]);
  const seen = [];
  const at = j41?.settledBlock;
  if (Number.isInteger(at?.height) && HASH.test(at.hash) && at.height <= blocks) seen.push({ who: 'Junction41', height: at.height, hash: at.hash });
  if (HASH.test(theirs ?? '')) seen.push({ who: 'the second source', height, hash: theirs });
  const theirHeight = Math.max(0, ...[j41?.blockHeight, theirBlocks].filter(Number.isInteger));
  if (!seen.length) return theirHeight ? { isSame: null, height: null, theirHeight, by: [] } : null;
  for (const s of seen) s.isSame = await hashAt(s.height) === s.hash;
  const other = seen.filter((s) => !s.isSame);
  const by = other.length ? other : seen;
  return { isSame: !other.length, height: by[0].height, theirHeight, by: by.map((s) => s.who) };
}

module.exports = { judge, compare, COMPARED_MS };
