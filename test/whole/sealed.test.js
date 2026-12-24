'use strict';
// Whole hires that Junction41 can't read, with the lines of the docs pages `sealed-hires/hire` and `sealed-hires/sell` as a person types them: ordered, paid,
// talked about, a file each way, more money, sent back, delivered, disputed with a shown line, and reviewed. J41_RIG_SAID=<file> keeps what the terminals showed.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createRig, canRun } = require('./rig');
const { createMarkers, filesIn } = require('./markers');
const { standInModel, worker, buyerOf, encrypts, serviceOf, put, step, until, COIN } = require('./sealed-scene');

const skip = !canRun() && 'no built Junction41 (README.md)';
const YES = [/\(y\/N\)/, 'y'];
const NOBODY = 'No server of Junction41 can read this hire';
const LONG = 'word '.repeat(4096); // 20 KB
/** What the seller's model answers, by what it is asked for. */
const ANSWERS = { short: 'Friday is fine.', five: LONG.slice(0, 5000), long: LONG, longer: LONG.repeat(4).slice(0, 70_000), lines: 'a line\n'.repeat(3000), japanese: '金曜日で大丈夫です。'.repeat(700) };
/** What a person at the website or at Junction41 may still find of a sealed hire: nothing of these. */
const HAS_WORDS = (at) => /\/(sealed-hires|incoming|work2?|ask\.txt|h)(\/|$)/.test(at);

/** Types a line of the docs, and it has to go well and show this. */
const rest = (ms) => new Promise((r) => { setTimeout(r, ms); });
const said = (c, line, out, code = 0) => { if (process.env.J41_RIG_SAID) fs.appendFileSync(process.env.J41_RIG_SAID, `\n$ ${c.who}: ${line}   [${code}]\n${out}\n`); };
async function types(c, line, shows, answers = [], { code = 0 } = {}) {
  const from = Date.now();
  const is = await c.types(line, answers);
  if (process.env.J41_RIG_SAID) fs.appendFileSync(process.env.J41_RIG_SAID, `\n$ ${c.who}: ${line}   [${is.code}, ${((Date.now() - from) / 1000).toFixed(1)} s]\n${is.out}`);
  assert.equal(is.code, code, `${line}: ${is.out.slice(-1500)}`);
  for (const what of [shows].flat()) assert.match(is.out, what, line);
  return is.out;
}


