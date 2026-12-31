'use strict';
/** `j41-dispatcher account` (src/account-commands.js), with real keys and transactions, and a small chain for what is written. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// A home of its own: what is entered about SovGuard on this computer counts here.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-account-test-'));
process.env.HOME = HOME;
os.homedir = () => HOME;
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));
const { readAccountPage, writeAccountPage, writeAccountSovguard } = require('@junction41/sovagent-sdk/dist/account/index.js');
const { PARENTS, keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const prim = require('verus-typescript-primitives');
const { runAccount, showOther } = require('../src/account-commands');
const { keyOf } = require('./helpers/key-of');
const { movedChain, offerChain } = require('./helpers/offer-chain');
const { REVIEW } = require('./helpers/offers');
const { asOurs, noneOfOurs, madeUpSovguard } = require('./helpers/made-up-sovguard');
const { realIdentityData, testKey } = require('./helpers/real-identity');

const at = (name) => keyAddress(name, 'verustest');
const mine = testKey();
const ME = prim.Identity.fromJson(realIdentityData({}, mine).identity).getIdentityAddress();
const PICTURE = Buffer.from('made-up picture');
const SHA = createHash('sha256').update(PICTURE).digest('hex');
const hexOf = (value) => Buffer.from(value, 'utf8').toString('hex');

/** An account of this computer. `content`: what stands on it. Without one it only buys and has nothing there. */
function world({ chain = offerChain({ [at('record.job')]: [hexOf('{}')] }, mine), picture = { bytes: PICTURE, type: 'image/png' } } = {}) {
  const w = { chain, said: [], asked: [], wrong: null };
  w.run = async (action, word, options = {}, { answer = true } = {}) => {
    Object.assign(w, { said: [], asked: [], wrong: null, is: null });
    const typed = { link: [], ...options };
    w.is = await runAccount({
      action, word, options: typed, id: 'maple', client: chain.client, key: keyOf({ ...mine, iAddress: ME }), network: 'verustest', expiryForIdentity: (tip) => tip + 200, cost: 'next to nothing',
      say: (line) => w.said.push(line), sayWhoReads: () => w.said.push('WHO READS'), confirm: async (q) => { w.asked.push(q); return answer; },
      fetchBytes: async () => { if (picture instanceof Error) throw picture; return picture; },
    }).catch((e) => { w.wrong = e; return null; });
    chain.mine();
    w.text = w.said.join('\n');
    return w;
  };
  w.pages = () => chain.updates.flatMap((u) => u.identity.contentmultimap[at('account.page')] ?? []);
  w.newest = () => readAccountPage(w.pages().at(-1)).value;
  w.word = () => chain.held().contentmultimap[at('account.sovguard')];
  return w;
}

