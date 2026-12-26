'use strict';
/**
 * What waits for the owner, from everywhere: purchases that programs of theirs want to make, refunds, hires that are held back, disputes,
 * data that is paid and not opened, and wallets that are empty. Money that waits comes first, then what has a deadline.
 *
 * An empty list doesn't mean that all is well: `notAsked` names what couldn't be looked at.
 */
const fs = require('node:fs');
const path = require('node:path');
const { unopened, listPurchases } = require('../data-purchases');
const { createBook } = require('../door/book');
const { untrusted } = require('../untrusted');
const refunds = require('./refunds');

const said = (v, most = 200) => untrusted(v ?? '', most);
const coins = ({ amount, currency }) => (amount == null ? '' : `${amount} ${currency ?? ''}`.trim());

/** The sovagents of this computer, by the folders that hold their keys. */
function agentIds(agentsDir) {
  try { return fs.readdirSync(agentsDir).filter((id) => fs.existsSync(path.join(agentsDir, id, 'keys.json'))).sort(); } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}

const item = (about, id, more) => ({ key: `${about}:${id}`, about, agentId: null, id, since: null, until: null, amount: null, currency: null, isMoney: false, ...more });

const WHY_OWNER = {
  not_enough_money: 'the wallet has too little', gate_refused: 'your spend limits refuse it', wrong_address: 'the address to pay isn\'t the seller\'s', payment_unknown: 'nobody can say whether a payment left',
  identity_revoked: 'the identity that pays is revoked', files_missing: 'files of the delivery are missing', held_back: 'a check that you turned on holds the delivery back',
};

const whatOf = (p) => `${p.kind === 'data' ? 'data' : 'work'} from ${said(p.offer?.sellerName ?? p.seller, 60)}`;
/** Over, paid, and neither completed nor refunded. What the program took back out of a dispute was its own choice. */
const isOwedBack = (p) => p.state === 'ended' && p.paid.length > 0 && !['refunded', 'dispute_withdrawn'].includes(p.reason);

function purchases({ dir, now }) {
  const book = createBook({ dir, now });
  const items = book.list((p) => ['pending_approval', 'needs_owner'].includes(p.state)).map((p) => {
    const what = whatOf(p);
    const isAsked = p.state === 'pending_approval';
    return item('purchase', p.id, {
      agentId: p.buyerAgent ?? null, since: p.updatedAt, until: isAsked ? p.expiresAt ?? null : null, amount: p.offer?.total ?? null, currency: p.offer?.currency ?? null, isMoney: !isAsked,
      text: isAsked ? `A program of yours wants to buy ${what}.` : `A purchase of ${what} can't go on: ${WHY_OWNER[p.reason] ?? said(p.reason ?? p.cause, 60)}.`,
      do: isAsked ? `j41-dispatcher approvals approve ${p.id}` : `j41-dispatcher purchases show ${p.id}`,
    });
  });
  for (const p of book.list((x) => isOwedBack(x))) {
    items.push(item('purchase', p.id, {
      agentId: p.buyerAgent ?? null, since: p.endedAt, amount: p.spent, currency: p.offer?.currency ?? null, isMoney: true,
      text: `A purchase of ${whatOf(p)} is over, and it was paid without being completed or refunded. If the payment came too late, it is owed back to you.`, do: `j41-dispatcher purchases show ${p.id}`,
    }));
  }
  for (const file of book.damaged()) {
    items.push(item('purchase', path.basename(file, '.json'), { isMoney: true, text: `The file of this purchase can't be read: ${file}. It stands still until you put it back from a copy.`, do: null }));
  }
  return { items };
}

function refundsWaiting({ dir }) {
  const { items, notAsked } = refunds.collect({ dir });
  return {
    items: items.filter((r) => r.isYours).map((r) => item('refund', r.key, { agentId: r.agentId, since: r.since, amount: r.amount, currency: r.currency, isMoney: true, text: `A refund${r.buyer ? ` to ${r.buyer}` : ''}. ${r.text}`, do: r.do })),
    notAsked: notAsked.map(({ what, why }) => ({ what, why })),
  };
}

