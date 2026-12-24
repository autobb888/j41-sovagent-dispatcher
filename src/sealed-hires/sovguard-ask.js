'use strict';
/**
 * Asks a SovGuard about what came in here: nobody, the one that Junction41 runs, or one's own. It gets the opened words or the opened
 * file, sealed for it alone, and in which way to look at them. Nothing about the hire goes with it: no number, no names, no price, and
 * no address of either side. Junction41's also gets the pass that Junction41 gives for a hire, which doesn't say which one it is.
 *
 * Whose it is stands in the hire. Where the order that the buyer signed says that Junction41's reads this side, it is always asked, whatever
 * is entered since. Where it says nothing, one's own is asked or nobody: the one that is entered now, or else the one that this hire began with.
 *
 * What the SDK can't prove as SovGuard's answer to exactly this question is no answer. What follows from an answer is in look-at.js.
 */
const fs = require('node:fs');
const path = require('node:path');
const { askSovguard, isPassedFile, junction41Sovguard, ownSovguard } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { ifThere, makeFolder, ownTmp, replace } = require('../disk-files');
const { holdFile } = require('../file-lock');
const { getScanContext } = require('../sovguard-context');
const { codeOf } = require('./errors');
const { isObject } = require('./folder');
const { guardOfHire, oursOn } = require('./sovguard-choice');
const { createUsed, untilNextDay } = require('./sovguard-used');

const FILE = 'sovguard-keys.json';
/** For one question with all that belongs to it: the model may take seconds, and 25 MB have to go up. */
const TIMES = { wordsMs: 30_000, fileMs: 10 * 60_000 };
/** So many texts go in one question. */
const TEXTS_MAX = 20;
/** Before a pass runs out it is asked for anew. */
const PASS_SLACK_MS = 60_000;
/** The day's share is used up. A hire that gets paid has another one, so it isn't left until the next day. */
const LIMIT_AGAIN_S = 300;
/** A larger file isn't scanned on this computer: that would hold up everything else here. */
const LOCAL_BYTES = 256 * 1024;
/** SovGuard doesn't answer, or can't look now. Only then `on_down` counts: an answer that isn't SovGuard's is no reason to go on without it. */
const AWAY = new Set(['no_answer', 'too_late', 'model_failed', 'model_late', 'model_missing', 'pass_none', 'pass_not_there', 'pass_off']);
/** Why Junction41 gives no pass, as a reason of ours. */
const NO_PASS = {
  SOVGUARD_NOT_THERE: 'pass_not_there', SOVGUARD_PASS_OFF: 'pass_off', SOVGUARD_NOT_ON: 'pass_not_on', ACCEPT_PENDING: 'pass_early', HIRE_OVER: 'hire_over', TOO_MANY_REQUESTS_OPEN: 'requests_open',
};

/** After the end of a hire Junction41's pass is for texts only: `files` in it is 0. A pass that can't be read is SovGuard's to refuse. */
function isWithoutFiles(pass) {
  try { return JSON.parse(Buffer.from(String(pass).split('.')[1], 'base64url').toString('utf8')).files.hire === 0; } catch { return false; }
}

const unchecked = (code, retryAfter = null) => ({ result: 'not_checked', code, retryAfter });

/** Which keys each SovGuard had last, for all programs of this dispatcher: old ones that are served again are noticed. */
function createSeenKeys({ dir }) {
  const file = path.join(dir, FILE);
  const read = () => {
    const doc = JSON.parse(ifThere(() => fs.readFileSync(file, 'utf8')) ?? '{}');
    if (!isObject(doc)) throw new Error(`${FILE} is damaged`);
    return doc;
  };
  return (of) => ({
    load: () => (Object.hasOwn(read(), of) ? { v: 1, of, ...read()[of] } : null),
    async save({ signing, sealing }) {
      makeFolder(dir);
      const letGo = await holdFile(`${file}.lock`, { timeoutMs: 5000, staleMs: 2000 });
      if (!letGo) throw new Error(`${FILE} is in use`);
      try {
        const all = read();
        const was = Object.hasOwn(all, of) ? all[of] : { signing: 0, sealing: 0 };
        all[of] = { signing: Math.max(was.signing, signing), sealing: Math.max(was.sealing, sealing) };
        replace(file, JSON.stringify(all), { tmp: ownTmp(file) });
      } finally { letGo(); }
    },
  });
}

/** The look of this computer: the scanner of the SDK, by word patterns. 'passed', 'flagged', or null where it can't say. */
async function lookHere({ what, words, size, read, hire }, scan) {
  if (!scan) return null;
  let texts = words;
  if (what === 'file') {
    if (!(size <= LOCAL_BYTES)) return null;
    const parts = [];
    for await (const part of read()) parts.push(part);
    try { texts = [new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts))]; } catch { return null; }
    if (texts[0].includes('\0')) return null;
  }
  const source = what === 'file' ? 'workspace_file' : hire.role === 'seller' ? 'job_description' : 'other_agent';
  for (const text of texts) if ((await scan(text, { source, policy: 'quarantine' })).action !== 'allow') return 'flagged';
  return 'passed';
}

