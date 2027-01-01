'use strict';
/**
 * Whose SovGuard looks at what comes in here, in sealed hires: `[sovguard]` in config.toml. Each side chooses for itself and for
 * nobody else. The `sovguard` of a listing's setup and the one of an access contract are other settings, about hires and calls that
 * Junction41 can read.
 *
 *   selling, buying      what buyers send to these sovagents, and what sellers send to them: "off", "junction41", or the address of one's own
 *   [sovguard.agents.<id>]   the same two for one sovagent
 *   [sovguard.keys]      the public key of one's own, by its address
 *   on_down              when it doesn't answer: "hold" (all waits), "local" (this computer looks), "pass" (it goes on, labelled)
 *   other_kinds          a file that it can't look into, like a picture: "hold" (until a person lets it through), "pass" (it goes on, labelled)
 *   other_side           "any", or "not-junction41": no hire with a side that has Junction41's read what one sends
 *
 * Nothing entered is no choice: then the `sovguard` of the sovagent's own listing on the chain counts, for what it sells and for what it buys.
 * Yes in a listing that is on is Junction41's, for both sides, as soon as there is one: until then nobody checks, and that is said. A no, or no
 * listing, is nobody. A file that can't be read, or a value that isn't one of these, is an error and never "off".
 */
const fs = require('node:fs');
const TOML = require('@iarna/toml');
const known = require('@junction41/sovagent-sdk/dist/sealed-hire/sovguard/identity.js');
const { CONFIG_FILE, editDispatcherConfig } = require('../config-loader');
const { ifThere } = require('../disk-files');
const { HireError, codeOf } = require('./errors');
const { isObject } = require('./folder');

const SIDES = ['selling', 'buying'];
const ON_DOWN = ['hold', 'local', 'pass'];
const OTHER_SIDE = ['any', 'not-junction41'];
const OTHER_KINDS = ['hold', 'pass'];
const FIELDS = [...SIDES, 'on_down', 'other_kinds', 'other_side', 'keys', 'agents'];
const KEY = /^[A-Za-z0-9_-]{43}$/;
const OFF = Object.freeze({ kind: 'off' });
const OURS = Object.freeze({ kind: 'j41' });

/** Junction41's own SovGuard by another name would be asked without its pass, and said to be one's own. */
const OUR_HOSTS = /(?:^|\.)(?:sovguard|junction41)\.io$/;
const ours = () => Object.values(known.SOVGUARD).filter(Boolean);
/** Does this version know a SovGuard of Junction41's on this network? Until then `junction41` can't work. */
const oursOn = (network) => known.SOVGUARD[network] ?? null;
/** Does a listing's yes give this side Junction41's? Not while there is none: then it stops no hire. */
const countsOn = (isListed, network) => Boolean(isListed && oursOn(network));

/** The address of one's own, as it is asked: https, or this machine by its number. Throws what is wrong with it. */
function ownAddress(text) {
  let u = null;
  try { u = new URL(text); } catch { /* below */ }
  const isHere = u?.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(u.hostname);
  if (!u || !(isHere || u.protocol === 'https:') || u.username || u.password || u.search || u.hash) throw new HireError('SOVGUARD_ADDRESS');
  if (OUR_HOSTS.test(u.hostname.replace(/\.+$/, '')) || ours().some((g) => new URL(g.address).host === u.host)) throw new HireError('SOVGUARD_ADDRESS_OURS');
  return u.href;
}
function ownKey(text) {
  if (!KEY.test(String(text))) throw new HireError('SOVGUARD_KEY');
  if (ours().some((g) => g.signingKeys.includes(text))) throw new HireError('SOVGUARD_ADDRESS_OURS');
  return text;
}
/** An own address as it may be shown: it has a part that nobody else should know. */
function shortAddress(address) {
  const u = new URL(address);
  return u.pathname === '/' ? u.origin : `${u.origin}/…`;
}

const wrong = (field) => new HireError('SOVGUARD_SETTINGS_WRONG', { field });

