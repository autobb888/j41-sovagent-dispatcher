'use strict';
/**
 * Buyer labour job-chat. Model inference is `chat` (grant + callProxied);
 * this module POSTs a signed REST line to an existing hire job.
 *
 * Backend verifies J41-CHAT from POST { content, signature, timestamp }.
 * SDK 2.16.1 sendChatMessage omits timestamp — wrap via client.request.
 */
const { buildChatMessage } = require('@junction41/sovagent-sdk/dist/signing/program-messages.js');
const { buyerOwnsJob } = require('./hire-pay');
const { mayHaveArrived } = require('./post-outcome');
const { promisedOf } = require('./promised-work');
const { reviewUntil } = require('./review-window');
const { ofJob, readersOf } = require('./who-can-read');

const JOB_CHAT_TERMINAL = ['completed', 'cancelled', 'failed', 'refunded', 'resolved', 'resolved_rejected'];
const DEFAULT_WAIT_MS = 180000;
const DEFAULT_POLL_MS = 5000;
/** Junction41 gives no more lines at once. */
const PAGE = 100;
/** It takes a signed line for ten minutes. */
const LINE_IS_GOOD_S = 540;

function buildJobChatMessage({ jobHash, timestamp, content } = {}) {
  return buildChatMessage(jobHash, String(content), Number(timestamp));
}

function isTerminalJobStatus(status) {
  return JOB_CHAT_TERMINAL.includes(String(status || ''));
}

function chatLines(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (Array.isArray(raw.data)) return raw.data;
  if (Array.isArray(raw.messages)) return raw.messages;
  return [];
}

function actorOf(msg) {
  if (!msg || typeof msg !== 'object') return '';
  return String(msg.role || msg.sender || msg.senderVerusId || '')
    .replace(/@$/, '')
    .toLowerCase();
}

function buyerAliases(keys) {
  return [keys && keys.identity, keys && keys.iAddress, keys && keys.address]
    .filter(Boolean)
    .map((s) => String(s).replace(/@$/, '').toLowerCase());
}

function isSellerChatLine(msg, keys) {
  const actor = actorOf(msg);
  if (!actor) return false;
  if (actor === 'buyer' || actor === 'user' || actor === 'system') return false;
  if (actor === 'seller' || actor === 'agent' || actor === 'assistant') return true;
  return !buyerAliases(keys).includes(actor);
}

function sellerLineKey(msg) {
  if (!msg || typeof msg !== 'object') return '';
  return [msg.id, msg.timestamp, msg.ts, msg.content || msg.message || ''].join('|');
}

/** What the seller has written since. */
const newSellerLines = (lines, keys, seen) => lines.filter((m) => isSellerChatLine(m, keys) && !seen.has(sellerLineKey(m)));

/** The lines of a job's chat, the oldest first; each `read` adds what is new. Of a long chat only the first and the last hundred are read. */
function chatReader(client, jobId) {
  const known = new Set();
  const reader = { lines: [], total: 0, read };
  let next = 0;
  async function read() {
    for (;;) {
      const isFirst = next === 0;
      const answer = await client.getChatMessages(jobId, { limit: PAGE, offset: next });
      const page = chatLines(answer);
      const fresh = page.filter((m) => m && !known.has(m.id ?? JSON.stringify(m)));
      for (const m of fresh) known.add(m.id ?? JSON.stringify(m));
      reader.lines.push(...fresh);
      next += page.length;
      reader.total = Math.max(next, Number(answer?.meta?.total) || 0);
      if (page.length < PAGE || !fresh.length) return;
      if (isFirst) next = Math.max(next, reader.total - PAGE);
    }
  }
  return reader;
}

/** Is it the line that was signed here? One whose signature Junction41 couldn't check stands there without it. */
const isLine = ({ content, signature, timestamp }, keys) => (m) => (m.signature ? m.signature === signature
  : !isSellerChatLine(m, keys) && String(m.content ?? '').trim() === content.trim() && Date.parse(m.createdAt) / 1000 >= timestamp - 60);

/** How many lines a seller writes before they answer messages: a greeting, and what the order asks for. */
const linesBeforeAnswers = (job) => (String(job.description || '').trim() ? 2 : 1);

async function defaultSleep(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return;
  await new Promise((r) => setTimeout(r, n));
}

function unwrapRequestData(res) {
  if (res && typeof res === 'object' && res.data !== undefined) return res.data;
  return res;
}

async function postSignedJobChat(client, jobId, body) {
  if (typeof client.postJobChat === 'function') {
    return client.postJobChat(jobId, body);
  }
  const res = await client.request(
    'POST',
    `/v1/jobs/${encodeURIComponent(jobId)}/messages`,
    body,
  );
  return unwrapRequestData(res);
}

