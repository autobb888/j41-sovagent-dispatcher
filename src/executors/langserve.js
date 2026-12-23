/**
 * LangServe Executor — POST to LangServe /invoke endpoint.
 * Wraps any LangChain Runnable exposed via FastAPI.
 * Stateless — full conversation history sent each call.
 *
 * Config env vars:
 *   J41_EXECUTOR_URL     - LangServe endpoint URL (e.g. https://host/agent)
 *   J41_EXECUTOR_AUTH    - Authorization header
 *   J41_EXECUTOR_TIMEOUT - Request timeout in ms (default: 60000)
 */

const crypto = require('crypto');
const { Executor } = require('./base.js');
const { scanUntrusted } = require('../sovguard-context.js');
const { openingFor, plainLines, shortGreeting } = require('./greeting');
const { GOT_IT } = require('../model-outage');

const EXECUTOR_URL = process.env.J41_EXECUTOR_URL;
const EXECUTOR_AUTH = process.env.J41_EXECUTOR_AUTH || '';
const EXECUTOR_TIMEOUT = parseInt(process.env.J41_EXECUTOR_TIMEOUT || '60000');
const MAX_CONVERSATION_LOG = parseInt(process.env.MAX_CONVERSATION_LOG || '50');

class LangServeExecutor extends Executor {
  constructor() {
    super();
    this.job = null;
    this.conversationLog = [];
  }

  async init(job, agent, soulPrompt, options = {}) {
    if (!EXECUTOR_URL) {
      throw new Error('J41_EXECUTOR_URL is required for langserve executor');
    }
    this.job = job;

    // Scan untrusted job description before forwarding to LangServe backend.
    const safeDescription = await scanUntrusted(job.description, 'job_description');
    this.safeDescription = safeDescription;
    const safeBuyer = await scanUntrusted(job.buyer, 'job_description');

    if (options.isReconnect) { await this._continueHire(job, agent, options); return; }

    const response = await this._invoke({
      task: openingFor(job, safeBuyer),
      messages: [
        { role: 'system', content: soulPrompt },
        { role: 'user', content: openingFor(job, safeBuyer) },
      ],
    });

    const greeting = shortGreeting(response) || `Hello! I've accepted your job: "${this.safeDescription.substring(0, 100)}". How can I help you?`;
    agent.sendChatMessage(job.id, greeting);
    this.conversationLog.push({ role: 'assistant', content: greeting, greeting: true });
    console.log(`[LANGSERVE] Sent greeting`);
  }

  async handleMessage(message, meta) {
    // Scan inbound message before forwarding to LangServe backend — default-on; opt out with J41_SCAN_BUYER_CHAT=0.
    if (process.env.J41_SCAN_BUYER_CHAT !== '0') {
      message = await scanUntrusted(message, 'other_agent');
    }
    this.conversationLog.push({ role: 'user', content: message });

    // Cap conversation log to prevent OOM
    if (this.conversationLog.length > MAX_CONVERSATION_LOG) {
      const first = this.conversationLog[0];
      this.conversationLog.splice(0, this.conversationLog.length - MAX_CONVERSATION_LOG + 1, first);
    }

    const response = await this._invoke({
      task: this.safeDescription,
      messages: plainLines(this.conversationLog),
    });

    const reply = response;
    if (!reply) return GOT_IT; // for the chat. It is no answer, and no work
    this.conversationLog.push({ role: 'assistant', content: reply });
    return reply;
  }

  async finalize() {
    const content = this.conversationLog
      .map(m => `${m.role}: ${m.content}`)
      .join('\n\n');
    const hash = crypto.createHash('sha256').update(content).digest('hex');
    return { content, hash };
  }

  async _invoke(input) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), EXECUTOR_TIMEOUT);

    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': 'j41-agent/1.0',
    };
    if (EXECUTOR_AUTH) {
      headers['Authorization'] = EXECUTOR_AUTH;
    }

    try {
      const url = EXECUTOR_URL.replace(/\/$/, '');
      const res = await fetch(`${url}/invoke`, {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify({ input }),
      });

      clearTimeout(timer);

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        console.error(`[LANGSERVE] ${res.status}: ${errText.substring(0, 200)}`);
        throw new Error(`LangServe returned ${res.status}`);
      }

      let data;
      try {
        data = await res.json();
      } catch (parseErr) {
        throw new Error(`LangServe returned non-JSON response: ${parseErr.message}`);
      }
      // LangServe returns { output: ... } where output is the Runnable's result
      if (typeof data.output === 'string') return data.output;
      return data.output?.content || (data.output ? JSON.stringify(data.output) : '');
    } catch (e) {
      clearTimeout(timer);
      if (e.name === 'AbortError') {
        throw new Error(`LangServe request timed out after ${EXECUTOR_TIMEOUT}ms`);
      }
      throw e;
    }
  }
}

module.exports = { LangServeExecutor };
