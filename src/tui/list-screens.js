'use strict';
/**
 * The menu's "Needs attention", "Sales" and "Refunds" (src/lists): a row is picked, and no number is typed. What is done with it is the
 * command that a person would run, so it asks and checks as that one does.
 */
const { ask, saleLine, notAskedLines, overdueLines } = require('../lists/command');
const { createLists } = require('../lists');
const { isOfSecondPayment } = require('../stranded-refunds');
const { untrusted } = require('../untrusted');
const { marked, markOrNotSaid, warningOf } = require('../warning-mark');

const BACK = '__back';
const WAIT_MS = 1500;
const u = (v, most = 200) => untrusted(v == null ? '-' : String(v), most);
const coins = (i) => (i.amount ? `${u(i.amount, 30)} ${u(i.currency ?? '', 20)}`.trim() : '');
/** Above a question: the mark of the other side, or that it isn't known. */
const markLines = (is, who) => [markOrNotSaid(warningOf(is), who)].filter(Boolean);

/** What needs the owner, for the number in the menu. The menu never waits long: files alone say it where the dispatcher takes its time. */
async function countAttention({ dir, port, call, waitMs = WAIT_MS }) {
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(resolve, waitMs, null); });
  try {
    const is = await Promise.race([ask('attention', {}, { dir, port, call }), late]) ?? await createLists({ dir }).attention();
    return is.items.length;
  } catch { return null; } finally { clearTimeout(timer); }
}

const REFUND_STEPS = {
  approve: { name: 'Send it', args: (r) => ['approve', r.key] },
  anyway: { name: 'Send it anyway: I know that I was paid, and that this address is the buyer\'s', args: (r) => ['approve', r.key, '--pay-unconfirmed'] },
  reject: { name: 'Don\'t send it', args: (r) => ['reject', r.key] },
  report: { name: 'It was paid: note its transaction', needsTxid: true, args: (r, txid) => ['report', r.key, txid] },
  not_these: { name: 'It is NOT this refund: send it', args: (r) => ['approve', r.key] },
  off: { name: 'Take it off this list', args: (r) => ['reject', r.key] },
  unblock: { name: 'It did NOT arrive: let it be sent again', args: (r) => ['unblock', r.key] },
};
/** What goes with a refund in this state. */
const STEPS_OF = {
  pending_approval: ['approve', 'reject'], held: ['anyway', 'reject'], maybe_paid: ['report', 'not_these', 'reject'], approved: ['approve', 'reject'], needs_review: ['report', 'reject'], blocked: ['report', 'unblock'], owner_pays: ['off'], not_found: ['report'], not_accepted: ['report'], lost: ['report'],
};
const STATE = {
  pending_approval: 'waits for your yes', held: 'held', maybe_paid: 'may be paid', approved: 'goes out', needs_review: 'pay it yourself', owner_pays: 'its owner pays', blocked: 'may have been sent', on_its_way: 'sent, waits for a block', lost: 'sent, and lost by the chain', not_recorded: 'sent', not_found: 'sent, not found', not_accepted: 'not accepted',
};

/**
 * @param {object} o
 * @param {(question: object) => Promise<object>} o.prompt - one question; throws where a person goes back
 * @param {(args: string[]) => Promise<*>} o.run - runs a command of this program
 * @param {string} o.dir @param {number} o.port
 * @param {object} [o.warnings] - warning-mark.js, for where no dispatcher runs
 */
function createListScreens({ prompt, run, dir, port, call, warnings, print = console.log, clear = console.clear }) {
  const look = (name, wishes) => ask(name, wishes, { dir, port, call, warnings });
  const pick = async (message, choices) => (await prompt({ type: 'list', name: 'picked', pageSize: 20, message, choices: [...choices, { name: '← Back', value: BACK }] })).picked;
  const pause = () => prompt({ type: 'input', name: 'ok', message: 'Press Enter or ESC to continue' });
  const say = (lines) => { for (const line of lines) print(`  ${line}`); };
  const head = (title) => { clear(); print(`\n  ═══ ${title} ═══\n`); };

  async function oneRefund(r) {
    head('A refund');
    say([`${coins(r)} to ${u(r.buyerName ?? r.buyer)}${r.agentId ? `, by ${u(r.agentId)}` : ''}`, ...markLines(r, 'buyer'), ...(r.buyer ? [`address ${u(r.buyer)}`] : []), u(r.text, 1000), '']);
    const steps = (STEPS_OF[r.state] ?? []).filter((step) => r.state !== 'blocked' || [r.do, r.or].some((command) => command?.includes(` ${step} `))); // only what works now
    const step = REFUND_STEPS[await pick('What do you want to do?', steps.map((value) => ({ name: REFUND_STEPS[value].name, value })))];
    if (!step) return;
    let txid = null;
    if (step.needsTxid) {
      txid = String((await prompt({ type: 'input', name: 'txid', message: 'Transaction that paid it:' })).txid ?? '').trim();
      if (!txid) return;
    }
    await run(['refunds', ...step.args(r, txid)]);
    await pause();
  }

  /** Shows a list again and again until the person goes back. */
  async function browse(title, name, empty, rowOf, open) {
    for (;;) {
      head(title);
      const { items, notAsked } = await look(name);
      if (!items.length) say([notAsked.length ? `${empty}, as far as could be seen.` : `${empty}.`]);
      say([...notAskedLines(notAsked), '', ...overdueLines(items)]);
      const picked = await pick(items.length ? 'Pick one:' : 'Go on:', items.map((item, value) => ({ name: rowOf(item), value })));
      if (picked === BACK) return;
      await open(items[picked]);
    }
  }

  async function oneThing(i) {
    if (i.about === 'refund') {
      const r = (await look('refunds')).items.find((x) => x.key === i.id);
      if (r) return oneRefund(r);
    }
    head('Needs attention');
    say([...(coins(i) ? [coins(i)] : []), u(i.text, 1000), ...markLines(i, ['purchase', 'data'].includes(i.about) ? 'seller' : 'buyer'), ...(i.until ? [`Until ${i.until}`] : []), ...(i.do ? ['', u(i.do, 300)] : []), '']);
    if (i.about !== 'purchase' || !i.do?.includes(' approvals ')) return pause();
    const answer = await pick('Your program asks. Do you buy it?', [{ name: 'Look at it first', value: 'show' }, { name: 'Yes, buy it', value: 'approve' }, { name: 'No', value: 'deny' }]);
    if (answer === BACK) return undefined;
    await run(answer === 'show' ? ['purchases', 'show', i.id] : ['approvals', answer, i.id]);
    return pause();
  }

  return {
    attention: () => browse('Needs attention', 'attention', 'Nothing needs you', (i) => marked(`${coins(i) ? `${coins(i)}  ` : ''}${u(i.text, 110)}`, i.warning), oneThing),
    refunds: () => browse('Refunds', 'refunds', 'No refunds wait', (r) => `${coins(r).padEnd(20)}  ${u(r.buyerName ?? r.buyer, 40)}  ${marked(`${STATE[r.state] ?? u(r.state, 30)}${isOfSecondPayment(r.key) ? ' (paid twice by the buyer)' : ''}`, r.warning)}`, oneRefund),
    async sales() {
      let next = null;
      for (;;) {
        head('Sales');
        const is = await look('sales', { next });
        say(is.items.length ? is.items.map(saleLine) : ['No sales.']);
        say(['', ...notAskedLines(is.notAsked)]);
        if (await pick('Sales:', is.next ? [{ name: 'Older ones', value: 'more' }] : []) === BACK) return;
        next = is.next;
      }
    },
  };
}

module.exports = { createListScreens, countAttention };
