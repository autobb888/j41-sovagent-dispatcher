'use strict';
/** `j41-dispatcher helpers <sovagent>` (src/helpers/command.js): who pays the sovagents that it hires, and the sums as the chain has them. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-helpers-command-'));
process.env.HOME = HOME;
process.env.NODE_ENV = 'test';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { Transaction, networks } = require('@bitgo/utxo-lib');
const { runHelpers } = require('../src/helpers/command');
const { setWallet, walletOf } = require('../src/helpers/setting');
const { createDoor } = require('../src/signer');
const { world } = require('./helpers/buying-world');
const { COMPUTE, REVIEW, TRANSLATE, movedData } = require('./helpers/offers');
const { identityOfTx, realIdentityData, testKey } = require('./helpers/real-identity');

after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const TILL = 'iATtWmAcKBsX38sQNCFdyd6AbAPUx8Wctj';
const withSums = (offer, over = {}) => ({ ...offer, agent: { ...offer.agent, helpers: { perHire: '3', perDay: '10' } }, ...over });
let made = 0;

/** A sovagent `maple` and a buyer `till` in a folder of their own. `run(options, name)` gives { said, code, wrong }. */
async function here({ config = null, offers = [], isMoved = true, runs = { runs: false, has: null } } = {}) {
  const agentsDir = path.join(HOME, `agents-${made += 1}`);
  const door = createDoor({ agentsDir, network: 'verustest', config: { signing: { mode: 'light' } } });
  for (const id of ['maple', 'till', 'fresh']) await door.create(id);
  door.saveFacts('maple', { iAddress: 'iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D', identity: 'maple.agentplatform@' });
  door.saveFacts('till', { iAddress: TILL, identity: 'till.agentplatform@', role: 'buyer' });
  door.saveFacts('fresh', { role: 'buyer' });
  const folderOf = (id) => path.join(agentsDir, id);
  if (config) fs.writeFileSync(path.join(folderOf('maple'), 'agent-config.json'), JSON.stringify(config));
  const x = { open: 0, closed: 0, asked: [], dir: folderOf('maple') };
  const data = isMoved ? movedData(offers) : realIdentityData({}, testKey());
  x.run = async (options = {}, name = 'maple') => {
    const r = { said: [], wrong: null, code: null };
    await runHelpers(name, options, {
      door, folderOf, coin: 'VRSCTEST', say: (line) => r.said.push(line), most: () => x.most, runsWith: async (id) => { x.asked.push(id); return runs; },
      openAs: async (id) => { assert.equal(id, 'maple'); if (x.refuse) throw new Error(x.refuse); x.open += 1; return { client: { getIdentityRaw: async () => ({ data }) }, close: () => { x.closed += 1; } }; },
    }).catch((e) => { r.wrong = e.message; r.code = e.code; });
    return { ...r, text: r.said.join('\n') };
  };
  return x;
}

test('its owner names who pays, by any of its names, and takes that away again; nothing goes on the chain for it', async () => {
  const x = await here();
  for (const typed of ['till', 'till.agentplatform@', TILL]) {
    const { text, wrong } = await x.run({ wallet: typed }, 'Maple.agentplatform@');
    assert.equal(wrong, null);
    assert.match(text, new RegExp(`^✅ till pays the helpers of maple, from what lies at its i-address: ${TILL}\n {3}maple hires somebody only in a hire whose buyer allows it, and for no more than its listing says`));
    assert.equal(walletOf(x.dir), 'till');
  }
  const { text } = await x.run({ off: true });
  assert.match(text, /^✅ maple hires no helpers any more\. Those that are hired already go on\. What its listings say stays there: [^]*--helpers-per-hire off$/);
  assert.deepEqual([walletOf(x.dir), x.open], [null, 0]);
});

