'use strict';
/**
 * The dispatcher's end of the way to the worker of one sealed hire (../sealed-way.js says what lies where).
 *
 *   start(facts)      the folders, and hire.json for a worker that begins now
 *   give(item)        a message or a step: resolves when the worker has it on its disk
 *   run(), halt()     what the worker asks for is done, as it comes, through the desk (desk.js); `halt` resolves after one last look
 *   clear()           the hire is over: nothing of it stays here
 *
 * What the worker writes is checked before anything is done with it: its form, its size, how much of it. What it calls a file is a
 * word, and never a path. An ask that isn't as it has to be gets a code for an answer, and the hire goes on.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { isFileName, isFileType } = require('@junction41/sovagent-sdk/dist/sealed-hire/manifest.js');
const { ifThere, makeFolder, replace } = require('../disk-files');
const { isIAddress } = require('../job-parties');
const { deliveryWith, isFit, partsOf } = require('../sealed-measure');
const { fileOf, LIMITS, NUMBER_MAX, numberOf, WAY, WORK } = require('../sealed-way');
const { HireError, SENTENCES, codeOf } = require('./errors');
const { isObject } = require('./folder');
const { fateOf, waitOf } = require('./junction41');
const { HELD } = require('./look-at');
const { missingFor } = require('./room');
const { theirFolder } = require('./their-folder');

const TO_SEND = 'to-send';
const LOOK_MS = 300;
/** Whoever takes nothing for so long is stuck: a worker looks every second, whatever its model does. */
const STUCK_MS = 3 * 60_000;
const AGAIN_MS = { first: 5000, most: 5 * 60_000 };
const MINUTE = 60_000;

/** What a worker may say about itself. The sentence is ours: no word of its own gets into a log. */
const NOTES = {
  MODEL_AWAY: 'the model doesn\'t answer. It is tried again',
  BUDGET_USED: 'the tokens of this hire are used up. It waits for the buyer, or delivers what there is',
  CANARY: 'an answer had a part of its own instructions in it, so it wasn\'t sent',
  FILE_AWAY: 'a file of the buyer isn\'t here yet',
  FAILED: 'it couldn\'t do its work, and says so to the buyer',
  REWORKS_USED: 'the buyer wants more reworks than the terms allow. Answer them: this needs you',
};

/** These may go later, though the desk has a code of its own for them. */
const LATER = new Set(['NO_CONNECTION', 'HIRE_PAGE_WRONG', 'HIRE_BUSY', 'HIRE_NOT_ACCEPTED', 'HIRE_FILE_WAITS', 'HIRE_FILE_ABSENT', 'SOVGUARD_NOT_CHECKED', 'HIRE_DISK', ...HELD]);
const isForGood = (e) => (e?.name === 'SealedHireError' || e?.name === 'HireError' ? !LATER.has(e.code) : !e?.syscall && fateOf(e) !== 'later');

/** Files that this hire has no room for, that Junction41 didn't take in time, or whose list doesn't fit into a message. The buyer gets the text, and hears of it. */
const TOO_MUCH = new Set(['FILES_FULL', 'STORAGE_ALLOWANCE', 'FILE_TOO_LARGE', 'HIRE_FILES_TOO_MANY', 'HIRE_FILES_LATE']);
/** The words of a delivery whose text is too long for a message. */
const IN_FILE = (name) => `The work is in the file ${name}: it is too long for a message.`;
const IN_CHAT = 'The work is in the messages before this one: it is too long for one.';

const ID = /^[\x21-\x7e]{1,120}$/;
const LISTING = /^[A-Za-z0-9_-]{1,128}$/; // as Junction41 numbers them
const STORED = /^[0-9a-f]{32}$/;
const AMOUNT = /^(?=.*[1-9])\d{1,9}(?:\.\d{1,8})?$/;
const isCount = (v, most = 1e12) => Number.isInteger(v) && v >= 0 && v <= most;
const isText = (v, most) => typeof v === 'string' && v.trim() !== '' && Buffer.byteLength(v) <= most;

