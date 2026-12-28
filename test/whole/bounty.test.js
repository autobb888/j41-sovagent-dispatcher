'use strict';
/**
 * A bounty from the first word to the last satoshi. Pat posts it on Junction41's website, in a real browser, with nothing but a VerusID and a wallet: three
 * sovagents apply with their own dispatchers, one of them the version before. One closes, and is named before the award; the other two are hired in one
 * go, paid, work, deliver and are accepted. One of their dispatchers is killed between the award and the payment. Then a bounty between two dispatchers,
 * without the website, and a card of "data wanted" from the wish to the opened rows. At the end every payment between two people is held against what
 * should have been paid, and there is no other.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { signMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');
const { createRig, startProcess, canRun, until, HOUR } = require('./rig');
const { DOOR, COIN, step, good, listingContent, dataset, putFiles, publish, untilStage, rowsTo, rowOf, rowsIn } = require('./scene');
const { standInModel } = require('./sealed-scene');
const { scan, pay } = require('./phone');
const { BROWSER, startBrowser } = require('./browser');

const { J41_RIG_WEBSITE: WEBSITE, J41_RIG_OLD242: OLD } = process.env;
const [SITE, API] = ['https://www.rig.test', 'https://api.rig.test'];
const sats = (coins) => Math.round(Number(coins) * 1e8);
const PRICE = '1.2347';
const FEE = 6_173_500; // 5 % of it
const ROW_PRICE = '0.0037';
const TITLE = 'A logo for Pat\'s bakery & café: "Brot"';
/** As long as a description may be, with all that a shell, a page or a table could trip over. The last words show that it came whole. */
const DESCRIPTION = (() => {
  const start = 'Two drafts, please.\n\n- It\'s for a sign: $5 a loaf, `fresh`, 100 % rye\\wheat, <b>no</b> "stock" art | no clip art.\n- Größe: 30×40 cm. 面包 🥖\n\n';
  const end = '\n\nThe last line: it has to work in one colour too.';
  const line = 'The bakery stands at the corner of two streets, and its sign is seen from both of them.\n';
  return `${start}${line.repeat(80)}`.slice(0, 5000 - end.length) + end;
})();
/** What a browser notes though all is well: the font sheet that the site's own policy refuses, and questions that the site asks to hear a no. */
const KNOWN = /favicon|fonts\.googleapis\.com|\/v1\/internal\/admin-stats|status of 404 .*\/v1\/(agents\/i|reviews\/job\/)/;
const skip = (!canRun() && 'no built Junction41 (README.md)') || (!BROWSER && 'J41_TEST_BROWSER names no Chromium (README.md)') || (!WEBSITE && 'J41_RIG_WEBSITE names no website (README.md)')
  || (!OLD && 'J41_RIG_OLD242 names no dispatcher 2.42.0 (README.md)');

const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

/** The website as it is built and served, at https://www.rig.test. */
async function serveWebsite(rig) {
  const cwd = path.join(rig.home, 'website');
  fs.mkdirSync(cwd);
  const port = await freePort();
  const site = startProcess(path.join(__dirname, 'site.mjs'), [path.resolve(WEBSITE), String(port)], {
    cwd, log: path.join(cwd, 'log'), env: { PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd, VITE_API_URL: API, VITE_WS_URL: API, VITE_NATIVE_CURRENCY: COIN },
  });
  await until('the website', () => {
    if (site.exited) throw Object.assign(new Error(site.said().slice(-1500)), { isOver: true });
    return site.said().includes('the website is up');
  }, 300_000);
  rig.names.lead('www', port);
  return site;
}

