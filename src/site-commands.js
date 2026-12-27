'use strict';
/**
 * `j41-dispatcher site add|list|pause|resume|remove`: the chat of a sovagent on its seller's own website (src/site/). Junction41 gives the place a
 * number and one line to paste, and shows the chat there; the questions come here, to the seller's own computer.
 */
const fs = require('node:fs');
const path = require('node:path');
const { sovguardOn } = require('./access-contract-terms');
const { printableText } = require('./hire');
const { modelOf, lacksModel } = require('./model-check');
const { myServices } = require('./my-services');
const { findOne, readOnChainServices } = require('./onchain-listing');
const { lineOf } = require('./site/present');
const { SOUL_IS_READ, changeSites, checkSite, originOf, readSites } = require('./site/sites');
const { writingLine } = require('./who-can-read');

const refuse = (message, code = 'SITE_REFUSED') => Object.assign(new Error(message), { code });
const HAS_SOVGUARD = 'This listing has SovGuard on. A chat on a website comes for it when the frame can say so before the first question.';
const CHAT_OFF = 'Chats on websites can\'t be shown through this Junction41 yet.';
const LINE_UNKNOWN = '⚠️  The line that Junction41 gave for your website isn\'t one that this version knows, so it isn\'t shown. A newer version of this program may know it.';
/** So often, and with so long in between, the chat's own page is opened to see that it can be reached. The dispatcher looks at its list once a second. */
const LOOK = { times: 4, pauseMs: 2000, waitMs: 15_000 };

/** Whose line an address goes through, by its name or by what came with an answer: that company opens the line and closes it again, so it can read along. */
const CARRIERS = [[/(^|\.)trycloudflare\.com$/, 'Cloudflare'], [/(^|\.)ngrok(-free)?\.(app|dev|io)$/, 'ngrok'], [/(^|\.)loca\.lt$/, 'localtunnel'], [/(^|\.)serveo\.net$/, 'Serveo']];
const carrierOf = (origin, headers = null) => CARRIERS.find(([name]) => name.test(new URL(origin).hostname))?.[1] ?? (headers?.get('cf-ray') ? 'Cloudflare' : null);
const readsAlong = (who) => `Your address goes through ${who}, so ${who} can read the questions and the answers too. Visitors are told so.`;

/** The public address of this dispatcher: as the option says, as the config says, or where Junction41 sends its events now. */
async function publicOrigin({ address, configured, client, agentId }) {
  const said = address ?? (configured || null);
  if (said) return originOf(String(said).replace(/\/+$/, '')) ?? (() => { throw refuse(`${said} has to be an address like https://dispatcher.example, with nothing behind it.`); })();
  const end = `/webhook/${agentId}`;
  const hooks = await client.listWebhooks().catch(() => []);
  const now = (Array.isArray(hooks) ? hooks : []).map(({ url } = {}) => (String(url).endsWith(end) ? originOf(String(url).slice(0, -end.length)) : null)).filter(Boolean);
  if (!now.length) throw refuse('A chat on a website needs a public https address of this computer, and none is known. Start the dispatcher with one first: j41-dispatcher start --webhook-url https://…');
  return now.at(-1);
}

/** Opens the chat's own page, as a visitor's browser will. Gives the answer's headers, or null: it can't be reached. */
async function openOwn(url, { fetchPage = fetch, pause = (ms) => new Promise((go) => { setTimeout(go, ms); }) } = {}) {
  for (let i = 0; i < LOOK.times; i += 1) {
    if (i) await pause(LOOK.pauseMs);
    const res = await fetchPage(url, { redirect: 'error', signal: AbortSignal.timeout(LOOK.waitMs) }).catch(() => null);
    await res?.body?.cancel().catch(() => {});
    if (res?.status === 200) return res.headers;
  }
  return null;
}

const notThere = (e) => ['NOT_ENABLED', 'PACKS_NOT_THERE'].includes(e?.code);
const numberOf = (typed, name) => {
  if (typed === undefined) return undefined;
  if (!/^\d{1,6}$/.test(String(typed))) throw refuse(`${name} takes a whole number.`);
  return Number(typed);
};

