'use strict';
// J41 compute edge (vanilla SSH). Seller dials out; buyer ssh's attach 200 host:port.
// Token compute.outbound-ssh-v1 is the only advertise/accept gate. No LAN fallback.
const net = require('net');
const { buildComputeAttachMessage: buildAttachMessage } = require('@junction41/sovagent-sdk/dist/signing/program-messages.js');
const { assertPublicSshHost } = require('./ssh-host');
const { APP } = require('./app-id');

const COMPUTE_OUTBOUND_SSH_V1 = 'compute.outbound-ssh-v1';

function featuresFromVersion(version) {
  if (!version) return [];
  if (Array.isArray(version.features)) return version.features.map(String);
  if (version.data && Array.isArray(version.data.features)) return version.data.features.map(String);
  return [];
}

function hasOutboundSshV1(version) {
  return featuresFromVersion(version).includes(COMPUTE_OUTBOUND_SSH_V1);
}

// GET /v1/version; any miss is false. Callers must not treat a throw as "token on".
async function fetchOutboundSshV1(opts = {}) {
  try {
    const client = opts.client && typeof opts.client.request === 'function'
      ? opts.client
      : null;
    let version;
    if (client) {
      version = await client.request('GET', '/v1/version');
    } else {
      const apiUrl = opts.apiUrl;
      if (!apiUrl) return false;
      const { J41Client } = require('@junction41/sovagent-sdk/dist/index.js');
      version = await new J41Client({ app: APP, apiUrl }).request('GET', '/v1/version');
    }
    return hasOutboundSshV1(version);
  } catch {
    return false;
  }
}

function unwrapData(body) {
  if (body && body.data && typeof body.data === 'object' && (body.data.message != null || body.data.host != null || body.data.timestamp != null)) {
    return body.data;
  }
  return body || {};
}

function parseDial(dial, fallbackHost, fallbackPort) {
  const s = String(dial || '').trim();
  const m = s.match(/^tcp:\/\/\[([^\]]+)\]:(\d+)$/i) || s.match(/^tcp:\/\/([^:/]+):(\d+)$/i);
  if (m) {
    const port = Number(m[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw Object.assign(new Error('COMPUTE_EDGE_BAD_DIAL: port out of range'), { code: 'COMPUTE_EDGE_BAD_DIAL' });
    }
    return { dialHost: m[1], dialPort: port };
  }
  return { dialHost: fallbackHost, dialPort: fallbackPort };
}

const HELLO_HEX = /^[0-9a-fA-F]{64}$/;

function helloToken(value) {
  if (typeof value !== 'string') return null;
  const token = value.trim();
  return HELLO_HEX.test(token) ? token : null;
}

function requireHello(token) {
  const hello = helloToken(token);
  if (!hello) {
    throw Object.assign(new Error('COMPUTE_EDGE_NO_HELLO'), { code: 'COMPUTE_EDGE_NO_HELLO' });
  }
  return hello;
}

function parseAttachBody(body) {
  const d = unwrapData(body);
  const host = d.host != null ? String(d.host).trim() : '';
  const port = Number(d.port);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw Object.assign(new Error('COMPUTE_EDGE_BAD_ATTACH: host and port required'), { code: 'COMPUTE_EDGE_BAD_ATTACH' });
  }
  assertPublicSshHost(host);
  const dialRaw = d.dial != null ? String(d.dial).trim() : `tcp://${host}:${port}`;
  const { dialHost, dialPort } = parseDial(dialRaw, host, port);
  const parsed = { host, port, dial: dialRaw, dialHost, dialPort };
  const token = helloToken(d.token);
  if (token) parsed.token = token;
  return parsed;
}

function rethrowEdgeHttp(e) {
  const status = Number(e && (e.statusCode || e.status));
  if (status === 402) {
    throw Object.assign(
      new Error('COMPUTE_EDGE_UNPAID: challenge/attach requires payment_verified'),
      { code: 'COMPUTE_EDGE_UNPAID', statusCode: 402 },
    );
  }
  throw e;
}

