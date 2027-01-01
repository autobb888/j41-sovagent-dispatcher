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
const { valueText } = require('../src/key-names');
const { contentOf, shown } = require('./helpers/offer-chain');
const { identityOfTx } = require('./helpers/real-identity');
const { SKILL, folderWith } = require('./helpers/skills');
const { homeOf, runWrites, running, writeWaits, WAITS } = require('./helpers/write-run');

const TIP = 1371134; // as write-scenes.js has it
const KINDS = { agent: 'sovagent', compute: 'sovcompute', data: 'sovdata', model: 'sovmodel', skill: 'sovskill' };

/** A new name of that kind, and all that is written on it. `go(sends, ...args)`: a command, and how many updates it has to send. `held`: what is on it already; `isOld`: it stands below agentplatform@. */
async function newName(t, kind, { held, isOld = false } = {}) {
  const home = isOld ? homeOf(t, kind) : homeOf(t, kind, `golden.${KINDS[kind]}@`);
  fs.writeFileSync(path.join(home, '.j41', 'dispatcher', 'config.toml'), '[compute]\nenabled = true\nmax_usd_per_hour = 5\n[compute.providers.box]\ntype = "vast"\nagent_id = "a"\napi_key = "not-a-key"\n', { mode: 0o600 });
  const { verustest: parent } = PARENTS.find((p) => p.kind === (isOld ? null : kind)) ?? { verustest: OLD_PARENT };
  const server = http.createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ version: '1', features: ['orders.v1', 'vdxf.key-names-v2', 'jobs.hire-v1', 'skills-v1'] })); });
  await new Promise((go) => { server.listen(0, '127.0.0.1', go); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const updates = held ?? [{ height: TIP - 14, contentmultimap: { [keyAddress('listing.kind', 'verustest')]: [Buffer.from(kind).toString('hex')] } }]; // as Junction41 registers it
  const content = () => contentOf(updates.map(({ height, contentmultimap }) => ({ height, identity: { parent, contentmultimap } })));
  const n = {
    home,
    dir: path.join(home, '.j41', 'dispatcher', 'agents', 'a'),
    offers: () => (content()?.values ?? []).filter((v) => v.key === 'listing.offer').map((v) => JSON.parse(Buffer.from(v.value, 'hex').toString())),
    /** What stands on the VerusID now, by the names of the keys. */
    says: () => Object.fromEntries(Object.entries(updates.at(-1)?.contentmultimap ?? {}).map(([key, values]) => [fullKeyName(key, 'verustest').replace(/^.*?::/, ''), valueText(values.at(-1))])),
    /** Something else wrote these on it, and a block has it: { key: text }. */
    write(texts) {
      const more = Object.fromEntries(Object.entries(texts).map(([key, text]) => [keyAddress(key, 'verustest'), [Buffer.from(text).toString('hex')]]));
      updates.push({ height: TIP + updates.length, contentmultimap: { ...updates.at(-1).contentmultimap, ...more } });
    },
    run: (...args) => runWrites(home, args, { env: { ...(!isOld && { KIND: kind }), UPDATES: JSON.stringify(updates), J41_API_URL: `http://127.0.0.1:${server.address().port}`, J41_ALLOW_INSECURE: '1', J41_CONTRACT_MODES: '', REFUSED: n.refused ?? '', ...(n.waits && writeWaits(home)) } }),
    async go(sends, ...args) {
      const before = { since: content()?.since, ids: n.offers().map((o) => o.id) };
      const { code, said, sent } = await n.run(...args);
      assert.deepEqual([code, sent.length], [0, sends], `${args.join(' ')}\n${said}`);
      for (const hex of sent) {
        const { contentmultimap } = identityOfTx(hex);
        for (const [key, values] of Object.entries(contentmultimap)) {
          if (!updates.at(-1).contentmultimap[key]) assert.match(fullKeyName(key, 'verustest') ?? key, /^agentplatform\.vrsctest::(listing|account)\./, `${args[0]} writes no key of before`);
          if (!isOld) for (const v of values) assert.match(Buffer.from(v, 'hex').toString(), /^[\x20-\x7e]+$/, 'plain bytes'); // a name below agentplatform@ keeps the older form
        }
        updates.push({ height: TIP + updates.length, contentmultimap: shown({ contentmultimap }).contentmultimap });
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
    return n.go(1, 'rental-setup', 'a', '--price', '1', '--hours', '4', '--description', 'A computer.', '--gpu', 'RTX 4090', '--region', 'NL');
  },
  model: (n) => n.go(1, 'api-setup', 'a', '--name', 'llama', '--upstream-url', 'http://10.0.0.7:8000/v1', '--public-url', 'https://seller.example.com', '--model', 'm:2:8', '--price', '0.1'),
  data: (n) => n.go(1, 'datasets', 'publish', 'a', '--yes'),
  skill: (n, t) => n.go(1, 'skill', 'publish', 'a', folderWith(t, SKILL), '--id', 'get-weather', '--title', 'Weather', '--description', 'Says it.', '--price', '0.5', '--currency', 'VRSCTEST', '--licence', 'MIT', '--programs', 'python3',
    '--websites', 'api.example.com', '--folders', 'none', '--keys', 'none', '--yes'),
};
const OLD_PARENT = 'i7xKUpKQDSriYFfgHYfRpFc2uzRKWLDkjW';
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

/** What stood on real identities, a seller of each kind and one who moved to offers, after each of their updates (test/fixtures/real-answers). */
const REAL = {
  agent: ['agent', ['registered', 'first-write-in-block', 'offer-in-block']], compute: ['compute', ['registered', 'first-write-in-block', 'offer-in-block']], model: ['model', ['registered', 'first-write-in-block', 'offer-in-block']],
  data: ['data', ['registered', 'first-write-in-block', 'website-in-block', 'offer-in-block']], skill: ['skill', ['registered', 'first-write-in-block', 'website-in-block', 'offer-in-block']],
  moved: ['agent', ['older-form-in-block', 'move-in-block', 'offer-after-move-in-block']],
};
const realUpdates = (who, moments) => moments.map((moment) => {
  const { answer: { data } } = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'real-answers', `${who === 'moved' ? 'moved-seller' : `seller-${who}`}.${moment}.me-identity-raw.json`), 'utf8'));
  return { height: data.content?.block ?? data.blockHeight, contentmultimap: data.identity.contentmultimap };
});

