'use strict';
// Fable fixes A2 and A5: the web dashboard's money actions ask the owner before anything is sent, in words that name the
// amount and the seller; a resume that takes the seller's count says so and asks too; accepting a dispute says what it
// does not do. The page's own logic in a fake DOM (as test/web-dashboard.test.js): the order of confirm() and fetch is
// recorded, so "asked first" is checked, not assumed.
const test = require('node:test');
const assert = require('node:assert/strict');

const app = require('../src/web/app.js');

class El {
  constructor(tag) { this.tag = tag; this.attrs = {}; this.kids = []; this.parent = null; this.value = ''; this.className = ''; this._text = null; }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'value') this.value = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  appendChild(c) { c.parent = this; this.kids.push(c); return c; }
  removeChild(c) { this.kids = this.kids.filter((k) => k !== c); c.parent = null; return c; }
  get firstChild() { return this.kids[0] || null; }
  set textContent(v) { this.kids = []; this._text = String(v); }
  get textContent() { return this._text !== null && !this.kids.length ? this._text : this.kids.map((k) => (k.tag === '#text' ? k.text : k.textContent)).join(''); }
  closest(tag) { for (let n = this; n; n = n.parent) if (n.tag === tag) return n; return null; }
  all(f, out = []) { for (const k of this.kids) { if (k.tag !== '#text') { if (f(k)) out.push(k); k.all(f, out); } } return out; }
  querySelectorAll(sel) { const tags = sel.split(',').map((x) => x.trim()); return this.all((n) => tags.includes(n.tag)); }
  querySelector(sel) { const m = /^\[data-role="([^"]+)"\]$/.exec(sel); return m ? this.all((n) => n.attrs['data-role'] === m[1])[0] || null : null; }
}
const jsonRes = (status, body) => ({ ok: status < 400, status, json: async () => body });
const tick = () => new Promise((r) => setImmediate(r));
const flushAll = async () => { for (let i = 0; i < 8; i += 1) await tick(); };

/** A signed-in page whose GETs answer from `data` (path → data) and whose every confirm() and POST is logged, in order. */
function page(data, { answers = {} } = {}) {
  const els = {};
  const log = [];
  const pg = { els, log, confirmAnswer: true };
  const doc = {
    getElementById: (id) => (els[id] = els[id] || new El('div')),
    createElement: (t) => new El(t), createTextNode: (text) => ({ tag: '#text', text: String(text), parent: null }),
    addEventListener(type, fn) { this.click = fn; }, activeElement: null,
  };
  const store = new Map([['j41_dashboard_session', 'a'.repeat(64)]]);
  const win = {
    location: { hash: '', pathname: '/' }, history: { replaceState() {} },
    sessionStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) },
    confirm: (msg) => { log.push(['confirm', String(msg)]); return pg.confirmAnswer; },
    setInterval: () => 0, setTimeout: () => {}, AbortController, TextDecoder, addEventListener: () => {},
    fetch: async (p, init) => {
      if (p === '/v1/owner/events') return jsonRes(200, {});
      if (init.method !== 'GET') { log.push(['send', init.method, p, init.body ? JSON.parse(init.body) : undefined]); return jsonRes(200, { data: answers[p] || { ok: true } }); }
      return jsonRes(200, { data: data[p] || [] });
    },
  };
  pg.click = (el) => doc.click({ target: el });
  pg.boot = async (panel) => {
    const c = app.boot(doc, win);
    await c.ready;
    c.state.panel = panel;
    await c.load(false);
    pg.c = c;
    return c;
  };
  pg.button = (what, choice) => els.root.all((n) => n.attrs['data-do'] === what && (!choice || n.attrs['data-choice'] === choice))[0];
  pg.sends = () => log.filter((x) => x[0] === 'send');
  pg.confirms = () => log.filter((x) => x[0] === 'confirm');
  return pg;
}

const SELLER = 'iSeLLerForConfirmTestxxxxxxxxxxx';