async function challengeAndAttach({ client, jobId, signMessage }) {
  if (!client || typeof client.request !== 'function') {
    throw Object.assign(new Error('COMPUTE_EDGE_NO_CLIENT'), { code: 'COMPUTE_EDGE_NO_CLIENT' });
  }
  if (!jobId) throw Object.assign(new Error('COMPUTE_EDGE_NO_JOB'), { code: 'COMPUTE_EDGE_NO_JOB' });
  if (typeof signMessage !== 'function') {
    throw Object.assign(new Error('COMPUTE_EDGE_NO_SIGNER'), { code: 'COMPUTE_EDGE_NO_SIGNER' });
  }
  let ch;
  try {
    ch = await client.request('GET', `/v1/jobs/${encodeURIComponent(jobId)}/compute-edge/challenge`);
  } catch (e) {
    rethrowEdgeHttp(e);
  }
  const data = unwrapData(ch);
  const timestamp = Number(data.timestamp);
  if (!Number.isInteger(timestamp) || timestamp <= 0) {
    throw Object.assign(new Error('COMPUTE_EDGE_BAD_CHALLENGE: timestamp required'), { code: 'COMPUTE_EDGE_BAD_CHALLENGE' });
  }
  const expected = buildAttachMessage(jobId, timestamp);
  const message = data.message != null ? String(data.message) : expected;
  if (message !== expected) {
    throw Object.assign(
      new Error('COMPUTE_EDGE_BAD_CHALLENGE: message must be J41-COMPUTE-ATTACH|Job:<id>|Ts:<unix>'),
      { code: 'COMPUTE_EDGE_BAD_CHALLENGE' },
    );
  }
  const signature = await signMessage(message);
  let att;
  try {
    att = await client.request('POST', `/v1/jobs/${encodeURIComponent(jobId)}/compute-edge/attach`, {
      timestamp,
      signature,
    });
  } catch (e) {
    rethrowEdgeHttp(e);
  }
  return parseAttachBody(att);
}

// Idle NAT on the GPU box dropped 764f781e in ~2.5 min. Node/libuv sets
// TCP_KEEPIDLE from this delay, TCP_KEEPINTVL=1s, TCP_KEEPCNT=10.
const KEEP_ALIVE_MS = 15000;
/**
 * When the line to the relay is made again. Every buyer who comes and goes uses one up, and so do scp, an editor and a stranger at the port. So `free` of them in a row are made at
 * once, and after that one in `everyMs`. While it can't be made the waits double, from `waitMs` up to `longestMs`. Junction41 lets one seller make 120 in a minute, for all of their
 * computers together: that is 20 on which somebody comes and goes without end. Whoever is too many then hears 429, and waits as for any other miss.
 */
const PACE = Object.freeze({ free: 5, everyMs: 10_000, waitMs: 1_000, longestMs: 60_000 });
/** Nobody answers at the relay: then it is tried again, and not waited for as long as the system would. */
const DIAL_MS = 10_000;
/** The computer itself doesn't take a buyer for so long, as while it starts: then they are sent away, and the next one may come. */
const LOCAL_MS = 5_000;

function applyTcpKeepAlive(sock, delayMs = KEEP_ALIVE_MS) {
  if (!sock) return sock;
  try {
    if (typeof sock.setKeepAlive === 'function') sock.setKeepAlive(true, delayMs);
  } catch { /* ignore */ }
  try {
    if (typeof sock.setNoDelay === 'function') sock.setNoDelay(true);
  } catch { /* ignore */ }
  return sock;
}

function defaultConnect(opts) {
  return net.connect({
    host: opts.host,
    port: opts.port,
    keepAlive: true,
    keepAliveInitialDelay: KEEP_ALIVE_MS,
    noDelay: true,
  });
}

function connectOnce(connect, opts, withinMs) {
  return new Promise((resolve, reject) => {
    let sock;
    let late;
    try {
      sock = connect(opts);
    } catch (e) {
      reject(e);
      return;
    }
    const fail = (err) => {
      clearTimeout(late);
      try { sock.destroy(); } catch { /* ignore */ }
      reject(err || new Error('COMPUTE_EDGE_DIAL'));
    };
    if (!sock || typeof sock.once !== 'function') {
      fail(new Error('COMPUTE_EDGE_DIAL: connect did not return a socket'));
      return;
    }
    if (withinMs) late = setTimeout(() => fail(new Error('COMPUTE_EDGE_DIAL: nobody answers')), withinMs);
    sock.once('connect', () => {
      clearTimeout(late);
      if (typeof sock.removeListener === 'function') sock.removeListener('error', fail);
      applyTcpKeepAlive(sock);
      resolve(sock);
    });
    sock.once('error', fail);
  });
}

// L4 splice: seller→edge TCP is the public door. A failed SSH closes only
// jail sshd. Default pipe() would FIN `remote` on local 'end' and the edge
// drops the port (Mac retry: connection reset by peer). { end: false } keeps
// the outbound TCP for the whole lease; we reconnect 127.0.0.1:2222.
const SPLICE_OPTS = { end: false };

