'use strict';
/**
 * The terminal's Approvals and Contracts screens (stage 1E Task 2). Pure renderers over the owner routes' own answers
 * (GET /v1/owner/approvals, /contracts, /seller/contracts, the same ones the web dashboard reads), run by
 * runLiveScreen in src/tui/live-screen.js. Text a harness or a seller wrote goes through untrusted(): it cannot
 * repaint the screen the owner decides from.
 */
const { untrusted } = require('../untrusted.js');
const { pad } = require('./live-screen.js');
const { refundOwedText } = require('../owner-cli.js');
const { markOf, marked, markOrNotSaid } = require('../warning-mark');

const DIM = '\x1b[2m', GREEN = '\x1b[32m', YELLOW = '\x1b[33m', RED = '\x1b[31m', RESET = '\x1b[0m';
const u = (v, max = 40) => untrusted(v == null || v === '' ? '-' : String(v), max);

const MIN_ROWS = 12;
/** Terminal height: the data's own `rows` (tests), the TTY's, or 24 when unknown; never below MIN_ROWS. */
const rowsOf = (data) => Math.max(MIN_ROWS, Number((data && data.rows) || process.stdout.rows) || 24);

/** Head, then as many whole blocks as fit above the footer, then a "… N more" line when some are hidden. */
function fit(head, blocks, hint, rows, what, listCmd) {
  const room = rows - head.length - 3; // blank + hint + the "more" line
  const out = [...head];
  let used = 0;
  let shown = 0;
  for (const b of blocks) {
    if (used + b.length > room && shown > 0) break;
    out.push(...b);
    used += b.length;
    shown += 1;
  }
  const hidden = blocks.length - shown;
  if (hidden > 0) out.push(`  … ${hidden} more ${what} — ${listCmd}`);
  out.push('', hint);
  return out.join('\n');
}

function errorScreen(title, data) {
  return ['  ═══ ' + title + ' ═══', '', `  ${RED}${untrusted(String(data.error), 200)}${RESET}`, '', `  ${DIM}press q to go back, r to retry${RESET}`].join('\n');
}

