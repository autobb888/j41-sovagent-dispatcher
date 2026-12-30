'use strict';
/**
 * The owner's CLI twins of the buyer-side and read-only owner routes (stage 1E Task 2): the contracts you buy through
 * this dispatcher, top-up, end, dispute withdrawal, spend, seller capacity and the live event stream. Every command is
 * a client of the running dispatcher's control server (src/control-client.js); test/cli-parity.test.js fails when an
 * owner route has no command.
 *
 * The system map stamps each literal `controlCall(METHOD, path)` as reaching dispatcher-control: keep the method a
 * string literal and the path a literal or template.
 */

const { untrusted } = require('./untrusted.js');
const { marked, NOBODY_ASKED } = require('./warning-mark.js');

const u = (v, max = 80) => untrusted(v == null ? '?' : String(v), max);

/** The refund a seller owes, as the web page words it: from the record's refundOwed, once settled. */
function refundOwedText(r) {
  const at = r && typeof r === 'object' ? r.atSettlement : null;
  if (at === null || at === undefined) return 'not reported until settlement';
  return at === '0' ? 'none at settlement' : `${at} owed at settlement`;
}

/** 2B Task 5: a data contract's listing, with the one dataset it is on. */
const listingOf = (c) => `${u(c.listing)}${c.kind === 'data' && c.datasetId ? ` dataset ${u(c.datasetId)}` : ''}`;

function printContract(io, c) {
  const paused = c.paused ? `  PAUSED (${u(c.paused.reason)})` : '';
  io.log(`${u(c.localId)}  ${u(c.state)}  ${listingOf(c)}  seller ${marked(u(c.seller), c.warning)}  ${u(c.mode)}  balance ${u(c.balance ?? '-')} of ${u(c.deposits ?? '-')} ${u(c.currency || '')}${c.low ? '  LOW' : ''}${paused}`);
  // Wiring fix wave (audit 5): money that went out and is not credited is always said, with what to do.
  const what = (p) => (p.kind === 'topup' ? `top-up #${u(p.topup)}` : 'first payment');
  for (const p of c.paymentUnreported || []) io.log(`    PAYMENT NOT CREDITED YET: ${what(p)} of ${u(p.amount)}, sent as ${u(p.txid)}; reported ${u(p.attempts)} time(s), Junction41's last answer: ${u(p.answer || 'none')}; it is reported again`);
  if (c.unconfirmed) io.log(`    PAYMENT NOT SEEN BY THE SELLER'S NODE: ${u(c.unconfirmed.text, 4000)}`);
  if (c.closing && c.closing.status === 'not_signed') io.log(`    the closing checkpoint was not signed by both${c.closing.reason ? ` (${u(c.closing.reason)})` : ''}: Junction41 settles from the last one${c.closing.last ? `, ${u(c.closing.last.units)} units at ${u(c.closing.last.price)}` : ' (none was signed)'}`);
  if ((c.paymentUnknown || []).length) io.log(`    PAYMENT WAITS FOR YOU: ${c.paymentUnknown.map(what).join(', ')} — j41-dispatcher approvals list`);
}

