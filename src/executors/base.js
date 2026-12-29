/**
 * Executor base class — defines the interface for job processing.
 * Each executor implements init/handleMessage/finalize/cleanup.
 *
 * @abstract
 */
const fs = require('fs');
const path = require('path');
const { scanUntrusted } = require('../sovguard-context.js');
const { isSetAsideLine } = require('../answer-journal');

/** What the model reads in the last call after finishNow. */
const FINISH = 'The budget for this work is nearly used up, so no more tools can be used. Answer now with the whole work, as far as you have it.';

// Beside the job: the session on the seller's own backend, so that the next worker goes on in it.
const SESSION_FILE = 'executor-session.json';
const sessionPath = () => path.join(process.env.J41_JOB_DIR || '/app/job', SESSION_FILE);

class Executor {
  constructor() {
    this._tokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0, llmCalls: 0 };
    this._budgetTokens = null;        // null = unlimited
    this._budgetWarningPercent = 80;
    this._budgetWarningFired = false;
    this._onBudgetWarning = null;     // callback(usage, budget)
    this._exhaustedAt = null;         // ms epoch of crossing into exhaustion
    this._extensionRequested = false; // an extension ask is in flight (re-armed by increaseBudget)
    this._extensionRefused = false;   // Junction41 takes no extension for this hire as it is (re-armed by increaseBudget)
    this._budgetGateHit = false;      // the last handleMessage stopped at the budget: what it returned is no answer
    this._isFinishing = false;        // finishNow was called
    this._stoppedLoop = null;         // where a tool loop stopped at the budget: { given, messages, round, calls }
    this.onBudgetRaised = null;       // called when there are more tokens
    this.onUsage = null;              // called with the counts after each call of a model
  }

  /** Accumulate token usage from an LLM API response's usage object */
  _trackUsage(usage) {
    if (!usage) return;
    this._tokenUsage.promptTokens += usage.prompt_tokens || 0;
    this._tokenUsage.completionTokens += usage.completion_tokens || 0;
    this._tokenUsage.totalTokens += usage.total_tokens || 0;
    this._tokenUsage.llmCalls++;
    // Check budget warning (edge semantics: fires once per arming;
    // increaseBudget re-arms so each granted extension can warn again)
    if (this._budgetTokens != null && !this._budgetWarningFired) {
      const percent = (this._tokenUsage.totalTokens / this._budgetTokens) * 100;
      if (percent >= this._budgetWarningPercent && this._onBudgetWarning) {
        this._budgetWarningFired = true;
        this._onBudgetWarning(this._tokenUsage, this._budgetTokens);
      }
    }
    // Stamp the moment we cross into exhaustion — the session watchdog
    // hard-stops after a configurable wait from this point.
    if (this.isBudgetExhausted() && !this._exhaustedAt) {
      this._exhaustedAt = Date.now();
    }
    if (this.onUsage) this.onUsage(this.getTokenUsage());
  }

  /** What an earlier worker of this hire used counts for the budget too. After setBudget. */
  restoreUsage(usage) {
    if (!usage) return;
    for (const k of Object.keys(this._tokenUsage)) this._tokenUsage[k] = Number(usage[k]) || 0;
    if (this.isBudgetExhausted()) this._exhaustedAt = Date.now();
  }

  /** Get accumulated token usage for this session */
  getTokenUsage() {
    return { ...this._tokenUsage };
  }

  setBudget(budgetTokens, warningPercent = 80, onWarning = null) {
    this._budgetTokens = budgetTokens;
    this._budgetWarningPercent = warningPercent;
    this._onBudgetWarning = onWarning;
    this._budgetWarningFired = false;
    this._isFinishing = false;
    this._exhaustedAt = null;
    this._extensionRequested = false;
    this._extensionRefused = false;
  }

  /** For work that asks for no more money: a loop of tools gets one more call, without tools, for an answer from what it has. Until the next setBudget. */
  finishNow() { this._isFinishing = true; }

  increaseBudget(additionalTokens) {
    if (this._budgetTokens != null && Number.isFinite(additionalTokens) && additionalTokens > 0) {
      this._budgetTokens += additionalTokens;
      // Re-arm edge-triggered state so a second overrun asks again (audit fix #5)
      this._budgetWarningFired = false;
      this._isFinishing = false;
      this._extensionRequested = false;
      this._extensionRefused = false;
      // Still used up: the buyer has just paid, so the wait for the rest starts now and not when the budget first ran out.
      this._exhaustedAt = this.isBudgetExhausted() ? Date.now() : null;
      if (this.onBudgetRaised) this.onBudgetRaised();
    }
  }

  /**
   * A tool loop that the budget stopped goes on where it was when the same message is given again: its tools don't run twice, and
   * what the buyer paid for more isn't spent on repeating. Any other message starts from the beginning.
   */
  _takeStoppedLoop(given) {
    const stopped = this._stoppedLoop;
    this._stoppedLoop = null;
    return stopped && stopped.given === given ? stopped : null;
  }

  // Payment integrity 3.6: a paid extension was reversed; take its tokens back.
  // Task 4b item 7: never below what is already spent, and never raised (usage can overshoot
  // the budget by one call). Returns { removed, shortfall }: shortfall = tokens already used,
  // which cannot come back. At the floor the budget equals usage, so the job is exhausted.
  decreaseBudget(tokens) {
    if (this._budgetTokens == null || !Number.isFinite(tokens) || !(tokens > 0)) return { removed: 0, shortfall: 0 };
    const spent = this._tokenUsage.totalTokens;
    const next = Math.min(this._budgetTokens, Math.max(spent, this._budgetTokens - tokens));
    const removed = this._budgetTokens - next;
    this._budgetTokens = next;
    if (this.isBudgetExhausted() && !this._exhaustedAt) this._exhaustedAt = Date.now();
    return { removed, shortfall: tokens - removed };
  }

  isBudgetExhausted() {
    if (this._budgetTokens == null) return false;
    return this._tokenUsage.totalTokens >= this._budgetTokens;
  }

  /** ms epoch when the budget was first exhausted, or null while within budget */
  budgetExhaustedSince() {
    return this._exhaustedAt;
  }

  /**
   * What handleMessage returns when the budget has no room for a call. It is no
   * answer (`_budgetGateHit`): in a hire the worker holds the message until there
   * is room (budget-wait.js) and doesn't post this; a rework falls back.
   */
  budgetExhaustedMessage() {
    const used = this._tokenUsage.totalTokens;
    return `I've reached the token budget for this job (${used} tokens used) — ` +
      `delivering the work completed so far.`;
  }

  /**
   * Called once when the job starts. Set up connections/state.
   * @param {Object} job - Job metadata (id, description, buyer, amount, currency)
   * @param {Object} agent - J41Agent instance (for sendChatMessage, client, etc.)
   * @param {string} soulPrompt - Agent's SOUL personality prompt
   */
  async init(job, agent, soulPrompt) {
    throw new Error('Executor.init() not implemented');
  }

  /**
   * Process an incoming chat message from the buyer.
   * Return the response string to send back.
   * @param {string} message - Sanitized buyer message
   * @param {Object} meta - Message metadata (senderVerusId, jobId). `turn`: what began this run, the same again where it is gone through once more.
   *   `isBuyers`: it is the order or a message of the buyer's, without files
   * @returns {Promise<string>} Response to send to buyer
   */
  async handleMessage(message, meta) {
    throw new Error('Executor.handleMessage() not implemented');
  }

  /**
   * Called when the session ends. The work is what handleMessage returned; `isMade` says that `content` is work too, which the
   * seller's backend hands in only now. Without either nothing is delivered.
   * @returns {Promise<{content: string, hash: string, isMade?: boolean}>} Final result
   */
  async finalize() {
    throw new Error('Executor.finalize() not implemented');
  }

  /**
   * Seed conversationLog from a flat array of platform ChatMessage objects.
   * Called internally by _seedHistoryFromPlatform; also exported for unit tests.
   *
   * @param {Array<{senderVerusId: string, content: string, type?: string, createdAt?: string}>} messages
   *   Platform ChatMessage list. Sorted oldest-first defensively before seeding —
   *   the backend's ORDER BY for GET /v1/jobs/:id/messages is undocumented, so a
   *   newest-first response would otherwise invert the conversation.
   * @param {string} agentId  Agent's iAddress (identifies 'assistant' turns).
   * @param {string} [agentName] Agent's identityName (secondary match).
   * @param {object} [o]
   * @param {string[]} [o.unansweredIds]  buyer messages the worker is about to answer: not seeded, they come next
   * @param {boolean} [o.greetingOnly]    the seller has only greeted so far; its lines are not the paid answer
   */
  async seedConversationLog(messages, agentId, agentName, { unansweredIds = [], greetingOnly = false } = {}) {
    const next = new Set(unansweredIds);
    // Defensive oldest-first sort by createdAt (guarantees correct order
    // regardless of backend sort, for conversations up to the fetch limit).
    const ordered = (messages || []).slice()
      .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
    let seeded = 0;
    for (const m of ordered) {
      // Skip platform system/notification and file messages — the former aren't
      // part of the conversation; the latter carry an opaque URL/ID, not text.
      if (m.type === 'system' || m.type === 'file') continue;
      if (next.has(m.id) || isSetAsideLine(m.content)) continue;
      const isAgent =
        (agentId && m.senderVerusId === agentId) ||
        (agentName && m.senderVerusId === agentName);
      // Respawn reloads the platform store, which still has the unstripped
      // original. Match handleMessage: scan non-agent rows (default-on) so a
      // pause-and-resume cannot reintroduce an injection that live chat already
      // stripped. Agent-authored rows are our own prior output — leave them.
      let content = m.content;
      if (!isAgent && process.env.J41_SCAN_BUYER_CHAT !== '0') {
        content = await scanUntrusted(m.content, 'other_agent');
      }
      this.conversationLog.push({ role: isAgent ? 'assistant' : 'user', content, ...(isAgent && greetingOnly ? { greeting: true } : {}) });
      seeded++;
    }
    return seeded;
  }

  /**
   * Fetch prior messages from the platform REST API and seed conversationLog.
   * Non-fatal: if the fetch fails, logs a warning and continues with empty context.
   */
  async _seedHistoryFromPlatform(jobId, agent, options = {}) {
    try {
      let histRes = await agent.client.getChatMessages(jobId, { limit: 100 });
      // The platform lists the oldest first. A long hire goes on from its latest messages.
      const total = Number(histRes.meta && histRes.meta.total) || 0;
      if (total > 100) histRes = await agent.client.getChatMessages(jobId, { limit: 100, offset: total - 100 });
      // A line about a file of the buyer's says only its name: `withFiles` puts what stands in the file in its place.
      const msgs = options.withFiles ? await options.withFiles(histRes.data || []) : histRes.data || [];
      const seeded = await this.seedConversationLog(msgs, agent.iAddress, agent.identityName, options);
      console.log(`[CHAT] Seeded ${seeded} prior message(s) into conversation context`);
    } catch (e) {
      console.warn(`[CHAT] Could not fetch message history (${e.message}) — continuing with empty context`);
      // Tell the buyer so a resumed agent doesn't appear to have silent amnesia.
      try {
        agent.sendChatMessage(jobId, 'Resuming this job — my earlier conversation history was temporarily unavailable, please recap if needed.');
      } catch {}
    }
  }

  /** Note the backend's session. Best effort: without it the next worker hands over the conversation. */
  _rememberSession(session) {
    try {
      fs.writeFileSync(`${sessionPath()}.tmp`, JSON.stringify(session), { mode: 0o600 });
      fs.renameSync(`${sessionPath()}.tmp`, sessionPath());
    } catch { /* no job folder */ }
  }

  _recallSession() {
    try { return JSON.parse(fs.readFileSync(sessionPath(), 'utf8')) || {}; } catch { return {}; }
  }

  _forgetSession() {
    try { fs.rmSync(sessionPath(), { force: true }); } catch { /* no job folder */ }
  }

  /**
   * A hire that goes on with a new worker: the conversation so far, and the backend's session.
   * No greeting and no "begin work": the buyer had both.
   */
  async _continueHire(job, agent, options = {}) {
    await this._seedHistoryFromPlatform(job.id, agent, options);
    return this._recallSession();
  }

  /** For a backend that keeps the conversation itself but does not know this one: hand it over, once. */
  _withHistory(message) {
    if (!this._historyOwed) return message;
    return [
      'This job goes on after a restart. It was greeted and begun before; do not greet or begin again.',
      `Description: ${this.safeDescription}`,
      '', 'The conversation so far:',
      ...this.conversationLog.map((m) => `${m.role === 'assistant' ? 'you' : 'buyer'}: ${m.content}`),
      '', 'The buyer writes now:', message,
    ].join('\n');
  }

  /**
   * This worker leaves, the hire goes on with another (a stop of the dispatcher). Free what this
   * process holds and end nothing on the backend: that is cleanup().
   */
  async release() {
    // Default: no-op
  }

  /**
   * Optional cleanup on timeout/error.
   */
  async cleanup() {
    // Default: no-op
  }

  /**
   * Inject workspace tools into the executor.
   * Called when workspace connects. Override in executors that support tool calling.
   * @param {Array} tools - Tool definitions in OpenAI function-calling format
   * @param {Function} handler - async (toolName, args) => result string
   */
  setWorkspaceTools(tools, handler) {
    // Default: no-op (executor doesn't support tools)
  }

  /** The helpers of a sealed hire (worker-helpers.js). Only an executor that gives its model tools takes them. */
  setHelpers(helpers) {
    // Default: no-op
  }

  /**
   * Remove workspace tools. Called when workspace disconnects.
   */
  clearWorkspaceTools() {
    // Default: no-op
  }
}

module.exports = { Executor, SESSION_FILE, FINISH };
