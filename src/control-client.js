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
 * One call. Resolves the answer's `data`; rejects with `<status>: <error>` on a 4xx/5xx, or with a "not running"
 * message when nothing answers on the port.
 */
function controlCall(method, p, body = null, { port = 9843, token = null, host = '127.0.0.1' } = {}) {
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
        else resolve(j && j.data !== undefined ? j.data : j);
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
 */
function controlStream(method, p, onFrame, { port = 9843, token = null, host = '127.0.0.1', signal = null } = {}) {
  const tok = token || fs.readFileSync(TOKEN_FILE(), 'utf8').trim();
  return new Promise((resolve, reject) => {
    let n = 0;
    let started = false;
    let finished = false; // we stopped it (onFrame false, or the caller's signal): not a lost connection
    const rq = http.request({ host, port, method, path: p, headers: { Authorization: `Bearer ${tok}`, Accept: 'text/event-stream' } }, (rs) => {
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

module.exports = { controlCall, controlStream };