/** The whole hire. `name`: the rig's; `said`: how the lines name who reads it. */
async function wholeHire(t, { name, buying, selling, reads, guard = null }) {
  const model = await standInModel();
  t.after(() => model.close());
  const words = createMarkers();
  const w = (kind) => words.of(kind);
  model.answer = (asked) => { const [, kind] = /Please answer (\w+)/.exec(asked) ?? []; return `${w('an answer of the seller')} ${ANSWERS[kind] ?? `Answer to: ${asked.slice(0, 200)}`}`; };
  const rig = await createRig({ name, isBetween: true, env: guard ? guard.ofJunction41 : {} });
  t.after(() => rig.close());
  await step('Junction41', () => rig.j41.start());
  if (guard) rig.node.addIdentity('guard', { key: guard.key });
  const env = guard ? { NODE_OPTIONS: `--require ${JSON.stringify(path.join(__dirname, 'preload.js'))} --require ${JSON.stringify(path.join(__dirname, '..', 'fixtures', 'sovguard-ours.js'))}`, SOVGUARD_OURS: JSON.stringify(guard.known) } : {};
  const seller = worker(rig, 'sue', model, { env });
  const buyer = buyerOf(rig, 'ben', { env });
  await step('they are known', () => seller.listed());

  await step('the seller gets ready', async () => {
    assert.match(await encrypts(seller), /🔐 Encrypted \d+ file\(s\) with private keys and other secrets\./);
    await selling(seller);
    await seller.start();
    // Its listing still has the old names of the keys, as every sovagent from before December.
    await until('what to do about the old names', () => /sue doesn't announce sealed hires\..*j41-dispatcher keys move sue\./.test(seller.said()));
    await types(seller, 'j41-dispatcher keys move sue', /✅ sue: moved, and read back from the chain\./, [YES]);
    await until('the word that the mark is missing', () => seller.said().includes('sue takes no sealed hires yet.'), 400_000);
    assert.equal((await rig.sql('SELECT 1 FROM key_bindings')).length, 0, 'no key at Junction41 before the mark');
    await until('the mark on the chain, and the key after it', () => /sue takes sealed hires\. /.test(seller.said()), 600_000);
  });

  const service = await serviceOf(rig, seller);
  await step('the buyer gets ready', async () => {
    await encrypts(buyer);
    await types(buyer, 'j41-dispatcher buyers', /\n {2}ben +ben\S+ +i\w{33} +yes/);
    await buying(buyer);
    await types(buyer, 'j41-dispatcher listings --kind agent', [new RegExp(`${seller.iAddress} +${service} .* sealed`), /sealed: what you order there goes encrypted/]);
  });
  const order = async (number, text) => {
    put(buyer, 'order.txt', `${text}\n`);
    const out = await types(buyer, `j41-dispatcher hire ben ${seller.iAddress} --service ${service} --amount 1 --description-file order.txt --request-id ${number} --pay`,
      [new RegExp(`Who reads it: ${reads}`), /Waiting for the seller to take it/, /✅ Payment broadcast/], [YES]);
    return /✅ Job (\S+) created/.exec(out)[1];
  };
  const job = await step('the buyer orders and pays', () => order(4711, `Translate this letter into Dutch. ${w('the order')}`));

  const chat = (more = '') => `j41-dispatcher job-chat ben ${job}${more}`;
  const look = async (line, what, ms = 240_000, who = buyer) => { const out = await until(`${what} in "${line}"`, async () => { const is = await who.types(line); return what.test(is.out) && is.out; }, ms); said(who, line, out); return out; };
  await step('they talk: answers of all lengths, whole', async () => {
    await look(chat(), /the seller: chat ──\n\S+ Answer to: Translate this letter into Dutch/);
    for (const [kind, text] of Object.entries(ANSWERS)) {
      put(buyer, 'question.txt', `Please answer ${kind}. ${w('a message of the buyer')}\n`);
      await types(buyer, chat(' --message-file question.txt'), new RegExp(`answer ${kind}`));
      const whole = text.replace(/\s+/g, '').slice(-3000);
      await until(`the ${kind} answer, whole`, async () => (await buyer.types(chat())).out.replace(/\s+/g, '').includes(whole), 240_000);
    }
  });
  const big = Buffer.concat([Buffer.from(w('a file')), crypto.randomBytes(100 * 1024 * 1024 - 100), Buffer.from(w('a file'))]);
  words.whole('a file', big);
  const fileName = `${w('the name of a file')}.pdf`;
  words.whole('the name of a file', fileName);
  await step('a file of 100 MB', async () => {
    fs.writeFileSync(path.join(buyer.home, fileName), big);
    await types(buyer, chat(` --file ${fileName}`), new RegExp(fileName));
    await types(seller, 'j41-dispatcher sealed list', new RegExp(`${job} +agent=sue +sealed .*${reads.replace(/^./, (c) => `[${c}${c.toLowerCase()}]`).replace(' can read this hire', ' reads it')}`));
    await look(`j41-dispatcher sealed show ${job}`, new RegExp(fileName), 60_000, seller);
    await types(seller, `j41-dispatcher sealed show ${job}`, [/── the order ──\nTranslate this letter into Dutch\./, /the buyer: chat ──/]);
    await types(seller, `j41-dispatcher sealed show ${job} --files incoming`, new RegExp(fileName));
    const got = fs.readdirSync(path.join(seller.home, 'incoming'), { recursive: true }).map(String).find((f) => f.endsWith(fileName));
    assert.ok(fs.readFileSync(path.join(seller.home, 'incoming', got)).equals(big), 'the same bytes');
  });
  await step('the buyer wants more', async () => {
    put(buyer, 'why.txt', `Two more letters. ${w('why more is wanted')}\n`);
    const more = `j41-dispatcher extend ben ${job} --amount 0.5 --reason-file why.txt`;
    for (let i = 0; ; i++) {
      const is = await buyer.types(more);
      said(buyer, more, is.out, is.code);
      if (is.code === 0) break;
      assert.match(is.out, /The seller has not approved the extension yet/);
      assert.ok(i < 12, is.out.slice(-1500));
      await rest(10_000);
    }
  });
  await step('the seller wants more', async () => {
    model.tokens = 90_000;
    put(buyer, 'question.txt', 'Please answer short, once more.\n');
    await types(buyer, chat(' --message-file question.txt'), /once more/);
    const out = await look(chat(), /The seller asks for [\d.]+ VRSCTEST more\. Agree and pay: /);
    model.tokens = 10;
    const [, line] = /Agree and pay: (j41-dispatcher extend .*)/.exec(out);
    await types(buyer, line.trim(), /✅|paid/i, [YES]);
    put(buyer, 'question.txt', 'Please answer short, after that.\n');
    await types(buyer, chat(' --message-file question.txt'), /after that/);
    const answers = (text) => text.split('Friday is fine.').length;
    const before = answers(out);
    await until('it goes on', async () => answers((await buyer.types(chat())).out) > before, 240_000);
  });

  const inspect = (is) => look(`j41-dispatcher inspect ben ${job}`, is, 300_000);
  await step('the work comes, and goes back once', async () => {
    await rig.passTime(12 * 60_000); // nobody wrote for a while
    await inspect(/status: delivered/);
    await types(buyer, `j41-dispatcher artifacts ben ${job} --out work`, /Saved .*work/);
    const all = fs.readdirSync(path.join(buyer.home, 'work'), { recursive: true }).map((f) => fs.readFileSync(path.join(buyer.home, 'work', String(f)), 'utf8')).join('\n');
    for (const text of Object.values(ANSWERS)) assert.ok(all.includes(text.trim().slice(0, 4000)), 'each answer is in the work');
    put(buyer, 'back.txt', `The date is missing. ${w('why it goes back')}\n`);
    await types(buyer, `j41-dispatcher send-back ben ${job} --reason-file back.txt`, /✅ Sent back to the seller, with your reason\./, [YES]);
    await inspect(/status: (in_progress|rework)/);
    await until('an answer to that', () => model.prompts.some((p) => p.asked.includes(w('why it goes back'))), 240_000);
    await rig.passTime(12 * 60_000);
    await inspect(/status: delivered/);
  });
  await step('a dispute, with a shown line and an answer', async () => {
    put(buyer, 'why.txt', `Half of it is missing. ${w('why there is a dispute')}\n`);
    await types(buyer, `j41-dispatcher dispute ben ${job} --reason-file why.txt`, [/✅ Dispute opened on \S+\. Junction41 knows that there is one, and can't read why\./, /dispute-withdraw ben/], [YES]);
    await inspect(/dispute: pending/);
    put(buyer, 'shown.txt', '');
    const lines = await types(buyer, `j41-dispatcher dispute show ${job}`, [/Nothing was shown until now\./, /order {2}you, order: Translate this letter/]);
    const [, no] = /\n +(\d+) {2}you, chat: Please answer short\./.exec(lines);
    await types(buyer, `j41-dispatcher dispute show ${job} ${no}`, [/Junction41 and the seller can read this line from then on, for good/, new RegExp(`✅ Shown: ${no}\\.`)], [YES]);
    await types(seller, `j41-dispatcher dispute show ${job}`, [/Shown until now \(1\):/, /The proof holds, checked here: the buyer wrote it\./]);
    await types(seller, `j41-dispatcher sealed show ${job}`, /Half of it is missing\./);
    await types(seller, `j41-dispatcher respond-dispute ${job} --agent sue --action refund --refund-percent 50 --message "Half of it was missing. ${w('the answer to the dispute')}"`, /./, [YES]);
    await inspect(/The seller's answer to your dispute: 50 % of the money back\./);
    const list = await look('j41-dispatcher refunds', new RegExp(job), 240_000, seller);
    assert.doesNotMatch(list, /HELD/);
    const [, id] = /(\S*[0-9a-f]{8}-[0-9a-f-]{27}\S*)/.exec(list.slice(list.indexOf(job) - 200));
    said(seller, 'the id of the refund', id);
    await types(seller, `j41-dispatcher refunds approve ${id}`, /./, [YES]);
    await inspect(/refund_txid[^\n]*[0-9a-f]{64}/);
  });

  // A second hire that ends well.
  const second = await step('another hire, which is good', () => order(4712, 'Translate the second letter.'));
  await step('accepted and reviewed', async () => {
    await look(`j41-dispatcher job-chat ben ${second}`, /Answer to: Translate the second letter/);
    await rig.passTime(12 * 60_000);
    await look(`j41-dispatcher inspect ben ${second}`, /status: delivered/, 300_000);
    await types(buyer, `j41-dispatcher artifacts ben ${second} --out work2`, /Answer to: Translate the second letter/);
    await types(buyer, `j41-dispatcher complete ben ${second}`, /✅ Job \S+ completed \(status=completed\)/, [YES]);
    await types(buyer, `j41-dispatcher review ben ${second} --rating 5 --message "Good work."`, /✅/, [YES]);
    put(buyer, 'note.txt', `You were quick. ${w('the private note')}\n`);
    await types(buyer, `j41-dispatcher review ben ${second} --private-note-file note.txt`, /✅ Your private note is with the seller\. Nobody else can read it\./, [YES]);
    await look(`j41-dispatcher sealed show ${second}`, /You were quick\./, 120_000, seller);
    await types(buyer, 'j41-dispatcher inspect ben --orders', [new RegExp(`${job} .* 1 VRSCTEST`), new RegExp(`${second} `)]);
  });
  return { rig, model, words, seller, buyer, job, second };
}

/** Everything that Junction41 and this computer keep of a run, but the folders that are meant to have the words. */
async function places({ rig, seller, buyer }) {
  const dump = path.join(rig.home, 'dump.sql');
  const url = new URL(rig.databaseUrl);
  await new Promise((resolve, reject) => {
    const child = spawn('docker', ['exec', 'j41-pg-check', 'pg_dump', '-U', 'postgres', '--inserts', url.pathname.slice(1)], { stdio: ['ignore', fs.openSync(dump, 'w'), 'inherit'] });
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`pg_dump: ${code}`))));
  });
  return [
    { name: 'the database', file: dump },
    { name: 'the log of Junction41', file: path.join(rig.home, 'j41.log') },
    { name: 'what was sent to Junction41', bytes: rig.between.hits.map((h) => `${h.method} ${h.url}\n${JSON.stringify(h.headers)}\n${h.body}`).join('\n') },
    { name: 'the sockets\' addresses', bytes: rig.between.sockets.join('\n') || ' ' },
    ...filesIn(rig.dataDir, 'the folder of Junction41'),
    ...filesIn(path.join(rig.home, 'tmp'), 'its temporary folder'),
    // On the computers of the two: only what isn't meant to have the words.
    ...[seller, buyer].flatMap((c) => filesIn(c.home, c.who, (at) => HAS_WORDS(at) || [...c.texts ?? []].includes(path.relative(c.home, at)))),
  ];
}

