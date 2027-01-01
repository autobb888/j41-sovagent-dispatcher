'use strict';
const { ComputeProvider } = require('./base');
const { HOST_KEY, askHostKey, lineOf, newSshKey, noHostKey } = require('./ssh-keys');
const { scoreOffers } = require('./vast-offers');

/** A pair for the buyer of a hire from before all of them were sealed. The buyer of a sealed one has their own. */
function generateRenterSshKeyPair() {
  const { line, privateKey } = newSshKey('j41-renter');
  return { publicKey: `${line} j41-renter`, privateKey };
}

/**
 * What a machine does first when it starts for a sealed hire: the buyer's key is the only one that opens it, and it answers with the host key of this hire. A
 * second start of the same machine writes the same two. Both lines are made from the bytes of a key, so there is nothing in them that a shell reads.
 */
function sealedOnstart({ renterKey, host, existing }) {
  const own = [
    `mkdir -p /root/.ssh && echo '${renterKey}' > /root/.ssh/authorized_keys && chmod 700 /root/.ssh && chmod 600 /root/.ssh/authorized_keys`,
    `mkdir -p /etc/ssh && rm -f /etc/ssh/ssh_host_*`,
    `(umask 077 && printf '%s\\n' ${host.privateKey.trim().split('\n').map((l) => `'${l}'`).join(' ')} > ${HOST_KEY})`,
    `echo '${host.line} j41-host' > ${HOST_KEY}.pub`,
    'pkill -HUP -x sshd',
  ].join('; ');
  return existing ? `${own}; ${existing}` : own;
}

/**
 * Why Vast refused, for the log: what its answer names as the reason, where that is short and repeats nothing of what has to stay secret in what was `sent`: the
 * script, which has the private host key of a sealed hire and can have a token of the seller's own, and the key of the account. Otherwise only the status is said.
 */
const REASON_MAX = 200;
const SAME = 8; // so many letters in a row are no chance any more
function reasonOf(answer, sent) {
  let is;
  try { is = JSON.parse(answer); } catch { return ''; }
  const said = [is?.error, is?.msg ?? is?.message].filter((x) => typeof x === 'string' && x).join(': ');
  const isRepeated = Array.from({ length: Math.max(0, said.length - SAME + 1) }, (_, i) => said.slice(i, i + SAME)).some((part) => sent.includes(part));
  return said && said.length <= REASON_MAX && !isRepeated && !/\p{C}/u.test(said) ? `: ${said}` : '';
}

