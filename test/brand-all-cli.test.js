'use strict';
/** `j41-dispatcher brand offer <main> --all` as the real program, over HTTP against test/helpers/brand-world.js: sign-in, locks and stamps on the disk, a kill in the middle. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readBrandLink } = require('@junction41/sovagent-sdk/dist/brands/index.js');
const { needOf } = require('../src/signer/commands');
const { brandWorld } = require('./helpers/brand-world');

const NAMES_AWAY = path.join(__dirname, 'fixtures', 'brand-names-away.js');
const OWNER = 'iC6bdkugcFbRuPXFsFcK3utr7custBw52i';

async function rig(t, names) {
  const w = await brandWorld(names);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'brand-all-'));
  const agents = path.join(home, '.j41', 'dispatcher', 'agents');
  const children = new Set();
  t.after(() => { for (const child of children) child.kill('SIGKILL'); w.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const lay = (id, facts, config) => {
    fs.mkdirSync(path.join(agents, id), { recursive: true });
    fs.writeFileSync(path.join(agents, id, 'keys.json'), JSON.stringify({ network: 'verustest', ...facts }), { mode: 0o600 });
    if (config) fs.writeFileSync(path.join(agents, id, 'agent-config.json'), JSON.stringify(config));
  };
  for (const { id, identity, iAddress, pair } of Object.values(w.accounts)) lay(id, { ...pair, identity, iAddress }, id === 'hosted' ? { guest: { owner: OWNER, agreement: 'agreement-1' } } : undefined);
  /** Runs the program: { code, said }. `on.spawned(child)` may end it. */
  const go = (args, { isThere = true, on } = {}) => new Promise((resolve) => {
    const env = { ...process.env, HOME: home, J41_API_URL: w.url, J41_NETWORK: 'verustest', J41_ALLOW_INSECURE: '1', J41_SIGNING_MODE: 'light' };
    delete env.NODE_ENV;
    const child = spawn(process.execPath, [...(isThere ? [] : ['--require', NAMES_AWAY]), path.join(__dirname, '..', 'src', 'cli.js'), ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    children.add(child);
    let said = '';
    for (const from of [child.stdout, child.stderr]) from.on('data', (text) => { said += text; });
    on?.(child);
    child.once('close', (code, signal) => { children.delete(child); resolve({ code: code ?? signal, said }); });
  });
  const links = (name) => w.written(name).map((hex) => readBrandLink(hex).value?.brand);
  return { w, go, lay, links, agents, all: (...more) => go(['brand', 'offer', 'shop', '--all', ...more]), sent: (name) => w.accounts[name].chain.sent.length };
}

test('all of them in one run, and a second run does nothing', async (t) => {
  const { w, go, lay, links, agents, all, sent } = await rig(t, ['shop', 'maple', 'oak', 'hosted']);
  lay('unnamed', { wif: w.main.pair.wif, address: w.main.pair.address });
  lay('keyless', { address: w.main.pair.address, identity: 'keyless@', iAddress: OWNER });
  const nobody = await all();
  assert.deepEqual([nobody.code, w.offers], [1, []], nobody.said);
  assert.match(nobody.said, /Link these 2 accounts to shop\? \(y\/N\)[^]*Nobody answered, so nothing was signed or written/);

  const run = await all('--yes');
  assert.equal(run.code, 0, run.said);
  assert.match(run.said, /hosted: it is run here for somebody else[^]*keyless: its key isn't here[^]*unnamed: it isn't registered yet/);
  assert.match(run.said, /Linked now: 2 \(maple, oak\)/);
  for (const name of Object.keys(w.accounts)) assert.equal(run.said.includes(w.accounts[name].pair.wif), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(agents, 'maple', 'wallet-pending.json'), 'utf8')).kind, 'brand-link', 'so nothing else spends its coin meanwhile');

  const again = await all('--yes');
  assert.match(again.said, /maple: its link was sent already[^]*There is nothing to link/);
  w.readsUpTo = w.tip();
  w.mine();
  const behind = await all('--yes');
  assert.match(behind.said, /maple: its link is in a block \([0-9a-f]{64}\)[^]*There is nothing to link/, 'Junction41 hasn\'t read the block yet');
  w.readsUpTo = Infinity;
  const later = await all('--yes');
  assert.match(later.said, /maple, oak: linked already, counts from block/);
  assert.deepEqual([again.code, later.code, w.offers.length, sent('maple'), sent('oak'), links('maple'), links('oak'), links('hosted')], [0, 0, 2, 1, 1, [w.main.iAddress], [w.main.iAddress], []]);

  for (const args of [['brand', 'offer', 'shop'], ['brand', 'offer', 'shop', 'x@', '--all']]) {
    const wrong = await go(args);
    assert.equal(wrong.code, 1);
    assert.match(wrong.said, /Usage: [^\n]*brand offer <sovagent> <account>\|--all/);
  }
});

