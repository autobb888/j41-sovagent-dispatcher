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
  if (typeof document !== 'undefined') api.boot(document, root);
}(typeof self !== 'undefined' ? self : this, function () {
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
  function fmt(v, max = TEXT_MAX) {
    if (v === null || v === undefined || v === '') return '-';
    let s;
    if (typeof v === 'object') { try { s = JSON.stringify(v); } catch { s = '?'; } } else s = String(v);
    return s.length > max ? `${s.slice(0, max)}...` : s;
  }

  const clampLimit = (n) => Math.max(1, Math.min(MAX_ROWS, Number.isFinite(n) ? Math.floor(n) : ROW_CAP));
  const list = (v) => (Array.isArray(v) ? v : []);

  // ── actions: the routes the CLI calls, as plain {method, path, body} ──────────────────────────────────────────────
  const enc = encodeURIComponent;
  const O = '/v1/owner';
  const actions = {
    approve: (id, addRule) => ({ method: 'POST', path: `${O}/approvals/${enc(id)}/approve`, body: { addRule: addRule === true } }),
    deny: (id, addDenyRule) => ({ method: 'POST', path: `${O}/approvals/${enc(id)}/deny`, body: { addDenyRule: addDenyRule === true } }),
    resolve: (id, choice) => ({ method: 'POST', path: `${O}/contracts/${enc(id)}/pause-resolution`, body: { choice } }),
    payment: (id, how) => ({ method: 'POST', path: `${O}/contracts/${enc(id)}/payment`, body: how }),
    end: (id) => ({ method: 'POST', path: `${O}/contracts/${enc(id)}/end`, body: undefined }),
    topup: (id, amount) => ({ method: 'POST', path: `${O}/contracts/${enc(id)}/topup`, body: { amount } }),
    withdrawDispute: (id) => ({ method: 'POST', path: `${O}/contracts/${enc(id)}/dispute/withdraw`, body: undefined }),
    answer: (id, answer) => ({ method: 'POST', path: `${O}/seller/contracts/${enc(id)}/answer`, body: { answer } }),
    addHarness: (body) => ({ method: 'POST', path: `${O}/harnesses`, body }),
    rotate: (id) => ({ method: 'POST', path: `${O}/harnesses/${enc(id)}/rotate`, body: undefined }),
    revoke: (id) => ({ method: 'DELETE', path: `${O}/harnesses/${enc(id)}`, body: undefined }),
    getBuylist: (id) => ({ method: 'GET', path: `${O}/harnesses/${enc(id)}/buylist`, body: undefined }),
    putBuylist: (id, rules) => ({ method: 'PUT', path: `${O}/harnesses/${enc(id)}/buylist`, body: { rules } }),
  };
  const reads = {
    approvals: `${O}/approvals`, harnesses: `${O}/harnesses`, contracts: `${O}/contracts`, sellerContracts: `${O}/seller/contracts`,
    sellerDisputes: `${O}/seller/disputes`, spend: `${O}/spend`, capacity: `${O}/seller/capacity`, jobs: '/v1/jobs', status: '/v1/status', events: `${O}/events`,
  };

  // ── pieces ─────────────────────────────────────────────────────────────────────────────────────────────────────
  const btn = (label, cls, data) => h('button', { type: 'button', class: cls, ...data }, label);
  const note = (t) => h('p', { class: 'note' }, t);
  const cell = (v) => h('td', null, fmt(v));

  /** A table of at most `limit` rows, newest-first order as given, with a show-more control when rows are hidden. */
  function table(panel, heads, rows, limit, empty) {
    if (!rows.length) return note(empty);
    const lim = clampLimit(limit);
    const shown = rows.slice(0, lim);
    return h('div', null,
      h('table', null, h('thead', null, h('tr', null, heads.map((x) => h('th', null, x)))), h('tbody', null, shown)),
      rows.length > shown.length ? h('p', null, btn(`Show more (${rows.length - shown.length} hidden)`, '', { 'data-more': panel })) : null);
  }

  const RESOLUTIONS = ['resume', 'resume_checkpoint', 'end', 'dispute', 'withdraw'];
  const resolveButtons = (id) => RESOLUTIONS.map((c) => btn(c.replace('_', ' '), c === 'end' || c === 'dispute' ? 'stop' : '', { 'data-do': 'resolve', 'data-id': id, 'data-choice': c }));

  // ── panels ─────────────────────────────────────────────────────────────────────────────────────────────────────
  function renderApprovals(items, o = {}) {
    const rows = list(items).map((e) => {
      const id = e.id;
      if (e.type === 'payment') {
        return h('tr', null, cell('payment unknown'), cell(e.contractId || e.localId), cell(`${e.kind === 'topup' ? `top-up ${fmt(e.topup)}` : 'first payment'}: ${fmt(e.amount)} to ${fmt(e.to)}`),
          h('td', null, h('div', { class: 'actions' },
            h('input', { type: 'text', placeholder: 'transaction id', 'data-role': 'txid', autocomplete: 'off', spellcheck: 'false' }),
            btn('sent', 'go', { 'data-do': 'payment-sent', 'data-id': e.contractId || e.localId, 'data-topup': e.kind === 'topup' ? e.topup : null }),
            btn('not sent', 'stop', { 'data-do': 'payment-notsent', 'data-id': e.contractId || e.localId, 'data-topup': e.kind === 'topup' ? e.topup : null }))));
      }
      if (e.type === 'pause') {
        const sellerId = e.seller && typeof e.seller === 'object' ? e.seller.id : e.seller;
        return h('tr', null, cell('paused'), cell(e.contractId || e.localId), cell(`${fmt(e.reason)}; seller ${fmt(sellerId)}`),
          h('td', null, h('div', { class: 'actions' }, resolveButtons(e.contractId || e.localId))));
      }
      return h('tr', null, cell('request'), cell(id), cell(`${fmt(e.harnessName || e.harnessId)} wants ${fmt(e.kind)} from ${fmt(e.seller)} (${fmt(e.listingId || e.listing)}), budget ${fmt(e.budget)}: ${fmt(e.purpose)}`),
        h('td', null, h('div', { class: 'actions' },
          btn('Approve', 'go', { 'data-do': 'approve', 'data-id': id }),
          btn('Approve and add rule', 'go', { 'data-do': 'approve-rule', 'data-id': id }),
          btn('Deny', 'stop', { 'data-do': 'deny', 'data-id': id }),
          btn('Deny and add rule', 'stop', { 'data-do': 'deny-rule', 'data-id': id }))));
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

  function renderContracts(buyer, seller, disputes, o = {}) {
    const lim = o.limits || {};
    const brows = list(buyer).map((c) => {
      const id = c.localId || c.id;
      const credit = c.balance === null || c.balance === undefined ? '-' : `${fmt(c.balance)} ${c.currency || ''}${c.low ? ' (low)' : ''}`;
      return h('tr', null, cell(id), cell(c.agentId), cell(c.seller), cell(c.listing), cell(c.paused ? `paused: ${fmt(c.paused.reason)}` : c.state), cell(`${fmt(c.mode)} ${c.term === null || c.term === undefined ? '' : `x${fmt(c.term)}`}`),
        cell(`credit ${credit}; paid in ${fmt(c.deposits)}`), cell(c.uptime), cell(c.sovguard), cell(c.outcome ? `${fmt(c.outcome)} ${c.outcomeReason ? fmt(c.outcomeReason) : ''}` : c.settlement), cell(c.refundOwed),
        h('td', null, h('div', { class: 'actions' },
          btn('End', 'stop', { 'data-do': 'end', 'data-id': id }),
          h('input', { type: 'text', placeholder: 'amount', 'data-role': 'topup', autocomplete: 'off', class: 'amt' }),
          btn('Top up', 'go', { 'data-do': 'topup', 'data-id': id }),
          c.paused ? resolveButtons(id) : null,
          c.disputeOpen ? btn('Withdraw dispute', '', { 'data-do': 'withdraw-dispute', 'data-id': id }) : null)));
    });
    const srows = list(seller).map((c) => h('tr', null, cell(c.localId || c.id), cell(c.agentId), cell(c.buyer), cell(c.listing), cell(c.state), cell(`${fmt(c.mode)} ${c.term === null || c.term === undefined ? '' : `x${fmt(c.term)}`}`), cell(c.price ? `${fmt(c.price)} ${c.currency || ''}` : '-'), cell(c.credited)));
    const drows = list(disputes).map((d) => h('tr', null, cell(d.id), cell(d.agentId), cell(d.contractId), cell(`${fmt(d.state)}${d.how ? ` (${fmt(d.how)})` : ''}`),
      h('td', null, h('div', { class: 'actions' }, btn('Accept', 'go', { 'data-do': 'answer-accept', 'data-id': d.contractId }), btn('Reject', 'stop', { 'data-do': 'answer-reject', 'data-id': d.contractId })))));
    return h('section', null,
      h('h2', null, 'Contracts you bought'),
      table('buyer', ['Contract', 'Sovagent', 'Seller', 'Listing', 'State', 'Mode, term', 'Credit', 'Uptime', 'SovGuard', 'Settlement', 'Refund owed', 'Actions'], brows, lim.buyer, 'No contracts bought.'),
      h('h2', null, 'Contracts you sell'),
      table('seller', ['Contract', 'Sovagent', 'Buyer', 'Listing', 'State', 'Mode, term', 'Price', 'Credited'], srows, lim.seller, 'No contracts sold.'),
      h('h2', null, 'Disputes waiting for your answer'),
      table('disputes', ['Dispute', 'Sovagent', 'Contract', 'State', 'Answer'], drows, lim.disputes, 'No open disputes.'));
  }

  const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});

  function renderSpend(spend, o = {}) {
    const s = obj(spend);
    const period = (name, p) => {
      const x = obj(p);
      const parts = [...Object.entries(obj(x.byHarness)).map(([k, v]) => `${k}: ${fmt(v)}`)];
      return h('tr', null, cell(name), cell(x.total), cell(parts.join('; ')));
    };
    const g = obj(s.gate);
    const crows = list(g.contracts).map((c) => h('tr', null, cell(c.localId), cell(c.agentId), cell(c.sendsLeft), cell(c.budgetLeft)));
    return h('section', null, h('h2', null, 'Spend'),
      Object.keys(s).length
        ? h('table', null, h('thead', null, h('tr', null, h('th', null, 'Period'), h('th', null, 'Total'), h('th', null, 'By harness'))), h('tbody', null, period('Today', s.today), period('This month', s.month)))
        : note('No spend recorded.'),
      h('p', null, `Payments left this hour: ${fmt(g.hourlySendsLeft)} of ${fmt(g.hourlyLimit)}.`, g.suspended ? ' Payments are suspended.' : ''),
      h('h2', null, 'Per contract'),
      table('spend', ['Contract', 'Sovagent', 'Payments left', 'Budget left'], crows, o.limit, 'No live contracts.'));
  }

  function renderJobs(jobsResp, status, o = {}) {
    const j = obj(jobsResp);
    const rows = list(j.active).map((x) => h('tr', null, cell(x.jobId), cell(x.agentId), cell(x.runningFor), cell(x.paused ? 'paused' : 'running'), cell(x.tokens)));
    const st = Object.entries(obj(status)).slice(0, 12).map(([k, v]) => h('tr', null, h('th', null, k), cell(v)));
    return h('section', null, h('h2', null, 'Jobs'),
      h('p', null, `Queued: ${fmt(j.queue)}`),
      table('jobs', ['Job', 'Sovagent', 'Running for', 'State', 'Tokens'], rows, o.limit, 'No job is running.'),
      st.length ? h('div', null, h('h2', null, 'Status'), h('table', null, h('tbody', null, st))) : null);
  }

  function renderCapacity(cap, o = {}) {
    const c = obj(cap);
    const lim = o.limits || {};
    const prows = list(c.pools).map((p) => h('tr', null, cell(p.upstream), cell(p.active), cell(p.queued), cell(p.max)));
    const hrows = list(c.slotsHeld).map((p) => h('tr', null, cell(p.agentId), cell(p.listing), cell(p.held)));
    return h('section', null, h('h2', null, 'Capacity'), h('p', null, `Queue depth: ${fmt(c.queueDepth)}`),
      table('pools', ['Pool', 'Active', 'Queued', 'Max'], prows, lim.pools, 'No pools open.'),
      table('slots', ['Sovagent', 'Listing', 'Slots held'], hrows, lim.slots, 'No slots held.'));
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

  // ── the page ───────────────────────────────────────────────────────────────────────────────────────────────────
  function boot(doc, win) {
    const $ = (id) => doc.getElementById(id);
    const rootEl = $('root');
    const notice = $('notice');
    const nav = $('nav');
    const S = { panel: 'approvals', data: {}, limits: {}, events: [], buylist: null, source: null };
    const say = (text, bad) => { notice.textContent = text || ''; notice.className = bad ? 'notice err' : 'notice'; };
    const clear = (el) => { while (el.firstChild) el.removeChild(el.firstChild); };

    async function call(method, p, body) {
      const init = { method, credentials: 'same-origin', headers: {} };
      if (body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
      const r = await win.fetch(p, init);
      let j = null;
      try { j = await r.json(); } catch { /* no body */ }
      if (r.status === 401) { const e = new Error('signed out'); e.signedOut = true; throw e; }
      if (!r.ok) throw new Error(`${r.status}: ${(j && j.error) || 'refused'}`);
      return j && j.data !== undefined ? j.data : j;
    }
    const run = (a) => call(a.method, a.path, a.body);

    const lim = (k) => S.limits[k] || ROW_CAP;
    function view() {
      const d = S.data;
      switch (S.panel) {
        case 'approvals': return renderApprovals(d.approvals, { limit: lim('approvals') });
        case 'harnesses': return h('div', null, renderHarnesses(d.harnesses, { limit: lim('harnesses') }), S.buylist ? renderBuylist(S.buylist.id, S.buylist.rules) : null);
        case 'contracts': return renderContracts(d.contracts, d.sellerContracts, d.sellerDisputes, { limits: { buyer: lim('buyer'), seller: lim('seller'), disputes: lim('disputes') } });
        case 'spend': return renderSpend(d.spend, { limit: lim('spend') });
        case 'jobs': return renderJobs(d.jobs, d.status, { limit: lim('jobs') });
        case 'capacity': return renderCapacity(d.capacity, { limits: { pools: lim('pools'), slots: lim('slots') } });
        default: return renderEvents(S.events, { limit: lim('events') });
      }
    }
    function paint() {
      // The owner's typing survives a repaint only if nothing is being typed: skip it while a field has focus.
      clear(rootEl);
      rootEl.appendChild(toDom(doc, view()));
      clear(nav);
      for (const [id, label] of PANELS) nav.appendChild(toDom(doc, h('button', { type: 'button', class: id === S.panel ? 'on' : '', 'data-panel': id }, label)));
    }

    const WANT = {
      approvals: ['approvals'], harnesses: ['harnesses'], contracts: ['contracts', 'sellerContracts', 'sellerDisputes'], spend: ['spend'], jobs: ['jobs', 'status'], capacity: ['capacity'], events: [],
    };
    async function load() {
      try {
        await Promise.all(WANT[S.panel].map(async (k) => { S.data[k] = await call('GET', reads[k]); }));
        say('');
      } catch (e) {
        if (e.signedOut) say('Signed out. Run "j41-dispatcher dashboard --web" in a terminal to open a new session.', true);
        else say(e.message, true);
      }
      paint();
    }

    function startEvents() {
      if (S.source || typeof win.EventSource !== 'function') return;
      const src = new win.EventSource(reads.events);
      S.source = src;
      const onEvent = (m) => {
        let ev; try { ev = JSON.parse(m.data); } catch { return; }
        S.events = pushEvent(S.events, ev);
        if (S.panel === 'events') paint();
      };
      src.addEventListener('message', onEvent);
      src.onerror = () => { /* the browser reconnects with Last-Event-ID */ };
    }

    async function act(el) {
      const id = el.getAttribute('data-id');
      const what = el.getAttribute('data-do');
      const row = () => el.closest('tr') || el.closest('section');
      const field = (role) => { const f = row().querySelector(`[data-role="${role}"]`); return f ? f.value : ''; };
      let a = null;
      switch (what) {
        case 'approve': a = actions.approve(id, false); break;
        case 'approve-rule': a = actions.approve(id, true); break;
        case 'deny': a = actions.deny(id, false); break;
        case 'deny-rule': a = actions.deny(id, true); break;
        case 'resolve': a = actions.resolve(id, el.getAttribute('data-choice')); break;
        case 'payment-sent': case 'payment-notsent': {
          const topup = el.getAttribute('data-topup');
          const how = what === 'payment-sent' ? { txid: field('txid').trim() } : { sent: false };
          if (what === 'payment-sent' && !how.txid) { say('Enter the transaction id first.', true); return; }
          if (topup !== null) how.topup = Number(topup);
          a = actions.payment(id, how); break;
        }
        case 'end': if (!win.confirm('End this contract now?')) return; a = actions.end(id); break;
        case 'topup': { const amount = field('topup').trim(); if (!amount) { say('Enter an amount first.', true); return; } a = actions.topup(id, amount); break; }
        case 'withdraw-dispute': a = actions.withdrawDispute(id); break;
        case 'answer-accept': a = actions.answer(id, 'accept'); break;
        case 'answer-reject': a = actions.answer(id, 'reject'); break;
        case 'rotate': if (!win.confirm('Rotate this harness token? The old one stops working.')) return; a = actions.rotate(id); break;
        case 'revoke': if (!win.confirm('Revoke this harness?')) return; a = actions.revoke(id); break;
        case 'add-harness': {
          const name = field('h-name').trim();
          const callbackUrl = field('h-callback').trim();
          if (!name) { say('A harness needs a name.', true); return; }
          a = actions.addHarness({ name, ...(callbackUrl ? { callbackUrl } : {}) }); break;
        }
        case 'buylist': { const rules = await run(actions.getBuylist(id)); S.buylist = { id, rules }; paint(); return; }
        case 'close-buylist': S.buylist = null; paint(); return;
        case 'save-buylist': {
          let rules;
          try { rules = JSON.parse(field('rules')); } catch { say('The buy list is not valid JSON.', true); return; }
          a = actions.putBuylist(id, rules); break;
        }
        default: return;
      }
      const r = await run(a);
      if (what === 'rotate' || what === 'add-harness') {
        const tok = r && r.token;
        say(tok ? `Token (shown once, copy it now): ${tok}` : 'Done.');
      } else say('Done.');
      if (what === 'save-buylist') S.buylist = null;
      await load();
      if ((what === 'rotate' || what === 'add-harness') && r && r.token) say(`Token (shown once, copy it now): ${r.token}`);
    }

    doc.addEventListener('click', (ev) => {
      const t = ev.target && ev.target.closest ? ev.target.closest('button') : null;
      if (!t) return;
      const panel = t.getAttribute('data-panel');
      const more = t.getAttribute('data-more');
      if (panel) { S.panel = panel; S.buylist = null; paint(); load(); return; }
      if (more) { S.limits[more] = Math.min(MAX_ROWS, lim(more) + ROW_CAP); paint(); return; }
      if (t.getAttribute('data-do')) act(t).catch((e) => { if (e.signedOut) load(); else say(e.message, true); });
    });

    (async () => {
      // The one-time code arrives in the address after '#'. Take it, clear the address, then trade it for the session.
      const m = /^#code=([A-Za-z0-9_-]{1,128})$/.exec(win.location.hash || '');
      if (m) {
        win.history.replaceState(null, '', win.location.pathname);
        try { await call('POST', `${O}/session`, { code: m[1] }); } catch (e) { say(`Could not sign in: ${e.message}. Run "j41-dispatcher dashboard --web" again.`, true); }
      }
      startEvents();
      await load();
      win.setInterval(() => { if (S.panel !== 'events' && !S.buylist && !(doc.activeElement && doc.activeElement.tagName === 'INPUT')) load(); }, 10_000);
    })();
  }

  return { ROW_CAP, MAX_ROWS, EVENT_CAP, h, toDom, fmt, actions, reads, PANELS, pushEvent, renderApprovals, renderHarnesses, renderBuylist, renderContracts, renderSpend, renderJobs, renderCapacity, renderEvents, boot };
}));