test('fix A5: Top up asks first, naming the amount and the seller; cancelled, nothing is sent', async () => {
  const pg = page({ '/v1/owner/contracts': [{ localId: 'c1', agentId: 'a', state: 'active', seller: SELLER, listing: 'l', mode: 'metered_term', currency: 'VRSCTEST' }] });
  await pg.boot('contracts');
  pg.els.root.all((n) => n.attrs['data-role'] === 'topup')[0].value = '2.5';
  pg.confirmAnswer = false;
  pg.click(pg.button('topup'));
  await flushAll();
  assert.equal(pg.confirms().length, 1, 'asked');
  assert.match(pg.confirms()[0][1], /2\.5/);
  assert.ok(pg.confirms()[0][1].includes(SELLER), pg.confirms()[0][1]);
  assert.deepEqual(pg.sends(), [], 'cancelled: nothing sent');
  pg.confirmAnswer = true;
  pg.click(pg.button('topup'));
  await flushAll();
  const at = pg.log.findIndex((x) => x[0] === 'send');
  assert.deepEqual(pg.log[at], ['send', 'POST', '/v1/owner/contracts/c1/topup', { amount: '2.5' }], 'the web never sends force');
  assert.equal(pg.log[at - 1][0], 'confirm', 'the confirm came before the request');
  pg.c.stopEvents();
});

test('fix A5: "not sent" on an unknown payment asks first, naming the amount and the seller; cancelled, nothing is sent', async () => {
  const pg = page({ '/v1/owner/approvals': [{ id: 'payment_x_t0', type: 'payment', localId: 'ab'.repeat(32), contractId: 'c1', kind: 'topup', topup: 0, amount: '1.5', to: 'RPayAddr', seller: SELLER, choices: ['txid', 'not_sent'] }] });
  await pg.boot('approvals');
  pg.confirmAnswer = false;
  pg.click(pg.button('payment-notsent'));
  await flushAll();
  assert.equal(pg.confirms().length, 1);
  assert.match(pg.confirms()[0][1], /1\.5/);
  assert.ok(pg.confirms()[0][1].includes(SELLER), pg.confirms()[0][1]);
  assert.deepEqual(pg.sends(), []);
  pg.confirmAnswer = true;
  pg.click(pg.button('payment-notsent'));
  await flushAll();
  const at = pg.log.findIndex((x) => x[0] === 'send');
  assert.deepEqual(pg.log[at], ['send', 'POST', '/v1/owner/contracts/c1/payment', { sent: false, topup: 0 }]);
  assert.equal(pg.log[at - 1][0], 'confirm');
  pg.c.stopEvents();
});

const LABEL = 'Resume and accept the seller\'s count: 1021 units, 21 more than yours';
const PAUSE = {
  id: 'pause_x', type: 'pause', localId: 'ab'.repeat(32), contractId: 'c1', reason: 'divergence', seller: { id: SELLER }, buyerUnits: 1000, sellerUnits: 1021,
  choices: ['resume_accept_seller_count', 'resume_checkpoint', 'end'], countGap: { ownUnits: 1000, sellerUnits: 1021, extraUnits: 21 }, labels: { resume_accept_seller_count: LABEL },
};

test('fix A2: the choice that takes the seller\'s count is shown with the server\'s label, in Approvals and on the contract', () => {
  const texts = (node) => { const out = []; const walk = (n) => { if (n.tag === '#text') out.push(n.text); (n.children || []).forEach(walk); }; walk(node); return out; };
  const buttons = (node) => { const out = []; const walk = (n) => { if (n.tag === 'button') out.push(n); (n.children || []).forEach(walk); }; walk(node); return out; };
  const inApprovals = buttons(app.renderApprovals([PAUSE])).find((b) => b.attrs['data-choice'] === 'resume_accept_seller_count');
  assert.deepEqual(texts(inApprovals), [LABEL]);
  assert.equal(buttons(app.renderApprovals([PAUSE])).some((b) => b.attrs['data-choice'] === 'resume'), false, 'no plain resume');
  const view = app.renderContracts([{ localId: PAUSE.localId, id: 'c1', state: 'paused', paused: { reason: 'divergence' } }], [], [],
    { pauses: app.pauseChoices([PAUSE]), pauseLabels: app.pauseLabels([PAUSE]) });
  const onContract = buttons(view).find((b) => b.attrs['data-choice'] === 'resume_accept_seller_count');
  assert.deepEqual(texts(onContract), [LABEL]);
});