async function addSite({ sovagent, listing, options, client, config, settings, say, confirm, look }) {
  const origin = originOf(options.on ?? '') ?? (() => { throw refuse('Say on which website, with nothing behind its name: --on https://shop.example'); })();
  const raw = await client.getIdentityRaw();
  const read = readOnChainServices(raw?.data ?? raw);
  if (!read.ok) throw refuse(read.message, read.code);
  const found = findOne(read.all ?? [], (read.all ?? []).find((s) => s?.offerId === listing)?.name ?? listing);
  if (!found.ok) throw refuse(found.message, found.code);
  const its = read.all?.[found.index];
  if (!its) throw refuse(`Its VerusID has no listing ${JSON.stringify(listing)}.${read.services.length ? ` There are: ${read.services.map((s) => JSON.stringify(s.name)).join(', ')}` : ''}`, 'NOT_ON_CHAIN');
  if (sovguardOn(its)) throw refuse(HAS_SOVGUARD, 'HAS_SOVGUARD');
  const lacks = lacksModel(settings, config);
  if (lacks) throw refuse(`${sovagent} has ${lacks}, so it can't answer. Give it a model first: j41-dispatcher dashboard`);
  if (!modelOf(settings, config)) throw refuse(`${sovagent} answers with a program of its own, and this chat needs a model.`);
  if (options.pages && !options.folder) throw refuse('--pages is where the texts of --folder can be read. Name the folder too.');
  if (options.folder && !fs.statSync(options.folder, { throwIfNoEntry: false })?.isDirectory()) throw refuse(`There is no folder ${options.folder}.`);

  const chatOrigin = await publicOrigin({ address: options.address, configured: config.runtime?.webhook_url, client, agentId: sovagent });
  const place = {
    state: 'on', agent: sovagent, listing: its.name.trim(), origin,
    ...(options.folder && { folder: path.resolve(options.folder) }), ...(options.pages && { pages: options.pages }), free: numberOf(options.free, '--free'), freeAll: numberOf(options.freeAll, '--free-all'),
  };
  checkSite('00000000', JSON.parse(JSON.stringify(place))); // throws what isn't right, before anybody hears of it
  const row = (await myServices(client)).find((s) => s.name?.trim() === place.listing);
  if (!row) throw refuse(`Junction41 doesn't list "${place.listing}" yet. It does once your VerusID with it is in a block.`);

  say(`The chat of ${sovagent}, "${printableText(its.name, 100)}", on ${origin}:`);
  say(`  Questions go to this computer at ${chatOrigin}, and to the company of your AI model. ${writingLine('site-chat')}`);
  const carrier = carrierOf(chatOrigin);
  if (carrier) say(`  ${readsAlong(carrier)}`);
  say(`  ${SOUL_IS_READ}${place.folder ? ` The same holds for every text in ${place.folder}.` : ''}`);
  say('  Free questions cost you what your model takes. A visitor has some each day, and all together have a limit: --free and --free-all.');
  if (!options.yes && !await confirm('Turn it on?')) throw refuse('Nothing was turned on.', 'NOT_CONFIRMED');

  let placement;
  try { placement = await client.addPlacement({ origin, serviceId: row.id, chatOrigin }); } catch (e) { throw notThere(e) ? refuse(CHAT_OFF, 'PACKS_OFF') : e; }
  const { id } = placement;
  checkSite(id, JSON.parse(JSON.stringify(place))); // the number is Junction41's word, and names a file's entry and an address here
  const its41 = lineOf(placement.line, id);
  changeSites((all) => ({ ...all, [id]: JSON.parse(JSON.stringify({ ...place, frame: its41?.frame })) }));

  const headers = await openOwn(`${chatOrigin}/j41/site/${encodeURIComponent(id)}/chat`, look);
  if (!headers) say(`⚠️  The chat can't be reached at ${chatOrigin} just now. It is once the dispatcher runs there: j41-dispatcher start --webhook-url ${chatOrigin}`);
  else if (!carrier && carrierOf(chatOrigin, headers)) say(`  ${readsAlong(carrierOf(chatOrigin, headers))}`);
  say(`✅ The chat ${id} is on.`);
  if (placement.line && !its41) return say(LINE_UNKNOWN);
  say(its41 ? `Paste this line into your website, where the button should be:\n\n${its41.line}\n` : 'This Junction41 has no page for websites yet. `site list` shows the line to paste once it has.');
}

