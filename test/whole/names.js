'use strict';
/**
 * https://<name>.rig.test, as a tunnel or a web server in front does it: it ends the TLS, and hands everything on with the name that was asked for.
 * What a browser puts beside each other (a seller's website, Junction41's frame in it, and the seller's chat in that) has a name of its own each,
 * and Junction41 takes no other address of a website than https without a port.
 *
 *   names.lead('amy', 8123)                     https://amy.rig.test is what runs at this port
 *   names.lead('shop', (req, res) => …)         or an answer of the test's own
 *   names.lead('embed', 8123, { change })       change(path, text) → what a browser gets in place of a text
 *
 * preload.js leads port 443 of the rig's programs here, with the certificate as one that they trust, and browser.js that of its browser.
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');

const HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-length']);
const without = (headers) => Object.fromEntries(Object.entries(headers).filter(([k]) => !HOP.has(k)));

async function createNames({ port, dir }) {
  const [key, cert] = ['names.key', 'names.pem'].map((f) => path.join(dir, f));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '3650', '-subj', '/CN=rig.test', '-addext', 'subjectAltName=DNS:*.rig.test', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  const leads = new Map();

  const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
    const { to, change } = leads.get((req.headers.host ?? '').replace(/\.rig\.test(:\d+)?$/, '')) ?? {};
    if (to === undefined) { res.writeHead(502).end(); return; }
    if (typeof to === 'function') { to(req, res); return; }
    const headers = { ...req.headers, 'x-forwarded-proto': 'https', ...(change && { 'accept-encoding': 'identity' }) };
    const ask = http.request({ host: '127.0.0.1', port: to, method: req.method, path: req.url, headers }, async (got) => {
      got.on('error', () => res.destroy());
      if (!change) { res.writeHead(got.statusCode, without(got.headers)); got.pipe(res); return; }
      const parts = [];
      try { for await (const c of got) parts.push(c); } catch { return; }
      const body = Buffer.concat(parts);
      const other = change(req.url.split('?')[0], body.toString('utf8'));
      res.writeHead(got.statusCode, without(got.headers));
      res.end(other ?? body);
    });
    ask.on('error', () => { if (res.headersSent) res.destroy(); else res.writeHead(502).end(); }); // nothing runs there: as a tunnel says it
    req.pipe(ask);
  });
  // A chat stays on its line: what comes from one side goes to the other as it is.
  server.on('upgrade', (req, socket, head) => {
    const { to } = leads.get((req.headers.host ?? '').replace(/\.rig\.test(:\d+)?$/, '')) ?? {};
    if (typeof to !== 'number') { socket.destroy(); return; }
    const line = net.connect(to, '127.0.0.1', () => {
      line.write(`${req.method} ${req.url} HTTP/1.1\r\n${Object.entries({ ...req.headers, 'x-forwarded-proto': 'https' }).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`);
      line.write(head);
      socket.pipe(line).pipe(socket);
    });
    for (const one of [socket, line]) { one.on('error', () => {}); one.on('close', () => { socket.destroy(); line.destroy(); }); }
  });
  await new Promise((r) => { server.listen(port, '127.0.0.1', r); });
  return {
    port, cert, of: (name) => `https://${name}.rig.test`,
    lead: (name, to, { change } = {}) => { leads.set(name, { to, change }); return `https://${name}.rig.test`; },
    close: () => { server.closeAllConnections(); server.close(); },
  };
}

module.exports = { createNames };
