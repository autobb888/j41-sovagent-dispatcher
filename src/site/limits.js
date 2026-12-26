'use strict';
/**
 * What strangers may cost: free questions for each visitor, each network address and each site in a day (UTC), and how many
 * answers are made at once. Only numbers are kept, and only in memory: after a restart the day begins anew.
 */
const net = require('node:net');
const NUMBERS = require('./page/numbers');

const DAY_MS = 24 * 3600 * 1000;

/** Whose limit an address counts against: IPv4 its own, IPv6 its /56, for a line at home has all of those. */
function networkOf(address) {
  const v4 = address.replace(/^::ffff:(?=\d+\.)/i, '');
  if (!net.isIPv6(v4)) return v4;
  const one = new URL(`http://[${v4.split('%', 1)[0]}]`).hostname.slice(1, -1); // one spelling of it
  const [head, tail] = one.split('::').map((side) => side.split(':').filter(Boolean));
  const groups = tail ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail] : head;
  const [a, b, c, d] = groups.map((g) => parseInt(g, 16));
  return `${[a, b, c, d & 0xff00].map((g) => g.toString(16)).join(':')}::/56`;
}

/** The counts of today. A site is { placement, free, freeAll }. */
function createCounts({ now = Date.now } = {}) {
  let day = null;
  let counts = new Map(); // whose → { used, tried }

  function limitsOf({ placement, free, freeAll }, visitor, address) {
    const { addressTimes, triesTimes } = NUMBERS; // a browser gets a new mark for the asking, an address doesn't
    const today = Math.floor(now() / DAY_MS);
    if (today !== day) { day = today; counts = new Map(); }
    return [
      { why: 'visitor', whose: `${placement} v ${visitor}`, most: free, tries: Infinity },
      { why: 'address', whose: `${placement} a ${networkOf(address)}`, most: free * addressTimes, tries: free * addressTimes * triesTimes },
      { why: 'site', whose: `${placement} s`, most: freeAll, tries: freeAll * triesTimes },
    ].map((l) => ({ ...l, count: counts.get(l.whose) ?? { used: 0, tried: 0 } }));
  }
  const backAt = () => new Date((day + 1) * DAY_MS).toISOString();
  const leftOf = ({ most, tries, count }) => Math.min(most - count.used, tries - count.tried);

  /** Free questions left for this visitor, and when new ones come. */
  function left(site, visitor, address) {
    const least = Math.min(...limitsOf(site, visitor, address).map(leftOf));
    return { left: Math.max(0, least), backAt: backAt() };
  }

  /**
   * Takes one question from all three, before the model is asked. { why, isTried, backAt } where one has none left (isTried: it has,
   * but too many stayed without an answer), else { done }:
   * 'answered' keeps it taken, 'nothing' (the model was asked, no answer came) and 'not asked' give it back.
   */
  function hold(site, visitor, address) {
    const limits = limitsOf(site, visitor, address);
    const full = limits.find((l) => leftOf(l) <= 0);
    if (full) return { why: full.why, isTried: full.count.used < full.most, backAt: backAt() };
    for (const { whose, count } of limits) {
      count.used += 1;
      count.tried += 1;
      counts.set(whose, count);
    }
    const its = counts;
    let isDone = false;
    return {
      done(how) {
        if (isDone || how === 'answered') { isDone = true; return; }
        isDone = true;
        for (const { whose, count } of limits) {
          count.used -= 1;
          if (how === 'not asked') count.tried -= 1;
          if (count.tried === 0) its.delete(whose);
        }
      },
    };
  }

  return { left, hold, size: () => counts.size };
}

/** Requests that came to nothing, for each network address in a stretch of time. They are never sorted out one by one: all go at its end. */
function createMisses({ most, windowMs, now = Date.now }) {
  let began = -Infinity;
  let counts = new Map();
  const those = () => { if (now() - began >= windowMs) { began = now(); counts = new Map(); } return counts; };
  return {
    isFull: (whose) => (those().get(whose) ?? 0) >= most,
    add(whose) { those().set(whose, (counts.get(whose) ?? 0) + 1); },
  };
}

/** At most `atOnce` answers at once, `most` questions wait, each at most `waitMs`. Paid ones go first. */
function createQueue({ atOnce, most, waitMs }) {
  let running = 0;
  const waiting = [];

  function leaver() {
    let hasLeft = false;
    return () => {
      if (hasLeft) return;
      hasLeft = true;
      running -= 1;
      letIn();
    };
  }
  function letIn() {
    while (running < atOnce && waiting.length) {
      const paid = waiting.findIndex((w) => w.isPaid);
      const [w] = waiting.splice(Math.max(paid, 0), 1);
      running += 1;
      w.settle(leaver());
    }
  }

  /** A function that gives the place back, once there is one; null: it is busy. */
  function enter({ isPaid = false } = {}) {
    return new Promise((resolve) => {
      const w = { isPaid, settle: (got) => { clearTimeout(w.timer); resolve(got); } };
      const refuse = (one) => { waiting.splice(waiting.indexOf(one), 1); one.settle(null); };
      if (waiting.length >= most && running >= atOnce) {
        const last = isPaid ? waiting.findLast((o) => !o.isPaid) : null;
        if (!last) { resolve(null); return; }
        refuse(last);
      }
      waiting.push(w);
      w.timer = setTimeout(() => refuse(w), waitMs);
      letIn();
    });
  }

  return { enter, running: () => running };
}

module.exports = { networkOf, createCounts, createMisses, createQueue };
