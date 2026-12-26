'use strict';
/**
 * The chat with a sovagent on its seller's website, in the visitor's browser. The talk stays in this page and is gone with it; the
 * browser keeps one random mark, so that the free questions of a day can be counted. All text from elsewhere is put in as text.
 */
(function chat() {
  const NUMBERS = typeof module !== 'undefined' ? require('./numbers.js') : globalThis.J41_NUMBERS;
  const MARK = 'j41-site-visitor';

  // ── what needs no page ────────────────────────────────────────────────────

  /** What goes along with a question: the last turns, each no longer than a question. */
  const turnsToSend = (turns) => turns.slice(-NUMBERS.turns).map(({ role, content }) => ({ role, content: content.slice(0, NUMBERS.questionChars) }));

  function leftText({ left, most, backAt }, timeOf = (at) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })) {
    if (most === 0) return 'There are no free questions here.';
    if (left > 0) return `${left} free question${left === 1 ? '' : 's'} left today`;
    return `No free questions left today. New ones come at ${timeOf(backAt)}.`;
  }

  /** Who reads what is asked here. `carriedBy`: the company whose tunnel leads to the seller's program, or null. */
  const readersText = (carriedBy) => `The seller's program and the company of its AI model read what you write${carriedBy ? `, and ${carriedBy}, which carries it there, can too` : ''}. Junction41 doesn't.`;

  /**
   * Asks until there is an answer or a clear no. The same question under the same number costs nothing twice, so a line that breaks is
   * tried again, and `202` means: it isn't ready, ask on. null: nobody can be reached.
   */
  async function askOn(send, rest) {
    for (let broken = 0; broken < NUMBERS.lineTries;) {
      const got = await send().catch(() => null);
      if (got?.status === 202) { broken = 0; continue; }
      if (got?.body) return got;
      broken += 1;
      if (broken < NUMBERS.lineTries) await rest(1000 * 2 ** (broken - 1));
    }
    return null;
  }

  if (typeof module !== 'undefined') { module.exports = { turnsToSend, leftText, readersText, askOn }; return; }

  // ── the page ──────────────────────────────────────────────────────────────

  const { document } = globalThis;
  const $ = (id) => document.getElementById(id);
  const [talk, form, question, button] = ['talk', 'form', 'question', 'ask'].map($);
  const random = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
  const rest = (ms) => new Promise((go) => { setTimeout(go, ms); });

  /** Where the browser keeps nothing for a frame, the mark holds for this page. */
  function markOf() {
    try {
      const { localStorage } = globalThis;
      const mark = localStorage.getItem(MARK) || random();
      localStorage.setItem(MARK, mark);
      return mark;
    } catch { return random(); }
  }
  const visitor = markOf();
  const turns = [];
  let free = null;
  let isAsking = false;

  async function call(where, o) {
    const res = await fetch(where, o);
    return { status: res.status, body: await res.json().catch(() => null) };
  }

  /** An element with its attributes, a text and what stands in it. */
  function el(tag, { text = '', ...attributes }, ...inside) {
    const e = document.createElement(tag);
    for (const [name, value] of Object.entries(attributes)) e.setAttribute(name, value);
    e.append(text, ...inside);
    return e;
  }
  const turn = (from, kind, text) => el('div', { class: `turn ${kind}` }, el('p', { class: 'from', text: from }), el('p', { class: 'text', text, dir: 'auto' }));
  const show = (e) => { talk.append(e); talk.scrollTop = e.offsetTop - talk.offsetTop - 12; };

  function refresh() {
    if (free) $('left').textContent = leftText(free);
    button.disabled = isAsking || !free || free.left === 0 || !question.value.trim();
    question.style.height = 'auto';
    question.style.height = `${question.scrollHeight + 2}px`;
    const room = NUMBERS.questionChars - question.value.length;
    $('room').textContent = room > 200 ? '' : `Room for ${room} more character${room === 1 ? '' : 's'}`;
  }

  function sourcesOf(sources) {
    if (!sources?.length) return [];
    return [el('p', { class: 'pages', text: 'Read more:' }), el('ul', { class: 'pages', 'aria-label': 'Read more' }, ...sources.map(({ title, url }) => el('li', {}, el('a', { text: title, href: url, target: '_blank', rel: 'noopener noreferrer', title: 'Opens in a new tab' }))))];
  }

  /** What went wrong, under the question, and a button to ask it again. */
  function sayWrong(text, again) {
    const e = el('div', { class: 'turn', role: 'alert' }, el('p', { class: 'text wrong', text }));
    if (again) {
      const b = el('button', { type: 'button', class: 'again', text: 'Try again' });
      b.addEventListener('click', () => { e.remove(); question.focus(); again(); });
      e.append(b);
    }
    show(e);
  }

  async function answer(text, askId) {
    isAsking = true;
    refresh();
    const waits = turn(free.sovagent, 'waits', 'Writing an answer …');
    show(waits);
    const body = JSON.stringify({ askId, visitor, turns: turnsToSend([...turns, { role: 'user', content: text }]) });
    const got = await askOn(() => call('ask', { method: 'POST', headers: { 'content-type': 'application/json' }, body }), rest);
    waits.remove();
    isAsking = false;
    if (got?.body.free) free = { ...free, ...got.body.free };
    if (got?.status === 200) {
      turns.push({ role: 'user', content: text }, { role: 'assistant', content: got.body.answer });
      const its = turn(free.sovagent, '', got.body.answer);
      its.append(...sourcesOf(got.body.sources));
      show(its);
    } else if (!got) sayWrong('The chat can\'t be reached. Look whether you are online.', () => answer(text, askId)); // the same number: it may have been answered
    else sayWrong(got.body.error?.message || 'That didn\'t work.', got.status === 503 || got.status === 500 ? () => answer(text, random()) : null);
    refresh();
  }

  question.maxLength = NUMBERS.questionChars;
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = question.value.trim();
    if (button.disabled || !text) return;
    question.value = '';
    show(turn('You', 'yours', text));
    question.focus();
    answer(text, random());
  });
  question.addEventListener('input', refresh);
  question.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    if (!button.disabled) form.requestSubmit();
  });

  async function begin() {
    const got = await askOn(() => call('state', { headers: { 'x-j41-visitor': visitor } }), rest);
    if (got?.status !== 200) {
      $('intro').textContent = got?.body.error?.message || 'The chat can\'t be reached.';
      return;
    }
    const { sovagent, listing, carriedBy } = got.body;
    $('readers').textContent = readersText(carriedBy);
    free = { ...got.body.free, sovagent };
    document.title = listing;
    $('listing').textContent = listing;
    $('who').textContent = `${sovagent}, a sovagent, answers here`;
    $('intro').textContent = free.most ? `Ask what you want to know. ${free.most} question${free.most === 1 ? ' a day is' : 's a day are'} free.` : leftText(free);
    refresh();
  }
  begin();
}());
