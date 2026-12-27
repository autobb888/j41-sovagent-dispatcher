'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { renderApprovals, renderContracts, fetchApprovals, fetchContracts } = require('../src/tui/owner-screens');
const { runLiveScreen } = require('../src/tui/live-screen');
const { mainMenuChoices } = require('../src/dashboard');
const { NOT_SAID } = require('../src/warning-mark');

const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

const PURCHASE = {
  id: 'ap-1', type: 'purchase', harness: { id: 'h1', name: 'Harness One' }, asked: { kind: 'model', mode: 'metered_term', term: 30, budget: '5', seller: 'iSeller' },
  price: { firstPayment: '2', currency: 'VRSCTEST' }, purpose: 'summarise the logs', queueReason: 'no rule', termsChanged: true,
};
const PAYMENT = { id: 'ap-2', type: 'payment', kind: 'topup', topup: 1, contractId: 'c-9', amount: '3', to: 'iSeller' };
const PAUSE = { id: 'ap-3', type: 'pause', contractId: 'c-8', reason: 'seller_unreachable', seller: { id: 'iSeller' }, choices: ['resume', 'end'] };

test('Approvals: a purchase, an unknown payment and a pause render with their commands', () => {
  const out = plain(renderApprovals({ approvals: [PURCHASE, PAYMENT, PAUSE] }));
  assert.match(out, /Approvals/);
  assert.match(out, /Harness One.*model metered_term 30d.*budget 5.*first 2 VRSCTEST.*seller iSeller/);
  assert.match(out, /terms changed/);
  assert.match(out, /approvals approve\|deny ap-1/);
  assert.match(out, /PAYMENT UNKNOWN.*c-9.*top-up #1/);
  assert.match(out, /approvals payment c-9 <txid>\|not-sent/);
  assert.match(out, /PAUSED.*c-8.*seller_unreachable/);
  assert.match(out, /approvals resolve c-8 resume\|end/);
  assert.match(out, /3 waiting/);
});

test('Approvals: empty, error, and harness text cannot repaint the screen', () => {
  assert.match(plain(renderApprovals({ approvals: [] })), /Nothing waits for approval\./);
  assert.match(plain(renderApprovals({ error: 'The dispatcher is not answering' })), /not answering/);
  const evil = plain(renderApprovals({ approvals: [{ ...PURCHASE, purpose: 'x\x1b[2J\x1b[Hgotcha\nFAKE LINE', harness: { id: 'h', name: '\x1b[31mred' } }] }));
  assert.ok(!evil.includes('\x1b'));
  assert.ok(!/^FAKE LINE/m.test(evil));
  const asWritten = plain(renderApprovals({ approvals: [{ ...PURCHASE, purpose: 'rows &lt; 5 &amp; &quot;&amp;lt;&quot;, it&#39;s\x1b[2J' }] })); // as the dispatcher gives it, escaped for a page
  assert.match(asWritten, /purpose: «harness-supplied: rows < 5 & "&lt;", it's \[2J»/);
});

test('the mark of a seller and of a buyer stands after their name, and an older dispatcher without the address changes nothing', async () => {
  const warning = [{ kind: 'stopped', text: 'Stopped by Junction41' }];
  const answers = { '/v1/owner/approvals': [PURCHASE, PAUSE], '/v1/owner/contracts': [{ localId: 'c-1', state: 'active', seller: 'iSeller' }], '/v1/owner/seller/contracts': [{ localId: 'c-2', state: 'active', buyer: 'iBuyer' }] };
  const asked = [];
  const call = async (at) => { if (answers[at]) return answers[at]; asked.push(at); return [{ account: 'iSeller', warning }, { account: 'iBuyer', warning }]; };
  const marks = (text) => plain(text).split('[!] Warning: Stopped by Junction41').length - 1;
  assert.equal(marks(renderApprovals(await fetchApprovals(call))), 2);
  assert.equal(marks(renderContracts(await fetchContracts(call))), 2);
  assert.deepEqual(asked, ['/v1/owner/warnings?accounts=iSeller', '/v1/owner/warnings?accounts=iSeller,iBuyer']);
  const old = async (at) => { if (answers[at]) return answers[at]; throw new Error('404'); };
  const text = plain(renderApprovals(await fetchApprovals(old)));
  assert.equal(marks(text), 0);
  assert.equal(text.split(NOT_SAID).length, 3, `where the owner decides, it says that it doesn\'t know: ${text}`);
  assert.doesNotMatch(plain(renderContracts(await fetchContracts(old))), /didn't say/, 'and beside a name in a list nothing');
});

test('Contracts: the refund a seller owes is shown, or "not reported until settlement" when it is not known', () => {
  const sold = [
    { localId: 'S1', state: 'ended', listing: 'svc-2', buyer: 'iBuyer', mode: 'pass', price: '1', currency: 'VRSCTEST', refundOwed: { atSettlement: '1.25', lateTopUps: null } },
    { localId: 'S2', state: 'active', listing: 'svc-3', buyer: 'iBuyer', mode: 'pass', price: '1', currency: 'VRSCTEST', refundOwed: { atSettlement: null, lateTopUps: null } },
    { localId: 'S3', state: 'ended', listing: 'svc-4', buyer: 'iBuyer', mode: 'pass', price: '1', currency: 'VRSCTEST', refundOwed: { atSettlement: '0', lateTopUps: null } },
  ];
  const out = plain(renderContracts({ contracts: [], sold }));
  assert.match(out, /REFUND YOU OWE/);
  assert.match(out, /S1.*1\.25 owed at settlement/);
  assert.match(out, /S2.*not reported until settlement/);
  assert.match(out, /S3.*none at settlement/);
});

test('Contracts: bought and sold sides render from fixtures', () => {
  const out = plain(renderContracts({
    contracts: [{ localId: 'L1abcdefgh', state: 'active', listing: 'svc-1', seller: 'iSeller', mode: 'metered_term', balance: '2', deposits: '5', currency: 'VRSCTEST', low: true, paymentUnknown: [{}] },
      { localId: 'L2', state: 'paused', paused: { reason: 'x' }, listing: 'svc-3', seller: 'iS3', mode: 'pass', balance: null, deposits: null }],
    sold: [{ localId: 'S1', state: 'active', listing: 'svc-2', buyer: 'iBuyer', mode: 'pass', price: '1', currency: 'VRSCTEST' }],
  }));
  assert.match(out, /Contracts you buy/);
  assert.match(out, /L1abcdefgh\s+active\s+svc-1\s+iSeller\s+metered_term\s+2 \/ 5 VRSCTEST\s+LOW\s+PAYMENT UNKNOWN/);
  assert.match(out, /L2\s+paused.*PAUSED/);
  assert.match(out, /Contracts you sell/);
  assert.match(out, /S1\s+active\s+svc-2\s+iBuyer\s+pass\s+1 VRSCTEST/);
  assert.match(plain(renderContracts({ contracts: [], sold: [] })), /None\.[\s\S]*None\./);
  assert.match(plain(renderContracts({ error: 'boom' })), /boom/);
});

test('the fetchers read the same owner routes the web dashboard does', async () => {
  const calls = [];
  const call = async (p) => { calls.push(p); return []; };
  await fetchApprovals(call);
  await fetchContracts(call);
  assert.deepEqual(calls, ['/v1/owner/approvals', '/v1/owner/contracts', '/v1/owner/seller/contracts']);
});

test('a live screen draws the Approvals screen from a fetcher and quits on q', async () => {
  const stdin = new EventEmitter();
  let drawn = '';
  const done = runLiveScreen({ stdin, intervalMs: 1e6, render: renderApprovals, fetch: () => fetchApprovals(async () => [PAYMENT]), write: (s) => { drawn += s; }, clear: () => {}, setInterval: () => 1, clearInterval: () => {} });
  await new Promise((r) => setImmediate(r));
  stdin.emit('data', 'q');
  await done;
  assert.match(plain(drawn), /PAYMENT UNKNOWN/);
});

test('the main menu offers both screens', () => {
  const values = mainMenuChoices().map((c) => c.value);
  assert.ok(values.includes('approvals'));
  assert.ok(values.includes('contracts'));
});

const many = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const purchase = (i) => ({ ...PURCHASE, id: `ap-${String(i).padStart(3, '0')}` });

test('Approvals: 500 pending stay within the terminal, oldest first, with the count and a "more" line', () => {
  for (const rows of [24, 40]) {
    const out = plain(renderApprovals({ approvals: many(500, purchase), rows }));
    const lines = out.split('\n');
    assert.ok(lines.length <= rows, `${lines.length} lines for ${rows} rows`);
    assert.match(lines[1], /500 waiting/);
    assert.match(out, /ap-000/);
    assert.ok(!out.includes('ap-499'));
    const shown = (out.match(/approvals approve\|deny/g) || []).length;
    assert.match(out, new RegExp(`… ${500 - shown} more approvals — j41-dispatcher approvals list`));
    assert.match(lines[lines.length - 1], /q back/);
  }
  assert.ok(plain(renderApprovals({ approvals: [], rows: 24 })).split('\n').length <= 24);
  assert.ok(!/more approvals/.test(plain(renderApprovals({ approvals: many(2, purchase), rows: 40 }))));
});

test('Approvals: unknown terminal height still caps (24 rows)', () => {
  const lines = plain(renderApprovals({ approvals: many(500, purchase) })).split('\n');
  assert.ok(lines.length <= Math.max(24, process.stdout.rows || 0));
});

test('Contracts: 500 on each side stay within the terminal and name the hidden counts', () => {
  const c = (i) => ({ localId: `c-${i}`, state: 'active', listing: 'l', seller: 's', buyer: 'b', mode: 'pass', balance: '1', deposits: '2', price: '1' });
  const out = plain(renderContracts({ contracts: many(500, c), sold: many(500, c), rows: 30 }));
  const lines = out.split('\n');
  assert.ok(lines.length <= 30, `${lines.length}`);
  assert.match(lines[1], /500 bought, 500 sold/);
  assert.match(out, /… \d+ more contracts you buy — j41-dispatcher contracts list/);
  assert.match(out, /… \d+ more contracts you sell — j41-dispatcher contracts sold/);
  assert.match(lines[lines.length - 1], /q back/);
  assert.ok(plain(renderContracts({ contracts: [], sold: [], rows: 30 })).split('\n').length <= 30);
});

test('2B Task 5: the TUI names a data contract\'s dataset on both sides, and the dataset a data request asks for', () => {
  const out = plain(renderContracts({
    contracts: [{ localId: 'L1', state: 'active', listing: 'svc-data', kind: 'data', datasetId: 'orchard', seller: 'iSeller', mode: 'metered_term', balance: '2', deposits: '5', currency: 'VRSCTEST' },
      { localId: 'L2', state: 'active', listing: 'svc-1', kind: 'model', datasetId: null, seller: 'iSeller', mode: 'pass', balance: '2', deposits: '5', currency: 'VRSCTEST' }],
    sold: [{ localId: 'S1', state: 'active', listing: 'svc-data', kind: 'data', datasetId: 'pears', buyer: 'iBuyer', mode: 'pass', price: '1', currency: 'VRSCTEST', refundOwed: { atSettlement: null } }],
  }));
  assert.match(out, /L1\s+active.*VRSCTEST\s+dataset orchard/);
  assert.doesNotMatch(out.split('\n').find((l) => /L2/.test(l)), /dataset/);
  assert.match(out, /S1\s+active.*dataset pears/);
  const ask = plain(renderApprovals({ approvals: [{ ...PURCHASE, asked: { ...PURCHASE.asked, kind: 'data', datasetId: 'orchard' } }] }));
  assert.match(ask, /Harness One\s+data dataset orchard metered_term 30d/);
  assert.doesNotMatch(plain(renderApprovals({ approvals: [PURCHASE] })), /dataset/);
});
