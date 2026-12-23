'use strict';
/**
 * The first line of a worker. The task comes after it, as the first message, so the greeting doesn't get it: a model or an
 * agent that had it did the whole work as its greeting, and then once more for the first message.
 */
const { buyerGreeting } = require('../model-outage');

/** More letters than this are no greeting. */
const MOST = 400;
const ASK = 'The buyer just connected. Introduce yourself briefly, in one or two short sentences. '
  + 'What they ordered comes with the next message: don\'t ask for it, and don\'t begin yet.';

/** What an agent on the seller's own backend is told first. */
const openingFor = (job, buyer) => [`You are hired. Buyer: ${buyer}. Payment: ${job.amount} ${job.currency}.`, ASK].join('\n');

/** The greeting in what came back, or null: nothing, a failure, or pages of work. */
function shortGreeting(text) {
  const line = buyerGreeting(text, '').trim();
  return line && line.length <= MOST ? line : null;
}

/** The lines as a model or a backend gets them, without our own marks. */
const plainLines = (log) => log.map(({ role, content }) => ({ role, content }));

/**
 * The seller's own lines in a chat, for a hire whose earlier worker left no journal: `isGreeted`, and what came `after` the
 * greeting. A worker greets first, so a short first line is the greeting, also one that a model wrote.
 */
function splitGreeting(messages, sellerIds) {
  const own = messages.filter((m) => m && m.type !== 'system' && m.type !== 'file' && sellerIds.includes(m.senderVerusId || m.sender_verus_id));
  return { isGreeted: own.length > 0, after: own.length && String(own[0].content || '').length <= MOST ? own.slice(1) : own };
}

module.exports = { MOST, ASK, openingFor, shortGreeting, plainLines, splitGreeting };
