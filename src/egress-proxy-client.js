'use strict';
/** The way out of an isolated job container; null where there is none, on the bridge network. A caller that
 *  needs an agent with options of its own takes it from here: one it makes itself goes past the proxy. */
function proxyAgent({ env = process.env, undici = require('undici'), ...options } = {}) {
  const uri = env.J41_EGRESS_PROXY;
  const token = env.J41_EGRESS_TOKEN;
  return uri && token ? new undici.ProxyAgent({ uri, token: `Bearer ${token}`, ...options }) : null;
}

// In-container: route ALL global fetch through the host egress proxy via undici
// ProxyAgent (HTTP CONNECT + per-job token). Note: the undici package's
// setGlobalDispatcher does NOT reroute Node's built-in fetch, so we also replace
// globalThis.fetch with undici's fetch. Must run BEFORE any code captures fetch.
function installEgressProxy({ env = process.env, undici } = {}) {
  const u = undici || require('undici');
  const agent = proxyAgent({ env, undici: u });
  if (!agent) return false;
  u.setGlobalDispatcher(agent);
  globalThis.fetch = u.fetch;
  return true;
}
module.exports = { installEgressProxy, proxyAgent };