/** @param {{approvals?: object[], error?: string}} data */
function renderApprovals(data) {
  const { purchaseLines, reviewLines, withWarnings } = require('../harness-approvals');
  const noted = new Map(Object.entries(data?.warnings ?? {}));
  if (data && data.error) return errorScreen('Approvals', data);
  const q = (data && data.approvals) || [];
  const seller = (id) => marked(`seller ${u(id)}`, data.warnings?.[id]);
  /** The same where the owner decides something: they read it too when Junction41 didn't say. */
  const about = (id) => [`seller ${u(id)}`, markOrNotSaid(data.warnings?.[id])].filter(Boolean).join('  ');
  const head = ['  ═══ Approvals ═══', `  ${q.filter((e) => e.type !== 'notice').length} waiting`, ''];
  const blocks = [];
  if (!q.length) blocks.push([`  ${DIM}Nothing waits for approval.${RESET}`]);
  for (const e of q) {
    const lines = [];
    if (e.type === 'payment') {
      const what = e.kind === 'topup' ? `top-up #${u(e.topup)}` : 'first payment';
      lines.push(`  ${RED}PAYMENT ${e.txid ? 'NOT CREDITED' : 'UNKNOWN'}${RESET}  contract ${u(e.contractId || e.localId)}  ${what}  ${u(e.amount)} to ${u(e.to)}${e.txid ? `  sent as ${u(e.txid, 64)}: ${u(e.refused)}` : ''}`);
      lines.push(`    ${DIM}check the wallet, then: j41-dispatcher approvals payment ${u(e.contractId || e.localId)} <txid>${(e.choices || ['not_sent']).includes('not_sent') ? '|not-sent' : ''}${e.kind === 'topup' ? ` --topup ${u(e.topup)}` : ''}${RESET}`);
    } else if (e.type === 'notice') {
      lines.push(`  ${RED}NOT BOUGHT${RESET}  ${u(e.harness && (e.harness.name || e.harness.id), 20)}  ${u(e.reason)}  ${seller(e.seller)}`);
      lines.push(`    ${u(e.text, 4000)}`);
    } else if (e.type === 'pause') {
      lines.push(`  ${YELLOW}PAUSED${RESET}  contract ${u(e.contractId || e.localId)}  reason: ${u(e.reason)}  ${about(e.seller && e.seller.id)}`);
      lines.push(`    ${DIM}resolve: j41-dispatcher approvals resolve ${u(e.contractId || e.localId)} ${(e.choices || []).map((c) => u(c)).join('|')}${RESET}`);
    } else if (e.type === 'review' || e.asked?.mode === 'once') {
      lines.push(...(e.type === 'review' ? reviewLines : purchaseLines)(withWarnings(e, noted), u).map((line) => `  ${line}`), `    ${DIM}j41-dispatcher approvals approve|deny ${u(e.id)}${RESET}`);
    } else {
      const h = e.harness || {};
      const a = e.asked || {};
      const p = e.price || {};
      lines.push(`  ${YELLOW}ASKS${RESET}  ${pad(u(h.name || h.id, 20), 20)}  ${u(a.kind)}${dataset(a)} ${u(a.mode)} ${u(a.term ?? '-')}d  budget ${u(a.budget)}  first ${u(p.firstPayment)} ${u(p.currency || '')}  ${about(a.seller)}`);
      if (e.warning) lines.push(`    ${RED}BEFORE YOU APPROVE${RESET}: ${u(e.warning, 4000)}`);
      lines.push(`    ${DIM}${u(e.id)}  (${u(e.queueReason)}${e.termsChanged ? ', terms changed' : ''})  purpose: ${e.purpose ? `«harness-supplied: ${u(e.purpose, 200)}»` : '(none)'}${RESET}`);
      lines.push(`    ${DIM}j41-dispatcher approvals approve|deny ${u(e.id)}${RESET}`);
    }
    blocks.push(lines);
  }
  // The server's order is oldest first: what has waited longest is shown, and the rest is counted, never dropped silently.
  return fit(head, blocks, `  ${DIM}auto-refresh • q back • r refresh${RESET}`, rowsOf(data), 'approvals', 'j41-dispatcher approvals list');
}

/** 2B Task 5: a data contract (or request) names its one dataset; nothing for any other kind. */
const dataset = (c) => (c.kind === 'data' && c.datasetId ? ` dataset ${u(c.datasetId, 48)}` : '');
const stateColour = (s) => (s === 'active' ? GREEN : s === 'paused' || s === 'suspended' || s === 'requested' ? YELLOW : s === 'ended' ? DIM : '');