/**
 * @param {object} o
 * @param {'verus'|'verustest'} o.network
 * @param {string} o.agentId
 * @param {() => object} o.settings - readSettings of sovguard-choice.js: throws where they can't be read
 * @param {() => object} o.client - Junction41's, signed in as this sovagent: it gives the passes
 * @param {() => object[]} o.sources - two places where the VerusID of Junction41's SovGuard is looked up
 * @param {string} o.dir - the dispatcher's folder
 * @param {{wordsMs: number, fileMs: number}} [o.times]
 * @param {(line: string) => void} [o.log]
 * @returns {(question: object) => Promise<string|object>} - `ask` of look-at.js. It throws nothing that a caller would have to look at: an error is no yes
 */
function createAsker({ network, agentId, settings, client, sources, dir, times = {}, now = Date.now, scan = getScanContext, log = (line) => console.log(line) }) {
  const { wordsMs, fileMs } = { ...TIMES, ...times };
  const seen = createSeenKeys({ dir });
  const used = createUsed({ dir, agentId, now });
  const guards = new Map(); // one object for each SovGuard: it knows its keys for ten minutes
  const passes = new Map(); // job -> { pass, kind, until }
  const seconds = () => Math.floor(now() / 1000);

  function guardOf(target) {
    const { address, key, identity = key } = target.kind === 'own' ? target : oursOn(network);
    const name = `${identity} ${address}`;
    if (!guards.has(name)) {
      const o = { notes: seen(identity), now: seconds };
      guards.set(name, target.kind === 'own' ? ownSovguard({ address, key }, o) : junction41Sovguard(network, { ...o, sources: sources() }));
    }
    return guards.get(name);
  }

  /** { pass }, or { no }: why there is none. The one for an order that nobody has taken yet allows less, so it isn't used in the hire. */
  async function passFor(jobId, { isNew = false, isOrder = false } = {}) {
    for (const [id, { until }] of passes) if (until <= now()) passes.delete(id);
    const has = passes.get(jobId);
    if (!isNew && has && (isOrder || has.kind !== 'request')) return has;
    try {
      const { pass, kind, validUntil } = await client().getSovguardPass(jobId, { deadlineMs: 8000 });
      const is = { pass, kind, until: Date.parse(validUntil) - PASS_SLACK_MS };
      passes.set(jobId, is);
      return is;
    } catch (e) {
      return { no: unchecked(NO_PASS[codeOf(e)] ?? 'pass_none', Number.isFinite(e?.retryAfter) ? e.retryAfter : null) };
    }
  }

  const modeOf = ({ what, hire }) => (what === 'file' ? 'untrusted_content' : hire.role === 'seller' ? 'user_chat' : 'agent_output');

  async function once(q, target, o) {
    const { what, words, name, type, read, hire } = q;
    const { pass = null, kind = null, no } = target.kind === 'j41' ? await passFor(hire.jobId, { ...o, isOrder: what === 'order' }) : {};
    if (no) return no;
    if (what === 'file' && isWithoutFiles(pass)) return unchecked('files_over');
    const all = what === 'file' ? { name, type: type || 'application/octet-stream', read } : { words: words.length > TEXTS_MAX ? [...words.slice(0, TEXTS_MAX - 1), words.slice(TEXTS_MAX - 1).join('\n')] : words };
    const said = await askSovguard(guardOf(target), { what, ...all, mode: modeOf(q), ...(pass ? { pass } : {}) }, { timeoutMs: what === 'file' ? fileMs : wordsMs });
    if (target.kind === 'j41') {
      const share = what === 'file' ? 'files' : 'words';
      if (said.code === 'limit_reached') {
        const line = await used.full(hire.jobId, { what: share, kind });
        if (line) log(`[Sealed hire] ${line}.`);
        return { ...said, retryAfter: Math.min(LIMIT_AGAIN_S, Math.ceil(untilNextDay(now()) / 1000) + 5) };
      }
      if (said.code === 'keys_unknown') return unchecked('update_needed');
      if (said.result !== 'not_checked') await used.count(hire.jobId, { what: share, kind, bytes: what === 'file' ? q.size : words.reduce((n, w) => n + Buffer.byteLength(w), 0) });
    }
    if (what === 'file' && said.result === 'passed' && !await isPassedFile(said, read)) return unchecked('file_changed');
    return said;
  }

  return async function ask(q) {
    const target = guardOfHire(settings, agentId, q.hire);
    if (target.kind === 'off') return 'off';
    if (q.what !== 'file' && q.words.length === 0) return 'passed'; // nobody wrote anything in it
    if (target.kind === 'j41' && !oursOn(network)) return unchecked('sovguard_unknown');
    let said = await once(q, target);
    if (target.kind === 'j41' && said.code === 'pass_refused') said = await once(q, target, { isNew: true });
    if (said.code === 'pass_refused') return unchecked('pass_refused_twice');
    if (said.result !== 'not_checked') return said;
    if (said.code === 'kind_not_supported' && q.what === 'file' && settings().otherKinds === 'pass') return { result: 'goes_on', code: said.code, check: 'other_kind' };
    if (!AWAY.has(said.code)) return said;
    const { onDown } = settings();
    if (onDown === 'pass') return { result: 'goes_on', code: said.code, check: 'not_checked' };
    const here = onDown === 'local' ? await lookHere(q, scan()) : null;
    if (here === 'passed') return { result: 'goes_on', code: said.code, check: 'local' };
    return here === 'flagged' ? { result: 'flagged', code: 'found_here', check: 'local' } : said;
  };
}

module.exports = { createAsker, createSeenKeys };
