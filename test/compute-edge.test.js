'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  COMPUTE_OUTBOUND_SSH_V1,
  KEEP_ALIVE_MS,
  hasOutboundSshV1,
  fetchOutboundSshV1,
  buildAttachMessage,
  parseAttachBody,
  challengeAndAttach,
  connectWithHello,
  attachAndDial,
  holdRemoteToLocal,
  keepOutboundUntilBuyer,
} = require('../src/compute-edge');

const HELLO = 'a'.repeat(64);

function prefixOf(writes) {
  return Buffer.concat(writes.map((chunk) => Buffer.from(chunk))).subarray(0, HELLO.length + 1).toString();
}

test('hasOutboundSshV1 is only the live token', () => {
  assert.equal(hasOutboundSshV1({ features: [COMPUTE_OUTBOUND_SSH_V1] }), true);
  assert.equal(hasOutboundSshV1({ features: ['rental.public-host-v1'] }), false);
  assert.equal(hasOutboundSshV1({}), false);
  assert.equal(hasOutboundSshV1(null), false);
});

test('fetchOutboundSshV1 is GET /v1/version, fail-closed', async () => {
  const calls = [];
  assert.equal(await fetchOutboundSshV1({
    client: {
      async request(method, p) {
        calls.push({ method, p });
        return { features: [COMPUTE_OUTBOUND_SSH_V1] };
      },
    },
  }), true);
  assert.deepEqual(calls, [{ method: 'GET', p: '/v1/version' }]);
  assert.equal(await fetchOutboundSshV1({
    client: { async request() { return { features: ['rental.public-host-v1'] }; } },
  }), false);
  assert.equal(await fetchOutboundSshV1({
    client: { async request() { throw new Error('network'); } },
  }), false);
  assert.equal(await fetchOutboundSshV1({}), false);
});

test('buildAttachMessage matches backend A–C', () => {
  assert.equal(buildAttachMessage('job-1', 1700000000), 'J41-COMPUTE-ATTACH|Job:job-1|Ts:1700000000');
});

test('parseAttachBody requires public host and job-scoped port; same-socket dial', () => {
  const a = parseAttachBody({
    host: 'gpu.junction41.io',
    port: 40123,
    dial: 'tcp://gpu.junction41.io:40123',
    token: HELLO,
  });
  assert.equal(a.host, 'gpu.junction41.io');
  assert.equal(a.port, 40123);
  assert.equal(a.dialHost, 'gpu.junction41.io');
  assert.equal(a.dialPort, 40123);
  assert.equal(a.token, HELLO);
  assert.throws(() => parseAttachBody({ host: '192.168.1.50', port: 40123, token: HELLO }), /RENTAL_LAN_HOST/);
  assert.throws(() => parseAttachBody({ host: 'gpu.junction41.io', token: HELLO }), /COMPUTE_EDGE_BAD_ATTACH/);
});

test('challengeAndAttach signs the challenge and POSTs attach', async () => {
  const calls = [];
  const client = {
    async request(method, path, body) {
      calls.push({ method, path, body });
      if (method === 'GET') return { message: 'J41-COMPUTE-ATTACH|Job:job-1|Ts:1700000000', timestamp: 1700000000 };
      return { host: 'gpu.junction41.io', port: 40123, dial: 'tcp://gpu.junction41.io:40123', token: HELLO };
    },
  };
  const signed = [];
  const out = await challengeAndAttach({
    client,
    jobId: 'job-1',
    signMessage: async (m) => { signed.push(m); return 'sig'; },
  });
  assert.deepEqual(signed, ['J41-COMPUTE-ATTACH|Job:job-1|Ts:1700000000']);
  assert.equal(calls[1].body.signature, 'sig');
  assert.equal(calls[1].body.timestamp, 1700000000);
  assert.equal(out.port, 40123);
  assert.equal(out.token, HELLO);
});

