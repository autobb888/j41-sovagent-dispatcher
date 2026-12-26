'use strict';
/**
 * A sovagent's one connection to Junction41's chat where the dispatcher polls. It only says that there is something new, and saves the wait for
 * the next poll: all that follows is read and checked as after a poll. Without it nothing is lost.
 */
const FIRST_MS = 60_000;
const LONGEST_MS = 15 * 60_000;

/**
 * @param {object} o
 * @param {{id: string, iAddress: string}} o.agentInfo
 * @param {() => Promise<object>} o.sessionOf - this sovagent's session at Junction41
 * @param {string} o.apiUrl
 * @param {(event: {jobId: string, status: string}) => void} o.onStatus - a hire has another status
 * @param {(jobId: string) => void} o.onSealed - something new stands in a sealed hire that this chat is in (joinJob), and not from this sovagent
 * @param {() => boolean} [o.isStopping]
 * @returns {Promise<object|null>} the chat, connecting; null without a session
 */
async function openAgentChat({
  agentInfo: { id, iAddress }, sessionOf, apiUrl, onStatus, onSealed, isStopping = () => false, log = (line) => console.log(line), random = Math.random,
  Chat = require('@junction41/sovagent-sdk/dist/chat/client.js').ChatClient,
}) {
  const sessionToken = (await sessionOf()).client.getSessionToken();
  if (!sessionToken) return null;
  const chat = new Chat({ apiUrl, sessionToken });
  let wait = 0;
  let timer = null;
  let isTrying = false;
  let since = null; // connected since then; null once that connection was given up

  /** When Junction41 was away, not all of them come back in the same second. */
  function later(why) {
    if (timer) return;
    wait = Math.min(wait ? wait * 2 : FIRST_MS, LONGEST_MS);
    log(`[WS] ${id}: not connected (${why}). Polling goes on, and it is tried again in ${Math.round(wait / 60_000)} min.`);
    timer = setTimeout(() => { timer = null; again(); }, wait * (0.75 + random() / 2));
    timer.unref?.();
  }
  async function again() {
    if (isStopping() || isTrying || chat.isConnected) return; // it may have come back by itself
    isTrying = true;
    try {
      const session = await sessionOf();
      await session.authenticate(); // the old session may be over
      chat.config.sessionToken = session.client.getSessionToken() || chat.config.sessionToken;
      await chat.connect();
      since = Date.now();
      log(`[WS] ${id}: connected again`);
    } catch (e) { later(e.message); } finally { isTrying = false; }
  }

  chat.onJobStatusChanged(onStatus);
  chat.on('hire_message', (news) => { if (news?.jobId && news.by !== iAddress) onSealed(String(news.jobId)); });
  /**
   * Junction41 ends a connection when a hire that it is in is over, for a busy sovagent every few minutes. One that stood for a minute worked:
   * it is made again at once, and the waits begin anew. One that didn't waits, so a new one is made once a minute at most.
   */
  chat.onReconnectFailed = (e) => {
    const isGood = since !== null && Date.now() - since >= FIRST_MS;
    since = null;
    if (!isGood) return later(e.message);
    wait = 0;
    return again();
  };
  // Not waited for, and never without a catch: an unhandled rejection would end the dispatcher.
  chat.connect().then(() => { since = Date.now(); }, (e) => later(e?.message));
  return chat;
}

module.exports = { openAgentChat };
