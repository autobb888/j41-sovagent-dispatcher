'use strict';
/**
 * Where the chat of a website can be reached, told to Junction41, whose page shows it there. The address of a computer behind a quick tunnel is
 * a new one at each start, so it is said again then, and until it is taken. Junction41 in turn names its page (`line`): only that one may show
 * the chat, and it is kept in sites.json.
 */
const { changeSites, originOf, readSites } = require('./sites');

/** The line that a seller pastes into their website: one tag, which loads a program and names this place, and nothing else that runs. */
const TAG = /^<script src="(https:\/\/[^"/]+)\/[\w./-]+"(?: (?!on|src)[a-z][a-z-]*(?:="[\w+/=.:-]*")?)*><\/script>$/;
/** That line as Junction41 gave it, as { line, frame }, `frame` being the address of its page. Null for anything else. */
function lineOf(line, id) {
  const frame = typeof line === 'string' && line.includes(` data-placement="${id}"`) && originOf(TAG.exec(line)?.[1] ?? '');
  return frame ? { line, frame } : null;
}

/**
 * @param {object} o
 * @param {string} o.publicUrl                            the address of this dispatcher now
 * @param {() => {id: string}[]} o.agents
 * @param {(agent) => Promise<object>} o.client           Junction41's, signed in as this sovagent
 * @param {(agent) => Promise<void>} o.reread             reads its listings again: a new pack, another name, SovGuard turned on
 */
function createPresence({ publicUrl, agents, client, reread = async () => {}, log = console.log }) {
  const told = new Set(); // sovagents whose websites have the address
  const said = new Set();
  const chatOrigin = originOf(String(publicUrl).replace(/\/+$/, ''));
  let isFirst = true;

  async function tell(agent, sites) {
    const j41 = await client(agent);
    const theirs = new Map((await j41.listMyPlacements()).map((p) => [p.id, p]));
    const frames = new Map();
    for (const { placement, frame } of sites) {
      let its = theirs.get(placement);
      if (!its) { log(`[Site] ${placement}: Junction41 doesn't know this website any more, so nobody sees its chat. Add it again: j41-dispatcher site add`); continue; }
      if (its.chatOrigin !== chatOrigin) its = await j41.changePlacement(placement, { chatOrigin });
      const now = lineOf(its.line, placement)?.frame;
      if (now && now !== frame) frames.set(placement, now);
    }
    if (frames.size) changeSites((all) => Object.fromEntries(Object.entries(all).map(([id, site]) => [id, frames.has(id) ? { ...site, frame: frames.get(id) } : site])));
  }

  /** For each sovagent that has a chat on: reads its listings again, and tells Junction41 where it is, once. Never throws. */
  async function look() {
    const isStart = isFirst; // its listings were read a moment ago
    isFirst = false;
    let all;
    try { all = [...readSites().values()].flatMap(({ site }) => (site?.isOn ? [site] : [])); } catch { return; } // the door says so
    if (!all.length) return;
    if (!chatOrigin) {
      if (!said.has('')) log('[Site] A chat on a website needs a public https address of this computer, as start --webhook-url gives one. Without it nobody sees the chat.');
      said.add('');
      return;
    }
    for (const agent of agents()) {
      const its = all.filter((site) => site.agent === agent.id);
      if (!its.length) continue;
      if (!isStart) await reread(agent).catch(() => {});
      if (told.has(agent.id)) continue;
      try { await tell(agent, its); told.add(agent.id); said.delete(agent.id); } catch (e) {
        if (!said.has(agent.id)) log(`[Site] ${agent.id}: Junction41 wasn't told where its chat is now (${String(e?.code ?? e?.name).slice(0, 60)}). It is tried again by itself.`);
        said.add(agent.id);
      }
    }
  }
  return { look };
}

module.exports = { createPresence, lineOf };
