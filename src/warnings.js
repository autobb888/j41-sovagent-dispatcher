'use strict';
/**
 * `j41-dispatcher warnings`: what Junction41 has noted about a seller here, and each buyer reads: money that was taken and nothing delivered, a
 * complaint without an answer, a refund that never came. The seller can say one sentence beside it, and pay back for a hire that is over: then it goes.
 * The money itself goes through the queue of the refunds in cli.js, with every check that a refund has.
 */
const fs = require('node:fs');
const path = require('node:path');
const { ownTmp, replace } = require('./disk-files');
const { currencies } = require('./rules/defaults.json');
const { resolveRefundTarget } = require('./refund-target');
const { untrusted } = require('./untrusted');

/** So long is the sentence beside a warning at most, as Junction41 takes it. */
const SAYS_MOST = 280;
/** What such an entry in the queue of the refunds is called. */
const KIND = 'pay-back';
const isPayBack = (entry) => entry?.kind === KIND;
/** Why it left the queue, where Junction41 takes nothing for it any more. */
const NOT_TAKEN = 'Junction41 takes no money back for this hire any more, because its warning has gone';

const OWN = currencies.find((c) => c.isOwnCoin);
/** Is this what Junction41 calls the chain's own coin, by a name or by its address? */
const isOwnCoin = (currency) => [OWN.name, OWN.address, ...OWN.also].includes(currency);

const refuse = (code, message) => Object.assign(new Error(message), { code, exitCode: 1 });
const row = (answer) => answer?.data ?? answer;

/** What stands about the seller that `client` is signed in as, the newest first. */
async function warningsOf(client) {
  let rows;
  try {
    rows = row(await client.request('GET', '/v1/me/warnings'));
  } catch (e) {
    if (e?.statusCode === 404 || e?.status === 404) throw refuse('WARNINGS_NOT_THERE', 'This Junction41 doesn\'t note warnings yet, so there is nothing to show.');
    throw e;
  }
  if (!Array.isArray(rows)) throw refuse('WARNINGS_UNREAD', 'Junction41\'s answer about the warnings can\'t be read. Try again in a moment.');
  return rows.filter((w) => w && (typeof w.id === 'string' || w.id === null)); // one about the account as a whole has no number
}

const dayOf = (at) => (Number.isNaN(Date.parse(at)) ? 'on a day that Junction41 doesn\'t say' : new Date(at).toISOString().slice(0, 10));

/** What the seller reads of them, with the command for each thing that they can do. */
function warningLines(sovagent, rows, coin) {
  if (!rows.length) return [`Nothing is noted about ${sovagent}, so buyers see no warning.`];
  const lines = [
    `${rows.length === 1 ? '1 warning' : `${rows.length} warnings`} about ${sovagent}. Beside its listings buyers read how many buyers each happened to, never which hire it was.`,
  ];
  for (const w of rows) {
    if (w.id === null) { lines.push('', `${dayOf(w.notedAt)}  ${untrusted(w.what, 200)}`, `  ${untrusted(w.goesWhen, 500)}`); continue; }
    lines.push('', `${untrusted(w.id, 60)}  ${dayOf(w.notedAt)}  ${untrusted(w.what, 200)}`);
    if (w.jobId) lines.push(`  Hire:  ${untrusted(w.jobId, 60)}`);
    if (w.orderCode) lines.push(`  Order: ${untrusted(w.orderCode, 60)}`);
    lines.push(`  ${untrusted(w.goesWhen, 500)}`);
    if (Number(w.payBack) > 0) lines.push(`  Pay back ${w.payBack} ${coin}: j41-dispatcher warnings pay ${untrusted(w.id, 60)} --agent ${sovagent}`);
    lines.push(w.sellerSays
      ? `  You say beside it: "${untrusted(w.sellerSays, SAYS_MOST)}"`
      : `  Say something beside it: j41-dispatcher warnings answer ${untrusted(w.id, 60)} "…" --agent ${sovagent}`);
  }
  return lines;
}

/**
 * Which sovagent here has which warning, as Junction41 said it last: {of, note}. A warning's number doesn't say it, and a number stays with one
 * seller for good. By i-address, because the names of the folders can change. Without the file nothing is lost: each sovagent is asked.
 */
function seenIn(dir) {
  const file = path.join(dir, 'warnings-seen.json');
  const read = () => { try { return new Map(Object.entries(JSON.parse(fs.readFileSync(file, 'utf8'))).filter(([, ids]) => Array.isArray(ids))); } catch { return new Map(); } };
  return {
    of: (id, agents) => { const all = read(); return agents.find((a) => all.get(a.iAddress)?.includes(id)) ?? null; },
    note({ iAddress }, rows) {
      const all = read();
      const ids = rows.map((w) => w.id).filter((id) => id !== null);
      if (!iAddress || String(all.get(iAddress) ?? '') === String(ids)) return;
      if (ids.length) all.set(iAddress, ids); else all.delete(iAddress);
      try { replace(file, JSON.stringify(Object.fromEntries(all)), { tmp: ownTmp(file) }); } catch { /* it only spares questions */ }
    },
  };
}

/**
 * Whose warning it is: {agent, client, warning}. Without `agentId` the sovagent is asked that `seen` names, and where it names none one after the other.
 * @param {(agent: {id: string}) => Promise<object>} clientOf - signs in
 * @param {{of: Function, note: Function}} [seen] - see seenIn
 */
