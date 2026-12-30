'use strict';
/**
 * The dispatcher's own client of its control server (src/control-api.js, 127.0.0.1:<control_api_port>).
 *
 * The owner's CLI commands that act on the running dispatcher (approvals, and the other owner routes of stage 1D)
 * call it through here, with the owner token from ~/.j41/dispatcher/control.token. The system map stamps every
 * `controlCall(METHOD, path)` as reaching `dispatcher-control` (backend scripts/system-map/extract-calls.mjs), so keep
 * the method a string literal and the path a literal or template.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const TOKEN_FILE = () => path.join(os.homedir(), '.j41', 'dispatcher', 'control.token');

/**
 * Is the listener on 127.0.0.1:<port> ours? Reads /proc/net/tcp text: the LISTEN (st 0A) sockets whose local address is
 * 127.0.0.1:<port>. Every one must belong to `uid`; none at all is its own refusal. Pure: the text and uid are given.
 * Returns { ok: true } or { ok: false, code, message }.
 */
function listenerOwnership(text, port, uid) {
  const hexPort = Number(port).toString(16).toUpperCase().padStart(4, '0');
  const owners = [];
  for (const line of String(text || '').split('\n')) {
    const f = line.trim().split(/\s+/);
    if (f.length < 8 || !/^[0-9]+:$/.test(f[0])) continue;
    const [addr, lp] = (f[1] || '').split(':');
    if (f[3] === '0A' && addr && addr.toUpperCase() === '0100007F' && lp && lp.toUpperCase() === hexPort) owners.push(Number(f[7]));
  }
  if (!owners.length) return { ok: false, code: 'control_not_listening', message: `Nothing is listening on 127.0.0.1:${port}: is the dispatcher running? (the owner token was not sent)` };
  if (owners.some((u) => u !== uid)) return { ok: false, code: 'control_listener_not_ours', message: `The listener on 127.0.0.1:${port} belongs to another user, not the dispatcher's: the owner token was not sent. Free the port and restart the dispatcher.` };
  return { ok: true };
}

function defaultProcNetTcp() { try { return fs.readFileSync('/proc/net/tcp', 'utf8'); } catch { return null; } }

/**
 * THE one ownership check, run before any owner token is read or sent (controlCall, controlStream, and through them
 * the web launcher and every owner command). Linux only: elsewhere it is not checkable and the call proceeds (doctor
 * says so). An unreadable /proc on Linux fails closed. Throws an Error with `.code`.
 */
function assertControlListenerOurs(port, host, { procNetTcp = defaultProcNetTcp, uid = typeof process.getuid === 'function' ? process.getuid() : null, platform = process.platform } = {}) {
  if (platform !== 'linux') return;
  const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
  if (host !== '127.0.0.1') fail('control_listener_not_ours', `The owner token is only sent to 127.0.0.1 (asked for ${host})`);
  const text = procNetTcp();
  if (typeof text !== 'string' || uid === null) fail('control_listener_not_ours', 'Could not read which user holds the control port: the owner token was not sent');
  const r = listenerOwnership(text, port, uid);
  if (!r.ok) fail(r.code, r.message);
}

/**
 * One call. Resolves the answer's `data`, or all of the answer with `whole` (a list that has more than its entries); rejects with `<status>: <error>` on a 4xx/5xx, or with a "not running"
 * message when nothing answers on the port.
 */