for (const [who, [kind, moments]] of Object.entries(REAL)) {
  test(`the same commands on what really stands on such a VerusID: ${who}`, async (t) => {
    const n = await newName(t, kind, { held: realUpdates(who, moments), isOld: who === 'moved' });
    const [{ id, name, ...offer }] = n.offers();
    assert.match(await n.go(0, 'offer', 'list', 'a'), new RegExp(id));
    assert.match(await n.go(0, 'sales-mode', 'a'), /open \(on-chain active\)/);
    await n.go(1, 'deactivate', 'a', '--yes');
    assert.deepEqual([n.says()['listing.status'], n.offers()[0].status], ['inactive', 'inactive']);
    await n.go(1, 'activate', 'a');
    assert.deepEqual([n.says()['listing.status'], n.offers()[0].status], ['active', 'active']);
    await n.go(1, 'offer', 'set', 'a', id, '--refund-percent', '40', '--yes');
    await n.go(1, 'update-profile', 'a', '--description', 'Other words.');
    if (!['data', 'skill'].includes(kind)) await n.go(1, 'service-price', 'a', 's-0', '--price', '2.25', '--yes');
    assert.match(await n.go(0, 'keys', 'move', 'a', '--yes'), /nothing to do/);
    assert.deepEqual([n.offers()[0].terms.refundPercent, n.offers()[0][BLOCK[kind]], n.says()['listing.kind']], [40, offer[BLOCK[kind]], kind]);
    assert.equal(n.offers()[0].name, name);
  });
  if (who === 'moved') continue;
  test(`the first listing on a name that is only registered, as it really stands there: ${who}`, async (t) => {
    const n = await newName(t, kind, { held: realUpdates(who, ['registered']) });
    assert.deepEqual(n.says(), { 'listing.kind': kind });
    await FIRST[kind](n, t);
    assert.deepEqual([n.offers().length, n.says()['listing.kind']], [1, kind]);
  });
}

