'use strict';
/**
 * What the commands of this program do for a VerusID that only buys. One that makes it sell, or work for others, says no before it does anything: its
 * listing could be hired, and nobody here would look at the hire. A command that isn't in the list says no as well.
 */
const { calledSo, nameOf } = require('../hosting/commands');
const { isBuyer } = require('./role');

/** It buys with it, looks at something, or takes something away; or it is about no single sovagent. */
const FINE = null;
/** It makes the one sell that is named at these places of what was typed. */
const sells = (...places) => places;
const by = (action, place) => ([typed]) => (typed === action ? sells(place) : FINE);
const all = (names, then) => Object.fromEntries(names.map((name) => [name, then]));

const SORTED = {
  ...all(['register', 'setup', 'finalize', 'activate', 'allowlist', 'sales-mode', 'availability', 'accept-job', 'seller-seal-address', 'update-profile', 'api-setup', 'service-price', 'listing terms',
    'data-setup', 'datasets publish', 'skill publish', 'rental-setup', 'tunnel-setup', 'apply-bounty', 'helpers'], sells(0)),
  offer: by('set', 1),
  packs: by('add', 1),
  site: by('add', 1),
  keys: by('move', 1),
  wanted: by('answer', 1),
  // To buy with it.
  ...all(['hire', 'pay', 'rental-access', 'complete', 'review', 'review-session', 'inbox', 'seal-address', 'seal-chat', 'seal-open', 'extend', 'cancel', 'settled', 'dispute', 'dispute show', 'send-back', 'end-session',
    'dispute-withdraw', 'rework-accept', 'rework-decline', 'pay-rework', 'data-open', 'data-purchases', 'artifacts', 'access', 'chat', 'job-chat', 'reactivate', 'pay-shielded', 'z-address', 'shield-proof',
    'post-bounty', 'my-bounties', 'harness', 'skill get', 'skill result', 'buyer add', 'buyer empty'], FINE),
  // Its name, its key, what is noted of it, and what takes away what it would sell. `wallet` has words of its own for it.
  ...all(['recover', 'set-authorities', 'account', 'brand', 'warnings', 'wallet', 'inspect', 'doctor', 'logs', 'sealed', 'sovguard', 'ctl', 'respond-dispute', 'decline', 'pause', 'deactivate', 'service-remove', 'datasets list'], FINE),
  // About no sovagent, or about all of them, and then a buyer is left out where it has to be (role.js, sellersOf).
  ...all(['config', 'quickstart', 'init', 'check-authorities', 'activate-all', 'deactivate-all', 'buyers', 'listings', 'browse', 'query', 'providers', 'listing', 'datasets', 'dashboard', 'build-image', 'start',
    'encrypt-keys', 'decrypt-keys', 'change-passphrase', 'status', 'privacy', 'list-bounties', 'contracts', 'spend', 'events', 'approvals', 'purchases', 'attention', 'node', 'node setup', 'node status', 'node update', 'node start', 'node stop', 'signing', 'sales', 'buylist', 'refunds', 'buyer', 'skill',
    'skill check', 'skill show', 'skill add', 'skill updates', 'skill trust', 'guest', 'guest add', 'guest list', 'guest end', 'guest pass-on', 'hosted', 'hosted list', 'hosted agree', 'hosted stop',
    'hosted start', 'hosted answer', 'hosted pay', 'hosted have', 'hosted end', 'hosted own'], FINE),
};

/**
 * Null, or why this command isn't for the one that it names: { code, message }.
 * @param {{name: string, args: string[], options: object}} typed - `name` with the commands above it, as `listing terms`
 */
function refusal({ name, args, options }, { door }) {
  const isSorted = Object.hasOwn(SORTED, name);
  const is = isSorted ? SORTED[name] : args.map((_, i) => i);
  const places = typeof is === 'function' ? is(args) : is;
  if (!places) return null;
  const named = [...places.map((i) => args[i]), ...(isSorted ? [] : [options.agent, options.as, options.buyer])].filter((v) => typeof v === 'string');
  const id = named.map((typed) => calledSo(typed, { door, wanted: (one) => isBuyer(door.facts(one)) })).find(Boolean);
  return id ? { code: 'BUYER_CANT', message: `${id} only buys. Nobody here would look at a hire of it, so it can't sell. For that set up another: j41-dispatcher setup <sovagent> <name>` } : null;
}

/** Before a command does anything. `stop(refusal)` ends the program. */
function lookAtCommand(command, { door, stop }) {
  const is = refusal({ name: nameOf(command), args: command.args, options: command.opts() }, { door });
  if (is) stop({ ...is, isJson: Boolean(command.opts().json) });
}

module.exports = { SORTED, refusal, lookAtCommand };
