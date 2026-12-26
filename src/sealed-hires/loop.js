'use strict';
/**
 * The sealed hires of all sovagents of one dispatcher, kept going with few requests.
 *
 * Junction41's lists of jobs say of each sealed hire where its newest entry stands. Only a hire with something behind the place
 * that was reached here is asked for more. So 100 open hires of one sovagent cost one request at each `tick`, and one for each
 * of them that has news. News from the socket or a webhook and a poll end in the same place, `work`, which runs once at a time for
 * each hire. What a command left unsent is found on the disk.
 *
 * What fails is tried again after 5 seconds, then ever more rarely, at least every 5 minutes; when Junction41 names a time,
 * then. What it refuses for good reasons of its own is tried every hour.
 */
const { codeOf } = require('./errors');
const { waitOf } = require('./junction41');

const FIRST_WAIT_MS = 5000;
const LONGEST_WAIT_MS = 5 * 60_000;
const REFUSED_WAIT_MS = 3600_000;
const DAY = 24 * 3600_000;
/** A folder that can't be opened may be put back from a copy; what is told to the other side can't be taken back. */
const DAMAGED_MS = 10 * 60_000;
const OVER = new Set(['completed', 'cancelled', 'resolved', 'resolved_rejected', 'failed']);
/** These are faults of this computer. All others are the other side's, Junction41's or the line's, or are being dealt with. */
const OWN_FAULTS = new Set(['HIRE_FOLDER_DAMAGED', 'HIRE_FOLDER_NONE', 'HIRE_NOTES_DAMAGED', 'HIRE_FRAME_NOTES', 'HIRE_KEYS_LOST_HERE', 'KEYSTORE_LOCKED', 'KEYSTORE_KEY_GONE', 'HIRE_OWN_LOST', 'ENOSPC', 'EIO', 'EACCES', 'EROFS']);

/**
 * @param {object} o
 * @param {() => object[]} o.sovagents - what createSealedHires gives, for each sovagent that runs
 * @param {(hire: object, sovagent: object) => object|null} o.handlers - { message, event, notice } as `receive` takes them; null: here
 *   it is only sent, because a command takes this hire's messages
 * @param {(sovagent: object, jobs: object[]) => void} [o.listed] - gets each list of jobs that is read here, before the messages
 */