test('fix A2: choosing to take the seller\'s count asks first, with the label; cancelled, nothing is sent', async () => {
  const pg = page({ '/v1/owner/approvals': [PAUSE] });
  await pg.boot('approvals');
  pg.confirmAnswer = false;
  pg.click(pg.button('resolve', 'resume_accept_seller_count'));
  await flushAll();
  assert.equal(pg.confirms().length, 1);
  assert.ok(pg.confirms()[0][1].includes(LABEL), pg.confirms()[0][1]);
  assert.deepEqual(pg.sends(), []);
  pg.confirmAnswer = true;
  pg.click(pg.button('resolve', 'resume_accept_seller_count'));
  await flushAll();
  const at = pg.log.findIndex((x) => x[0] === 'send');
  assert.deepEqual(pg.log[at], ['send', 'POST', '/v1/owner/contracts/c1/pause-resolution', { choice: 'resume_accept_seller_count' }]);
  assert.equal(pg.log[at - 1][0], 'confirm');
  pg.c.stopEvents();
});

test('fix A2: accepting a dispute tells the seller\'s owner it records agreement and does not lower the ledger', async () => {
  const pg = page({ '/v1/owner/seller/disputes': [{ disputeId: 'd-1', agentId: 'agent-s', contractId: 's1', buyerUnits: 10, sellerUnits: 12, deadlineAt: null }] },
    { answers: { '/v1/owner/seller/contracts/s1/answer': { state: 'found_buyer', note: 'Accepting records your agreement; it does not lower your ledger.' } } });
  await pg.boot('contracts');
  pg.click(pg.button('answer-accept'));
  await flushAll();
  assert.deepEqual(pg.sends()[0], ['send', 'POST', '/v1/owner/seller/contracts/s1/answer', { answer: 'accept' }]);
  assert.match(pg.els.notice.textContent, /Accepting records your agreement; it does not lower your ledger\./);
  pg.c.stopEvents();
});

const CP_LABEL = 'Resume from the seller\'s checkpoint: 1021 units, 21 more than yours';
const CP_PAUSE = { ...PAUSE, labels: { ...PAUSE.labels, resume_checkpoint: CP_LABEL } };

test('fix A2: resume_checkpoint past the buyer\'s count shows its label, asks first, and sends acceptSellerCount only once confirmed', async () => {
  const texts = (node) => { const out = []; const walk = (n) => { if (n.tag === '#text') out.push(n.text); (n.children || []).forEach(walk); }; walk(node); return out; };
  const buttons = (node) => { const out = []; const walk = (n) => { if (n.tag === 'button') out.push(n); (n.children || []).forEach(walk); }; walk(node); return out; };
  assert.deepEqual(texts(buttons(app.renderApprovals([CP_PAUSE])).find((b) => b.attrs['data-choice'] === 'resume_checkpoint')), [CP_LABEL]);
  const pg = page({ '/v1/owner/approvals': [CP_PAUSE] });
  await pg.boot('approvals');
  pg.confirmAnswer = false;
  pg.click(pg.button('resolve', 'resume_checkpoint'));
  await flushAll();
  assert.equal(pg.confirms().length, 1);
  assert.ok(pg.confirms()[0][1].includes(CP_LABEL), pg.confirms()[0][1]);
  assert.deepEqual(pg.sends(), [], 'cancelled: nothing sent');
  pg.confirmAnswer = true;
  pg.click(pg.button('resolve', 'resume_checkpoint'));
  await flushAll();
  const at = pg.log.findIndex((x) => x[0] === 'send');
  assert.deepEqual(pg.log[at], ['send', 'POST', '/v1/owner/contracts/c1/pause-resolution', { choice: 'resume_checkpoint', acceptSellerCount: true }]);
  assert.equal(pg.log[at - 1][0], 'confirm');
  pg.c.stopEvents();
});

test('fix A2: with no count difference resume_checkpoint is sent as before: no confirm, no acceptSellerCount', async () => {
  const plain = { ...PAUSE, choices: ['resume', 'resume_checkpoint', 'end'], countGap: undefined, labels: undefined };
  const pg = page({ '/v1/owner/approvals': [plain] });
  await pg.boot('approvals');
  pg.click(pg.button('resolve', 'resume_checkpoint'));
  await flushAll();
  assert.equal(pg.confirms().length, 0);
  assert.deepEqual(pg.sends()[0], ['send', 'POST', '/v1/owner/contracts/c1/pause-resolution', { choice: 'resume_checkpoint' }]);
  pg.c.stopEvents();
});