test('another program writes on the VerusID between the question and the answer: each command says that, that nothing was written, and that it can be run again', async (t) => {
  const n = await newName(t, 'data');
  await FIRST.data(n);
  const offers = JSON.stringify(n.offers());
  const commands = [
    ['offer', 'set', 'a', 'datasets', '--refund-percent', '50', '--yes'], ['account', 'page', 'a', '--tagline', 'Hello.', '--yes'], ['account', 'sovguard', 'a', 'none', '--yes'], ['update-profile', 'a', '--description', 'Other words.'],
    ['sales-mode', 'a', 'invite'], ['deactivate', 'a', '--yes'], ['data-setup', 'a', '--network-endpoints', 'https://data.example.com'], ['service-remove', 'a', 'Datasets', '--yes'],
  ];
  for (const words of ['bad-txns-inputs-spent', 'bad-txns-inputs-missing']) { // it waits in the mempool, and it is in a block
    n.refused = words;
    for (const args of commands) {
      const { code, said, sent } = await n.run(...args);
      assert.deepEqual([code, sent, JSON.stringify(n.offers())], [1, [], offers], `${args.join(' ')}\n${said}`);
      assert.match(said, /Another program changed this VerusID, or used the money that pays for the change, in the meantime\. Nothing was written\. Run the same command again in a minute or two/, args.join(' '));
      assert.doesNotMatch(said, /rejected by the network|unconfirmed identity write \(/, args.join(' '));
      if (args[0] !== 'deactivate') assert.doesNotMatch(said, /✅/);
    }
  }
  // A catalog is written beside it: what is served stays what the chain names.
  const served = path.join(n.dir, 'datasets', 'catalog.json');
  const before = fs.readFileSync(served, 'utf8');
  const config = JSON.parse(fs.readFileSync(path.join(n.dir, 'agent-config.json'), 'utf8'));
  config.datasets[0].title = 'Orchard, once more';
  fs.writeFileSync(path.join(n.dir, 'agent-config.json'), JSON.stringify(config));
  const { said, sent } = await n.run('datasets', 'publish', 'a', '--yes');
  assert.match(said, /The catalog was not published: Another program changed this VerusID/);
  assert.doesNotMatch(said, /may still land/);
  assert.deepEqual([sent, fs.readFileSync(served, 'utf8')], [[], before]);
  n.refused = 'bad-txns-failed-precheck';
  assert.match((await n.run(...commands[0])).said, /rejected by the network/, 'another reason keeps its words');
});

/** Every command that writes on a VerusID with a listing of that kind. `n.offers()[0]` is what `FIRST` wrote. */
const WRITES = {
  agent: ({ name }) => [['service-price', 'a', 's-0', '--price', '2.25', '--yes'], ['packs', 'add', 'a', name, '--units', '50', '--days', '30', '--price', '5', '--yes'], ['update-profile', 'a', '--markup', '10']],
  compute: () => [['service-price', 'a', 's-0', '--price', '2.25', '--yes']],
  model: () => [['tunnel-setup', 'a', '--http-host', 'proxy.example.com', '--ssh-host', 'gpu.example.com']],
  data: () => [['data-setup', 'a', '--network-endpoints', 'https://data.example.com']],
  skill: () => [],
  every: ({ id, name }) => [
    ['offer', 'set', 'a', id, '--refund-percent', '50', '--yes'], ['offer', 'retire', 'a', id, '--yes'], ['service-remove', 'a', name, '--yes'], ['account', 'page', 'a', '--tagline', 'Hello.', '--yes'], ['account', 'sovguard', 'a', 'none', '--yes'],
    ['update-profile', 'a', '--description', 'Other words.'], ['sales-mode', 'a', 'invite'], ['sales-mode', 'a', 'open'], ['deactivate', 'a', '--yes'], ['deactivate-all'],
  ],
};
for (const kind of Object.keys(KINDS)) {
  test(`while an earlier write waits for its block, no command writes beside it, and each says so: ${kind}`, async (t) => {
    const n = await newName(t, kind);
    const beside = []; // each that wrote all the same, or that doesn't say why it didn't
    const look = async (...args) => {
      const { said, sent } = await n.run(...args);
      if (sent.length || !WAITS.test(said)) beside.push([args.slice(0, 2).join(' '), sent.length, said.slice(-600)]);
    };
    n.waits = true;
    await FIRST[kind]({ ...n, go: (_sends, ...args) => look(...args) }, t);
    n.waits = false;
    await FIRST[kind](n, t);
    n.waits = true;
    const [offer] = n.offers();
    for (const args of [...WRITES[kind](offer), ...WRITES.every(offer)]) await look(...args);
    assert.deepEqual(beside, []);
  });
}

test('a dispatcher that ran before the seller was there doesn\'t hand out its catalog, and whoever writes the address or publishes reads it', async (t) => {
  const n = await newName(t, 'data');
  await running(t, n.home, { servesCatalogs: [] });
  assert.match(await n.go(1, 'data-setup', 'a', '--network-endpoints', 'https://data.example.com'), /doesn't hand out the catalog of a[^]*Stop the dispatcher and start it again/);
  assert.match(await FIRST.data(n), /doesn't hand out the catalog of a/);
  const served = await newName(t, 'data');
  await running(t, served.home, { servesCatalogs: ['a'] });
  assert.doesNotMatch(await FIRST.data(served), /hand out the catalog/);
});

test('a sovagent whose status and listings say two things: activate brings back what is closed, and where nobody can read the status it says so and changes nothing', async (t) => {
  const n = await newName(t, 'agent');
  await FIRST.agent(n);
  assert.match(await n.go(0, 'sales-mode', 'a'), /Sales mode for a: open \(on-chain active\)/);
  n.write({ 'listing.status': 'inactive' }); // what an earlier version left behind it: the offer is open, and the sovagent isn't
  assert.equal(n.offers()[0].status, 'active');
  assert.match(await n.go(0, 'sales-mode', 'a'), /inactive: nobody can hire it/);
  await n.go(1, 'activate', 'a');
  assert.equal(n.says()['listing.status'], 'active');

  n.write({ 'listing.status': 'open' });
  for (const [args, why] of [
    [['activate', 'a'], /❌ Activation failed: the status that this sovagent has on the chain can't be read, so nothing was activated\. Nothing was changed\.[^]*sales-mode a open[^]*sales-mode a invite/],
    [['activate-all'], /can't be read, so nothing was activated[^]*⚠️ +Done: 0 activated, 1 failed/],
    [['sales-mode', 'a'], /❌ The status that a has on the chain can't be read, so it takes no hires/],
  ]) {
    const { code, said, sent } = await n.run(...args);
    assert.deepEqual([code, sent.length], [1, 0], said);
    assert.match(said, why);
    assert.doesNotMatch(said, /✅|unset/, args[0]);
  }
  await n.go(1, 'sales-mode', 'a', 'open');
  assert.match(await n.go(0, 'activate', 'a'), /It is active on its VerusID already, so nothing was written there, and it cost nothing\./);
});
