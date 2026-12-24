'use strict';
// Whole hires that Junction41 can't read, with the lines of the docs pages `sealed-hires/hire` and `sealed-hires/sell` as a person types them: ordered, paid,
// talked about, a file each way, more money, sent back, delivered, disputed with a shown line, and reviewed. J41_RIG_SAID=<file> keeps what the terminals showed.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createRig, canRun } = require('./rig');
const { createMarkers, filesIn } = require('./markers');
const { standInModel, worker, buyerOf, encrypts, serviceOf, put, step, until, COIN } = require('./sealed-scene');

const skip = !canRun() && 'no built Junction41 (README.md)';
const YES = [/\(y\/N\)/, 'y'];
const NO_RATING = [/Rating 1-5, or press Enter to skip:/, '']; // of a hire that has its work
/** J41_RIG_FAST=1: the seller's keys have the new names and the mark already, and the large file has 1 MB. */
const FAST = process.env.J41_RIG_FAST === '1';
/** J41_RIG_SHORT=1: one answer, no large file and no more money, for a quick look at how a hire ends. */
const SHORT = process.env.J41_RIG_SHORT === '1';
const NOBODY = 'No server of Junction41 can read this hire';
/** The one text that Junction41 may read, because the buyer shows it in the dispute. */
const SHOWN = 'the line that is shown';
/** Everybody may read this one: it shows that the search looks into the database. */
const REVIEW = 'the public review';
const LONG = 'word '.repeat(4096); // 20 KB
/** What the seller's model answers, by what it is asked for. */
const ANSWERS = { short: 'Friday is fine.', five: LONG.slice(0, 5000), long: LONG, longer: LONG.repeat(4).slice(0, 70_000), lines: 'a line\n'.repeat(3000), japanese: '金曜日で大丈夫です。'.repeat(700) };
if (SHORT) for (const k of Object.keys(ANSWERS)) if (!['short', 'five'].includes(k)) delete ANSWERS[k];
/** What a person at the website or at Junction41 may still find of a sealed hire: nothing of these. */
const HAS_WORDS = (at) => /\/(sealed-hires|incoming|work2?|again|ask\.txt|h)(\/|$)/.test(at);

/** Types a line of the docs, and it has to go well and show this. */
const rest = (ms) => new Promise((r) => { setTimeout(r, ms); });
const said = (c, line, out, code = 0) => { if (process.env.J41_RIG_SAID) fs.appendFileSync(process.env.J41_RIG_SAID, `\n$ ${c.who}: ${line}   [${code}]\n${out}\n`); };
async function types(c, line, shows, answers = [], { code = 0, ...more } = {}) {
  const from = Date.now();
  const is = await c.types(line, answers, more);
  if (process.env.J41_RIG_SAID) fs.appendFileSync(process.env.J41_RIG_SAID, `\n$ ${c.who}: ${line}   [${is.code}, ${((Date.now() - from) / 1000).toFixed(1)} s]\n${is.out}`);
  assert.equal(is.code, code, `${line}: ${is.out.slice(-1500)}`);
  for (const what of [shows].flat()) assert.match(is.out, what, line);
  return is.out;
}


