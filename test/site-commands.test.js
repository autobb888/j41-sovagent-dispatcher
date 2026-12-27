'use strict';
/** `site add|list|pause|resume|remove` (src/site-commands.js), and where the chat is, told to Junction41 at each start (src/site/present.js). */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'site-commands-'));
process.env.HOME = HOME;
os.homedir = () => HOME;
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const { HAS_SOVGUARD, carrierOf, runSite } = require('../src/site-commands');
const { createPresence, lineOf } = require('../src/site/present');
const { SOUL_IS_READ, fileOf, readSites } = require('../src/site/sites');
const { textAdditions } = require('../src/onchain-listing');
const { offerChain } = require('./helpers/offer-chain');
const { testKey } = require('./helpers/real-identity');

const mine = testKey();
const LISTING = 'Questions about apples';
const ENTRY = { name: LISTING, description: 'All about apples.', serviceType: 'agent', status: 'active', pricing: [{ currency: 'VRSCTEST', amount: 1 }] };
const SETTINGS = { llmProvider: 'custom', llmBaseUrl: 'http://127.0.0.1:9/v1', llmModel: 'made-up-1' };
const CONFIG = { ...require('../src/config-loader').loadDispatcherConfig(), runtime: {} };
const LINE = (id) => `<script src="https://frame.example/embed/v1.js" integrity="sha384-x" crossorigin="anonymous" data-placement="${id}" defer></script>`;
const no = (code, statusCode) => Object.assign(new Error(code), { code, statusCode });
const TEXTS = path.join(HOME, 'texts');
fs.mkdirSync(TEXTS);

/** Junction41 with the places of one seller, and their VerusID behind it. */
function junction(entries = [ENTRY]) {
  const chain = offerChain(textAdditions('agent.services', JSON.stringify(entries), { network: 'verustest' }), mine, { rows: entries.map(({ name }, i) => ({ id: `row-${i}`, name })) });
  const j41 = { places: new Map(), calls: [], isOn: true, line: LINE, wrong: null };
  const asked = (what) => { j41.calls.push(what); if (j41.wrong) throw j41.wrong; if (!j41.isOn) throw no('NOT_ENABLED', 404); };
  j41.client = {
    ...chain.client,
    listWebhooks: async () => [{ url: 'https://home.example/webhook/pippin' }, { url: 'https://other.example/webhook/plum' }],
    listMyPlacements: async () => { asked('list'); return [...j41.places.values()]; },
    async addPlacement({ origin, serviceId, chatOrigin }) {
      asked('add');
      const id = [...j41.places.values()].find((p) => p.origin === origin && p.serviceId === serviceId)?.id ?? `site000${j41.places.size + 1}`;
      j41.places.set(id, { id, origin, serviceId, chatOrigin, state: 'on', line: j41.line?.(id) ?? null });
      return j41.places.get(id);
    },
    async changePlacement(id, change) {
      asked('change');
      if (!j41.places.has(id)) throw no('PLACEMENT_NOT_FOUND', 404);
      j41.places.set(id, { ...j41.places.get(id), ...change });
      return j41.places.get(id);
    },
  };
  return j41;
}

async function run(j41, action, { options = {}, answer = true, page = () => new Response('', { status: 200 }), running = [], ...over } = {}) {
  const r = { said: [], asked: [], opened: [], wrong: null };
  await runSite({
    action, sovagent: 'pippin', listing: LISTING, options: action === 'add' ? { on: 'https://shop.example', ...options } : options, client: j41.client, clientOf: async () => j41.client, settings: SETTINGS, config: CONFIG,
    running: () => running, say: (line) => r.said.push(line), confirm: async (q) => { r.asked.push(q); return answer; },
    look: { fetchPage: async (url) => { r.opened.push(url); return page(url); }, pause: async () => {} }, ...over,
  }).catch((e) => { r.wrong = e.message; });
  return { ...r, text: r.said.join('\n') };
}
const fresh = () => { fs.rmSync(fileOf(), { force: true }); return junction(); };
const kept = () => JSON.parse(fs.readFileSync(fileOf(), 'utf8')).sites;

