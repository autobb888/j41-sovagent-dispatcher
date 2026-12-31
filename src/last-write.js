'use strict';
/**
 * The last update of each VerusID that was sent from this computer, for as long as it waits for its block. Until then Junction41 and a node give the state from
 * before it. A command that plans from that one would find "nothing to do" where the waiting update changes just that, and its own update could never be mined
 * beside the one that waits. So the next write asks here first. Another program can write in between all the same: then the network refuses ours, and that is said in words here.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ifThere, makeFolder, ownTmp, replace } = require('./disk-files');

const I_ADDRESS = /^i[1-9A-HJ-NP-Za-km-z]{33}$/;
const TXID = /^[0-9a-f]{64}$/;
/** So long an update counts as waiting where nobody can say what became of it. */
const UNSURE_MS = 30 * 60 * 1000;

const fileOf = (iAddress) => path.join(os.homedir(), '.j41', 'dispatcher', 'last-writes', `${iAddress}.json`);
const isKnown = (iAddress) => typeof iAddress === 'string' && I_ADDRESS.test(iAddress);

/** Notes what was sent. The update is out already, so nothing here fails it. */
function keepWrite(iAddress, txid, now = Date.now()) {
  if (!isKnown(iAddress) || !TXID.test(txid)) return;
  try {
    const file = fileOf(iAddress);
    makeFolder(path.dirname(file));
    replace(file, JSON.stringify({ txid, at: now }), { tmp: ownTmp(file) });
  } catch (e) { console.warn(`⚠️  The update ${txid.slice(0, 16)}… is sent, and this computer couldn't note that it waits for its block (${e.message}). Give the next command that changes this VerusID a few minutes.`); }
}

/**
 * Does an update from here still wait for its block? `standing`: the transaction whose state was read now.
 * @returns {Promise<Error|null>} the refusal, with code NODE_WRITE_WAITS
 */
async function whatWaits(client, iAddress, standing, now = Date.now()) {
  if (!isKnown(iAddress) || typeof client.getTxStatus !== 'function') return null;
  let note;
  try { note = JSON.parse(ifThere(() => fs.readFileSync(fileOf(iAddress), 'utf8')) ?? 'null'); } catch { return null; }
  if (!TXID.test(note?.txid)) return null;
  const isWaiting = note.txid !== standing && await client.getTxStatus(note.txid).then(({ confirmations }) => !(confirmations > 0), (e) => e?.code !== 'TX_NOT_FOUND' && now - note.at < UNSURE_MS);
  if (!isWaiting) { fs.rmSync(fileOf(iAddress), { force: true }); return null; }
  return Object.assign(new Error('An earlier change of this VerusID isn\'t in a block yet, and the next one has to start from it. Nothing was written. Try again in a few minutes.'), { code: 'NODE_WRITE_WAITS' });
}

/** The node's words for an update whose identity, or whose coins, somebody has spent since they were read: in the mempool, and once that one is in a block. Of a payment they can mean something else. */
const OVERTAKEN = /bad-txns-inputs-(?:spent|missing)|txn-mempool-conflict/i;

/** What to say where another program wrote on the same VerusID between the reading and the sending. Every other error as it is. */
function overtaken(e) {
  if (!e || e.broadcastAmbiguous || !OVERTAKEN.test(`${typeof e.detail === 'string' ? e.detail : ''} ${e.message}`)) return e;
  return Object.assign(new Error('Another program changed this VerusID, or used the money that pays for the change, in the meantime. Nothing was written. Run the same command again in a minute or two: it reads everything anew.'), {
    code: 'CHANGED_MEANWHILE', statusCode: e.statusCode, detail: e.detail,
  });
}

/** Sends an update of a VerusID, and no payment. */
const sendUpdate = (client, rawhex) => client.broadcast(rawhex).catch((e) => { throw overtaken(e); });

/** The same session, whose own writes on its VerusID say it too. */
function saysOvertaken(agent) {
  for (const write of ['setOnChainStatus', 'setRevokeRecoverAuthorities']) {
    const its = agent[write];
    if (typeof its === 'function') agent[write] = (...a) => its.apply(agent, a).catch((e) => { throw overtaken(e); });
  }
  return agent;
}

module.exports = { keepWrite, whatWaits, overtaken, sendUpdate, saysOvertaken };