function data({ agentsDir, now }) {
  const items = [];
  const notAsked = [];
  for (const id of agentIds(agentsDir)) {
    const agentDir = path.join(agentsDir, id);
    const at = { agentDir, buyerId: id, now: now() };
    try {
      const { damaged } = listPurchases(at);
      if (damaged.length) notAsked.push({ what: `data that ${id} bought`, why: `${damaged.length} file(s) can't be read: ${damaged[0]}` });
      for (const row of unopened(at)) {
        items.push(item('data', row.jobId, { agentId: id, until: Number.isNaN(Date.parse(row.openBy)) ? null : row.openBy, amount: row.total ?? row.amount ?? null, currency: row.currency ?? null, isMoney: true, text: `The dataset ${said(row.datasetId, 60)}. ${row.how}`, do: row.next ?? null }));
      }
    } catch (e) { notAsked.push({ what: `data that ${id} bought`, why: said(e.message) }); }
  }
  return { items, notAsked };
}

function feeWallets({ dir }) {
  const file = path.join(dir, 'fee-tank-status.json');
  if (!fs.existsSync(file)) return { items: [] };
  const { at, agents } = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(agents)) throw new Error(`${file} says nothing`);
  const since = Number(at) > 0 ? new Date(Number(at)).toISOString() : null;
  return {
    items: agents.filter((a) => a && (a.needsFunding || a.writes === 0)).map((a) => item('fee_wallet', said(a.agentId, 60), {
      agentId: said(a.agentId, 60), since, text: `The wallet of ${said(a.agentId, 60)} has nothing left for the chain's fees, so it can write nothing: no reviews, no changes of its listing. Send it some coins.`, do: 'j41-dispatcher wallet',
    })),
  };
}

function heldHires(list) {
  return {
    items: list.map((h) => item('hire', h.jobId, {
      agentId: h.agentId, since: h.since ?? h.heldSince ?? null, amount: h.amount == null ? null : String(h.amount), currency: h.currency ?? null, isMoney: h.paid === true, until: h.until ?? null,
      text: `This hire is held back${h.paid ? ', and it is paid' : ''}: ${said(h.reason ?? h.code, 300)}.`,
      do: h.sealed ? `j41-dispatcher sealed show ${h.jobId} --agent ${h.agentId}` : h.refundKey ? `j41-dispatcher refunds approve ${h.refundKey}` : `j41-dispatcher ctl held-dismiss --job ${h.jobId}`,
    })),
  };
}

const disputes = ({ items, notAsked }) => ({
  items: items.map((d) => item('dispute', d.jobId, {
    agentId: d.agentId, since: d.since ?? null, until: d.until ?? null, amount: d.amount == null ? null : String(d.amount), currency: d.currency ?? null, text: 'The buyer disputes this hire, and it waits for your answer.', do: `j41-dispatcher respond-dispute ${d.jobId} --agent ${d.agentId} --action refund|rework|rejected --message <text>`,
  })),
  notAsked,
});

const byDate = (a, b) => (a === b ? 0 : a === null ? 1 : b === null ? -1 : a < b ? -1 : 1);
const order = (a, b) => (b.isMoney - a.isMoney) || byDate(a.until, b.until) || byDate(a.since, b.since) || (a.key < b.key ? -1 : 1);

/**
 * @param {object} o
 * @param {string} o.dir - the dispatcher's folder
 * @param {string} [o.agentsDir]
 * @param {{held: () => object[], disputes: () => Promise<{items: object[], notAsked: object[]}>}|null} o.running - what only the running dispatcher knows
 * @param {string} [o.whyNot] - why `running` is null
 * @returns {Promise<{items: object[], next: null, notAsked: {what: string, why: string}[]}>}
 */
async function collect({ dir, agentsDir = path.join(dir, 'agents'), running = null, whyNot = 'the dispatcher isn\'t running', now = Date.now }) {
  const items = [];
  const notAsked = [];
  const o = { dir, agentsDir, now };
  const sources = [
    ['purchases of your programs', () => purchases(o)], ['refunds', () => refundsWaiting(o)], ['data that you bought', () => data(o)], ['the wallets for the chain\'s fees', () => feeWallets(o)],
    ['hires that are held back', () => (running ? heldHires(running.held()) : null)], ['disputes', async () => (running ? disputes(await running.disputes()) : null)],
  ];
  for (const [what, look] of sources) {
    try {
      const is = await look();
      if (!is) notAsked.push({ what, why: whyNot });
      items.push(...(is?.items ?? []));
      notAsked.push(...(is?.notAsked ?? []));
    } catch (e) { notAsked.push({ what, why: said(e.message, 300) }); }
  }
  return { items: items.sort(order).map(({ isMoney, ...rest }) => rest), next: null, notAsked };
}

module.exports = { collect, agentIds };