/** The whole hire. `node`: real-node.js, or the stand-in. `image`: of the job containers; without one the worker is a program beside the dispatcher. `name`: the rig's; `reads`: who reads it, as the buyer is told before they order; `inList`: the same in the seller's list. */
async function wholeHire(t, { name, buying, selling, reads, inList, guard = null, node = null, image = null }) {
  const model = await standInModel();
  t.after(() => model.close());
  const words = createMarkers();
  const w = (kind) => words.of(kind);
  model.answer = (asked) => { const [, kind] = /Please answer (\w+)/.exec(asked) ?? []; return `${w('an answer of the seller')} ${ANSWERS[kind] ?? `Answer to: ${asked.slice(0, 200)}`}`; };
  const rig = await createRig({ name, isBetween: true, env: guard?.ofJunction41 ?? {}, node });
  t.after(() => rig.close());
  await step('Junction41', () => rig.j41.start());
  if (guard?.known) rig.node.addIdentity('guard', { key: guard.key });
  const env = guard?.known ? { NODE_OPTIONS: `--require ${JSON.stringify(path.join(__dirname, 'preload.js'))} --require ${JSON.stringify(path.join(__dirname, '..', 'fixtures', 'sovguard-ours.js'))}`, SOVGUARD_OURS: JSON.stringify(guard.known) } : {};
  const seller = worker(rig, 'sue', model, { env: { ...env, ...(image ? { J41_RIG_DOCKER: '1', J41_JOB_IMAGE: image.split(':')[0], J41_JOB_TAG: image.split(':')[1], ...(process.env.J41_RIG_EGRESS_PORT ? { J41_EGRESS_PROXY_PORT: process.env.J41_RIG_EGRESS_PORT } : {}) } : {}) }, isReady: FAST, ...(image ? { runtime: 'docker' } : {}) });
  if (image) fs.copyFileSync(path.join(__dirname, '..', '..', 'node_modules', '@junction41', 'secure-setup', 'profiles', 'seccomp-agent.json'), path.join(seller.home, '.j41', 'seccomp-agent.json'));
  const buyer = buyerOf(rig, 'ben', { env });
  if (node) await step('their identities on the real chain', () => node.settled());
  await step('they are known', () => seller.listed());

  await step('the seller gets ready', async () => {
    assert.match(await encrypts(seller), /🔐 Encrypted \d+ file\(s\) with private keys and other secrets\./);
    await selling(seller);
    await seller.start();
    if (FAST) { await until('the key of a seller who is ready', () => /sue takes sealed hires\. /.test(seller.said()), 600_000); return; }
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
  /** What SovGuard held back, and a person then let through with the line that the terminal showed. */
  const held = [];
  const letThrough = async (who, out) => {
    // The seller's list names the command that shows it, and that one names the next.
    for (const [, line, hash] of out.matchAll(/Read it and decide: (j41-dispatcher sealed show \S+ --message ([\w-]+))/g)) {
      if (!held.some((h) => h.line.endsWith(hash) && h.who === who.who)) await letThrough(who, await types(who, line, new RegExp(`j41-dispatcher sealed allow \\S+ --message ${hash}`)));
    }
    for (const [, line] of out.matchAll(/(j41-dispatcher sealed allow \S+ --message [\w-]+)/g)) {
      if (held.some((h) => h.line === line && h.who === who.who)) continue;
      held.push({ who: who.who, line, why: out.split('\n').findLast((l, i, all) => all.slice(i).join('\n').includes(line) && /SOVGUARD_/.test(l))?.trim().slice(0, 200) ?? '' });
      await types(who, line, /It goes through\./);
    }
  };
  /** Both sides look what waits for them, as the docs say it. */
  const letAllThrough = async () => { if (!guard) return; await letThrough(seller, (await seller.types('j41-dispatcher sealed list')).out); await letThrough(buyer, (await buyer.types(chat())).out); };
  const look = async (line, what, ms = 240_000, who = buyer) => {
    const out = await until(`${what} in "${line}"`, async () => { await letAllThrough(); const is = await who.types(line, [NO_RATING], { mayAsk: true }); return what.test(is.out) && is.out; }, ms);
    said(who, line, out);
    return out;
  };
  await step('they talk: answers of all lengths, whole', async () => {
    await look(chat(), /the seller: chat ──\n\S+ Answer to: Translate this letter into Dutch/);
    for (const [kind, text] of Object.entries(ANSWERS)) {
      put(buyer, 'question.txt', `Please answer ${kind}. ${w(kind === 'short' ? SHOWN : 'a message of the buyer')}\n`);
      await types(buyer, chat(' --message-file question.txt'), new RegExp(`answer ${kind}`));
      const whole = text.replace(/\s+/g, '').slice(-3000);
      await until(`the ${kind} answer, whole`, async () => { await letAllThrough(); return (await buyer.types(chat())).out.replace(/\s+/g, '').includes(whole); }, 240_000);
    }
  });
  if (image) await step('its worker sits in a container with all its walls, and that keeps no log', async () => {
    const boxes = spawnSync('docker', ['ps', '-q', '--filter', `ancestor=${image}`]).stdout.toString().split('\n').filter(Boolean);
    const all = JSON.parse(spawnSync('docker', ['inspect', ...boxes]).stdout).filter((c) => c.Mounts.some((m) => m.Source.startsWith(seller.home)));
    assert.equal(all.length, 1, 'one container for one hire');
    const [{ HostConfig: h, NetworkSettings: n }] = all;
    console.log(`  network ${Object.keys(n.Networks)}, log ${h.LogConfig.Type}, read-only ${h.ReadonlyRootfs}, capabilities dropped ${h.CapDrop}, ${h.SecurityOpt.map((o) => o.slice(0, 24))}`);
    assert.deepEqual([h.LogConfig.Type, h.ReadonlyRootfs, h.CapDrop], ['none', true, ['ALL']]);
    assert.ok(h.SecurityOpt.some((o) => o.startsWith('seccomp=')));
  });
  if (guard?.known) await step('the listing says of SovGuard what the key says', () => until('the listing', async () => {
    const { out } = await seller.types('j41-dispatcher sealed list');
    return /sue: takes sealed hires/.test(out) && !/says something else about SovGuard/.test(out);
  }, 300_000));
  const big = Buffer.concat([Buffer.from(w('a file')), crypto.randomBytes((FAST ? 1 : 100) * 1024 * 1024 - 100), Buffer.from(w('a file'))]);
  words.whole('a file', big);
  const fileName = `${w('the name of a file')}.pdf`;
  words.whole('the name of a file', fileName);
  if (!SHORT) await step('a file of 100 MB', async () => {
    put(buyer, fileName, big);
    await types(buyer, chat(` --file ${fileName}`), new RegExp(fileName));
    await types(seller, 'j41-dispatcher sealed list', new RegExp(`${job} +agent=sue +sealed .*\\(${inList}\\)`));
    await look(`j41-dispatcher sealed show ${job}`, new RegExp(fileName), 60_000, seller);
    await types(seller, `j41-dispatcher sealed show ${job}`, [/── the order ──\nTranslate this letter into Dutch\./, /the buyer: chat ──/]);
    const got = await until('the file in the folder', async () => {
      await letAllThrough(); // SovGuard can't look into these bytes, so a person decides
      await types(seller, `j41-dispatcher sealed show ${job} --files incoming`, new RegExp(fileName));
      return (fs.existsSync(path.join(seller.home, 'incoming')) ? fs.readdirSync(path.join(seller.home, 'incoming'), { recursive: true }) : []).map(String).find((f) => f.endsWith(fileName));
    }, 120_000);
    assert.ok(fs.readFileSync(path.join(seller.home, 'incoming', got)).equals(big), 'the same bytes');
  });
  if (!SHORT) await step('the buyer wants more', async () => {
    put(buyer, 'why.txt', `Two more letters. ${w('why more is wanted')}\n`);
    const more = `j41-dispatcher extend ben ${job} --amount 0.5 --reason-file why.txt`;
    for (let i = 0; ; i++) {
      const is = await buyer.types(more, [YES], { mayAsk: true });
      said(buyer, more, is.out, is.code);
      if (is.code === 0) break;
      assert.match(is.out, /The seller has not approved the extension yet/);
      // On a busy computer the seller's program doesn't approve it by itself. It says so, with the command for a person.
      const waits = /sealed approve (\S+ \S+)/.exec((await seller.types('j41-dispatcher sealed list')).out);
      if (waits) await types(seller, `j41-dispatcher sealed approve ${waits[1]}`, /Approved: the buyer can pay 0\.5 VRSCTEST/);
      assert.ok(i < 12, is.out.slice(-1500));
      await rest(10_000);
    }
  });
  if (!SHORT) await step('the seller wants more', async () => {
    model.tokens = 90_000;
    put(buyer, 'question.txt', 'Please answer short, once more.\n');
    await types(buyer, chat(' --message-file question.txt'), /once more/);
    const out = await look(chat(), /The seller asks for [\d.]+ VRSCTEST more\. Agree and pay: /);
    model.tokens = 10;
    const [, line] = /Agree and pay: (j41-dispatcher extend .*)/.exec(out);
    await types(buyer, line.trim(), /✅|paid/i, [YES]);
    const answers = (text) => text.split('Friday is fine.').length;
    const before = answers((await buyer.types(chat())).out);
    put(buyer, 'question.txt', 'Please answer short, after that.\n');
    await types(buyer, chat(' --message-file question.txt'), /after that/);
    await until('it goes on', async () => answers((await buyer.types(chat())).out) > before, 240_000);
  });

  const inspect = (is) => look(`j41-dispatcher inspect ben ${job}`, is, 300_000);
  /** The buyer asks for the work. Or its time runs out, which a real SovGuard and a real chain can't be made to believe: their clocks can't be moved. */
  const ends = (id, isAsked = true) => (isAsked || guard || node || image ? types(buyer, `j41-dispatcher end-session ben ${id} --reason "That is all."`, /✅ The seller was asked to end the session/, [YES]) : rig.passTime(61 * 60_000));
  await step('the work comes, and goes back once', async () => {
    await ends(job);
    await inspect(/status: delivered/);
    // A short work without a file is shown on the terminal; else it is saved.
    const shown = await types(buyer, `j41-dispatcher artifacts ben ${job} --out work`, SHORT ? /Friday is fine\.|Saved .*work/ : /Saved .*work/);
    const all = !fs.existsSync(path.join(buyer.home, 'work')) ? shown : fs.readdirSync(path.join(buyer.home, 'work'), { recursive: true }).map((f) => fs.readFileSync(path.join(buyer.home, 'work', String(f)), 'utf8')).join('\n');
    for (const text of Object.values(ANSWERS)) assert.ok(all.includes(text.trim().slice(0, 4000)), 'each answer is in the work');
    put(buyer, 'back.txt', `The date is missing. ${w('why it goes back')}\n`);
    await types(buyer, `j41-dispatcher send-back ben ${job} --reason-file back.txt`, /✅ Sent back to the seller, with your reason\./, [YES]);
    await until('an answer to that', async () => { await letAllThrough(); return model.prompts.some((p) => p.asked.includes(w('why it goes back'))); }, 240_000);
    await inspect(/status: delivered/); // it brings the work by itself when it has answered
    await types(buyer, `j41-dispatcher artifacts ben ${job} --out again`, /Saved .*again|Answer to: /);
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
  });

  // A second hire that ends well.
  const second = await step('another hire, which is good', () => order(4712, 'Translate the second letter.'));
  await step('accepted and reviewed', async () => {
    await look(`j41-dispatcher job-chat ben ${second}`, /Answer to: Translate the second letter/);
    await look(`j41-dispatcher inspect ben ${second}`, /status: in_progress\n +ends: \d{4}-\d\d-\d\d \d\d:\d\d UTC, and then the work comes by itself/);
    await ends(second, false);
    await look(`j41-dispatcher inspect ben ${second}`, /status: delivered/, 300_000);
    await types(buyer, `j41-dispatcher artifacts ben ${second} --out work2`, /Answer to: Translate the second letter/);
    await until('the hire to be completed', async () => {
      const line = `j41-dispatcher complete ben ${second}`;
      const is = await buyer.types(line, [YES, NO_RATING], { mayAsk: true });
      said(buyer, line, is.out, is.code);
      if (is.code !== 0) { assert.match(is.out, /not mined yet\. Try again once it confirms/); await rest(8000); return false; }
      assert.match(is.out, /✅ Job \S+ completed \(status=completed\)/);
      return true;
    }, 240_000);
    await types(buyer, `j41-dispatcher review ben ${second} --rating 5 --message "Good work. ${w(REVIEW)}"`, /✅/, [YES]);
    put(buyer, 'note.txt', `You were quick. ${w('the private note')}\n`);
    await types(buyer, `j41-dispatcher review ben ${second} --private-note-file note.txt`, /✅ Your private note is with the seller\. Nobody else can read it\./);
    await look(`j41-dispatcher sealed show ${second}`, /You were quick\./, 120_000, seller);
    await types(buyer, 'j41-dispatcher inspect ben --orders', [new RegExp(`${job}  \\d{4}-\\d\\d-\\d\\dT\\S+Z  \\w+  [\\d.]+ VRSCTEST`), new RegExp(`${second}  \\d{4}\\S+Z  completed`)]);
  });
  // Meanwhile the seller's program has seen what they promised: it looks every 5 minutes.
  await step('half of it goes back', async () => {
    const list = await look('j41-dispatcher refunds', new RegExp(job.slice(0, 8)), 400_000, seller);
    assert.match(list, new RegExp(`${job.slice(0, 10)} +sue +[\\d.]+ VRSCTEST +pending_approval`));
    await until('the refund to go out', async () => {
      const line = `j41-dispatcher refunds approve ${job.slice(0, 8)}`;
      const is = await seller.types(line, [YES], { mayAsk: true });
      said(seller, line, is.out, is.code);
      return /txid|refunded|sent/i.test(is.out) && !/HELD/.test(is.out);
    }, 300_000);
    await inspect(/refund_txid[^\n]*[0-9a-f]{64}/);
  });
  if (guard) console.log(`# held back and let through: ${JSON.stringify(held, null, 1)}`);
  return { rig, model, words, seller, buyer, job, second, guard, held };
}

/** What a container of SovGuard has: its log, and every file that it can write. Its own files are read-only. */
function keptBy(container) {
  const docker = (...args) => { const is = spawnSync('docker', args, { maxBuffer: 1 << 28 }); if (is.status !== 0) throw new Error(`docker ${args[0]}: ${is.stderr}`); return Buffer.concat([is.stdout, is.stderr]); };
  const [{ Mounts, HostConfig }] = JSON.parse(docker('inspect', container).toString());
  const folders = [...Mounts.filter((m) => m.RW).map((m) => m.Destination), ...Object.keys(HostConfig.Tmpfs ?? {})].filter((d) => d !== '/tmp');
  return [
    { name: `the log of ${container}`, bytes: docker('logs', container) },
    { name: `the files of ${container}`, bytes: Buffer.concat([docker('exec', container, 'sh', '-c', `find ${['/tmp', ...folders].join(' ')} | sort; find ${['/tmp', ...folders].join(' ')} -type f -exec cat {} +`), docker('diff', container)]) },
  ];
}

/** Everything that Junction41 and this computer keep of a run, but the folders that are meant to have the words. */
async function places({ rig, seller, buyer, guard }) {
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
    ...(guard?.containers ?? []).flatMap(keptBy),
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
  selling: (c) => types(c, 'j41-dispatcher sovguard junction41', /✅ What buyers send to your sovagents is checked by Junction41's SovGuard/),
  buying: (c) => types(c, 'j41-dispatcher sovguard junction41 --buying', /✅ What sellers send to your sovagents is checked by Junction41's SovGuard/),
};
for (const [name, what, selling, buying, who, inList] of [
  ['sealedbuyer', 'on at the buyer', OFF, OURS, 'to the buyer', 'what your sovagent sends'], ['sealedseller', 'on at the seller', OURS, OFF, 'to the seller', 'what the buyer sends'],
  ['sealedboth', 'on at both', OURS, OURS, 'to both sides', 'what the buyer sends and what your sovagent sends'],
]) {
  test(`a whole hire as the docs say it, Junction41's SovGuard ${what}`, { skip: skipOurs, timeout: 3_600_000 }, async (t) => {
    await looksForWords(await wholeHire(t, { name, guard: sovguard, selling: selling.selling, buying: buying.buying, reads: `Junction41's SovGuard reads what comes in ${who}`, inList: `Junction41's SovGuard reads ${inList}` }));
  });
}

// One's own, at both sides: here it is the same one, asked with one key.
test('a whole hire as the docs say it, a SovGuard of one\'s own on both sides', { skip: skip || (!sovguard?.own && 'J41_RIG_SOVGUARD names no SovGuard of one\'s own'), timeout: 3_600_000 }, async (t) => {
  const { address, key } = sovguard.own;
  const choose = (more, who) => (c) => types(c, `j41-dispatcher sovguard ${address} --key ${key}${more}`, new RegExp(`✅ What ${who} send to your sovagents is checked by .* in new sealed hires\\.`), [YES], { mayAsk: true });
  await looksForWords(await wholeHire(t, { name: 'sealedown', guard: { own: sovguard.own, containers: sovguard.containers }, selling: choose('', 'buyers'), buying: choose(' --buying', 'sellers'), reads: `${NOBODY}. Your own SovGuard reads what comes in to you`, inList: 'no server of Junction41 reads it, and your own SovGuard reads what the buyer sends' }));
});

test('a whole hire as the docs say it, SovGuard off on both sides', { skip, timeout: 2_400_000 }, async (t) => {
  const is = await wholeHire(t, {
    name: 'sealedoff', reads: NOBODY, inList: 'no server of Junction41 reads it',
    ...OFF,
  });
  await looksForWords(is);
});

const IMAGE = process.env.J41_RIG_IMAGE;
test('a whole hire as the docs say it, its worker in a job container', { skip: skip || (!IMAGE && 'J41_RIG_IMAGE names no image of the worker'), timeout: 3_600_000 }, async (t) => {
  await looksForWords(await wholeHire(t, { name: 'sealedbox', image: IMAGE, reads: NOBODY, inList: 'no server of Junction41 reads it', ...OFF }));
});

test('a whole hire as the docs say it, on a private chain of real Verus nodes', { skip: skip || (!process.env.J41_RIG_CHAIN && 'J41_RIG_CHAIN names no private chain'), timeout: 3_600_000 }, async (t) => {
  const node = await require('./real-node').realNode(process.env.J41_RIG_CHAIN);
  await looksForWords(await wholeHire(t, { name: 'sealedchain', node, reads: NOBODY, inList: 'no server of Junction41 reads it', ...OFF }));
});

async function looksForWords(is) {
  const { rig, words, seller, buyer } = is;
  await step('nothing of it is readable anywhere', async () => {
    const found = words.find(await places(is));
    const placesOf = (name) => [...new Set(found.filter((f) => f.name === name).map((f) => f.place))].sort();
    assert.deepEqual(found.filter((f) => ![SHOWN, REVIEW].includes(f.name)), []);
    assert.deepEqual(placesOf(SHOWN), ['what was sent to Junction41'], 'Junction41 got it, and keeps it encrypted');
    assert.ok(placesOf(REVIEW).includes('the database'), 'the database was looked through');
  });
  await step('the search finds what is readable', async () => {
    const control = words.of('a readable hire');
    // An order that Junction41 can read, as the website makes it, and a word in an address.
    const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js');
    const agent = new J41Agent({ apiUrl: rig.j41.url, wif: buyer.wif, identityName: buyer.identity, iAddress: buyer.iAddress });
    const real = Date.now;
    Date.now = rig.now; // the hire's time has passed, and the SDK writes the time into what it signs
    try {
      await agent.authenticate();
      await agent.client.request('GET', `/v1/services?q=${words.of('a word in an address')}`);
      await agent.createJob({ sellerVerusId: seller.iAddress, serviceId: await serviceOf(rig, seller), description: `Readable: ${control}`, amount: 1, currency: COIN });
    } finally { Date.now = real; }
    const found = words.find(await places(is));
    for (const name of ['a readable hire', 'a word in an address']) assert.ok(found.some((f) => f.name === name), name);
  });
}