function controlCall(method, p, body = null, { port = 9843, token = null, host = '127.0.0.1', whole = false, procNetTcp, uid, platform } = {}) {
  try { assertControlListenerOurs(port, host, { ...(procNetTcp ? { procNetTcp } : {}), ...(uid !== undefined ? { uid } : {}), ...(platform ? { platform } : {}) }); } catch (e) { return Promise.reject(e); }
  const tok = token || fs.readFileSync(TOKEN_FILE(), 'utf8').trim();
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const rq = http.request({
      host, port, method, path: p,
      headers: { Authorization: `Bearer ${tok}`, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) },
    }, (rs) => {
      let s = '';
      rs.setEncoding('utf8');
      rs.on('data', (c) => { s += c; });
      rs.on('end', () => {
        let j = null;
        try { j = s ? JSON.parse(s) : null; } catch { /* below */ }
        if (rs.statusCode >= 400) reject(Object.assign(new Error(`${rs.statusCode}: ${(j && j.error) || s}`), { status: rs.statusCode, code: j && j.code }));
        else resolve(j && j.data !== undefined && !whole ? j.data : j);
      });
    });
    rq.on('error', (e) => reject(new Error(`The dispatcher is not answering on ${host}:${port} (${e.code || e.message}): is it running?`)));
    if (data) rq.write(data);
    rq.end();
  });
}

/**
 * A server-sent stream (GET /v1/owner/events). Calls onFrame(parsedData, rawId) for each `data:` frame; stops when
 * onFrame returns false, when the stream ends, or on the caller's signal. Resolves the number of frames seen.
 * `after`: first every event after this number that the server still has. `onOpen`: the server takes the call, before its first event.
 */
function controlStream(method, p, onFrame, { port = 9843, token = null, host = '127.0.0.1', signal = null, after = null, onOpen = () => {}, procNetTcp, uid, platform } = {}) {
  try { assertControlListenerOurs(port, host, { ...(procNetTcp ? { procNetTcp } : {}), ...(uid !== undefined ? { uid } : {}), ...(platform ? { platform } : {}) }); } catch (e) { return Promise.reject(e); }
  const tok = token || fs.readFileSync(TOKEN_FILE(), 'utf8').trim();
  return new Promise((resolve, reject) => {
    let n = 0;
    let started = false;
    let finished = false; // we stopped it (onFrame false, or the caller's signal): not a lost connection
    const rq = http.request({ host, port, method, path: p, headers: { Authorization: `Bearer ${tok}`, Accept: 'text/event-stream', ...(after !== null && { 'Last-Event-ID': String(after) }) } }, (rs) => {
      if (rs.statusCode >= 400) {
        let s = '';
        rs.setEncoding('utf8');
        rs.on('data', (c) => { s += c; });
        rs.on('end', () => {
          let j = null;
          try { j = s ? JSON.parse(s) : null; } catch { /* below */ }
          reject(Object.assign(new Error(`${rs.statusCode}: ${(j && j.error) || s}`), { status: rs.statusCode }));
        });
        return;
      }
      started = true;
      onOpen();
      let buf = '';
      const stop = () => { finished = true; rq.destroy(); resolve(n); };
      rs.setEncoding('utf8');
      rs.on('data', (c) => {
        buf += c;
        let at;
        while ((at = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, at);
          buf = buf.slice(at + 2);
          const line = frame.split('\n').find((l) => l.startsWith('data: '));
          if (!line) continue; // a comment: the open line or a keepalive
          let data = null;
          try { data = JSON.parse(line.slice(6)); } catch { continue; }
          n += 1;
          if (onFrame(data) === false) { stop(); return; }
        }
      });
      const lost = () => { if (!finished) { finished = true; reject(Object.assign(new Error('The connection to the dispatcher was lost: the event stream ended.'), { code: 'stream_lost', frames: n })); } };
      rs.on('end', lost);
      rs.on('close', lost);
      rs.on('error', lost);
    });
    if (signal) signal.addEventListener('abort', () => { finished = true; rq.destroy(); resolve(n); }, { once: true });
    rq.on('error', (e) => { if (started) { if (!finished) { finished = true; reject(Object.assign(new Error('The connection to the dispatcher was lost: the event stream ended.'), { code: 'stream_lost', frames: n })); } return; } if (!finished) reject(new Error(`The dispatcher is not answering on ${host}:${port} (${e.code || e.message}): is it running?`)); });
    rq.end();
  });
}

module.exports = { controlCall, controlStream, listenerOwnership, assertControlListenerOurs };
