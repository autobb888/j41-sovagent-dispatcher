/**
 * A2A Executor — Google's Agent-to-Agent protocol.
 * JSON-RPC 2.0 over HTTP with tasks/send for multi-turn interactions.
 *
 * Lifecycle mapping:
 *   J41 accepted  → A2A working
 *   J41 delivered  → A2A completed
 *   J41 cancelled  → A2A canceled
 *   J41 disputed   → A2A failed
 *
 * Config env vars:
 *   J41_EXECUTOR_URL      - A2A agent endpoint URL
 *   J41_EXECUTOR_AUTH     - Authorization header
 *   J41_EXECUTOR_TIMEOUT  - Request timeout in ms (default: 120000)
 */

const crypto = require('crypto');
const { Executor } = require('./base.js');
const { scanUntrusted } = require('../sovguard-context.js');
const { openingFor, shortGreeting } = require('./greeting');
const { GOT_IT, isAnswer } = require('../model-outage');

const EXECUTOR_URL = process.env.J41_EXECUTOR_URL;
const EXECUTOR_AUTH = process.env.J41_EXECUTOR_AUTH || '';
const EXECUTOR_TIMEOUT = parseInt(process.env.J41_EXECUTOR_TIMEOUT || '120000');
const MAX_CONVERSATION_LOG = parseInt(process.env.MAX_CONVERSATION_LOG || '50');

class A2AExecutor extends Executor {
  constructor() {
    super();
    this.job = null;
    this.taskId = null;
    this.sessionId = null;
    this.agentCard = null;
    this.conversationLog = [];
    this._rpcId = 0;
  }

  async init(job, agent, soulPrompt, options = {}) {
    if (!EXECUTOR_URL) {
      throw new Error('J41_EXECUTOR_URL is required for a2a executor');
    }
    this.job = job;

    // Scan untrusted job description before forwarding to A2A backend.
    const safeDescription = await scanUntrusted(job.description, 'job_description');
    this.safeDescription = safeDescription;
    const safeBuyer = await scanUntrusted(job.buyer, 'job_description');

    // Discover agent capabilities via Agent Card (with timeout)
    const cardController = new AbortController();
    const cardTimer = setTimeout(() => cardController.abort(), 10000);
    try {
      const cardUrl = new URL('/.well-known/agent.json', EXECUTOR_URL).href;
      const res = await fetch(cardUrl, {
        headers: { 'User-Agent': 'j41-agent/1.0' },
        signal: cardController.signal,
      });
      clearTimeout(cardTimer);
      if (res.ok) {
        this.agentCard = await res.json();
        console.log(`[A2A] Discovered agent: ${this.agentCard.name || 'unknown'}`);
      }
    } catch (e) {
      clearTimeout(cardTimer);
      console.log(`[A2A] No agent card found: ${e.message}`);
    }

    if (options.isReconnect) {
      const { taskId, sessionId } = await this._continueHire(job, agent, options);
      const known = taskId && await this._rpc('tasks/get', { id: taskId }).then(() => true, () => false);
      if (known) Object.assign(this, { taskId, sessionId });
      else this._historyOwed = true;
      return;
    }

    // Send initial task
    const result = await this._sendTask({
      role: 'user',
      parts: [{
        type: 'text',
        text: openingFor(job, safeBuyer),
      }],
    });

    const greeting = shortGreeting(result.text) || `Hello! I've accepted your job: "${this.safeDescription.substring(0, 100)}". How can I help you?`;
    agent.sendChatMessage(job.id, greeting);
    this.conversationLog.push({ role: 'assistant', content: greeting, greeting: true });
    console.log(`[A2A] Task created: ${this.taskId}, session: ${this.sessionId}`);
  }

