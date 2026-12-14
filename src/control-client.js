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

module.exports = { controlCall };
