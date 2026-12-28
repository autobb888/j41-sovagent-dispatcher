'use strict';
/** The text of a program that behaves like verusd as far as src/node looks: its version, its settings, its login, a few answers, a clean end.
 * `wallet`: the address of a wallet (node-wallet.js), which answers before it does. */
const fake = (version, { crash = false, wallet = null } = {}) => `#!${process.execPath}
const fs = require('fs'), http = require('http'), path = require('path');
if (process.argv[2] === '-version') { console.log('Verus Daemon version ${version}'); process.exit(0); }
if (${crash}) process.exit(1);
const arg = (k) => process.argv.find((a) => a.startsWith('-' + k + '=')).slice(k.length + 2);
const conf = Object.fromEntries(fs.readFileSync(arg('conf'), 'utf8').split('\\n').filter((l) => /^\\w+=/.test(l)).map((l) => l.split('=')));
const auth = 'Basic ' + Buffer.from(conf.rpcuser + ':' + conf.rpcpassword).toString('base64');
const on = {
  getinfo: () => ({ name: 'VRSCTEST', testnet: true, chainid: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq', blocks: 5000, longestchain: 5000, connections: 3, tiptime: Math.floor(Date.now() / 1000), VRSCversion: '${version}' }),
  getblockhash: () => 'a'.repeat(64),
};
http.createServer((q, r) => { let s = ''; q.on('data', (d) => { s += d; }); q.on('end', () => {
  if (q.headers.authorization !== auth) return r.writeHead(401).end();
  const own = () => { const f = on[JSON.parse(s).method]; r.writeHead(f ? 200 : 500).end(JSON.stringify(f ? { result: f(), error: null } : { result: null, error: { code: -32601, message: 'Method not found' } })); };
  const wallet = ${JSON.stringify(wallet)};
  if (!wallet) return own();
  return fetch(wallet, { method: 'POST', body: s }).then(async (a) => (a.status === 404 ? own() : r.writeHead(a.status).end(await a.text()))).catch(() => q.socket.destroy());
}); }).listen(Number(conf.rpcport), '127.0.0.1', () => fs.writeFileSync(path.join(arg('datadir'), 'verusd.pid'), process.pid + '\\n'));
process.on('SIGTERM', () => process.exit(0));
`;
module.exports = { fake };
