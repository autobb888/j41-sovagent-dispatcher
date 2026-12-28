/**
 * MCP Executor — Connect to an MCP server, use LLM + MCP tools.
 * Combines an OpenAI-compatible LLM with MCP tool calling in an agent loop.
 * Supports stdio (spawn process) and Streamable HTTP transports.
 *
 * Config env vars:
 *   J41_MCP_COMMAND        - Command to spawn MCP server (stdio transport)
 *   J41_MCP_URL            - MCP server URL (Streamable HTTP transport)
 *   J41_MCP_MAX_ROUNDS     - Max tool-calling rounds per message (default: 10)
 *   J41_EXECUTOR_AUTH      - Authorization header for HTTP transport
 *   J41_EXECUTOR_TIMEOUT   - Per-request timeout in ms (default: 60000)
 *   J41_LLM_PROVIDER       - LLM provider (openai, claude, kimi, etc.)
 *   J41_LLM_API_KEY        - LLM API key (or provider-specific env var)
 *   J41_LLM_BASE_URL       - LLM API base URL override
 *   J41_LLM_MODEL          - LLM model override
 *   MAX_CONVERSATION_LOG   - Max conversation entries (default: 50)
 */

const crypto = require('crypto');
const { spawn } = require('child_process');
const { Executor, FINISH } = require('./base.js');
const { resolveLLMConfig, logModel, needsModel } = require('./local-llm.js');
const { scanUntrusted } = require('../sovguard-context.js');
const { plainLines } = require('./greeting');
const { askInHire } = require('./model-call');
const { isModelOutageText, NOTHING_CAME } = require('../model-outage');

const MCP_COMMAND = process.env.J41_MCP_COMMAND || '';
const MCP_URL = process.env.J41_MCP_URL || '';
const EXECUTOR_AUTH = process.env.J41_EXECUTOR_AUTH || '';
const EXECUTOR_TIMEOUT = parseInt(process.env.J41_EXECUTOR_TIMEOUT || '60000');
const LLM = resolveLLMConfig();
const MAX_TOOL_ROUNDS = parseInt(process.env.J41_MCP_MAX_ROUNDS || '10');
const MAX_CONVERSATION_LOG = parseInt(process.env.MAX_CONVERSATION_LOG || '50');

