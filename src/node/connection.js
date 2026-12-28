'use strict';
/**
 * One question to our node. A new connection each time, and before the login goes over it, we look whose program has the port: another user of
 * this computer could open it while the node is down. No error holds the login, what was asked, or a key.
 */
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const { listenerOwnership } = require('../control-client');
const { untrusted } = require('../untrusted');
const refuse = require('./refuse');
const { readLogin } = require('./settings');

const LOADING = -28; // "Loading block index...", and the like
const MOST = 16 * 1024 * 1024;
const PROC = '/proc/net/tcp';
const canCheckOwner = process.platform === 'linux';

/** The node's own words, without what must not be read: keys, and anything that we sent. */
function cleaned(text, params) {
  const sent = [];
  const collect = (v) => { if (v && typeof v === 'object') Object.values(v).forEach(collect); else if (String(v).length > 4) sent.push(String(v)); };
  collect(params);
  let s = String(text ?? '');
  for (const v of sent.sort((a, b) => b.length - a.length)) s = s.replaceAll(v, '…');
  return untrusted(s.replace(/\S{40,}/g, '…'), 200);
}

/** Opens the connection. Nothing is written before the owner of the port is known. */
function connect(port, { uid, deadline }) {
  return new Promise((done, fail) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    const end = (e) => { socket.destroy(); fail(e); };
    socket.setTimeout(Math.max(1, deadline - Date.now()), () => end(refuse('NODE_TIMEOUT', 'The node didn\'t answer in time.', { wasSent: false })));
    socket.once('error', () => end(refuse('NODE_AWAY', 'The node doesn\'t answer.', { wasSent: false })));
    socket.once('connect', () => {
      if (canCheckOwner) {
        let is;
        try { is = listenerOwnership(fs.readFileSync(PROC, 'utf8'), port, uid); } catch { is = { ok: false }; }
        if (!is.ok) return end(refuse('NODE_NOT_OURS', `Port ${port} belongs to another user of this computer, or it can't be said to whom. The login of the node wasn't sent.`, { wasSent: false }));
      }
      socket.setTimeout(0);
      socket.removeAllListeners('error');
      return done(socket);
    });
  });
}

/**
 * ask(method, params, {timeoutMs, maxBytes}): the result, or an error with a code: NODE_AWAY, NODE_NOT_OURS, NODE_LOGIN, NODE_STARTING, NODE_TIMEOUT,
 * NODE_ANSWER, NODE_SAID_NO (with the node's `rpcCode`). `wasSent`: the node may have done it, although we have no answer.
 */
function createConnection({ root, network, uid = process.getuid?.() }) {
  return async function ask(method, params = [], { timeoutMs = 30_000, maxBytes = MOST } = {}) {
    const deadline = Date.now() + timeoutMs;
    const login = readLogin(root, network);
    if (!login) throw refuse('NODE_AWAY', 'The node has no login yet.', { wasSent: false });
    const socket = await connect(login.port, { uid, deadline });
    const body = JSON.stringify({ jsonrpc: '1.0', id: 1, method, params });
    const { status, text } = await new Promise((done, fail) => {
      const end = (code, message) => { socket.destroy(); fail(refuse(code, message, { wasSent: true })); };
      const timer = setTimeout(() => end('NODE_TIMEOUT', `The node didn't answer ${method} within ${Math.round(timeoutMs / 1000)} seconds.`), Math.max(1, deadline - Date.now()));
      const req = http.request({
        createConnection: () => socket, method: 'POST', path: '/', auth: `${login.user}:${login.password}`,
        headers: { host: '127.0.0.1', 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), connection: 'close' },
      }, (res) => {
        const parts = [];
        let size = 0;
        res.on('data', (d) => { size += d.length; if (size > maxBytes) end('NODE_ANSWER', `The node's answer to ${method} is too long.`); else parts.push(d); });
        res.on('end', () => { clearTimeout(timer); socket.destroy(); done({ status: res.statusCode, text: Buffer.concat(parts).toString() }); });
        res.on('error', () => end('NODE_ANSWER', `The connection to the node broke during ${method}.`));
      });
      req.on('error', () => { clearTimeout(timer); end('NODE_ANSWER', `The connection to the node broke during ${method}.`); });
      req.end(body);
    });
    if (status === 401 || status === 403) throw refuse('NODE_LOGIN', 'The node doesn\'t take our login. Start it again: j41-dispatcher node stop, then node start.', { wasSent: false });
    let answer = null;
    try { answer = JSON.parse(text); } catch { /* said below */ }
    if (answer?.error) {
      const { code } = answer.error;
      if (code === LOADING) throw refuse('NODE_STARTING', 'The node is starting.', { wasSent: false });
      // To a key even a part of the node's words could be a part of the key.
      const why = method === 'importprivkey' ? `error ${Number(code)}` : cleaned(answer.error.message, params);
      throw refuse('NODE_SAID_NO', `The node said no to ${method}: ${why}`, { rpcCode: Number.isInteger(code) ? code : null, wasSent: true });
    }
    if (!answer || typeof answer !== 'object' || Array.isArray(answer) || answer.result === undefined) throw refuse('NODE_ANSWER', `The node's answer to ${method} can't be read.`, { wasSent: true });
    return answer.result;
  };
}

module.exports = { createConnection, canCheckOwner };