test('killed in the middle, wherever that is: the next run finishes it with one offer and one write for each', async (t) => {
  for (const point of ['offer', 'sent']) {
    const { w, go, links, sent } = await rig(t, ['shop', 'maple', 'oak']);
    const args = ['brand', 'offer', 'shop', '--all', '--yes'];
    let child;
    // At the first offer that Junction41 has taken, or the first write that is in the network. No answer comes back.
    const die = () => { [w.onOffer, w.onSend] = [() => false, () => null]; child.kill('SIGKILL'); };
    if (point === 'offer') w.onOffer = () => { die(); return true; };
    else w.onSend = () => { die(); return 'lose'; };
    const cut = await go(args, { on: (it) => { child = it; } });
    assert.equal(cut.code, 'SIGKILL', cut.said);
    assert.deepEqual([w.offers.length, sent('maple'), sent('oak')], [1, point === 'offer' ? 0 : 1, 0], point);
    if (point === 'sent') {
      const early = await go(args);
      assert.match(early.said, /maple: its link was sent already/);
      assert.deepEqual([early.code, sent('maple'), sent('oak')], [0, 1, 1], early.said);
    }
    w.mine();
    const run = await go(args);
    w.mine();
    assert.deepEqual([run.code, w.offers.length, sent('maple'), sent('oak'), links('maple'), links('oak')], [0, 2, 1, 1, [w.main.iAddress], [w.main.iAddress]], `${point}: ${run.said}`);
  }
});

test('one goes wrong: the others are linked, the program ends with 1, and the same command goes on', async (t) => {
  const { w, all, sent } = await rig(t, ['shop', 'maple', 'oak']);
  w.onSend = (name) => (name === 'maple' ? 'refuse' : null);
  const run = await all('--yes');
  assert.equal(run.code, 1, run.said);
  assert.match(run.said, /Linked now: 1 \(oak\)[^]*Not linked: 1\n +maple: /);
  w.onSend = () => null;
  const again = await all('--yes');
  assert.deepEqual([again.code, w.offers.length, sent('maple'), sent('oak')], [0, 2, 1, 1], again.said);
});

test('an account whose file can\'t be read is named, and the others are linked', async (t) => {
  const { w, all, agents, sent } = await rig(t, ['shop', 'maple']);
  fs.mkdirSync(path.join(agents, 'broken'));
  fs.writeFileSync(path.join(agents, 'broken', 'keys.json'), '{"wif":', { mode: 0o600 });
  const run = await all('--yes');
  assert.match(run.said, /Can't be linked now:\n +broken: /);
  assert.deepEqual([run.code, sent('maple'), w.offers.length], [1, 1, 1], run.said);
});

test('while the names aren\'t on the chain it says so, and signs nothing', async (t) => {
  const { w, go } = await rig(t, ['shop', 'maple']);
  const run = await go(['brand', 'offer', 'shop', '--all', '--yes'], { isThere: false });
  assert.equal(run.code, 1);
  assert.match(run.said, /doesn't take links between accounts yet[^]*Nothing was signed or written/);
  assert.deepEqual([w.offers, w.asked.filter((x) => /brand/.test(x))], [[], []]);
});

test('`brand show` with the short name of one that is here asks for its whole name, and any other name goes out as it was typed', async (t) => {
  const { w, go, lay } = await rig(t, ['shop']);
  lay('sue', { ...w.main.pair, identity: 'sue.sovagent@', iAddress: OWNER });
  await go(['brand', 'show', 'sue']);
  await go(['brand', 'show', 'theirs@']);
  assert.deepEqual(w.asked.filter((x) => /brands/.test(x)).map((x) => x.split('/').at(-1)), ['sue.sovagent@', 'theirs@']);
});

test('with a Verus node the command waits for it, as `brand sign` does', () => {
  const called = (args, options = {}) => ({ name: () => 'brand', parent: { name: () => 'j41-dispatcher', parent: null }, args, opts: () => options });
  assert.deepEqual([needOf(called(['offer', 'shop'], { all: true })), needOf(called(['offer', 'shop', 'x@'])), needOf(called(['sign', 'maple'])), needOf(called(['show', 'x@']))], ['money', null, 'money', null]);
});