async function findWarning({ agents, agentId, id, clientOf, seen = null }) {
  const known = agentId ? null : seen?.of(id, agents);
  const asked = agentId ? agents.filter((a) => a.id === agentId) : known ? [known] : agents;
  if (!asked.length) throw refuse('NOT_REGISTERED', agentId ? `No sovagent '${agentId}' is registered here.` : 'No sovagent is registered here.');
  const silent = [];
  for (const agent of asked) {
    let rows;
    let client;
    try {
      client = await clientOf(agent);
      rows = await warningsOf(client);
      seen?.note(agent, rows);
    } catch (e) {
      if (asked.length === 1 || e.code === 'WARNINGS_NOT_THERE') throw e;
      silent.push(agent.id);
      continue;
    }
    const warning = rows.find((w) => w.id === id);
    if (warning) return { agent, client, warning };
  }
  throw refuse('NO_SUCH_WARNING', `There is no warning ${untrusted(id, 60)} about ${agentId ?? known?.id ?? 'a sovagent here'}, or it has gone.${silent.length ? ` Not asked, because they couldn't sign in: ${silent.join(', ')}.` : ''}`);
}

/** The sentence as it is sent, or null, which takes it away. */
function sentence(typed) {
  const says = String(typed ?? '').trim();
  if (says.length > SAYS_MOST) throw refuse('SAYS_TOO_LONG', `The sentence can have ${SAYS_MOST} characters, and this one has ${says.length}. Nothing was sent.`);
  return says || null;
}

const answerWarning = async (client, id, says) => row(await client.request('PUT', `/v1/me/warnings/${encodeURIComponent(id)}`, { says }));

/** The buyer of a hire says that it is settled between the two: when they said it. A warning about it goes, and doesn't come back. */
async function settle(client, jobId) {
  try {
    return row(await client.request('POST', `/v1/jobs/${encodeURIComponent(jobId)}/settled`)).settledAt;
  } catch (e) {
    if (e?.statusCode === 404 && /^Route /.test(e.message)) throw refuse('SETTLED_NOT_THERE', 'This Junction41 doesn\'t take that yet, so nothing was said.');
    throw e;
  }
}

/** Who gets it: the buyer's own i-address (refund-target.js), and only if Junction41 names this sovagent as the seller. */
async function payBackTarget({ client, job, own }) {
  let names = {};
  try { names = (await client.resolveNames([job.buyerVerusId])) || {}; } catch { /* a name is only for whoever reads it */ }
  const name = names[job.buyerVerusId];
  const target = resolveRefundTarget(job, null, { selfAddresses: own, resolveName: (address) => (name ? { name, iaddress: address } : null) });
  const isOurs = own.has(job.sellerVerusId);
  return { ...target, checks: { ...target.checks, isOurHire: isOurs }, confident: target.confident && isOurs };
}

/** The entry for the queue of the refunds. It has the hire's price, because no refund is ever more than that. */
const payBackEntry = ({ warning, job, target, agentInfoId, coin, now }) => ({
  kind: KIND,
  warningId: warning.id,
  agentInfoId,
  orphan: { jobAmount: Number(job.amount), buyerPayAddress: target.address, currency: coin, agentInfoId },
  refundAmount: warning.payBack,
  refundPercent: Math.round((warning.payBack / Number(job.amount)) * 1e4) / 100,
  buyerAddress: target.address,
  buyerDisplayName: target.displayName || null,
  addressChecks: target.checks,
  status: 'pending_approval',
  reason: `Paid back by the seller after the end of the hire: ${warning.what}`,
  enqueuedAt: now,
});

/** Does Junction41 still take exactly this for the hire? {ok}, or {ok: false, definite, message}. Not definite: it couldn't be asked. */
async function payBackStill(client, jobId, entry) {
  let rows;
  try {
    rows = await warningsOf(client);
  } catch (e) {
    return { ok: false, definite: false, message: `Junction41 couldn't say whether the warning still stands (${untrusted(e.message, 200)})` };
  }
  const takes = rows.filter((w) => w.jobId === jobId && Number(w.payBack) > 0).map((w) => Number(w.payBack));
  if (!takes.length) return { ok: false, definite: true, message: NOT_TAKEN };
  if (!takes.some((n) => Math.abs(n - entry.refundAmount) < 1e-8)) return { ok: false, definite: true, message: `Junction41 takes ${takes[0]} for it now, and not ${entry.refundAmount}` };
  return { ok: true };
}

/** The transaction of a refund that left this computer, by the list of what was sent (spend-policy.js). Null: it isn't there. */
function refundSent(text, jobId) {
  let txid = null;
  for (const line of String(text ?? '').split('\n')) {
    if (!line.includes(jobId)) continue;
    let sent;
    try { sent = JSON.parse(line); } catch { continue; }
    if (sent?.event === 'broadcast_outcome' && sent.kind === 'refund' && sent.jobId === jobId && /^[0-9a-f]{64}$/i.test(sent.txid ?? '')) txid = sent.txid;
  }
  return txid;
}

module.exports = {
  KIND, SAYS_MOST, answerWarning, findWarning, isOwnCoin, isPayBack, payBackEntry, payBackStill, payBackTarget, refundSent, seenIn, sentence, settle, warningLines, warningsOf,
};
