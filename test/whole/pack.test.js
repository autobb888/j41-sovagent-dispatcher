'use strict';
/**
 * Packs on a seller's own website, from the first command to the last satoshi. A seller puts two packs and the chat on sale; strangers with nothing
 * but a wallet buy there, in a real browser: the website, Junction41's frame in it, and in that the chat of the seller's dispatcher. What they pay
 * is what stands on their screen. At the end every payment between two people is held against what should have been paid, and there is no other.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createRig, canRun, until, HOUR } = require('./rig');
const { step, listingContent, COIN } = require('./scene');
const { newKey } = require('./node');
const { scan, pay } = require('./phone');
const { BROWSER, startBrowser } = require('./browser');

const LISTING = 'Questions about apples';
const [SHOP, EMBED] = ['https://shop.rig.test', 'https://embed.rig.test'];
const [FRAME, CHAT] = ['/embed/p/', '/chat'];
const DAY = 24 * HOUR;
const sats = (coins) => Math.round(Number(coins) * 1e8);
const coins = (n) => n / 1e8;
const skip = !canRun() ? 'no built Junction41 (README.md)' : !BROWSER && 'J41_TEST_BROWSER names no Chromium (README.md)';

/** The seller's website: the page that Junction41's website has for this, with its rules, where J41_RIG_WEBSITE names that folder. Else a small one with the same rules. */
function shopOf(line) {
  const from = process.env.J41_RIG_WEBSITE;
  const page = from ? fs.readFileSync(path.join(from, 'public', 'pack-test.html'), 'utf8') : '<!doctype html><title>A shop</title><h1>A shop</h1><!-- Here goes the line -->';
  const rules = from ? /server_name pack-test[\s\S]*?Content-Security-Policy "([^"]+)"/.exec(fs.readFileSync(path.join(from, 'nginx.conf'), 'utf8'))[1].replaceAll('https://embed.junction41.io', EMBED)
    : `default-src 'none'; script-src ${EMBED}/embed/v1.js; frame-src ${EMBED}/embed/p/; style-src 'unsafe-inline'`;
  const html = page.replace(/<!-- Here goes the line[\s\S]*?-->/, () => line);
  assert.ok(html.includes(line));
  return (req, res) => { res.writeHead(req.url === '/' ? 200 : 404, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': rules }); res.end(req.url === '/' ? html : ''); };
}

/** A model that says what it was asked. `prompts`: all that it got. `ms`: how long it takes. */
async function standInModel() {
  const model = { prompts: [], ms: 100 };
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const { messages } = JSON.parse(body);
    model.prompts.push(messages);
    await new Promise((r) => { setTimeout(r, model.ms); });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: `Answer to: ${messages.at(-1).content}` }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  return Object.assign(model, { url: `http://127.0.0.1:${server.address().port}/v1`, close: () => { server.closeAllConnections(); server.close(); } });
}

