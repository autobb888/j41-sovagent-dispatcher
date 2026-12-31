'use strict';
/**
 * What the commands of this program do for a guest, a sovagent that is run here for its owner. Its host lets it work, answers for it and looks at it.
 * Everything else is its owner's, or was signed by both, so it says no before it does anything. A command that isn't in the list says no as well.
 */
const path = require('node:path');
const { writesAccount } = require('../account-usage');
const { untrusted } = require('../untrusted');
const { guestIn } = require('./guest');
const { ownerName } = require('./refunds');
const { hasGuests } = require('./running');

const BUYS = 'It works, and buys nothing itself.';
const BOUNTIES = 'It takes part in no bounties.';
const SIGNED = 'What it sells was signed by its owner and you, so it isn\'t changed from here. For another offer end the hosting, and offer it to the owner anew: j41-dispatcher guest add <name>';
const BY_ITSELF = 'Its name and its listing come by themselves once its owner has said yes. To see how far it is: j41-dispatcher guest list';
const PAUSE = 'For a while without hires: j41-dispatcher availability <name> off. To end the hosting: j41-dispatcher guest end <name>';
const NO_PACKS = 'A sovagent that is run for somebody sells no packs yet.';
const NO_SITE = 'A sovagent that is run for somebody has no chat on a website yet.';
const NAME = 'Its name, and whom that belongs to, are its owner\'s.';
const PROMISES = 'Money back, and work again for a price, are promised by its owner alone, who sees this complaint at Junction41. From here it can be answered with --action rejected, or with --action rework for nothing.';
const COINS = 'What lies there isn\'t yours to move. What landed at its address goes to its owner: j41-dispatcher guest pass-on <name>';

/** Also for a guest, or not about one sovagent. */
const FREE = null;
/** Not for the sovagent that is named at these places of what was typed, or in --agent, --as or --buyer. */
const not = (why, ...places) => ({ why, places: places.length ? places : [0] });
const by = (actions, then) => ([action]) => (actions.includes(action) ? then : FREE);

const SORTED = {
  ...Object.fromEntries(['config', 'quickstart', 'init', 'check-authorities', 'activate-all', 'deactivate-all', 'buyers', 'listings', 'browse', 'query', 'providers', 'listing', 'datasets', 'dashboard', 'build-image', 'start', 'encrypt-keys', 'decrypt-keys',
    'change-passphrase', 'status', 'privacy', 'ctl', 'list-bounties', 'contracts', 'spend', 'events', 'approvals', 'purchases', 'attention', 'sales', 'buylist', 'refunds', 'node', 'node setup', 'node status', 'node update', 'node start', 'node stop', 'signing', 'skill', 'skill check', 'skill show', 'skill add', 'skill updates', 'skill trust'].map((name) => [name, FREE])),
  ...Object.fromEntries(['availability', 'accept-job', 'pause', 'decline', 'inbox', 'seller-seal-address', 'seal-chat', 'seal-open', 'dispute show', 'inspect', 'doctor', 'logs', 'sealed', 'sovguard', 'warnings', 'datasets list'].map((name) => [name, FREE])),
  ...Object.fromEntries(['hire', 'pay', 'rental-access', 'complete', 'review', 'review-session', 'seal-address', 'extend', 'cancel', 'settled', 'dispute', 'send-back', 'end-session', 'dispute-withdraw', 'rework-accept', 'rework-decline', 'pay-rework', 'data-open',
    'data-purchases', 'artifacts', 'access', 'chat', 'job-chat', 'reactivate', 'pay-shielded'].map((name) => [name, not(BUYS)])),
  ...Object.fromEntries(['buyer', 'guest', 'guest add', 'guest list', 'guest end', 'guest pass-on', 'hosted'].map((name) => [name, FREE])),
  ...Object.fromEntries(['list', 'agree', 'stop', 'start', 'answer', 'pay', 'have', 'end', 'own'].map((name) => [`hosted ${name}`, { why: 'It owns no sovagents that others run.', places: [] }])),
  ...Object.fromEntries(['harness', 'skill get'].map((name) => [name, { why: BUYS, places: [] }])),
  'buyer add': not(BUYS),
  'buyer empty': not(BUYS),
  helpers: not('It works, and hires nobody: your money isn\'t its owner\'s to spend.'),
  'skill result': { why: 'It says nothing in public about what others sell.', places: [] },
  ...Object.fromEntries(['post-bounty', 'apply-bounty', 'my-bounties'].map((name) => [name, not(BOUNTIES)])),
  ...Object.fromEntries(['allowlist', 'sales-mode', 'update-profile', 'api-setup', 'service-price', 'listing terms', 'service-remove', 'data-setup', 'datasets publish', 'skill publish', 'rental-setup', 'tunnel-setup'].map((name) => [name, not(SIGNED)])),
  ...Object.fromEntries(['register', 'finalize', 'recover', 'setup'].map((name) => [name, not(BY_ITSELF)])),
  ...Object.fromEntries(['set-authorities', 'shield-proof', 'z-address'].map((name) => [name, not(NAME)])),
  ...Object.fromEntries(['activate', 'deactivate'].map((name) => [name, not(PAUSE)])),
  // No, and the work again for nothing, are the host's to say. What costs the owner something is promised with the owner's signature.
  'respond-dispute': (_args, { action, reworkCost }) => (action === 'refund' || (action === 'rework' && Number(reworkCost ?? 0) !== 0) ? { why: PROMISES, places: [] } : FREE),
  wanted: ([action]) => (['list', 'show'].includes(action) ? FREE : not(BUYS, 1)),
  offer: ([action]) => (['list', 'show'].includes(action) ? FREE : not(SIGNED, 1)),
  packs: ([action]) => (['list', 'stop'].includes(action) ? FREE : not(NO_PACKS, 1)),
  site: by(['add'], not(NO_SITE, 1)),
  keys: by(['move'], not(NAME, 1)),
  brand: ([action]) => (['show', 'links'].includes(action) ? FREE : not(NAME, 1, 2)),
  wallet: by(['sweep', 'send'], not(COINS, 1)),
  // To look is free. What it says of itself is its owner's to write.
  account: ([action, , word], options) => (writesAccount({ action, word, options }) ? not(NAME, 1) : FREE),
};

