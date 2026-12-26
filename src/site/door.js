'use strict';
/**
 * The chat with a sovagent on its seller's own website, under /j41/site/<placement>/ of the dispatcher's public server. It is on only
 * where sites.json says so. Whoever asks here is a stranger: they get answers (answer.js) within limits (limits.js), and nothing else.
 *
 * What was asked and answered isn't kept: an answer stays in memory for ten minutes, for a page whose line broke, and is gone then.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { loadDispatcherConfig } = require('../config-loader');
const { sovguardOn } = require('../access-contract-terms');
const { modelOf, lacksModel } = require('../model-check');
const { labourMaxTokens } = require('../executors/local-llm');
const { isPrivateIp } = require('../proxy-handler');
const { answerVisitor } = require('./answer');
const { createKnowledge } = require('./knowledge');
const { networkOf, createCounts, createQueue } = require('./limits');
const NUMBERS = require('./page/numbers');
const { readSites, originOf } = require('./sites');

/** How long sites.json counts as it was read. */
const LOOK_AGAIN_MS = 1000;

const VISITOR = /^[A-Za-z0-9_-]{16,64}$/;
const ASK_ID = /^[A-Za-z0-9_-]{8,64}$/;

const PAGE = Object.fromEntries([['chat', 'chat.html', 'text/html'], ['numbers.js', 'numbers.js', 'text/javascript'], ['chat.js', 'chat.js', 'text/javascript'], ['chat.css', 'chat.css', 'text/css']]
  .map(([name, file, type]) => [name, { type: `${type}; charset=utf-8`, body: fs.readFileSync(path.join(__dirname, 'page', file)) }]));
const OFF_PAGE = '<!doctype html><html lang="en"><meta charset="utf-8"><title>No chat here</title><p>This chat isn\'t on.</p></html>';

const ALWAYS = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex' };
/** A page of ours: it loads and asks nothing but its own server, and only `frames` can show it. */
const pageRules = (frames) => `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors ${frames}`;