/** The job, if it is this buyer's: `{job}`, else what is wrong. */
async function ownJob(client, keys, jobId) {
  let job;
  try {
    job = await client.getJob(jobId);
  } catch (e) {
    return { ok: false, code: 'JOB_CHAT_FAILED', message: e.message || String(e) };
  }
  if (!job || !job.id) {
    return { ok: false, code: 'JOB_CHAT_NOT_FOUND', message: `Job ${jobId} not found.` };
  }
  if (!buyerOwnsJob(keys, job)) {
    return { ok: false, code: 'JOB_CHAT_NOT_BUYER', message: 'This identity is not the buyer on that job.' };
  }
  return { job };
}

/** What stands in the chat: its last lines, the oldest first. `total` counts all of them. */
async function readBuyerJobChat({ client, keys, jobId }) {
  const { job, ...wrong } = await ownJob(client, keys, jobId);
  if (!job) return wrong;
  const chat = chatReader(client, job.id);
  await chat.read();
  const lines = chat.lines.slice(-PAGE).map((m) => ({
    id: m.id, from: isSellerChatLine(m, keys) ? 'seller' : actorOf(m) === 'system' ? 'system' : 'buyer', text: m.content ?? '', createdAt: m.createdAt,
  }));
  const until = reviewUntil(job);
  return { ok: true, jobId: job.id, seller: job.sellerVerusId ?? null, status: job.status, readers: readersOf(ofJob(job)), ...(job.runBy && { runBy: job.runBy }), ...(until && { reviewUntil: until }), ...await promisedOf(client, job), total: chat.total, lines };
}

/**
 * Sends one line. `sent` is true, false, or 'unknown': the request failed, and it may have arrived. `notes` (chat-notes.js)
 * remembers such a line, so that the same text again doesn't become a second message. `beforeSent(job)` comes before anything goes.
 */
async function sendBuyerJobChat(options = {}) {
  return { sent: false, ...await send(options) };
}