test('challengeAndAttach maps 402 to COMPUTE_EDGE_UNPAID', async () => {
  const client = {
    async request() {
      const e = new Error('Payment required');
      e.statusCode = 402;
      throw e;
    },
  };
  await assert.rejects(
    () => challengeAndAttach({ client, jobId: 'job-1', signMessage: async () => 's' }),
    /COMPUTE_EDGE_UNPAID/,
  );
});

test('attachAndDial writes the hello as the first bytes on the seller dial', async () => {
  const order = [];
  const writes = [];
  const mkSock = (name) => {
    const sock = {
      name,
      pipe(other) { order.push(`pipe:${name}->${other.name}`); return other; },
      setKeepAlive(on, delay) { sock.keepAlive = { on, delay }; },
      setNoDelay() { sock.noDelay = true; },
      write(chunk) { writes.push(chunk); },
      once(ev, fn) {
        if (ev === 'connect') queueMicrotask(fn);
        return sock;
      },
      destroy() { order.push(`destroy:${name}`); },
    };
    return sock;
  };
  const client = {
    async request(method) {
      order.push(method);
      if (method === 'GET') return { message: 'J41-COMPUTE-ATTACH|Job:job-1|Ts:1', timestamp: 1 };
      return { host: 'gpu.junction41.io', port: 40123, dial: 'tcp://gpu.junction41.io:40123', token: HELLO };
    },
  };
  const connected = [];
  await attachAndDial({
    client,
    jobId: 'job-1',
    signMessage: async () => 'sig',
    localPort: 2222,
    connect: (opts) => {
      connected.push(`${opts.host}:${opts.port}`);
      return mkSock(`${opts.host}:${opts.port}`);
    },
  });
  assert.deepEqual(connected[0], 'gpu.junction41.io:40123');
  assert.equal(connected.includes('127.0.0.1:2222'), false, 'jail sshd waits for the buyer');
  assert.equal(order[0], 'GET');
  assert.equal(order[1], 'POST');
  assert.equal(prefixOf(writes), `${HELLO}\n`);
});

test('attachAndDial does not attach when the local port is missing', async () => {
  let requests = 0;
  const client = {
    async request() {
      requests += 1;
      return {};
    },
  };
  await assert.rejects(
    () => attachAndDial({
      client,
      jobId: 'job-1',
      signMessage: async () => 'sig',
      localPort: 0,
      connect: () => { throw new Error('should not connect'); },
    }),
    (err) => err && err.code === 'COMPUTE_EDGE_NO_LOCAL',
  );
  assert.equal(requests, 0);
});

test('attachAndDial does not connect when the hello is missing', async () => {
  let connects = 0;
  const client = {
    async request(method) {
      if (method === 'GET') return { message: 'J41-COMPUTE-ATTACH|Job:job-1|Ts:1', timestamp: 1 };
      return { host: 'gpu.junction41.io', port: 40123, dial: 'tcp://gpu.junction41.io:40123' };
    },
  };
  await assert.rejects(
    () => attachAndDial({
      client,
      jobId: 'job-1',
      signMessage: async () => 'sig',
      localPort: 2222,
      connect: () => { connects += 1; },
    }),
    (err) => err && err.code === 'COMPUTE_EDGE_NO_HELLO',
  );
  assert.equal(connects, 0);
});

test('connectWithHello writes the same hello prefix', async () => {
  const writes = [];
  const sock = {
    write(chunk) { writes.push(chunk); },
    setKeepAlive() {},
    setNoDelay() {},
    once(ev, fn) {
      if (ev === 'connect') queueMicrotask(fn);
      return sock;
    },
    destroy() {},
  };
  const out = await connectWithHello({
    host: 'gpu.junction41.io',
    port: 40123,
    token: HELLO,
    connect: () => sock,
  });
  assert.equal(out, sock);
  assert.equal(prefixOf(writes), `${HELLO}\n`);
});

test('a relay that doesn\'t answer is given up after ten seconds, so that it is tried again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sock = Object.assign(new (require('node:events'))(), { destroy() { sock.isGone = true; } });
  const dialled = connectWithHello({ host: 'edge.example.com', port: 40001, token: 'ab'.repeat(32), connect: () => sock });
  t.mock.timers.tick(9_999);
  assert.ok(!sock.isGone);
  t.mock.timers.tick(1);
  await assert.rejects(dialled, /COMPUTE_EDGE_DIAL: nobody answers/);
  assert.ok(sock.isGone);
});

