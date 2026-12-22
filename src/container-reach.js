'use strict';
// What a worker can't use from inside its container although it works on this computer: a model or a tool server
// at localhost, which is the container itself there, and a program that isn't in the image.

/** The address if it is this computer's own, without anything secret; else null. */
function loopback(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  const host = u.hostname.toLowerCase();
  const own = host === 'localhost' || host.endsWith('.localhost') || /^127\./.test(host) || host === '0.0.0.0'
    || host === '[::1]' || host === '[::]' || /^\[::ffff:7f/.test(host);
  return own ? u.origin : null;
}

/** @param {object} env - what the worker would get. @returns {string|null} why hires can't be served, for the seller */
function whyNotInContainer(env) {
  const kind = String(env.J41_EXECUTOR || 'local-llm').toLowerCase();
  const at = (what, url) => {
    const own = loopback(url);
    return own && `its ${what} (${own}) is on this computer itself, and a job container can't reach that. Give it an https address. (Or: j41-dispatcher config --runtime local, and jobs run without a container.)`;
  };
  const model = () => at('model', env.J41_LLM_BASE_URL);
  if (kind === 'local-llm') return model();
  if (kind !== 'mcp') return at('executor', env.J41_EXECUTOR_URL);
  if (env.J41_MCP_COMMAND && !/^node\s+\/app\//.test(env.J41_MCP_COMMAND.trim())) {
    return 'its MCP server is a command, and that program isn\'t in the job container. Use an MCP server with an https address. (Or: j41-dispatcher config --runtime local, and jobs run without a container.)';
  }
  return (env.J41_MCP_COMMAND ? null : at('MCP server', env.J41_MCP_URL)) || model();
}

module.exports = { whyNotInContainer };