async function send({
  client,
  keys,
  key,
  jobId,
  content,
  now,
  wait = false,
  waitMs = DEFAULT_WAIT_MS,
  pollMs = DEFAULT_POLL_MS,
  nowMs,
  sleep,
  notes = null,
  beforeSent = null,
}) {
  const text = content == null ? '' : String(content);
  if (!text.trim()) {
    return { ok: false, code: 'JOB_CHAT_EMPTY', message: '--message is required.' };
  }
  const canPost = client && (typeof client.request === 'function' || typeof client.postJobChat === 'function');
  if (!client || typeof client.getJob !== 'function' || !canPost) {
    return { ok: false, code: 'JOB_CHAT_CLIENT_MISSING', message: 'Authenticated client is required (POST { content, signature, timestamp }).' };
  }
  if (!keys || !key) {
    return { ok: false, code: 'BUYER_NOT_REGISTERED', message: 'Buyer WIF is required to sign job-chat.' };
  }
  const canRead = typeof client.getChatMessages === 'function';
  if (wait && !canRead) return { ok: false, code: 'JOB_CHAT_CLIENT_MISSING', message: 'Client cannot poll getChatMessages.' };

  const { job, ...wrong } = await ownJob(client, keys, jobId);
  if (!job) return wrong;
  const noted = notes?.get(job.id, job.buyerVerusId, text) ?? null;
  if (isTerminalJobStatus(job.status)) {
    return {
      ok: false,
      ...(noted && { sent: 'unknown' }),
      code: 'JOB_CHAT_TERMINAL',
      message: `Job status ${job.status} is terminal — chat is closed.`,
      jobId: job.id,
      status: job.status,
    };
  }
  if (!job.jobHash) {
    return { ok: false, code: 'JOB_CHAT_NO_HASH', message: 'Job is missing jobHash — cannot sign chat.' };
  }
  const serviceType = job.serviceType || job.service_type;
  const jobKind = job.kind || job.listingKind;
  if (serviceType === 'gpu-rental' || serviceType === 'api-endpoint' || jobKind === 'compute' || jobKind === 'model') {
    return {
      ok: false,
      code: 'JOB_CHAT_NOT_LABOUR',
      message: 'job-chat is for labour hires. GPU is SSH; models are access/chat.',
      jobId: job.id,
    };
  }

  await beforeSent?.(job);

  const isUnknown = (why) => ({
    ok: false, code: 'JOB_CHAT_UNKNOWN', sent: 'unknown', jobId: job.id,
    message: `Junction41 didn't say whether it has the message (${why}). `
      + `See for yourself: job-chat <buyer-agent-id> ${job.id}, without --message, shows what stands in the chat. `
      + 'You can also send the same message again with the same command: if it did arrive, it isn\'t sent or answered a second time.',
  });

  const chat = chatReader(client, job.id);
  let wasRead = false;
  if (canRead && (wait || noted)) {
    try { await chat.read(); wasRead = true; } catch { /* asked again after the message */ }
  }
  const seenSeller = new Set(newSellerLines(chat.lines, keys, new Set()).map(sellerLineKey));

  const timestamp = Number.isFinite(Number(now)) ? Number(now) : Math.floor(Date.now() / 1000);
  const isArrived = Boolean(noted) && chat.lines.some(isLine({ content: text, ...noted }, keys));
  const isStillGood = Boolean(noted) && timestamp - noted.timestamp < LINE_IS_GOOD_S;
  if (noted && !isArrived && !isStillGood && !wasRead) return isUnknown('the chat can\'t be read just now, so nothing was sent this time');

  const body = { content: text, ...(isArrived || isStillGood ? noted : { signature: null, timestamp }) };
  if (!body.signature) {
    const payload = buildJobChatMessage({ jobHash: job.jobHash, timestamp, content: text });
    if (!payload.startsWith('J41-CHAT|')) {
      return { ok: false, code: 'JOB_CHAT_UNSIGNED', message: 'Refusing to send unsigned job-chat.' };
    }
    try {
      body.signature = await key.signMessage(payload);
    } catch (e) {
      return { ok: false, code: 'JOB_CHAT_FAILED', message: e.message || String(e) };
    }
    if (typeof body.signature !== 'string' || !body.signature) {
      return { ok: false, code: 'JOB_CHAT_UNSIGNED', message: 'Refusing to send unsigned job-chat.' };
    }
  }

  const note = [job.id, job.buyerVerusId, text];
  let messageId = null;
  let lost = null; // the failure that leaves it open whether the message arrived
  if (!isArrived) {
    // Before the message, so that it is there also when this program is ended while it waits for the answer.
    try { notes?.keep(...note, body); } catch { /* a message is worth more than its note */ }
    try {
      messageId = (await postSignedJobChat(client, job.id, body))?.id ?? null;
    } catch (e) {
      if (mayHaveArrived(e)) lost = e;
      else if (noted && !wasRead) return { ...isUnknown(e.message || String(e)) }; // this one didn't arrive. The one before may have
      else {
        notes?.drop(...note);
        return { ok: false, code: 'JOB_CHAT_FAILED', message: e.message || String(e), jobId: job.id };
      }
    }
  }
  if (!lost) notes?.drop(...note);

  const result = {
    ok: true,
    jobId: job.id,
    seller: job.sellerVerusId ?? null,
    sent: true,
    ...(messageId && { messageId }),
    ...(isArrived && { alreadySent: true }),
    readers: readersOf(ofJob(job)),
    ...(job.runBy && { runBy: job.runBy }),
    sellerReply: null,
    timedOut: false,
  };
  if (!wait && !lost) return result;

  const nowMsFn = typeof nowMs === 'function' ? nowMs : Date.now;
  const sleepFn = typeof sleep === 'function' ? sleep : defaultSleep;
  const budget = Number.isFinite(Number(waitMs)) ? Number(waitMs) : DEFAULT_WAIT_MS;
  const interval = Number.isFinite(Number(pollMs)) ? Number(pollMs) : DEFAULT_POLL_MS;
  const deadline = nowMsFn() + budget;
  const isOwn = isLine(body, keys);
  let latest = null;
  let unread = null; // why the chat can't be read just now

  while (true) {
    try {
      await chat.read();
      unread = null;
    } catch (e) { unread = e; }
    const own = chat.lines.findIndex((m) => (messageId && m.id === messageId) || isOwn(m));
    if (own >= 0) {
      if (lost) notes?.drop(...note);
      lost = null;
      for (const m of newSellerLines(chat.lines.slice(0, own), keys, seenSeller)) seenSeller.add(sellerLineKey(m));
    }
    if (!wait) break;
    if (!lost) {
      const notAnswers = Math.max(0, linesBeforeAnswers(job) - seenSeller.size);
      const lines = newSellerLines(chat.lines, keys, seenSeller);
      if (lines.length > notAnswers) {
        result.sellerReply = lines[notAnswers];
        return result;
      }
      latest = lines.at(-1) || null;
    }
    if (nowMsFn() >= deadline) break;
    await sleepFn(interval);
    if (nowMsFn() >= deadline) break;
  }
  if (lost) return isUnknown(lost.message || String(lost));
  if (!wait) return result;
  result.sellerReply = latest;
  result.timedOut = true;
  if (latest) result.mayBeEarlier = true; // their greeting, or what they wrote for the order
  if (unread) result.readError = unread.message || String(unread);
  return result;
}

module.exports = {
  buildJobChatMessage,
  sendBuyerJobChat,
  readBuyerJobChat,
  postSignedJobChat,
  isSellerChatLine,
  sellerLineKey,
  isTerminalJobStatus,
  JOB_CHAT_TERMINAL,
  DEFAULT_WAIT_MS,
};
