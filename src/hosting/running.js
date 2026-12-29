'use strict';
/** Guests in a running dispatcher: whom it works for from the start, how many hires of one it does at once, and who comes and goes while it runs. */
const path = require('node:path');
const { guestIn, isLately, readNote, writeNote } = require('./guest');
const { guestsIn, lookAfter } = require('./host');
const { nameThem } = require('./pass-on');
const { ownerName } = require('./refunds');
const { untrusted } = require('../untrusted');

const WAITS = { offered: 'its owner hasn\'t been asked yet', asked: 'waits for the yes of its owner', registering: 'its name is being registered', born: 'its listing comes next', published: 'its listing comes next' };
const OPEN = new Set(Object.keys(WAITS));

/**
 * Null for one's own sovagent. For a guest whether this dispatcher works for it: { isIn, isOver, why }. `isOver`: only for the hires that are there.
 * @param {() => string|null} [rentsOut] - what this dispatcher rents out as a computer, if it does
 */
function stands(agentDir, { rentsOut = () => null, now = Date.now() } = {}) {
  const guest = guestIn(agentDir);
  if (!guest) return null;
  let step;
  try { step = readNote(agentDir)?.step; } catch { /* nothing is done for it */ }
  const who = untrusted(ownerName(agentDir), 100);
  const gpu = rentsOut();
  if (guest.isUnread || !step) return { isIn: false, why: 'whose it is can\'t be read here, so nothing is done for it' };
  if (step === 'live') return gpu ? { isIn: false, why: `this dispatcher rents out a computer (${gpu}), and runs no sovagents of others beside that` } : { isIn: true, isOver: false };
  if (step === 'ended' && !gpu && isLately(guest, now)) return { isIn: true, isOver: true };
  return { isIn: false, why: step === 'ended' ? 'the hosting is over' : step === 'gone' ? `${who} has taken it back` : step === 'stuck' ? 'it stopped: j41-dispatcher guest list' : WAITS[step] };
}

/** Whether somebody's sovagent is here that is run now or will be: then this dispatcher does more than buy, and rents out no computer. */
const hasGuests = (agentsDir) => guestsIn(agentsDir).some(({ note }) => !note || !['ended', 'gone'].includes(note.step));

const atOnce = (config) => { const n = Number(config.guests?.at_once); return Number.isInteger(n) && n >= 1 ? n : 2; };
/** Whether a guest has as many hires as [guests] at_once lets it have. The next one waits, as it does where every place is taken. */
function isFull(state, id, { config, but = null }) {
  const working = [...state.active].filter(([jobId, job]) => job.agentId === id && jobId !== but).length + (state.sealedHires?.workingOn(id).filter((jobId) => jobId !== but && !state.active.has(jobId)).length ?? 0);
  return working >= atOnce(config);
}

/**
 * Looks after the guests of a dispatcher while it runs: every minute while one is on its way, else every ten.
 * @param {object} o
 * @param {object} o.state - `agents`
 * @param {() => object} o.parts - what host.js works with
 * @param {(id: string) => Promise<void>} o.join - from now on this dispatcher takes its hires
 * @param {(id: string, o: {isGone: boolean}) => Promise<void>} o.leave - it does nothing more for it. `isGone`: its key signs nothing any more, so its workers can't hand in what they do
 */
function createGuests({ state, agentsDir, parts, join, leave, log = console.log, now = Date.now }) {
  let last = 0;
  let busy = null;
  async function once() {
    const p = parts();
    await lookAfter({ ...p, say: log });
    for (const { id, dir, note } of guestsIn(agentsDir)) {
      const is = stands(dir, { rentsOut: p.rentsOut });
      const agentInfo = state.agents.find((a) => a.id === id);
      if (is.isIn && !is.isOver && !agentInfo) {
        try { await join(id); } catch (e) { log(`[Guest] ${id}: it can't take hires here yet (${untrusted(e.message, 300)}). It is tried again by itself.`); }
      }
      if (agentInfo && is.isOver) agentInfo.availabilityOff = true;
      if (agentInfo && !is.isIn) await leave(id, { isGone: note?.step === 'gone' });
    }
    for (const g of guestsIn(agentsDir).filter(({ note }) => note?.passedOn?.some((one) => !one.state))) {
      try { await nameThem(g, (await p.signedIn(g.note.host)).client, { ...p, now, say: (line) => log(`[Guest] ${g.id}: ${line}`) }); } catch { /* at the next round */ }
    }
  }
  /** The word that it takes hires, once, and only when it is true: its listing is in a block then, and Junction41 has its key for sealed hires. */
  function sayWhoTakesHires(here) {
    for (const { id, dir } of here.filter(({ note }) => note.step === 'live' && note.isNew)) {
      const sealed = state.sealedHires;
      if (!state.agents.some((a) => a.id === id) || !sealed || (sealed.isOn && !sealed.announced().some((a) => a.agentId === id && a.isAnnounced))) continue;
      writeNote(dir, { isNew: null });
      log(`[Guest] ${id}: takes hires now. ${untrusted(ownerName(dir), 100)} is paid for them.`);
    }
  }
  /** @param {boolean} [isNow] - Junction41 said that something happened */
  async function look(isNow = false) {
    if (state.shuttingDown) return;
    if (busy) { if (isNow) last = 0; await busy; return; }
    const here = guestsIn(agentsDir).filter(({ note, guest }) => note && (note.step !== 'gone' || isLately(guest, now())));
    sayWhoTakesHires(here);
    const isComing = here.some(({ id, note }) => OPEN.has(note.step) || note.takenSince || (note.step === 'live' && !state.agents.some((a) => a.id === id)));
    if (!here.length || (!isNow && now() - last < (isComing ? 55_000 : 595_000))) return;
    last = now();
    busy = once();
    try { await busy; } finally { busy = null; }
  }
  return { look };
}

module.exports = { atOnce, createGuests, hasGuests, isFull, stands };