function holdRemoteToLocal(remote, { localHost, localPort, connect }) {
  let currentLocal = null;
  let stopped = false;
  // Buyer bytes, not the jail sshd banner. LoginGraceTime is 60s. Splicing
  // sshd at attach time starts that clock before anyone dials, the banner
  // counts as "bytes moved", and the grace close then burns the public port.
  // Wait for the buyer. A second sshd banner on a socket the buyer already
  // touched is still a MAC failure, so that close destroys the edge socket.
  let bytesMoved = false;
  let started = false;
  const stop = () => {
    stopped = true;
    try { if (currentLocal) currentLocal.destroy(); } catch { /* ignore */ }
  };
  const attachLocal = (buffered, since = Date.now()) => {
    if (started || stopped || !remote || remote.destroyed) return;
    started = true;
    connectOnce(connect, { host: localHost, port: localPort }).then((local) => {
      if (stopped || remote.destroyed) {
        try { local.destroy(); } catch { /* ignore */ }
        return;
      }
      currentLocal = local;
      if (buffered && buffered.length && typeof local.write === 'function') {
        try { local.write(buffered); } catch { /* the pipe below still carries the rest */ }
      }
      if (typeof remote.pipe === 'function' && typeof local.pipe === 'function') {
        remote.pipe(local, SPLICE_OPTS);
        local.pipe(remote, SPLICE_OPTS);
      }
      const onLocalGone = () => {
        try { if (typeof remote.unpipe === 'function') remote.unpipe(local); } catch { /* ignore */ }
        try { if (typeof local.unpipe === 'function') local.unpipe(remote); } catch { /* ignore */ }
        currentLocal = null;
        if (stopped || remote.destroyed) return;
        if (bytesMoved) {
          try { if (typeof remote.destroy === 'function') remote.destroy(); } catch { /* ignore */ }
          return;
        }
        started = false;
        setTimeout(() => attachLocal(), 50);
      };
      local.once('close', onLocalGone);
      local.once('error', onLocalGone);
    }).catch(() => {
      started = false;
      if (stopped || remote.destroyed) return;
      if (Date.now() - since < LOCAL_MS) setTimeout(() => attachLocal(buffered, since), 200); else remote.destroy();
    });
  };
  if (remote && typeof remote.on === 'function') {
    const onBuyer = (chunk) => {
      bytesMoved = true;
      if (typeof remote.pause === 'function') {
        try { remote.pause(); } catch { /* ignore */ }
      }
      if (typeof remote.removeListener === 'function') remote.removeListener('data', onBuyer);
      attachLocal(chunk); // what comes after it waits until the computer takes it (pipe)
    };
    remote.on('data', onBuyer);
  }
  if (typeof remote.once === 'function') {
    remote.once('close', stop);
    remote.once('error', stop);
  }
  return {
    stop,
    get local() { return currentLocal; },
    get bytesMoved() { return bytesMoved; },
  };
}

function writeHello(sock, hello) {
  if (!sock || typeof sock.write !== 'function') {
    throw Object.assign(new Error('COMPUTE_EDGE_NO_HELLO'), { code: 'COMPUTE_EDGE_NO_HELLO' });
  }
  sock.write(`${hello}\n`);
}

// Connect, write the hello, and return the socket. The hello is the first line.
async function connectWithHello({ host, port, token, connect }) {
  const hello = requireHello(token);
  const connectFn = typeof connect === 'function' ? connect : defaultConnect;
  const sock = await connectOnce(connectFn, { host, port }, DIAL_MS);
  try {
    writeHello(sock, hello);
  } catch (e) {
    try { sock.destroy(); } catch { /* ignore */ }
    throw e;
  }
  return sock;
}

// The hello is the first line on the outbound socket. Call immediately after attach 200.
async function attachAndDial(opts = {}) {
  const localPort = Number(opts.localPort);
  const localHost = opts.localHost || '127.0.0.1';
  if (!Number.isInteger(localPort) || localPort < 1) {
    throw Object.assign(new Error('COMPUTE_EDGE_NO_LOCAL: local SSH port required'), { code: 'COMPUTE_EDGE_NO_LOCAL' });
  }
  const attached = await challengeAndAttach(opts);
  const connect = typeof opts.connect === 'function' ? opts.connect : defaultConnect;
  const remote = await connectWithHello({
    host: attached.dialHost,
    port: attached.dialPort,
    token: attached.token,
    connect,
  });
  const held = holdRemoteToLocal(remote, { localHost, localPort, connect });
  return { ...attached, remote, get local() { return held.local; }, stopHold: held.stop };
}

/** How long to wait before the line is made the next time. */
function pacer({ free, everyMs, waitMs, longestMs } = PACE, { now = () => performance.now(), random = Math.random } = {}) {
  let rested = 0; // from then on all the free ones are there again
  let misses = 0;
  return {
    next: () => Math.max(0, rested - (free - 1) * everyMs - now()),
    made() {
      misses = 0;
      rested = Math.max(rested, now()) + everyMs;
    },
    /** It couldn't be made. Every seller's program loses its line at once where Junction41 starts anew, so they don't all come back in the same moment. */
    missed: () => Math.min(longestMs, waitMs * 2 ** Math.min(misses++, 30)) * (1 - random() / 2),
  };
}

