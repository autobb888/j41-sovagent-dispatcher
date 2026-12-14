'use strict';
// A seller process for the kill -9 test (Stage 1C Task 8, review focus 2): the contract store over a directory, the serve
// engine with a fixed answer, and an HTTP server. It prints its port, then serves until it is killed.
const http = require('node:http');
const { createContractStore } = require('../../src/access-contract-store');
const { createServeEngine } = require('../../src/access-contract-serve');
const { plainKeystore, SELLER } = require('./seller-world');

const dir = process.argv[2];
const store = createContractStore(dir, { keystore: plainKeystore });
store.start();
const engine = createServeEngine({
  seller: SELLER, store, log: () => {},
  client: { postContractCheckpoint: async () => ({}), postContractStatement: async () => ({}) },
  upstreamConfig: () => ({ endpointUrl: 'https://model.example/v1' }),
  upstream: async () => ({ status: 200, headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'hello there' } }] })) }),
});
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => { engine.serve(req.url.slice(1), body, res); });
});
server.listen(0, '127.0.0.1', () => process.stdout.write(`PORT ${server.address().port}\n`));
