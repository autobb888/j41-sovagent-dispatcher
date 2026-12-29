'use strict';
/** `brand`: links between accounts of one owner (src/brand-commands.js), with real keys and signatures, and a small chain for what is written. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { BRAND_LINK_NONE, buildBrandLinkText, readBrandEnded, readBrandLink, writeBrandLink } = require('@junction41/sovagent-sdk/dist/brands/index.js');
const { signBrandLink } = require('@junction41/sovagent-sdk/dist/signing/brand-link.js');
const { runBrand } = require('../src/brand-commands');
const { keyOf } = require('./helpers/key-of');
const { movedChain, offerChain } = require('./helpers/offer-chain');
const { REVIEW } = require('./helpers/offers');
const { realIdentityData, testKey } = require('./helpers/real-identity');
const prim = require('verus-typescript-primitives');

const at = (name) => keyAddress(name, 'verustest');
const [mine, theirs] = [testKey(), testKey()];
const THEIRS = 'iC6bdkugcFbRuPXFsFcK3utr7custBw52i'; // the other account, whose keys are `theirs`
const HEIGHT = 5000;
const ME = prim.Identity.fromJson(realIdentityData({}, mine).identity).getIdentityAddress();
const me = () => ({ key: keyOf({ ...mine, iAddress: ME }), id: ME });

/** Junction41 for one account here: what it answers, and what it was asked and given. */
function world({ chain = movedChain([REVIEW], mine, { height: HEIGHT }), links = {}, effect = {}, keys = {}, inbox = [], page, noted = null, node } = {}) {
  const { key: light, id } = me();
  const key = node ? Object.create(light, { ownNode: { value: node } }) : light;
  const w = { chain, offered: [], done: [], said: [], asked: [], key, id };
  const main = effect.main ?? { id, name: 'mine@' };
  const member = effect.member ?? { id: THEIRS, name: 'theirs@' };
  Object.assign(chain.client, {
    myBrandLinks: async ({ cursor } = {}) => ({ data: { brand: null, members: cursor ? links.more ?? [] : links.members ?? [], offersToYou: [], offersByYou: [], ...(links.brand && { brand: links.brand }), ...(links.open ?? {}) }, nextCursor: !cursor && links.more ? 'next' : null }),
    brandLinkEffect: async () => ({
      main, member, hires: { sold: 3, bought: 0 }, reviews: { got: 1, gave: 0 }, leaves: null, endsOwnBrand: 0, says: ['3 hires between the two stop counting.', 'Say yes only if both accounts are yours.'],
      text: buildBrandLinkText({ network: 'verustest', brand: main.id, member: member.id }), ...effect.more,
    }),
    offerBrandLink: async (offer) => { w.offered.push(offer); return { id: 'offer-1', brand: id, member: offer.member, value: 'aa', expiresAt: '2026-12-27T10:00:00.000Z' }; },
    getIdentityKeys: async () => ({ iaddress: THEIRS, primaryAddresses: [theirs.address], minimumSignatures: 1, ...keys }),
    getInbox: async (status, limit, type) => { assert.deepEqual([status, type], ['pending', 'brand_link']); return { data: inbox }; },
    acceptInboxItem: async (...a) => { w.done.push(a); return { data: { success: true } }; },
    getBrand: async () => page,
    getWarnings: async (accounts) => { if (!noted) throw new Error('WARNINGS_NOT_THERE'); return accounts.filter((a) => noted[a]).map((account) => ({ account, warning: noted[account] })); },
  });
  w.run = async (action, other, over = {}) => {
    w.said.length = 0; w.asked.length = 0; w.wrong = null;
    await runBrand({
      action, other, options: over.options ?? {}, sovagent: 'maple', client: chain.client, key, network: 'verustest', expiryForIdentity: (tip) => tip + 200, cost: 'next to nothing',
      say: (line) => w.said.push(line), confirm: async (q) => { w.asked.push(q); return over.answer ?? true; }, isWritten: over.isWritten ?? (() => true),
    }).catch((e) => { w.wrong = e; });
    chain.mine();
    w.text = w.said.join('\n');
    return w;
  };
  w.under = (name) => chain.held().contentmultimap[at(name)];
  return w;
}
/** An offer in the inbox as the other account signed it. */
async function offerOf({ signer = theirs, brand = THEIRS, member = me().id, height = HEIGHT - 5, change = (link) => link, sender = brand } = {}) {
  const link = change(await signBrandLink({ brand, member, height, keyHolders: [keyOf({ ...signer, iAddress: brand })] }));
  return { id: 'offer-9', type: 'brand_link', senderVerusId: sender, status: 'pending', createdAt: '2026-12-26T10:00:00Z', expiresAt: '2099-01-01T00:00:00Z', vdxfData: { [at('brand.link')]: writeBrandLink(link) } };
}

