'use strict';
/**
 * `j41-dispatcher keys move`: the keys of a sovagent's identity get their new names, in one transaction. The values stay as they
 * are, byte for byte (src/identity-update.js checks it before anything is signed), and so does everything that isn't ours.
 *
 * It only happens where Junction41 reads the new names: before that, the listing would be gone. The signed transaction is on the
 * disk before it leaves (keys-move.json in the sovagent's folder). So a run that was cut off is finished by the next one, which
 * sends the same transaction again. Two different ones can't both count: they spend the same output of the identity.
 */
const fs = require('node:fs');
const path = require('node:path');
const { Transaction, networks } = require('./verus-utxo-lib');
const { formOf, fullKeyName } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { MAX_IDENTITY_BYTES, moveToNewKeys } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { decodeIdentityScriptHex, identityInTx, openValue, verifyIdentityWrite, MULTIMAPREMOVE_KEY } = require('./identity-update');
const { newPlaceOf } = require('./key-names');

const WAIT_MS = 20 * 60 * 1000;
const LOOK_EVERY_MS = 15 * 1000;

const noteOf = (agentDir) => path.join(agentDir, 'keys-move.json');
function readNote(agentDir) {
  try { return JSON.parse(fs.readFileSync(noteOf(agentDir), 'utf8')); } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new Error(`${noteOf(agentDir)} can't be read (${e.message}). It says whether a move is on its way. Look at the identity, then delete the file.`);
  }
}
const dropNote = (agentDir) => fs.rmSync(noteOf(agentDir), { force: true });

/** The identity as Junction41 gives it, and `held`: what stands in the output itself, which is what a move is made from. */
async function readIdentity(client) {
  const raw = await client.getIdentityRaw();
  const data = (raw && raw.data) || raw;
  if (!data?.identity || !data.prevOutput?.txid) throw new Error('Junction41 gave no identity for it');
  return { data, held: decodeIdentityScriptHex(data.prevOutput.scriptHex).toJson(), at: data.prevOutput.txid };
}

/** The same content for the SDK: a value with a label as an object, or the label would keep the old name. Any other as its bytes. */
const forTheSdk = (cmm) => Object.fromEntries(Object.entries(cmm || {}).map(([key, values]) => [key, values.map((hex) => {
  const { value, dd } = openValue(hex);
  return dd ? value.toJson() : hex;
})]));

/** What a move does to this identity: { moves, both, kept, content, bytes, fee }, or null when nothing of it has an old name. */
function planMove(held, network) {
  const identity = { ...held, contentmultimap: forTheSdk(held.contentmultimap) };
  let moved;
  try { moved = moveToNewKeys({ identity, network }); } catch (e) {
    if (e.code === 'ALREADY_MOVED') return null;
    throw e;
  }
  const plan = { moves: [], both: [], kept: [], content: moved.contentmultimap, bytes: moved.bytes, fee: moved.fee };
  for (const address of Object.keys(identity.contentmultimap)) {
    if (address === MULTIMAPREMOVE_KEY) continue; // an instruction, and never written again
    const place = newPlaceOf(address, network);
    const name = fullKeyName(address, network) || address;
    if (place) {
      const to = fullKeyName(place.address, network);
      plan.moves.push([name, to]);
      if (Object.hasOwn(identity.contentmultimap, place.address)) plan.both.push({ name, to, many: place.values === 'many' });
    } else plan.kept.push(name);
  }
  return plan;
}

/** Why there is nothing to move: what `keys move` says when there is no plan. */
function nothingToMove({ contentmultimap }, network) {
  const form = formOf(contentmultimap, network);
  if (form === 'new') return 'its keys have the new names already. There is nothing to do.';
  if (form === 'none') return 'it has none of Junction41\'s keys yet, so there is nothing to move. The first ones get the new names.';
  const names = Object.keys(contentmultimap).map((address) => fullKeyName(address, network)).filter(Boolean);
  return `there is no new name for the keys that it has (${names.join(', ')}), so there is nothing to move. What is written to it next goes under the old names, which Junction41 reads too. After that, this command can move it.`;
}

