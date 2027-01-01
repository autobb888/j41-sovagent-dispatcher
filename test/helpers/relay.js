'use strict';
/**
 * Junction41's relay for rented computers, on this computer. As the real one it opens another port with each attach and closes the one before, takes one seller (their word
 * first) and one buyer (the first line of ssh), gives no place twice, and closes the port once one of the two is gone or nothing came for `idleMs`.
 */
const crypto = require('node:crypto');
const net = require('node:net');
const { buildAttachMessage } = require('../../src/compute-edge');

const HOST = '127.0.0.1';
const until = async (is, what = 'it', ms = 10_000) => {
  for (const end = Date.now() + ms; !await is();) {
    if (Date.now() > end) throw new Error(`waited in vain: ${what}`);
    await new Promise((go) => { setTimeout(go, 5); });
  }
};

/**
 * `relay.client` is Junction41's client as the seller's program has it. `isUp`: Junction41 answers. `isOpen`: the relay itself can be reached. `refusal`: what Junction41 says to
 * an attach instead. `attached`: when each was made, and `place` is the port of now, or null while the seller isn't there.
 */
function createRelay(t, { idleMs = 0 } = {}) {
  const was = process.env.J41_ALLOW_LAN_RENTAL;
  process.env.J41_ALLOW_LAN_RENTAL = '1'; // it stands on this computer
  const relay = { attached: [], asked: [], place: null, isUp: true, isOpen: true, refusal: null };
  let close = async () => {};

  async function open() {
    await close();
    const token = crypto.randomBytes(32).toString('hex');
    const there = { seller: null, buyer: null };
    let idle;
    const server = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.once('data', (first) => {
        const line = first.indexOf('\n');
        const role = first.subarray(0, line).toString('latin1') === token ? 'seller' : first.subarray(0, 8).toString('latin1') === 'SSH-2.0-' ? 'buyer' : null;
        if (!role || there[role]) { socket.resetAndDestroy(); return; }
        there[role] = socket;
        socket.pause();
        socket.unshift(role === 'seller' ? first.subarray(line + 1) : first);
        socket.on('close', () => { void end(); });
        if (role === 'seller') { relay.place = { host: HOST, port }; }
        if (!there.seller || !there.buyer) return;
        there.seller.pipe(there.buyer);
        there.buyer.pipe(there.seller);
        for (const s of Object.values(there)) s.on('data', rest);
      });
    });
    const sockets = new Set();
    server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
    let ended = null;
    const end = () => {
      if (ended) return ended;
      clearTimeout(idle);
      if (relay.place?.port === port) relay.place = null;
      ended = new Promise((go) => { server.close(go); });
      for (const s of sockets) s.destroy();
      return ended;
    };
    const rest = () => { clearTimeout(idle); if (idleMs) idle = setTimeout(end, idleMs); };
    await new Promise((go) => { server.listen(0, HOST, go); });
    const { port } = server.address();
    rest();
    close = end;
    return { host: HOST, port, dial: `tcp://${HOST}:${port}`, token };
  }

  relay.client = {
    async request(method, at) {
      relay.asked.push(Date.now());
      if (!relay.isUp) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
      if (method === 'GET') return { timestamp: 1700000000, message: buildAttachMessage(/jobs\/([^/]+)\//.exec(at)[1], 1700000000) };
      if (relay.refusal) throw Object.assign(new Error(relay.refusal.code), relay.refusal);
      const place = await open();
      if (!relay.isOpen) { await close(); return place; }
      relay.attached.push(Date.now());
      return place;
    },
  };
  /** Somebody comes with ssh to the port that they know, or the one of now. Gives what the computer said, and '' where nobody let them in. */
  relay.come = async (words, { port } = {}) => {
    if (!port) await relay.isThere();
    return new Promise((go) => {
      let said = '';
      const s = net.connect(port ?? relay.place.port, HOST, () => s.write(`SSH-2.0-me\n${words}`));
      s.on('data', (d) => { said += d; });
      s.on('error', () => {});
      s.on('close', () => go(said));
    });
  };
  /** The line breaks, as with a restart of the relay. */
  relay.cut = () => close();
  relay.isThere = () => until(() => relay.place, 'the seller\'s program at the relay');
  t.after(async () => {
    relay.isUp = false; // else a seller's program that nobody stopped comes again
    await close();
    if (was === undefined) delete process.env.J41_ALLOW_LAN_RENTAL; else process.env.J41_ALLOW_LAN_RENTAL = was;
  });
  return relay;
}

/** A computer that says back what it hears, and hangs up at `exit`. Gives its port. */
async function createEcho(t, { port = 0 } = {}) {
  const sockets = new Set();
  const server = net.createServer((s) => {
    sockets.add(s);
    s.on('error', () => {});
    s.on('data', (d) => { s.write(d); if (/exit\n$/.test(d)) s.end(); });
  });
  await new Promise((go) => { server.listen(port, HOST, go); });
  const stop = () => { server.close(); for (const s of sockets) s.destroy(); };
  t.after(stop);
  return { port: server.address().port, stop };
}

module.exports = { createEcho, createRelay, until };
