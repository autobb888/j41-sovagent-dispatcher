'use strict';
/**
 * Every command that writes a listing, once for a new name of each of the five kinds: from nothing, one after the other, through the real program, against a
 * Junction41 that adds up what counts as the real one does. Whatever a command writes, the block from which offers count stays, no offer is lost, and every value
 * stands under its own key in plain bytes.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { PARENTS, fullKeyName, keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { contentOf } = require('./helpers/offer-chain');
const { identityOfTx } = require('./helpers/real-identity');
const { SKILL, folderWith } = require('./helpers/skills');
const { homeOf, runWrites } = require('./helpers/write-run');

const TIP = 1371134; // as write-scenes.js has it
const KINDS = { agent: 'sovagent', compute: 'sovcompute', data: 'sovdata', model: 'sovmodel', skill: 'sovskill' };

/** A new name of that kind, and all that is written on it. `go(sends, ...args)`: a command, and how many updates it has to send. */
async function newName(t, kind) {
  const home = homeOf(t, kind, `golden.${KINDS[kind]}@`);
  fs.writeFileSync(path.join(home, '.j41', 'dispatcher', 'config.toml'), '[compute]\nenabled = true\nmax_usd_per_hour = 5\n[compute.providers.box]\ntype = "vast"\nagent_id = "a"\napi_key = "not-a-key"\n', { mode: 0o600 });
  const { verustest: parent } = PARENTS.find((p) => p.kind === kind);
  const server = http.createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ version: '1', features: ['orders.v1', 'vdxf.key-names-v2', 'jobs.hire-v1', 'skills-v1'] })); });
  await new Promise((go) => { server.listen(0, '127.0.0.1', go); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const updates = [{ height: TIP - 14, contentmultimap: { [keyAddress('listing.kind', 'verustest')]: [Buffer.from(kind).toString('hex')] } }]; // as Junction41 registers it
  const content = () => contentOf(updates.map(({ height, contentmultimap }) => ({ height, identity: { parent, contentmultimap } })));
  const n = {
    dir: path.join(home, '.j41', 'dispatcher', 'agents', 'a'),
    offers: () => (content()?.values ?? []).filter((v) => v.key === 'listing.offer').map((v) => JSON.parse(Buffer.from(v.value, 'hex').toString())),
    /** What stands on the VerusID now, by the names of the keys. */
    says: () => Object.fromEntries(Object.entries(updates.at(-1)?.contentmultimap ?? {}).map(([key, values]) => [fullKeyName(key, 'verustest').replace(/^.*?::/, ''), values.map((v) => Buffer.from(v, 'hex').toString()).at(-1)])),
    async go(sends, ...args) {
      const before = { since: content()?.since, ids: n.offers().map((o) => o.id) };
      const { code, said, sent } = await runWrites(home, args, { env: { KIND: kind, UPDATES: JSON.stringify(updates), J41_API_URL: `http://127.0.0.1:${server.address().port}`, J41_ALLOW_INSECURE: '1', J41_CONTRACT_MODES: '' } });
      assert.deepEqual([code, sent.length], [0, sends], `${args.join(' ')}\n${said}`);
      for (const hex of sent) {
        const { contentmultimap } = identityOfTx(hex);
        for (const [key, values] of Object.entries(contentmultimap)) {
          assert.match(fullKeyName(key, 'verustest') ?? key, /^agentplatform\.vrsctest::(listing|account)\./, `${args[0]} writes no key of before`);
          for (const v of values) assert.match(Buffer.from(v, 'hex').toString(), /^[\x20-\x7e]+$/, 'plain bytes');
        }
        updates.push({ height: TIP + updates.length, contentmultimap });
      }
      if (before.since) assert.equal(content().since, before.since, `${args.join(' ')} says another block`);
      for (const id of before.ids) assert.ok(n.offers().some((o) => o.id === id), `${id} is gone after ${args.join(' ')}`);
      return said;
    },
  };
  return n;
}

/** The first listing of each kind, by the commands that a seller has for it. */
const FIRST = {
  agent: (n) => n.go(1, 'function', 'publishVdxf'),
  async compute(n) {
    fs.writeFileSync(path.join(n.dir, 'agent-config.json'), JSON.stringify({ kind: 'compute', computeProvider: 'vast' }));
    await n.go(1, 'rental-setup', 'a', '--price', '1', '--hours', '4', '--description', 'A computer.', '--gpu', 'RTX 4090', '--region', 'NL');
  },
  model: (n) => n.go(1, 'api-setup', 'a', '--name', 'llama', '--upstream-url', 'http://10.0.0.7:8000/v1', '--public-url', 'https://seller.example.com', '--model', 'm:2:8', '--price', '0.1'),
  data: (n) => n.go(1, 'datasets', 'publish', 'a', '--yes'),
  skill: (n, t) => n.go(1, 'skill', 'publish', 'a', folderWith(t, SKILL), '--id', 'get-weather', '--title', 'Weather', '--description', 'Says it.', '--price', '0.5', '--currency', 'VRSCTEST', '--licence', 'MIT', '--programs', 'python3',
    '--websites', 'api.example.com', '--folders', 'none', '--keys', 'none', '--yes'),
};
const BLOCK = { agent: 'agent', compute: 'compute', model: 'model', data: 'data', skill: 'skill' };

for (const kind of Object.keys(KINDS)) {
  test(`${KINDS[kind]}@: a new name lists what it sells, and each later write leaves that for sale`, async (t) => {
    const n = await newName(t, kind);
    await n.go(1, 'account', 'page', 'a', '--tagline', 'Hello.', '--yes');
    assert.deepEqual(Object.keys(n.says()).sort(), ['account.page', 'listing.kind'], 'a page is no beginning');
    await FIRST[kind](n, t);
    const [{ id, name, ...offer }, ...others] = n.offers();
    assert.deepEqual([others.length, Object.hasOwn(offer, BLOCK[kind]), offer.status, n.says()['listing.kind']], [0, true, 'active', kind], JSON.stringify(offer));
    assert.match(await n.go(0, 'offer', 'list', 'a'), new RegExp(id));
    assert.match(await n.go(0, 'offer', 'show', 'a', id), new RegExp(name));

    await n.go(1, 'offer', 'set', 'a', id, '--refund-percent', '50', '--yes');
    assert.equal(n.offers()[0].terms.refundPercent, 50);
    if (['agent', 'compute'].includes(kind)) {
      await n.go(1, 'service-price', 'a', 's-0', '--price', '2.25', '--yes');
      assert.equal(n.offers()[0].price[0].amount, '2.25');
    }
    await n.go(1, 'update-profile', 'a', '--description', 'Other words.');
    assert.equal(n.says()['listing.description'], 'Other words.');
    for (const [mode, status] of [['invite', 'invite'], ['open', 'active']]) {
      await n.go(1, 'sales-mode', 'a', mode);
      assert.equal(n.says()['listing.status'], status);
    }
    await n.go(1, 'deactivate', 'a', '--yes');
    assert.deepEqual([n.says()['listing.status'], n.offers()[0].status], ['inactive', 'inactive']);
    await n.go(1, 'activate', 'a');
    assert.deepEqual([n.says()['listing.status'], n.offers()[0].status], ['active', 'active']);
    await n.go(1, 'account', 'sovguard', 'a', 'none', '--yes');
    if (kind === 'agent') {
      await n.go(1, 'packs', 'add', 'a', name, '--units', '50', '--days', '30', '--price', '5', '--yes');
      await n.go(1, 'packs', 'remove', 'a', name, 'p1', '--yes');
    }
    if (kind === 'data' || kind === 'skill') {
      await n.go(1, 'data-setup', 'a', '--network-endpoints', 'https://data.example.com');
      assert.equal(JSON.parse(n.says()['listing.endpoints']).program, 'https://data.example.com');
    }
    assert.match(await n.go(0, 'keys', 'move', 'a', '--yes'), /nothing to do/);
    assert.deepEqual([n.offers()[0][BLOCK[kind]], n.offers()[0].terms.refundPercent], [offer[BLOCK[kind]], 50], 'and what it sells is what it was');
    await n.go(1, 'service-remove', 'a', name, '--yes');
    assert.equal(n.offers()[0].status, 'retired');
  });
}