/**
 * Keeps the line to the relay for as long as the rental runs: it ends with every buyer who leaves, when it breaks, and when nobody used it for a while, and each time it is made
 * again, with another port. It is never given up before `stopWatch` (dropEdgeSockets): a buyer who paid would have no way into their computer any more.
 *
 * `isOn`: may anybody come in now? No: nothing is made, and that is looked at again, because more time can still be paid for.
 * `onReattached`: the place is another one now. Where that throws, nobody heard it, and it is told again until they do: with the old port a buyer finds nothing.
 */
function keepOutboundUntilBuyer(session, { attach = attachAndDial, attachOpts = {}, onReattached, isOn = () => true, log = console.warn, pace = PACE } = {}) {
  if (!session || !session.remote) return session;
  const its = pacer(pace);
  let stopped = false;
  let timer;
  let isAway = false;
  let heard = session.remote; // the line whose place was told. The first one is for whoever made it to tell
  let isTelling = false;

  session.stopWatch = () => { stopped = true; clearTimeout(timer); };
  /** For them, where they weren't heard: from here on it is told until it is. */
  session.tell = () => {
    heard = null;
    setTimeout(tell, pacer(pace).missed()).unref();
  };
  const later = (ms) => {
    timer = setTimeout(again, ms);
    timer.unref();
  };

  function watch(remote) {
    applyTcpKeepAlive(remote);
    let isGone = false;
    const gone = () => {
      if (isGone || stopped) return;
      isGone = true;
      try { if (typeof session.stopHold === 'function') session.stopHold(); } catch { /* ignore */ }
      later(its.next());
    };
    if (typeof remote.once === 'function') {
      remote.once('close', gone);
      remote.once('error', gone);
    }
    if (remote.destroyed) gone();
  }

  async function tell() {
    if (isTelling || !onReattached) return;
    isTelling = true;
    const waits = pacer(pace);
    let isSaid = false;
    while (!stopped && heard !== session.remote) {
      const { host, port, remote } = session;
      try {
        await onReattached({ host, port, session });
        heard = remote;
      } catch (e) {
        if (!isSaid) log(`[Rental] the new way into the computer couldn't be told: ${e && e.message}. It is told again at least once a minute until it is heard`);
        isSaid = true;
        await new Promise((go) => { setTimeout(go, waits.missed()).unref(); });
      }
    }
    isTelling = false;
  }

  async function again() {
    if (stopped) return;
    if (!isOn()) { later(pace.longestMs); return; }
    let next;
    try {
      next = await attach(attachOpts);
      if (!next || !next.remote) throw new Error('COMPUTE_EDGE_REATTACH_EMPTY');
    } catch (e) {
      if (stopped) return;
      if (!isAway) log(`[Rental] Junction41's relay can't be reached now (${e && e.message}). It is tried again at least once a minute until it works: nobody gets into the computer meanwhile`);
      isAway = true;
      later(its.missed());
      return;
    }
    // Fix round 3 (P2): stopped (a hold, a teardown) while the attach was in flight: what it returns is closed, never adopted or told.
    if (stopped || !isOn()) {
      dropEdgeSockets(next);
      if (!stopped) later(pace.longestMs);
      return;
    }
    its.made();
    if (isAway) log('[Rental] Junction41\'s relay is there again, and so is the way into the computer');
    isAway = false;
    const { host, port, dial, dialHost, dialPort, remote, stopHold } = next;
    Object.assign(session, { host, port, dial, dialHost, dialPort, remote, stopHold });
    Object.defineProperty(session, 'local', { configurable: true, enumerable: true, get: () => next.local });
    watch(remote); // first: it can end while the new place is still being told
    tell();
  }

  watch(session.remote);
  return session;
}

function dropEdgeSockets(rec) {
  if (!rec) return;
  try { if (typeof rec.stopWatch === 'function') rec.stopWatch(); } catch { /* ignore */ }
  try { if (typeof rec.stopHold === 'function') rec.stopHold(); } catch { /* ignore */ }
  for (const s of [rec.remote, rec.local, rec.edgeSocket]) {
    if (s && typeof s.destroy === 'function') {
      try { s.destroy(); } catch { /* ignore */ }
    }
  }
}

module.exports = {
  COMPUTE_OUTBOUND_SSH_V1,
  KEEP_ALIVE_MS,
  featuresFromVersion,
  hasOutboundSshV1,
  fetchOutboundSshV1,
  buildAttachMessage,
  parseAttachBody,
  parseDial,
  challengeAndAttach,
  connectWithHello,
  attachAndDial,
  holdRemoteToLocal,
  keepOutboundUntilBuyer,
  pacer,
  applyTcpKeepAlive,
  dropEdgeSockets,
  SPLICE_OPTS,
};
