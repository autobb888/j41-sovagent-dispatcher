'use strict';
/**
 * Who signs changes: `signing full` gives the keys to the Verus node of this dispatcher, `signing light` takes them back. The same command goes on
 * wherever it was cut off, and at every moment one of the two signs with a key, or nobody (mode.js).
 *
 * To the node: each key goes in with its mark "moving", and our own code signs on meanwhile. The node looks back at the chain once, and shows for each key
 * that it can sign (into-node.js). Then nothing may be open and no dispatcher may run; the setting says "full", and each mark after it. None of that needs
 * our own signing code, which goes at the end.
 *
 * Back: our own code is fetched before anything is changed. The node stops, its wallet is put aside, and no other file of the node may have a key
 * (node-wallet-files.js). Then each mark says "light", and the setting after them.
 */
const fs = require('node:fs');
const path = require('node:path');
const { guestIn, isDone, readNote } = require('../hosting/guest');
const { readKeysFile } = require('../keys-file');
const refuse = require('../node/refuse');
const { needs } = require('../node/room');
const { untrusted } = require('../untrusted');
const { addressOfName } = require('../verus-primitives');
const { findNames, lookBack, prove, putIn } = require('./into-node');
const { FOLDER } = require('./light-package');
const { readMark, writeMark } = require('./marks');
const { filesWithKey, oldWallets, setAside } = require('./node-wallet-files');
const { maybeNames } = require('../new-name');
const { NOT } = require('./not-with-node');
const { openWork } = require('./open-work');

const STOP = 'j41-dispatcher ctl shutdown';
/** Of a passphrase, where the node signs. */
const NODE_COPY = 'Your Verus node keeps its copy of the keys readable for every program of your user. Your passphrase protects keys.json, but not that copy. Use an encrypted disk.';
const count = (n) => `${n} ${n === 1 ? 'sovagent' : 'sovagents'}`;
const keys = (n) => (n === 1 ? '1 key is' : `${n} keys are`);
const namesOf = (all) => all.map((s) => s.id).join(', ');

/** Every sovagent here that has a key, with what a move has to know of it. `maybe`: where its VerusID is, if only the first part of its name is noted here. */
function sovagentsOf({ door, agentsDir, network }) {
  return door.list().map((id) => ({ facts: door.facts(id), dir: path.join(agentsDir, id) })).filter(({ facts }) => facts.hasKey).map(({ facts, dir }) => {
    const iAddress = facts.iAddress ?? addressOfName(facts.identity ?? facts.registeringAs, network);
    const maybe = !iAddress && facts.pendingName ? maybeNames(facts.pendingName, facts.kind).map((name) => addressOfName(name, network)) : [];
    let owner = null;
    if (guestIn(dir)) { try { owner = readNote(dir)?.ownerName; } catch { /* its note is broken */ } owner = untrusted(owner ?? 'somebody else', 100); }
    return { id: facts.id, dir, address: facts.address, pubkey: facts.pubkey, iAddress, maybe, addresses: [facts.address, iAddress].filter(Boolean), mark: readMark(dir), owner, isDone: isDone(dir) };
  });
}

/** The environment goes before the setting that is written here. */
function whileSettingCounts() {
  const { J41_SIGNING_MODE: said } = process.env;
  if (said) throw refuse('SIGNING_ENV', `J41_SIGNING_MODE says "${said}", and that goes before what this command writes. Take it out of the environment and call the same command again. Nothing was changed.`);
}

const WHERE = { payment: (id) => (id ? `j41-dispatcher wallet show ${id}` : 'j41-dispatcher wallet list'), refund: () => 'j41-dispatcher refunds list' };
/** Throws while something that was sent isn't through. */
async function whileNothingIsOpen(all, chain, d) {
  const open = await openWork({ dir: d.dir, sovagents: all, network: d.network }, chain);
  if (!open.length) return;
  const lines = open.map(({ what, id, name }) => {
    const [whose, which] = [id ? ` of ${id}` : '', untrusted(name, 80)];
    if (what === 'write') return `Something${whose} isn't in a block yet (${which}). That takes a few minutes.`;
    return `${what === 'payment' ? `A payment${whose} is on its way (${which})` : `A refund${whose} is being sent, or may have been (${which})`}. It has to be through first: ${WHERE[what](id)}`;
  });
  const isStuck = !d.light.has() && open.some((x) => x.what !== 'write');
  lines.push(isStuck ? 'What our own code began it also brings to its end, and it isn\'t here any more. So call these two first: j41-dispatcher signing light, and j41-dispatcher start. Once it is through, stop the dispatcher and call this once more.'
    : 'Then call the same command again.');
  throw refuse('SIGNING_OPEN', lines.join('\n   '));
}

const runsNow = (message) => refuse('SIGNING_RUNS', `${message} Stop it, then call this once more: ${STOP}`);
const whileItRests = async (d, message) => { if (await d.runs()) throw runsNow(message); };

// ── to the node ──