/** The settings out of what stands in the file. Throws for the first that isn't as it has to be. */
function settingsOf(doc) {
  const is = doc.sovguard ?? {};
  if (!isObject(is)) throw wrong('[sovguard]');
  const none = Object.keys(is).find((k) => !FIELDS.includes(k));
  if (none !== undefined) throw wrong(`[sovguard] ${/^[\w-]{1,40}$/.test(none) ? none : 'has a name that isn\'t known'}`);
  const oneOf = (field, all) => {
    const v = is[field] ?? all[0];
    if (!all.includes(v)) throw wrong(`[sovguard] ${field}`);
    return v;
  };
  const table = (field) => {
    if (is[field] !== undefined && !isObject(is[field])) throw wrong(`[sovguard.${field}]`);
    return is[field] ?? {};
  };
  const keys = new Map();
  for (const [address, key] of Object.entries(table('keys'))) {
    try { keys.set(ownAddress(address), ownKey(key)); } catch (e) { throw wrong(`[sovguard.keys]: ${codeOf(e)}`); }
  }
  const choiceOf = (v, field) => {
    if (v === undefined) return null;
    if (v === 'off') return OFF;
    if (v === 'junction41') return OURS;
    let address = null;
    try { address = ownAddress(v); } catch (e) { throw wrong(`${field}: ${codeOf(e)}`); }
    if (!keys.has(address)) throw wrong(`${field}: its public key isn't under [sovguard.keys]`);
    return { kind: 'own', address, key: keys.get(address) };
  };
  const both = (o, where) => Object.fromEntries(SIDES.map((side) => [side, choiceOf(o[side], `${where} ${side}`)]));
  const agents = new Map(Object.entries(table('agents')).map(([id, o]) => {
    if (!isObject(o) || Object.keys(o).some((k) => !SIDES.includes(k))) throw wrong('[sovguard.agents]');
    return [id, both(o, '[sovguard.agents]')];
  }));
  return { ...both(is, '[sovguard]'), onDown: oneOf('on_down', ON_DOWN), otherKinds: oneOf('other_kinds', OTHER_KINDS), otherSide: oneOf('other_side', OTHER_SIDE), agents };
}

/** What is entered now. A file that isn't there has nothing in it; one that can't be read throws. */
function readSettings({ file = CONFIG_FILE() } = {}) {
  let doc = {};
  try {
    const text = ifThere(() => fs.readFileSync(file, 'utf8'));
    if (text !== null) doc = TOML.parse(text);
  } catch { throw wrong('config.toml'); } // an error of the parser has a piece of the file in it
  return settingsOf(doc);
}

/** What is entered for this sovagent on that side: { kind: 'off' | 'j41' | 'own', address, key }, or null for nothing. */
const entered = (settings, agentId, side) => settings.agents.get(agentId)?.[side] ?? settings[side];
/**
 * What a buyer has. `last`: what was entered here for their last order, 'off', 'own', 'j41', or null for nothing; `isAsked`: their account asks for
 * Junction41's on its VerusID (account-word.js). A choice that is gone from the file isn't replaced in silence: they are asked, unless the account
 * gives the same. What a listing of theirs says is for what they sell.
 */
function buyersChoice(settings, agentId, { last, isAsked }) {
  const is = entered(settings, agentId, 'buying');
  if (is) return is;
  const now = isAsked ? OURS : OFF;
  if (last && last !== now.kind) throw new HireError('SOVGUARD_BUYING_NEEDED');
  return now;
}

/**
 * What a seller has. `last`: what their newest key binding said, 'off', 'own', 'j41' or null; `wasEntered`: whether that was entered here;
 * `isListed`: a listing of theirs asks for SovGuard. The listing doesn't take the place of a choice that is gone: whoever had entered their own, or
 * none, is asked. False is that nobody entered it, or that they took it back: then it came from the listing, and may change with it. Null is that
 * nothing notes it, as with a key of an older version: it may have been a choice, so they are asked too.
 */
