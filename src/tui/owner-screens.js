'use strict';
/**
 * The terminal's Approvals and Contracts screens (stage 1E Task 2). Pure renderers over the owner routes' own answers
 * (GET /v1/owner/approvals, /contracts, /seller/contracts, the same ones the web dashboard reads), run by
 * runLiveScreen in src/tui/live-screen.js. Text a harness or a seller wrote goes through untrusted(): it cannot
 * repaint the screen the owner decides from.
 */
const { untrusted } = require('../untrusted.js');
const { pad } = require('./live-screen.js');

const DIM = '\x1b[2m', GREEN = '\x1b[32m', YELLOW = '\x1b[33m', RED = '\x1b[31m', RESET = '\x1b[0m';
const u = (v, max = 40) => untrusted(v == null || v === '' ? '-' : String(v), max);

function errorScreen(title, data) {
  return ['  ═══ ' + title + ' ═══', '', `  ${RED}${untrusted(String(data.error), 200)}${RESET}`, '', `  ${DIM}press q to go back, r to retry${RESET}`].join('\n');
}

/** @param {{approvals?: object[], error?: string}} data */
function renderApprovals(data) {
  if (data && data.error) return errorScreen('Approvals', data);
  const q = (data && data.approvals) || [];
  const lines = ['  ═══ Approvals ═══', ''];
  if (!q.length) lines.push(`  ${DIM}Nothing waits for approval.${RESET}`);
  for (const e of q) {
    if (e.type === 'payment') {
      const what = e.kind === 'topup' ? `top-up #${u(e.topup)}` : 'first payment';
      lines.push(`  ${RED}PAYMENT UNKNOWN${RESET}  contract ${u(e.contractId || e.localId)}  ${what}  ${u(e.amount)} to ${u(e.to)}`);
      lines.push(`    ${DIM}check the wallet, then: j41-dispatcher approvals payment ${u(e.contractId || e.localId)} <txid>|not-sent${RESET}`);
    } else if (e.type === 'pause') {
      lines.push(`  ${YELLOW}PAUSED${RESET}  contract ${u(e.contractId || e.localId)}  reason: ${u(e.reason)}  seller ${u(e.seller && e.seller.id)}`);
      lines.push(`    ${DIM}resolve: j41-dispatcher approvals resolve ${u(e.contractId || e.localId)} ${(e.choices || []).map((c) => u(c)).join('|')}${RESET}`);
    } else {
      const h = e.harness || {};
      const a = e.asked || {};
      const p = e.price || {};
      lines.push(`  ${YELLOW}ASKS${RESET}  ${pad(u(h.name || h.id, 20), 20)}  ${u(a.kind)} ${u(a.mode)} ${u(a.term ?? '-')}d  budget ${u(a.budget)}  first ${u(p.firstPayment)} ${u(p.currency || '')}  seller ${u(a.seller)}`);
      lines.push(`    ${DIM}${u(e.id)}  (${u(e.queueReason)}${e.termsChanged ? ', terms changed' : ''})  purpose: ${e.purpose ? `«harness-supplied: ${u(e.purpose, 200)}»` : '(none)'}${RESET}`);
      lines.push(`    ${DIM}j41-dispatcher approvals approve|deny ${u(e.id)}${RESET}`);
    }
  }
  lines.push('', `  ${q.length} waiting`, '', `  ${DIM}auto-refresh • q back • r refresh${RESET}`);
  return lines.join('\n');
}

const stateColour = (s) => (s === 'active' ? GREEN : s === 'paused' || s === 'suspended' || s === 'requested' ? YELLOW : s === 'ended' ? DIM : '');

/** @param {{contracts?: object[], sold?: object[], error?: string}} data  contracts = you buy; sold = you sell */
function renderContracts(data) {
  if (data && data.error) return errorScreen('Contracts', data);
  const bought = (data && data.contracts) || [];
  const sold = (data && data.sold) || [];
  const lines = ['  ═══ Contracts you buy ═══', ''];
  if (!bought.length) lines.push(`  ${DIM}None.${RESET}`);
  else lines.push(`  ${DIM}ID                                    STATE      LISTING          SELLER           MODE          BALANCE / DEPOSITS${RESET}`);
  for (const c of bought) {
    const flags = `${c.paused ? `  ${YELLOW}PAUSED${RESET}` : ''}${c.low ? `  ${YELLOW}LOW${RESET}` : ''}${c.paymentUnknown && c.paymentUnknown.length ? `  ${RED}PAYMENT UNKNOWN${RESET}` : ''}`;
    lines.push(`  ${pad(u(c.localId, 40), 36)}  ${stateColour(c.state)}${pad(u(c.state, 9), 9)}${RESET}  ${pad(u(c.listing, 15), 15)}  ${pad(u(c.seller, 15), 15)}  ${pad(u(c.mode, 12), 12)}  ${u(c.balance)} / ${u(c.deposits)} ${u(c.currency || '')}${flags}`);
  }
  lines.push('', '  ═══ Contracts you sell ═══', '');
  if (!sold.length) lines.push(`  ${DIM}None.${RESET}`);
  else lines.push(`  ${DIM}ID                                    STATE      LISTING          BUYER            MODE          PRICE${RESET}`);
  for (const c of sold) {
    lines.push(`  ${pad(u(c.localId, 40), 36)}  ${stateColour(c.state)}${pad(u(c.state, 9), 9)}${RESET}  ${pad(u(c.listing, 15), 15)}  ${pad(u(c.buyer, 15), 15)}  ${pad(u(c.mode, 12), 12)}  ${u(c.price)} ${u(c.currency || '')}`);
  }
  lines.push('', `  ${DIM}j41-dispatcher contracts end|topup|withdraw <id> • auto-refresh • q back • r refresh${RESET}`);
  return lines.join('\n');
}

const ownerCall = async (p) => require('../control-client').controlCall('GET', p, null, { port: require('../config-loader.js').loadDispatcherConfig().runtime.control_api_port });

/** Fetchers for runLiveScreen: the same routes the web dashboard reads. */
const fetchApprovals = async (call = ownerCall) => ({ approvals: await call('/v1/owner/approvals') });
const fetchContracts = async (call = ownerCall) => {
  const [contracts, sold] = await Promise.all([call('/v1/owner/contracts'), call('/v1/owner/seller/contracts')]);
  return { contracts, sold };
};

module.exports = { renderApprovals, renderContracts, fetchApprovals, fetchContracts };