/** What a node of its own costs, where there is none yet. Throws where it doesn't fit. */
function costs(d) {
  if (d.hasNode()) return [];
  const { stays, setup, time } = needs(d.network);
  return [`  · The node is set up first: ${time}. It needs ${setup} GB free on the disk now and ${stays} GB for good.`, ...d.room().map((w) => `  ⚠️  ${w}`)];
}

function guestLines(all) {
  const guests = all.filter((s) => s.owner);
  if (!guests.length) return [];
  return [
    ...guests.map((s) => (s.isDone ? `  · ${s.id} was run here for ${s.owner}, and that is over: its key doesn't go along.` : `  · ${s.id} is run here for ${s.owner}: its key goes along.`)),
    '  · A key that is in the node\'s wallet stays there until the wallet is made anew, also when a hosting ends (signing light, then signing full).',
  ];
}

/** What becomes of the hires that are open. Without our own code nothing signs until the node does, so after an update the way back comes first. */
const openHires = (d) => (d.light.has() ? ['  · Hires that are open go on. Your dispatcher has to stop for a moment at the end.'] : [
  '  ⚠️  Until it\'s done your dispatcher can\'t start, because our own signing code isn\'t here.',
  '    Hires that are open wait that long, and their time runs on.',
  '    Do you have some? Then say no here, and call these: j41-dispatcher signing light, then j41-dispatcher start',
  '    And signing full while that runs.',
]);

const toNodeText = (all, d, isNew) => {
  const goes = all.filter((s) => !s.isDone);
  return `
Your Verus node will sign for ${goes.length ? `${count(goes.length)}: ${namesOf(goes)}` : 'your sovagents. None here has a key yet'}.

${[
    ...costs(d),
    '  · Their keys go into the node\'s wallet. keys.json keeps them too, so you can always go back: j41-dispatcher signing light',
    ...guestLines(all),
    '  · The node keeps its copy readable for every program of your user. Verus has switched the locking of wallets off.',
    ...(d.isEncrypted() ? ['    Your passphrase then protects keys.json, but not that copy. Use an encrypted disk.'] : []),
    '  · Private payments are off until they can go through the node safely.',
    '  · A copy of this folder on another computer must not run at the same time.',
    ...(isNew && goes.length ? openHires(d) : []),
    '  · Our own signing code is deleted from this computer then. signing light fetches it again.',
  ].join('\n')}
`;
};

/** What the node knows of transactions. */
const chainOf = (node) => ({
  height: () => node.call('getblockcount', []),
  confirmations: async (txid) => Number((await node.call('getrawtransaction', [txid, 1]))?.confirmations) || 0,
  leaving: async (addresses) => (await node.call('getaddressmempool', [{ addresses }])).filter((x) => x.spending === true || x.satoshis < 0),
});

/**
 * `signing full`. Returns the exit code, or throws what stopped it: everything done so far stays done.
 * @param {object} d - this computer (commands.js, movingParts)
 */
async function signFull(d, { isYes = false } = {}) {
  const { say, node } = d;
  if (d.isLocal()) throw refuse(NOT.local.code, NOT.local.message);
  whileSettingCounts();
  const all = sovagentsOf(d);
  const goes = all.filter((s) => !s.isDone);
  const isNew = d.door.state().mode !== 'full';
  if (!goes.length && !isNew) { say('Your Verus node signs here. No sovagent has a key yet that it could sign with.'); return 0; }
  if (!goes.length || goes.some((s) => ['light', 'broken'].includes(s.mark.state))) {
    say(toNodeText(all, d, isNew));
    if (!isYes && await d.ask('Go on? (y/N) ') !== true) return 1;
  } else if (isNew) say('Going on with the move to your Verus node.');
  if (!goes.length) { // as in the first command that makes a key: nobody waits for the node
    await d.choose({ isFull: true, isYes: true });
    d.light.drop();
    return 0;
  }
  await d.unlock();

  await d.nodeForMoney();
  say('✓ The node is ready');
  const its = { root: d.root, node, say };
  await findNames(goes, node);
  await putIn(goes, its);
  say(`✓ ${keys(goes.length)} in the node`);
  const from = await lookBack(goes, its);
  if (from !== null) say(`✓ The node has looked at the chain from block ${from} on`);
  await prove(goes, its);
  say(`✓ The node signs for ${goes.length === 1 ? goes[0].id : `all ${goes.length}`}`);

  if (isNew) {
    const rests = () => whileItRests(d, 'Your dispatcher runs and still signs the old way.');
    await rests();
    await whileNothingIsOpen(all, chainOf(node), d);
    await rests(); // the look at the chain took a moment
    d.save('full');
  }
  // After the setting: cut off in between, nobody signs. And our own code goes last: until each mark is there it may still be needed for the way back.
  const isChanged = isNew || goes.some((s) => s.mark.state !== 'full');
  for (const s of goes) if (readMark(s.dir).state !== 'full') writeMark(s.dir, { state: 'full', isGiven: true });
  d.light.drop();
  say(isChanged ? `\n✅ Your Verus node signs now. Start again: j41-dispatcher start` : '\n✅ Your Verus node has every key, and signs.');
  return 0;
}

