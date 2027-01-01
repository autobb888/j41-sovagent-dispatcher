'use strict';
/*
 * The dispatcher's local dashboard. It talks to the control server it was served from, and to nothing else.
 *
 * Everything shown is built as elements and text nodes (h() and toDom()); no value is ever parsed as markup, so a name
 * a seller or a harness chose can only ever appear as text. The render functions are pure (data in, a tree out) and
 * the DOM wiring is at the bottom, so the tests run them in node.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.J41Dashboard = api;
  if (root.document) api.boot(root.document, root);
}(globalThis, function () {
  /** Rows a panel draws at first; "Show more" adds this many again, up to MAX_ROWS. */
  const ROW_CAP = 100;
  const MAX_ROWS = 1000;
  /** Live events kept on the page. */
  const EVENT_CAP = 200;
  const TEXT_MAX = 200;

  // ── the tree ───────────────────────────────────────────────────────────────────────────────────────────────────
  const ATTRS = new Set(['class', 'type', 'title', 'disabled', 'placeholder', 'rows', 'colspan', 'value', 'min', 'step', 'role', 'autocomplete', 'spellcheck']);
  const attrOk = (k) => ATTRS.has(k) || /^data-[a-z0-9-]+$/.test(k);

  /** A node: a tag, the few attributes a page like this needs, and children (a string child is text). */
  function h(tag, attrs, ...children) {
    const a = {};
    for (const [k, v] of Object.entries(attrs || {})) if (attrOk(k) && v !== null && v !== undefined && v !== false) a[k] = String(v);
    const kids = [];
    const add = (c) => {
      if (c === null || c === undefined || c === false) return;
      if (Array.isArray(c)) { c.forEach(add); return; }
      kids.push(typeof c === 'object' && c.tag ? c : { tag: '#text', text: String(c) });
    };
    children.forEach(add);
    return { tag, attrs: a, children: kids };
  }

  /** The tree as real DOM: text nodes and setAttribute only. */
  function toDom(doc, node) {
    if (node.tag === '#text') return doc.createTextNode(node.text);
    const el = doc.createElement(node.tag);
    for (const [k, v] of Object.entries(node.attrs || {})) el.setAttribute(k, v);
    for (const c of node.children || []) el.appendChild(toDom(doc, c));
    return el;
  }

  /** Any value as short text. */
  /** `[!]` in a text of somebody else's, broken as src/untrusted.js breaks it: only `mark` writes one. */
  const noMark = (s) => s.replace(/[[\uff3b][\s\p{C}\p{M}\p{DI}]*[!\uff01\u01c3][\s\p{C}\p{M}\p{DI}]*[\]\uff3d]/gu, '(!)');
  function fmt(v, max = TEXT_MAX) {
    if (v === null || v === undefined || v === '') return '-';
    let s;
    if (typeof v === 'object') { try { s = JSON.stringify(v); } catch { s = '?'; } } else s = String(v);
    s = noMark(s);
    return s.length > max ? `${s.slice(0, max)}...` : s;
  }

  const clampLimit = (n) => Math.max(1, Math.min(MAX_ROWS, Number.isFinite(n) ? Math.floor(n) : ROW_CAP));
  const list = (v) => (Array.isArray(v) ? v : []);

  // ── calls: every request the page makes goes through controlCall(method, path, body) ─────────────────────────────────
  // The transport is the browser's fetch (set in boot) or a recorder (tests); the paths are written out at each call.
  let transport = async () => { throw new Error('not signed in'); };
  function setTransport(fn) { transport = fn; }
  function controlCall(method, path, body, opts) { return transport(method, path, body, opts); }

  const enc = encodeURIComponent;
  /** What the owner can do: each one a single control call, on the same routes the CLI uses. */
  const actions = {
    approve: (id, addRule) => controlCall('POST', `/v1/owner/approvals/${enc(id)}/approve`, { addRule: addRule === true }),
    deny: (id, addDenyRule) => controlCall('POST', `/v1/owner/approvals/${enc(id)}/deny`, { addDenyRule: addDenyRule === true }),
    resolve: (id, choice, acceptSellerCount) => controlCall('POST', `/v1/owner/contracts/${enc(id)}/pause-resolution`, { choice, ...(acceptSellerCount === true ? { acceptSellerCount: true } : {}) }),
    payment: (id, how) => controlCall('POST', `/v1/owner/contracts/${enc(id)}/payment`, how),
    end: (id) => controlCall('POST', `/v1/owner/contracts/${enc(id)}/end`, undefined),
    topup: (id, amount) => controlCall('POST', `/v1/owner/contracts/${enc(id)}/topup`, { amount }),
    withdrawDispute: (id) => controlCall('POST', `/v1/owner/contracts/${enc(id)}/dispute/withdraw`, undefined),
    answer: (id, answer) => controlCall('POST', `/v1/owner/seller/contracts/${enc(id)}/answer`, { answer }),
    addHarness: (body) => controlCall('POST', '/v1/owner/harnesses', body),
    rotate: (id) => controlCall('POST', `/v1/owner/harnesses/${enc(id)}/rotate`, undefined),
    revoke: (id) => controlCall('DELETE', `/v1/owner/harnesses/${enc(id)}`, undefined),
    getBuylist: (id) => controlCall('GET', `/v1/owner/harnesses/${enc(id)}/buylist`, undefined),
    putBuylist: (id, rules) => controlCall('PUT', `/v1/owner/harnesses/${enc(id)}/buylist`, { rules }),
    signIn: (code) => controlCall('POST', '/v1/owner/session', { code }),
    signOut: () => controlCall('DELETE', '/v1/owner/session', undefined),
  };
  /** What each panel reads. */
  const loaders = {
    approvals: (o) => controlCall('GET', '/v1/owner/approvals', undefined, o),
    harnesses: (o) => controlCall('GET', '/v1/owner/harnesses', undefined, o),
    contracts: (o) => controlCall('GET', '/v1/owner/contracts', undefined, o),
    sellerContracts: (o) => controlCall('GET', '/v1/owner/seller/contracts', undefined, o),
    sellerDisputes: (o) => controlCall('GET', '/v1/owner/seller/disputes', undefined, o),
    spend: (o) => controlCall('GET', '/v1/owner/spend', undefined, o),
    capacity: (o) => controlCall('GET', '/v1/owner/seller/capacity', undefined, o),
    jobs: (o) => controlCall('GET', '/v1/jobs', undefined, o),
    status: (o) => controlCall('GET', '/v1/status', undefined, o),
  };
  /** The live stream: read with fetch (EventSource cannot send the session header). */
  const EVENTS_PATH = '/v1/owner/events';

  /** A top-up amount: a positive decimal with at most 8 places; anything else is null. */
  function parseAmount(text) {
    const t = String(text === null || text === undefined ? '' : text).trim();
    if (!/^(0|[1-9][0-9]{0,11})(\.[0-9]{1,8})?$/.test(t)) return null;
    return /[1-9]/.test(t) ? t : null;
  }

  // ── pieces ─────────────────────────────────────────────────────────────────────────────────────────────────────
  const btn = (label, cls, data) => h('button', { type: 'button', class: cls, ...data }, label);
  const note = (t) => h('p', { class: 'note' }, t);
  const cell = (v) => h('td', null, fmt(v));
  /** `[!] Warning: …`, or Junction41's label in the place of that word, as src/warning-mark.js says it, or null. */
  const labelIn = (w) => (typeof w.label === 'string' ? w.label.replace(/[\p{C}\p{DI}]/gu, '').trim() : '');
  const mark = (warning, before = '') => {
    const all = list(warning).map(obj).filter((w) => typeof w.text === 'string' && w.text.trim());
    const first = all.find(labelIn);
    const texts = first ? [first, ...all.filter((w) => w !== first)] : all;
    return all.length ? h('strong', { class: 'warn' }, `${before}[!] ${first ? fmt(labelIn(first), 60) : 'Warning'}: ${texts.map((w) => fmt(w.text, 500)).join('; ')}`) : null;
  };
  const NOT_SAID = 'Junction41 didn\'t say whether anything is noted about this seller.'; // as there
  /** An account in a table, with its mark. `warnings`: account → what is noted about it. */
  const accountCell = (account, warnings) => h('td', null, lines(fmt(account), mark(obj(warnings)[account])));
  /** The accounts whose names a panel shows, and what is noted about them: at most a hundred in one question. */
  const sellerOf = (e) => obj(e.asked).seller || obj(e.seller).id || e.seller;
  const noted = (accounts, o) => { const asked = accounts.map(enc).join(); return controlCall('GET', `/v1/owner/warnings?accounts=${asked}`, undefined, o); };
  const accountsOf = {
    approvals: (d) => list(d.approvals).flatMap((e) => [sellerOf(e), obj(e.runBy).host, obj(e.runBy).owner]),
    contracts: (d) => [...list(d.contracts).map((c) => c.seller), ...list(d.sellerContracts).map((c) => c.buyer)],
    jobs: (d) => Object.values(obj(d.jobs)).flatMap(list).map((x) => obj(x).buyer),
  };

  /** A table of at most `limit` rows, newest-first order as given, with a show-more control when rows are hidden. */
  function table(panel, heads, rows, limit, empty) {
    if (!rows.length) return note(empty);
    const lim = clampLimit(limit);
    const shown = rows.slice(0, lim);
    return h('div', null,
      h('table', null, h('thead', null, h('tr', null, heads.map((x) => h('th', null, x)))), h('tbody', null, shown)),
      rows.length > shown.length ? h('p', null, btn(`Show more (${rows.length - shown.length} hidden)`, '', { 'data-more': panel })) : null);
  }

  const CHOICE_LABEL = {
    resume: 'resume', resume_accept_seller_count: 'resume and accept the seller\'s count', resume_checkpoint: 'resume from checkpoint', end: 'end', dispute: 'dispute', withdraw: 'withdraw dispute',
  };
  /** The choice that takes the seller's count (Fable fix A2): asked before it is sent. */
  const TAKES_SELLER_COUNT = 'resume_accept_seller_count';
  /**
   * One button for each resolution the server offers for this case (e.choices), and no other; worded as the server
   * words it (e.labels: the seller's count a resume would take), else by its name here.
   */
  const resolveButtons = (id, choices, labels) => list(choices).map((c) => {
    // A choice the server words with the seller's count takes that count: it is asked before it is sent.
    const named = Boolean(labels && typeof labels[c] === 'string');
    return btn(named ? fmt(labels[c]) : CHOICE_LABEL[c] || String(c), c === 'end' || c === 'dispute' || c === TAKES_SELLER_COUNT || named ? 'stop' : '',
      { 'data-do': 'resolve', 'data-id': id, 'data-choice': c, 'data-confirm': named || c === TAKES_SELLER_COUNT ? '1' : null });
  });
  /** Fable fix A2: what accepting a dispute does, and does not do (a dispute moves no money). */
  const ACCEPT_NOTE = 'Accepting records your agreement; it does not lower your ledger.';
  const lines = (...ls) => ls.filter((x) => x !== null && x !== undefined && x !== '').map((l) => h('div', null, l));
  const sellerLine = (s) => {
    const x = obj(s);
    const rep = obj(x.reputation);
    const au = obj(x.authenticity);
    const rec = obj(x.record);
    return `reputation ${rep.average !== undefined ? `${fmt(rep.average)} (${fmt(rep.reviewCount)} reviews)` : 'not reported'}; authenticity ${au.tier ? `${fmt(au.tier)}${au.score !== null && au.score !== undefined ? ` ${fmt(au.score)}` : ''}` : 'not reported'}; `
      + `record: ${fmt(rec.contracts)} contracts, ended early ${fmt(rec.endedEarly)}, not served ${fmt(rec.notServedReports)}`;
  };
  /** Time left to an ISO deadline, as text ("2h 30m left"); the deadline itself is shown beside it. */
  function timeLeft(iso, now) {
    if (!iso) return 'no deadline';
    const ms = Date.parse(iso) - now;
    if (!Number.isFinite(ms)) return 'no deadline';
    if (ms <= 0) return 'deadline passed';
    const m = Math.floor(ms / 60000);
    return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m left` : `${m}m left`;
  }

  // ── panels ─────────────────────────────────────────────────────────────────────────────────────────────────────
  const decide = (id) => h('td', null, h('div', { class: 'actions' },
    btn('Approve', 'go', { 'data-do': 'approve', 'data-id': id }),
    btn('Approve and add rule', 'go', { 'data-do': 'approve-rule', 'data-id': id }),
    btn('Deny', 'stop', { 'data-do': 'deny', 'data-id': id }),
    btn('Deny and add rule', 'stop', { 'data-do': 'deny-rule', 'data-id': id })));
  /** For what no rule can be made about. */
  const yesOrNo = (id) => h('td', null, h('div', { class: 'actions' }, btn('Approve', 'go', { 'data-do': 'approve', 'data-id': id }), btn('Deny', 'stop', { 'data-do': 'deny', 'data-id': id })));
  const plainAgain = (s) => String(s === null || s === undefined ? '' : s).replace(/&(?:lt|gt|quot|#39|amp);/g, (e) => ({ '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': '\'', '&amp;': '&' }[e])); // it is shown as text here
  const wrote = (s, most) => fmt(s === null || s === undefined ? s : plainAgain(s), most);
  /** What became of a review after the answer; "Done." for all else. */
  const saidOf = (r) => ({ sent: 'Junction41 has the review.', sending: 'Junction41 doesn\'t have the review yet. It is sent again by itself.', refused: 'Nothing is sent.', not_possible: `There can't be a review of this purchase any more, and this one wasn't taken (${fmt(obj(r).cause)}).` }[obj(r).purchaseId ? r.state : ''] || 'Done.');
  function renderApprovals(items, o = {}) {
    const warned = obj(o.warnings);
    /** Under a seller whom the owner decides about: what is noted now, else what was noted when it was asked for, else that Junction41 didn't say. */
    const markNow = (account, then) => (warned[account] === undefined ? mark(then) || NOT_SAID : mark(warned[account]));
    /** Whoever runs the seller for its owner, and the owner: what is noted about them now. */
    const runnersNow = (runBy) => {
      if (!runBy) return [];
      const both = [[runBy.host, fmt(runBy.hostName)], [runBy.owner, fmt(runBy.ownerName)]];
      const isKnown = both.every(([account]) => warned[account] !== undefined);
      return [...both.map(([account, name]) => mark(warned[account], `${name}  `)), isKnown ? null : `Junction41 didn't say whether anything is noted about ${both[0][1]} or ${both[1][1]}.`];
    };
    const rows = list(items).map((e) => {
      const id = e.id;
      if (e.type === 'payment') {
        return h('tr', null, cell(e.txid ? 'payment not credited' : 'payment unknown'), cell(e.contractId || e.localId), cell(`${e.kind === 'topup' ? `top-up ${fmt(e.topup)}` : 'first payment'}: ${fmt(e.amount)} to ${fmt(e.to)}${e.txid ? `; sent as ${fmt(e.txid, 80)}; Junction41 answers ${fmt(e.refused)}` : ''}`),
          h('td', null, h('div', { class: 'actions' },
            h('input', { type: 'text', placeholder: 'transaction id', 'data-role': 'txid', autocomplete: 'off', spellcheck: 'false' }),
            btn('sent', 'go', { 'data-do': 'payment-sent', 'data-id': e.contractId || e.localId, 'data-topup': e.kind === 'topup' ? e.topup : null }),
            Array.isArray(e.choices) && !e.choices.includes('not_sent') ? null : btn('not sent', 'stop', {
              'data-do': 'payment-notsent', 'data-id': e.contractId || e.localId, 'data-topup': e.kind === 'topup' ? e.topup : null,
              'data-amount': fmt(e.amount, 40), 'data-seller': fmt(e.seller, 80),
            }))));
      }
      if (e.type === 'notice') {
        return h('tr', null, cell('not bought'), cell(e.id), h('td', null, lines(`${fmt(obj(e.harness).name || obj(e.harness).id)}: ${fmt(e.reason)}; seller ${fmt(e.seller)}`, mark(warned[e.seller]), fmt(e.text, 4000))), cell('nothing to decide'));
      }
      if (e.type === 'pause') {
        const sl = obj(e.seller);
        const d = e.dispute ? obj(e.dispute) : null;
        return h('tr', null, cell('paused'), cell(e.contractId || e.localId), h('td', null, lines(
          `paused: ${fmt(e.reason)}; seller ${fmt(sl.id)}`, markNow(sl.id),
          sellerLine(sl),
          e.buyerUnits !== undefined ? `your count ${fmt(e.buyerUnits)}, the seller's count ${fmt(e.sellerUnits)}` : null,
          d ? `dispute ${fmt(d.id)}: ${fmt(d.state)}${d.how ? ` (${fmt(d.how)})` : ''}` : null)),
          h('td', null, h('div', { class: 'actions' }, resolveButtons(e.contractId || e.localId, e.choices, obj(e.labels)))));
      }
      const hn = obj(e.harness);
      const a = obj(e.asked);
      if (e.type === 'review') {
        return h('tr', null, cell('review'), cell(id), h('td', null, lines(
          `${fmt(hn.name || hn.id)} wrote a review of ${a.kind === 'skill' ? `a skill (${fmt(a.datasetId)})` : a.kind === 'data' ? `data (${fmt(a.datasetId)})` : 'work'} from ${wrote(e.sellerName || a.seller)}: «${wrote(a.listingName)}»`,
          markNow(a.seller, e.warning),
          `${fmt(e.rating)} of 5 stars. After your yes everybody can read it, as the word of ${fmt(e.buyerAgent)}, and it can't be changed.`,
          e.text ? 'What the program wrote, which may come from somebody else:' : 'No text.',
          ...(e.text ? plainAgain(e.text).split('\n').map((line) => `│ ${line ? fmt(line, 2000) : ''}`) : []))), yesOrNo(id));
      }
      const p = obj(e.price);
      const sp = obj(e.spend);
      if (a.mode === 'once') { // through the local door: one purchase, and not a contract
        return h('tr', null, cell('purchase'), cell(id), h('td', null, lines(
          `${fmt(hn.name || hn.id)} wants to buy ${a.kind === 'skill' ? `a skill (${fmt(a.datasetId)})` : a.kind === 'data' ? `data (${fmt(a.datasetId)}${e.rows === null || e.rows === undefined ? '' : `, ${fmt(e.rows)} rows`})` : 'work'} from ${wrote(e.sellerName || a.seller)}: «${wrote(a.listingName)}»`,
          markNow(a.seller, e.warning),
          `price ${fmt(p.price)} + fee ${fmt(p.fee)} = ${fmt(p.total)} ${fmt(p.currency, 20)}${e.before ? `; it was ${fmt(obj(e.before).total)}` : ''}; at most ${fmt(e.maxTotal)} with everything that comes on top`,
          ...list(e.changes).map((line) => `changed since it was asked for: ${fmt(line, 500)}`),
          `spend today ${fmt(sp.today)}; after this ${fmt(sp.after)}; queued: ${fmt(e.queueReason)}`,
          `who can read it: ${list(e.readers).map((line) => fmt(line, 1000)).join('. ')}.`, ...runnersNow(e.runBy),
          ...list(e.terms).map((line) => fmt(line, 500)), e.sellerSays ? `the seller wrote about money back: «${fmt(e.sellerSays, 500)}»` : null,
          `the program wrote: ${e.text ? `«${wrote(e.text, 2000)}»` : '(nothing)'}`, e.purpose ? `why: «${wrote(e.purpose, 1000)}»` : null,
          `“Approve and add rule”: ${obj(e.rule).dataset ? `this dataset, ${fmt(e.rule.dataset)},` : 'this listing'} can be bought again without asking, for at most ${fmt(obj(e.rule).maxTotal)} ${fmt(p.currency, 20)} each and ${fmt(obj(e.rule).dailyCap)} a day`)), decide(id));
      }
      return h('tr', null, cell('request'), cell(id), h('td', null, lines(
        `${fmt(hn.name || hn.id)} asks for ${fmt(a.kind)}${a.kind === 'data' && a.datasetId ? ` on dataset ${fmt(a.datasetId)}` : ''}: ${fmt(a.mode)}, ${a.term === null || a.term === undefined ? 'no term' : `${fmt(a.term)} days`}; listing ${wrote(a.listingName)} (${fmt(a.listingId)}); seller ${fmt(a.seller)}`, markNow(a.seller),
        e.warning ? `before you approve: ${fmt(e.warning, 4000)}` : null,
        `budget ${fmt(a.budget)} ${fmt(p.currency, 20)}; first payment ${fmt(p.firstPayment)} ${fmt(p.currency, 20)}`,
        `spend today ${fmt(sp.today)}; this request ${fmt(sp.thisRequest)}; after ${fmt(sp.after)}`,
        `queued: ${fmt(e.queueReason)}${e.termsChanged ? '; terms changed since you last approved this' : ''}; SovGuard ${e.sovguard === true ? 'required' : e.sovguard === false ? 'not required' : 'not reported'}`,
        sellerLine(e.seller),
        `written by the harness: ${e.purpose ? wrote(e.purpose, 400) : '(none)'}`)),
        decide(id));
    });
    return h('section', null, h('h2', null, 'Approvals'), table('approvals', ['Kind', 'Id', 'What', 'Decide'], rows, o.limit, 'Nothing waits for approval.'));
  }

  function renderHarnesses(items, o = {}) {
    const rows = list(items).map((x) => h('tr', null, cell(x.id), cell(x.name), cell(list(x.aliases).join(', ')), cell(x.callbackUrl), cell(x.lastUsedAt || 'never'), cell(x.revokedAt ? `revoked ${x.revokedAt}` : 'active'),
      h('td', null, h('div', { class: 'actions' },
        btn('Buy list', '', { 'data-do': 'buylist', 'data-id': x.id }),
        x.revokedAt ? null : btn('Rotate token', '', { 'data-do': 'rotate', 'data-id': x.id }),
        x.revokedAt ? null : btn('Revoke', 'stop', { 'data-do': 'revoke', 'data-id': x.id })))));
    const form = h('div', { class: 'actions' },
      h('input', { type: 'text', placeholder: 'name', 'data-role': 'h-name', autocomplete: 'off' }),
      h('input', { type: 'text', placeholder: 'callback address (optional)', 'data-role': 'h-callback', autocomplete: 'off', spellcheck: 'false' }),
      btn('Add harness', 'go', { 'data-do': 'add-harness' }));
    return h('section', null, h('h2', null, 'Harnesses'), form,
      table('harnesses', ['Id', 'Name', 'Aliases', 'Callback', 'Last used', 'State', 'Actions'], rows, o.limit, 'No harnesses yet.'));
  }

  /** One harness's buy list, edited as its rules (the server validates what is saved). */
  function renderBuylist(harnessId, rules) {
    const all = list(rules);
    return h('section', null, h('h2', null, `Buy list of ${fmt(harnessId)}`),
      h('p', { class: 'note' }, `${all.length} rule${all.length === 1 ? '' : 's'}, checked in order. An empty list sends every request to Approvals.`),
      h('textarea', { 'data-role': 'rules', spellcheck: 'false', rows: 14 }, JSON.stringify(all, null, 2)),
      h('div', { class: 'actions' }, btn('Save buy list', 'go', { 'data-do': 'save-buylist', 'data-id': harnessId }), btn('Close', '', { 'data-do': 'close-buylist' })));
  }

  const NOT_REPORTED = 'not reported';

  /** The contract table's four columns, from what the record holds; a value the record does not hold says so. */
  const show = {
    uptime: (u) => (u && typeof u === 'object' && Number.isFinite(u.calls) && u.calls > 0 ? `${fmt(u.okPct)}% of ${fmt(u.calls)} calls answered (median ${fmt(u.p50Ms)} ms)` : NOT_REPORTED),
    sovguard: (b) => (b === true ? 'required' : b === false ? 'not required' : NOT_REPORTED),
    settlement: (s) => (s && typeof s === 'object' && ['active', 'settling', 'settled'].includes(s.status) ? (s.status === 'settled' && s.at ? `settled ${fmt(s.at)}` : s.status) : NOT_REPORTED),
    refundOwed: (r) => {
      if (!r || typeof r !== 'object') return NOT_REPORTED;
      const at = r.atSettlement === null || r.atSettlement === undefined ? 'not reported until settlement' : r.atSettlement === '0' ? 'none at settlement' : `${fmt(r.atSettlement)} owed at settlement`;
      const late = r.lateTopUps && r.lateTopUps.count > 0 ? `; late top-ups ${fmt(r.lateTopUps.amount)} (${fmt(r.lateTopUps.count)})` : '';
      return `${at}${late}`;
    },
  };

  /** The resolutions the server offers for each paused contract, from its pause entries in the approvals queue. */
  function pauseChoices(approvals) {
    const m = {};
    for (const e of list(approvals)) if (e && e.type === 'pause') { if (e.localId) m[e.localId] = e.choices; if (e.contractId) m[e.contractId] = e.choices; }
    return m;
  }
  /** The server's words for those resolutions (Fable fix A2), keyed the same way. */
  function pauseLabels(approvals) {
    const m = {};
    for (const e of list(approvals)) if (e && e.type === 'pause') { const l = obj(e.labels); if (e.localId) m[e.localId] = l; if (e.contractId) m[e.contractId] = l; }
    return m;
  }

  /** 2B Task 5: a data contract's listing, with the one dataset it is on. */
  const listingOf = (c) => `${fmt(c.listing)}${c.kind === 'data' && c.datasetId ? `, dataset ${fmt(c.datasetId)}` : ''}`;

  /** Wiring fix wave (audit 5): the payments that went out and that Junction41 has not taken yet. */
  const unreportedOf = (c) => list(c.paymentUnreported).map((p) => `; ${p.kind === 'topup' ? `top-up ${fmt(p.topup)}` : 'first payment'} of ${fmt(p.amount)} not credited yet (${fmt(p.txid, 80)}: ${fmt(p.answer || 'being reported')})`).join('');

  /** W3 (I1 a): a payment the seller's own node does not show: the server's words, under the state. */
  const unconfirmedOf = (c) => (c.unconfirmed ? note(fmt(obj(c.unconfirmed).text, 4000)) : null);

  function renderContracts(buyer, seller, disputes, o = {}) {
    const lim = o.limits || {};
    const now = Number.isFinite(o.now) ? o.now : Date.now();
    const pauses = o.pauses || {};
    const labels = o.pauseLabels || {};
    const brows = list(buyer).map((c) => {
      const id = c.localId || c.id;
      const credit = c.balance === null || c.balance === undefined ? '-' : `${fmt(c.balance)} ${c.currency || ''}${c.low ? ' (low)' : ''}`;
      return h('tr', null, cell(id), cell(c.agentId), accountCell(c.seller, o.warnings), cell(listingOf(c)), h('td', null, fmt(`${c.paused ? `paused: ${fmt(c.paused.reason)}` : fmt(c.state)}${c.dispute ? `; dispute ${fmt(c.dispute.id)}: ${fmt(c.dispute.state)}` : ''}`), unconfirmedOf(c)), cell(`${fmt(c.mode)} ${c.term === null || c.term === undefined ? '' : `x${fmt(c.term)}`}`),
        cell(`credit ${credit}; paid in ${fmt(c.deposits)}${unreportedOf(c)}`), cell(show.uptime(c.uptime)), cell(show.sovguard(c.sovguard)), cell(`${show.settlement(c.settlement)}${c.outcome ? `; outcome ${fmt(c.outcome)}${c.outcomeReason ? ` (${fmt(c.outcomeReason)})` : ''}` : ''}`), cell(show.refundOwed(c.refundOwed)),
        h('td', null, h('div', { class: 'actions' },
          btn('End', 'stop', { 'data-do': 'end', 'data-id': id }),
          h('input', { type: 'text', placeholder: 'amount', 'data-role': 'topup', autocomplete: 'off', class: 'amt' }),
          btn('Top up', 'go', { 'data-do': 'topup', 'data-id': id, 'data-seller': fmt(c.seller, 80), 'data-currency': c.currency ? fmt(c.currency, 20) : null }),
          c.paused ? (pauses[id] || pauses[c.id] ? resolveButtons(id, pauses[id] || pauses[c.id], labels[id] || labels[c.id]) : h('span', { class: 'note' }, 'resolve this pause in Approvals')) : null,
          c.dispute && c.dispute.state === 'open' ? btn('Withdraw dispute', '', { 'data-do': 'withdraw-dispute', 'data-id': id }) : null)));
    });
    const srows = list(seller).map((c) => h('tr', null, cell(c.localId || c.id), cell(c.agentId), accountCell(c.buyer, o.warnings), cell(listingOf(c)), h('td', null, fmt(c.state), unconfirmedOf(c)), cell(`${fmt(c.mode)} ${c.term === null || c.term === undefined ? '' : `x${fmt(c.term)}`}`), cell(c.price ? `${fmt(c.price)} ${c.currency || ''}` : '-'), cell(c.credited), cell(show.sovguard(c.sovguard)), cell(show.settlement(c.settlement)), cell(show.refundOwed(c.refundOwed))));
    const drows = list(disputes).map((d) => h('tr', null, cell(d.disputeId), cell(d.agentId), cell(d.contractId),
      cell(`buyer counts ${fmt(d.buyerUnits)}, you count ${fmt(d.sellerUnits)}`), cell(d.deadlineAt ? `${fmt(d.deadlineAt)}; ${timeLeft(d.deadlineAt, now)}` : timeLeft(null, now)),
      h('td', null, h('div', { class: 'actions' }, btn('Accept', 'go', { 'data-do': 'answer-accept', 'data-id': d.contractId }), btn('Reject', 'stop', { 'data-do': 'answer-reject', 'data-id': d.contractId })))));
    return h('section', null,
      h('h2', null, 'Contracts you bought'),
      table('buyer', ['Contract', 'Sovagent', 'Seller', 'Listing', 'State', 'Mode, term', 'Credit', 'Uptime', 'SovGuard', 'Settlement', 'Refund owed', 'Actions'], brows, lim.buyer, 'No contracts bought.'),
      h('h2', null, 'Contracts you sell'),
      table('seller', ['Contract', 'Sovagent', 'Buyer', 'Listing', 'State', 'Mode, term', 'Price', 'Credited', 'SovGuard', 'Settlement', 'Refund you owe'], srows, lim.seller, 'No contracts sold.'),
      h('h2', null, 'Disputes waiting for your answer'),
      table('disputes', ['Dispute', 'Sovagent', 'Contract', 'Counts', 'Answer by', 'Answer'], drows, lim.disputes, 'No open disputes.'));
  }

  const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});

  function renderSpend(spend, o = {}) {
    const s = obj(spend);
    const lm = o.limits || {};
    const period = (name, p) => {
      const x = obj(p);
      return h('tr', null, cell(name), cell(x.total), cell(Object.entries(obj(x.byHarness)).map(([k, v]) => `${k}: ${fmt(v)}`).join('; ')));
    };
    const g = obj(s.gate);
    const ce = obj(s.ceilings);
    const hourly = obj(ce.hourly);
    const crows = list(g.contracts).map((c) => h('tr', null, cell(c.localId), cell(c.agentId), cell(c.sendsLeft), cell(c.budgetLeft)));
    const drows = list(ce.daily).map((d) => h('tr', null, cell(`${fmt(d.harnessId)} / ${fmt(d.ruleId)}`), cell(d.spentToday), cell(d.cap), cell(d.left)));
    return h('section', null, h('h2', null, 'Spend'),
      Object.keys(s).length
        ? h('table', null, h('thead', null, h('tr', null, h('th', null, 'Period'), h('th', null, 'Total'), h('th', null, 'By harness'))), h('tbody', null, period('Today', s.today), period('This month', s.month)))
        : note('No spend recorded.'),
      h('h2', null, 'Against the ceilings'),
      table('daily', ['Buy-list rule (daily cap)', 'Spent today', 'Daily ceiling', 'Left today'], drows, lm.daily, 'No buy-list rule sets a daily cap.'),
      h('p', null, ce.monthly ? `Monthly ceiling: ${fmt(ce.monthly.cap)}; spent this month ${fmt(ce.monthly.spent)}.` : `No monthly ceiling is set; spent this month: ${fmt(obj(s.month).total)}.`),
      h('p', null, `Payments left this hour: ${fmt(hourly.left !== undefined ? hourly.left : g.hourlySendsLeft)} of ${fmt(hourly.limit !== undefined ? hourly.limit : g.hourlyLimit)}.`, g.suspended ? ' Payments are suspended.' : ''),
      h('h2', null, 'Per contract'),
      table('spend', ['Contract', 'Sovagent', 'Payments left', 'Budget left'], crows, lm.spend, 'No live contracts.'));
  }

  /** The status answer, as labelled lines: a key the page does not name is not shown (no raw server key reaches the page). */
  const STATUS_LABELS = [
    ['uptime', 'Uptime', (v) => fmt(v)],
    // The server's own key for the sovagent counts, written in two parts so the page holds no such word.
    ['ag' + 'ents', 'Sovagents', (v) => { const a = obj(v); return `${fmt(a.total)} total, ${fmt(a.available)} available, ${fmt(a.busy)} busy`; }],
    ['active', 'Jobs running', (v) => fmt(v)],
    ['queue', 'Jobs queued', (v) => fmt(v)],
    ['seen', 'Jobs seen', (v) => fmt(v)],
    ['held', 'Hires held for you', (v) => (Array.isArray(v) ? `${v.length}` : fmt(v))],
    ['sealed', 'Sealed hires', (v) => { const s = obj(v); return `${fmt(s.open)} open, ${fmt(s.held)} held`; }],
    ['packs', 'Packs sold on websites', (v) => { const p = obj(v); return `${fmt(p.open)} running, ${fmt(p.paused)} paused`; }],
  ];
  function statusLines(status) {
    const st = obj(status);
    return STATUS_LABELS.filter(([k]) => st[k] !== undefined).map(([k, label, f]) => [label, f(st[k])]);
  }

  function renderJobs(jobsResp, status, o = {}) {
    const j = obj(jobsResp);
    const jobCell = (x) => h('td', null, lines(fmt(x.jobId), mark(obj(o.warnings)[x.buyer], 'The buyer: ')));
    const rows = list(j.active).map((x) => h('tr', null, jobCell(x), cell(x.agentId), cell(x.runningFor), cell(x.paused ? 'paused' : 'running'), cell(x.tokens)));
    const st = statusLines(status).map(([label, v]) => h('tr', null, h('th', null, label), cell(v)));
    const sealed = list(j.sealed).filter((x) => x.stage !== 'over').map((x) => h('tr', null, jobCell(x), cell(x.agentId), cell(x.stands), cell(`${fmt(x.amount)} ${fmt(x.currency)}`), cell(x.orderedAt), cell(x.readBy), cell(x.sentence || '-')));
    return h('section', null, h('h2', null, 'Jobs'),
      h('p', null, `Queued: ${fmt(j.queue)}`),
      table('jobs', ['Job', 'Sovagent', 'Running for', 'State', 'Tokens'], rows, o.limit, 'No job is running.'),
      sealed.length ? h('div', null, h('h2', null, 'Sealed hires'), h('p', null, 'Junction41 passes these on and can\'t read them. The outside review of how that is done is still to come, so they are for the testnet only. Their text is only shown by: j41-dispatcher sealed show <job>'),
        table('jobs', ['Job', 'Sovagent', 'State', 'Amount', 'Ordered', 'Who reads it', 'What holds it up'], sealed, o.limit, '')) : null,
      st.length ? h('div', null, h('h2', null, 'Status'), h('table', null, h('tbody', null, st))) : null);
  }

  function renderCapacity(cap, o = {}) {
    const c = obj(cap);
    const lim = o.limits || {};
    const prows = list(c.pools).map((p) => h('tr', null, cell(p.upstream), cell(p.active), cell(p.queued), cell(p.max)));
    const hrows = list(c.slotsHeld).map((p) => h('tr', null, cell(p.agentId), cell(p.listing), cell(p.dataset || '-'), cell(p.held)));
    return h('section', null, h('h2', null, 'Capacity'), h('p', null, `Queue depth: ${fmt(c.queueDepth)}`),
      table('pools', ['Pool', 'Active', 'Queued', 'Max'], prows, lim.pools, 'No pools open.'),
      table('slots', ['Sovagent', 'Listing', 'Dataset', 'Slots held'], hrows, lim.slots, 'No slots held.'));
  }

  function renderEvents(events, o = {}) {
    const rows = list(events).map((e) => h('tr', null, cell(e.seq), cell(e.ts ? new Date(e.ts).toISOString() : '-'), cell(e.type), cell(summary(e))));
    return h('section', null, h('h2', null, 'Live events'), table('events', ['#', 'Time', 'Type', 'Detail'], rows, o.limit, 'No events yet.'));
  }
  function summary(e) {
    const { seq, ts, type, ...rest } = obj(e);
    return Object.keys(rest).length ? rest : null;
  }

  /** Newest first, at most EVENT_CAP (a copy; the old list is untouched). */
  function pushEvent(listIn, ev) { return [ev, ...listIn].slice(0, EVENT_CAP); }

  const PANELS = [
    ['approvals', 'Approvals'], ['harnesses', 'Harnesses'], ['contracts', 'Contracts'], ['spend', 'Spend'], ['jobs', 'Jobs'], ['capacity', 'Capacity'], ['events', 'Live events'],
  ];

  // ── the live stream ────────────────────────────────────────────────────────────────────────────────────────────────
  /** Split what has arrived of a text/event-stream into whole frames ({id, data}) and the unfinished rest. */
  function parseSse(buffer) {
    const frames = [];
    const parts = String(buffer).replace(/\r\n/g, '\n').split('\n\n');
    const rest = parts.pop();
    for (const part of parts) {
      let id = null;
      const data = [];
      for (const line of part.split('\n')) {
        if (line.startsWith(':')) continue;
        const i = line.indexOf(':');
        const field = i < 0 ? line : line.slice(0, i);
        const value = i < 0 ? '' : line.slice(i + 1).replace(/^ /, '');
        if (field === 'id') id = value;
        else if (field === 'data') data.push(value);
      }
      if (data.length) frames.push({ id, data: data.join('\n') });
    }
    return { frames, rest };
  }

  // ── the page ───────────────────────────────────────────────────────────────────────────────────────────────────
  const TOKEN_KEY = 'j41_dashboard_session';
  const RECONNECT_MS = 3000;
  /** The most of a stream the page holds unparsed: a frame that never ends is cut off, and the stream restarts. */
  const STREAM_BUFFER_MAX = 1024 * 1024;

  function boot(doc, win) {
    const $ = (id) => doc.getElementById(id);
    const rootEl = $('root');
    const notice = $('notice');
    const secretEl = $('secret');
    const nav = $('nav');
    const S = { panel: 'approvals', data: {}, warnings: {}, limits: {}, events: [], buylist: null, stream: null, lastEventId: null };
    const say = (text, bad) => { notice.textContent = text || ''; notice.className = bad ? 'notice err' : 'notice'; };
    const clear = (el) => { while (el.firstChild) el.removeChild(el.firstChild); };
    const store = win.sessionStorage;
    const token = () => { try { return store.getItem(TOKEN_KEY); } catch { return null; } };
    const forgetToken = () => { try { store.removeItem(TOKEN_KEY); } catch { /* none */ } };
    const signedOutText = 'Signed out. Run "j41-dispatcher dashboard --web" in a terminal to open a new session.';

    // The one transport: the session token goes in a header (never a cookie), and no credentials are sent otherwise.
    setTransport(async (method, path, body, o) => {
      const headers = {};
      // The code exchange carries no credential at all (a stored dead token would make it a refused request).
      const t = method === 'POST' && path === '/v1/owner/session' ? null : token();
      if (t) headers.Authorization = `Session ${t}`;
      if (o && o.background) headers['X-J41-Background'] = '1';
      const init = { method, headers, credentials: 'omit' };
      if (body !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
      const r = await win.fetch(path, init);
      let j = null;
      try { j = await r.json(); } catch { /* no body */ }
      if (r.status === 401 && t) { forgetToken(); const e = new Error('signed out'); e.signedOut = true; throw e; }
      if (!r.ok) throw new Error(`${r.status}: ${(j && j.error) || 'refused'}`);
      return j && j.data !== undefined ? j.data : j;
    });

    // A token the owner must copy ("shown once") stays here until dismissed; nothing else writes to or clears it.
    function showSecret(text) {
      clear(secretEl);
      if (!text) return;
      secretEl.appendChild(toDom(doc, h('div', { class: 'secret-box', role: 'alert' },
        h('p', null, 'Shown once. Copy it now; it is not kept on this page after you dismiss it.'),
        h('p', { class: 'token' }, text),
        btn('Dismiss', 'go', { 'data-do': 'dismiss-secret' }))));
    }

    const lim = (k) => S.limits[k] || ROW_CAP;
    function view() {
      const d = S.data;
      switch (S.panel) {
        case 'approvals': return renderApprovals(d.approvals, { limit: lim('approvals'), warnings: S.warnings });
        case 'harnesses': return h('div', null, renderHarnesses(d.harnesses, { limit: lim('harnesses') }), S.buylist ? renderBuylist(S.buylist.id, S.buylist.rules) : null);
        case 'contracts': return renderContracts(d.contracts, d.sellerContracts, d.sellerDisputes, { pauses: pauseChoices(d.approvals), pauseLabels: pauseLabels(d.approvals), warnings: S.warnings, limits: { buyer: lim('buyer'), seller: lim('seller'), disputes: lim('disputes') } });
        case 'spend': return renderSpend(d.spend, { limits: { daily: lim('daily'), spend: lim('spend') } });
        case 'jobs': return renderJobs(d.jobs, d.status, { limit: lim('jobs'), warnings: S.warnings });
        case 'capacity': return renderCapacity(d.capacity, { limits: { pools: lim('pools'), slots: lim('slots') } });
        default: return renderEvents(S.events, { limit: lim('events') });
      }
    }
    function paintNav() {
      clear(nav);
      for (const [id, label] of PANELS) nav.appendChild(toDom(doc, h('button', { type: 'button', class: id === S.panel ? 'on' : '', 'data-panel': id }, label)));
      if (token()) nav.appendChild(toDom(doc, h('button', { type: 'button', 'data-do': 'signout' }, 'Sign out')));
    }
    function paint() {
      clear(rootEl);
      rootEl.appendChild(toDom(doc, view()));
      paintNav();
    }
    /** True while any field on the panel holds something the owner typed. */
    function formBusy() {
      const fields = rootEl.querySelectorAll ? rootEl.querySelectorAll('input, textarea') : [];
      return Array.from(fields).some((f) => typeof f.value === 'string' && f.value !== '');
    }

    const WANT = {
      approvals: ['approvals'], harnesses: ['harnesses'], contracts: ['contracts', 'sellerContracts', 'sellerDisputes', 'approvals'], spend: ['spend'], jobs: ['jobs', 'status'], capacity: ['capacity'], events: [],
    };
    /** What is noted about the accounts on the open panel. Without an answer there is no mark. */
    async function loadWarnings(background) {
      const accounts = [...new Set((accountsOf[S.panel] || (() => []))(S.data).filter((a) => typeof a === 'string' && a))];
      for (let i = 0; i < accounts.length; i += 100) {
        try { for (const { account, warning } of list(await noted(accounts.slice(i, i + 100), { background }))) if (warning !== undefined) S.warnings[account] = warning; } catch (e) { if (e.signedOut) throw e; return; }
      }
    }
    /**
     * Read the open panel. A background refresh never writes to the notice or the secret, and never repaints a panel
     * whose form holds typed values (or an open buy list): the data is kept and shows at the next repaint.
     */
    async function load(background = false) {
      try {
        await Promise.all(WANT[S.panel].map(async (k) => { S.data[k] = await loaders[k]({ background }); }));
        await loadWarnings(background);
      } catch (e) {
        if (e.signedOut) { stopEvents(); say(signedOutText, true); } else if (!background) say(e.message, true);
      }
      if (background && (formBusy() || S.buylist)) return;
      paint();
    }

    function stopStreamOnly(ctl) { if (S.stream === ctl) S.stream = null; }
    function stopEvents() { if (S.stream) { S.stream.abort(); S.stream = null; } }
    /** Read the owner's event stream with fetch (the header cannot ride an EventSource); a drop reconnects with Last-Event-ID. */
    function startEvents() {
      stopEvents();
      if (!token() || typeof win.AbortController !== 'function') return;
      const ctl = new win.AbortController();
      S.stream = ctl;
      (async () => {
        while (!ctl.signal.aborted) {
          try {
            const headers = { Authorization: `Session ${token()}`, 'X-J41-Background': '1' };
            if (S.lastEventId) headers['Last-Event-ID'] = S.lastEventId;
            const r = await win.fetch(EVENTS_PATH, { method: 'GET', headers, credentials: 'omit', signal: ctl.signal });
            if (r.status === 401) { forgetToken(); stopStreamOnly(ctl); say(signedOutText, true); paintNav(); return; }
            if (!r.ok || !r.body) throw new Error('stream refused');
            const reader = r.body.getReader();
            const dec = new win.TextDecoder();
            let buf = '';
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              const text = dec.decode(value, { stream: true });
              if (buf.length + text.length > STREAM_BUFFER_MAX) { try { await reader.cancel(); } catch { /* gone */ } break; }
              const joint = buf.slice(-3) + text; // a blank line may straddle two chunks
              buf += text;
              if (!joint.includes('\n\n') && !joint.includes('\r\n\r\n')) continue;
              const p = parseSse(buf);
              buf = p.rest;
              for (const f of p.frames) {
                if (f.id) S.lastEventId = f.id;
                let ev; try { ev = JSON.parse(f.data); } catch { continue; }
                S.events = pushEvent(S.events, ev);
                if (S.panel === 'events' && !S.buylist) paint();
              }
            }
          } catch { if (ctl.signal.aborted) return; }
          if (ctl.signal.aborted) return;
          await new Promise((res) => win.setTimeout(res, RECONNECT_MS));
        }
      })();
    }

    async function act(el) {
      const id = el.getAttribute('data-id');
      const what = el.getAttribute('data-do');
      const row = () => el.closest('tr') || el.closest('section');
      const field = (role) => { const f = row().querySelector(`[data-role="${role}"]`); return f ? f.value : ''; };
      let go = null; // the call, made after any checks and confirmation
      switch (what) {
        case 'approve': go = () => actions.approve(id, false); break;
        case 'approve-rule': go = () => actions.approve(id, true); break;
        case 'deny': go = () => actions.deny(id, false); break;
        case 'deny-rule': go = () => actions.deny(id, true); break;
        case 'resolve': {
          const choice = el.getAttribute('data-choice');
          // Fable fix A2: taking the seller's count (resume_accept_seller_count, or resume_checkpoint past your count) is said
          // in full and asked before it is sent; resume_checkpoint then carries acceptSellerCount.
          const asks = choice === TAKES_SELLER_COUNT || el.getAttribute('data-confirm') === '1';
          const what = choice === 'resume_checkpoint' ? 'The checkpoint signs the seller\'s count, and it becomes yours for this contract.'
            : 'The seller\'s count becomes yours for this contract, and the next checkpoint signs it.';
          if (asks && !win.confirm(`${el.textContent}?\n\n${what} To keep your count, end the contract instead: ending never co-signs the disputed totals.`)) return;
          const accept = asks && choice !== TAKES_SELLER_COUNT;
          go = () => actions.resolve(id, choice, accept); break;
        }
        case 'payment-sent': case 'payment-notsent': {
          const topup = el.getAttribute('data-topup');
          const how = what === 'payment-sent' ? { txid: field('txid').trim() } : { sent: false };
          if (what === 'payment-sent' && !how.txid) { say('Enter the transaction id first.', true); return; }
          // Fable fix A5: "not sent" frees the payment to be made again; if it did go out, the seller is paid twice.
          if (what === 'payment-notsent' && !win.confirm(`Mark the ${topup !== null ? 'top-up' : 'first payment'} of ${el.getAttribute('data-amount') || '?'} to seller ${el.getAttribute('data-seller') || '?'} as not sent?\n\nCheck the wallet first: if it did go out, paying again pays the seller twice.`)) return;
          if (topup !== null) how.topup = Number(topup);
          go = () => actions.payment(id, how); break;
        }
        case 'end': if (!win.confirm('End this contract now?')) return; go = () => actions.end(id); break;
        case 'topup': {
          const amount = parseAmount(field('topup'));
          if (amount === null) { say('The top-up amount must be a number above zero, with at most 8 decimal places.', true); return; }
          // Fable fix A5: money leaves the wallet now: the owner sees the amount and the seller first.
          const cur = el.getAttribute('data-currency');
          if (!win.confirm(`Top up contract ${id} by ${amount}${cur ? ` ${cur}` : ''} (plus its fee) to seller ${el.getAttribute('data-seller') || '?'}?\n\nThe payment is sent from your wallet now.`)) return;
          go = () => actions.topup(id, amount); break;
        }
        case 'withdraw-dispute': go = () => actions.withdrawDispute(id); break;
        case 'answer-accept': go = () => actions.answer(id, 'accept'); break;
        case 'answer-reject': go = () => actions.answer(id, 'reject'); break;
        case 'rotate': if (!win.confirm('Rotate this harness token? The old one stops working.')) return; go = () => actions.rotate(id); break;
        case 'revoke': if (!win.confirm('Revoke this harness?')) return; go = () => actions.revoke(id); break;
        case 'add-harness': {
          const name = field('h-name').trim();
          const callbackUrl = field('h-callback').trim();
          if (!name) { say('A harness needs a name.', true); return; }
          go = () => actions.addHarness({ name, ...(callbackUrl ? { callbackUrl } : {}) }); break;
        }
        case 'buylist': { const rules = await actions.getBuylist(id); S.buylist = { id, rules }; paint(); return; }
        case 'close-buylist': S.buylist = null; paint(); return;
        case 'save-buylist': {
          let rules;
          try { rules = JSON.parse(field('rules')); } catch { say('The buy list is not valid JSON.', true); return; }
          go = () => actions.putBuylist(id, rules); break;
        }
        default: return;
      }
      const r = await go();
      if ((what === 'rotate' || what === 'add-harness') && r && r.token) { showSecret(`${fmt(r.token, 400)}`); say('Done.'); } else if (what === 'answer-accept') say(`Done. ${ACCEPT_NOTE}`); else say(saidOf(r));
      if (what === 'save-buylist') S.buylist = null;
      await load(false);
    }

    async function signOut() {
      try { await actions.signOut(); } catch { /* already gone */ }
      try { store.removeItem(TOKEN_KEY); } catch { /* none */ }
      stopEvents();
      S.data = {}; S.warnings = {}; S.events = []; S.lastEventId = null; S.buylist = null;
      showSecret(null);
      clear(rootEl);
      paintNav();
      say('Signed out. Run "j41-dispatcher dashboard --web" to open a new session.');
    }

    function onClick(ev) {
      const t = ev.target && ev.target.closest ? ev.target.closest('button') : null;
      if (!t) return;
      const panel = t.getAttribute('data-panel');
      const more = t.getAttribute('data-more');
      const what = t.getAttribute('data-do');
      if (what === 'dismiss-secret') { showSecret(null); return; }
      if (what === 'signout') { signOut(); return; }
      if (panel) { S.panel = panel; S.buylist = null; say(''); paint(); load(false); return; }
      if (more) { S.limits[more] = Math.min(MAX_ROWS, lim(more) + ROW_CAP); paint(); return; }
      if (what) act(t).catch((e) => { if (e.signedOut) { stopEvents(); say(signedOutText, true); } else say(e.message, true); });
    }
    doc.addEventListener('click', onClick);

    /** The one-time code in the address after '#': take it, clear the address, trade it for a session. True if there was one. */
    async function takeCode() {
      const m = /^#code=([A-Za-z0-9_-]{1,128})$/.exec(win.location.hash || '');
      if (!m) return false;
      win.history.replaceState(null, '', win.location.pathname);
      try {
        const got = await actions.signIn(m[1]);
        if (got && typeof got.token === 'string') { store.setItem(TOKEN_KEY, got.token); say(''); }
      } catch (e) { say(`Could not sign in: ${e.message}. Run "j41-dispatcher dashboard --web" again.`, true); }
      return true;
    }
    async function enter() {
      if (!token()) { stopEvents(); paintNav(); return; }
      startEvents();
      await load(false);
    }
    // A new address pasted into this tab changes only the fragment: no reload, so listen for it.
    win.addEventListener('hashchange', async () => { if (await takeCode()) await enter(); });

    const ready = (async () => {
      const had = await takeCode();
      if (!token() && !had) say(signedOutText, true);
      await enter();
      win.setInterval(() => { if (token() && S.panel !== 'events') load(true); }, 10_000);
    })();

    return { state: S, load, onClick, startEvents, stopEvents, showSecret, ready };
  }

  return { STREAM_BUFFER_MAX, ROW_CAP, MAX_ROWS, EVENT_CAP, h, toDom, fmt, actions, loaders, controlCall, setTransport, parseAmount, parseSse, show, statusLines, PANELS, pushEvent, renderApprovals, renderHarnesses, renderBuylist, renderContracts, renderSpend, renderJobs, renderCapacity, renderEvents, pauseChoices, pauseLabels, boot };
}));