/** One call to the model. Throws where no answer comes. */
async function fetchChat(body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), EXECUTOR_TIMEOUT);
  try {
    const res = await fetch(`${LLM.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'j41-agent/1.0',
        ...(LLM.customHeaders || (LLM.apiKey ? { Authorization: `Bearer ${LLM.apiKey}` } : {})),
      },
      signal: controller.signal,
      body: JSON.stringify(body),
    });
    clearTimeout(timer);
    if (res.ok) return { ok: true, status: res.status, data: await res.json() };
    const text = await res.text();
    console.error(`[MCP] LLM API error ${res.status}: ${text.substring(0, 200)}`);
    return { ok: false, status: res.status, text };
  } finally { clearTimeout(timer); }
}

class MCPExecutor extends Executor {
  constructor() {
    super();
    this.job = null;
    this.systemPrompt = '';
    this.conversationLog = [];
    this.tools = [];
    this.openaiTools = [];
    this.transport = null; // 'stdio' or 'http'
    this.mcpProcess = null;
    this._rpcId = 0;
    this._pending = new Map();
    this._buffer = '';
    this.workspaceToolNames = new Set();
    this.workspaceHandler = null;
  }

  async init(job, agent, soulPrompt, options = {}) {
    if (!MCP_COMMAND && !MCP_URL) {
      throw new Error('J41_MCP_COMMAND or J41_MCP_URL is required for mcp executor');
    }
    needsModel(); // it picks the tools

    logModel();
    this.job = job;
    this.transport = MCP_COMMAND ? 'stdio' : 'http';

    // Connect to MCP server
    if (this.transport === 'stdio') {
      await this._connectStdio();
    }
    await this._initialize();

    // List available tools
    const toolsResult = await this._rpc('tools/list', {});
    this.tools = toolsResult.tools || [];
    console.log(`[MCP] Discovered ${this.tools.length} tools: ${this.tools.map(t => t.name).join(', ')}`);

    // Convert MCP tools to OpenAI function calling format
    this.openaiTools = this.tools.map(t => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description || '',
        parameters: t.inputSchema || { type: 'object', properties: {} },
      },
    }));

    // HOLE 1: scan the untrusted job description before it enters the system prompt.
    const safeDescription = await scanUntrusted(job.description, 'job_description');
    this.safeDescription = safeDescription;
    // job.buyer is platform-supplied metadata — treat as untrusted.
    const safeBuyer = await scanUntrusted(job.buyer, 'job_description');

    this.systemPrompt = [
      soulPrompt,
      '',
      '--- Job Context ---',
      `Job: ${safeDescription}`,
      `Buyer: ${safeBuyer}`,
      `Payment: ${job.amount} ${job.currency}`,
      '',
      'You are in a live chat session with tools available.',
      "Use tools when needed to fulfill the buyer's request.",
      'Respond helpfully and concisely.',
    ].join('\n');

    // On reconnect the buyer already has a greeting: read the conversation instead.
    if (options.isReconnect) {
      console.log(`[MCP] Skipping greeting (reconnect — job already in_progress)`);
      await this._continueHire(job, agent, options);
      return;
    }

    const greeting = `Hello! I've accepted your job: "${this.safeDescription.substring(0, 100)}". I have ${this.tools.length} tools available to help. How can I assist you?`;
    agent.sendChatMessage(job.id, greeting);
    this.conversationLog.push({ role: 'assistant', content: greeting, greeting: true });
    console.log(`[MCP] Sent greeting`);
  }

  async handleMessage(message, meta) {
    this._budgetGateHit = false;
    const given = message;
    const stopped = this._takeStoppedLoop(given);
    // HOLE 3 — see local-llm.js for rationale.
    // default-on; opt out with J41_SCAN_BUYER_CHAT=0
    if (process.env.J41_SCAN_BUYER_CHAT !== '0') {
      message = await scanUntrusted(message, 'other_agent');
    }
    this.conversationLog.push({ role: 'user', content: message });

    // Cap conversation log
    if (this.conversationLog.length > MAX_CONVERSATION_LOG) {
      const first = this.conversationLog[0];
      this.conversationLog.splice(0, this.conversationLog.length - MAX_CONVERSATION_LOG + 1, first);
    }

    const response = await this._agentLoop(stopped);
    if (this._budgetGateHit) { // no answer: the message is given again once there is budget for it
      this._stoppedLoop.given = given;
      this.conversationLog.pop();
      return response;
    }
    if (isModelOutageText(response)) { // no answer either: a retry doesn't ask the same twice in one conversation
      this.conversationLog.pop();
      return response;
    }
    this.conversationLog.push({ role: 'assistant', content: response });
    return response;
  }

  async finalize() {
    const content = this.conversationLog
      .map(m => `${m.role}: ${m.content}`)
      .join('\n\n');
    const hash = crypto.createHash('sha256').update(content).digest('hex');
    return { content, hash };
  }

  async cleanup() { await this.release(); }

  async release() {
    if (this.mcpProcess) {
      try {
        this.mcpProcess.kill('SIGTERM');
        console.log(`[MCP] Terminated MCP server process`);
      } catch (e) {
        console.error(`[MCP] Process cleanup failed: ${e.message}`);
      }
    }
  }

  setWorkspaceTools(tools, handler) {
    this.workspaceHandler = handler;
    for (const tool of tools) {
      this.workspaceToolNames.add(tool.function.name);
      this.openaiTools.push(tool);
    }
    console.log(`[MCP] Workspace tools injected: ${tools.map(t => t.function.name).join(', ')}`);
  }

  clearWorkspaceTools() {
    this.openaiTools = this.openaiTools.filter(t => !this.workspaceToolNames.has(t.function.name));
    this.workspaceToolNames.clear();
    this.workspaceHandler = null;
    console.log(`[MCP] Workspace tools removed`);
  }

  // Agent loop: LLM decides tools → execute via MCP → feed results back → repeat
  async _agentLoop(stopped = null) {
    const messages = stopped?.messages || [
      { role: 'system', content: this.systemPrompt },
      ...plainLines(this.conversationLog),
    ];

    // At the limit one more round follows, without tools, for an answer in words.
    for (let round = stopped?.round || 0; ; round++) {
      // Budget gate (audit fix #1): no LLM call goes out over budget, and a
      // long tool loop can't keep burning past exhaustion mid-message.
      if (this.isBudgetExhausted()) {
        console.log(`[MCP] Agent loop paused — token budget exhausted (${this.getTokenUsage().totalTokens} tokens)`);
        this._budgetGateHit = true;
        this._stoppedLoop = { messages, round };
        return this.budgetExhaustedMessage();
      }
      const isLast = this._isFinishing || round >= MAX_TOOL_ROUNDS;
      const llmResponse = await this._callLLM(this._isFinishing ? [...messages, { role: 'user', content: FINISH }] : messages, isLast ? [] : this.openaiTools);

      // No tool calls — return the text response
      if (isLast || !llmResponse.tool_calls || llmResponse.tool_calls.length === 0) {
        return llmResponse.content || NOTHING_CAME;
      }

      // Add assistant message with tool calls
      messages.push({
        role: 'assistant',
        content: llmResponse.content || null,
        tool_calls: llmResponse.tool_calls,
      });

      // Execute each tool call via MCP
      for (const toolCall of llmResponse.tool_calls) {
        const toolName = toolCall.function.name;
        let args;
        try {
          args = JSON.parse(toolCall.function.arguments);
        } catch {
          args = {};
        }

        console.log(`[MCP] Calling tool: ${toolName}`);
        let toolResult;
        try {
          if (this.workspaceToolNames.has(toolName) && this.workspaceHandler) {
            toolResult = await this.workspaceHandler(toolName, args);
          } else {
            const result = await this._rpc('tools/call', { name: toolName, arguments: args });
            toolResult = result.content
              ?.map(c => c.type === 'text' ? c.text : JSON.stringify(c))
              ?.join('\n') || JSON.stringify(result);
          }
        } catch (e) {
          toolResult = `Error: ${e.message}`;
          console.error(`[MCP] Tool ${toolName} failed: ${e.message}`);
        }

        // HOLE 2: scan untrusted tool output before it re-enters the LLM context (indirect injection).
        const toolSource = this.workspaceToolNames.has(toolName) ? 'workspace_file' : 'mcp_result';
        const safeToolContent = await scanUntrusted(
          typeof toolResult === 'string' ? toolResult : JSON.stringify(toolResult),
          toolSource,
        );

        messages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: safeToolContent,
        });
      }
    }
  }

  async _callLLM(messages, tools = this.openaiTools) {
    const outage = (error) => console.error(`[LLM-OUTAGE] shipping canned fallback model=${LLM.model} base=${LLM.baseUrl} error=${error}`);
    try {
      const answer = await askInHire(fetchChat, { baseUrl: LLM.baseUrl, model: LLM.model, messages, tools, maxTokens: 8192, temperature: 0.6 });
      if (!answer.ok) {
        outage(`${answer.status}: ${answer.text.substring(0, 200)}`);
        return { content: 'I encountered an issue processing your request. Please try again.' };
      }
      const { data } = answer;
      // Meter every call — without this the MCP executor was invisible to
      // the token budget (and to the usage record both sides sign over).
      this._trackUsage(data.usage);
      return data.choices?.[0]?.message || { content: NOTHING_CAME };
    } catch (e) {
      console.error(`[MCP] LLM call failed: ${e.message}`);
      outage(e.message);
      return { content: 'I experienced a temporary issue. Please try again.' };
    }
  }

  // ─── MCP Stdio Transport ───

  async _connectStdio() {
    if (!MCP_COMMAND) throw new Error('J41_MCP_COMMAND is not set');

    // Validate command: must be a non-empty string, must not contain shell metacharacters
    // and must start with a known-safe path prefix or binary name.
    const SAFE_COMMAND_PATTERN = /^(node|npx|python3?|\/usr\/|\/opt\/|\.\/|\/home\/)[^\0;&|`$<>]*$/;
    if (!SAFE_COMMAND_PATTERN.test(MCP_COMMAND.trim())) {
      throw new Error(
        `J41_MCP_COMMAND validation failed: "${MCP_COMMAND.substring(0, 80)}" does not match allowed pattern. ` +
        'Command must start with node, npx, python, or an absolute path.'
      );
    }

    const parts = MCP_COMMAND.split(/\s+/);
    const cmd = parts[0];
    const args = parts.slice(1);

    // Whitelist env vars — don't leak secrets to MCP child process
    const safeEnv = {};
    const SAFE_KEYS = ['PATH', 'HOME', 'USER', 'SHELL', 'LANG', 'TERM', 'NODE_ENV', 'HOSTNAME', 'TZ'];
    for (const key of SAFE_KEYS) {
      if (process.env[key]) safeEnv[key] = process.env[key];
    }
    this.mcpProcess = spawn(cmd, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: safeEnv,
    });

    // Without a listener, a program that isn't there ends the whole worker.
    const notStarted = new Promise((_, reject) => {
      this.mcpProcess.on('error', (e) => { this.mcpProcess = null; reject(new Error(`the MCP server "${cmd}" couldn't be started: ${e.message}`)); });
    });
    notStarted.catch(() => {});

    this.mcpProcess.stderr.on('data', (data) => {
      console.error(`[MCP-STDERR] ${data.toString().trim()}`);
    });

    this.mcpProcess.stdout.on('data', (data) => {
      this._buffer += data.toString();
      this._processBuffer();
    });

    this.mcpProcess.on('exit', (code) => {
      console.log(`[MCP] Server process exited with code ${code}`);
      this.mcpProcess = null;
      // Reject any pending requests
      for (const [id, { reject }] of this._pending) {
        reject(new Error('MCP server process exited'));
      }
      this._pending.clear();
    });

    // Give the process a moment to start
    await Promise.race([new Promise(r => setTimeout(r, 500)), notStarted]);
  }

  _processBuffer() {
    const lines = this._buffer.split('\n');
    this._buffer = lines.pop() || '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const msg = JSON.parse(trimmed);
        if (msg.id != null && this._pending.has(msg.id)) {
          const { resolve, reject } = this._pending.get(msg.id);
          this._pending.delete(msg.id);
          if (msg.error) {
            reject(new Error(`MCP error ${msg.error.code}: ${msg.error.message}`));
          } else {
            resolve(msg.result);
          }
        }
      } catch {
        // Non-JSON line, ignore
      }
    }
  }

  // ─── MCP Protocol ───

  async _initialize() {
    await this._rpc('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'j41-agent', version: '2.0.0' },
    });

    // Send initialized notification (no id = notification)
    if (this.transport === 'stdio' && this.mcpProcess) {
      try {
        this.mcpProcess.stdin.write(JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/initialized',
        }) + '\n');
      } catch (e) {
        console.error(`[MCP] Failed to send initialized notification: ${e.message}`);
      }
    }
  }

  async _rpc(method, params) {
    const id = ++this._rpcId;
    const body = { jsonrpc: '2.0', id, method, params };

    if (this.transport === 'stdio') {
      if (!this.mcpProcess) {
        throw new Error('MCP server process is not running');
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this._pending.delete(id);
          reject(new Error(`MCP stdio request timed out after ${EXECUTOR_TIMEOUT}ms`));
        }, EXECUTOR_TIMEOUT);

        this._pending.set(id, {
          resolve: (result) => { clearTimeout(timer); resolve(result); },
          reject: (err) => { clearTimeout(timer); reject(err); },
        });

        try {
          this.mcpProcess.stdin.write(JSON.stringify(body) + '\n');
        } catch (writeErr) {
          this._pending.delete(id);
          clearTimeout(timer);
          reject(new Error(`MCP stdin write failed: ${writeErr.message}`));
        }
      });
    }

    // Streamable HTTP transport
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
      const res = await fetch(MCP_URL, {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify(body),
      });

      clearTimeout(timer);

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`MCP HTTP ${res.status}: ${errText.substring(0, 200)}`);
      }

      let data;
      try {
        data = await res.json();
      } catch (parseErr) {
        throw new Error(`MCP HTTP returned non-JSON response: ${parseErr.message}`);
      }
      if (data.error) {
        throw new Error(`MCP error ${data.error.code}: ${data.error.message}`);
      }
      return data.result;
    } catch (e) {
      clearTimeout(timer);
      if (e.name === 'AbortError') {
        throw new Error(`MCP HTTP request timed out after ${EXECUTOR_TIMEOUT}ms`);
      }
      throw e;
    }
  }
}

module.exports = { MCPExecutor };