/** Every website, with what it is for. The line to paste stands with it where Junction41 answers. */
async function listSites({ sites, clientOf, say }) {
  if (!sites.size) return say('No chat on a website is on. Add one: j41-dispatcher site add <sovagent> <listing> --on https://shop.example');
  const lines = new Map();
  for (const agent of new Set([...sites.values()].flatMap(({ site }) => site?.agent ?? []))) {
    try { for (const p of await (await clientOf(agent)).listMyPlacements()) lines.set(p.id, lineOf(p.line, p.id)?.line); } catch { /* without the lines */ }
  }
  for (const [id, { site, why }] of sites) {
    if (!site) { say(`${id}  isn't right in sites.json: ${why}`); continue; }
    say(`${id}  ${site.isOn ? 'on' : 'paused'}  ${site.origin}  ${site.agent}, "${printableText(site.listing, 100)}", ${site.free} free questions a day for a visitor, ${site.freeAll} for all${site.folder ? `, texts of ${site.folder}` : ''}`);
    if (lines.get(id)) say(`    ${lines.get(id)}`);
  }
  return undefined;
}

/** Turns one off, on again, or takes it away. Off here first: whatever Junction41 answers, the chat gives no more answers. */
async function switchSite({ action, id, sites, clientOf, running, options, say, confirm }) {
  const its = sites.get(id);
  if (!its) throw refuse(`There is no chat ${id}. j41-dispatcher site list shows them.`);
  const isOff = action !== 'resume';
  const bought = isOff && its.site ? running(its.site) : [];
  if (bought.length) {
    say(`${bought.length} pack${bought.length === 1 ? '' : 's'} of this listing ${bought.length === 1 ? 'runs' : 'run'}. Whoever bought one can't use it while the chat is off, and buyers of yours see a warning if that lasts:`);
    bought.forEach((line) => say(`  ${line}`));
    say('To end one: j41-dispatcher packs stop <order>');
  }
  if (isOff && !options.yes && (bought.length || action === 'remove') && !await confirm(action === 'remove' ? `Remove ${id}?` : `Pause ${id}?`)) throw refuse('It stays on.', 'NOT_CONFIRMED');
  if (its.site) checkSite(id, { ...its.site, state: 'on' });
  else if (action !== 'remove') throw refuse(`${id} isn't right in sites.json: ${its.why}`);
  const change = () => changeSites((all) => { const { [id]: one, ...rest } = all; return action === 'remove' ? rest : { ...rest, [id]: { ...one, state: isOff ? 'off' : 'on' } }; });
  if (isOff) change();
  let isTold = true;
  if (its.site) {
    try { await (await clientOf(its.site.agent)).changePlacement(id, { state: isOff ? 'off' : 'on' }); } catch (e) {
      if (!isOff) throw notThere(e) ? refuse(CHAT_OFF, 'PACKS_OFF') : e;
      isTold = notThere(e) || e?.code === 'PLACEMENT_NOT_FOUND'; // nothing shows there
    }
  }
  if (!isOff) change();
  say(`✅ ${id} is ${{ pause: 'paused', resume: 'on again', remove: 'gone' }[action]}.${isTold ? '' : ' Junction41 couldn\'t be told, so its button still shows there. Do it once more later.'}${action === 'remove' ? ' Take its line out of your website.' : ''}`);
}

/** One run of `site`. Throws what went wrong, in words. */
async function runSite({ action, ...o }) {
  let sites;
  try { sites = readSites(); } catch (e) { throw refuse(`sites.json can't be read (${e.message}), so no chat is on. Mend it, or delete it and add the chats again.`); }
  if (action === 'add') return addSite(o);
  return action === 'list' ? listSites({ sites, ...o }) : switchSite({ action, sites, ...o });
}

module.exports = { CHAT_OFF, HAS_SOVGUARD, carrierOf, openOwn, publicOrigin, runSite };