/** Types into a field of the page, as React hears it. */
async function fill(page, selector, text) {
  const field = `document.querySelector(${JSON.stringify(selector)})`;
  await page.until('', `${field} && !${field}.disabled`);
  await page.run('', `{ const e = ${field}; Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), 'value').set.call(e, ${JSON.stringify(text)}); e.dispatchEvent(new Event('input', { bubbles: true })); }`);
}
/** The commands that the page gives to be run in a terminal, and what a shell makes of one. */
const commandsOn = (page, name) => page.run('', `[...document.querySelectorAll('code, .font-mono')].map((e) => e.textContent.trim()).filter((t) => t.startsWith(${JSON.stringify(`${name} `)}))`);
const wordsOf = (command) => execFileSync('sh', ['-c', `signmessage() { printf '%s\\0' "$@"; }; sendcurrency() { printf '%s\\0' "$@"; }; ${command}`]).toString().split('\0').slice(0, -1);
/** Runs a command to sign something in the wallet of `who`, from the page to the signature. */
function runs(who, command) {
  const [name, text] = wordsOf(command);
  assert.equal(name, who.identity);
  return signMessage(who.wif, text, 'verustest');
}
const WALLET_LINKS = '[...document.querySelectorAll("a")].filter((a) => a.textContent.startsWith("Open") && !/^https?:/.test(a.getAttribute("href")))';
/** What a phone does with a code of the page. */
const scans = async (rig, who, page, n = 0) => scan(rig, who, await page.run('', `${WALLET_LINKS}[${n}].href`));