test('a page is written under one key, shown whole before the yes, and read back from the history after later updates', async () => {
  const w = world();
  await w.run('page', undefined, { name: 'Maple', tagline: 'Buys maps', about: 'Two lines\nof it', contact: 'mail@example.org', link: ['docs=https://example.org/docs'], languages: 'de, en', picture: 'https://example.org/a.png' });
  assert.equal(w.wrong, null, w.wrong?.message);
  const page = { v: 1, name: 'Maple', tagline: 'Buys maps', about: 'Two lines\nof it', picture: { url: 'https://example.org/a.png', sha256: SHA }, contact: 'mail@example.org', links: [{ kind: 'docs', url: 'https://example.org/docs' }], languages: ['de', 'en'] };
  assert.deepEqual([w.newest(), w.asked.length, w.is.page], [page, 1, page]);
  const [reads, shown] = [w.said.indexOf('WHO READS'), w.text];
  assert.ok(reads >= 0 && reads < w.said.findIndex((l) => /will be/.test(l)), 'who can read it stands before the page');
  assert.match(shown, /Name: Maple\n {2}In one line: Buys maps\n {2}About: Two lines\n {6}of it\n {2}Picture: https:\/\/example\.org\/a\.png/);
  assert.equal(w.chain.held().contentmultimap[at('listing.displayname')], undefined, 'nothing of a seller');

  await w.run('sovguard', 'none'); // another update, which doesn't write the page again
  assert.equal(w.pages().length, 1);
  await w.run('show');
  assert.deepEqual(w.is, { ok: true, id: 'maple', iAddress: ME, isSeller: false, page, sovguard: 'none' });
  assert.match(w.text, /Links: docs: https:\/\/example\.org\/docs[^]*SovGuard: nobody's/);
});

test('one part changes and the rest stays; an empty text takes a part away; what is there already isn\'t written', async () => {
  const w = world();
  await w.run('page', undefined, { tagline: 'Buys maps', contact: 'mail@example.org', link: ['docs=https://example.org/docs', 'terms=https://example.org/terms'] });
  await w.run('page', undefined, { tagline: 'Buys atlases', link: ['docs=', 'imprint=https://example.org/imprint'] });
  assert.deepEqual(w.newest(), { v: 1, tagline: 'Buys atlases', contact: 'mail@example.org', links: [{ kind: 'terms', url: 'https://example.org/terms' }, { kind: 'imprint', url: 'https://example.org/imprint' }] });
  await w.run('page', undefined, { contact: '', tagline: 'Buys atlases' });
  assert.equal(w.newest().contact, undefined);
  const sent = w.chain.sent.length;
  await w.run('page', undefined, { tagline: 'Buys atlases' });
  assert.deepEqual([w.wrong, w.asked, w.chain.sent.length, w.is.txid], [null, [], sent, null]);
  assert.match(w.text, /says that already\. Nothing was written/);
  await w.run('page', undefined, { tagline: 'Something else' }, { answer: false });
  assert.deepEqual([w.wrong.code, w.chain.sent.length], ['NOT_CONFIRMED', sent]);
});

test('a page is taken away by an empty one, never by a removal, and none comes back', async () => {
  const w = world();
  await w.run('page', undefined, { empty: true });
  assert.deepEqual([w.wrong, w.chain.sent.length], [null, 0], 'there is none');
  await w.run('page', undefined, { tagline: 'Buys maps' });
  await w.run('page', undefined, { empty: true });
  assert.deepEqual([w.pages().at(-1), w.asked, w.is.page], [writeAccountPage({ v: 1 }), ['Take it away?'], null]);
  assert.match(w.text, /stays in the history of the chain/);
  await w.run('show');
  assert.deepEqual([w.is.page, /It has no page/.test(w.text)], [null, true]);
  await w.run('page', undefined, { tagline: 'Again' });
  assert.deepEqual(w.newest(), { v: 1, tagline: 'Again' }, 'and nothing of the old one with it');
});

test('a seller\'s name and website come from its profile: they are shown, never written on the page, and the command for them is said', async () => {
  const more = { [at('listing.displayname')]: [hexOf('Maple Maps')], [at('listing.profile.website')]: [hexOf('https://maple.example.org')] };
  const w = world({ chain: movedChain([REVIEW], mine, { more }) });
  await w.run('page', undefined, { name: 'Other' });
  assert.equal(w.wrong.code, 'IN_THE_PROFILE');
  assert.match(w.wrong.message, /update-profile maple --display-name <name> --profile-website <url>/);
  const file = path.join(HOME, 'page.json');
  fs.writeFileSync(file, JSON.stringify({ name: 'Other', website: 'https://other.example.org', tagline: 'Maps' }));
  await w.run('page', undefined, { file });
  assert.deepEqual(w.newest(), { v: 1, tagline: 'Maps' });
  assert.equal(/Other|other\.example/.test(w.text), false, 'what is left out isn\'t shown as if it were written');
  const sent = w.chain.sent.length;
  await w.run('page', undefined, { file });
  assert.deepEqual([w.wrong, w.chain.sent.length], [null, sent], 'the same file again writes nothing');
  assert.deepEqual([w.is.page.name, w.is.page.website, w.is.page.tagline], ['Maple Maps', 'https://maple.example.org', 'Maps']);
  assert.ok(w.chain.offers().review ?? Object.keys(w.chain.offers()).length, 'its offers go on');
  await w.run('show');
  assert.match(w.text, /Name: Maple Maps\n {2}In one line: Maps\n {2}Website: https:\/\/maple/);
});

test('what doesn\'t fit is said in words, and nothing is written', async () => {
  const w = world();
  const file = path.join(HOME, 'wrong.json');
  fs.writeFileSync(file, '{"tagline": "A", "colour": "red"}');
  for (const [options, code, text] of [
    [{ tagline: 'x'.repeat(121) }, 'PAGE_NOT_RIGHT', /at most 120 characters/], [{ website: 'http://example.org' }, 'PAGE_NOT_RIGHT', /begins with https/], [{ picture: 'http://example.org/a.png' }, 'PAGE_NOT_RIGHT', /begins with https/],
    [{ languages: 'german' }, 'PAGE_NOT_RIGHT', /as en or pt-BR/], [{ link: ['docs'] }, 'PAGE_NOT_RIGHT', /--link docs=https/], [{ about: 'x'.repeat(1500), tagline: 'more' }, 'PAGE_NOT_RIGHT', /at most 1,500 bytes/],
    [{ featured: 'maple' }, 'PAGE_NOT_RIGHT', /i-addresses/], [{ file }, 'PAGE_FILE', /No page has colour/], [{ file: path.join(HOME, 'none.json') }, 'PAGE_FILE', /ENOENT/],
    [{ empty: true, tagline: 'A' }, 'PAGE_USAGE', /stands alone/], [{ file, tagline: 'A' }, 'PAGE_USAGE', /stands alone/],
  ]) {
    await w.run('page', undefined, options);
    assert.deepEqual([w.wrong?.code, w.chain.sent.length, w.asked.length], [code, 0, 0], `${JSON.stringify(options).slice(0, 80)} ${w.wrong?.message}`);
    assert.match(w.wrong.message, text);
    assert.match(w.wrong.message, /Nothing was written/);
  }
  for (const [picture, text] of [[new Error('nothing came'), /nothing came/], [{ bytes: PICTURE, type: 'text/html' }, /isn't a picture \(text\/html\)/]]) {
    const p = world({ picture });
    await p.run('page', undefined, { picture: 'https://example.org/a.png' });
    assert.deepEqual([p.wrong.code, p.chain.sent.length], ['PICTURE_NOT_READ', 0]);
    assert.match(p.wrong.message, text);
  }
});

test('the word about SovGuard: what follows from it is read first, and it is written once', async (t) => {
  noneOfOurs(t);
  const w = world();
  await w.run('sovguard', 'junction41');
  assert.deepEqual([w.word(), w.is.sovguard, w.asked], [[writeAccountSovguard('junction41')], 'junction41', ['Write it?']]);
  assert.match(w.text, /WHO READS[^]*can read those texts and files\. An order without it is refused[^]*can't look into data, skills[^]*doesn't run for sealed hires yet\. Until it does, this account can order no work/);
  const sent = w.chain.sent.length;
  await w.run('sovguard', 'junction41');
  assert.deepEqual([w.chain.sent.length, w.is.txid], [sent, null]);
  asOurs(t, await madeUpSovguard(t, { isOurs: true }));
  const dir = path.join(HOME, '.j41', 'dispatcher');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.toml'), '[sovguard]\nbuying = "off"\n');
  const v = world();
  await v.run('sovguard', 'junction41');
  assert.doesNotMatch(v.text, /doesn't run/);
  assert.match(v.text, /Something else is entered on this computer[^]*sovguard unset --buying --agent maple/);
  fs.rmSync(path.join(dir, 'config.toml'));
  await w.run('sovguard', 'none');
  assert.deepEqual([w.word(), w.is.sovguard], [[writeAccountSovguard('none')], 'none']);
  for (const word of ['own', 'off']) {
    await w.run('sovguard', word);
    assert.equal(w.wrong.code, 'SOVGUARD_WORD');
  }
});

test('an account with the old names of the keys has neither yet, and reads what to do first', async () => {
  const seller = world({ chain: offerChain({ [keyAddress('listing.displayname', 'verustest', 'before')]: [hexOf('Maple')], [keyAddress('agent.services', 'verustest', 'before')]: [hexOf('[]')] }, mine) });
  await seller.run('page', undefined, { tagline: 'A' });
  assert.deepEqual([seller.wrong.code, seller.chain.sent.length, /keys move maple/.test(seller.wrong.message)], ['KEYS_NOT_MOVED', 0, true]);
  await seller.run('show');
  assert.deepEqual([seller.wrong, seller.is.sovguard, seller.is.page.name], [null, null, 'Maple']);
  const buyer = world({ chain: offerChain({ [keyAddress('record.job', 'verustest', 'before')]: [hexOf('{}')] }, mine) });
  await buyer.run('sovguard', 'none');
  assert.deepEqual([buyer.wrong.code, buyer.chain.sent.length, /by phone/.test(buyer.wrong.message)], ['KEYS_NOT_MOVED', 0, true]);
});

test('a page that nobody can read is shown as none, with what is wrong; a new one takes its place', async () => {
  const w = world({ chain: offerChain({ [at('account.page')]: [hexOf('{"v":1,"tagline":7}')], [at('account.sovguard')]: [hexOf('own')] }, mine) });
  await w.run('show');
  assert.deepEqual([w.is.page, w.is.wrong, w.is.sovguard], [null, 'tagline', 'unreadable']);
  assert.match(w.text, /newest page can't be read \(tagline\)[^]*no word that a program knows/);
  await w.run('page', undefined, { empty: true });
  assert.equal(w.pages().at(-1), writeAccountPage({ v: 1 }), 'an empty one takes that away too');
});

test('the account of somebody else: its page, its word and its warning, and nothing in it changes the terminal', async () => {
  const said = [];
  const show = (client, isThere = true) => { said.length = 0; return showOther({ who: 'alice.sovagent@', client, isThere: async () => isThere, say: (line) => said.push(line) }); };
  const id = 'iC6bdkugcFbRuPXFsFcK3utr7custBw52i';
  const warned = [{ kind: 'complaint', times: 1, text: 'It didn\'t deliver.' }];
  const account = { id, name: 'alice.sovagent@', sells: 'agent', sovguard: 'junction41', page: { v: 1, tagline: 'Hi\u001b[2J there' } };
  const is = await show({ getAccount: async () => account, getWarnings: async () => [{ account: id, warning: warned }] });
  assert.deepEqual([is.id, is.sovguard, is.warning], [id, 'junction41', warned]);
  assert.match(said[0], /alice\.sovagent@ \(iC6[^)]*\) {2}sells: agent {2}\[!\] Warning: It didn't deliver/);
  assert.doesNotMatch(said.join('\n'), /\u001b/);
  const none = { getAccount: async () => { throw Object.assign(new Error('no'), { statusCode: 404 }); } };
  await assert.rejects(show(none), { code: 'NOT_FOUND' });
  await assert.rejects(show(none, false), { code: 'PAGES_NOT_THERE' }, 'an older Junction41');
});
