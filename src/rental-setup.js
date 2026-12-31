'use strict';
const { assertRentalEligibleAgent, assertProviderCanSsh, assertTakesBuyersKey } = require('./rental-job');
const { createProvider } = require('./providers');
const { assertTunnelHostname, assertTunnelPort, assertJailResources } = require('./providers/home-gpu');
const { formatRentalPeriod } = require('./rental-period');

function providerCfgForAgent(cfg, agentId) {
  const tables = (cfg.compute && cfg.compute.providers) || {};
  return Object.entries(tables).find(([, p]) => p && p.agent_id === agentId) || null;
}

function slotServicesFromAgentConfig(config) {
  if (!config || typeof config !== 'object') return [];
  if (config.serviceType) return [{ serviceType: config.serviceType }];
  if (config.rental) return [{ serviceType: 'gpu-rental' }];
  if (config.apiEndpointUrl || config.endpointUrl) return [{ serviceType: 'api-endpoint' }];
  return [];
}

function applyRentalAgentConfig(existing, { ackPostpayVastRisk, rentalPeriodMin } = {}) {
  const next = Object.assign({}, existing && typeof existing === 'object' ? existing : {}, {
    rental: true,
    serviceType: 'gpu-rental',
  });
  if (ackPostpayVastRisk) next.rentalAckPostpayVastRisk = true;
  const minutes = Number(rentalPeriodMin);
  if (Number.isInteger(minutes) && minutes >= 1 && minutes <= 10080) next.rentalPeriodMin = minutes;
  return next;
}

function assertRentalSetupAllowed({ agentId, cfg, services, paymentTerms, ackPostpayVastRisk, host, outboundSshV1, version } = {}) {
  assertRentalEligibleAgent(services);
  if (!cfg || !cfg.compute || cfg.compute.enabled !== true) {
    throw new Error('RENTAL_COMPUTE_DISABLED: set [compute] enabled=true before rental-setup');
  }
  const found = providerCfgForAgent(cfg, agentId);
  if (!found) throw new Error('RENTAL_NO_PROVIDER: declare [compute.providers.*] with agent_id=' + agentId);
  const [name, pcfg] = found;
  if (pcfg.type === 'local') throw new Error('RENTAL_NO_SSH: local is Cat-2 inference; use home-gpu for a jail or vast for a sourced box');
  // Tunnel/resource checks before createProvider so HOME_GPU_NO_TUNNEL / HOME_GPU_NO_RAM win over a dockerode constructor error.
  if (pcfg.type === 'home-gpu') {
    assertTunnelHostname(pcfg.ssh_hostname);
    const { hasOutboundSshV1 } = require('./compute-edge');
    const token = !!outboundSshV1 || hasOutboundSshV1(version);
    // Edge token means attach 200 issues the public host; LAN ssh_hostname is leftover.
    if (!token) require('./ssh-host').assertPublicSshHost(pcfg.ssh_hostname);
    assertTunnelPort(pcfg.ssh_tunnel_port);
    assertJailResources(pcfg);
    const { assertHomeGpuHostReady } = require('./docker-host');
    const hostDeps = host || (process.env.NODE_ENV === 'test' ? null : {});
    if (hostDeps) assertHomeGpuHostReady(pcfg, hostDeps);
  }
  const provider = createProvider(pcfg.type, { id: name, ...pcfg });
  assertProviderCanSsh(provider);
  assertTakesBuyersKey(provider);
  if (pcfg.type === 'vast' && paymentTerms === 'postpay' && !ackPostpayVastRisk) {
    throw new Error('VAST_POSTPAY_UNACKED: a Vast box starts billing Alice before the buyer pays. Pass --ack-postpay-vast-risk or use prepay.');
  }
  return { providerName: name, pcfg, provider };
}

function homeGpuConfigured(cfg) {
  if (!cfg || !cfg.compute || cfg.compute.enabled !== true) return false;
  return Object.values(cfg.compute.providers || {}).some((p) => p && p.type === 'home-gpu');
}

function rentalServiceDescription({ periodMin, jobTimeoutMin, paymentTerms, vastPostpayAck } = {}) {
  const minutes = periodMin != null ? periodMin : jobTimeoutMin;
  const shown = formatRentalPeriod(minutes) || '1 hour';
  let d = `Raw GPU rental. Runs up to ${shown}. Billing is all-or-nothing: there is no pro-rata refund for unused time and the box is released at expiry.`
    + ` You can extend mid-session: request a session extension before it expires and each whole period's price buys another ${shown} on the same box.`;
  if (paymentTerms === 'postpay' && vastPostpayAck) {
    d += ' Seller sources this box from Vast.ai: if you do not pay, the seller still owes Vast.';
  }
  return d;
}