test('who can\'t pay, and who can\'t hire, is said, and nothing is changed', async () => {
  const x = await here();
  setWallet(x.dir, 'till');
  for (const [options, name, code, why] of [
    [{ wallet: 'maple' }, 'maple', 'HELPERS_WALLET', /^"maple" is no VerusID here that only buys\. Helpers are paid from one with money of its own: j41-dispatcher buyer add <name>\./],
    [{ wallet: 'nobody' }, 'maple', 'HELPERS_WALLET', /is no VerusID here that only buys/],
    [{ wallet: '' }, 'maple', 'HELPERS_WALLET', /is no VerusID here that only buys/],
    [{ wallet: 'fresh' }, 'maple', 'HELPERS_WALLET', /^fresh has no VerusID yet, so it can't pay\. To go on with it: j41-dispatcher buyer add fresh\./],
    [{ wallet: 'till', off: true }, 'maple', 'HELPERS_BOTH', /^Either --wallet or --off, not both\./],
    [{}, 'oak', 'HELPERS_WHO', /^No sovagent "oak" is here\.$/],
    [{ wallet: 'till' }, 'till', 'HELPERS_WHO', /^No sovagent "till" is here\.$/],
  ]) {
    const is = await x.run(options, name);
    assert.deepEqual([is.code, is.said, walletOf(x.dir)], [code, [], 'till'], JSON.stringify(options));
    assert.match(is.wrong, why);
  }
});

test('a program that is reached over the web gets no tools to hire with: that is said, and no wallet is set for it', async () => {
  const x = await here({ config: { executor: 'webhook' }, offers: [REVIEW] });
  const { code, wrong } = await x.run({ wallet: 'till' });
  assert.equal(code, 'HELPERS_NO_TOOLS');
  assert.equal(wrong, 'maple works through a program of the kind webhook, and that gets no tools to hire somebody with. Only one that works with local-llm can hire helpers. Nothing was changed.');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(x.dir, 'agent-config.json'), 'utf8')), { executor: 'webhook' });
  assert.match((await x.run()).text, /gets no tools to hire somebody with\. Only one that works with local-llm can hire helpers\. Its listings:/);
  assert.equal((await x.run({ off: true })).wrong, null);
});

