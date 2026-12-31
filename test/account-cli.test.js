'use strict';
/** `j41-dispatcher account` as the real program, over HTTP against test/helpers/brand-world.js: who is meant, who may write, and what a program gets. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readAccountPage, writeAccountSovguard } = require('@junction41/sovagent-sdk/dist/account/index.js');
const { keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { needOf } = require('../src/signer/commands');
const { brandWorld } = require('./helpers/brand-world');

const OWNER = 'iC6bdkugcFbRuPXFsFcK3utr7custBw52i';
const at = (name) => keyAddress(name, 'verustest');

async function rig(t) {
  const w = await brandWorld(['shop', 'hosted']);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'account-cli-'));
  t.after(() => { w.close(); fs.rmSync(home, { recursive: true, force: true }); });
  for (const { id, identity, iAddress, pair } of Object.values(w.accounts)) {
    const dir = path.join(home, '.j41', 'dispatcher', 'agents', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({ network: 'verustest', ...pair, identity, iAddress }), { mode: 0o600 });
    if (id === 'hosted') fs.writeFileSync(path.join(dir, 'agent-config.json'), JSON.stringify({ guest: { owner: OWNER, agreement: 'agreement-1' } }));
  }
  const go = (...args) => new Promise((resolve) => {
    const env = { ...process.env, HOME: home, J41_API_URL: w.url, J41_NETWORK: 'verustest', J41_ALLOW_INSECURE: '1', J41_SIGNING_MODE: 'light' };
    delete env.NODE_ENV;
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'cli.js'), 'account', ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let [out, err] = ['', ''];
    child.stdout.on('data', (text) => { out += text; });
    child.stderr.on('data', (text) => { err += text; });
    child.once('close', (code) => resolve({ code, out, err, said: out + err, json: () => JSON.parse(out) }));
  });
  const held = (name) => w.accounts[name].chain.held().contentmultimap;
  return { w, go, held, sent: (name) => w.accounts[name].chain.sent.length };
}

test('a page and the word are written with one yes each, and a program gets one object; nobody there to ask is no yes', { timeout: 180_000 }, async (t) => {
  const { w, go, held, sent } = await rig(t);
  const nobody = await go('page', 'shop', '--tagline', 'Reads code');
  assert.deepEqual([nobody.code, sent('shop')], [1, 0], nobody.said);
  assert.match(nobody.out, /Who reads it: Everybody can read this, for ever, also after you have changed it\.[^]*The page of shop will be:\n {2}In one line: Reads code/);
  const early = await go('page', 'shop', '--tagline', 'Reads code', '--json');
  assert.deepEqual([early.code, early.json().code, sent('shop')], [1, 'JSON_REQUIRES_YES', 0]);

  const wrote = await go('page', 'SHOP@', '--tagline', 'Reads code', '--json', '--yes'); // by its whole name too
  assert.deepEqual([wrote.code, wrote.json().ok, wrote.json().page.tagline, sent('shop')], [0, true, 'Reads code', 1], wrote.said);
  w.mine();
  assert.equal(readAccountPage(held('shop')[at('account.page')].at(-1)).value.tagline, 'Reads code');
  const word = await go('sovguard', 'shop', 'none', '--yes');
  assert.equal(word.code, 0, word.said);
  w.mine();
  assert.deepEqual([held('shop')[at('account.sovguard')], held('shop')[at('account.page')]], [[writeAccountSovguard('none')], undefined]);
  const shown = await go('show', 'shop', '--json');
  assert.deepEqual([shown.json().page.tagline, shown.json().sovguard, sent('shop')], ['Reads code', 'none', 2]);
  assert.match((await go('sovguard', 'shop')).out, /SovGuard: nobody's/);
});

test('one that is run here for somebody else says nothing of itself from here, and what is typed wrong writes nothing', { timeout: 180_000 }, async (t) => {
  const { w, go, sent } = await rig(t);
  for (const args of [['page', 'hosted', '--tagline', 'A', '--yes'], ['sovguard', 'hosted', 'none', '--yes']]) {
    const no = await go(...args);
    assert.notEqual(no.code, 0);
    assert.match(no.said, /are its owner's/);
  }
  assert.equal((await go('show', 'hosted')).code, 0, 'to look is free');
  for (const args of [['page', 'nobody', '--tagline', 'A', '--yes'], ['sovguard', 'shop', 'none', '--tagline', 'A', '--yes'], ['page', 'shop', 'none'], ['paint', 'shop']]) {
    const no = await go(...args);
    assert.deepEqual([no.code, /is registered here|Usage: account show/.test(no.err)], [1, true], no.said);
  }
  assert.deepEqual([sent('hosted'), sent('shop')], [0, 0]);
  // Anybody else's comes from Junction41, without a sign-in. One without the pages says so.
  const old = await go('show', 'alice@', '--json');
  assert.deepEqual([old.code, old.json().code], [1, 'PAGES_NOT_THERE']);
  w.more['GET /v1/accounts/alice@'] = () => ({ data: { id: OWNER, name: 'alice@', sells: null, sovguard: null, page: { v: 1, name: 'Alice' } } });
  const alice = await go('show', 'alice@');
  assert.match(alice.out, /alice@ \(iC6[^)]*\)[^]*Name: Alice\n {2}SovGuard: it says nothing about it/);
  assert.equal(w.asked.some((x) => /GET \/v1\/accounts/.test(x) && !x.startsWith('undefined')), false);
});

test('with a Verus node only what writes waits for it', () => {
  const called = (args, options = {}) => ({ name: () => 'account', parent: { name: () => 'j41-dispatcher', parent: null }, args, opts: () => ({ link: [], ...options }) });
  assert.deepEqual([[['page', 'shop'], { tagline: 'A' }], [['page', 'shop']], [['page', 'shop'], { empty: true }], [['sovguard', 'shop', 'none']], [['sovguard', 'shop']], [['show', 'shop']]].map(([args, o]) => needOf(called(args, o))),
    ['money', null, 'money', 'money', null, null]);
});

test('where Junction41 doesn\'t show pages yet, that is said before the question, and one that does says nothing of it', { timeout: 60_000 }, async (t) => {
  const { w, go, sent } = await rig(t);
  const not = /This Junction41 doesn't show the pages of accounts yet, so people don't find it there\. On the chain it stands all the same, and it costs the same\.[^]*Write it\?/;
  const early = await go('page', 'shop', '--tagline', 'Reads code');
  assert.match(early.said, not);
  assert.equal(sent('shop'), 0);
  w.more['GET /v1/version'] = () => ({ version: '1', commit: 'c', features: ['vdxf.key-names-v2', 'account-page.v1'] });
  const there = await go('page', 'shop', '--tagline', 'Reads code');
  assert.match(there.said, /Write it\?/);
  assert.doesNotMatch(there.said, /doesn't show the pages/);
});
