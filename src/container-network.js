'use strict';
// Which docker network job containers are on. Asked once for each start of the dispatcher: a container whose
// parts were set by different answers has no way out, and its buyer has paid.
const { execFileSync } = require('node:child_process');

const NETWORK = 'j41-isolated';
const inspectNetwork = () => execFileSync('docker', ['network', 'inspect', NETWORK], { stdio: ['ignore', 'ignore', 'pipe'], timeout: 20000 });

/**
 * @returns {'j41-isolated'|'bridge'} bridge: docker says there is no such network, or J41_FORCE_BRIDGE=1
 * @throws if docker gives no answer. That isn't the same as "no such network".
 */
function readNetworkMode({ inspect = inspectNetwork, env = process.env } = {}) {
  if (env.J41_FORCE_BRIDGE === '1') return 'bridge';
  try { inspect(); return NETWORK; } catch (e) {
    const said = String(e.stderr || '').trim();
    if (/not found|no such network/i.test(said)) return 'bridge';
    throw new Error(`docker didn't say whether the network ${NETWORK} exists (${(said || e.code || e.message || '').toString().split('\n')[0].slice(0, 200)})`);
  }
}

/**
 * On the isolated network nothing is looked up in the container: the proxy does it. On the bridge the C library sends its
 * two questions with one call (sendmmsg) that the stock seccomp profile refuses, and gives up; `single-request` sends them
 * one after the other.
 */
const containerDns = (mode) => (mode === 'bridge' ? { DnsOptions: ['single-request'] } : { Dns: ['0.0.0.0'] });

module.exports = { readNetworkMode, containerDns };
