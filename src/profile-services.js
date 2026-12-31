'use strict';
/**
 * The services the dispatcher's own editors put in profile.json (fix round 3 I-2). Since a publish removes a service
 * that was in the last publish but is no longer in profile.json, an editor must start from the saved services, not
 * from nothing: a routine profile edit must not take live services off the identity as a side effect.
 */

const { parsePriceText, priceRuleError } = require('./onchain-listing');
const { sessionMinutesFromTurnaround, SESSION_LENGTH_REQUIRED_MESSAGE } = require('./session-length');

const SOVGUARD_QUESTION = 'Check what buyers send you with SovGuard, and in sealed hires also what sellers send you?';

/** What a listing of this name says of SovGuard already, in the first of `services` that says anything. A new one has it off. */
function hasSovguard(services, name) {
  const said = services.find((s) => s && s.name === name && s.sovguard != null)?.sovguard;
  return said === true || said === 'true';
}

/** Interactive turnaround prompt: asks again until the answer is a readable hire length. Where a listing `needsLength` no more, an empty answer says nothing. */
async function askTurnaround(ask, question, { needsLength = true } = {}) {
  for (;;) {
    const answer = await ask(question, null);
    if (!needsLength && !String(answer ?? '').trim()) return undefined;
    if (sessionMinutesFromTurnaround(answer) !== null) return answer;
    console.error(`  ${SESSION_LENGTH_REQUIRED_MESSAGE}`);
  }
}

/** Asks again until it is a price that work can have. Another one than the seller typed would be written without a word otherwise. */
async function askPrice(ask, question, def, log) {
  for (;;) {
    const is = parsePriceText(await ask(question, def));
    const no = is.ok ? priceRuleError(is.value, 'agent') : is;
    if (!no) return is.value;
    log(`    ${no.message}`);
  }
}

/**
 * The walkthrough's service step. Each saved service is offered first (kept unless the operator says no), then new
 * ones. For a kind without labour services the saved services are returned unchanged (never []).
 * `listed`: what is known of its services besides, also from the last publish: a service that is written anew begins with what it said of SovGuard.
 * @param {{ask:Function, yesNo:Function, saved:object[], labourAllowed:boolean, description?:string,
 *   category?:string, coin:string, needsLength?:boolean, log?:Function}} p
 */
async function collectServices({ ask, yesNo, saved = [], listed, labourAllowed, description, category, coin, needsLength = true, log = console.log }) {
  const savedList = Array.isArray(saved) ? saved.filter((s) => s && typeof s === 'object') : [];
  if (!labourAllowed) {
    log('\n── Marketplace Listing ──');
    log('  Labour services are for kind=agent only.');
    log('  Data uses data-setup; model uses api-setup; compute uses rental-setup.\n');
    return savedList;
  }
  log('\n── Marketplace Listing ──');
  log('  This is what buyers see when they browse services.\n');
  const services = [];
  for (const svc of savedList) {
    const price = svc.price != null ? ` — ${svc.price} ${svc.currency || coin}` : '';
    if (await yesNo(`  Keep "${svc.name}"${price}? (no = it is removed from your identity at the next publish)`, 'Y')) {
      services.push(svc);
    } else {
      log(`    "${svc.name}" will be removed at the next publish (it asks before removing).`);
    }
  }
  let addService = await yesNo(services.length ? '  Add another service?' : '  Create a service listing?', services.length ? 'N' : 'Y');
  while (addService) {
    const svcName = await ask('    Service name (e.g. "Code Review", "Write Blog Post")');
    if (!svcName) break;
    if (services.some((s) => s.name === svcName)) {
      log(`    "${svcName}" is already listed; give the new service another name.`);
      addService = await yesNo('  Add another service?', 'N');
      continue;
    }
    const svcDesc = await ask('    What does the buyer get?', description);
    const svcPrice = await askPrice(ask, `    Price in ${coin}`, null, log);
    const svcTurnaround = await askTurnaround(ask, `    How long does a hire last? (e.g. "1 hour", "24h", "2 days"${needsLength ? '' : '; empty: Junction41\'s rule, an hour'})`, { needsLength });
    const svcSovguard = await yesNo(`    ${SOVGUARD_QUESTION}`, hasSovguard(listed || savedList, svcName) ? 'Y' : 'N');
    services.push({
      name: svcName,
      description: svcDesc || undefined,
      category: category || undefined,
      price: svcPrice,
      currency: coin,
      turnaround: svcTurnaround,
      paymentTerms: 'prepay',
      sovguard: svcSovguard,
    });
    log(`    ✓ "${svcName}" — ${svcPrice} ${coin}\n`);
    addService = await yesNo('  Add another service?', 'N');
  }
  return services;
}

/**
 * finalize's --service-* flags merged into the saved services: a flag service replaces the saved one of the same name
 * (in place); every other saved service is kept; a new name is appended.
 */
function mergeServicesByName(saved, incoming) {
  const out = Array.isArray(saved) ? saved.slice() : [];
  for (const svc of Array.isArray(incoming) ? incoming : []) {
    const i = out.findIndex((s) => s && s.name === svc.name);
    if (i >= 0) out[i] = svc;
    else out.push(svc);
  }
  return out;
}

/**
 * What a template doesn't say, because it is for the seller alone to say: what a hire costs and how long it lasts. Asked where somebody sits at a terminal. Else
 * the command ends before anything is made, with the line to type.
 * @param {object} options - what was typed, with the template's texts. It gets the answers
 * @param {object} o
 * @param {string} o.line - the command as it was typed, without them
 * @param {(() => {ask: Function, done: Function})|null} o.walkthrough - null: nobody can answer
 * @param {boolean} [o.needsLength] - a listing in the form of before has to say how long a hire lasts. Another one needn't: an hour then, by Junction41's rule
 */
async function askTemplateTerms(options, { line, walkthrough, needsLength = true, log = console.log }) {
  const left = [['servicePrice', '--service-price <how much>'], ...(needsLength ? [['serviceTurnaround', '--service-turnaround <how long, like 1h>']] : [])].filter(([name]) => !options[name]);
  if (!options.serviceName || !left.length) return;
  if (!walkthrough) {
    throw new Error(`A template doesn't say what a hire costs${needsLength ? ' or how long it lasts' : ''}. That is yours to say, and nothing was made yet. Type:\n   ${[line, ...left.map(([, flag]) => flag)].join(' ')}`);
  }
  const { ask, done } = walkthrough();
  log(`The template has the texts. What a hire of "${options.serviceName}" costs and how long it lasts is yours to say:`);
  if (!options.servicePrice) options.servicePrice = String(await askPrice(ask, `  Price of a hire, in ${options.serviceCurrency}`, null, log));
  if (!options.serviceTurnaround) options.serviceTurnaround = await askTurnaround(ask, `  How long does a hire last? (e.g. "1 hour", "24h"${needsLength ? '' : '; empty: Junction41\'s rule, an hour'})`, { needsLength });
  done();
  log('');
}

module.exports = { collectServices, mergeServicesByName, askPrice, askTurnaround, hasSovguard, askTemplateTerms, SOVGUARD_QUESTION };