function createLoop({ sovagents, handlers, listed: tellListed = () => {}, log = (line) => console.log(line), now = Date.now, atOnce = 4, firstWaitMs = FIRST_WAIT_MS }) {
  const states = new Map(); // one per hire: { …, code: why the last pass stopped, noLook: why the folder can't be read }
  const pauses = new Map(); // sovagent id -> until when Junction41 wants no more requests
  const alone = new Map(); // sovagent id -> what is wrong with all of its hires
  const waiting = [];
  let working = 0;
  let isStopped = false;
  let cleanedAt = 0;

  const stateOf = (sealed, ref, jobId) => {
    const key = `${sealed.me.id} ${ref}`;
    if (!states.has(key)) states.set(key, { sealed, ref, jobId, running: null, isAgain: false, wait: 0, until: 0, timer: null, troubles: [], code: null, noLook: null, damagedSince: null, lookedAt: 0 });
    const s = states.get(key);
    s.jobId ??= jobId;
    s.sealed = sealed; // the sovagent may have been started anew
    return s;
  };

  async function turn() {
    if (working >= atOnce) await new Promise((go) => { waiting.push(go); });
    else working++;
  }
  const next = () => { const go = waiting.shift(); if (go) go(); else working--; };

  function later(s, { code, laterMs = null, isRefused = false }) {
    s.wait = isRefused ? REFUSED_WAIT_MS : laterMs ?? Math.min(s.wait ? s.wait * 2 : firstWaitMs, LONGEST_WAIT_MS);
    s.until = now() + s.wait;
    if (code === 'RATE_LIMITED') pauses.set(s.sealed.me.id, s.until);
    clearTimeout(s.timer);
    if (isStopped) return;
    s.timer = setTimeout(() => { work(s); }, s.wait);
    s.timer.unref();
  }

  /** What is said of a hire while it goes on. After its end nobody can do anything about it any more. */
  const troublesOf = (notes) => (notes.endedAt === null ? Object.values(notes.troubles) : []);

  async function once(s) {
    const hire = s.sealed.open(s.ref);
    if (!hire) return { code: null };
    const on = handlers(hire, s.sealed);
    // First what came: it shows whether this folder is an old copy, before a number is used a second time.
    const came = on && hire.jobId ? await hire.receive(on) : { code: null };
    const went = await hire.push({ notice: on?.notice });
    s.troubles = troublesOf(await hire.notes());
    return went.code && went.code !== 'SESSION_PAUSED' ? went : came;
  }

  /** Brings one hire up to date. Called while it runs, it runs once more after that. */
  function work(s) {
    if (isStopped) return Promise.resolve();
    if (s.running) { s.isAgain = true; return s.running; }
    s.running = (async () => {
      await turn();
      try {
        do {
          s.isAgain = false;
          clearTimeout(s.timer);
          const pause = (pauses.get(s.sealed.me.id) ?? 0) - now();
          if (pause > 0) { later(s, { laterMs: pause }); break; }
          let result;
          try { result = await once(s); } catch (e) {
            result = { code: codeOf(e), laterMs: waitOf(e) };
            if (s.code !== result.code && result.code !== 'HIRE_BUSY') log(`[Sealed hire] ${s.jobId || s.ref.slice(0, 16)} ${result.code}: it is tried again.`);
          }
          s.code = result.code;
          if (!result.code || result.code === 'HIRE_NOT_ACCEPTED' || result.code === 'TEXTS_REMOVED') { s.wait = 0; s.until = 0; }
          else later(s, result);
        } while (s.isAgain && !isStopped);
      } finally {
        next();
        s.running = null;
      }
    })();
    return s.running;
  }

  /** What a list of jobs says about the hires here: whether they are over, and whether there is something new. */
  async function heard(sealed, jobs) {
    const due = [];
    for (const job of jobs) {
      if (!job?.sealed || typeof job.jobHash !== 'string') continue;
      const s = stateOf(sealed, job.jobHash, job.id);
      try {
        const hire = sealed.open(job.jobHash);
        if (!hire) { states.delete(`${sealed.me.id} ${job.jobHash}`); continue; } // not made here, or gone: whoever takes orders looks (where, lose)
        s.damagedSince = null;
        s.noLook = null;
        if (!hire.jobId) await hire.setJob(job.id);
        const notes = await hire.notes();
        const isOver = OVER.has(job.status);
        if (isOver !== (notes.endedAt !== null)) await hire.ended(isOver);
        s.troubles = isOver ? [] : troublesOf(notes);
        const isNews = Number(job.sealed.last) !== notes.place && handlers(hire, sealed) !== null;
        const isWaiting = Boolean(notes.frames?.unsent.length || notes.frames?.again.length || notes.look.some((l) => l.next <= now()) || hire.hasFilesToSend());
        if ((isNews || isWaiting) && s.until <= now()) due.push(s);
      } catch (e) {
        s.noLook = codeOf(e);
        if (s.noLook === 'HIRE_KEYS_LOST_HERE') await tell(sealed, job);
        else if (s.noLook === 'HIRE_FOLDER_DAMAGED') {
          s.damagedSince ??= now();
          if (now() - s.damagedSince >= DAMAGED_MS && !OVER.has(job.status)) await tell(sealed, job);
        }
      }
    }
    await Promise.all(due.map(work));
  }

  /** The keys of this hire are lost: the other side is told once, and until that has worked it is tried at each look. */
  async function tell(sealed, job) {
    try { await sealed.lose({ ref: job.jobHash, jobId: job.id }); } catch (e) {
      log(`[Sealed hire] ${job.id} ${codeOf(e)}: the other side couldn't be told yet that the keys are lost here. It is tried again.`);
    }
  }

  async function tickOne(sealed) {
    const { id } = sealed.me;
    const refs = sealed.folders.refs();
    const trouble = refs.length ? sealed.canKeep() : null;
    alone.set(id, trouble?.code ?? null);
    const here = new Set([...refs, ...sealed.lost().map((x) => x.ref)]);
    for (const [key, s] of states) if (s.sealed.me.id === id && !here.has(s.ref) && !s.running) { clearTimeout(s.timer); states.delete(key); }
    if (here.size === 0 || trouble || (pauses.get(id) ?? 0) > now()) return;
    let jobs;
    try { jobs = await sealed.junction41().openJobs(); } catch (e) {
      const wait = waitOf(e);
      if (wait) pauses.set(id, now() + wait);
      alone.set(id, codeOf(e));
      return;
    }
    // A hire that isn't in the list any more is over, or will be there again: asked for by itself, and once a day after its end.
    const listed = new Set(jobs.map((j) => j.jobHash));
    for (const { ref, jobId } of sealed.list()) {
      if (listed.has(ref) || !jobId) continue;
      const s = stateOf(sealed, ref, jobId);
      if (now() - s.lookedAt < DAY) continue;
      try {
        const job = await sealed.junction41().job(jobId);
        s.lookedAt = now();
        if (job) jobs.push(job);
      } catch (e) {
        if (waitOf(e)) pauses.set(id, now() + waitOf(e));
        break;
      }
    }
    tellListed(sealed, jobs);
    await heard(sealed, jobs);
  }

  return {
    heard,
    /** Something new in this job, as the socket (`hire_message`) and the webhook (`message.new`) say it. */
    async news({ jobId }) {
      for (const sealed of sovagents()) {
        let s = [...states.values()].find((x) => x.jobId === jobId && x.sealed === sealed);
        if (!s) {
          const known = sealed.list().find((x) => x.jobId === jobId);
          if (known) s = stateOf(sealed, known.ref, jobId);
        }
        if (s) await work(s);
      }
    },
    /** Once a minute: one request for each sovagent that has sealed hires, and what follows from it. */
    async tick() {
      await Promise.all(sovagents().map(tickOne));
      if (now() - cleanedAt < DAY) return;
      cleanedAt = now();
      for (const sealed of sovagents()) if (!sealed.canKeep()) await sealed.clean();
    },
    /** For /health: codes, places and numbers of jobs, and nothing else. `isDegraded`: something is wrong on this computer. */
    health() {
      const list = [];
      for (const [agentId, code] of alone) if (code) list.push({ agentId, jobId: null, code, no: null, count: 1, at: null });
      for (const s of states.values()) {
        const own = [...new Set([s.noLook, s.code])].filter((code) => code && code !== 'HIRE_BUSY' && !s.troubles.some((t) => t.code === code)).map((code) => ({ code, no: null, count: 1, at: null }));
        for (const { code, no, count, at } of [...s.troubles, ...own]) list.push({ agentId: s.sealed.me.id, jobId: s.jobId, code, no, count, at });
      }
      return { isDegraded: list.some((t) => OWN_FAULTS.has(t.code)), troubles: list };
    },
    stop() {
      isStopped = true;
      for (const s of states.values()) clearTimeout(s.timer);
      return Promise.all([...states.values()].map((s) => s.running));
    },
  };
}

module.exports = { createLoop };