test('attachAndDial enables TCP keepalive on the outbound socket', async () => {
  const mkSock = (name) => {
    const sock = {
      name,
      pipe() { return sock; },
      setKeepAlive(on, delay) { sock.keepAlive = { on, delay }; },
      setNoDelay() { sock.noDelay = true; },
      write() {},
      once(ev, fn) {
        if (ev === 'connect') queueMicrotask(fn);
        return sock;
      },
      destroy() {},
    };
    return sock;
  };
  const client = {
    async request(method) {
      if (method === 'GET') return { message: 'J41-COMPUTE-ATTACH|Job:job-1|Ts:1', timestamp: 1 };
      return { host: 'sovcompute.junction41.io', port: 40002, dial: 'tcp://sovcompute.junction41.io:40002', token: HELLO };
    },
  };
  const edge = await attachAndDial({
    client,
    jobId: 'job-1',
    signMessage: async () => 'sig',
    localPort: 2222,
    connect: (opts) => mkSock(`${opts.host}:${opts.port}`),
  });
  assert.deepEqual(edge.remote.keepAlive, { on: true, delay: KEEP_ALIVE_MS });
  assert.equal(edge.remote.noDelay, true);
});

test('local sshd close does not destroy the edge TCP (denied login must not drop the public port)', async () => {
  const destroyed = [];
  const mkSock = (name) => {
    const handlers = {};
    const sock = {
      name,
      destroyed: false,
      pipeOpts: null,
      pipe(_other, opts) { sock.pipeOpts = opts || {}; return sock; },
      unpipe() {},
      write() {},
      on(ev, fn) {
        handlers[ev] = handlers[ev] || [];
        handlers[ev].push(fn);
        return sock;
      },
      once(ev, fn) {
        handlers[ev] = handlers[ev] || [];
        handlers[ev].push(fn);
        if (ev === 'connect') queueMicrotask(fn);
        return sock;
      },
      emit(ev, ...args) { for (const fn of handlers[ev] || []) fn(...args); },
      destroy() { sock.destroyed = true; destroyed.push(name); },
    };
    return sock;
  };
  const client = {
    async request(method) {
      if (method === 'GET') return { message: 'J41-COMPUTE-ATTACH|Job:job-1|Ts:1', timestamp: 1 };
      return { host: 'gpu.junction41.io', port: 40123, dial: 'tcp://gpu.junction41.io:40123', token: HELLO };
    },
  };
  const socks = [];
  const edge = await attachAndDial({
    client,
    jobId: 'job-1',
    signMessage: async () => 'sig',
    localPort: 2222,
    connect: (opts) => {
      const s = mkSock(`${opts.host}:${opts.port}`);
      socks.push(s);
      return s;
    },
  });
  await new Promise((r) => setTimeout(r, 20));
  const localEarly = socks.find((s) => s.name === '127.0.0.1:2222');
  assert.equal(localEarly, undefined, 'sshd must not start until the buyer sends a byte');
  assert.equal(edge.remote.destroyed, false);
  edge.remote.emit('data', Buffer.from('SSH-2.0-client'));
  await new Promise((r) => setTimeout(r, 20));
  const local = socks.find((s) => s.name === '127.0.0.1:2222');
  assert.ok(local);
  assert.equal(local.pipeOpts && local.pipeOpts.end, false);
  local.emit('close');
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(destroyed.includes('gpu.junction41.io:40123'));
});