function planLines(agent, plan, network) {
  const width = Math.max(...plan.moves.map(([from]) => from.length));
  return [
    `\n${agent.id}  ${agent.identity}`,
    `  These keys get their new names (${plan.moves.length}):`,
    ...plan.moves.map(([from, to]) => `    ${from.padEnd(width)}  →  ${to}`),
    ...plan.both.map(({ name, to, many }) => (many
      ? `  ${name} is there under both names: the values are put together, and what both have is kept once.`
      : `  ${name} is there under both names: ${to} counts, and the old one goes.`)),
    '  What they say stays the same.',
    ...(plan.kept.length ? [`  These stay as they are (${plan.kept.length}): ${plan.kept.join(', ')}`] : []),
    `  The identity takes ${plan.bytes} of ${MAX_IDENTITY_BYTES} bytes afterwards. The transaction costs ${plan.fee / 1e8} ${network === 'verus' ? 'VRSC' : 'VRSCTEST'}.`,
  ];
}

const AFTERWARDS = `
There is no way back. A sovagent with the new names needs a dispatcher of 2.41.0 or newer: an older one takes no hires for
it, and leaves new reviews and receipts in its inbox.`;

/**
 * @param {object} o
 * @param {{id: string, identity: string, iAddress: string, key: object}[]} o.agents the sovagents to move
 * @param {object} o.deps from cli.js: `network`, `agentDir(id)`, `newNames()`, `clientOf(agent)`, `olderDispatcher()` (why the one
 *   that runs now keeps us from it, or null), `writing(id)` (the same, while a write of that dispatcher on this identity is on
 *   its way), `coins(client, id, ours)` (keeps payments and other commands out of the wallet, `ours` being the transaction of a
 *   run before: { no } or { stamp(record), unstamp(txid), release() }), `expiryForIdentity`, `refresh(client, agent)`,
 *   `confirm(question)` (null when nobody is there), `say`, `now`, `sleep`
 * @returns {Promise<boolean>} whether everything that was asked for is done
 */
