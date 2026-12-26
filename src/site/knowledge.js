'use strict';
/**
 * The folder with the seller's texts, for the chat on their website: text and Markdown files, cut at their headings, and a plain
 * search for words in memory. No service and no model has a part in it.
 *
 * The folder is read in short slices, so that the dispatcher does its other work in between.
 */
const fs = require('node:fs/promises');
const path = require('node:path');
const { isApart } = require('./sites');

const IS_TEXT = /\.(?:md|markdown|txt)$/i;
const MOST_BYTES = 20 * 1024 * 1024;
const MOST_FILES = 10_000;
/** How often a question looks whether the files are still the same. */
const LOOK_AGAIN_MS = 10 * 60_000;
const SLICE_MS = 5;

const MOST_PARTS = 6;
const MOST_TOKENS = 6000;
const PART_CHARS = 4000;
/** A long question is searched with its rarest words: they say the most, and are the quickest. */
const MOST_WORDS = 40;
const tokensOf = (text) => Math.ceil(Buffer.byteLength(text) / 4);

// ── words ───────────────────────────────────────────────────────────────────

const WITHOUT_SPACES = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;
const RUNS = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]+|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}])[\p{L}\p{N}])+/gu;
/** "refund", "refunds" and "refunding" are one word here: without the s at the end, and only its first six letters. */
const stem = (word) => (word.length > 3 ? word.replace(/s$/, '') : word).slice(0, 6);
const pairsOf = (run) => (run.length < 2 ? [run] : Array.from({ length: run.length - 1 }, (_, i) => run.slice(i, i + 2)));
const wordsOf = (text) => (text.normalize('NFKC').toLowerCase().match(RUNS) ?? []).flatMap((run) => (WITHOUT_SPACES.test(run) ? pairsOf(run) : [stem(run)]));

/** They stand in every text, and say nothing about what a question is after. */
const NO_HELP = new Set(wordsOf('a about all also am an and any are as at be been but by can could did do does for from get had has have how i if in into is it its just like many me more much my no not of on or our please should so some tell than that the their them then there these they this to us was we were what when where which who why will with would you your'));

// ── cutting a text at its headings ──────────────────────────────────────────

const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const FENCE = /^\s*(?:```|~~~)/;
const asTitle = (heading) => heading.replace(/\s*\{#[^}]*\}$/, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[`*]/g, '').slice(0, 120);

/** The parts of one text, one after the other: { title, text }. `name`: what it is called where it has no heading. */
function* partsOf(whole, name, isMarkdown) {
  const text = isMarkdown ? whole.replace(/^---\r?\n[\s\S]{0,4000}?\r?\n---\r?\n/, '') : whole; // what a site's program reads, and no visitor
  const heads = [];
  let isCode = false;
  let from = 0;
  const titleOf = () => { const [first, ...rest] = heads.filter(Boolean); return [first ?? name, rest.at(-1)].filter(Boolean).join(': '); };
  function* until(end) {
    const its = text.slice(from, end).trim();
    from = end;
    if (its) yield { title: titleOf(), text: its };
  }
  for (let at = 0; at < text.length;) {
    let next = text.indexOf('\n', at) + 1 || text.length;
    if (next - from > PART_CHARS && at > from) yield* until(at);
    next = Math.min(next, at + PART_CHARS); // a line without an end
    const line = text.slice(at, next);
    if (isMarkdown && FENCE.test(line)) isCode = !isCode;
    const heading = isMarkdown && !isCode ? HEADING.exec(line.trimEnd()) : null;
    if (heading) {
      yield* until(at);
      heads.length = heading[1].length - 1;
      heads[heading[1].length - 1] = asTitle(heading[2]);
    }
    at = next;
  }
  yield* until(text.length);
}

// ── the folder ──────────────────────────────────────────────────────────────

/** Its texts, by name: { name, size, time }. Nothing hidden, and no link: it could lead out of the folder. */
async function textsIn(folder) {
  const found = [];
  const look = async (at) => {
    const entries = await fs.readdir(path.join(folder, at), { withFileTypes: true });
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (e.name.startsWith('.') || e.name === 'node_modules' || found.length >= MOST_FILES) continue;
      const name = path.join(at, e.name);
      if (e.isDirectory()) await look(name);
      else if (e.isFile() && IS_TEXT.test(e.name)) {
        const { size, mtimeMs } = await fs.stat(path.join(folder, name));
        found.push({ name, size, time: mtimeMs });
      }
    }
  };
  await look('');
  return found;
}

/** The address of a page: that of the folder and the name without its ending; `index` and `README` are the folder itself. */
function addressOf(pages, name) {
  if (!pages) return null;
  const parts = name.replace(IS_TEXT, '').split(path.sep);
  if (/^(?:index|readme)$/i.test(parts.at(-1))) parts[parts.length - 1] = '';
  return `${pages.replace(/\/*$/, '/')}${parts.map(encodeURIComponent).join('/')}`;
}

