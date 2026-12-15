'use strict';
// node -r: keep the real dispatcher on this machine's loopback. No other address may be dialled; every listener binds
// 127.0.0.1; docker and secure-setup are replaced by inert stubs (no container, no host change).
const net = require('node:net');
const Module = require('node:module');
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guarded(...args) {
  const o = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = o && typeof o === 'object' ? (o.host || (o.path ? 'unix' : '127.0.0.1')) : args[1] || '127.0.0.1';
  if (!['127.0.0.1', '::1', 'localhost'].includes(String(host))) {
    process.stderr.write(`[probe] blocked connect ${host}\n`);
    const e = Object.assign(new Error(`blocked ${host}`), { code: 'ECONNREFUSED' });
    process.nextTick(() => this.destroy(e));
    return this;
  }
  return connect.apply(this, args);
};
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function loop(...args) {
  if (typeof args[0] === 'number') { const cb = args.find((a) => typeof a === 'function'); return listen.call(this, { port: args[0], host: '127.0.0.1' }, cb); }
  if (args[0] && typeof args[0] === 'object' && !args[0].fd && args[0].port !== undefined) args[0] = { ...args[0], host: '127.0.0.1' };
  return listen.apply(this, args);
};
const load = Module._load;
Module._load = function stubbed(name, ...rest) {
  if (name === 'dockerode') return class Docker { constructor() { return new Proxy({}, { get: (_, k) => (k === 'then' ? undefined : async () => { if (/^list/.test(String(k))) return []; throw new Error('probe: no docker'); }) }); } };
  if (name === '@junction41/secure-setup') return { quickCheck: async () => ({ passed: true, score: 10, mode: 'probe', checks: [] }), setup: async () => ({ success: true, score: 10 }) };
  return load.call(this, name, ...rest);
};