test('after SSH bytes, jail sshd close destroys the edge socket (no second banner on the same port)', async () => {
  const destroyed = [];
  const mkSock = (name) => {
    const handlers = {};
    const sock = {
      name,
      destroyed: false,
      pipe() { return sock; },
      unpipe() {},
      on(ev, fn) { (handlers[ev] = handlers[ev] || []).push(fn); return sock; },
      once(ev, fn) {
        (handlers[ev] = handlers[ev] || []).push(fn);
        if (ev === 'connect') queueMicrotask(fn);
        return sock;
      },
      emit(ev, ...a) { for (const fn of handlers[ev] || []) fn(...a); },
      destroy() { sock.destroyed = true; destroyed.push(name); },
    };
    return sock;
  };
  const remote = mkSock('edge');
  const locals = [];
  holdRemoteToLocal(remote, {
    localHost: '127.0.0.1',
    localPort: 2222,
    connect: () => { const s = mkSock(`local-${locals.length}`); locals.push(s); return s; },
  });
  await new Promise((r) => setTimeout(r, 20));
  remote.emit('data', Buffer.from('SSH-2.0-OpenSSH'));
  await new Promise((r) => setTimeout(r, 20));
  locals[0].emit('close');
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(destroyed.includes('edge'), 'second sshd banner on a live client is a MAC failure');
  assert.equal(locals.length, 1, 'must not reconnect jail sshd onto the same edge TCP');
});

function mockEdgeSock(name) {
  const handlers = {};
  const sock = {
    name,
    destroyed: false,
    pipe() { return sock; },
    unpipe() {},
    setKeepAlive() {},
    setNoDelay() {},
    on(ev, fn) {
      (handlers[ev] = handlers[ev] || []).push(fn);
      return sock;
    },
    once(ev, fn) {
      (handlers[ev] = handlers[ev] || []).push(fn);
      if (ev === 'connect') queueMicrotask(fn);
      return sock;
    },
    emit(ev, ...a) { for (const fn of handlers[ev] || []) fn(...a); },
    destroy() { sock.destroyed = true; },
  };
  return sock;
}

test('keepOutboundUntilBuyer re-attaches a new port if outbound dies before first SSH', async () => {
  const first = mockEdgeSock('edge-1');
  const second = mockEdgeSock('edge-2');
  const session = { host: 'sovcompute.junction41.io', port: 40002, remote: first, stopHold() {} };
  const reseal = [];
  let attaches = 0;
  keepOutboundUntilBuyer(session, {
    log() {},
    attach: async () => {
      attaches += 1;
      return { host: 'sovcompute.junction41.io', port: 40003, remote: second, stopHold() {} };
    },
    onReattached: async ({ host, port }) => { reseal.push({ host, port }); },
  });
  first.emit('close');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(attaches, 1);
  assert.deepEqual(reseal, [{ host: 'sovcompute.junction41.io', port: 40003 }]);
  assert.equal(session.port, 40003);
  assert.equal(session.remote, second);
});

test('keepOutboundUntilBuyer retries a failed re-attach and still arms after a secret POST throw', async () => {
  const first = mockEdgeSock('edge-1');
  const second = mockEdgeSock('edge-2');
  const third = mockEdgeSock('edge-3');
  const session = { host: 'sovcompute.junction41.io', port: 1, remote: first, stopHold() {} };
  let attaches = 0;
  keepOutboundUntilBuyer(session, {
    pace: { free: 5, everyMs: 10, waitMs: 20, longestMs: 20 },
    log() {},
    attach: async () => {
      attaches += 1;
      if (attaches === 1) throw new Error('edge down');
      const remote = attaches === 2 ? second : third;
      return { host: 'sovcompute.junction41.io', port: 40010 + attaches, remote, stopHold() {} };
    },
    onReattached: async () => { throw new Error('rental-secret post failed'); },
  });
  first.emit('close');
  await new Promise((r) => setTimeout(r, 450));
  assert.equal(attaches, 2, 'a thrown attach is tried again');
  assert.equal(session.remote, second, 'the new socket is installed even when rental-secret throws');
  second.emit('close');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(attaches, 3, 'the socket is still watched after the secret POST failed');
  assert.equal(session.remote, third);
});