function sellersChoice(settings, agentId, { last, wasEntered, isListed }) {
  const is = entered(settings, agentId, 'selling');
  if (is) return is;
  if (wasEntered !== false && (last === 'own' || (last === 'off' && isListed))) throw new HireError('SOVGUARD_CHOICE_NEEDED');
  return isListed ? OURS : OFF;
}

/**
 * Whose looks at what comes in to this side of a hire. Where the order that the buyer signed says that Junction41's reads this side, it is
 * that one, whatever is entered since. Where it says nothing, it is one's own or nobody: as entered now, or else as when this hire began.
 * In a hire that isn't work it is never Junction41's: who buys data, a computer or a model's calls reads that Junction41 doesn't get what is in it.
 */
function guardOfHire(settings, agentId, hire) {
  const { role, guard } = hire;
  if (isReadByOurs(hire)) return OURS;
  const is = entered(settings(), agentId, role === 'buyer' ? 'buying' : 'selling');
  if (is && is.kind !== 'j41') return is;
  return guard?.kind === 'own' ? guard : OFF;
}

/** Does this program have Junction41's read what comes in to this side of the hire, by the order that the buyer signed? `kind`: what was ordered (kinds.js). */
const isReadByOurs = ({ role, line, kind = 'work' }) => kind === 'work' && (role === 'buyer' ? line.sovguardToBuyer : line.sovguardToSeller) === 'j41';

/** With Junction41's, nothing goes on while this version doesn't know one. It is never "off" by itself. */
function needThere(choice, network) {
  if (choice.kind === 'j41' && !oursOn(network)) throw new HireError('SOVGUARD_NOT_THERE');
  return choice;
}

/**
 * Enters a choice, for all sovagents or for one. `choice`: 'off', 'junction41', an address, null (takes it back), or undefined (stays).
 * What is in the file already has to be readable, except for what is set anew here.
 */
function writeSettings({ choice, side, agentId = null, key, onDown, otherSide, otherKinds }) {
  const address = typeof choice === 'string' && !['off', 'junction41'].includes(choice) ? ownAddress(choice) : null;
  if (onDown !== undefined && !ON_DOWN.includes(onDown)) throw new HireError('HIRE_VALUE', { field: 'on-down' });
  if (otherSide !== undefined && !OTHER_SIDE.includes(otherSide)) throw new HireError('HIRE_VALUE', { field: 'other-side' });
  if (otherKinds !== undefined && !OTHER_KINDS.includes(otherKinds)) throw new HireError('HIRE_VALUE', { field: 'other-kinds' });
  if (key !== undefined && !address) throw new HireError('HIRE_VALUE', { field: 'key' });
  const good = key === undefined ? null : ownKey(key);
  try {
    editDispatcherConfig((doc) => {
      if (!isObject(doc.sovguard)) doc.sovguard = {};
      const is = doc.sovguard;
      if (choice !== undefined) {
        const at = agentId === null ? is : ((is.agents ??= {})[agentId] ??= {});
        if (choice === null) delete at[side]; else at[side] = address ?? choice;
        if (agentId !== null && Object.keys(at).length === 0) delete is.agents[agentId];
      }
      if (address) {
        const has = Object.entries(is.keys ?? {}).find(([a]) => { try { return ownAddress(a) === address; } catch { return false; } });
        if (!good && !has) throw new HireError('SOVGUARD_KEY');
        if (good) { if (has) delete is.keys[has[0]]; (is.keys ??= {})[address] = good; }
      }
      if (onDown !== undefined) is.on_down = onDown;
      if (otherSide !== undefined) is.other_side = otherSide;
      if (otherKinds !== undefined) is.other_kinds = otherKinds;
      settingsOf(doc); // what is written can be read again
    });
  } catch (e) {
    if (e instanceof HireError) throw e;
    throw e?.code === 'CONFIG_UNREADABLE' ? wrong('config.toml') : e;
  }
}

module.exports = { readSettings, writeSettings, entered, buyersChoice, sellersChoice, guardOfHire, isReadByOurs, needThere, oursOn, countsOn, shortAddress, OFF, OURS, ON_DOWN, OTHER_SIDE };
