'use strict';
/** The proxy's road out: which address it takes, how long it waits, and that a container can't end the dispatcher. */
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { EgressProxyHost, isolatedGatewayIp } = require('../src/egress-proxy.js');

const TOKEN = 'a'.repeat(64);
async function proxyWith(t, options, host = 'model.example') {
  const proxy = new EgressProxyHost({ host: '127.0.0.1', port: 0, ...options });
  await proxy.start();
  t.after(() => { sockets.splice(0).forEach((s) => s.destroy()); return proxy.stop(); });
  const upstreamPort = options.upstreamPort || 443;
  proxy.register(TOKEN, new Set([`${host}:${upstreamPort}`]));
  const ask = () => new Promise((resolve, reject) => {
    const s = net.connect(proxy.port, '127.0.0.1', () => s.write(`CONNECT ${host}:${upstreamPort} HTTP/1.1\r\nHost: ${host}\r\nProxy-Authorization: Bearer ${TOKEN}\r\n\r\n`));
    s.once('data', (d) => { resolve(String(d).split('\r\n')[0]); s.destroy(); });
    s.once('error', reject);
  });
  return { proxy, ask };
}
const sockets = [];
/** Stands in for net.connect: which addresses were tried, and which of them answer. */
const roads = (answers) => {
  const tried = [];
  return { tried, connect: (port, address) => {
    tried.push(address);
    const s = new net.Socket();
    sockets.push(s);
    if (answers[address] === 'open') setImmediate(() => s.emit('connect'));
    if (answers[address] === 'refused') setImmediate(() => s.destroy(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })));
    return s;
  } };
};
const SIX = { address: '2606:4700::1', family: 6 };
const FOUR = { address: '93.184.216.34', family: 4 };

test('an IPv4 address is taken before an IPv6 one, whatever the order of the answer', async (t) => {
  const { tried, connect } = roads({ [FOUR.address]: 'open' });
  const { ask } = await proxyWith(t, { resolve: async () => [SIX, FOUR], connect });
  assert.match(await ask(), / 200 /);
  assert.deepEqual(tried, [FOUR.address]);
});

test('an address that refuses or says nothing makes room for the next one, and at the end it is a 502', async (t) => {
  const silent = { address: '93.184.216.35', family: 4 };
  const a = roads({ [FOUR.address]: 'refused', [SIX.address]: 'open' });
  const one = await proxyWith(t, { resolve: async () => [silent, FOUR, SIX], connect: a.connect, connectMs: 50 });
  assert.match(await one.ask(), / 200 /);
  assert.deepEqual(a.tried, [silent.address, FOUR.address, SIX.address]);
  const b = roads({});
  const two = await proxyWith(t, { resolve: async () => [silent], connect: b.connect, connectMs: 50 });
  assert.match(await two.ask(), / 502 /);
});

test('one private address among them is enough to refuse', async (t) => {
  const { tried, connect } = roads({ [FOUR.address]: 'open' });
  const { ask } = await proxyWith(t, { resolve: async () => [FOUR, { address: '169.254.169.254', family: 4 }], connect });
  assert.match(await ask(), / 502 /);
  assert.deepEqual(tried, []);
});

test('a container that hangs up during the lookup does not end the dispatcher', async (t) => {
  let answer;
  const uncaught = [];
  const note = (e) => uncaught.push(e.code);
  process.on('uncaughtException', note);
  t.after(() => process.off('uncaughtException', note));
  const { tried, connect } = roads({ [FOUR.address]: 'open' });
  const { proxy, ask } = await proxyWith(t, { resolve: () => new Promise((r) => { answer = r; }), connect });
  await new Promise((resolve) => {
    const s = net.connect(proxy.port, '127.0.0.1', () => s.write(`CONNECT model.example:443 HTTP/1.1\r\nHost: x\r\nProxy-Authorization: Bearer ${TOKEN}\r\n\r\n`));
    const wait = setInterval(() => { if (answer) { clearInterval(wait); s.resetAndDestroy(); resolve(); } }, 5);
  });
  await new Promise((r) => setTimeout(r, 50));
  answer([FOUR]);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(uncaught, []);
  assert.deepEqual(tried, [], 'nobody is there any more');
  answer = null;
  const again = ask();
  const wait = setInterval(() => { if (answer) { clearInterval(wait); answer([FOUR]); } }, 5);
  assert.match(await again, / 200 /);
});

test('the gateway of a network with IPv6 too is its IPv4 one', () => {
  assert.equal(isolatedGatewayIp(() => 'fd00::1 172.31.5.1 '), '172.31.5.1');
  assert.equal(isolatedGatewayIp(() => '172.18.0.1 '), '172.18.0.1');
});