test('packs on a website: sold, used, stopped and paid back, and every payment that isn\'t as asked', { skip, timeout: 2_400_000 }, async (t) => {
  const model = await standInModel();
  t.after(() => model.close());
  const rig = await createRig({ name: 'pack', hasNames: true, env: { J41_CHAIN_READER: 'on', J41_SIGNED_CODES: 'on', J41_ORDERS_ENABLED: 'on', J41_EMBED_CHAT: 'on', J41_EMBED_ORIGIN: EMBED } });
  t.after(() => rig.close());
  const browser = await startBrowser({ port: rig.names.port });
  t.after(() => browser.close());
  await step('Junction41 starts', () => rig.j41.start());
  // The address of Junction41's part is written into the frame when it is built. Here it is the one of this rig, and nothing else is changed.
  rig.names.lead('embed', rig.j41.port, {
    change: (at, text) => (/\.js$/.test(at) && at !== '/embed/v1.js' ? text.replace(/(FEE_ADDRESS = ")R\w{33}(")/, (_, before, after) => `${before}${rig.fee.address}${after}`) : undefined),
  });

  const amy = rig.createComputer('amy', {
    kind: 'agent', door: 8080, contentmultimap: listingContent({ name: 'amy', kind: 'agent', services: [{ name: LISTING, serviceType: 'agent', description: 'Answers about apples', category: 'writing', price: 1, currency: COIN, turnaround: '1 hour', paymentTerms: 'prepay', sovguard: false }] }),
    agentConfig: { llmBaseUrl: model.url, llmModel: 'stand-in', llmApiKey: 'none' },
  });
  const cli = async (...args) => { const { code, out, err } = await amy.cli(...args); assert.equal(code, 0, `${args.join(' ')}: ${out.slice(-1500)}${err.slice(-1500)}`); return out; };
  /** What is written on the VerusID, and until Junction41 has read it. */
  const writes = async (...args) => { const out = await cli(...args, '--yes'); rig.node.mine(); return out; };

  // ── the seller ──
  await step('the seller is listed, and their dispatcher starts', async () => { await amy.listed(); await amy.start(); });
  await step('their listings become offers', () => writes('keys', 'move', 'amy'));
  const offer = await step('what isn\'t used comes back', async () => {
    const id = /^\s*([a-z0-9-]*apples[a-z0-9-]*)/m.exec(await cli('offer', 'list', 'amy'))?.[1];
    await writes('offer', 'set', 'amy', id, '--stopped', 'unused');
    return id;
  });
  await step('two packs', async () => {
    const said = await writes('packs', 'add', 'amy', LISTING, '--units', '7', '--unit', 'question', '--days', '30', '--price', '5');
    assert.match(said, /the share for what you didn't use comes back/, said);
    await writes('packs', 'add', 'amy', offer, '--units', '2', '--unit', 'question', '--days', '3', '--price', '1.5', '--name', 'A small pack');
  });
  const line = await step('the chat on their website', async () => {
    const said = await cli('site', 'add', 'amy', LISTING, '--on', SHOP, '--free', '1', '--yes');
    assert.match(said, /The chat .* is on/);
    assert.doesNotMatch(said, /can't be reached/, 'its own address leads to it');
    return /<script .*<\/script>/.exec(said)[0];
  });
  rig.names.lead('shop', shopOf(line));
  const placement = /data-placement="([^"]+)"/.exec(line)[1];
  await step('the packs are for sale', () => until('two packs', async () => {
    const { data } = await (await fetch(`${rig.j41.url}/v1/placements/${placement}`, { headers: {} })).json();
    if (data.closed || data.packs.length !== 2) throw new Error(JSON.stringify(data));
    return true;
  }));

  // ── the buyers ──
  /** Every payment from one of these to another that should be on the chain at the end: `Bob → Amy: 475009999`. */
  const should = [];
  const pays = (who, to, n) => should.push(`${who.name} → ${to}: ${n}`);
  const people = [{ name: 'amy', addresses: [amy.iAddress, amy.address] }, { name: 'Junction41', addresses: [rig.fee.address] }];
  /** Somebody who has 20 coins in a wallet, and nothing else. */
  function stranger(name) {
    const who = { name, ...newKey() };
    rig.node.fund(who.address, 20);
    rig.node.mine();
    people.push({ name, addresses: [who.address] });
    return who;
  }
  const sends = (who, outputs) => pay(rig, who, outputs.map(({ address, sats: n }) => ({ address, amount: coins(n) })));

  /** The website in their own browser, with the frame opened by its button. */
  async function visits(who, { isPhone = false } = {}) {
    who.browser ??= await browser.newVisitor();
    await who.page?.close();
    who.page = await browser.open(SHOP, { visitor: who.browser, isPhone });
    await who.page.press('', 'Ask a question');
    await who.page.see(FRAME, 'amy.agentplatform@');
    await who.page.see(CHAT, 'Ask what you want to know. 1 question a day is free.');
    return who.page;
  }
  /** Chooses a pack, up to the first thing to pay. Its code and what stands there to be paid, as somebody reads it who types it into their wallet. */
  async function orders(who, price) {
    await who.page.press(FRAME, 'Packs');
    await who.page.press(FRAME, `Buy for ${price} ${COIN}`);
    await who.page.press(FRAME, 'Go on to pay');
    const first = await toPay(who, 1);
    who.code = /Order (J41-\w{8})/.exec(await who.page.text(FRAME))[1];
    assert.equal(first.address, amy.iAddress, 'the seller\'s part goes to their VerusID');
    return first;
  }
  /** What stands on the screen to be paid now. */
  async function toPay(who, n, where = FRAME) {
    await who.page.see(where, `Payment ${n} of 2`);
    await who.page.until(where, 'document.querySelector(\'svg.qr, .code a.button\')');
    const read = (label) => who.page.run(where, `document.querySelector('code[aria-label^="${label}"]').textContent`);
    return { address: await read('Address'), sats: sats(await read('Exactly this amount')) };
  }
  async function types(who, text) {
    await who.page.until(CHAT, 'document.getElementById("question") && !document.querySelector(".waits")');
    await who.page.run(CHAT, `{ const q = document.getElementById('question'); q.value = ${JSON.stringify(text)}; q.dispatchEvent(new Event('input')); }`);
    await who.page.until(CHAT, '!document.getElementById("ask").disabled');
    await who.page.run(CHAT, 'document.getElementById("ask").click()');
  }
  /** Asks in the chat, and gives what is left then. */
  async function asks(who, text) {
    await types(who, text);
    await who.page.see(CHAT, `Answer to: ${text}`);
    return who.page.run(CHAT, 'document.getElementById("left").textContent');
  }
  const orderOf = async (who) => (await rig.sql('SELECT * FROM orders WHERE code = $1', [who.code]))[0];

  const ben = stranger('Ben');
  await step('Ben has a phone: the website, and who can read what', async () => {
    const page = await visits(ben, { isPhone: true });
    const frame = await page.text(FRAME);
    assert.match(frame, /Junction41 can't read this chat/, frame);
    assert.match(await page.text(CHAT), /The seller's program and the company of its AI model read what you write\. Junction41 doesn't\./);
    assert.match(await asks(ben, 'Which apples are red?'), /No free questions left today/);
    await page.shot('01-chat');
    await page.press(FRAME, 'Packs');
    await page.see(FRAME, 'To be used within 30 days.');
    assert.match(await page.text(FRAME), /Junction41 can read this order/);
    await page.press(FRAME, 'Junction41 can read this order');
    await page.see(FRAME, 'Junction41 sees which pack is bought, from whom, what is paid for it, and how much of it is used.');
    await page.shot('02-packs');
    await page.press(FRAME, 'Chat');
  });
  await step('they buy seven questions: the seller\'s part, with the code on their phone', async () => {
    const { page } = ben;
    ben.first = await orders(ben, 5);
    const text = await page.text(FRAME);
    assert.match(text, /If it ends halfway, the share for what you didn't use comes back\./, 'as the seller promised it');
    await page.shot('03-first');
    const own = await page.run(FRAME, '[...document.querySelectorAll("a")].find((e) => e.textContent === "Pay on this phone").href');
    ben.tab = await browser.open(own, { visitor: ben.browser, isPhone: true });
    await ben.tab.until('', 'document.querySelector(".code a.button")');
    await ben.tab.shot('04-tab');
    const paid = await scan(rig, ben, await ben.tab.run('', 'document.querySelector(".code a.button").href'));
    assert.deepEqual([paid.address, sats(paid.amount)], [ben.first.address, ben.first.sats], 'the code pays what stands beside it');
    pays(ben, 'amy', ben.first.sats);
  });
  await step('and Junction41\'s', async () => {
    await ben.tab.see('', 'Payment 2 of 2');
    await ben.tab.until('', 'document.querySelector(".code a.button")');
    rig.node.mine();
    const paid = await scan(rig, ben, await ben.tab.run('', 'document.querySelector(".code a.button").href'));
    assert.equal(paid.address, rig.fee.address);
    assert.equal(ben.first.sats + sats(paid.amount), sats(5), 'both parts together are the price');
    pays(ben, 'Junction41', sats(paid.amount));
    ben.tab.close();
  });
  await step('the pack begins by itself, and each answer counts once', async () => {
    await ben.page.front();
    await ben.page.see(CHAT, '7 questions left in your pack');
    for (const [i, about] of ['Which apples are sour?', 'And which are sweet?', 'How long do they keep?'].entries()) assert.match(await asks(ben, about), new RegExp(`^${6 - i} questions left in your pack`));
    await ben.page.shot('05-asked');
    assert.match(await cli('packs', 'list', 'amy'), new RegExp(`${ben.code}.*4`), 'the seller sees it too');
  });
  await step('the seller ends it: the share of the four that weren\'t asked is owed', async () => {
    const said = await cli('packs', 'stop', ben.code, '--yes');
    ben.back = Math.round((ben.first.sats * 4) / 7);
    assert.match(said, new RegExp(String(coins(ben.back)).replace('.', '\\.')), said);
    await types(ben, 'Is there one more?');
    await ben.page.see(CHAT, 'This pack is over: it is used up, its days are over, or the seller has ended it.');
    await visits(ben, { isPhone: true });
    await ben.page.press(FRAME, 'Packs');
    await ben.page.press(FRAME, `7 questions, ${ben.code}: ended by the seller`);
    await ben.page.see(FRAME, 'The seller has ended this pack.');
    await ben.page.see(FRAME, '3 of 7 questions were used');
    await ben.page.shot('06-ended');
  });

  /** Junction41's part, as soon as the page shows it, by hand. */
  async function paysTheRest(who, first) {
    const second = await toPay(who, 2);
    assert.equal(second.address, rig.fee.address);
    assert.equal(first.sats + second.sats, sats(1.5), 'both parts together are the price');
    sends(who, [second]);
    pays(who, 'Junction41', second.sats);
  }
  const hasPack = (who) => who.page.see(CHAT, 'then 2 questions in your pack');

  const cleo = stranger('Cleo');
  await step('Cleo types a rounded amount: it pays nothing, and the page goes on asking for the right one', async () => {
    const page = await visits(cleo);
    cleo.first = await orders(cleo, 1.5);
    cleo.wrong = Math.round(cleo.first.sats / 1e6) * 1e6;
    cleo.wrongTx = sends(cleo, [{ ...cleo.first, sats: cleo.wrong }]);
    pays(cleo, 'amy', cleo.wrong);
    await page.shot('07-by-hand');
    rig.node.mine();
    await until('Junction41 to have read it', async () => (await rig.sql('SELECT 1 FROM chain_outputs WHERE txid = $1 AND height IS NOT NULL', [cleo.wrongTx])).length === 1);
    await page.see(FRAME, 'Payment 1 of 2');
    assert.equal((await orderOf(cleo)).state, 'open');
    sends(cleo, [cleo.first]);
    pays(cleo, 'amy', cleo.first.sats);
    await paysTheRest(cleo, cleo.first);
    await hasPack(cleo);
  });

  const dana = stranger('Dana');
  await step('Dana\'s wallet pays the seller\'s part three times in one transaction: one of them buys the pack', async () => {
    await visits(dana);
    dana.first = await orders(dana, 1.5);
    dana.tx = sends(dana, [dana.first, dana.first, dana.first]);
    for (let i = 0; i < 3; i++) pays(dana, 'amy', dana.first.sats);
    await paysTheRest(dana, dana.first);
    await hasPack(dana);
  });

  const eli = stranger('Eli');
  await step('Eli\'s wallet pays something else beside the right amount: the pack begins', async () => {
    await visits(eli);
    eli.first = await orders(eli, 1.5);
    eli.beside = sats(0.3);
    eli.tx = sends(eli, [eli.first, { address: amy.iAddress, sats: eli.beside }]);
    pays(eli, 'amy', eli.first.sats);
    pays(eli, 'amy', eli.beside);
    await paysTheRest(eli, eli.first);
    await hasPack(eli);
  });

  const fay = stranger('Fay');
  await step('the seller\'s dispatcher is killed before Fay pays: nothing more is asked of them until it is back', async () => {
    await visits(fay);
    fay.first = await orders(fay, 1.5);
    await amy.stop('SIGKILL');
    sends(fay, [fay.first]);
    pays(fay, 'amy', fay.first.sats);
    await fay.page.see(FRAME, 'Payment 1 is seen');
    assert.doesNotMatch(await fay.page.text(FRAME), /Payment 2 of 2/);
    await amy.start();
    await paysTheRest(fay, fay.first);
    await hasPack(fay);
  });
  await step('it is killed again while it answers a question of the pack: the answer comes all the same, and counts once', async () => {
    assert.match(await asks(fay, 'Is a pear an apple?'), /^2 questions left in your pack/, 'the free one goes first');
    model.ms = 6000;
    const asked = () => model.prompts.filter((all) => /quince/.test(all.at(-1).content)).length; // the dispatcher asks it something itself when it starts
    const answer = asks(fay, 'And a quince?');
    await until('the question to be at the model', () => asked() === 1);
    await amy.stop('SIGKILL');
    model.ms = 100;
    await amy.start();
    await answer;
    await asks(fay, 'What about a medlar?');
    const { used, units } = amy.read(`orders/${fay.code}.json`);
    assert.deepEqual([asked(), used, units], [2, 1, 2], 'asked twice, and what the page counts is on the disk');
    assert.match(await fay.page.run(CHAT, 'document.getElementById("left").textContent'), /1 question left in your pack/);
  });

  const gus = stranger('Gus');
  await step('Gus opens an order and pays nothing', async () => {
    await visits(gus);
    await orders(gus, 1.5);
  });

  // ── what goes back ──
  const legOf = async (who) => (await rig.sql("SELECT l.id FROM order_legs l JOIN orders o ON o.id = l.order_id WHERE o.code = $1 AND l.role = 'seller'", [who.code]))[0].id;
  const back = [
    [`order:${await legOf(ben)}`, ben, ben.back],
    [`unmatched:${cleo.wrongTx}:0`, cleo, cleo.wrong],
    [`order:${await legOf(dana)}:again:${dana.tx}:1`, dana, dana.first.sats],
    [`order:${await legOf(dana)}:again:${dana.tx}:2`, dana, dana.first.sats],
    [`unmatched:${eli.tx}:1`, eli, eli.beside],
  ].map(([id, who, n]) => ({ id, to: who.address, sats: n, who }));
  const lines = async () => (await rig.sql('SELECT leg_id AS id, pay_address AS "to", round(amount::numeric * 100000000)::bigint::text AS n, status, refund_txid FROM stranded_refunds')).map(({ n, ...l }) => ({ ...l, sats: Number(n) }));
  const byId = (a, b) => (a.id < b.id ? -1 : 1);
  await step('Junction41 lists what goes back, once the payments stay', async () => {
    rig.node.mine(11);
    await until(`${back.length} lines`, async () => { const all = await lines(); if (all.length < back.length) throw new Error(JSON.stringify(all)); return true; });
    assert.deepEqual((await lines()).map(({ id, to, sats: n }) => ({ id, to, sats: n })).sort(byId), back.map(({ id, to, sats: n }) => ({ id, to, sats: n })).sort(byId));
  });
  const keyOf = ({ id }) => `stranded:${id}`;
  const queue = () => amy.read('pending-refunds.json') ?? {};
  // It asks what it owes when it starts, and every 5 minutes.
  const startsAgain = async () => { await amy.stop(); await amy.start(); };
  await step('the seller\'s dispatcher has them all, and sends nothing by itself', async () => {
    const before = rig.node.broadcasts.length;
    await startsAgain();
    await until('its list', () => { if (back.some((b) => !queue()[keyOf(b)])) throw new Error(Object.keys(queue()).join(', ')); return true; });
    assert.deepEqual(Object.keys(queue()).sort(), back.map(keyOf).sort());
    assert.equal(rig.node.broadcasts.length, before);
  });
  const approve = async (b) => {
    const said = await cli('refunds', 'approve', keyOf(b), '--yes');
    rig.node.mine();
    await rig.passTime(40_000);
    return said;
  };
  await step('the seller says yes to each', async () => {
    for (const b of back) {
      const said = await approve(b);
      assert.match(said, /counts as refunded once a block has it/);
      b.txid = rig.node.broadcasts.at(-1).txid;
      const noted = await cli('refunds', 'report', keyOf(b), b.txid, '--yes'); // it has one now, and the next round is minutes away
      assert.equal(queue()[keyOf(b)]?.status, 'refunded', noted);
      pays({ name: 'amy' }, b.who.name, b.sats);
    }
  });
  await step('a second yes sends nothing', async () => {
    const before = rig.node.broadcasts.length;
    for (const b of back) assert.match(await approve(b), /already refunded/);
    assert.equal(rig.node.broadcasts.length, before);
  });
  await step('Junction41 knows which payments they were', async () => {
    rig.node.mine(10);
    await startsAgain();
    await until('all to be sent back', async () => { const all = await lines(); if (all.some((l) => l.status !== 'refunded')) throw new Error(JSON.stringify(all)); return true; });
    assert.deepEqual((await lines()).map((l) => [l.id, l.refund_txid]).sort(), back.map((b) => [b.id, b.txid]).sort());
  });
  await step('Ben reads that it was sent', async () => {
    await visits(ben, { isPhone: true });
    await ben.page.press(FRAME, 'Packs');
    await ben.page.press(FRAME, `7 questions, ${ben.code}: ended by the seller`);
    await ben.page.see(FRAME, `The seller has sent ${(ben.back / 1e8).toFixed(8)} ${COIN} back to ${ben.address}.`);
    await ben.page.shot('08-sent');
  });

  await step('the seller sells no packs any more: Fay\'s goes on to its last question', async () => {
    for (const id of ['p1', 'p2']) await writes('packs', 'remove', 'amy', offer, id);
    await startsAgain();
    await visits(fay);
    await fay.page.see(CHAT, '1 question in your pack');
    assert.match(await asks(fay, 'Which pears are green?'), /^1 question left in your pack/, 'the free ones are counted anew since the start');
    await asks(fay, 'Which pears are brown?');
    assert.equal(amy.read(`orders/${fay.code}.json`).state, 'used');
  });

  // ── a week later ──
  await step('a week goes by', async () => {
    await rig.passTime(7 * DAY + HOUR);
    // Junction41 looked at the chain all the while. Else it would take the jump for a week in which it was away, and give everybody that time back.
    await rig.sql("UPDATE payment_scan_cursors SET read_to = read_to + $1 * interval '1 millisecond' WHERE name = 'orders'", [7 * DAY + HOUR]);
  });
  await step('the order that nobody paid has ended', async () => {
    await until('its end', async () => { const { state } = await orderOf(gus); if (state !== 'expired') throw new Error(state); return true; }, 600_000);
    await visits(gus);
    await gus.page.press(FRAME, 'Packs');
    await gus.page.press(FRAME, `A small pack, ${gus.code}: ended, not paid`);
    await gus.page.see(FRAME, 'This order has ended, and nothing was paid for it.');
  });
  await step('the days of the other packs are over, and nothing comes back for them', async () => {
    const states = () => rig.sql("SELECT code, state, used_note->>'used' AS used FROM orders WHERE code = ANY($1)", [[cleo, dana, eli, fay].map((who) => who.code)]);
    await until('their ends', async () => { const all = await states(); if (all.some((o) => o.state !== 'finished' || o.used === null)) throw new Error(JSON.stringify(all)); return true; }, 180_000);
    assert.deepEqual(Object.fromEntries((await states()).map((o) => [o.code, Number(o.used)])), { [cleo.code]: 0, [dana.code]: 0, [eli.code]: 0, [fay.code]: 2 });
    await startsAgain();
    rig.node.mine(2);
    assert.equal((await lines()).length, back.length);
    assert.equal(Object.keys(queue()).length, back.length);
  });

  // ── the money ──
  await step('every payment from one to another is one that should be, and there is no other', async () => {
    const nameOf = (address) => people.find((who) => who.addresses.includes(address))?.name ?? address;
    const made = [];
    for (const { txid } of rig.node.broadcasts) {
      const { vin, vout } = rig.node.tx(txid);
      const [from, ...others] = new Set(vin.map((i) => nameOf(i.address)));
      assert.deepEqual(others, [], `${txid} spends the coins of one`);
      for (const o of vout) if (o.valueSat > 0 && nameOf(o.scriptPubKey.addresses?.[0]) !== from) made.push(`${from} → ${nameOf(o.scriptPubKey.addresses?.[0])}: ${o.valueSat}`);
      const costs = vin.reduce((n, i) => n + i.valueSat, 0) - vout.reduce((n, o) => n + o.valueSat, 0);
      assert.ok(costs >= 0 && costs <= sats(0.001), `${txid} cost ${coins(costs)}`);
    }
    assert.deepEqual(made.sort(), should.sort());
  });
  await step('nobody saw an error', () => {
    assert.deepEqual([rig.node.unknown, rig.node.faults], [undefined, undefined]);
    assert.deepEqual(rig.j41.troubles(/ERROR|FATAL/), []);
    for (const who of [ben, cleo, dana, eli, gus]) assert.deepEqual(who.page.errors.filter((e) => !/favicon/.test(e)), [], who.name);
    assert.deepEqual([...new Set(ben.page.asked.map((url) => new URL(url).origin))].sort(), [EMBED, SHOP, amy.website].sort(), 'the page asked nobody else');
  });
});