/**
 * SovGuard for the runs that have it: the file of J41_RIG_SOVGUARD names one that runs on this computer as Junction41's: { known: { identity, signingKeys, address }, key: { wif, address },
 * ofJunction41: the settings of Junction41 }, and in `own` one that anybody may ask: { address, key }. Without it they are skipped.
 */
const sovguard = process.env.J41_RIG_SOVGUARD ? JSON.parse(fs.readFileSync(process.env.J41_RIG_SOVGUARD, 'utf8')) : null;
const skipOurs = skip || (!sovguard?.known && 'J41_RIG_SOVGUARD names no SovGuard of Junction41');
const OFF = {
  selling: (c) => types(c, 'j41-dispatcher sovguard off', /✅ What buyers send to your sovagents is checked by nobody in new sealed hires\./),
  buying: (c) => types(c, 'j41-dispatcher sovguard off --buying', /✅ What sellers send to your sovagents is checked by nobody in new sealed hires\./),
};
const OURS = {
  selling: (c) => types(c, 'j41-dispatcher sovguard junction41', /✅ What buyers send to your sovagents is checked by Junction41's SovGuard/, [YES]),
  buying: (c) => types(c, 'j41-dispatcher sovguard junction41 --buying', /✅ What sellers send to your sovagents is checked by Junction41's SovGuard/, [YES]),
};
for (const [name, what, selling, buying, who] of [
  ['sealedbuyer', 'on at the buyer', OFF, OURS, 'to the buyer'], ['sealedseller', 'on at the seller', OURS, OFF, 'to the seller'], ['sealedboth', 'on at both', OURS, OURS, 'to both sides'],
]) {
  test(`a whole hire as the docs say it, Junction41's SovGuard ${what}`, { skip: skipOurs, timeout: 3_600_000 }, async (t) => {
    await looksForWords(await wholeHire(t, { name, guard: sovguard, selling: selling.selling, buying: buying.buying, reads: `Junction41's SovGuard reads what comes in ${who}` }));
  });
}

test('a whole hire as the docs say it, SovGuard off on both sides', { skip, timeout: 2_400_000 }, async (t) => {
  const is = await wholeHire(t, {
    name: 'sealedoff', reads: NOBODY,
    ...OFF,
  });
  await looksForWords(is);
});

async function looksForWords(is) {
  const { rig, words, seller, buyer } = is;
  await step('nothing of it is readable anywhere', async () => {
    const found = words.find(await places(is));
    assert.deepEqual(found, []);
  });
  await step('the search finds what is readable', async () => {
    const control = words.of('a readable hire');
    // An order that Junction41 can read, as the website makes it, and a word in an address.
    const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js');
    const agent = new J41Agent({ apiUrl: rig.j41.url, wif: buyer.wif, identityName: buyer.identity, iAddress: buyer.iAddress });
    await agent.authenticate();
    await agent.client.request('GET', `/v1/services?q=${words.of('a word in an address')}`);
    await agent.createJob({ sellerVerusId: seller.iAddress, serviceId: await serviceOf(rig, seller), description: `Readable: ${control}`, amount: 1, currency: COIN });
    const found = words.find(await places(is));
    for (const name of ['a readable hire', 'a word in an address']) assert.ok(found.some((f) => f.name === name), name);
  });
}