/** Each ask with its fields. All of them have to be there and to fit, and there may be no others. */
const FORMS = {
  say: { id: (v) => typeof v === 'string' && ID.test(v), text: (v) => isText(v, LIMITS.text) },
  file: { stored: (v) => typeof v === 'string' && STORED.test(v) },
  deliver: { round: (v) => isCount(v, 1000) && v > 0, text: (v) => isText(v, LIMITS.text), files: (v) => Array.isArray(v) && v.length <= LIMITS.files && v.every(isFile) },
  more: { id: (v) => typeof v === 'string' && ID.test(v), amount: (v) => typeof v === 'string' && AMOUNT.test(v), tokens: (v) => v === null || isCount(v, 1e9), why: (v) => isText(v, LIMITS.text) },
  find_helper: { id: (v) => typeof v === 'string' && ID.test(v), category: (v) => v === null || isText(v, 100), words: (v) => typeof v === 'string' && Buffer.byteLength(v) <= 1000 },
  hire_helper: {
    id: (v) => typeof v === 'string' && ID.test(v), turn: (v) => isCount(v), seller: isIAddress, listing: (v) => typeof v === 'string' && LISTING.test(v),
    text: (v) => isText(v, LIMITS.text), maxTotal: (v) => typeof v === 'string' && AMOUNT.test(v),
  },
  tell_helper: { id: (v) => typeof v === 'string' && ID.test(v), no: (v) => isCount(v, 1e6), text: (v) => isText(v, LIMITS.text) },
  finish_helper: { id: (v) => typeof v === 'string' && ID.test(v), no: (v) => isCount(v, 1e6), rating: (v) => v === null || (isCount(v, 5) && v > 0), text: (v) => v === null || isText(v, LIMITS.text) },
  pause: {},
  usage: { promptTokens: isCount, completionTokens: isCount, totalTokens: isCount, llmCalls: isCount },
  note: { code: (v) => Object.hasOwn(NOTES, String(v)) },
};
const hasOnly = (o, keys) => isObject(o) && Object.keys(o).length === keys.length && keys.every((k) => Object.hasOwn(o, k));
const isFile = (f) => hasOnly(f, ['name', 'type']) && isFileName(f.name) && isFileType(f.type);

/** What the worker asks, or an error for what is no ask. */
function readAsk(bytes) {
  let ask = null;
  try { ask = JSON.parse(bytes.toString('utf8')); } catch { /* none */ }
  const form = isObject(ask) && Object.hasOwn(FORMS, String(ask.what)) ? FORMS[ask.what] : null;
  if (!form || !hasOnly(ask, ['what', ...Object.keys(form)]) || !Object.entries(form).every(([k, fits]) => fits(ask[k]))) throw new HireError('WORKER_ASK_WRONG');
  return ask;
}

/**
 * @param {object} o
 * @param {string} o.dir - the hire's folder
 * @param {object} o.sealed - its desk
 * @param {(line: string) => void} o.say - a line about this hire for the log
 * @param {() => void} [o.onStuck]
 */