function send(res, status, body, headers = {}) {
  if (res.headersSent || res.destroyed) return;
  const isPage = Buffer.isBuffer(body) || typeof body === 'string';
  res.writeHead(status, { ...ALWAYS, 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(isPage ? body : JSON.stringify(body));
}
/** Every no has this form. */
const refusal = (status, code, message, more = {}) => ({ status, body: { error: { code, message }, ...more } });
const OFF = refusal(404, 'SITE_OFF', "This chat isn't on.");
const NOTHING = refusal(404, 'NOT_FOUND', 'Nothing is here.');
const FAILED = refusal(500, 'SITE_FAILED', 'Something went wrong here. Try again in a moment.');
const PACKS_OFF = refusal(503, 'PACKS_OFF', "Packs aren't on yet.");
const BUSY = refusal(503, 'SITE_BUSY', 'Many people are asking right now. Try again in a moment.');
const NO_ANSWER = refusal(503, 'NO_ANSWER', 'No answer came. Your question wasn\'t counted. Try again in a moment.');
const NONE_FREE = refusal(403, 'NO_FREE_QUESTIONS', 'There are no free questions here.');
const NOT_RIGHT = refusal(400, 'QUESTION_NOT_RIGHT', `A question has 1 to ${NUMBERS.questionChars} characters.`);
const NOT_OURS = refusal(403, 'NOT_THIS_PAGE', 'Only the page of this chat asks here.');

const LATER = { 'retry-after': NUMBERS.againSeconds };

/** What a page sent, as a question: { askId, visitor, turns, isPaid }, or null where it isn't one. The turns take it in turn, and the last is the visitor's. */
function questionOf(raw) {
  let asked;
  try { asked = JSON.parse(raw); } catch { return null; }
  const { askId, visitor, turns, code } = asked ?? {};
  if (typeof askId !== 'string' || !ASK_ID.test(askId) || typeof visitor !== 'string' || !VISITOR.test(visitor) || !Array.isArray(turns)) return null;
  const last = turns.slice(-NUMBERS.turns);
  if (last[0]?.role === 'assistant') last.shift();
  if (!last.length || last.length % 2 === 0) return null;
  if (last.some((t, i) => !t || t.role !== (i % 2 ? 'assistant' : 'user') || typeof t.content !== 'string' || !t.content.trim())) return null;
  if (last.at(-1).content.length > NUMBERS.questionChars) return null;
  return { askId, visitor, turns: last.map(({ role, content }) => ({ role, content: content.slice(0, NUMBERS.questionChars).toWellFormed() })), isPaid: code !== undefined };
}

/**
 * @param {object} o
 * @param {() => {id: string, identity: string}[]} o.agents   the sovagents that this dispatcher runs
 * @param {string} o.agentsDir
 * @param {(agentId: string) => object} o.settingsOf          its agent-config.json
 * @param {(agentId: string) => object[]} o.servicesOf        its listings, as they stand on chain
 */
function createSiteDoor({
  agents, agentsDir, settingsOf, servicesOf, config = loadDispatcherConfig, now = Date.now, log = console.log, waitMs = NUMBERS.lineSeconds * 1000, sendingAtOnce = NUMBERS.sending,
}) {
  const atOnce = config().site.answers_at_once;
  const queue = createQueue({ atOnce: Number.isInteger(atOnce) && atOnce > 0 ? atOnce : NUMBERS.answersAtOnce, most: NUMBERS.waiting, waitMs: NUMBERS.waitingSeconds * 1000 });
  const counts = createCounts({ now });
  const answers = new Map(); // one question of one visitor → { coming, until, letGo }
  const folders = new Map(); // folder and address → its texts
  const said = new Map(); // what it is about → what the seller was told of it last
  let sites = { at: -Infinity, all: new Map() };
  const sending = new Set(); // lines whose question isn't in yet, the longest first
  const underWay = new Map(); // address → how many questions of it

  /** For the seller, once as long as it stays the same. Never what somebody asked, nor what a provider said. */
  function say(placement, line, about = placement) {
    if (said.get(about) === line) return;
    said.set(about, line);
    log(`[Site] ${placement ? `${placement}: ` : ''}${line}`);
  }

  function placeOf(placement) {
    if (now() - sites.at >= LOOK_AGAIN_MS) {
      let all = new Map();
      try { all = readSites(); said.delete(''); } catch { say('', 'sites.json can\'t be read, so no chat on a website is on.'); }
      sites = { at: now(), all };
      const used = new Set([...all.values()].map(({ site }) => site && `${site.folder} ${site.pages}`));
      for (const key of folders.keys()) if (!used.has(key)) folders.delete(key);
    }
    return sites.all.get(placement);
  }

  /** The place with all that an answer needs, or null: it is off. The seller reads why, where they turned it on. */
  function siteOf(placement) {
    const its = placeOf(placement);
    if (!its || its.site?.isOn === false) return null;
    const { site } = its;
    const off = (why) => { say(placement, `its chat is off: ${why}.`, `off ${placement}`); return null; };
    if (!site) return off(its.why);
    const agent = agents().find((a) => a.id === site.agent);
    if (!agent) return off(`${site.agent} doesn't run here`);
    const listings = servicesOf(agent.id).filter((s) => s.name?.trim() === site.listing);
    if (!listings.length) return off(`no listing "${site.listing}" of ${agent.id} is known here by that name`);
    if (listings.some(sovguardOn)) return off('its listing has SovGuard on, and a chat on a website can\'t say so before the first question yet');
    const cfg = config();
    const settings = settingsOf(agent.id);
    const llm = modelOf(settings, cfg);
    const lacks = lacksModel(settings, cfg);
    if (lacks) return off(`${agent.id} has ${lacks}`);
    if (!llm) return off(`${agent.id} answers with a program of its own, and this chat needs a model`);
    const embed = originOf(cfg.site.embed_origin || new URL(cfg.platform.api_url).origin);
    if (!embed) return off('embed_origin under [site] in config.toml isn\'t an address like https://api.junction41.io');
    said.delete(`off ${placement}`);
    return { ...site, sovagent: agent.identity, llm, maxTokens: labourMaxTokens({ J41_LLM_MAX_TOKENS: settings.llmMaxTokens ?? settings.llm_max_tokens }), frames: `${embed} ${site.origin}` };
  }

  function textsOf({ placement, folder, pages }) {
    if (!folder) return null;
    const key = `${folder} ${pages}`;
    if (!folders.has(key)) folders.set(key, createKnowledge(folder, { pages, now, log: (line) => log(`[Site] ${placement}: ${line}`) }));
    return folders.get(key);
  }

  async function soulOf({ agent, sovagent }) {
    const own = await fs.promises.readFile(path.join(agentsDir, agent, 'SOUL.md'), 'utf8').catch(() => '');
    return own.trim().slice(0, NUMBERS.soulChars) || `You are ${sovagent}, a helpful sovagent.`;
  }

  const freeOf = (site, visitor, address) => {
    const { left, backAt } = counts.left(site, visitor, address);
    const most = Math.min(site.free, site.freeAll);
    return { left, most, backAt: most ? backAt : null };
  };

  // ── one question ──────────────────────────────────────────────────────────

  /** Counts a question of this address until its line is closed. false: it has as many as it may have. */
  function takeLine(res, address) {
    const whose = networkOf(address);
    const its = underWay.get(whose) ?? 0;
    if (its >= NUMBERS.ofOneAddress) return false;
    underWay.set(whose, its + 1);
    res.once('close', () => { const rest = underWay.get(whose) - 1; if (rest) underWay.set(whose, rest); else underWay.delete(whose); });
    return true;
  }

  /** What a page sent, or null: nothing came, and there is nobody to answer. Where too many are at it, the one that takes the longest makes room. */
  async function bodyOf(req, res, readBody) {
    if (sending.size >= sendingAtOnce) {
      const [longest] = sending;
      sending.delete(longest);
      longest.destroy();
    }
    sending.add(req);
    const late = setTimeout(() => req.destroy(), NUMBERS.sendingSeconds * 1000);
    return readBody(req, res, NUMBERS.questionBytes).finally(() => { clearTimeout(late); sending.delete(req); });
  }

  const sayShared = ({ placement }, address) => {
    if (isPrivateIp(address)) say(placement, `its visitors come from one address of this computer or its network (${address}) and share one limit. If they come through a Cloudflare tunnel that runs on this computer itself, set behind_cloudflare = true under [runtime] in config.toml. Behind another proxy, or one in a container, they can't be told apart.`, `shared ${placement}`);
  };

  /** Waits for a turn, asks, and counts. What comes back is { status, body }. */
  async function answerFor(site, turns, held) {
    const leave = await queue.enter();
    if (!leave) { held.done('not asked'); return BUSY; }
    try {
      const got = await answerVisitor({ ...site, soul: await soulOf(site), texts: textsOf(site), turns });
      if (got.text) {
        held.done('answered');
        said.delete(site.placement);
        return { status: 200, body: { answer: got.text, sources: got.sources } };
      }
      say(site.placement, `its sovagent ${site.agent} gave no answer (${got.why}).`);
    } catch (e) {
      say(site.placement, `its sovagent ${site.agent} gave no answer (${e.code ?? e.name}).`);
    } finally {
      held.done('nothing'); // after an answer this changes nothing
      leave();
    }
    return NO_ANSWER;
  }

  function begin(key, site, turns, held) {
    const one = { until: Infinity, letGo: null };
    one.coming = answerFor(site, turns, held).then((got) => {
      if (got === BUSY) answers.delete(key); else one.until = now() + NUMBERS.keptMinutes * 60_000;
      return got;
    });
    answers.set(key, one);
    return one;
  }

  const sweep = setInterval(() => { for (const [key, { until }] of answers) if (now() >= until) answers.delete(key); }, 60_000);
  sweep.unref();

  async function ask({ req, res, site, address, readBody }) {
    // A page of somebody else could send words too, but not under this name without asking first, and nobody here says yes to that.
    const isOurs = /^application\/json\b/i.test(req.headers['content-type'] ?? '') && ['same-origin', undefined].includes(req.headers['sec-fetch-site']);
    if (!isOurs) return NOT_OURS;
    if (!takeLine(res, address)) {
      sayShared(site, address);
      return { ...BUSY, headers: { ...LATER, connection: 'close' } };
    }
    const raw = await bodyOf(req, res, readBody);
    if (raw === null) return null; // readBody has answered
    const asked = questionOf(raw);
    if (!asked) return NOT_RIGHT;
    if (asked.isPaid) return PACKS_OFF;
    const { visitor, turns } = asked;
    const free = () => freeOf(site, visitor, address);
    if (free().most === 0) return { status: NONE_FREE.status, body: { ...NONE_FREE.body, free: free() } };
    const key = crypto.createHash('sha256').update(JSON.stringify([site.placement, visitor, asked.askId, turns])).digest('base64');
    let one = answers.get(key);
    if (one && now() >= one.until) one = null;
    if (!one) {
      const held = counts.hold(site, visitor, address);
      if (held.why) {
        if (held.why === 'address') sayShared(site, address);
        const text = held.isTried ? 'Too many questions stayed without an answer today. Come back tomorrow.' : held.why === 'site' ? 'The free questions of this page are used up for today.' : 'Your free questions are used up for today.';
        return { ...refusal(429, 'QUESTIONS_TODAY', text, { free: free() }), headers: { 'retry-after': Math.ceil((Date.parse(held.backAt) - now()) / 1000) } };
      }
      one = begin(key, site, turns, held);
    }
    // One line for each question: where the page asks again, the line before is let go.
    one.letGo?.();
    let timer;
    const got = await Promise.race([one.coming, new Promise((go) => { one.letGo = () => go(null); timer = setTimeout(go, waitMs, null); })]);
    clearTimeout(timer);
    if (!got) return { status: 202, body: { waiting: true } };
    return { status: got.status, body: { ...got.body, free: free() }, headers: got === BUSY || got === NO_ANSWER ? LATER : {} };
  }

  function state({ req, site, address }) {
    const visitor = String(req.headers['x-j41-visitor'] ?? '');
    const carriedBy = req.headers['cf-ray'] || req.headers['cf-connecting-ip'] ? 'Cloudflare' : null; // it opens the line and closes it again, so it can read along
    return { status: 200, body: { sovagent: site.sovagent, listing: site.listing, free: freeOf(site, VISITOR.test(visitor) ? visitor : '', address), packs: site.packs, packsOn: false, carriedBy } };
  }

  function chat({ res, site }) {
    textsOf(site)?.refresh(); // so that the first question doesn't wait for it
    send(res, 200, PAGE.chat.body, { 'content-type': PAGE.chat.type, 'content-security-policy': pageRules(site.frames) });
    return null;
  }
  const file = (name) => ({ res }) => {
    send(res, 200, PAGE[name].body, { 'content-type': PAGE[name].type, 'cache-control': 'max-age=300' });
    return null;
  };
  /** The four routes about orders have their place here. As long as packs are off, this is their answer. */
  const packsOff = () => PACKS_OFF;

  const ROUTES = [
    { method: 'GET', path: '/j41/site/:placement/chat', handler: chat },
    { method: 'GET', path: '/j41/site/:placement/chat.js', handler: file('chat.js') },
    { method: 'GET', path: '/j41/site/:placement/numbers.js', handler: file('numbers.js') },
    { method: 'GET', path: '/j41/site/:placement/chat.css', handler: file('chat.css') },
    { method: 'GET', path: '/j41/site/:placement/state', handler: state },
    { method: 'POST', path: '/j41/site/:placement/ask', handler: ask },
    { method: 'POST', path: '/j41/site/:placement/order', handler: packsOff },
    { method: 'POST', path: '/j41/site/:placement/paid', handler: packsOff },
    { method: 'POST', path: '/j41/site/:placement/unlock', handler: packsOff },
    { method: 'GET', path: '/j41/site/:placement/orders/:code', handler: packsOff },
  ].map((route) => ({ ...route, parts: route.path.split('/') }));

  /** A request under /j41/site/. `address`: whose it is (caller-address.js); `readBody`: the public server's own. */
  async function handle(req, res, { address, readBody }) {
    const parts = req.url.split('?')[0].split('/');
    const route = ROUTES.find((r) => r.method === req.method && r.parts.length === parts.length && r.parts.every((p, i) => p.startsWith(':') || p === parts[i]));
    if (!route) { send(res, NOTHING.status, NOTHING.body); return; }
    try {
      const site = siteOf(parts[3]);
      if (!site) {
        if (route.handler === chat) send(res, 404, OFF_PAGE, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': pageRules("'none'") });
        else send(res, OFF.status, OFF.body);
        return;
      }
      const got = await route.handler({ req, res, site: { ...site, packs: [] }, address, readBody });
      if (got) send(res, got.status, got.body, got.headers);
    } catch (e) {
      say(parts[3], `a request failed (${e.code ?? e.name}).`);
      send(res, FAILED.status, FAILED.body);
    }
  }

  return { handle };
}

module.exports = { createSiteDoor };