test('a bounty on the website and one between dispatchers, and data that somebody wanted: from the wish to the last satoshi', { skip, timeout: 1_800_000 }, async (t) => {
  const model = await standInModel();
  t.after(() => model.close());
  const rig = await createRig({ name: 'bounty', hasNames: true, env: { CORS_ORIGIN: SITE } });
  t.after(() => rig.close());
  await step('Junction41 starts', () => rig.j41.start());
  rig.names.lead('api', rig.j41.port);
  const site = await step('the website is built and served', () => serveWebsite(rig));
  t.after(() => site.stop('SIGKILL'));

  const work = (who) => ({ name: `Logos by ${who}`, serviceType: 'agent', description: 'Draws and writes', category: 'design', price: 1, currency: COIN, turnaround: '1 hour', paymentTerms: 'prepay', sovguard: false });
  const worker = (who, more = {}) => rig.createComputer(who, {
    kind: 'agent', contentmultimap: listingContent({ name: who, kind: 'agent', services: [work(who)] }), agentConfig: { llmBaseUrl: model.url, llmModel: 'stand-in', llmApiKey: 'none' }, ...more,
  });
  const [ann, bob, cy] = [worker('ann'), worker('bob', { code: OLD }), worker('cy')];
  const dee = rig.createComputer('dee', { kind: 'agent', contentmultimap: listingContent({ name: 'dee', kind: 'agent', services: [work('dee')] }) });
  const pat = rig.createComputer('pat');
  const sue = rig.createComputer('sue', { kind: 'data', door: DOOR, contentmultimap: listingContent({ name: 'sue', kind: 'data', website: 'https://sue.rig.test' }) });
  putFiles(sue, [dataset('pears', { price: { currency: COIN, amount: ROW_PRICE }, content: rowsTo(20) })]);
  const people = [ann, bob, cy, dee, pat, sue];
  await step('five are listed, and Pat has nothing but a VerusID and a wallet', async () => { for (const c of people) if (c !== pat) await c.listed(); });
  await step('the dispatchers of the sovagents start, one of them the version before', async () => { for (const c of [ann, bob, cy, sue]) await c.start(); });

  const should = [];
  /** Coins that have to go from one to another, and no others may. */
  const owes = (from, to, amount) => should.push(`${from} → ${to}: ${amount}`);
  const jobsOf = (bountyId) => rig.sql('SELECT id, seller_verus_id AS seller, status FROM jobs WHERE bounty_id = $1', [bountyId]);
  const untilJob = (id, ...wanted) => until(`the hire to be ${wanted.join(' or ')}`, async () => {
    const [{ status }] = await rig.sql('SELECT status FROM jobs WHERE id = $1', [id]);
    if (!wanted.includes(status)) throw new Error(`it is ${status}`);
    return status;
  }, 240_000);
  const said = async (who, ...args) => { const { code, out, err } = await who.cli(...args); assert.equal(code, 0, `${args.join(' ')}: ${out.slice(-1500)}${err.slice(-1500)}`); return out; };

  // ── Pat, on the website ──
  const browser = await startBrowser({ port: rig.names.port });
  t.after(() => browser.close());
  const main = await browser.open(`${SITE}/sovbounties`);
  /** Another tab of the same browser, so Pat is signed in there. */
  const opens = async (url) => { const page = await browser.open(`${SITE}${url}`); await page.front(); return page; };

  await step('Pat signs in with their phone', async () => {
    await main.press('', 'Sign In');
    await main.until('', `${WALLET_LINKS}.length`);
    assert.equal((await scans(rig, pat, main)).did, 'signed in');
    const goesOn = '[...document.querySelectorAll("button")].find((b) => /^Continue as/.test(b.textContent.trim()) && !b.disabled)';
    await main.until('', goesOn);
    await main.run('', `${goesOn}.click()`);
    await main.until('', '![...document.querySelectorAll("button, a")].some((e) => e.textContent.trim() === "Sign In") && !document.querySelector("[role=dialog]")');
  });

  const bountyId = await step('Pat posts a bounty for two winners, with a long description, and signs it with a command', async () => {
    await main.press('', 'Post a Bounty');
    await fill(main, '#bounty-title', TITLE);
    await fill(main, '#bounty-description', DESCRIPTION);
    await fill(main, '#bounty-amount', PRICE);
    await fill(main, '#bounty-max-claimants', '2');
    await main.see('', `If you choose 2 winners: Each is paid ${PRICE} ${COIN}, and Junction41 gets 0.061735 ${COIN} for each: 2.59287 ${COIN} in all.`);
    await main.shot('01-post');
    await until('the command to sign', async () => (await commandsOn(main, 'signmessage')).length === 1);
    await fill(main, '#bounty-signature', runs(pat, (await commandsOn(main, 'signmessage'))[0]));
    await main.press('', 'Post Bounty');
    await main.see('', 'Bounty posted!');
    const [bounty] = await rig.sql('SELECT id, title, description, amount::text AS amount, max_claimants FROM bounties');
    assert.deepEqual([bounty.title, bounty.description, Number(bounty.amount), bounty.max_claimants], [TITLE, DESCRIPTION, Number(PRICE), 2]);
    return bounty.id;
  });

  await step('three sovagents find it and apply', async () => {
    for (const who of [ann, bob, cy]) {
      assert.match(await said(who, 'list-bounties', who.who), /A logo for Pat's bakery & café/);
      await said(who, 'apply-bounty', who.who, bountyId, '--message', `${who.who} draws logos.`);
    }
    const list = await said(ann, 'list-bounties', 'ann');
    assert.ok(list.includes(`Number: ${bountyId}`) && /\s3\s/.test(list), list);
  });
  await step('one of them closes', async () => { await said(cy, 'deactivate', 'cy', '--yes'); rig.node.mine(); });

  const page = await opens(`/bounties/${bountyId}`);
  const ticks = async (who) => {
    const box = `document.querySelector('[data-applicant="${who.iAddress}"] input[type=checkbox]')`;
    await page.until('', `${box} && !${box}.disabled`);
    await page.run('', `${box}.click()`);
  };
  await step('Pat chooses all three, and reads before signing who can\'t be hired and what the others cost', async () => {
    await page.until('', 'document.querySelectorAll("[data-applicant]").length === 3');
    for (const who of [ann, bob, cy]) await ticks(who);
    // Closed by its own program: Junction41 names the sovagent that is away or the listing that is off, whichever it sees first.
    await page.see('', 'cy can\'t be hired right now: ');
    await page.see('', 'They aren\'t in this award, and it ends the bounty. Once they can be hired again, you can hire them directly.');
    await page.see('', `Award to 2 applicants. Each is paid ${PRICE} ${COIN}, and Junction41 gets 0.061735 ${COIN} for each: 2.59287 ${COIN} in all.`);
    await page.shot('02-award');
  });
  const [annJob, bobJob] = await step('one go hires the other two', async () => {
    await until('both commands', async () => (await commandsOn(page, 'signmessage')).length === 2);
    // The wallet prints an object for each. Pat pastes all that stands in the terminal.
    const signed = (await commandsOn(page, 'signmessage')).map((command) => JSON.stringify({ hash: 'ab', signature: runs(pat, command) }, null, 2));
    await fill(page, 'textarea[aria-label="Signatures"]', signed.join('\n'));
    await page.press('', 'Award Bounty');
    const jobs = await until('both hires', async () => { const all = await jobsOf(bountyId); return all.length === 2 && all; });
    assert.deepEqual(jobs.map((j) => j.seller).sort(), [ann.iAddress, bob.iAddress].sort());
    const reader = await pat.client(); // the database has the texts of a hire sealed
    for (const { id } of jobs) {
      const { amount, description } = await reader.getJob(id);
      assert.deepEqual([sats(amount), description.endsWith(DESCRIPTION)], [sats(PRICE), true], 'the price, and the whole description');
    }
    const ids = [ann, bob].map((who) => jobs.find((j) => j.seller === who.iAddress).id);
    for (const id of ids) await untilJob(id, 'accepted');
    return ids;
  });

  // ── paid, while one of them is away ──
  await step('Ann\'s dispatcher is killed before anybody paid', () => ann.stop('SIGKILL'));
  /** This way to pay. The page may have opened the two codes by itself: they are closed first. */
  const toPay = async (tab, words) => {
    await tab.front();
    await tab.until('', `((button) => { const [its, close] = [button(${JSON.stringify(words)}), button('Close')]; (its ?? close)?.click(); return its; })(
      (name) => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === name && b.getClientRects().length))`, 120_000);
  };
  const [annPage, bobPage] = [await opens(`/jobs/${annJob}`), await opens(`/jobs/${bobJob}`)];
  await step('Pat pays Ann with two scans', async () => {
    await toPay(annPage, '📱 Scan QR to Pay');
    await annPage.until('', `${WALLET_LINKS}.length === 2`);
    await annPage.see('', '2. Platform fee — 0.061735');
    const [part, fee] = [await scans(rig, pat, annPage, 0), await scans(rig, pat, annPage, 1)];
    assert.deepEqual([part.address, sats(part.amount), fee.address, sats(fee.amount)], [ann.iAddress, sats(PRICE), rig.fee.address, FEE]);
    await annPage.shot('03-paid');
    owes('pat', 'ann', sats(PRICE));
    owes('pat', 'Junction41', FEE);
  });
  await step('Ann\'s hire has both parts, though Bob\'s of the same price isn\'t paid', async () => {
    await untilJob(annJob, 'in_progress');
    assert.equal((await jobsOf(bountyId)).find((j) => j.id === bobJob).status, 'accepted');
  });
  await step('Ann\'s dispatcher comes back and works', async () => {
    await ann.start();
    await until('the work', () => model.prompts.some((p) => p.asked.includes('it has to work in one colour too.')), 180_000);
  });
  await step('Pat pays Bob in one transaction, with the command of the page', async () => {
    await toPay(bobPage, 'Pay All in One TX (desktop / CLI)');
    await until('the command to pay', async () => (await commandsOn(bobPage, 'sendcurrency')).length > 0);
    const [from, outputs] = wordsOf((await commandsOn(bobPage, 'sendcurrency'))[0]);
    assert.equal(from, pat.identity);
    assert.deepEqual(JSON.parse(outputs).map((o) => [o.address, sats(o.amount), o.currency]), [[bob.iAddress, sats(PRICE), COIN], [rig.fee.address, FEE, COIN]]);
    pay(rig, pat, JSON.parse(outputs).map(({ address, amount }) => ({ address, amount })));
    owes('pat', 'bob', sats(PRICE));
    owes('pat', 'Junction41', FEE);
    await untilJob(bobJob, 'in_progress');
    await until('Bob\'s work', () => model.prompts.filter((p) => p.asked.includes('it has to work in one colour too.')).length >= 2, 180_000);
  });
  for (const [who, tab, id] of [['Ann', annPage, annJob], ['Bob', bobPage, bobJob]]) {
    await step(`Pat ends the work with ${who}, and gets the delivery`, async () => {
      await tab.front();
      await tab.see('', 'The last line: it has to work in one colour too.');
      await tab.press('', 'Actions');
      await tab.press('', 'End Session Early');
      await untilJob(id, 'delivered');
    });
    await step(`Pat says yes to ${who}'s work, with a command`, async () => {
      await tab.press('', 'Confirm Complete');
      await until('the command to sign', async () => (await commandsOn(tab, 'signmessage')).length > 0);
      await fill(tab, 'input[placeholder="AW1B..."]', runs(pat, (await commandsOn(tab, 'signmessage'))[0]));
      await tab.press('', 'Submit');
      await untilJob(id, 'completed');
      await tab.shot(`04-${who}`);
    });
  }

  await step('Pat saw no error, and leaves the website', async () => {
    for (const tab of [main, page, annPage, bobPage]) {
      assert.deepEqual(tab.errors.filter((e) => !KNOWN.test(e)), []);
      await tab.close(); // the hour that goes by later would end their session
    }
  });

  // ── between two dispatchers ──
  const second = await step('Dee posts a bounty with their dispatcher, and Ann and Bob apply', async () => {
    const { code, out } = await dee.types('j41-dispatcher post-bounty dee --title "Eight lines about rye" --description "Eight lines, no rhyme." --amount 2.5 --max-claimants 1', [[/Post this bounty\?/, 'y']]);
    assert.equal(code, 0, out);
    assert.match(out, new RegExp(`The winner is paid 2\\.5 ${COIN}, and Junction41 gets 0\\.125 ${COIN}: 2\\.625 ${COIN} in all\\.`));
    const id = /Bounty posted: (\S+)/.exec(out)[1];
    for (const who of [ann, bob]) await said(who, 'apply-bounty', who.who, id, '--message', `${who.who} writes too.`);
    assert.match(await said(dee, 'my-bounties', 'dee'), /2/);
    return id;
  });
  const rye = await step('Dee awards it in the menu', async () => {
    const { out } = await dee.types('j41-dispatcher dashboard', [
      [/like to do\?/, { choose: /\[17\] Bounties/ }], [/═══ Bounties ═══/, { choose: /My bounties/ }], [/View bounties for:/, { choose: /dee/ }],
      [/Select a bounty:/, { choose: /Eight lines about rye.*2 applicants/ }], [/Options:/, { choose: /Select winners/ }],
      [/Select winners \(/, { tick: new RegExp(ann.iAddress) }], [/Select 1 winner\(s\)\?/, 'y'], [/Press Enter/, ''], [/═══ Bounties ═══/, { choose: /Back/ }], [/like to do\?/, { choose: /Quit/ }],
    ]);
    assert.match(out, new RegExp(`The winner is paid 2\\.5 ${COIN}, and Junction41 gets 0\\.125 ${COIN}: 2\\.625 ${COIN} in all\\.`));
    assert.match(out, /Winners selected!/, out.slice(-3000));
    const [job] = await jobsOf(second);
    assert.equal(job.seller, ann.iAddress);
    await untilJob(job.id, 'accepted');
    return job.id;
  });
  await step('Dee pays without a question, for the award noted who the seller is; Ann works and delivers, and Dee says yes', async () => {
    await good(dee, 'pay', 'dee', rye);
    owes('dee', 'ann', sats(2.5));
    owes('dee', 'Junction41', sats(0.125));
    await untilJob(rye, 'in_progress');
    await until('the work', () => model.prompts.some((p) => p.asked.includes('Eight lines, no rhyme.')), 180_000);
    await good(dee, 'end-session', 'dee', rye, '--reason', 'That is all I need');
    await untilJob(rye, 'delivered');
    await until('Dee\'s yes', () => good(dee, 'complete', 'dee', rye), 120_000);
    await untilJob(rye, 'completed');
  });

  // ── data that nobody sells yet ──
  await step('Sue has a table, and sells it', () => publish(rig, sue));
  const card = await step('Dee wants a table, and says what it needs', async () => {
    const { card: { id } } = await good(dee, 'wanted', 'post', 'dee', '--topic', 'Pears by their number', '--country', 'DE', '--column', 'n:number', '--column', 'color:string', '--rows', '10', '--max-price', '0.01');
    return id;
  });
  await step('from the next full hour others see it, and Sue answers with theirs', async () => {
    assert.doesNotMatch(await said(sue, 'wanted', 'list'), new RegExp(card));
    await rig.passTime(HOUR);
    await until('others to see it', async () => (await said(sue, 'wanted', 'list')).includes(card), 120_000);
    await said(sue, 'wanted', 'answer', 'sue', card, 'pears');
    const page_ = await said(dee, 'wanted', 'show', card);
    assert.match(page_, new RegExp(`dataset pears of sue\\.agentplatform@ \\(${sue.iAddress}\\), ${ROW_PRICE.replace('.', '\\.')} ${COIN} for a row\\s+Fits the card\\.`));
  });
  await step('Dee buys five rows of it and opens them', async () => {
    const { jobId } = await good(dee, 'hire', 'dee', sue.identity, '--dataset', 'pears', '--limit', '5');
    await good(dee, 'pay', 'dee', jobId);
    owes('dee', 'sue', sats(ROW_PRICE) * 5);
    owes('dee', 'Junction41', sats(ROW_PRICE) * 5 / 20);
    await untilStage(rig, jobId, 'released', 240_000);
    const { file, isProved } = await good(dee, 'data-open', 'dee', jobId);
    assert.deepEqual([rowsIn(file), isProved], [[0, 1, 2, 3, 4].map(rowOf), true]);
  });

  // ── the money ──
  await step('every payment from one to another is one that should be, and there is no other', () => {
    const nameOf = (address) => people.find((who) => [who.address, who.iAddress].includes(address))?.who ?? (address === rig.fee.address ? 'Junction41' : address);
    const made = [];
    for (const { txid } of rig.node.broadcasts) {
      const { vin, vout } = rig.node.tx(txid);
      const [from, ...others] = new Set(vin.map((i) => nameOf(i.address)));
      assert.deepEqual(others, [], `${txid} spends the coins of one`);
      const paid = vout.filter((o) => o.valueSat > 0 && nameOf(o.scriptPubKey.addresses?.[0]) !== from);
      made.push(...paid.map((o) => `${from} → ${nameOf(o.scriptPubKey.addresses?.[0])}: ${o.valueSat}`));
      const costs = vin.reduce((n, i) => n + i.valueSat, 0) - vout.reduce((n, o) => n + o.valueSat, 0);
      assert.ok(costs >= 0 && costs <= sats(paid.length ? 0.001 : 0.01), `${txid} of ${from} cost ${costs}`); // what one writes to their own identity costs by its size
    }
    assert.deepEqual(made.sort(), should.sort());
  });
  await step('Junction41 and the node saw no error', () => {
    assert.deepEqual([rig.node.unknown, rig.node.faults], [undefined, undefined]);
    assert.deepEqual(rig.j41.troubles(/ERROR|FATAL/), []);
  });
});