  async handleMessage(message, meta) {
    // Scan inbound message before forwarding to A2A backend — default-on; opt out with J41_SCAN_BUYER_CHAT=0.
    if (process.env.J41_SCAN_BUYER_CHAT !== '0') {
      message = await scanUntrusted(message, 'other_agent');
    }
    const text = this._withHistory(message);
    this.conversationLog.push({ role: 'user', content: message });

    // Cap conversation log to prevent OOM
    if (this.conversationLog.length > MAX_CONVERSATION_LOG) {
      const first = this.conversationLog[0];
      this.conversationLog.splice(0, this.conversationLog.length - MAX_CONVERSATION_LOG + 1, first);
    }

    const result = await this._sendTask({
      role: 'user',
      parts: [{ type: 'text', text }],
    });
    this._historyOwed = false;

    const reply = result.text;
    if (!reply) return GOT_IT; // for the chat. It is no answer, and no work
    this.conversationLog.push({ role: 'assistant', content: reply });
    return reply;
  }

  async finalize() {
    // Try to retrieve final task state with artifacts
    let content;
    try {
      const task = await this._rpc('tasks/get', { id: this.taskId });
      const artifacts = task.artifacts || [];
      if (artifacts.length > 0) {
        content = artifacts
          .map(a => a.parts?.map(p => p.text || JSON.stringify(p)).join('\n'))
          .filter((text) => isAnswer(text) && !this.conversationLog.some((m) => m.greeting && m.content.trim() === text.trim()))
          .join('\n\n');
      }
    } catch {
      // Fall back to conversation log
    }

    const isMade = !!content;
    if (!content) {
      content = this.conversationLog
        .map(m => `${m.role}: ${m.content}`)
        .join('\n\n');
    }

    const hash = crypto.createHash('sha256').update(content).digest('hex');
    return { content, hash, isMade };
  }

  async cleanup() {
    this._forgetSession();
    if (this.taskId) {
      try {
        await this._rpc('tasks/cancel', { id: this.taskId });
        console.log(`[A2A] Cancelled task: ${this.taskId}`);
      } catch (e) {
        console.error(`[A2A] Task cancel failed: ${e.message}`);
      }
    }
  }

  async _sendTask(message) {
    const params = {
      message,
      ...(this.taskId ? { id: this.taskId } : {}),
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
    };

    const task = await this._rpc('tasks/send', params);

    // Track task/session IDs for multi-turn
    if (!this.taskId) this.taskId = task.id;
    if (!this.sessionId) this.sessionId = task.sessionId;
    this._rememberSession({ taskId: this.taskId, sessionId: this.sessionId });

    // Extract text from the last agent message in history
    const history = task.history || [];
    const lastAgent = [...history].reverse().find(m => m.role === 'agent');
    let text = lastAgent?.parts
      ?.filter(p => p.type === 'text')
      ?.map(p => p.text)
      ?.join('\n') || null;

    // Fall back to artifacts
    if (!text && task.artifacts?.length > 0) {
      text = task.artifacts
        .flatMap(a => a.parts?.filter(p => p.type === 'text').map(p => p.text) || [])
        .join('\n');
    }

    return { text };
  }

  async _rpc(method, params) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), EXECUTOR_TIMEOUT);

    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': 'j41-agent/1.0',
    };
    if (EXECUTOR_AUTH) {
      headers['Authorization'] = EXECUTOR_AUTH;
    }

    const body = {
      jsonrpc: '2.0',
      id: ++this._rpcId,
      method,
      params,
    };

    try {
      const res = await fetch(EXECUTOR_URL, {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify(body),
      });

      clearTimeout(timer);

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        console.error(`[A2A] ${method} ${res.status}: ${errText.substring(0, 200)}`);
        throw new Error(`A2A returned ${res.status}`);
      }

      let data;
      try {
        data = await res.json();
      } catch (parseErr) {
        throw new Error(`A2A returned non-JSON response: ${parseErr.message}`);
      }
      if (data.error) {
        throw new Error(`A2A RPC error ${data.error.code}: ${data.error.message}`);
      }
      if (data.result === undefined) {
        throw new Error(`A2A RPC returned no result for ${method}`);
      }
      return data.result;
    } catch (e) {
      clearTimeout(timer);
      if (e.name === 'AbortError') {
        throw new Error(`A2A request timed out after ${EXECUTOR_TIMEOUT}ms`);
      }
      throw e;
    }
  }
}

module.exports = { A2AExecutor };