async function inSlices(work) {
  let from = performance.now();
  for (const step of work) { // eslint-disable-line no-unused-vars
    if (performance.now() - from < SLICE_MS) continue;
    await new Promise((go) => { setImmediate(go); });
    from = performance.now();
  }
}

/** Every part, and in which of them each word stands. */
async function readTexts(folder, texts, pages) {
  const parts = [];
  const places = new Map(); // word → [part, how often, part, how often, …]
  let length = 0;
  function* add({ name }, text) {
    const url = addressOf(pages, name);
    for (const part of partsOf(text, path.basename(name).replace(IS_TEXT, ''), !/\.txt$/i.test(name))) {
      const words = wordsOf(part.text);
      const often = new Map();
      for (const w of words) often.set(w, (often.get(w) ?? 0) + 1);
      for (const w of wordsOf(part.title)) often.set(w, (often.get(w) ?? 0) + 2); // a word of its heading says more
      for (const [w, n] of often) {
        const its = places.get(w);
        if (its) its.push(parts.length, n); else places.set(w, [parts.length, n]);
      }
      parts.push({ ...part, url, length: words.length });
      length += words.length;
      yield;
    }
  }
  for (const one of texts) {
    let text;
    try { text = await fs.readFile(path.join(folder, one.name), 'utf8'); } catch { continue; } // it went in between: the next look sees it
    await inSlices(add(one, text));
  }
  return { parts, places, usual: length / parts.length || 1 };
}

/**
 * @param {string} folder
 * @param {object} o
 * @param {string} [o.pages]                the address where the folder's texts can be read as pages
 * @param {(line: string) => void} [o.log]  what the seller has to know, once
 */
function createKnowledge(folder, { pages, now = Date.now, log = console.log, mostBytes = MOST_BYTES } = {}) {
  const nothing = () => ({ parts: [], places: new Map(), usual: 1 });
  let known = nothing();
  let is = null; // the files that `known` was made of
  let lookedAt = -Infinity;
  let looking = null;
  let said = null;
  const say = (line) => { if (line && line !== said) log(line); said = line; };

  async function look() {
    try {
      const real = await fs.realpath(folder); // it may have become a link since it was named
      const isOurs = !isApart(real);
      const all = isOurs ? [] : await textsIn(real);
      let bytes = 0;
      const texts = all.filter(({ size }) => (bytes + size > mostBytes ? false : (bytes += size) >= 0));
      const isNow = JSON.stringify(texts);
      if (isNow !== is) {
        known = nothing(); // every question waits for the new ones, so the old ones needn't be there twice
        known = await readTexts(real, texts, pages);
        is = isNow;
      }
      if (isOurs) say('The folder with its texts leads to one of the dispatcher\'s own now and isn\'t read, so it answers without them.');
      else say(texts.length < all.length ? `Only ${texts.length} of ${all.length} texts in its folder are read: together they are over ${Math.round(mostBytes / 1024 / 1024)} MB.` : null);
    } catch (e) {
      known = nothing();
      is = null;
      say(`The folder with its texts can't be read (${e.code ?? e.name}), so it answers without them.`);
    }
    lookedAt = now();
  }
  /** Looks at the folder, if it is time again. */
  function refresh() {
    if (now() - lookedAt >= LOOK_AGAIN_MS) looking ??= look().finally(() => { looking = null; });
    return looking ?? Promise.resolve();
  }

  /** What fits a question, the best first: [{ title, url, text }]. `before`: the question before it, for one like "And how long?". */
  async function search(question, before = '') {
    await refresh();
    const { parts, places, usual } = known;
    const wanted = new Map();
    for (const [text, weight] of [[before, 0.5], [question, 1]]) for (const w of wordsOf(text)) if (!NO_HELP.has(w)) wanted.set(w, weight);
    const there = [...wanted].filter(([word]) => places.has(word)).map(([word, weight]) => ({ weight, its: places.get(word) })).sort((a, b) => a.its.length - b.its.length);
    const scores = new Float64Array(parts.length);
    for (const { weight, its } of there.slice(0, MOST_WORDS)) {
      const rare = Math.log(1 + (parts.length - its.length / 2 + 0.5) / (its.length / 2 + 0.5));
      for (let i = 0; i < its.length; i += 2) scores[its[i]] += weight * rare * its[i + 1] / (its[i + 1] + 0.6 + 0.6 * parts[its[i]].length / usual);
    }
    const least = scores.reduce((most, score) => Math.max(most, score), 0) / 4;
    const best = [];
    scores.forEach((score, i) => { if (score > 0 && score >= least) best.push(i); });
    best.sort((a, b) => scores[b] - scores[a] || a - b);
    const found = [];
    let tokens = 0;
    for (const i of best) {
      if (found.length === MOST_PARTS) break;
      const { title, url, text } = parts[i];
      if (tokens + tokensOf(text) > MOST_TOKENS) continue;
      tokens += tokensOf(text);
      found.push({ title, url, text });
    }
    return found;
  }

  return { search, refresh };
}

module.exports = { createKnowledge, partsOf, tokensOf, MOST_TOKENS };