async function runKeysMove({ agents, dryRun = false, yes = false, deps }) {
  const { network, say, now = Date.now, sleep = (ms) => new Promise((r) => { setTimeout(r, ms); }) } = deps;
  if (network === 'verus') {
    say('On mainnet every key has its new name from the start. There is nothing to move.');
    return true;
  }
  if (!await deps.newNames()) {
    say('❌ This Junction41 doesn\'t read the new key names yet, or it didn\'t answer. Moved now, a listing would be gone from the market. Nothing was done.');
    return false;
  }
  const older = await deps.olderDispatcher();
  if (older) {
    say(`❌ ${older} Nothing was done.`);
    return false;
  }

  let isWell = true;
  /** Runs `work` for one sovagent. What goes wrong there is said, and the others go on. */
  const each = async (agent, work) => {
    try { return await work(); } catch (e) {
      isWell = false;
      say(`❌ ${agent.id}: ${e.message}`);
      return null;
    }
  };

  // What is to do, for all of them, before anybody is asked.
  const todo = [];
  for (const agent of agents) {
    await each(agent, async () => {
      const dir = deps.agentDir(agent.id);
      const client = await deps.clientOf(agent);
      const { held, at } = await readIdentity(client);
      const plan = planMove(held, network);
      if (!plan) {
        say(`✅ ${agent.id}: ${nothingToMove(held, network)}`);
        if (!dryRun) dropNote(dir); // of a run that was stopped while it waited
        return;
      }
      const note = readNote(dir);
      const isOnItsWay = note?.spends === at;
      if (isOnItsWay) say(`${agent.id}: its move was begun before (${note.txid}) and isn't in a block yet.`);
      else for (const line of planLines(agent, plan, network)) say(line);
      todo.push({ agent, dir, client, plan, spends: at, note: isOnItsWay ? note : null });
    });
  }
  if (dryRun) {
    if (todo.length) say('\nThis was a look only. Nothing was sent.');
    return isWell;
  }
  const fresh = todo.filter((t) => !t.note);
  if (fresh.length) {
    say(AFTERWARDS);
    const answer = yes || await deps.confirm(fresh.length === 1 ? `Move the keys of ${fresh[0].agent.id}?` : `Move the keys of these ${fresh.length} sovagents?`);
    if (!answer) {
      if (answer === false) say('Nothing was changed.'); // null: nobody was there, and that is said already
      return false;
    }
  }

  for (const t of todo) t.sent = await each(t.agent, () => send(t));
  for (const t of todo) if (t.sent) await each(t.agent, () => waitForBlock(t));
  return isWell;

  /** Builds, notes down and sends the one transaction, or sends the noted one again. Gives the note. */
  async function send({ agent, dir, client, plan, spends }) {
    const writing = await deps.writing(agent.id);
    if (writing) throw new Error(`${writing} Nothing was changed.`);
    const coins = await deps.coins(client, agent.id, readNote(dir)?.txid);
    if (coins.no) throw new Error(`${coins.no} Nothing was changed.`);
    try {
      // Read again: somebody may have written on it while the question stood there, this command among them.
      const { data, at } = await readIdentity(client);
      if (at !== spends) throw new Error('its identity was changed since you were shown it. Nothing was moved. Run this again.');
      const before = readNote(dir);
      if (before?.spends === spends) {
        try {
          await leave(client, before);
          coins.stamp({ txid: before.txid, at: now(), kind: 'keys-move' });
          return before;
        } catch (e) {
          if (!e.isNo) throw e;
          say(`${agent.id}: the network doesn't take that one any more (${e.message}). A new one is made.`);
          coins.unstamp(before.txid);
        }
      }
      const { utxos } = await client.getUtxos();
      if (!utxos?.length) throw new Error(`it has no coins to pay the ${plan.fee / 1e8} with. Send some to ${agent.key.address}. Nothing was changed.`);
      const { blockHeight } = await client.getChainInfo();
      const move = { identityData: data, vdxfAdditions: plan.content, clearContentmultimap: true };
      const rawhex = await agent.key.buildIdentityUpdate({ ...move, utxos, expiryHeight: deps.expiryForIdentity(blockHeight) });
      verifyIdentityWrite({ ...move, iAddress: agent.key.iAddress, txHex: rawhex, network });
      const note = { txid: Transaction.fromHex(rawhex, networks[network]).getId(), spends, at: now(), rawhex };
      require('./disk-files').replace(noteOf(dir), JSON.stringify(note, null, 2));
      coins.stamp({ txid: note.txid, at: note.at, kind: 'keys-move' });
      try {
        await leave(client, note);
        return note;
      } catch (e) {
        dropNote(dir);
        coins.unstamp(note.txid);
        throw new Error(`its transaction wasn't taken (${e.message}). Nothing was changed.`);
      }
    } finally { coins.release(); }
  }

  /** Throws only when the network has said no. */
  async function leave(client, note) {
    try { await client.broadcast(note.rawhex); } catch (e) {
      if (!e.broadcastAmbiguous) throw Object.assign(e, { isNo: true });
      say(`⚠️  It isn't known whether ${note.txid} arrived (${e.message}). The chain will tell.`);
    }
  }

  /** Until its block is there. Then the identity is read back and compared with what was signed. */
  async function waitForBlock({ agent, dir, client, sent }) {
    say(`${agent.id}: sent (${sent.txid}). Waiting for its block, a minute or two. You can stop here: the same command goes on from there.`);
    for (const until = now() + WAIT_MS; ;) {
      const found = await readIdentity(client).catch(() => null); // no answer: the next look may have one
      if (found && found.at !== sent.spends) {
        dropNote(dir);
        if (found.at !== sent.txid) {
          if (planMove(found.held, network)) throw new Error('another write on its identity came first, so the keys still have their old names. Run this again.');
        } else {
          const signed = identityInTx(sent.rawhex, network).toJson();
          if (JSON.stringify(found.held) !== JSON.stringify(signed)) throw new Error(`what stands on chain now isn't what was signed (${sent.txid}). Look at the identity before you write on it again.`);
        }
        const { refreshed, refreshError } = await deps.refresh(client, agent);
        say(`✅ ${agent.id}: moved, and read back from the chain.${refreshed ? '' : ` Junction41 hasn't looked at it yet (${refreshError}); it does so by itself.`}`);
        return;
      }
      if (now() >= until) throw new Error(`its transaction (${sent.txid}) isn't in a block yet. Nothing is lost. Run the same command again later.`);
      await sleep(LOOK_EVERY_MS);
    }
  }
}

module.exports = { planMove, runKeysMove };