test('add: who can read is said before the yes; then it is on, was opened once, and one line is left to paste', async () => {
  const j41 = fresh();
  const { said, text, asked, opened, wrong } = await run(j41, 'add', { options: { folder: TEXTS, pages: 'https://shop.example/help', free: '3', freeAll: '50' } });
  assert.equal(wrong, null);
  assert.deepEqual([asked, opened], [['Turn it on?'], ['https://home.example/j41/site/site0001/chat']]);
  const yes = said.findIndex((line) => line.startsWith('✅'));
  for (const words of ['Questions go to this computer at https://home.example', 'Who reads it: Junction41 can\'t read this chat.', SOUL_IS_READ, `The same holds for every text in ${TEXTS}`]) assert.ok(said.slice(0, yes).join('\n').includes(words), words);
  assert.ok(text.endsWith(`Paste this line into your website, where the button should be:\n\n${LINE('site0001')}\n`));
  assert.deepEqual(kept(), { site0001: { state: 'on', agent: 'pippin', listing: LISTING, origin: 'https://shop.example', folder: TEXTS, pages: 'https://shop.example/help', free: 3, freeAll: 50, frame: 'https://frame.example' } });
  assert.deepEqual([...j41.places.values()].map(({ serviceId, chatOrigin }) => [serviceId, chatOrigin]), [['row-0', 'https://home.example']]);
  // Once more, with other numbers: it is the same chat.
  await run(j41, 'add', { options: { free: '9' } });
  assert.deepEqual(Object.values(kept()).map(({ free, folder }) => [free, folder]), [[9, undefined]]);
});

test('add: a company that carries the line is named before the yes where the address says so, and after it where only the answer does', async () => {
  const quick = await run(fresh(), 'add', { options: { address: 'https://made-up-words.trycloudflare.com/' } });
  assert.ok(quick.said.findIndex((l) => l.includes('goes through Cloudflare, so Cloudflare can read')) < quick.said.findIndex((l) => l.startsWith('✅')));
  const own = await run(fresh(), 'add', { page: () => new Response('', { status: 200, headers: { 'cf-ray': 'x' } }) });
  assert.match(own.text, /goes through Cloudflare, so Cloudflare can read the questions and the answers too/);
  assert.doesNotMatch((await run(fresh(), 'add')).text, /goes through/);
  assert.deepEqual([carrierOf('https://a.ngrok-free.app'), carrierOf('https://ngrok.app.shop.example')], ['ngrok', null]);
});