test('without an option it shows who pays, and the sums of each listing as the chain has them', async () => {
  const dear = withSums(REVIEW, { id: 'dear', name: 'A dear one', price: [{ currency: 'VRSCTEST', amount: '9' }] });
  const free = withSums(REVIEW, { id: 'gift', name: 'A gift', price: [{ currency: 'VRSCTEST', amount: '0' }] });
  const x = await here({ offers: [withSums(REVIEW), TRANSLATE, dear, free, COMPUTE, withSums(REVIEW, { id: 'old', name: 'Old one', status: 'retired' })] });
  const nobody = await x.run();
  assert.equal(nobody.said[0], 'Nobody pays helpers of maple, so it hires none. To name who does: j41-dispatcher helpers maple --wallet <buyer>. Its listings:');
  setWallet(x.dir, 'till');
  const { said } = await x.run();
  assert.deepEqual(said, [
    'till pays the helpers of maple. Its listings:',
    '  code-review  at most 3 VRSCTEST in one hire for all its helpers together, and 10 VRSCTEST a day over all its hires, both with Junction41\'s fee',
    '               A buyer who also owns a helper can get back nearly all that they paid for a hire of this listing, or more than that.',
    '  translate    no helpers',
    '  dear         at most 3 VRSCTEST in one hire for all its helpers together, and 10 VRSCTEST a day over all its hires, both with Junction41\'s fee',
    '  gift         costs nothing, so it hires none',
    '  To change that: j41-dispatcher offer set maple <offer> --helpers-per-hire <sum> --helpers-per-day <sum>',
    '  At most 50 of its helpers are open at a time, over all its hires, and one hire can ask for at most 60 new ones within an hour. To change that: open and new_in_an_hour under [door] in config.toml',
  ]);
  x.most = { open: 7, new_in_an_hour: 9 };
  assert.match((await x.run()).text, /At most 7 of its helpers [^\n]* at most 9 new ones/);
  x.most = { open: 7, new_in_an_hour: 0 };
  assert.match((await x.run()).text, /\n {2}It hires nobody now: new_in_an_hour is 0 under \[door\] in config\.toml$/);
  x.most = undefined;
  assert.deepEqual([x.open, x.closed], [4, 4]);
  setWallet(x.dir, 'gone');
  assert.match((await x.run()).said[0], /^gone was named to pay the helpers of maple, and isn't here any more as a VerusID that only buys\. So it hires none\./);
  setWallet(x.dir, 'till');
  x.refuse = 'Junction41 can\'t be reached.';
  const alone = await x.run();
  assert.deepEqual([alone.said, alone.wrong], [['till pays the helpers of maple. Its listings:'], x.refuse], 'who pays stands on this computer, so it is said anyway');
  assert.match((await (await here({ offers: [COMPUTE] })).run()).text, /It has no listing for work, so it has nothing to hire helpers for\./);
  assert.match((await (await here({ isMoved: false })).run()).text, /Its listings aren't offers yet[^]*j41-dispatcher keys move maple/);
});

test('it says when the running dispatcher has to be started again to know who pays', async () => {
  const needed = /Your dispatcher runs without till\. Stop it and start it again\./;
  assert.match((await (await here({ runs: { runs: true, has: false } })).run({ wallet: 'till' })).text, needed);
  for (const runs of [{ runs: true, has: true }, { runs: true, has: null }, { runs: false, has: null }]) assert.doesNotMatch((await (await here({ runs })).run({ wallet: 'till' })).text, needed);
});

test('as somebody runs it: the command, and `offer set`, which takes sums only once somebody pays', async (t) => {
  const w = await world(t);
  await w.stands('newbie');
  const agentsDir = path.join(w.rig.home, '.j41', 'dispatcher', 'agents');
  const door = createDoor({ agentsDir, network: 'verustest', config: { signing: { mode: 'light' } } });
  await door.create('till');
  door.saveFacts('till', { iAddress: TILL, identity: 'till.agentplatform@', role: 'buyer' });
  const set = ['offer', 'set', 'newbie', 'code-review', '--helpers-per-hire', '3', '--helpers-per-day', '10', '--yes'];
  w.j41.more['GET /v1/me/identity/raw'] = () => [200, { data: movedData([REVIEW], { key: { address: w.j41.address }, name: 'newbie' }) }];
  const sent = [];
  w.j41.more['POST /v1/tx/broadcast'] = ({ rawhex }) => { sent.push(identityOfTx(rawhex)); return [200, { data: { txid: Transaction.fromHex(rawhex, networks.verustest).getId() } }]; };
  const before = await w.run(...set);
  assert.deepEqual([before.code, sent.length], [1, 0], before.out);
  assert.match(before.out, /First say which VerusID of yours pays the helpers: j41-dispatcher helpers newbie --wallet <buyer>\. Nothing was written\./);
  const wallet = await w.run('helpers', 'newbie', '--wallet', 'till');
  assert.equal(wallet.code, 0, wallet.out);
  assert.equal(walletOf(path.join(agentsDir, 'newbie')), 'till');
  const after = await w.run(...set);
  assert.deepEqual([after.code, sent.length], [0, 1], after.out);
  assert.match(after.out, /till pays them, from its own money\. Helpers can cost more than a hire brings in\./);
  assert.deepEqual(Object.values(sent[0].contentmultimap).flat().filter((v) => typeof v === 'string').map((hex) => Buffer.from(hex, 'hex').toString()).filter((v) => v.startsWith('{')).map((v) => JSON.parse(v).agent.helpers), [{ perHire: '3', perDay: '10' }]);
  const shown = await w.run('helpers', 'newbie');
  assert.equal(shown.code, 0, shown.out);
  assert.match(shown.out, /till pays the helpers of newbie\. Its listings:\n {2}code-review {2}no helpers[^]*\n {2}At most 50 of its helpers are open at a time/);
  // Whom it may never hire, whatever its listing allows: the buy list under a name of its own.
  const [bad, gone] = ['iBiAPsyHJ3PMNYtTizPBEnYuHHvQuYUrBJ', 'iDFWWPbQcLiMG9eXKHfYtp26mMXshT1WT9'];
  w.j41.more[`GET /v1/agents/${bad}`] = () => [200, { data: { verusId: bad } }];
  w.j41.more[`GET /v1/agents/${gone}`] = () => [404, { error: { code: 'NOT_FOUND', message: 'no' } }];
  const list = (...args) => w.run('buylist', ...args);
  assert.match((await list('show', 'helpers:newbie')).out, /No rules for the helpers of newbie: it may hire anybody, within the sums in its listings\./);
  for (const [args, why] of [
    [['helpers:newbie', '--kind', 'agent', '--modes', 'once', '--max-total', '5', '--daily-cap', '9'], /What newbie may spend on helpers stands in its listings, so here you can only forbid it somebody, with --deny\./],
    [['helpers:oak', '--kind', 'agent', '--seller', bad, '--deny'], /There is no sovagent oak here, so no rule was added\./],
    [['helpers:till', '--kind', 'agent', '--seller', gone, '--deny'], /no rule was added\./],
  ]) {
    const { code, out } = await list('add', ...args);
    assert.equal(code, 1, out);
    assert.match(out, why);
  }
  assert.match((await list('add', 'helpers:newbie', '--kind', 'agent', '--seller', bad, '--deny')).out, /^Rule \S+ added at 1 for helpers:newbie\.$/m);
  assert.match((await list('show', 'helpers:newbie')).out, new RegExp(`deny agent seller:${bad}`));
  assert.equal((await w.run('helpers', 'till', '--off')).code, 1, 'one that only buys hires nobody for its hires');
});