// ── back ──

const toLightText = (n, isInNode) => `
Our own code will sign for ${count(n)}. Nobody outside has reviewed it, and for what is on the chain you rely on Junction41's word.

  · It isn't part of the dispatcher. One small file is fetched from npm, checked, and kept in ${FOLDER}
  · The dispatcher never fetches it by itself. That keeps this program from using it, and no more: whoever has a shell
    on this computer, a person or an AI, can read keys.json and sign with a program of their own.
${isInNode ? '  · The node stops, and its wallet file with your keys is put aside. Hires that are open go on afterwards.\n' : ''}`;

/** The node stops, its wallet is put aside, and nothing else of it has a key. */
async function takeOut(all, d) {
  await d.stopNode();
  const dir = setAside(d.root);
  if (dir) d.say(`✓ The node has stopped, and its wallet is put aside: ${dir}`);
  const found = filesWithKey(d.root, all.map((s) => ({ id: s.id, wif: readKeysFile(path.join(s.dir, 'keys.json')).wif })));
  if (found.length) throw refuse('NODE_KEEPS_KEY', `A file of the node still has a key in it: ${found.map((f) => `${f.file} (${f.id})`).join(', ')}. While it is there our own code doesn't sign. Delete it, and call the same command again.`);
}

/** `signing light`. As signFull. */
async function signLight(d, { isYes = false } = {}) {
  const { say } = d;
  whileSettingCounts();
  const all = sovagentsOf(d);
  const { mode, isChosen } = d.door.state();
  if (!all.length) { await d.choose({ isLight: true }); return 0; } // as `--light`
  const isFull = mode === 'full';
  const isInNode = isFull || all.some((s) => s.mark.isGiven || s.mark.state !== 'light');
  if (!isInNode && d.light.has()) {
    if (!isChosen) d.save('light');
    say('Our own code signs here, and it is there. Nothing had to be changed.');
    for (const dir of oldWallets(d.root)) say(`The node's old wallet is still in ${dir}. It holds your keys, readable. Delete that folder if you don't need it.`);
    return 0;
  }
  const rests = () => whileItRests(d, 'Your dispatcher runs and signs with the node.');
  if (isFull) await rests();
  say(toLightText(all.filter((s) => !s.isDone).length, isInNode));
  if (!isYes && await d.ask('Go on? (y/N) ') !== true) return 1;
  await d.light.fetch();
  say('✓ Our own signing code is here');
  const back = async () => {
    if (isInNode) {
      await takeOut(all, d);
      for (const s of all) writeMark(s.dir, { state: 'light', isGiven: false });
    }
    d.save('light'); // after the marks: cut off in between, nobody signs
  };
  if (isInNode) await d.unlock();
  if (isFull) {
    // One that starts in the middle of this would wait for a node that doesn't come back, and couldn't sign for anybody. It looks for this, and `rests` for it.
    const letGo = await d.holdStart();
    if (!letGo) throw runsNow('Your dispatcher is starting just now.');
    try {
      await whileNothingIsOpen(all, await d.chainWithoutNode(chainOf(d.node)), d);
      await rests();
      await back();
    } finally { letGo(); }
  } else await back();
  say('\n✅ Our own code signs now. Start again: j41-dispatcher start');
  if (!isInNode) return 0;

  const old = oldWallets(d.root);
  if (old.length && !isYes && d.isTerminal && await d.ask('\nDelete the node\'s old wallet file too? It holds your keys, readable. keys.json has them as well. (y/N) ') === true) {
    for (const dir of old) fs.rmSync(dir, { recursive: true, force: true });
    say('✓ Deleted.');
  } else for (const dir of old) say(`The node's old wallet is in ${dir}. It holds your keys, readable. Delete that folder if you don't need it.`);
  if (d.hasNode()) say(`The node itself still takes ${needs(d.network).stays} GB, and light doesn't need it: ${d.root}`);
  return 0;
}

/** For each sovagent that can't sign, why and what to do, a line each. Those for which nothing is signed any more aren't counted. */
function whoCant(d) {
  const all = sovagentsOf(d).filter((s) => !s.isDone);
  const { mode } = d.door.state();
  const not = all.filter((s) => (mode === 'full' ? s.mark.state !== 'full' : mode === 'light' && !['light', 'moving'].includes(s.mark.state)));
  if (!not.length) return [];
  return [`${not.length} of ${count(all.length)}: nobody signs for ${namesOf(not)}, because ${mode === 'full' ? 'the node hasn\'t their key yet, or hasn\'t shown that it can sign with it' : 'it can\'t be read who does, or it says the node'}. `
    + `${mode === 'full' ? 'This goes on with it: j41-dispatcher signing full' : 'Say who it is: j41-dispatcher signing full (your node) or j41-dispatcher signing light (our own code)'}`];
}

module.exports = { chainOf, NODE_COPY, signFull, signLight, whoCant };