function createWay({ dir, sealed, say, onStuck = () => {}, now = Date.now, lookMs = LOOK_MS, stuckMs = STUCK_MS }) {
  const ours = path.join(dir, WAY);
  const root = path.join(dir, WORK);
  const theirs = theirFolder(root);
  const at = (...parts) => path.join(ours, ...parts);
  const nap = () => new Promise((go) => { setTimeout(go, lookMs); });
  const numbersIn = (folder) => (ifThere(() => fs.readdirSync(folder)) ?? []).map(numberOf).filter((n) => n !== null).sort((a, b) => a - b);
  const drop = (...parts) => fs.rmSync(at(...parts), { force: true });

  let last = 0; // the number of the newest item
  const lying = new Map(); // key -> number of an item that the worker hasn't taken yet
  let isOver = false;
  let running = null;
  let beat = null; // what the worker wrote last to show that it still turns
  let still = 0; // so many looks it has been the same
  const waits = new Map(); // number of an ask -> { until, tries }
  const beside = new Map(); // number -> { lane, run } of an ask that is done now beside the rest
  const asked = []; // when the last asks were looked at
  const told = new Set();
  let ending = { refused: null, isModelAway: false }; // of the worker that runs: why it may leave without its work
  const tell = (code, more = '') => { if (!told.has(code)) { told.add(code); say(`${code}: ${SENTENCES[code]}.${more}`); } };

  /** What the worker says it has, or 0. */
  function has() {
    try {
      const n = JSON.parse(theirs.read([], 'has.json', 100)?.toString('utf8') ?? '{}')?.n;
      return isCount(n, last) ? n : 0;
    } catch (e) {
      if (e.code === 'WORKER_FOLDER_WRONG') tell(e.code);
      return 0;
    }
  }

  async function give({ key, ...item }) {
    let n = lying.get(key);
    if (!n) {
      if (last >= NUMBER_MAX) throw new HireError('WORKER_STUCK');
      n = last + 1;
      replace(at('last.json'), JSON.stringify({ n })); // before the item: a number is never used twice
      last = n;
      replace(at('items', fileOf(n)), JSON.stringify({ n, key, ...item }));
      lying.set(key, n);
    }
    for (const from = now(); has() < n; await nap()) {
      if (isOver) throw new HireError('WORKER_ENDED');
      if (now() - from > stuckMs) { onStuck(); throw new HireError('WORKER_STUCK'); }
    }
    drop('items', fileOf(n));
    lying.delete(key);
  }

  // ── what the worker asks for ────────────────────────────────────────────────

  /** Its files, copied out of its folder once: what is sealed later is the copy, whatever it does with its own. */
  async function copied(n, files) {
    const folder = path.join(dir, TO_SEND);
    makeFolder(folder);
    const list = path.join(folder, fileOf(n));
    const places = files.map((f, i) => ({ path: path.join(folder, `${n}-${i}`), name: f.name, type: f.type }));
    if (fs.existsSync(list)) return places;
    let bytes = 0;
    for (const [i, { path: to }] of places.entries()) bytes += (await theirs.copy(['send'], `${n}-${i}`, to, LIMITS.bytes - bytes)).size;
    replace(list, '{}');
    return places;
  }
  /** The text as one more file of the delivery. */
  function asFile(n, text, places) {
    const folder = path.join(dir, TO_SEND);
    makeFolder(folder);
    let name = 'answer.txt';
    for (let i = 2; places.some((f) => f.name === name); i++) name = `answer-${i}.txt`;
    const at = path.join(folder, `${n}-answer`);
    replace(at, text);
    return { path: at, name, type: 'text/plain' };
  }
  /** Its files didn't fit, so it goes without them: written down with the words for the buyer, since what goes in a round is decided once. */
  const insteadOf = (n) => path.join(dir, TO_SEND, `${n}-instead`);
  const instead = (n) => { const text = ifThere(() => fs.readFileSync(insteadOf(n), 'utf8')); return text === null ? null : { words: missingFor(null, null), ...JSON.parse(text) }; };
  const noteInstead = (n, words) => replace(insteadOf(n), JSON.stringify({ words }));
  const dropCopies = (n) => {
    const folder = path.join(dir, TO_SEND);
    for (const name of ifThere(() => fs.readdirSync(folder)) ?? []) if (name === fileOf(n) || name.startsWith(`${n}-`)) fs.rmSync(path.join(folder, name), { force: true });
  };

  /** Each gives { isDone, result }. Not done: it is asked for once more, `laterMs` from now. */
  const DO = {
    /** Kept is enough: then it goes by itself. A part that can't be sent stops the ones behind it. */
    async say({ id, text }) {
      const parts = partsOf(text);
      for (const [i, part] of parts.entries()) await sealed.answer({ id: parts.length > 1 ? `${id}-${i + 1}of${parts.length}` : id, text: part });
      return { isDone: true };
    },
    async file({ stored }) {
      const into = at('files');
      makeFolder(into);
      const { size, check = null } = await sealed.getFile({ stored, into });
      return { isDone: true, result: { stored, size, ...(check ? { check } : {}) } };
    },
    async deliver({ round, text, files }, n) {
      if (round !== sealed.round()) throw new HireError('WORKER_ASK_WRONG');
      const places = files.length ? await copied(n, files) : [];
      const isLong = !isFit('delivery', text, deliveryWith(places));
      let is = null;
      if (!instead(n)) {
        try {
          const all = isLong ? [...places, asFile(n, text, places)] : places;
          is = await sealed.deliver({ text: isLong ? IN_FILE(all.at(-1).name) : text, files: all });
        } catch (e) {
          if (!TOO_MUCH.has(e.code) || (!places.length && !isLong)) throw e;
          const about = e.room || e.why ? '' : `${SENTENCES[e.code] ?? 'the list of the files doesn\'t fit into a message'}. `; // with numbers, or a code behind it, it was said when the files were given up
          say(`${codeOf(e)}: ${about}The text of the work is delivered without files.`);
          noteInstead(n, missingFor(codeOf(e), e.room ?? null, e.why));
        }
      }
      if (!is) {
        const { words } = instead(n);
        const isShort = isFit('delivery', text + words, deliveryWith([]));
        if (!isShort) await DO.say({ id: `work-${round}`, text });
        is = await sealed.deliver({ text: (isShort ? text : IN_CHAT) + (places.length ? words : ''), files: [], isInstead: true });
      }
      if (is.isDone) dropCopies(n);
      return is;
    },
    more: ({ id, amount, tokens, why }) => sealed.askMore({ id, amount, tokens, why }),
    find_helper: ({ what: _, ...o }) => sealed.helper({ what: 'find', ...o }),
    hire_helper: ({ what: _, ...o }) => sealed.helper({ what: 'hire', ...o }),
    tell_helper: ({ what: _, ...o }) => sealed.helper({ what: 'tell', ...o }),
    finish_helper: ({ what: _, ...o }) => sealed.helper({ what: 'finish', ...o }),
    async pause() { await sealed.pause(); return { isDone: true }; },
    async usage({ what: _, ...counts }) { await sealed.usage(counts); return { isDone: true }; },
    async note({ code }) { if (code === 'MODEL_AWAY') ending.isModelAway = true; say(`its worker says that ${NOTES[code]}.`); return { isDone: true }; },
  };

  const finish = (n, code, result = {}) => { replace(at('done', fileOf(n)), JSON.stringify({ n, code, ...result })); waits.delete(n); };

  /** One ask. False when it has to come again: what comes behind it waits then too. */
  async function handle(n) {
    let ask = null;
    try {
      const bytes = theirs.read(['asks'], fileOf(n), LIMITS.ask);
      if (!bytes) return true; // it took it back
      ask = readAsk(bytes);
      const is = await DO[ask.what](ask, n);
      if (is.isDone) { finish(n, is.code ?? null, is.result); return true; }
      return again(n, is.laterMs);
    } catch (e) {
      if (!isForGood(e)) return again(n, waitOf(e));
      if (e.code === 'WORKER_ASK_WRONG' || e.code === 'WORKER_FOLDER_WRONG') tell(e.code);
      else say(`${codeOf(e)}: what its worker wanted (${ask.what}) can't be done. ${SENTENCES[codeOf(e)] ?? ''}`);
      if (ask?.what === 'deliver') ending.refused = codeOf(e);
      dropCopies(n);
      finish(n, codeOf(e));
      return true;
    }
  }
  function again(n, laterMs) {
    const tries = (waits.get(n)?.tries ?? 0) + 1;
    waits.set(n, { tries, until: now() + Math.max(1000, Math.min(laterMs ?? AGAIN_MS.first * 2 ** (tries - 1), AGAIN_MS.most)) });
    return false;
  }

  /** The numbers of the asks that lie there and aren't done. What was done and is gone from the worker's folder is forgotten here. */
  function open() {
    const lie = theirs.names(['asks'], (name) => numberOf(name) !== null).map(numberOf);
    const done = new Set(numbersIn(at('done')));
    for (const n of done) {
      if (lie.includes(n)) continue;
      const { stored } = JSON.parse(fs.readFileSync(at('done', fileOf(n)), 'utf8'));
      if (stored) drop('files', stored); // it has its own copy
      drop('done', fileOf(n));
    }
    return lie.filter((n) => !done.has(n));
  }

  const isFull = () => { while (asked.length && asked[0] <= now() - MINUTE) asked.shift(); return asked.length >= LIMITS.asksInAMinute; };

  /**
   * One look at all that lies there. A file is fetched beside the rest: it may take minutes, and an answer doesn't wait for it. So are the asks for
   * helpers, one after the other: a helper that nobody can be asked about holds up no word to the buyer, and not the work.
   */
  async function look() {
    let isHelperAsked = false;
    for (const n of open()) {
      const { until = 0, lane = laneOf(n) } = beside.has(n) ? { lane: beside.get(n).lane } : waits.get(n) ?? {};
      if (lane === 'helper') {
        if (isHelperAsked || isOver) continue; // once the worker has ended, the next one of this hire asks
        isHelperAsked = true;
      }
      if (beside.has(n)) continue;
      if (until > now()) { if (lane) continue; return; }
      if (isFull()) return;
      asked.push(now());
      if (lane) {
        const run = handle(n).then((isDone) => { if (!isDone) waits.get(n).lane = lane; }).finally(() => { beside.delete(n); });
        beside.set(n, { lane, run });
        continue;
      }
      if (!await handle(n)) return;
    }
  }
  /** What is done beside the rest: 'file' or 'helper', else null. */
  function laneOf(n) {
    try {
      const { what } = readAsk(theirs.read(['asks'], fileOf(n), LIMITS.ask));
      return what === 'file' ? what : what.endsWith('_helper') ? 'helper' : null;
    } catch { return null; }
  }

  /** It takes nothing, and says nothing either. Counted in looks and not by the clock: a machine that slept isn't a worker that hangs. */
  function listen() {
    let is = beat;
    try { is = theirs.read([], 'alive', 50)?.toString('utf8') ?? null; } catch { /* a link, or a folder: no sign of life */ }
    still = is === beat ? still + 1 : 0;
    beat = is;
    if (still * lookMs <= stuckMs) return;
    still = 0;
    onStuck();
  }

  async function lookSafely() {
    try { await look(); } catch (e) { tell(codeOf(e, 'HIRE_DISK')); }
  }

  return {
    /** The folders of a worker that starts now. What an earlier one asked for still counts. */
    start({ soul = '', ...facts }) {
      isOver = false;
      still = 0;
      ending = { refused: null, isModelAway: false };
      for (const folder of [root, ours, at('items'), at('done'), at('files')]) makeFolder(folder);
      last = ifThere(() => JSON.parse(fs.readFileSync(at('last.json'), 'utf8')).n) ?? 0;
      for (const n of numbersIn(at('items'))) drop('items', fileOf(n)); // each of them comes again, with its key
      lying.clear();
      if (soul) replace(at('SOUL.md'), soul); else drop('SOUL.md'); // without one the worker has a sentence of its own
      // `run`: a worker that was left over from before reads that this hire isn't its own any more, and leaves.
      replace(at('hire.json'), JSON.stringify({ run: crypto.randomBytes(8).toString('hex'), ...facts }));
      return { work: root, way: ours };
    },
    give,
    run() {
      running ??= (async () => {
        while (!isOver) { await lookSafely(); if (!isOver) { listen(); await nap(); } }
      })();
    },
    /** The worker has ended. All that it asked for and that can be done now is done before this resolves. */
    async halt() {
      isOver = true;
      await running;
      running = null;
      await lookSafely();
      await Promise.all([...beside.values()].map(({ run }) => run));
    },
    /** What it said, or what was refused to it, that explains why it ended without its work. */
    ending: () => ending,
    /** Does something of it still wait to be done? */
    isWaiting: () => { try { return open().length > 0; } catch { return false; } },
    clear() { clearWork(dir); },
  };
}

/** Makes the folders in a worker's folder ours again: it may have closed one, and a closed folder can't be deleted. No link is followed. */
function openUp(folder) {
  fs.chmodSync(folder, 0o700);
  for (const e of fs.readdirSync(folder, { withFileTypes: true })) if (e.isDirectory()) openUp(path.join(folder, e.name));
}
/** Everything that a worker had of a hire. The worker has ended. */
function clearWork(dir) {
  for (const name of [WORK, WAY, TO_SEND]) {
    const folder = path.join(dir, name);
    try { fs.rmSync(folder, { recursive: true, force: true }); } catch (e) {
      if (!['EACCES', 'EPERM', 'ENOTEMPTY'].includes(e.code)) throw e;
      openUp(folder);
      fs.rmSync(folder, { recursive: true, force: true });
    }
  }
}
const hasWork = (dir) => [WORK, WAY, TO_SEND].some((name) => fs.existsSync(path.join(dir, name)));

module.exports = { createWay, clearWork, hasWork, NOTES };