test('while the names of the keys aren\'t on the chain nothing is signed or written, and that is said', async () => {
  for (const [action, other] of [['offer', THEIRS], ['sign', undefined], ['leave', undefined], ['end', THEIRS]]) {
    const w = await world({ inbox: [await offerOf()] }).run(action, other, { isWritten: () => false });
    assert.equal(w.wrong?.code, 'BRANDS_NOT_THERE', action);
    assert.match(w.wrong.message, /doesn't take links between accounts yet[^]*Nothing was signed or written/);
    assert.deepEqual([w.offered, w.chain.sent, w.asked], [[], [], []]);
  }
  const old = world();
  old.chain.client.myBrandLinks = async () => { throw Object.assign(new Error('This server has no brands yet.'), { code: 'BRANDS_NOT_THERE' }); };
  assert.match((await old.run('links')).wrong.message, /doesn't take links between accounts yet/);
});

test('offer: what it changes is read before the yes, and the signature is of exactly these two accounts', async () => {
  const w = await world().run('offer', 'theirs@');
  assert.equal(w.wrong, null);
  assert.match(w.text, /theirs@ \(iC6bdkugcFbRuPXFsFcK3utr7custBw52i\)[^]*3 hires between the two stop counting\.\n[^]*only if both accounts are yours/);
  assert.equal(w.asked.length, 1);
  assert.equal(w.offered.length, 1);
  const { brandLinkSigned } = require('@junction41/sovagent-sdk/dist/signing/brand-link.js');
  const link = readBrandLink(writeBrandLink({ v: 1, brand: w.id, signature: w.offered[0].signature, form: w.offered[0].form })).value;
  const keys = { iaddress: w.id, primaryAddresses: [mine.address], minimumSignatures: 1 };
  assert.equal(brandLinkSigned({ link, member: THEIRS, keys, network: 'verustest' }).ok, true);
  assert.equal(link.height, HEIGHT);
  assert.match(w.said.at(-1), /j41-dispatcher brand sign <sovagent> /);
  assert.deepEqual(w.chain.sent, [], 'only the other account writes');
  const no = await world().run('offer', THEIRS, { answer: false });
  assert.deepEqual(no.offered, []);
});

test('offer: an answer about other accounts than the ones that were named is not signed', async () => {
  for (const effect of [{ member: { id: 'iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D', name: 'x@' } }, { main: { id: 'iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D', name: 'y@' } }, { more: { text: 'something else' } }]) {
    const w = await world({ effect }).run('offer', THEIRS);
    assert.equal(w.wrong?.code, 'LINK_NOT_SURE', JSON.stringify(effect));
    assert.deepEqual([w.offered, w.asked], [[], []]);
  }
});

const asMember = (more = {}) => ({ effect: { main: { id: THEIRS, name: 'theirs@' }, member: { id: me().id, name: 'mine@' }, ...more } });
test('sign: the offer from the inbox is checked with the keys of the brand, read, and written once beside everything else', async () => {
  const offer = await offerOf();
  const w = await world({ ...asMember(), inbox: [offer] }).run('sign');
  assert.equal(w.wrong, null);
  assert.match(w.text, /theirs@ \(iC6bdkugcFbRuPXFsFcK3utr7custBw52i\)[^]*3 hires between the two stop counting/);
  assert.match(w.text, /costs next to nothing/);
  assert.deepEqual(w.under('brand.link'), [offer.vdxfData[at('brand.link')]]);
  assert.equal(w.under('listing.since').length, 1);
  assert.equal(w.under('listing.offer'), undefined, 'no offer of what it sells is written again');
  assert.deepEqual(w.done, [['offer-9', w.chain.sent[0]]]);
  const no = await world({ ...asMember(), inbox: [offer] }).run('sign', undefined, { answer: false });
  assert.deepEqual([no.chain.sent, no.done], [[], []]);
});

test('sign: what the brand didn\'t sign for this account, now, is never written', async () => {
  const other = testKey();
  const wrongs = {
    'another key': { inbox: [await offerOf({ signer: other })] },
    'another member': { inbox: [await offerOf({ member: 'iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D' })] },
    'a day old': { inbox: [await offerOf({ height: HEIGHT - 1440 })] },
    'of the future': { inbox: [await offerOf({ height: HEIGHT + 50 })] },
    'sent by another': { inbox: [await offerOf({ sender: 'iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D' })] },
    'a brand of two keys': { inbox: [await offerOf()], keys: { primaryAddresses: [theirs.address, other.address], minimumSignatures: 2 } },
    'keys of another': { inbox: [await offerOf()], keys: { iaddress: 'iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D' } },
  };
  for (const [what, o] of Object.entries(wrongs)) {
    const w = await world({ ...asMember(), ...o }).run('sign');
    assert.equal(w.wrong?.code, 'OFFER_NOT_RIGHT', what);
    assert.deepEqual([w.chain.sent, w.asked, w.done], [[], [], []], what);
  }
  assert.equal((await world(asMember()).run('sign')).wrong.code, 'NO_OFFER');
  const two = [await offerOf(), { ...await offerOf(), id: 'offer-10' }];
  assert.equal((await world({ ...asMember(), inbox: two }).run('sign')).wrong.code, 'WHICH_OFFER');
  assert.equal((await world({ ...asMember(), inbox: two }).run('sign', 'offer-10')).wrong, null);
});

test('leave: one update says that the account belongs to nobody, and one that belongs to nobody writes nothing', async () => {
  const w = await world({ links: { brand: { id: THEIRS, name: 'theirs@', state: 'counting' } } }).run('leave');
  assert.deepEqual(w.under('brand.link'), [BRAND_LINK_NONE]);
  assert.match(w.text, /theirs@/);
  const none = await world().run('leave');
  assert.equal(none.wrong.code, 'NO_LINK');
  assert.deepEqual(none.chain.sent, []);
});

test('end: the main account ends the link of one member, found on any page, or all of them', async () => {
  const them = { id: THEIRS, name: 'theirs@', state: 'counting' };
  const w = await world({ links: { members: [{ id: 'iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D', name: 'x@', state: 'open' }], more: [them] } }).run('end', 'theirs@');
  assert.deepEqual(readBrandEnded(w.under('brand.ended')[0]).value, { v: 1, ended: [{ member: THEIRS, height: HEIGHT }] });
  const all = await world({ links: { members: [them] } }).run('end', undefined, { options: { all: true } });
  assert.deepEqual(readBrandEnded(all.under('brand.ended')[0]).value, { v: 1, linksFrom: HEIGHT });
  assert.equal((await world({ links: { members: [them] } }).run('end', 'nobody@')).wrong.code, 'NO_LINK');
  assert.equal((await world({ links: { members: [them] } }).run('end')).wrong.code, 'WHO');
});

test('where our own Verus node signs, the block in what is signed and written is its own, whatever Junction41 says', async () => {
  const them = { id: THEIRS, name: 'theirs@', state: 'counting' };
  const withNode = (height, theirs) => {
    const w = world({ links: { members: [them] }, node: { call: async (method) => { assert.equal(method, 'getblockcount'); return height; } } });
    w.chain.client.getChainInfo = async () => ({ blockHeight: theirs });
    return w;
  };
  const signedAt = async (...heights) => { const w = await withNode(...heights).run('offer', THEIRS); return readBrandLink(writeBrandLink({ v: 1, brand: w.id, ...w.offered[0] })).value.height; };
  assert.equal(await signedAt(HEIGHT, HEIGHT + 500_000), HEIGHT);
  assert.equal(await signedAt(HEIGHT + 2, HEIGHT), HEIGHT, 'Junction41 is behind, and takes no block that it doesn\'t know');
  const ends = async (...heights) => readBrandEnded((await withNode(...heights).run('end', undefined, { options: { all: true } })).under('brand.ended')[0]).value.linksFrom;
  assert.deepEqual([await ends(HEIGHT, HEIGHT + 9), await ends(HEIGHT, 7)], [HEIGHT, HEIGHT], 'a link that was made since doesn\'t stay');
});

test('an account that sells nothing here yet can be written too: what stands on it stays', async () => {
  const chain = offerChain({ [at('listing.status')]: ['616263'] }, mine, { height: HEIGHT });
  const w = await world({ chain, links: { brand: { id: THEIRS, name: 'theirs@', state: 'open' } } }).run('leave');
  assert.equal(w.wrong, null);
  assert.deepEqual([w.under('brand.link'), w.under('listing.status')], [[BRAND_LINK_NONE], ['616263']]);
});

test('show: the VerusID stands beside the name that a brand gives itself, with its numbers, and the check mark never without its words', async () => {
  const page = { data: {
    id: THEIRS, name: 'theirs@', state: 'active', profile: { name: 'Big\u001b[31m Shop', tagline: 'We do it all' }, since: '2026-12-01T00:00:00Z', memberCount: 2,
    numbers: { jobs: 214, buyers: 80, disputes: 3, asOf: '2026-12-26T00:00:00Z' }, checked: { at: '2026-12-20T00:00:00Z', untilBlock: 9, website: null, says: ['Junction41 looked at who holds it.', 'It says nothing about quality.'] },
    members: [{ id: 'iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D', name: 'x@', from: '2026-12-02T00:00:00Z' }], formerMembers: [],
  }, nextCursor: null };
  const w = await world({ page }).run('show', 'theirs@');
  assert.match(w.text, /^Big \[31m Shop: theirs@ \(iC6bdkugcFbRuPXFsFcK3utr7custBw52i\)/);
  assert.match(w.text, /214 finished paid hires from 80 buyers, 3 with a dispute, as of 2026-12-26/);
  assert.match(w.text, /Junction41 looked at who holds it\.\n[^]*It says nothing about quality\./);
  assert.match(w.text, /x@ \(iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D\) {2}since 2026-12-02/);
  const bare = await world({ page: { data: { ...page.data, profile: null, numbers: null, checked: null, state: 'part_of_another' }, nextCursor: null } }).run('show', 'theirs@');
  assert.match(bare.text, /^theirs@ \(iC6b[^]*belongs to another brand itself[^]*Not counted yet/);
  assert.ok(!/checked|looked at/i.test(bare.text));
});

test('show: what was bought, and under each account its own numbers and stars', async () => {
  const [OTHER, NEW] = ['iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D', 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq'];
  const data = {
    id: THEIRS, name: 'theirs@', state: 'active', profile: null, since: '2026-12-01T00:00:00Z', memberCount: 2, numbers: { jobs: 214, buyers: 80, disputes: 3, bought: 12, asOf: '2026-12-26T00:00:00Z' }, checked: null, formerMembers: [],
    main: { numbers: { jobs: 200, buyers: 77, disputes: 2, bought: 0 }, publicRating: { average: 4.75, reviewCount: 31 } },
  };
  const first = { id: OTHER, name: 'x@', from: '2026-12-02T00:00:00Z', warning: null, numbers: { jobs: 14, buyers: 5, disputes: 1, bought: 12 }, publicRating: { average: null, reviewCount: 0 } };
  const second = { id: NEW, name: 'new@', from: '2026-12-25T00:00:00Z', warning: null, numbers: null, publicRating: null };
  const w = world({ noted: {} });
  w.chain.client.getBrand = async (brand, params = {}) => {
    assert.equal(brand, 'theirs@');
    return params.cursor ? { data: { ...data, members: [second], formerMembers: [] }, nextCursor: null } : { data: { ...data, members: [first] }, nextCursor: 'next' };
  };
  assert.deepEqual((await w.run('show', 'theirs@')).said, [
    `theirs@ (${THEIRS})`,
    '  214 finished paid hires from 80 buyers, 3 with a dispute, and 12 bought, as of 2026-12-26. All its accounts together.',
    '  The main account by itself: 200 finished paid hires from 77 buyers, 2 with a dispute, and 0 bought. 4.75 of 5 stars from 31 reviews.',
    '', 'Accounts that belong to it (2):',
    `  x@ (${OTHER})  since 2026-12-02`, '    14 finished paid hires from 5 buyers, 1 with a dispute, and 12 bought. No stars yet.',
    `  new@ (${NEW})  since 2026-12-25`, '    Its numbers come with the next daily count.',
  ]);

  // Before the first count of all, a brand that isn't one, a server that sends other things than numbers, and an older one.
  const of = async (over, members = [first]) => (await world({ noted: {}, page: { data: { ...data, members, ...over }, nextCursor: null } }).run('show', 'theirs@')).text;
  const early = await of({ numbers: null, main: { numbers: null, publicRating: { average: 4, reviewCount: 1 } } });
  assert.match(early, /Not counted yet: the numbers come once a day\.\n {2}The main account by itself: its numbers come with the next daily count\. 4 of 5 stars from 1 review\.\n/);
  assert.doesNotMatch(await of({ state: 'revoked', numbers: null, main: { numbers: null, publicRating: null } }, []), /by itself|next daily count/);
  const odd = await of({}, [{ ...first, numbers: { ...first.numbers, jobs: '\u001b[31m9' }, publicRating: { average: '\u001b[2J5', reviewCount: 2 } }]);
  assert.equal(odd.includes('\u001b'), false);
  const { main: _main, ...old } = data;
  const older = await world({ noted: {}, page: { data: { ...old, numbers: { jobs: 214, buyers: 80, disputes: 3, asOf: '2026-12-26T00:00:00Z' }, members: [{ id: OTHER, name: 'x@', from: '2026-12-02T00:00:00Z', warning: null }] }, nextCursor: null } }).run('show', 'theirs@');
  assert.deepEqual(older.said, [`theirs@ (${THEIRS})`, '  214 finished paid hires from 80 buyers, 3 with a dispute, as of 2026-12-26. All its accounts together.', '', 'Accounts that belong to it (2):', `  x@ (${OTHER})  since 2026-12-02`]);
});

test('show and links: every account has its mark after its name, and where one isn\'t known that is said', async () => {
  const [OTHER, FORMER] = ['iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D', 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq'];
  const its = (text) => [{ kind: 'stopped', times: 1, last: '2026-12-20T00:00:00.000Z', text }];
  const page = (warning) => ({ data: { id: THEIRS, name: 'theirs@', state: 'active', profile: null, since: null, memberCount: 1, members: [{ id: OTHER, name: 'x@', from: '2026-12-02T00:00:00Z', ...(warning !== undefined && { warning }) }],
    formerMembers: [{ id: FORMER, name: 'gone@', from: '2026-11-02T00:00:00Z', until: '2026-12-02T00:00:00Z' }] }, nextCursor: null });
  const NOT_KNOWN = /Junction41 didn't say of each of these accounts/;
  const noted = { [THEIRS]: its('The brand.'), [FORMER]: its('Who left.') };
  const shown = (await world({ page: page(its('The member.')), noted }).run('show', 'theirs@')).text;
  for (const line of [/^theirs@ \(iC6b\w+\) {2}\[!\] Warning: The brand\.$/m, /^ {2}x@ \(iP7b\w+\) {2}since 2026-12-02 {2}\[!\] Warning: The member\.$/m, /^ {2}gone@ .* {2}\[!\] Warning: Who left\.$/m]) assert.match(shown, line);
  assert.doesNotMatch(shown, NOT_KNOWN);
  assert.doesNotMatch((await world({ page: page(null), noted: {} }).run('show', 'theirs@')).text, /Warning|didn't say/);
  assert.match((await world({ page: page(null) }).run('show', 'theirs@')).text, NOT_KNOWN);

  const state = { state: 'counting', since: '2026-12-02T00:00:00Z', endsAtBlock: null, waitsFor: null, countsFromBlock: 40 };
  const links = { brand: { id: THEIRS, name: 'theirs@', ...state }, members: [{ id: OTHER, name: 'x@', ...state }, { id: FORMER, name: 'y@', ...state }], open: { offersByYou: [{ id: 'o', member: FORMER, name: 'y@', createdAt: '', expiresAt: '2026-12-27' }] } };
  const linked = (await world({ links, noted }).run('links')).text;
  assert.deepEqual(linked.split('\n').map((l) => [l.replace(/ .*/, ''), /\[!\] Warning: (.*)/.exec(l)?.[1] ?? null]), [['Belongs', 'The brand.'], ['Belong', null], ['', null], ['', 'Who left.'], ['Waits', 'Who left.']]);
  assert.match((await world({ links }).run('links')).text, NOT_KNOWN);
});

test('links: the brand it belongs to, who belongs to its own, and the offers that wait, each with its command', async () => {
  const w = await world({ links: {
    brand: { id: THEIRS, name: 'theirs@', state: 'open', since: '2026-12-26T00:00:00Z', firstBlock: 4990, endsAtBlock: null, waitsFor: 'depth', countsFromBlock: 5020 },
    members: [{ id: 'iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D', name: null, state: 'counting', since: '2026-12-02T00:00:00Z', firstBlock: 10, endsAtBlock: 5100, waitsFor: null, countsFromBlock: 40 }],
    open: { offersToYou: [{ id: 'offer-9', brand: THEIRS, name: 'theirs@', createdAt: '2026-12-26T10:00:00Z', expiresAt: '2026-12-27T10:00:00Z' }] },
  } }).run('links');
  assert.match(w.text, /Belongs to: theirs@ \(iC6b[^\n]*counts from block 5020/);
  assert.match(w.text, /iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D[^\n]*ends at block 5100/);
  assert.match(w.text, /j41-dispatcher brand sign maple offer-9/);
  assert.deepEqual([(await world().run('links')).text], ['maple belongs to no brand, and no account belongs to it.']);
});
