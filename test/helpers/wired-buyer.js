'use strict';
// 2B wiring fix wave (W2): a buyer engine as cli.js wires it (agentClientProxy over the vendored J41Client, over HTTP),
// against Junction41's own rules (j41-rules.js). A test file must sandbox HOME before requiring this.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { J41Client } = require('@junction41/sovagent-sdk/dist/client/index.js');
const { READS } = require('../../src/app-id'); // as cli.js signs in: a session that says something else is made anew
const cli = require('../../src/cli.js');
const { createContractStore } = require('../../src/access-contract-store');
const { buyerWorld, ask } = require('./buyer-world');
const { junction41 } = require('./j41-rules');
const { SELLER, PAY, DATASET, DATA_LISTING, plainKeystore } = require('./seller-world');
const { createDataHandler } = require('../../src/contract-data-handler');
const { createScanGate } = require('../../src/dataset-door');

const AGENT = { id: 'agent-b', iAddress: 'iBuyer', wif: 'unused', identity: 'buyer.agentplatform@' };
const RED = { where: [{ field: 'color', op: 'eq', value: 'red' }], q: '', offset: 0 };
const chat = (content = 'hi there') => ({ path: '/v1/chat/completions', body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content }] }) });

/** A wired world with nothing bought yet. `rules`: j41-rules; `world`: buyer-world's options. */
async function wired(t, { data = false, rules = {}, world = {} } = {}) {
  let w = null;
  const server = await junction41(() => w, rules);
  t.after(() => server.close());
  const client = new J41Client({ reads: READS, apiUrl: server.url, sessionToken: 'test-session', maxRetries: 1, timeout: rules.timeout || 30_000 });
  const state = { agents: [AGENT], agentSessions: new Map([[AGENT.id, { agent: { client }, authedAt: Date.now() }]]) };
  let serveOpts = {};
  if (data) {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wired-')), 'rows.jsonl');
    fs.writeFileSync(file, '{"id":1,"color":"red"}\n{"id":2,"color":"green"}\n{"id":3,"color":"red"}\n');
    const ds = { file, fields: [{ name: 'id', type: 'number' }, { name: 'color', type: 'string' }], status: 'active' };
    serveOpts = { data: createDataHandler({ datasets: (id) => (id === DATASET ? ds : null), scanGate: createScanGate() }) };
  }
  w = await buyerWorld({ engineClient: cli.agentClientProxy(state, AGENT), serveOpts, dataTerms: { fairUse: { rps: 1000, concurrent: 64, dailyUnits: 1000 } }, ...world });
  t.after(() => w.engine.stop());
  Object.assign(w, {
    server, state, sdk: client, data, // (w.client stays the mock behind the server)
    buy: (over = {}) => (data
      ? w.engine.requestContract({ agentId: 'agent-b', seller: SELLER, listingId: DATA_LISTING, kind: 'data', datasetId: DATASET, mode: 'metered_term', term: 30, deposit: '1', budget: '10',
        binding: { termsHash: w.w.datasets.termsHash, payAddress: PAY }, ...over })
      : ask(w, over)),
    /** One content call: a query or a chat. */
    call: () => (data ? w.engine.queryContract(w.localId, RED) : w.engine.contractCall(w.localId, chat())),
    rec: () => w.store.get(w.localId),
    L: () => w.store.get(w.localId).ledger,
    /** kill -9: nothing flushed, nothing stopped; a new process reads what is on disk. The old engine is cut off. */
    kill: () => {
      // Its store writes nothing from here; only then is the engine stopped, so it does nothing more either.
      for (const k of ['flush', 'save', 'setKey', 'dropKey', 'eraseKeys', 'reserve', 'dropEvidence']) w.store[k] = () => 0;
      w.engine.stop();
      w.store = createContractStore(w.dir, { keystore: plainKeystore });
      w.engine = w.make();
    },
    /** The content and control calls the seller has been handed. */
    relayed: () => server.relays.filter((x) => !x.refused).length,
    signedUnits: (final) => w.checkpoints.filter((c) => c.text.includes(`|Final:${final}|`)).map((c) => Number(/\|Units:(\d+)\|/.exec(c.text)[1])),
    events: (type) => w.bus.filter((e) => e.type === type).map((e) => e.data),
  });
  return w;
}

/** A wired world with one active contract. */
async function wiredActive(t, opts = {}, over = {}) {
  const w = await wired(t, opts);
  const { localId } = w.buy(over);
  w.localId = localId;
  assert.equal(await w.engine.whenDone(localId), 'active', w.store.get(localId).outcomeReason);
  w.id = w.rec().id;
  return w;
}

module.exports = { wired, wiredActive, AGENT, RED, chat };
