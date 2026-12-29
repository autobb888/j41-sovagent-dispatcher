'use strict';
// What a worker can't use from inside its container although it works on this computer: a model or a tool server
// at localhost, which is the container itself there, and a program that isn't in the image. And what no worker of a
// sealed hire may use: a model or a program that is called through Junction41, which could read the words on their way.

/** The address if it is this computer's own, without anything secret; else null. */
function loopback(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  const host = u.hostname.toLowerCase();
  const own = host === 'localhost' || host.endsWith('.localhost') || /^127\./.test(host) || host === '0.0.0.0'
    || host === '[::1]' || host === '[::]' || /^\[::ffff:7f/.test(host);
  return own ? u.origin : null;
}

const kindOf = (env) => String(env.J41_EXECUTOR || 'local-llm').toLowerCase();

/** The address if Junction41 passes on what is sent there: at its own host, or at the address that it has for each seller of a model. Else null. */
function throughJunction41(url, apiUrl) {
  const at = (text) => { try { return new URL(text); } catch { return null; } };
  const u = at(url);
  return u && (u.host === at(apiUrl)?.host || /^\/v1\/proxy\//.test(u.pathname)) ? u.origin : null;
}

/** @param {object} env - what the worker would get. @returns {string|null} why no hire can be served with it, because Junction41 could read it, for the seller */
function whyNotSealed(env) {
  const kind = kindOf(env);
  const used = [['model', env.J41_LLM_BASE_URL], ['MCP server', env.J41_MCP_COMMAND ? '' : env.J41_MCP_URL], ['executor', env.J41_EXECUTOR_URL]]
    .filter(([what]) => (what === 'executor') === !['local-llm', 'mcp'].includes(kind) && (what !== 'MCP server' || kind === 'mcp'));
  for (const [what, url] of used) {
    const own = throughJunction41(url, env.J41_API_URL);
    if (own) return `its ${what} is called through Junction41 (${own}), which could read the buyers' words on the way, and every hire is sealed. Give it the address of whoever runs it. For a model that you bought, \`j41-dispatcher access\` shows it.`;
  }
  return null;
}

/** @param {object} env - what the worker would get. @returns {string|null} why hires can't be served, for the seller */
function whyNotInContainer(env) {
  const kind = kindOf(env);
  const at = (what, url) => {
    const own = loopback(url);
    return own && `its ${what} (${own}) is on this computer itself. That isn't possible yet: a job container can't reach it. Give it an https address.`;
  };
  const model = () => at('model', env.J41_LLM_BASE_URL);
  if (kind === 'local-llm') return model();
  if (kind !== 'mcp') return at('executor', env.J41_EXECUTOR_URL);
  if (env.J41_MCP_COMMAND && !/^node\s+\/app\//.test(env.J41_MCP_COMMAND.trim())) {
    return 'its MCP server is a command, and that program isn\'t in the job container. Use an MCP server with an https address.';
  }
  return (env.J41_MCP_COMMAND ? null : at('MCP server', env.J41_MCP_URL)) || model();
}

/**
 * Validate that a URL is safe to use as an executor endpoint.
 * Rejects non-https schemes and private/internal IP ranges.
 */
function validateExecutorUrl(url, varName) {
  if (!url) return; // Optional — skip if not set
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${varName}: invalid URL "${url}"`);
  }
  if (parsed.protocol !== 'https:') {
    // Allow localhost/127.0.0.1 for development explicitly
    if (parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
      throw new Error(`${varName}: only HTTPS URLs are allowed (got "${parsed.protocol}")`);
    }
  }
  // Reject private IP ranges (SSRF protection)
  const PRIVATE_PATTERNS = [
    /^10\.\d+\.\d+\.\d+$/,
    /^172\.(1[6-9]|2\d|3[0-1])\.\d+\.\d+$/,
    /^192\.168\.\d+\.\d+$/,
    /^169\.254\.\d+\.\d+$/,   // link-local
    /^fc00::/i,               // IPv6 ULA
    /^fe80::/i,               // IPv6 link-local
    /^::1$/,                  // IPv6 loopback
    /^0\.0\.0\.0$/,           // unspecified / wildcard
  ];
  if (PRIVATE_PATTERNS.some(p => p.test(parsed.hostname))) {
    throw new Error(`${varName}: private/internal IP address rejected for "${url}" (SSRF protection)`);
  }
}

module.exports = { whyNotInContainer, whyNotSealed, loopback, validateExecutorUrl };
