'use strict';
/**
 * Whose call it is, for the limits per caller. Behind a tunnel or a proxy on this machine each caller has this machine's own
 * address, and one of them would use up the limit of all. Cloudflare says in a header who it is, and lets no caller write that
 * header; behind any other proxy a caller could. So the header counts only for a call from this machine, and only where the owner
 * has a Cloudflare tunnel.
 */
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { loadDispatcherConfig } = require('./config-loader');

const isThisMachine = (address) => /^(?:::ffff:)?127\.|^::1$/.test(address);

/** `runtime.behind_cloudflare` where the owner set it, else whether `tunnel-setup` was used or the public URL is a quick tunnel's. */
function hasCloudflareTunnel(publicUrl) {
  const { behind_cloudflare: isSet, webhook_url: saved } = loadDispatcherConfig().runtime;
  if (typeof isSet === 'boolean') return isSet;
  if (/^https:\/\/[^/]+\.trycloudflare\.com(?:[:/]|$)/i.test(publicUrl || saved || '')) return true;
  const tunnels = path.join(os.homedir(), '.j41', 'dispatcher', 'tunnels');
  try { return fs.readdirSync(tunnels).some((agent) => fs.existsSync(path.join(tunnels, agent, 'config.yml'))); } catch { return false; }
}

const LOOK_AGAIN_MS = 60_000; // tunnel-setup may be used while the dispatcher runs

/** @returns {(req: import('node:http').IncomingMessage) => string} */
function createCallerAddress({ publicUrl, hasTunnel = () => hasCloudflareTunnel(publicUrl), now = Date.now } = {}) {
  let known = null;
  const isBehindTunnel = () => {
    if (!known || now() - known.at >= LOOK_AGAIN_MS) known = { is: hasTunnel(), at: now() };
    return known.is;
  };
  return (req) => {
    const from = req.socket?.remoteAddress || 'unknown';
    const said = req.headers['cf-connecting-ip'];
    return said && isThisMachine(from) && net.isIP(said) && isBehindTunnel() ? said : from;
  };
}

module.exports = { createCallerAddress, hasCloudflareTunnel, isThisMachine };
