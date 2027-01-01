'use strict';
/**
 * Which kinds of sealed order the sovagents of this program can keep at this moment: the words for them in X-J41-Reads (../app-id.js has those that always stand). A computer
 * has to be there and has to be reached, and so has a model. Without its word Junction41 sends the seller no such order, so no buyer pays for one that nobody could give them.
 */
const { READS_ORDERS } = require('@junction41/sovagent-sdk/dist/hires/order.js');
const { PASSWORD_ONLY } = require('../rental-job');
const { TYPES } = require('./kinds');

/** Of these kinds. */
const KINDS = Object.freeze({ computer: TYPES.computer, model: TYPES.model });
const WORDS = Object.freeze(Object.keys(KINDS).map((kind) => READS_ORDERS[kind]));

const WHAT = { computer: 'its computer', model: 'its model', data: 'its data' };
/** What is in the way, and what somebody does about it. Any other code stands for itself. */
const WHY = {
  RENTAL_PASSWORD_ONLY: [PASSWORD_ONLY, 'Set it up: j41-dispatcher rental-setup <sovagent>'],
  RENTAL_LAN_HOST: ['Its address works only at home, and Junction41\'s relay, which would bring buyers there, isn\'t on now', 'Give it a public ssh_hostname in config.toml, or wait until the relay is on'],
  HOME_GPU_NO_FREEZE: ['This computer can\'t stop one that is rented when its time is over', 'See why: j41-dispatcher doctor'],
  MODEL_NOT_SET: ['It isn\'t set up here which model answers', 'Say it: j41-dispatcher api-setup <sovagent> --upstream-url <address of the model>'],
  MODEL_NO_ADDRESS: ['Buyers call the model at an address of this dispatcher, and it has none on the internet', 'Give it one: j41-dispatcher tunnel-setup <sovagent> --help'],
  MODEL_DOOR_SHUT: ['Buyers call the model at this dispatcher, and it was started without an address for them', 'Start it with one: j41-dispatcher start --webhook-url <its https address>'],
  MODEL_ADDRESS_DEAD: ['Nobody gets here by the address that buyers call', 'Look whether its tunnel runs, and at: j41-dispatcher doctor'],
  MODEL_AWAY: ['The model behind it doesn\'t answer', 'Look whether its program runs. Once it answers, orders come again by themselves'],
  DATA_NO_ADDRESS: ['Its listing has no address on the internet where buyers reach it', 'Give it one: j41-dispatcher data-setup <sovagent> --website <its https address>'],
  DATA_ADDRESS_PASSING: ['The address in its listing works only at home, or only for a while', 'Give it one that stays: j41-dispatcher data-setup <sovagent> --website <its https address>'],
  DATA_ADDRESS_HERE: ['Its address stands only on this computer yet, and not in its listing', 'Publish it: j41-dispatcher data-setup <sovagent>, without --no-register'],
  JOB_IMAGE_OLD: ['What its jobs run in was built by an older version', 'Build it again: j41-dispatcher build-image'],
};
/** Why nobody can order this kind from a sovagent at this moment, and what to do: { code, why, todo, text }, of which `text` is one line for a person. */
function whyNotNow(id, kind, code) {
  const [why, how] = WHY[code] ?? [`This computer can't give it now (${code})`, 'See what is missing: j41-dispatcher doctor'];
  const todo = how.replaceAll('<sovagent>', id);
  return { code, why, todo, text: `Nobody can order ${WHAT[kind]} from ${id} now. ${why}. ${todo}` };
}
const notNow = (id, kind, code) => whyNotNow(id, kind, code).text;

/**
 * @param {object} o
 * @param {(agentInfo: object) => string[]} o.sells - the types of its listings
 * @param {Record<string, (agentInfo: object) => Promise<string|null>|string|null>} o.trouble - by kind: why it can't give one now, as a code
 * @param {(type: string) => Promise<boolean>} [o.isThere] - does Junction41 take this kind of listing sealed? Where it doesn't, its orders come in the form of before, and nothing here is
 *   in their way
 * @param {(line: string) => void} [o.log] - hears it when one can't be ordered any more, and when it can again
 */
function createCanTake({ sells, trouble, isThere = async () => true, log = () => {} }) {
  const last = new Map(); // sovagent → its words by the last look
  const inTheWay = new Map(); // sovagent → { kind: code } of the kinds that it sells, null where there is nothing
  async function look(agentInfo) {
    const { id } = agentInfo;
    const types = sells(agentInfo);
    const was = inTheWay.get(id) ?? {};
    const is = {};
    for (const [kind, type] of Object.entries(KINDS)) if (types.includes(type)) is[kind] = await trouble[kind](agentInfo) || null;
    last.set(id, Object.keys(is).filter((kind) => !is[kind]).map((kind) => READS_ORDERS[kind]));
    for (const kind of Object.keys(is)) if (is[kind] && !await isThere(KINDS[kind]).catch(() => false)) is[kind] = null;
    inTheWay.set(id, is);
    for (const [kind, code] of Object.entries(is)) {
      if (code && code !== was[kind]) log(`[Sealed hire] ${notNow(id, kind, code)}`);
      if (!code && was[kind]) log(`[Sealed hire] ${WHAT[kind][0].toUpperCase()}${WHAT[kind].slice(1)} can be ordered from ${id} again`);
    }
  }
  const stopped = (id) => Object.entries(inTheWay.get(id) ?? {}).filter(([, code]) => code).map(([kind, code]) => whyNotNow(id, kind, code));
  return {
    /** By the last look. None before the first one. */
    words: (id) => last.get(id) ?? [],
    /** What it sells and can't give now, by the last look: a line for each, or with why and what to do apart. */
    notNow: (id) => stopped(id).map(({ text }) => text),
    whyNotNow: stopped,
    /** Looks again. Only the first look is waited for: later the one before is good enough until this one is done. */
    async freshen(agentInfo) {
      const its = look(agentInfo).catch(() => { last.set(agentInfo.id, []); });
      if (!last.has(agentInfo.id)) await its;
    },
  };
}

module.exports = { WHY, WORDS, createCanTake, notNow };