function authorizedKeysOnstart(publicKey, existing) {
  const line = String(publicKey).replace(/[\r\n']/g, '').trim();
  const inject = `mkdir -p /root/.ssh && echo '${line}' >> /root/.ssh/authorized_keys && chmod 700 /root/.ssh && chmod 600 /root/.ssh/authorized_keys`;
  return existing ? `${inject}; ${existing}` : inject;
}

function resolveInterruptible(candidate, spec, cfgValue) {
  if (spec && spec.jobId) return false;
  if (spec && spec.interruptible === false) return false;
  if (candidate && candidate.meta && candidate.meta.interruptible === false) return false;
  if (spec && spec.interruptible === true) return true;
  if (candidate && candidate.meta && candidate.meta.interruptible === true) return true;
  return cfgValue !== false;
}

// Cat-1 (on-demand rental) defaults to a CUDA/pytorch base — Bob SSHs in and
// runs their own stack. Cat-2 (interruptible, agent inference) keeps vLLM.
function resolveImage({ cfgImage, interruptible }) {
  if (cfgImage) return cfgImage;
  if (interruptible === false) return 'pytorch/pytorch:2.5.1-cuda12.4-cudnn9-runtime';
  return 'vllm/vllm-openai:latest';
}

function instSshPassword(inst) {
  return (inst && (inst.ssh_password || inst.password || inst.ssh_pw)) || null;
}
function instSshPrivateKey(inst) {
  return (inst && (inst.ssh_private_key || inst.private_key || inst.ssh_key)) || null;
}

// Vast.ai provider. All HTTP goes through an injectable fetch (llm-health.js idiom),
// so CI drives it with fixtures and never spends a dollar.
//
// Money-safety invariants (hardened after adversarial review):
//   - release() marks a lease released ONLY on 404/410/2xx. Any other status (401 from
//     a mis-keyed provider, 429, 5xx) THROWS so the caller keeps retrying — a box wrongly
//     marked released bills forever.
//   - Cat-1 rentals are on-demand: when interruptible=false, acquire() omits the bid
//     `price`, so the instance can't be reclaimed mid-hour.
//   - probe() is service-level (a running instance with a dead vLLM is NOT healthy).
//   - probe() calls a machine gone only when Vast's whole list doesn't have it, or has it as ended.
//     No answer, one that can't be read and every other state of a rented machine are `uncertain`.

/** Vast's word for a machine that was stopped. It doesn't come back by itself. */
const ENDED = new Set(['exited', 'stopped']);
/** So long one question to Vast may take. */
const ANSWER_MS = 30_000;
/** More pages than this nobody's list of machines has. */
const MAX_PAGES = 100;

class VastProvider extends ComputeProvider {
  constructor(cfg = {}) {
    super();
    this.cfg = cfg;
    this.base = (cfg.base || 'https://cloud.vast.ai/api/v0').replace(/\/$/, '');
    this.fetchImpl = cfg.fetchImpl || globalThis.fetch;
    // Config tables are snake_case ([compute.providers.*]); accept camelCase too.
    this.minVramGb = cfg.min_vram_gb ?? cfg.minVramGb;
    this.maxUsdPerHour = cfg.max_usd_per_hour ?? cfg.maxUsdPerHour;
    this.minGpuCount = cfg.min_gpu_count ?? cfg.minGpuCount;
    this.interruptible = cfg.interruptible !== undefined ? cfg.interruptible : true;
    // Explicit only — default image is chosen in acquire via resolveImage().
    this.image = cfg.image || null;
    this.diskGb = Number(cfg.disk_gb) || 40;
    this.onstart = cfg.onstart || null; // vLLM launch command (model arg etc.)
  }

  async _req(method, path, body) {
    return this.fetchImpl(`${this.base}${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.cfg.api_key}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      ...(method === 'PUT' ? {} : { signal: AbortSignal.timeout(this.cfg.__answerMs ?? ANSWER_MS) }), // what is rented just now isn't given up in the middle
    });
  }

  async discover(spec = {}) {
    const res = await this._req('GET', '/bundles/');
    if (!res.ok) throw new Error(`VAST_DISCOVER_FAILED status=${res.status}`);
    const data = await res.json();
    return scoreOffers(data.offers || [], {
      minVramGb: this.minVramGb, maxUsdPerHour: this.maxUsdPerHour, minGpuCount: this.minGpuCount,
      interruptible: this.interruptible, ...spec,
    });
  }

  async acquire(candidate, spec = {}) {
    const askId = candidate && candidate.meta && candidate.meta.askId;
    const interruptible = resolveInterruptible(candidate, spec, this.interruptible);
    const isRental = !!(spec && spec.jobId)
      || (candidate && candidate.meta && candidate.meta.interruptible === false);
    const body = {
      disk: this.diskGb,
      image: resolveImage({ cfgImage: this.image, interruptible }),
    };
    if (this.onstart) body.onstart = this.onstart;
    // On-demand (interruptible=false) omits the bid price; a bid price makes the
    // instance interruptible and reclaimable — never for a Cat-1 rental.
    if (interruptible) body.price = candidate.usdPerHour;
    let renterKey = null;
    let host = null;
    if (spec?.renterKey) {
      host = newSshKey('j41-host');
      body.onstart = sealedOnstart({ renterKey: lineOf(spec.renterKey), host, existing: body.onstart });
    } else if (isRental) {
      renterKey = generateRenterSshKeyPair();
      // PUT /asks OpenAPI has no ssh_key field; inject via onstart (existing body)
      // so Bob's pubkey lands in authorized_keys without a new HTTP surface.
      body.onstart = authorizedKeysOnstart(renterKey.publicKey, body.onstart);
    }
    const res = await this._req('PUT', `/asks/${askId}/`, body);
    if (res.status === 410) throw new Error('VAST_OFFER_GONE');
    if (res.status === 429) throw new Error('VAST_RATE_LIMITED');
    if (res.status === 400) throw new Error(`VAST_CONFIG_ERROR status=400${reasonOf(await res.text(), `${body.onstart ?? ''} ${this.cfg.api_key}`)}`);
    if (!res.ok) throw new Error(`VAST_ACQUIRE_FAILED status=${res.status}`);
    const data = await res.json();
    const instanceId = data.new_contract || data.instance_id;
    return {
      id: `vast:${instanceId}`, provider: 'vast', state: 'pending', baseUrl: null, ssh: null,
      gpu: candidate.gpu || null, usdPerHour: candidate.usdPerHour, acquiredAt: Date.now(), expiresAt: null,
      private: false,
      meta: {
        instanceId, askId, interruptible,
        ...(renterKey ? { sshPublicKey: renterKey.publicKey, sshPrivateKey: renterKey.privateKey } : {}),
        ...(host ? { publicKey: spec.renterKey, hostKey: host.line } : {}),
      },
    };
  }

  /** This machine in the list of Vast, or null: the list doesn't have it. Throws where Vast doesn't say so: any other answer than a list, whole to its last page. */
  async _instance(instanceId) {
    let after = '';
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const res = await this._req('GET', `/instances/${after && `?after_token=${encodeURIComponent(after)}`}`);
      if (res.status !== 200) throw new Error(`Vast answered with status ${res.status}`);
      const list = await res.json().catch(() => null);
      if (!Array.isArray(list?.instances)) throw new Error('the answer of Vast can\'t be read');
      const its = list.instances.find((i) => String(i?.id) === String(instanceId));
      if (its || !list.next_token) return its ?? null;
      after = String(list.next_token);
    }
    throw new Error('the list of Vast doesn\'t end');
  }

  _baseUrlFor(inst, lease) {
    const hostPort = inst.ports && inst.ports['8000/tcp'] && inst.ports['8000/tcp'][0] && inst.ports['8000/tcp'][0].HostPort;
    return this.cfg.public_url_for ? this.cfg.public_url_for(lease) : `http://${inst.ssh_host}:${hostPort || 8000}/v1`;
  }

  async waitReady(lease, { timeoutMs = 300000, readyFor = 'service' } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const inst = await this._instance(lease.meta.instanceId).catch(() => null); // asked again until the time is over
      if (inst && inst.actual_status === 'running' && inst.ssh_host) {
        const baseUrl = this._baseUrlFor(inst, lease);
        const ssh = { host: inst.ssh_host, port: inst.ssh_port, user: 'root' };
        if (lease.meta.hostKey) {
          // The buyer has the key, and no password of the machine goes to anybody. It is ready once it answers with the host key of this hire.
          const hostKey = await this._hostKeyAt(ssh);
          if (hostKey === lease.meta.hostKey) return { ...lease, state: 'ready', baseUrl, ssh: { ...ssh, hostKey } };
          const left = deadline - Date.now();
          if (left <= 0) return { ...lease, state: 'degraded', ssh: null };
          await new Promise((r) => setTimeout(r, Math.min(this.cfg.__hostKeyEveryMs ?? 5000, left)));
          continue;
        }
        const password = instSshPassword(inst) || (lease.ssh && lease.ssh.password) || (lease.meta && lease.meta.password) || null;
        const privateKey = (lease.meta && lease.meta.sshPrivateKey)
          || (lease.ssh && lease.ssh.privateKey)
          || instSshPrivateKey(inst)
          || null;
        if (password) ssh.password = password;
        if (privateKey) ssh.privateKey = privateKey;
        // Cat-1 rental: SSH-ready only. Do not wait on vLLM /models.
        // Fail closed: never ship a root shell Bob cannot open.
        if (readyFor === 'ssh') {
          if (!ssh.password && !ssh.privateKey) {
            return { ...lease, state: 'degraded', ssh: null };
          }
          return { ...lease, state: 'ready', baseUrl, ssh };
        }
        // Cat-2 attach: the instance is up AND vLLM answers /models.
        if (await this._serviceUp(baseUrl)) {
          return { ...lease, state: 'ready', baseUrl, ssh };
        }
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { ...lease, state: 'degraded' };
      await new Promise((r) => setTimeout(r, Math.min(5000, remaining)));
    }
  }

  _hostKeyAt({ host, port }) {
    return (this.cfg.__askHostKey ?? askHostKey)({ host, port });
  }

  /** The host key by which the machine of a sealed hire answers now. */
  async hostKeyOf(lease) {
    const inst = await this._instance(lease.meta.instanceId).catch(() => null);
    const hostKey = inst?.ssh_host ? await this._hostKeyAt({ host: inst.ssh_host, port: inst.ssh_port }) : null;
    if (!hostKey) throw noHostKey('the machine doesn\'t answer');
    if (hostKey !== lease.meta.hostKey) throw noHostKey('it answers with another one than the one of this hire');
    return hostKey;
  }

  async _serviceUp(baseUrl) {
    try { const res = await this.fetchImpl(baseUrl + '/models', { method: 'GET' }); return res.status === 200; }
    catch { return false; }
  }

  async probe(lease) {
    let inst;
    try { inst = await this._instance(lease.meta.instanceId); } catch (e) { return { healthy: false, uncertain: true, reason: e.message }; }
    if (!inst) return { healthy: false, reason: 'instance not found' };
    // A rented one that is loading, or that Vast can't reach just now, may be back at the next look.
    if (inst.actual_status !== 'running') return { healthy: false, uncertain: Boolean(lease.jobId) && !ENDED.has(inst.actual_status), reason: String(inst.actual_status) };
    // Cat-1 rental (job-bound): SSH-ready is health. Reconcile releases job-bound
    // unhealthy leases instead of replacing them — requiring /models here would
    // yank a paid box the moment the buyer stops vLLM (or before vLLM ever starts).
    if (lease.jobId) {
      const ok = !!inst.ssh_host;
      return { healthy: ok, uncertain: !ok, reason: ok ? undefined : 'ssh not published' };
    }
    // Cat-2 attach: a running instance whose vLLM has crashed is NOT healthy.
    const base = lease.baseUrl || this._baseUrlFor(inst, lease);
    const up = await this._serviceUp(base);
    return { healthy: up, reason: up ? undefined : 'models endpoint not serving' };
  }

  async release(lease) {
    const res = await this._req('DELETE', `/instances/${lease.meta.instanceId}/`);
    // Idempotent success ONLY on already-gone (404/410) or a real 2xx. Any other
    // status — 401 (mis-keyed), 403, 429, 5xx — means the box may still be billing:
    // THROW so the reconcile/boot loop keeps the lease and retries. Network errors
    // from fetchImpl propagate for the same reason.
    if (res.status === 404 || res.status === 410 || (res.status >= 200 && res.status < 300)) {
      return { ...lease, state: 'released' };
    }
    throw new Error(`VAST_RELEASE_FAILED status=${res.status}`);
  }

  describeCost(lease) { return { usdPerHour: Number(lease.usdPerHour) || 0, source: 'quoted' }; }

  get capabilities() { return { canProvision: true, canSsh: true, canScaleToZero: false, isElastic: true, takesKey: true }; }
}
module.exports = { VastProvider, generateRenterSshKeyPair, resolveInterruptible, resolveImage };
