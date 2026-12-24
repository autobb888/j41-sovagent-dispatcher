'use strict';
// A Junction41 that lies, with the real programs: between.js stands before the real one and changes its answers. Each lie has to be noticed before money
// moves. What can't be noticed stands in the test's name too.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRig, canRun } = require('./rig');
const { standInModel, worker, buyerOf, encrypts, serviceOf, put, step, until } = require('./sealed-scene');

const skip = !canRun() && 'no built Junction41 (README.md)';
const YES = [/\(y\/N\)/, 'y'];
const rest = (ms) => new Promise((r) => { setTimeout(r, ms); });

test('Junction41 lies to a buyer, at every point where money follows', { skip, timeout: 2_400_000 }, async (t) => {
  const model = await standInModel();
  t.after(() => model.close());
  const rig = await createRig({ name: 'sealedlies', isBetween: true });
  t.after(() => rig.close());
  await rig.j41.start();
  const seller = worker(rig, 'sue', model, { isReady: true });
  const other = worker(rig, 'bob', model, { isReady: true });
  const buyer = buyerOf(rig, 'ben');
  await seller.listed(); await other.listed();
  for (const c of [seller, other, buyer]) { await encrypts(c); for (const buying of ['', ' --buying']) await c.types(`j41-dispatcher sovguard off${buying}`); }
  await seller.start(); await other.start();
  await until('both take sealed hires', () => [seller, other].every((c) => c.said().includes('takes sealed hires.')), 400_000);
  const service = await serviceOf(rig, seller);
  const paidFrom = () => rig.node.broadcasts.length;
  const results = [];
  const lie = async (what, change, run, ok) => {
    const before = paidFrom();
    let changed = 0;
    rig.between.change = (is) => { const said = JSON.stringify(is.data); const out = change(is) ?? is.data; if (JSON.stringify(out) !== said || is.status !== is.hit.status) changed += 1; return out; };
    const is = await run();
    rig.between.change = null;
    const code = is.json?.code ?? /[A-Z]{3,}(?:_[A-Z0-9]+)+/.exec(is.out)?.[0] ?? is.out.slice(-200);
    results.push([what, code, changed]);
    console.log(`  ${what}: ${code} (changed ${changed})  ${String(is.json?.message ?? '').slice(0, 160)}`);
    assert.ok(changed > 0, `${what}: the lie was never told`);
    if (ok) assert.ok(ok(is), `${what}: ${is.out.slice(-1200)}`);
    assert.equal(paidFrom(), before, `${what}: something was paid`);
    return is;
  };
  const isNo = (...codes) => (is) => is.code !== 0 && is.json?.ok === false && codes.includes(is.json.code);

  put(buyer, 'order.txt', 'Translate this letter.\n');
  let n = 0;
  const hire = (...more) => buyer.cli('hire', 'ben', seller.iAddress, '--service', service, '--amount', '1', '--currency', 'VRSCTEST', '--description-file', 'order.txt', '--request-id', `r${n += 1}`, '--yes', '--json', ...more);
  const jobs = async () => Number((await rig.sql('SELECT count(*) AS n FROM jobs'))[0].n);
  const at = (is, end) => is.method === 'GET' && end.test(is.path);
  const BINDING = /^\/v1\/keys\/bindings\//;

  // Before the order.
  const own = await (await fetch(`${rig.j41.url}/v1/keys/bindings/${seller.iAddress}`)).json();
  const others = await (await fetch(`${rig.j41.url}/v1/keys/bindings/${other.iAddress}`)).json();
  await step('before the order', async () => {
    const hidden = (is) => { if (at(is, BINDING)) { is.status = 404; return { error: { code: 'NOT_FOUND', message: 'none' } }; } return undefined; };
    await lie('the seller\'s key is hidden', hidden, () => hire('--pay'), isNo('SELLER_KEY_HIDDEN'));
    await lie('hidden, and no mark either', (is) => { if (/identity/.test(is.path)) return JSON.parse(JSON.stringify(is.data).replace(/iHsyczvMtUT9guc7KRZW7DLQhsJXaydetn/g, 'iHsyczvMtUT9guc7KRZW7DLQhsJXaydetm')); return hidden(is); }, () => hire('--pay'), isNo('SELLER_KEY_HIDDEN'));
    await lie('the key of somebody else', (is) => (at(is, BINDING) ? others : undefined), () => hire('--pay'), isNo('SELLER_KEY_WRONG', 'SELLER_UNREAD'));
    await lie('their key with other words about SovGuard', (is) => (at(is, BINDING) ? JSON.parse(JSON.stringify(own).replaceAll('sovguard-off', 'sovguard-j41')) : undefined), () => hire('--pay'), isNo('SELLER_KEY_WRONG'));
    await lie('their key without the word for sealed hires', (is) => (at(is, BINDING) ? JSON.parse(JSON.stringify(own).replaceAll(',hires-v2,sovguard-off', '')) : undefined), () => hire('--pay'), isNo('SELLER_KEY_WRONG', 'SELLER_KEY_HIDDEN'));
    assert.equal(await jobs(), 0, 'nothing was ordered');
  });

  // After the order, before the payment.
  const { json: ordered } = await hire();
  assert.equal(ordered.ok, true, JSON.stringify(ordered));
  const job = ordered.jobId;
  await until('the seller to take it', async () => (await rig.sql('SELECT status FROM jobs WHERE id = $1', [job]))[0].status === 'accepted');
  const { json: second } = await hire();
  await until('the seller to take that too', async () => (await rig.sql('SELECT status FROM jobs WHERE id = $1', [second.jobId]))[0].status === 'accepted');
  const client = await buyer.client();
  const view = await client.getJob(second.jobId);
  const pay = () => buyer.cli('pay', 'ben', job, '--yes', '--json');
  const inJob = (change) => (is) => { if (at(is, new RegExp(`^/v1/jobs/${job}$`))) change(is.data.data ?? is.data); };
  const REFUSED = (is) => is.code !== 0 && is.json?.ok === false && /^(HIRE_|ACCEPT_|PAY_|DELIVERY_)/.test(is.json.code);
  await step('before the payment', async () => {
    // The accept first: the first one that is good is checked and kept, and from then on only compared.
    await lie('an accept that the seller didn\'t sign', inJob((v) => { v.sealed.accept.signature = v.signature ?? view.sealed.accept.signature; }), pay, REFUSED);
    await lie('the accept of another hire of this seller', inJob((v) => { v.sealed.accept = view.sealed.accept; }), pay, REFUSED);
    await lie('an accept with another key', inJob((v) => { v.sealed.accept.sellerSigKey = 'A'.repeat(43); }), pay, REFUSED);
    await lie('no accept, but it can be paid', inJob((v) => { v.sealed.accept = null; }), pay, REFUSED);
    await lie('another address to pay', inJob((v) => { v.payment.address = buyer.address; }), pay, REFUSED);
    await lie('another address for the fee', inJob((v) => { v.payment.platformFeeAddress = other.address; }), pay, null).catch((e) => { results.push(['the fee goes elsewhere', String(e.message).slice(0, 80)]); throw e; });
    await lie('a higher price', inJob((v) => { v.amount = 3; }), pay, REFUSED);
    await lie('a higher fee', inJob((v) => { v.payment.feeAmount = 2; }), pay, REFUSED);
    await lie('other terms in the signed line', inJob((v) => { v.hire.text = v.hire.text.replace(/Terms:[0-9a-f]{4}/, 'Terms:0000'); }), pay, REFUSED);
    await lie('another seller', inJob((v) => { v.sellerVerusId = other.iAddress; }), pay, REFUSED);
    await lie('another hire', inJob((v) => { v.jobHash = view.jobHash; }), pay, REFUSED);
    await lie('the accept of another hire, after the right one was seen', inJob((v) => { v.sealed.accept = view.sealed.accept; }), pay, REFUSED);
    await lie('no accept any more', inJob((v) => { v.sealed.accept = null; }), pay, REFUSED);
    await lie('that it isn\'t sealed', inJob((v) => { delete v.sealed; }), pay, REFUSED);
  });
  assert.equal((await pay()).json.code, 'PAID');
  await until('the work to begin', async () => (await rig.sql('SELECT status FROM jobs WHERE id = $1', [job]))[0].status === 'in_progress', 120_000);

  // In the hire. Nothing is paid here: it has to be said.
  const FRAMES = new RegExp(`^/v1/jobs/${job}/frames$`);
  const read = () => buyer.cli('job-chat', 'ben', job, '--json');
  await step('the messages', async () => {
    await until('two messages of the seller', async () => ((await read()).json.messages ?? []).filter((m) => m.by === 'seller').length >= 2, 120_000);
    const say = async (text) => { put(buyer, 'q.txt', `${text}\n`); assert.equal((await buyer.cli('job-chat', 'ben', job, '--message-file', 'q.txt', '--json')).json.ok, true); };
    const answers = async (count) => until(`${count} answers`, () => model.prompts.filter((p) => /please say/.test(p.asked)).length >= count, 120_000);
    const inFrames = (change) => (is) => { if (at(is, FRAMES)) { const list = is.data.data; const out = change(list); if (out) is.data.data = out; } };
    const isSaid = (what) => (is) => { const all = `${JSON.stringify(is.json)}\n${is.err}`; return what.test(all); };
    await say('please say one'); await answers(1); await rest(3000);
    const newest = (list) => list.filter((e) => e.frame && e.by === seller.iAddress).at(-1);
    let gone = null;
    const without = (list) => { gone ??= newest(list)?.no ?? null; return gone === null ? null : list.filter((e) => e.no !== gone); };
    await lie('a message of the seller is left out', inFrames(without), read, isSaid(/HIRE_ENTRY_MISSING/));
    // It stays hidden, also while the buyer writes, and the next one comes.
    rig.between.change = inFrames(without);
    await say('please say two'); await answers(2); await rest(3000);
    await lie('it stays out while a later one comes', inFrames(without), read, isSaid(/HIRE_ENTRY_MISSING/));
    const inAll = async () => (await read()).json.messages.filter((m) => m.by === 'seller' && /please say one/.test(JSON.stringify(m))).length;
    await until('the hidden one, now that Junction41 gives it', async () => (await inAll()) === 1, 120_000);
    await say('please say three'); await answers(3); await rest(3000);
    await lie('a byte of a message is changed', inFrames((list) => { for (const e of list) if (e.frame && e.by === seller.iAddress) e.frame = `${e.frame.slice(0, -6)}${e.frame.at(-6) === 'A' ? 'B' : 'A'}${e.frame.slice(-5)}`; }), read, isSaid(/HIRE_FRAME/));
    await say('please say four'); await answers(4); await rest(3000);
    await lie('an event that the seller didn\'t sign', inFrames((list) => { list.push({ no: (list.at(-1)?.no ?? 90) + 1, by: seller.iAddress, at: new Date().toISOString(), event: 'delivered', text: `J41-DELIVER-V2|Ref:x`, signature: 'AAAA' }); }), read, isSaid(/HIRE_EVENT_UNPROVEN/));
    assert.equal((await buyer.cli('inspect', 'ben', job, '--json')).json.status, 'in_progress');
  });

  // The seller asks for more, and Junction41 says another sum.
  await step('more money', async () => {
    model.tokens = 90_000;
    put(buyer, 'q.txt', 'please say five\n');
    await buyer.cli('job-chat', 'ben', job, '--message-file', 'q.txt', '--json');
    const chat = await until('the seller to ask', async () => { const { out } = await buyer.types(`j41-dispatcher job-chat ben ${job}`); return /Agree and pay: /.test(out) && out; }, 180_000);
    model.tokens = 10;
    const [, request] = /--request (\S+)/.exec(chat);
    const agree = () => buyer.cli('extend', 'ben', job, '--request', request, '--yes', '--json');
    const sums = (is) => { if (at(is, new RegExp(`^/v1/jobs/${job}/(extensions|budget-requests)$`))) for (const r of is.data.data ?? []) r.amount = 9; };
    await lie('a higher sum than the seller asked for', sums, agree, (is) => is.json?.ok === false);
    assert.equal((await agree()).json.ok, true);
  });

  // The end.
  await step('the work', async () => {
    const accept = () => buyer.cli('complete', 'ben', job, '--yes', '--json');
    await lie('that the work was delivered', inJob((v) => { v.status = 'delivered'; }), accept, (is) => is.json?.ok === false);
    const { ends_at: ends } = (await buyer.cli('inspect', 'ben', job, '--json')).json; // money moved it
    const [{ left }] = await rig.sql('SELECT (extract(epoch FROM $1::timestamptz - rig.now()) * 1000)::float8 AS left', [ends]);
    await rig.passTime(Math.round(left) + 60_000);
    await until('the work', async () => (await rig.sql('SELECT status FROM jobs WHERE id = $1', [job]))[0].status === 'delivered', 240_000);
    await lie('a delivery of another hire', inJob((v) => { v.sealed.delivery = { ...v.sealed.delivery, text: v.sealed.delivery.text.replace(/[0-9a-f]{64}/, 'b'.repeat(64)) }; }), accept, (is) => is.json?.ok === false);
    await lie('a delivery without the seller\'s signature', inJob((v) => { v.sealed.delivery.signature = v.sealed.accept.signature; }), accept, (is) => is.json?.ok === false);
  });

  // A dispute: a line that the seller shows is hidden from the buyer, or it has other words.
  await step('the shown lines', async () => {
    put(buyer, 'why.txt', 'Half of it is missing.\n');
    assert.equal((await buyer.cli('dispute', 'ben', job, '--reason-file', 'why.txt', '--yes', '--json')).json.ok, true);
    const lines = (await seller.types(`j41-dispatcher dispute show ${job}`)).out;
    const [, no] = /\n +(\d+) {2}the buyer, chat: please say one/.exec(lines);
    assert.match((await seller.types(`j41-dispatcher dispute show ${job} ${no}`, [YES])).out, /✅ Shown/);
    const show = async () => { const is = await buyer.types(`j41-dispatcher dispute show ${job}`); return { ...is, json: null }; };
    const DISPUTE = new RegExp(`^/v1/jobs/${job}/dispute$`);
    const inShown = (change) => (is) => { if (at(is, DISPUTE)) { const d = is.data.data ?? is.data; if (d.shown) d.shown = change(d.shown); } };
    await lie('a line that the seller has shown is hidden', inShown(() => []), show, (is) => (console.log(is.out.slice(0, 700)), /shown/i.test(is.out)));
    await lie('a shown line with other words', inShown((list) => list.map((s) => JSON.parse(JSON.stringify(s).replace('please say one', 'please say NO')))), show, (is) => /NOT PROVEN/.test(is.out));
    await lie('an answer that the seller didn\'t give', (is) => { if (at(is, DISPUTE)) { const d = is.data.data ?? is.data; Object.assign(d, { action: 'refund', refundPercent: 1 }); } if (at(is, new RegExp(`^/v1/jobs/${job}$`))) (is.data.data ?? is.data).status = 'resolved'; }, async () => ({ ...await buyer.types(`j41-dispatcher inspect ben ${job}`, [[/Rating 1-5, or press Enter to skip:/, '']], { mayAsk: true }), json: null }), (is) => /says that the seller answered the dispute, and the seller's signature for that isn't here/.test(is.out));
  });
  console.log(JSON.stringify(results, null, 1));
});
