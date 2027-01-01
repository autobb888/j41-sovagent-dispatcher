'use strict';
/** `brand offer <main> --all` (src/brand-all.js) against a Junction41 on this computer, with real keys, signatures and transactions (test/helpers/brand-world.js). */
const test = require('node:test');
const assert = require('node:assert/strict');
const { readBrandLink, writeBrandEnded, writeBrandLink } = require('@junction41/sovagent-sdk/dist/brands/index.js');
const { keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { signBrandLink } = require('@junction41/sovagent-sdk/dist/signing/brand-link.js');
const { Transaction, networks } = require('../src/verus-utxo-lib');
const { runBrand } = require('../src/brand-commands');
const { HEIGHT, brandWorld } = require('./helpers/brand-world');

const at = (name) => keyAddress(name, 'verustest');

/** The world, with `go()`: one run of the command. What it said comes back, and `asked`: each question with what stood above it. */
async function shop(t, names = ['shop', 'maple', 'oak', 'elm']) {
  const w = await brandWorld(names);
  t.after(w.close);
  w.stamps = new Map();
  w.locked = new Set();
  w.facts = {}; // what the folder of an account says otherwise
  const isIn = (txid) => Object.values(w.accounts).some(({ chain }) => chain.blocks.includes(txid));
  const here = {
    accounts: () => names.map((name) => ({ ...w.accounts[name], chain: undefined, ...w.facts[name] })),
    clientOf: async ({ id, iAddress, noKey }) => {
      w.asked.push(`${id} signs in`);
      if (noKey) throw Object.assign(new Error('The Verus node has no key for it.'), { code: noKey });
      return w.clientOf(Object.values(w.accounts).find((a) => a.iAddress === iAddress).id);
    },
    writing: async (id) => (w.locked.has(`${id} writes`) ? 'the dispatcher wrote on its identity just now.' : null),
    async lastSent(_, id) {
      const last = w.stamps.get(id);
      if (!last || !isIn(last.txid)) return last ?? null;
      w.stamps.delete(id);
      return { ...last, isIn: true };
    },
    async coins(client, id) {
      if (w.locked.has(id)) return { no: 'another command is using its wallet right now.' };
      const last = await here.lastSent(client, id);
      if (last && !last.isIn) return { no: 'a transaction of its wallet isn\'t in a block yet.' };
      w.locked.add(id);
      return { stamp: (is) => w.stamps.set(id, is), unstamp: (txid) => { if (w.stamps.get(id)?.txid === txid) w.stamps.delete(id); }, release: () => w.locked.delete(id) };
    },
  };
  w.go = async ({ yes = true, isWritten = () => true, meanwhile } = {}) => {
    const run = { said: [], asked: [] };
    const from = w.asked.length;
    run.isWell = await runBrand({
      action: 'offer', options: { all: true }, sovagent: 'shop', client: w.clientOf('shop'), key: w.main.key, network: 'verustest', expiryForIdentity: (tip) => tip + 200, cost: '0.0001 for each 128 bytes',
      say: (line) => run.said.push(line), confirm: async (question) => { run.asked.push({ question, above: run.said.join('\n') }); meanwhile?.(); return yes; }, isWritten, here,
    }).catch((e) => { run.wrong = e; });
    run.text = run.said.join('\n');
    run.calls = w.asked.slice(from);
    return run;
  };
  w.sent = (name) => w.accounts[name].chain.sent.length;
  w.links = (name) => w.written(name).map((hex) => readBrandLink(hex).value?.brand);
  return w;
}
const count = (list, what) => list.filter((x) => what.test(x)).length;

test('every account is offered a link, signed and written, once and after one question', async (t) => {
  const w = await shop(t);
  const run = await w.go();
  w.mine();
  assert.equal(run.wrong, undefined);
  assert.equal(run.isWell, true, run.text);
  assert.deepEqual(run.asked.map((q) => q.question), ['Link these 3 accounts to shop?']);
  for (const name of ['maple', 'oak', 'elm']) {
    assert.deepEqual([w.links(name), w.sent(name)], [[w.main.iAddress], 1], name);
    assert.equal(w.accounts[name].chain.held().contentmultimap[at('listing.offer')], undefined, 'nothing that adds up is written again');
  }
  assert.equal(w.sent('shop'), 0, 'the main account writes nothing');
  assert.deepEqual(w.offers.map((o) => [o.member.id, o.status]), [['maple', 'accepted'], ['oak', 'accepted'], ['elm', 'accepted']]);
  assert.match(run.text, /Linked now: 3 \(maple, oak, elm\)\. A link counts when 30 blocks are on top/);
  w.mine(30);
  assert.equal((await w.clientOf('shop').myBrandLinks()).data.members.every((m) => m.state === 'counting'), true);
});

test('before the question stands what each link costs: once what is the same, and beside its account what isn\'t', async (t) => {
  const w = await shop(t);
  w.effects = { oak: { sold: 4, bought: 1, leaves: { id: w.main.iAddress, name: 'old@' } }, elm: { ends: 3 } };
  const { asked: [{ above }], text } = await w.go();
  assert.equal(count(above.split('\n'), /belongs to the brand of shop@ from then on/), 1);
  assert.match(above, /\n(?: {2})?oak:\n +This many of your hires stop counting: 5 \(4 sold, 1 bought\)\.\n +You leave the brand of old@ with this\./);
  assert.match(above, /\n(?: {2})?elm:\n +This many of your hires stop counting: 0 [^\n]*\n +Your own brand ends with this: 3 accounts/);
  assert.match(above, /\n(?: {2})?maple:\n +This many of your hires stop counting: 0 \(0 sold, 0 bought\)\.\n(?! +You)/);
  for (const name of ['maple', 'oak', 'elm']) assert.ok(above.includes(`${name}@ (${w.accounts[name].iAddress})`), name);
  // What each really paid: its coin was 0.05.
  const paid = ['maple', 'oak', 'elm'].map((name) => 5_000_000 - Transaction.fromHex(w.accounts[name].chain.waiting, networks.verustest).outs.slice(1).reduce((sum, o) => sum + o.value, 0));
  assert.ok(above.includes(`about ${paid.reduce((a, b) => a + b, 0) / 1e8} VRSCTEST`), `${paid}: ${above}`);
  assert.match(above, /hires between two accounts whose links don't count yet/, 'Junction41\'s numbers leave those out');
  assert.match(text, /Left out:\n +shop: it is the main account itself/);

  const same = await shop(t, ['shop', 'maple', 'oak']);
  const { asked: [{ above: alike }] } = await same.go({ yes: false });
  assert.equal(count(alike.split('\n'), /stop counting: 0/), 1, 'both cost the same');
});

test('one account alone: its hires with others that wait for their link are named only where there are such', async (t) => {
  const w = await shop(t, ['shop', 'maple']);
  assert.doesNotMatch((await w.go({ yes: false })).text, /links don't count yet/);
  const two = await shop(t, ['shop', 'maple', 'oak']);
  two.facts.oak = { key: null };
  assert.doesNotMatch((await two.go()).text, /links don't count yet/);
  two.mine();
  two.facts = {};
  assert.match((await two.go({ yes: false })).text, /links don't count yet/, 'maple\'s isn\'t deep enough yet');
});

test('a no signs nothing, offers nothing and writes nothing', async (t) => {
  const w = await shop(t);
  const run = await w.go({ yes: false });
  assert.match(run.text, /Nothing was signed or written/);
  assert.deepEqual([run.isWell, w.offers, w.sent('maple') + w.sent('oak') + w.sent('elm')], [true, [], 0]);
});

test('who can\'t or needn\'t be linked is left out, each with why, and isn\'t asked to sign', async (t) => {
  const w = await shop(t, ['shop', 'belongs', 'gone', 'hosted', 'keyless', 'moved', 'unnamed', 'twin', 'maple']);
  w.facts = { gone: { key: null }, hosted: { key: null }, keyless: { key: null }, moved: { key: null }, unnamed: { key: null }, twin: { key: null }, maple: { key: null } };
  await w.go();
  w.mine();
  assert.deepEqual(w.links('belongs'), [w.main.iAddress]);
  w.revoked.add('gone');
  w.facts = { hosted: { isGuest: true }, keyless: { key: null }, moved: { noKey: 'NODE_NO_KEY' }, unnamed: { identity: undefined, iAddress: undefined }, twin: { iAddress: w.accounts.maple.iAddress, key: w.accounts.maple.key } };
  const run = await w.go();
  for (const line of [/^ +shop: it is the main account itself\.?$/m, /^ +belongs: linked already, counts from block 5031$/m, /^ +gone: it is revoked/m, /^ +hosted: it is run here for somebody else/m, /^ +keyless: its key isn't here/m, /^ +moved: nobody signs for it here\. The Verus node has no key/m, /^ +unnamed: it isn't registered yet/m]) assert.match(run.asked[0].above, line);
  assert.deepEqual([run.asked[0].question, w.links('maple').length + w.sent('maple')], ['Link twin to shop?', 1], 'one VerusID in two folders is linked once');
  assert.match(run.text, /^ +maple: it is the same VerusID as twin/m);
  assert.deepEqual(['gone', 'hosted', 'keyless', 'unnamed', 'shop', 'belongs'].filter((id) => run.calls.includes(`${id} signs in`)), []);
  assert.equal(run.isWell, true, 'nothing went wrong');
});

test('the same command again offers nothing twice and writes nothing twice, at any time', async (t) => {
  const w = await shop(t);
  await w.go();
  const nothing = async (when, why) => {
    const run = await w.go();
    assert.deepEqual([run.isWell, run.asked, w.offers.length, w.sent('maple'), w.sent('oak'), w.sent('elm')], [true, [], 3, 1, 1, 1], `${when}: ${run.text}`);
    assert.match(run.text, why, when);
    assert.match(run.text, /There is nothing to link/);
  };
  await nothing('before the block', /maple: its link was sent already \([0-9a-f]{64}\)[^]*oak: [^]*elm: its link was sent already/);
  w.readsUpTo = w.tip();
  w.mine();
  await nothing('its block is just there', /maple: its link is in a block \([0-9a-f]{64}\)/);
  await nothing('Junction41 hasn\'t read the block', /maple, oak, elm: its link stands on its VerusID/);
  w.readsUpTo = Infinity;
  await nothing('it has', /maple, oak, elm: linked already/);
});

test('cut off between the offer and the write: the open offer is taken up again', async (t) => {
  const w = await shop(t, ['shop', 'maple', 'oak']);
  w.onSend = (name) => (name === 'maple' ? 'refuse' : null);
  const first = await w.go();
  assert.deepEqual([first.isWell, w.offers.map((o) => o.status), w.sent('maple'), w.sent('oak')], [false, ['pending', 'accepted'], 0, 1], first.text);
  assert.match(first.text, /Not linked: 1\n +maple: [^\n]*the network said no/);
  w.onSend = () => null;
  w.mine();
  const again = await w.go();
  assert.deepEqual([again.isWell, w.offers.map((o) => o.status), w.sent('maple'), w.sent('oak')], [true, ['accepted', 'accepted'], 1, 1], again.text);
});

test('the offer of another brand that waits in the inbox is not the one that is written', async (t) => {
  const w = await shop(t, ['shop', 'maple', 'other']);
  const [brand, member] = [w.accounts.other, w.accounts.maple];
  const { signature, form } = await signBrandLink({ brand: brand.iAddress, member: member.iAddress, height: HEIGHT, keyHolders: [brand.key] });
  await w.clientOf('other').offerBrandLink({ member: member.iAddress, signature, form });
  w.facts.other = { isGuest: true };
  const run = await w.go();
  w.mine();
  assert.deepEqual([run.isWell, w.links('maple'), w.offers.map((o) => o.status)], [true, [w.main.iAddress], ['pending', 'accepted']], run.text);
});

test('a link to another brand, or one that came too late to count, doesn\'t keep an account from its link', async (t) => {
  const w = await shop(t, ['shop', 'maple', 'oak', 'other']);
  const { other, maple, oak } = w.accounts;
  w.facts.other = { isGuest: true };
  const put = async (from, to, height) => { const link = writeBrandLink(await signBrandLink({ brand: from.iAddress, member: to.iAddress, height, keyHolders: [from.key] })); to.chain.elsewhere((content) => { content[at('brand.link')] = [link]; }); };
  await put(other, maple, HEIGHT);
  await put(w.main, oak, HEIGHT - 1440);
  w.stamps.set('maple', { txid: 'ab'.repeat(32), at: 1, kind: 'brand-link', brand: other.iAddress });
  const first = await w.go();
  assert.match(first.text, /maple: a transaction of its wallet isn't in a block yet/, 'what was sent is the link to the other brand');
  assert.match(first.text, /Linked now: 1 \(oak\)/);
  w.stamps.clear();
  w.mine();
  const again = await w.go();
  w.mine();
  assert.deepEqual([again.isWell, w.links('maple'), w.links('oak')], [true, [w.main.iAddress], [w.main.iAddress]], again.text);
});

test('who belongs already is found on every page', async (t) => {
  const w = await shop(t);
  await w.go();
  w.mine();
  w.stamps.clear();
  w.aPage = 1;
  assert.match((await w.go()).text, /maple, oak, elm: linked already/);
});

test('an open offer that is too old for the write, or that the main account didn\'t sign, is made anew', async (t) => {
  for (const change of [(w) => w.mine(1440 - 100), (w) => { w.mine(); w.offers[0].value = `${w.offers[0].value.slice(0, -40)}${'41'.repeat(20)}`; }, (w) => { w.mine(); w.offers[0].value = '00'; }]) {
    const w = await shop(t, ['shop', 'maple']);
    w.onSend = () => 'refuse';
    await w.go();
    w.onSend = () => null;
    change(w);
    const run = await w.go();
    w.mine();
    assert.deepEqual([run.isWell, w.offers.map((o) => o.status), w.links('maple')], [true, ['expired', 'accepted'], [w.main.iAddress]], run.text);
  }
});

test('the answer to a write got lost: the network is asked, and where it doesn\'t say, nothing is written again before that is known', async (t) => {
  const w = await shop(t, ['shop', 'maple']);
  w.onSend = () => 'lose';
  const run = await w.go();
  assert.equal(run.isWell, true, run.text);
  assert.deepEqual([w.offers[0].status, w.sent('maple')], ['accepted', 1]);

  const dark = await shop(t, ['shop', 'linden']); // no name from above: this computer still knows the writes of those, and waits for them
  dark.onSend = () => 'lose';
  dark.isSilent = true;
  const unknown = await dark.go();
  assert.equal(unknown.isWell, false);
  assert.match(unknown.text, /linden: it isn't known whether its write arrived \([0-9a-f]{64}\)/);
  dark.onSend = () => null;
  for (const step of [() => {}, () => dark.mine(), () => {}]) {
    step();
    const again = await dark.go();
    assert.deepEqual([again.asked, dark.offers.length, dark.sent('linden')], [[], 1, 1], again.text);
  }
});

test('the day\'s offers are used up: it says who is linked and who is left, still signs what is open, and goes on tomorrow', async (t) => {
  const w = await shop(t, ['shop', 'maple', 'oak', 'elm', 'fir']);
  w.onSend = (name) => (name === 'fir' ? 'refuse' : null);
  w.facts = { maple: { key: null }, oak: { key: null }, elm: { key: null } };
  await w.go(); // fir has an open offer now
  [w.facts, w.onSend, w.aDay] = [{}, () => null, 2];
  const run = await w.go();
  assert.match(run.text, /Linked now: 2 \(maple, fir\)/);
  assert.match(run.text, /Left for later: 2\. The same command goes on with them: j41-dispatcher brand offer shop --all\n +oak, elm: A brand can ask 2 times a day\. Go on tomorrow\./);
  assert.deepEqual([w.sent('oak'), w.sent('elm'), w.offers.length, run.isWell], [0, 0, 2, false]);
  assert.equal(count(run.calls, /POST \/v1\/me\/brand\/links/), 2, 'after the first no it asks no more');
  w.day = 'tomorrow';
  w.mine();
  const next = await w.go();
  assert.deepEqual([next.asked.map((q) => q.question), next.isWell, w.offers.length], [['Link these 2 accounts to shop?'], true, 4], next.text);
});

test('one that can\'t get an offer now, or whose write fails, doesn\'t stop the others', async (t) => {
  const w = await shop(t, ['shop', 'full', 'refused', 'busy', 'poor', 'bare', 'broken', 'maple']);
  w.isFull.add('full');
  w.onSend = (name) => (name === 'refused' ? 'refuse' : null);
  w.locked.add('busy');
  w.accounts.poor.chain.client.getUtxos = async () => ({ utxos: [{ txid: '22'.repeat(32), vout: 0, satoshis: 100, address: w.accounts.poor.pair.address }] });
  w.accounts.bare.chain.client.getUtxos = async () => ({ utxos: [] });
  w.facts.broken = { trouble: 'keys.json can\'t be read' };
  const run = await w.go();
  assert.equal(run.isWell, false);
  assert.match(run.asked[0].above, /Can't be linked now:\n +poor: Insufficient funds[^\n]*\n +bare: it has no coins to pay for the write with\. Send some to R\w+\.\n +broken: keys\.json can't be read/);
  assert.equal(run.asked[0].question, 'Link these 4 accounts to shop?');
  assert.match(run.text, /Linked now: 1 \(maple\)/);
  assert.match(run.text, /Left for later: 1\.[^\n]*\n +full: full@ has 20 open offers/);
  assert.match(run.text, /Not linked: 5\n +poor: [^\n]+\n +bare: [^\n]+\n +broken: [^\n]+\n +refused: [^\n]+\n +busy: another command is using its wallet/);
  assert.deepEqual(w.offers.map((o) => o.member.id), ['refused', 'maple'], 'no offer is spent on one that can\'t write');
  assert.equal(w.stamps.has('refused'), false, 'its coins are free again');
  assert.deepEqual([...w.locked], ['busy'], 'no wallet stays locked');
});

test('a write of the dispatcher that is on its way, or a payment, comes first', async (t) => {
  const w = await shop(t, ['shop', 'maple', 'oak']);
  w.locked.add('maple writes');
  w.stamps.set('oak', { txid: 'ab'.repeat(32), at: 1, kind: 'payment' });
  const run = await w.go();
  assert.deepEqual([run.isWell, run.asked, w.offers], [false, [], []]);
  assert.match(run.text, /maple: the dispatcher wrote on its identity just now[^]*oak: a transaction of its wallet isn't in a block yet/);
});

test('what the dispatcher writes while the question stands there comes first', async (t) => {
  const w = await shop(t, ['shop', 'maple', 'oak']);
  const run = await w.go({ meanwhile: () => w.locked.add('maple writes') });
  assert.match(run.text, /Not linked: 1\n +maple: the dispatcher wrote on its identity just now/);
  assert.deepEqual([run.isWell, w.offers.map((o) => o.member.id), w.sent('maple')], [false, ['oak'], 0]);
});

test('what was linked while the question stood there isn\'t linked again', async (t) => {
  const w = await shop(t, ['shop', 'maple', 'oak']);
  const other = async () => { const run = await w.go(); w.mine(); w.readsUpTo = w.tip() - 1; return run; };
  let first;
  const run = await w.go({ meanwhile: () => { first = other(); } }).then(async (is) => { await first; return is; });
  assert.deepEqual([w.offers.length, w.sent('maple'), w.sent('oak')], [2, 1, 1], run.text);

  const late = await shop(t, ['shop', 'maple']);
  const [{ iAddress: brand, key }, { iAddress: member, chain }] = [late.main, late.accounts.maple];
  const link = writeBrandLink(await signBrandLink({ brand, member, height: HEIGHT, keyHolders: [key] })); // by another program of the same owner
  late.readsUpTo = late.tip();
  const same = await late.go({ meanwhile: () => chain.elsewhere((content) => { content[at('brand.link')] = [link]; }) });
  assert.deepEqual([late.offers, late.sent('maple'), same.isWell], [[], 0, true], same.text);
  assert.match(same.text, /maple: it is linked by now/);
});

test('a link that the main account has ended is offered anew, and one that stands is looked for in the whole history', async (t) => {
  const w = await shop(t, ['shop', 'maple']);
  await w.go();
  w.mine();
  const ends = (value) => { w.mine(); w.main.chain.elsewhere((content) => { content[at('brand.ended')] = [writeBrandEnded(value)]; }); w.accounts.maple.chain.mine({ at: w.tip() }); };
  ends({ v: 1, ended: [{ member: w.accounts.maple.iAddress, height: HEIGHT + 1 }] });
  ends({ v: 1, ended: [{ member: w.main.iAddress, height: 1 }] }); // a later value, which says nothing about maple
  w.stamps.clear();
  const run = await w.go();
  assert.deepEqual([run.isWell, run.asked.length, w.offers.length, w.sent('maple')], [true, 1, 2, 2], run.text);
});

test('an answer that isn\'t about these two is not signed', async (t) => {
  const w = await shop(t, ['shop', 'maple', 'oak']);
  w.effects.maple = { more: { main: { id: w.accounts.oak.iAddress, name: 'shop@' } } };
  const run = await w.go();
  assert.match(run.text, /maple: Junction41's answer isn't about these two accounts/);
  assert.deepEqual([run.isWell, w.offers.map((o) => o.member.id)], [false, ['oak']]);
});

test('Junction41\'s words can\'t paint on the screen', async (t) => {
  const w = await shop(t, ['shop', 'maple', 'oak']);
  w.facts.oak = { trouble: 'Blue \u001b[34m words' };
  w.effects.maple = { more: { says: ['Red \u001b[31m words'] } };
  const { text } = await w.go();
  assert.match(text, /Red +\[31m words[^]*Blue +\[34m words/);
  assert.equal(text.includes('\u001b'), false);
});

test('without the names of the keys, or with a main account that belongs to another, nothing begins', async (t) => {
  const w = await shop(t, ['shop', 'maple', 'oak']);
  const not = await w.go({ isWritten: () => false });
  assert.equal(not.wrong?.code, 'BRANDS_NOT_THERE');
  assert.match(not.wrong.message, /Nothing was signed or written/);
  assert.deepEqual([not.calls, not.asked], [[], []]);
  w.more['GET /v1/me/brand/links'] = () => { throw Object.assign(new Error('The names of the keys aren\'t on the chain yet.'), { status: 409, code: 'BRANDS_NOT_THERE' }); };
  assert.equal((await w.go()).wrong?.code, 'BRANDS_NOT_THERE');
  w.more['GET /v1/me/brand/links'] = () => ({ data: { brand: { id: w.accounts.oak.iAddress, name: 'oak@', state: 'counting', since: '2026-12-02T00:00:00Z', firstBlock: 1, endsAtBlock: null, waitsFor: null, countsFromBlock: null }, members: [], offersToYou: [], offersByYou: [] }, nextCursor: null });
  const inOther = await w.go();
  assert.equal(inOther.wrong?.code, 'BRAND_IN_BRAND');
  assert.match(inOther.wrong.message, /shop belongs to the brand of oak@[^]*brand leave shop/);
  assert.deepEqual([w.offers, inOther.asked], [[], []]);
});
