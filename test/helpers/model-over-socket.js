'use strict';
/** Loaded before a worker in a container without a network (NODE_OPTIONS): what it asks its model goes through a socket in a folder of the test. */
const http = require('node:http');
globalThis.fetch = (url, { method = 'GET', headers = {}, body } = {}) => new Promise((go, no) => {
  const { pathname } = new URL(url);
  const req = http.request({ socketPath: '/test/model.sock', path: pathname, method, headers: { ...headers } }, async (res) => {
    let text = '';
    for await (const c of res) text += c;
    go(new Response(text, { status: res.statusCode, headers: { 'content-type': 'application/json' } }));
  });
  req.on('error', no);
  req.end(body);
});
