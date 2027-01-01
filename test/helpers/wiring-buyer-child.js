'use strict';
// 2B fix wave 2 (N3): a buyer's dispatcher in its own process, to be killed (kill -9) in mid-query. It opens the contract
// store in argv's directory, builds the engine over cli.js's own client (agentClientProxy, the vendored SDK, HTTP), and
// asks the queries it is told to. Argv: <home> <url> <store dir> <contract> <now> <settled queries>. It prints "settled" once
// those are answered, waits for a line on stdin, then asks one more: its parent kills it while that one is out.
const os = require('node:os');

const [home, url, dir, contract, at, settled] = process.argv.slice(2);
process.env.HOME = home;
process.env.NODE_ENV = 'test';
os.homedir = () => home;

const { J41Client } = require('@junction41/sovagent-sdk/dist/client/index.js');
const { READS } = require('../../src/app-id'); // as cli.js signs in: a session that says something else is made anew
const cli = require('../../src/cli.js');
const { createBuyerEngine } = require('../../src/access-contract-buyer');
const { createContractStore } = require('../../src/access-contract-store');
const { plainKeystore } = require('./seller-world');

const AGENT = { id: 'agent-b', iAddress: 'iBuyer', wif: 'unused' };
const RED = { where: [{ field: 'color', op: 'eq', value: 'red' }], q: '', offset: 0 };
(async () => {
  const client = new J41Client({ reads: READS, apiUrl: url, sessionToken: 'test-session', maxRetries: 1 });
  const state = { agents: [AGENT], agentSessions: new Map([[AGENT.id, { agent: { client }, authedAt: Date.now() }]]) };
  const store = createContractStore(dir, { keystore: plainKeystore });
  store.start(); // its 10-second flush, as in the dispatcher
  const engine = createBuyerEngine({
    agentId: 'agent-b', buyer: store.list()[0].buyer, network: 'verustest', client: cli.agentClientProxy(state, AGENT), store,
    keyChecker: {}, signer: { signMessage: async () => { throw new Error('nothing is signed here'); } }, wallet: {},
    now: () => Number(at), log: () => {},
  });
  engine.start();
  for (let i = 0; i < Number(settled); i += 1) await engine.queryContract(contract, RED);
  process.stdout.write('settled\n');
  await new Promise((resolve) => process.stdin.once('data', resolve));
  await engine.queryContract(contract, RED);
  process.stdout.write('answered\n');
})().catch((e) => { process.stdout.write(`failed ${e && e.code} ${e && e.message}\n`); process.exit(1); });