/** @param {{contracts?: object[], sold?: object[], error?: string, rows?: number}} data  contracts = you buy; sold = you sell */
function renderContracts(data) {
  if (data && data.error) return errorScreen('Contracts', data);
  const bought = (data && data.contracts) || [];
  const sold = (data && data.sold) || [];
  const rows = rowsOf(data);
  // Fixed lines: title, count, blank, two section titles + blanks + column headers (about 8), footer 2, "more" lines 2.
  const room = Math.max(2, rows - 14);
  const half = Math.floor(room / 2);
  const take = (list, n) => list.slice(0, n);
  const boughtShown = take(bought, sold.length ? Math.max(1, room - Math.min(sold.length, half)) : room);
  const soldShown = take(sold, Math.max(1, room - boughtShown.length));
  const noted = (account) => (markOf(data?.warnings?.[account]) ? `  ${markOf(data.warnings[account])}` : '');
  const lines = ['  ═══ Contracts ═══', `  ${bought.length} bought, ${sold.length} sold`, '', '  Contracts you buy', ''];
  if (!bought.length) lines.push(`  ${DIM}None.${RESET}`);
  else lines.push(`  ${DIM}ID                                    STATE      LISTING          SELLER           MODE          BALANCE / DEPOSITS${RESET}`);
  for (const c of boughtShown) {
    const flags = `${c.paused ? `  ${YELLOW}PAUSED${RESET}` : ''}${c.low ? `  ${YELLOW}LOW${RESET}` : ''}${c.paymentUnknown && c.paymentUnknown.length ? `  ${RED}PAYMENT UNKNOWN${RESET}` : c.paymentUnreported && c.paymentUnreported.length ? `  ${YELLOW}PAYMENT NOT CREDITED YET${RESET}` : c.unconfirmed ? `  ${YELLOW}PAYMENT NOT SEEN BY THE SELLER'S NODE${RESET}` : ''}`;
    lines.push(`  ${pad(u(c.localId, 40), 36)}  ${stateColour(c.state)}${pad(u(c.state, 9), 9)}${RESET}  ${pad(u(c.listing, 15), 15)}  ${pad(u(c.seller, 15), 15)}  ${pad(u(c.mode, 12), 12)}  ${u(c.balance)} / ${u(c.deposits)} ${u(c.currency || '')}${dataset(c) ? ` ${dataset(c)}` : ''}${flags}${noted(c.seller)}`);
  }
  if (bought.length > boughtShown.length) lines.push(`  … ${bought.length - boughtShown.length} more contracts you buy — j41-dispatcher contracts list`);
  lines.push('', '  Contracts you sell', '');
  if (!sold.length) lines.push(`  ${DIM}None.${RESET}`);
  else lines.push(`  ${DIM}ID                                    STATE      LISTING          BUYER            MODE          PRICE / REFUND YOU OWE${RESET}`);
  for (const c of soldShown) {
    lines.push(`  ${pad(u(c.localId, 40), 36)}  ${stateColour(c.state)}${pad(u(c.state, 9), 9)}${RESET}  ${pad(u(c.listing, 15), 15)}  ${pad(u(c.buyer, 15), 15)}  ${pad(u(c.mode, 12), 12)}  ${u(c.price)} ${u(c.currency || '')}  ${u(refundOwedText(c.refundOwed))}${dataset(c) ? ` ${dataset(c)}` : ''}${c.unconfirmed ? `  ${RED}PAYMENT NOT SEEN BY YOUR NODE${c.unconfirmed.closed === 'all' ? ', NO NEW CONTRACTS' : ''}${RESET}` : ''}${noted(c.buyer)}`);
  }
  if (sold.length > soldShown.length) lines.push(`  … ${sold.length - soldShown.length} more contracts you sell — j41-dispatcher contracts sold`);
  lines.push('', `  ${DIM}j41-dispatcher contracts end|topup|withdraw <id> • auto-refresh • q back • r refresh${RESET}`);
  return lines.join('\n');
}

const ownerCall = async (p) => require('../control-client').controlCall('GET', p, null, { port: require('../config-loader.js').loadDispatcherConfig().runtime.control_api_port });

/** Fetchers for runLiveScreen: the same routes the web dashboard reads. */
/** What is noted about these accounts, as account → warning. A dispatcher that doesn't know the address leaves the marks out. */
async function notedOf(accounts, call) {
  const asked = [...new Set(accounts.filter(Boolean))].slice(0, 100);
  if (!asked.length) return {};
  try { return Object.fromEntries((await call(`/v1/owner/warnings?accounts=${asked.map(encodeURIComponent).join(',')}`)).map((r) => [r.account, r.warning])); } catch { return {}; }
}
const fetchApprovals = async (call = ownerCall) => {
  const approvals = await call('/v1/owner/approvals');
  return { approvals, warnings: await notedOf(approvals.flatMap(require('../harness-approvals').namedIn), call) };
};
const fetchContracts = async (call = ownerCall) => {
  const [contracts, sold] = await Promise.all([call('/v1/owner/contracts'), call('/v1/owner/seller/contracts')]);
  return { contracts, sold, warnings: await notedOf([...contracts.map((c) => c.seller), ...sold.map((c) => c.buyer)], call) };
};

module.exports = { renderApprovals, renderContracts, fetchApprovals, fetchContracts };