const oneText = (typed) => String(typed).trim().replace(/\s+/g, ' ');
/** What a listing says of the computer: the field, the option that says it, and how it is read. */
const MACHINE = [
  { field: 'gpu', option: 'gpu', takes: 'the name of its GPU, of at most 100 characters', read: (v) => (/^.{1,100}$/u.test(oneText(v)) ? oneText(v) : null) },
  { field: 'count', option: 'gpus', takes: 'how many of them it has', read: (v) => whole(v, 0, 1000) },
  { field: 'vramGb', option: 'vram', takes: 'the memory of one GPU in GB', read: size },
  { field: 'cpu', option: 'cpu', takes: 'the name of its processor, of at most 100 characters', read: (v) => (/^.{1,100}$/u.test(oneText(v)) ? oneText(v) : null) },
  { field: 'cores', option: 'cores', takes: 'how many cores it has', read: (v) => whole(v, 1, 100_000) },
  { field: 'ramGb', option: 'ram', takes: 'its memory in GB', read: size },
  { field: 'diskGb', option: 'disk', takes: 'its disk in GB', read: size },
  { field: 'region', option: 'region', takes: 'the country it stands in, in two letters like NL', read: (v) => (/^[a-z]{2}$/i.test(String(v).trim()) ? String(v).trim().toUpperCase() : null) },
];
function whole(v, least, most) { const n = Number(String(v).trim() || NaN); return Number.isInteger(n) && n >= least && n <= most ? n : null; }
function size(v) { const n = Number(String(v).trim() || NaN); return Number.isFinite(n) && n > 0 && n <= 1_000_000 ? n : null; }

/**
 * What a buyer reads of this computer: what the seller typed (`options`), and of one's own computer what its settings say (`pcfg`), because that is what the box
 * gets. Nothing is guessed: what nobody said isn't there. Undefined where nothing is. Throws a sentence where something can't be right.
 */
function machineOf(options = {}, pcfg = {}) {
  const own = pcfg.type === 'home-gpu' ? {
    gpu: pcfg.gpu === 'GPU' ? undefined : pcfg.gpu, // what an earlier version proposed is no name
    count: pcfg.gpu_count, vramGb: pcfg.vram_gb, ramGb: Number(pcfg.memory_mb) >= 1024 ? Math.floor(Number(pcfg.memory_mb) / 1024) : undefined, diskGb: pcfg.disk_gb,
  } : {};
  const machine = {};
  for (const { field, option, takes, read } of MACHINE) {
    if (options[option] !== undefined) {
      const said = read(options[option]);
      if (said === null) throw Object.assign(new Error(`--${option} is ${takes}. Nothing was written.`), { code: 'MACHINE_INVALID' });
      machine[field] = said;
    } else if (own[field] !== undefined && own[field] !== null && read(own[field]) !== null) machine[field] = read(own[field]);
  }
  return Object.keys(machine).length ? machine : undefined;
}
/** The same in one line for its seller, before it is written. */
function machineLine(machine) {
  if (!machine) return 'The listing says nothing about the computer itself. Say it with --gpu, --gpus, --vram, --cpu, --cores, --ram, --disk or --region.';
  const { gpu, count, vramGb, cpu, cores, ramGb, diskGb, region } = machine;
  const words = [gpu && `${count > 1 ? `${count} × ` : ''}${gpu}${vramGb ? ` with ${vramGb} GB` : ''}`, !gpu && count !== undefined && `${count} GPU${count === 1 ? '' : 's'}`, !gpu && vramGb && `${vramGb} GB of GPU memory`,
    cpu && `${cpu}${cores ? ` with ${cores} cores` : ''}`, !cpu && cores && `${cores} cores`, ramGb && `${ramGb} GB of memory`, diskGb && `${diskGb} GB of disk`, region && `in ${region}`];
  return `Buyers read of the computer: ${words.filter(Boolean).join(', ')}.`;
}

module.exports = {
  MACHINE,
  machineLine,
  machineOf,
  assertRentalSetupAllowed,
  rentalServiceDescription,
  providerCfgForAgent,
  slotServicesFromAgentConfig,
  applyRentalAgentConfig,
  homeGpuConfigured,
};