test('the new place is told until somebody hears it: the one of now, said once in the log, and nothing once the rental is over', async () => {
  const lines = ['edge-1', 'edge-2', 'edge-3'].map((name) => mockEdgeSock(name));
  const session = { host: 'sovcompute.junction41.io', port: 1, remote: lines[0], stopHold() {} };
  const told = [];
  const logged = [];
  let isDeaf = true;
  let attaches = 0;
  keepOutboundUntilBuyer(session, {
    pace: { free: 5, everyMs: 10, waitMs: 20, longestMs: 20 },
    log: (line) => logged.push(line),
    attach: async () => ({ host: 'sovcompute.junction41.io', port: 40010 + ++attaches, remote: lines[attaches], stopHold() {} }),
    onReattached: async ({ port }) => { told.push(port); if (isDeaf) throw Object.assign(new Error('too many questions'), { statusCode: 429 }); },
  });
  const until = async (is) => { for (let i = 0; i < 200 && !is(); i++) await new Promise((r) => setTimeout(r, 5)); assert.ok(is(), told.join()); };
  lines[0].emit('close');
  await until(() => told.length >= 3);
  lines[1].emit('close'); // another buyer came and went, meanwhile
  await until(() => told.at(-1) === 40012);
  isDeaf = false;
  const before = told.length;
  await until(() => told.length > before);
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual([told.slice(before), new Set(told.slice(0, 3))], [[40012], new Set([40011])], 'heard: not said again');
  assert.equal(logged.filter((line) => /couldn't be told/.test(line)).length, 1, logged.join('\n'));

  isDeaf = true;
  session.tell(); // whoever told it first, and wasn't heard
  session.tell();
  await until(() => told.length >= before + 3);
  session.stopWatch();
  await new Promise((r) => setTimeout(r, 30));
  const last = told.length;
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(told.length, last, 'the rental is over');
});

test('keepOutboundUntilBuyer re-attaches even after a failed SSH (buyer bytes then close)', async () => {
  const first = mockEdgeSock('edge-1');
  const second = mockEdgeSock('edge-2');
  const session = { host: 'sovcompute.junction41.io', port: 40000, remote: first, stopHold() {} };
  const reseal = [];
  keepOutboundUntilBuyer(session, {
    log() {},
    attach: async () => ({ host: 'sovcompute.junction41.io', port: 40001, remote: second, stopHold() {} }),
    onReattached: async ({ port }) => { reseal.push(port); },
  });
  first.emit('data', Buffer.from('SSH-2.0'));
  first.emit('close');
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(reseal, [40001]);
  assert.equal(session.port, 40001);
});

// Fix round 3, P2: stopping the watch (a hold, a teardown: dropEdgeSockets) while a re-attach is
// in flight must not leak the session that attach returns afterwards: it is closed, not adopted,
// and nothing is re-posted.
test('keepOutboundUntilBuyer: a re-attach that resolves after the watch was stopped is closed (sockets destroyed, hold stopped), not adopted or re-posted', async () => {
  const { dropEdgeSockets } = require('../src/compute-edge');
  const first = mockEdgeSock('edge-1');
  const late = mockEdgeSock('edge-late');
  const lateLocal = mockEdgeSock('local-late');
  let lateHoldStopped = 0;
  let finishAttach;
  const session = { host: 'sovcompute.junction41.io', port: 40000, remote: first, stopHold() {} };
  const reseal = [];
  keepOutboundUntilBuyer(session, {
    log() {},
    attach: () => new Promise((r) => { finishAttach = r; }),
    onReattached: async ({ port }) => { reseal.push(port); },
  });
  first.emit('close');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(typeof finishAttach, 'function', 'the re-attach is in flight');
  dropEdgeSockets(session); // a hold or a teardown, meanwhile
  finishAttach({ host: 'sovcompute.junction41.io', port: 40099, remote: late, local: lateLocal, stopHold() { lateHoldStopped += 1; } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(late.destroyed, true, 'the late remote socket is closed');
  assert.equal(lateLocal.destroyed, true, 'and its local socket');
  assert.equal(lateHoldStopped, 1, 'and its hold stopped');
  assert.equal(session.port, 40000, 'not adopted');
  assert.equal(session.remote, first);
  assert.deepEqual(reseal, [], 'nothing re-posted');
});

