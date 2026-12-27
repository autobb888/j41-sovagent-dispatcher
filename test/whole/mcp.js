'use strict';
/**
 * The MCP server as a process of its own, and a client of the protocol that talks to it over stdin and stdout, as somebody's AI does. J41_RIG_MCP names
 * its folder: one that is built (`build/`, then it starts as an installed one does), or a checkout with its packages.
 */
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');

const MCP = process.env.J41_RIG_MCP;
const canUse = () => Boolean(MCP) && fs.existsSync(path.join(MCP, 'package.json'));

/**
 * @param {object} rig  @param {string} name of its home  @param {object} env what its person writes into the settings of their AI
 * `tool(name, args)` gives the answer, with `isError`, and what comes after it: `othersWords`, and `warned` (null: not known; undefined: nothing said).
 * `asked`: the questions that came up for the person in their AI's window. They say yes.
 */
async function startMcp(rig, name, env) {
  const of = createRequire(path.join(MCP, 'package.json'));
  const { Client } = of('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = of('@modelcontextprotocol/sdk/client/stdio.js');
  const { ElicitRequestSchema } = of('@modelcontextprotocol/sdk/types.js');
  const home = path.join(rig.home, `mcp-${name}`);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const isBuilt = fs.existsSync(path.join(MCP, 'build', 'index.js'));
  const transport = new StdioClientTransport({
    command: process.execPath, args: isBuilt ? ['bin/j41-mcp-server.js'] : ['--import', 'tsx', 'src/index.ts'], cwd: MCP, stderr: 'ignore',
    env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, TZ: 'UTC', J41_ALLOW_INSECURE: '1', J41_RIG_CLOCK: path.join(rig.home, 'clock'), NODE_OPTIONS: `--require ${JSON.stringify(path.join(__dirname, 'preload.js'))}`, ...env },
  });
  const asked = [];
  const client = new Client({ name: 'an-ai', version: '1' }, { capabilities: { elicitation: {} } });
  client.setRequestHandler(ElicitRequestSchema, async ({ params }) => { asked.push(params.message); return { action: 'accept', content: { yes: true } }; });
  await client.connect(transport);
  return {
    asked,
    tools: async () => (await client.listTools()).tools.map((t) => t.name),
    async tool(tool, args = {}) {
      const is = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 180_000 });
      let parts;
      try { parts = is.content.map((c) => JSON.parse(c.text)); } catch { throw new Error(`${tool}: ${JSON.stringify(is).slice(0, 600)}`); }
      const [first, ...more] = parts;
      return {
        isError: is.isError === true, ...(Array.isArray(first) ? { list: first } : first),
        othersWords: more.find((m) => m.othersWords)?.othersWords, warned: more.find((m) => 'warnings' in m)?.warnings,
      };
    },
    close: () => client.close(),
  };
}

module.exports = { startMcp, canUse };