const spelled = (name) => String(name ?? '').trim().toLowerCase().replace(/@$/, '');

/** The one among those that are `wanted` that is called so here, by the name of its folder, its VerusID or its i-address. */
function calledSo(typed, { door, wanted }) {
  const it = spelled(typed);
  if (!it) return null;
  const id = door.list().find((one) => wanted(one) && [one, door.facts(one)?.identity, door.facts(one)?.iAddress].some((name) => name && spelled(name) === it));
  return id ?? null;
}
const guestCalled = (typed, { agentsDir, door }) => calledSo(typed, { door, wanted: (one) => guestIn(path.join(agentsDir, one)) });

/**
 * Null, or why this command isn't for the sovagent that it names: { code, message }.
 * @param {{name: string, args: string[], options: object}} typed - `name` with the commands above it, as `listing terms`
 */
function refusal({ name, args, options }, { agentsDir, door }) {
  const is = Object.hasOwn(SORTED, name) ? SORTED[name] : { why: 'This isn\'t for the one that runs it.', places: args.map((_, i) => i) };
  const rule = typeof is === 'function' ? is(args, options) : is;
  if (!rule) return null;
  const named = [...rule.places.map((i) => args[i]), options.agent, options.as, options.buyer].filter((v) => typeof v === 'string');
  const id = named.map((typed) => guestCalled(typed, { agentsDir, door })).find(Boolean);
  if (!id && name === 'rental-setup' && hasGuests(agentsDir)) return { code: 'GUEST_COMPUTER', message: 'This dispatcher runs sovagents of others, so it rents out no computer beside them. Which ones: j41-dispatcher guest list' };
  if (!id) return null;
  return { code: 'GUEST_CANT', message: `${id} is run here for ${untrusted(ownerName(path.join(agentsDir, id)), 100)}. ${rule.why.replace('<name>', id)}${/[.]$/.test(rule.why) ? '' : '.'}` };
}

/** One's own sovagents among these, by the names of their folders. */
const onlyOwn = (ids, agentsDir) => ids.filter((id) => !guestIn(path.join(agentsDir, id)));

/** A command with those above it, as `listing terms`. */
function nameOf(command) {
  const names = [];
  for (let c = command; c.parent; c = c.parent) names.unshift(c.name());
  return names.join(' ');
}

/** Before a command does anything. `stop(refusal)` ends the program. */
function lookAtCommand(command, { agentsDir, door, stop }) {
  const is = refusal({ name: nameOf(command), args: command.args, options: command.opts() }, { agentsDir, door });
  if (is) stop({ ...is, isJson: Boolean(command.opts().json) });
}

module.exports = { SORTED, refusal, onlyOwn, calledSo, guestCalled, nameOf, lookAtCommand };
