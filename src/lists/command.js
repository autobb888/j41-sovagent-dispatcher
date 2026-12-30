'use strict';
/** `j41-dispatcher attention` and `sales`, and `refunds list --json`: the lists as text or as data. The running dispatcher is asked first; without it the files say what they can. */
const { controlCall } = require('../control-client');
const { untrusted } = require('../untrusted');
const { markOf, marked } = require('../warning-mark');
const { createLists } = require('./index');

const u = (v, most = 80) => untrusted(v == null ? '-' : String(v), most);
const minute = (at) => (at ? `${String(at).slice(0, 16).replace('T', ' ')} UTC` : null);

const FROM_RUNNING = {
  attention: (controlCall, o) => controlCall('GET', '/v1/owner/attention', null, o),
  sales: (controlCall, o, query) => controlCall('GET', `/v1/owner/sales?${query}`, null, o),
  refunds: (controlCall, o, query) => controlCall('GET', `/v1/owner/refunds?${query}`, null, o),
};

/** One list. It comes from the files where nothing answers, or where an older version is still running. */
async function ask(name, wishes = {}, { dir, port, warnings, call = controlCall }) {
  const query = new URLSearchParams(Object.entries(wishes).filter(([, v]) => v !== undefined && v !== false && v !== null).map(([k, v]) => [k, String(v)])).toString();
  try {
    return await FROM_RUNNING[name](call, { port }, query);
  } catch (e) {
    if (e.status === 400) throw new Error(e.message.replace(/^400: /, ''));
    const whyNot = e.status === 404 ? 'the dispatcher that runs is an older version: start it again' : !e.status ? 'the dispatcher isn\'t running' : `the dispatcher said ${u(e.message, 200)}`;
    return createLists({ dir, whyNot, warnings })[name](wishes);
  }
}

/** What couldn't be looked at, in as few lines as it takes. */
function notAskedLines(notAsked) {
  const whys = new Map();
  for (const { what, why } of notAsked) whys.set(why, [...(whys.get(why) ?? []), what]);
  return [...whys].map(([why, whats]) => `Not looked at: ${whats.join(', ')} (${why}).`);
}

/** Above the list: how many complaints wait although their time is over. A single one says it itself. */
function overdueLines(items) {
  const n = items.filter((i) => i.isOverdue).length;
  return n > 1 ? [`${n} complaints wait for your answer, and their time is over.`] : [];
}

function attentionLines({ items, notAsked }) {
  const lines = items.length ? [`${items.length} ${items.length === 1 ? 'thing needs' : 'things need'} you:`, ''] : [notAsked.length ? 'Nothing needs you, as far as could be seen.' : 'Nothing needs you.'];
  lines.push(...overdueLines(items));
  for (const i of items) {
    lines.push(`${i.amount ? `${u(i.amount)} ${u(i.currency ?? '')}  ` : ''}${u(i.text, 1000)}${i.agentId ? `  [${u(i.agentId)}]` : ''}${i.until ? `  Until ${minute(i.until)}.` : ''}`, ...(markOf(i.warning) ? [`    ${['purchase', 'review', 'data'].includes(i.about) ? 'The seller' : 'The buyer'}: ${markOf(i.warning)}`] : []), ...(i.do ? [`    ${u(i.do, 300)}`] : []), '');
  }
  return [...lines, ...notAskedLines(notAsked)];
}

const STATE = { requested: 'ordered', accepted: 'taken', in_progress: 'running', delivered: 'delivered', completed: 'done', disputed: 'in dispute', rework: 'done again', cancelled: 'cancelled', resolved: 'dispute over', resolved_rejected: 'dispute refused' };
const KIND = { work: 'work', data: 'data', gpu: 'GPU', model: 'model' };
const saleLine = (s) => `${(minute(s.at) ?? '-').padEnd(20)}  ${KIND[s.what].padEnd(5)}  ${u(s.agentId).padEnd(14)}  ${`${u(s.price)} ${u(s.currency ?? '')}`.padEnd(18)}  ${(s.paid ? 'paid' : 'not paid').padEnd(8)}  ${u(STATE[s.state] ?? s.state)}${s.paidBack ? `, ${u(s.paidBack)} paid back` : ''}  ${u(s.buyer)}  ${marked(s.id, s.warning)}`;

function salesLines({ items, next, notAsked }, more) {
  return [...(items.length ? items.map(saleLine) : ['No sales.']), ...(next ? ['', `There are more: ${more(next)}`] : []), ...(notAsked.length ? ['', ...notAskedLines(notAsked)] : [])];
}

/** Every sale has an amount, a buyer and a job, so the printed row says as much as the data. */
async function runListCommand(name, o, { io = console, dir, port, warnings, call }) {
  const wishes = name === 'sales' ? { since: o.since, next: o.next, limit: o.limit } : name === 'refunds' ? { all: o.all } : {};
  const is = await ask(name, wishes, { dir, port, warnings, call });
  if (o.json) { io.log(JSON.stringify(is, null, 2)); return is; }
  const lines = name === 'attention' ? attentionLines(is) : salesLines(is, (next) => `j41-dispatcher sales${o.since ? ` --since ${u(o.since, 30)}` : ''} --next ${next}`);
  for (const line of lines) io.log(line);
  return is;
}

module.exports = { ask, runListCommand, attentionLines, overdueLines, salesLines, notAskedLines, saleLine, STATE, minute, u };