/** `j41-dispatcher contracts list|sold|end|topup|withdraw|capacity`. Seller disputes and answers live in access-contract-seller.js. */
async function runOwnerContractsAction(action, args = [], o = {}, io = console, { warnings = NOBODY_ASKED, ...opts } = {}) {
  const { controlCall } = require('./control-client');
  const show = (data) => { if (o.json) { io.log(JSON.stringify(data)); return true; } return false; };
  const id = args[0];
  switch (action) {
    case 'list': {
      const list = await warnings.add(await controlCall('GET', '/v1/owner/contracts', null, opts), (c) => c.seller);
      if (show(list)) return list;
      if (!list.length) io.log('No contracts bought through this dispatcher.');
      for (const c of list) printContract(io, c);
      return list;
    }
    case 'sold': {
      const list = await warnings.add(await controlCall('GET', '/v1/owner/seller/contracts', null, opts), (c) => c.buyer);
      if (show(list)) return list;
      if (!list.length) io.log('No contracts sold through this dispatcher.');
      for (const c of list) {
        io.log(`${u(c.localId)}  ${u(c.state)}  ${listingOf(c)}  buyer ${marked(u(c.buyer), c.warning)}  ${u(c.mode)}  ${u(c.price ?? '-')} ${u(c.currency || '')}  (${u(c.agentId)})  refund you owe: ${u(refundOwedText(c.refundOwed))}`);
        if (c.unconfirmed) io.log(`    PAYMENT NOT SEEN BY YOUR NODE: ${u(c.unconfirmed.text, 4000)}`);
      }
      return list;
    }
    case 'end': {
      if (!id) throw new Error(o.sold === true ? 'contracts end --sold <contract-id>' : 'contracts end <contract-id>');
      // 2B final fix wave (I2): a contract this dispatcher sold is ended by the seller.
      const endSold = async () => {
        const s = await controlCall('POST', `/v1/owner/seller/contracts/${encodeURIComponent(id)}/end`, null, opts);
        if (!show(s)) {
          io.log(`Contract ${u(id)}: ended by the seller (seller_revoked), ${u(s && s.state)}. Junction41 refunds the buyer at settlement: `
            + 'a pass its unused time, pro rata; a metered contract its unspent balance.');
          if (s && s.acknowledged) {
            io.log('Your node never confirmed its payment. You have answered for that: it holds up no new contract any more. '
              + 'A refund of that payment is still held until your node shows it, or until you approve it: refunds list');
          }
        }
        return s;
      };
      // 2B fix wave 2, minor (c): --sold names the side. A dispatcher that holds both (its own buyer and seller) ends the
      // side it bought without it.
      if (o.sold === true) return endSold();
      let r;
      try {
        r = await controlCall('POST', `/v1/owner/contracts/${encodeURIComponent(id)}/end`, null, opts);
      } catch (e) {
        if (!(e && e.status === 404 && e.code === 'unknown_contract')) throw e;
        return endSold(); // no contract bought with that id
      }
      if (!show(r)) io.log(`Contract ${u(id)}: ended. An open dispute stays open until it is found; withdraw it with: contracts withdraw ${u(id)}`);
      return r;
    }
    case 'topup': {
      const amount = args[1];
      if (!id || !amount) throw new Error('contracts topup <contract-id> <amount>');
      // Fable fix A1: --force tops up a paused or disputed contract anyway.
      const r = await controlCall('POST', `/v1/owner/contracts/${encodeURIComponent(id)}/topup`, { amount: String(amount), ...(o.force === true ? { force: true } : {}) }, opts);
      if (!show(r)) io.log(`Contract ${u(id)}: topped up by ${u(amount)}${r && r.txid ? ` (${u(r.txid)})` : ''}.`);
      return r;
    }
    case 'withdraw': {
      if (!id) throw new Error('contracts withdraw <contract-id>');
      const r = await controlCall('POST', `/v1/owner/contracts/${encodeURIComponent(id)}/dispute/withdraw`, null, opts);
      if (!show(r)) io.log(`Contract ${u(id)}: the dispute is withdrawn.`);
      return r;
    }
    case 'capacity': {
      const r = await controlCall('GET', '/v1/owner/seller/capacity', null, opts);
      if (!show(r)) io.log(JSON.stringify(r, null, 2));
      return r;
    }
    default:
      return undefined;
  }
}

/** `j41-dispatcher spend`: what the harnesses spent and what the limits leave. */
async function runSpendCommand(o = {}, io = console, opts = {}) {
  const { controlCall } = require('./control-client');
  const r = await controlCall('GET', '/v1/owner/spend', null, opts);
  io.log(o.json ? JSON.stringify(r) : JSON.stringify(r, null, 2));
  return r;
}

/**
 * `j41-dispatcher events [--count n] [--earlier]`: the control bus, one line per event, until Ctrl-C (or n events). `earlier`: first what the bus still has.
 * Somebody at a terminal who doesn't ask for that is told that this shows what comes. A script reads events and nothing else.
 */
async function runEventsCommand(o = {}, io = console, { isTerminal = false, ...opts } = {}) {
  const { controlStream } = require('./control-client');
  const max = o.count !== undefined ? Number(o.count) : Infinity;
  if (!(max >= 1)) throw new Error('--count is a number of events, 1 or more');
  let seen = 0;
  const onOpen = () => { if (isTerminal && !o.json && !o.earlier) io.log('What happens from now on. What was before: j41-dispatcher events --earlier'); };
  await controlStream('GET', '/v1/owner/events', (e) => {
    seen += 1;
    io.log(o.json ? JSON.stringify(e) : `${u(e.seq ?? '')}  ${u(e.ts ? new Date(e.ts).toISOString() : '')}  ${u(e.type)}  ${u(JSON.stringify((({ seq, ts, type, ...rest }) => rest)(e)), 300)}`);
    return seen < max;
  }, { ...opts, onOpen, ...(o.earlier && { after: 0 }) });
  return seen;
}

module.exports = { refundOwedText, runOwnerContractsAction, runSpendCommand, runEventsCommand };