test('add: a page that can\'t be reached is said, and it is on all the same: the dispatcher may not run yet', async () => {
  const r = await run(fresh(), 'add', { page: () => { throw new Error('nobody there'); } });
  assert.equal(r.opened.length, 4);
  assert.match(r.text, /can't be reached at https:\/\/home\.example just now/);
  assert.equal(kept().site0001.state, 'on');
});

test('add: nothing is turned on for what can\'t have a chat, and Junction41 hears nothing of it', async () => {
  for (const [entries, over, why] of [
    [[{ ...ENTRY, sovguard: true }], {}, HAS_SOVGUARD],
    [[ENTRY], { listing: 'Pears' }, /has no listing "Pears"\. There are: "Questions about apples"/],
    [[ENTRY], { settings: { llmProvider: 'custom' } }, /it can't answer\. Give it a model first/],
    [[ENTRY], { options: { on: 'https://shop.example/page' } }, /on which website/],
    [[ENTRY], { options: { on: 'http://shop.example' } }, /on which website/],
    [[ENTRY], { options: { address: 'http://home.example' } }, /has to be an address like https/],
    [[ENTRY], { options: { free: 'many' } }, /--free takes a whole number/],
    [[ENTRY], { options: { free: '101' } }, /free has to be a number from 0 to 100/],
    [[ENTRY], { options: { folder: HOME } }, /can't be one of the dispatcher's own/],
    [[ENTRY], { options: { folder: path.join(HOME, 'nowhere') } }, /There is no folder /],
    [[ENTRY], { options: { pages: 'https://shop.example/help' } }, /Name the folder too/],
    [[ENTRY], { answer: false }, 'Nothing was turned on.'],
  ]) {
    fs.rmSync(fileOf(), { force: true });
    const j41 = junction(entries);
    const { wrong } = await run(j41, 'add', over);
    if (typeof why === 'string') assert.equal(wrong, why); else assert.match(String(wrong), why);
    assert.deepEqual([j41.calls, fs.existsSync(fileOf())], [[], false], String(why));
  }
});

test('add: with a Junction41 that has no packs yet, or no page of its own for them, one clear sentence', async () => {
  const j41 = fresh();
  j41.isOn = false;
  assert.equal((await run(j41, 'add')).wrong, 'Chats on websites can\'t be shown through this Junction41 yet.');
  assert.equal(fs.existsSync(fileOf()), false);
  const early = fresh();
  early.line = null;
  assert.match((await run(early, 'add')).text, /has no page for websites yet/);
  assert.equal(kept().site0001.frame, undefined);
});

test('the line to paste is one tag that loads Junction41\'s program for this place, or it isn\'t shown', async () => {
  for (const line of [
    (id) => `${LINE(id)}<script>steal()</script>`, (id) => LINE(id).replace(' defer', ' onload="steal()"'), (id) => LINE(id).replace('></script>', '>steal()</script>'), () => LINE('site9999'),
    (id) => LINE(id).replace('https://', 'http://'), (id) => LINE(id).replace(' defer', ' defer\u001b[2J'), () => 'paste nothing', () => ({ toString: () => 'x' }),
  ]) {
    const j41 = fresh();
    j41.line = line;
    const { text, wrong } = await run(j41, 'add');
    assert.equal(wrong, null);
    assert.match(text, /✅ The chat site0001 is on\.\n⚠️ {2}The line that Junction41 gave for your website isn't one that this version knows, so it isn't shown/);
    assert.doesNotMatch(text, /steal|site9999|\u001b|http:\/\/frame/);
    assert.equal(kept().site0001.frame, undefined, 'and its address isn\'t taken either');
    const list = await run(j41, 'list');
    assert.equal(list.said.length, 1, list.text);
  }
  const j41 = fresh();
  assert.match((await run(j41, 'add')).text, new RegExp(`\\n\\n${LINE('site0001').replace(/[$.]/g, '\\$&')}\\n`));
});

test('list, pause, resume, remove: off is off here, also when Junction41 can\'t be told', async () => {
  const j41 = fresh();
  assert.match((await run(j41, 'list')).text, /No chat on a website is on/);
  await run(j41, 'add');
  const { said } = await run(j41, 'list');
  assert.match(said[0], /^site0001 {2}on {2}https:\/\/shop\.example {2}pippin, "Questions about apples", 5 free questions a day for a visitor, 200 for all$/);
  assert.equal(said[1].trim(), LINE('site0001'));
  // Nobody bought anything: nothing is asked.
  const off = await run(j41, 'pause', { id: 'site0001' });
  assert.deepEqual([off.asked, off.said, kept().site0001.state, j41.places.get('site0001').state], [[], ['✅ site0001 is paused.'], 'off', 'off']);
  await run(j41, 'resume', { id: 'site0001' });
  assert.deepEqual([kept().site0001.state, j41.places.get('site0001').state], ['on', 'on']);
  // Somebody did.
  const no1 = await run(j41, 'pause', { id: 'site0001', running: ['J41-7K2M9QXR …'], answer: false });
  assert.deepEqual([no1.asked, no1.wrong, kept().site0001.state], [['Pause site0001?'], 'It stays on.', 'on']);
  assert.match(no1.text, /can't use it while the chat is off[^]*J41-7K2M9QXR/);
  j41.wrong = no('AWAY', 503);
  const away = await run(j41, 'pause', { id: 'site0001' });
  assert.deepEqual([away.wrong, kept().site0001.state], [null, 'off']);
  assert.match(away.text, /Junction41 couldn't be told/);
  // A 404 says that nothing shows there only when it is about this chat, or about chats at all.
  for (const [code, isTold] of [['NOT_FOUND', false], ['PLACEMENT_NOT_FOUND', true], ['NOT_ENABLED', true], ['PACKS_NOT_THERE', true]]) {
    j41.wrong = no(code, 404);
    assert.equal(/couldn't be told/.test((await run(j41, 'pause', { id: 'site0001' })).text), !isTold, code);
  }
  j41.wrong = no('AWAY', 503);
  // On again it isn't before Junction41 has it.
  assert.equal((await run(j41, 'resume', { id: 'site0001' })).wrong, 'AWAY');
  assert.equal(kept().site0001.state, 'off');
  j41.wrong = null;
  assert.match((await run(j41, 'remove', { id: 'site0001' })).text, /is gone\. Take its line out/);
  assert.deepEqual([kept(), j41.places.get('site0001').state], [{}, 'off']);
  assert.match((await run(j41, 'pause', { id: 'site0001' })).wrong, /There is no chat site0001/);
});

test('sites.json that can\'t be read is left as it is', async () => {
  const j41 = fresh();
  fs.writeFileSync(fileOf(), '{"v":1,');
  assert.match((await run(j41, 'add')).wrong, /sites\.json can't be read/);
  assert.deepEqual(j41.calls, []);
  assert.match((await run(j41, 'pause', { id: 'site0001' })).wrong, /sites\.json can't be read/);
  assert.equal(fs.readFileSync(fileOf(), 'utf8'), '{"v":1,');
});

test('at a start Junction41 is told the address of now, once, and says whose page shows the chat', async () => {
  const j41 = fresh();
  j41.line = null;
  await run(j41, 'add', { options: { address: 'https://old-words.trycloudflare.com' } });
  j41.places.get('site0001').line = LINE('site0001');
  j41.calls.length = 0;
  const said = [];
  const read = [];
  const presence = createPresence({ publicUrl: 'https://new-words.trycloudflare.com/', agents: () => [{ id: 'pippin' }, { id: 'plum' }], client: async () => j41.client, reread: async ({ id }) => { read.push(id); }, log: (line) => said.push(line) });
  j41.wrong = no('AWAY', 503);
  await presence.look();
  await presence.look();
  assert.deepEqual([said.length, read], [1, ['pippin']]);
  assert.match(said[0], /pippin: Junction41 wasn't told where its chat is now \(AWAY\)/);
  j41.wrong = null;
  await presence.look();
  await presence.look();
  assert.equal(j41.places.get('site0001').chatOrigin, 'https://new-words.trycloudflare.com');
  assert.deepEqual([j41.calls, read.length], [['list', 'list', 'list', 'change'], 3], 'once it is told, only its listings are read again');
  assert.equal(readSites().get('site0001').site.frame, 'https://frame.example');
  assert.equal(kept().site0001.listing, LISTING);
  // A chat that is off isn't told of, and one without a public address says what it needs.
  j41.calls.length = 0;
  await createPresence({ publicUrl: '', agents: () => [{ id: 'pippin' }], client: async () => j41.client, log: (line) => said.push(line) }).look();
  assert.match(said.at(-1), /needs a public https address of this computer/);
  await run(j41, 'pause', { id: 'site0001' });
  j41.calls.length = 0;
  await createPresence({ publicUrl: 'https://third.example', agents: () => [{ id: 'pippin' }], client: async () => j41.client, log: () => {} }).look();
  assert.deepEqual(j41.calls, []);
  assert.deepEqual([lineOf(null, 'a'), lineOf('<script src="http://frame.example/x">', 'a'), lineOf(LINE('b'), 'a'), lineOf(LINE('a'), 'a').frame], [null, null, null, 'https://frame.example']);
});
