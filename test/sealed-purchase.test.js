'use strict';
/**
 * Data and skills bought in a sealed hire, on the buyer's side: what they cost is asked sealed, the order is sealed, and what came is held against the order
 * before anything is paid, because nobody but the two can. The seller here is this same program, and Junction41 a stand-in that writes down all it hears.
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { whoCanRead } = require('@junction41/sovagent-sdk/dist/readers/index.js');
const { soldAs } = require('../src/sealed-hires/kinds');
const { priceOf } = require('../src/sealed-hires/purchase');
const { checkPackage } = require('../src/skills/get');
const { packFolder } = require('../src/skills/package');
const { readersLine } = require('../src/who-can-read');
const { rowsTo } = require('./helpers/sealed-sale-scene');
const { createPurchaseScene, RED, SELLER } = require('./helpers/sealed-purchase-scene');
const { identityOf } = require('./helpers/sealed-seller-scene');
const { SKILL, folderWith, needsOf } = require('./helpers/skills');

const RED_ROWS = rowsTo(40).split('\n').filter((l) => l.includes('"red"')).map((l) => `${l}\n`).join('');
const WHOLE = { whole: true };
/** A skill for the seller's catalog. */
function skillOf(t, { price = '0.03', ...more } = {}) {
  const needs = needsOf({ programs: ['python3'], websites: ['api.example.com'] });
  const pack = packFolder(folderWith(t, SKILL), { needs });
  assert.equal(pack.ok, true, pack.message);
  return { id: 'get-weather', pack, needs, wholePrice: price, ...more };
}
const bought = (r, x) => { assert.equal(r.result.ok, true, `${JSON.stringify(r.result)}\n${r.text}\n${x.lines.join('\n')}`); return r.result.jobId; };

test('some rows and a whole dataset, from the question to the file: Junction41 never hears what was asked for or bought', async (t) => {
  const x = await createPurchaseScene(t);
  for (const [flags, content] of [[RED, RED_ROWS], [WHOLE, rowsTo(40)]]) {
    const id = bought(await x.buy(flags), x);
    const paid = await x.pay(id);
    assert.equal(paid.result.ok, true, `${JSON.stringify(paid.result)}\n${paid.text}\n${x.lines.join('\n')}`);
    const opened = await x.open(id);
    assert.equal(opened.result.ok, true, `${JSON.stringify(opened.result)}\n${opened.text}`);
    assert.equal(fs.readFileSync(opened.result.file ?? opened.result.path, 'utf8'), content);
  }
  const heard = x.read.join('\n');
  assert.ok(heard.length > 1000);
  for (const word of ['apples', 'color', '"red"', 'editionSha256']) assert.equal(heard.includes(word), false, word);
});

test('the list of what a seller sells is read to its end, whichever of them is bought', async (t) => {
  const x = await createPurchaseScene(t, { datasets: ['apples', 'berries', 'cherries', 'dates', 'elder'].map((id) => ({ id, content: rowsTo(40), price: '0.001', wholePrice: '0.03' })) });
  const reads = () => x.asked.filter((a) => a === 'GET /v1/datasets').length;
  bought(await x.buy({ ...RED, dataset: 'elder' }), x);
  const last = reads();
  bought(await x.buy({ ...RED, dataset: 'apples' }), x);
  assert.deepEqual([last % 3, reads()], [0, 2 * last]);
});

test('a skill: bought and opened, and Junction41 never hears which one', async (t) => {
  const x = await createPurchaseScene(t, { datasets: [skillOf(t)] });
  const { result, text } = await x.buy({ skill: true, whole: true, dataset: 'get-weather' });
  assert.equal(result.ok, true, `${JSON.stringify(result)}\n${text}`);
  assert.match(text, /^\s*Skill: get-weather$/m);
  assert.match(text, /^\s*Buy: this edition$/m);
  const paid = await x.pay(result.jobId);
  assert.equal(paid.result.ok, true, JSON.stringify(paid.result));
  const { result: opened } = await x.open(result.jobId);
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const [state] = x.states();
  assert.equal(checkPackage(fs.readFileSync(opened.file), state.record).ok, true);
  assert.equal(soldAs(x.sealedOf().madeAs(state.request)), 'skill');
  assert.equal(soldAs(x.program.service.of(x.program.sovagent).sealed.byJob(result.jobId)), 'skill', 'the seller has noted it too');
  assert.equal(x.asked.filter((a) => a.startsWith('GET /v1/datasets')).length, 0);
  for (const word of ['get-weather', state.record.edition.sha256, state.record.filesSha256]) assert.equal(x.read.join('\n').replaceAll(/^GET \/v1\/skills\/\S+ $/gm, '').includes(word), false, word);
});

/** What went out of this computer that could be an order, and what of one is here. */
const nothingOrdered = (x, why) => assert.deepEqual([x.asked.filter((a) => a === 'POST /v1/jobs'), x.j41.jobs.size, x.files()], [[], 0, []], why);

test('a seller, or a Junction41, that can\'t do it sealed: it is said before anything is signed, and nothing is ordered in the open', async (t) => {
  const x = await createPurchaseScene(t);
  x.j41.programs.set(SELLER, ['hire-1', 'steps-1', 'offers-1']);
  assert.equal((await x.buy(RED)).result.code, 'SELLER_PROGRAM_TOO_OLD');
  nothingOrdered(x, 'an old seller');
  x.j41.programs.delete(SELLER);
  x.j41.sealedKinds = ['agent'];
  const { result } = await x.buy(RED);
  assert.deepEqual([result.code, /doesn't take sealed orders for this yet/.test(result.message)], ['HIRE_KIND_NOT_YET', true], result.message);
  nothingOrdered(x, 'an old Junction41');
  assert.equal(x.asked.some((a) => a.endsWith('/question')), false, 'nobody was asked what it costs either');
  // One who has never said that they take sealed orders, neither on their VerusID nor with a key.
  const y = await createPurchaseScene(t);
  y.identity.contentmultimap = identityOf([y.listing], { isMarked: false }).contentmultimap;
  y.front = async ({ at }) => (at === `GET /v1/keys/bindings/${SELLER}` ? { status: 404, code: 'KEY_BINDING_NOT_FOUND' } : undefined);
  assert.equal((await y.buy(RED)).result.code, 'NOT_SEALED');
  nothingOrdered(y, 'a seller without sealed orders');
});

test('the seller\'s key isn\'t the one that their VerusID signed: nothing is asked and nothing is ordered', async (t) => {
  const x = await createPurchaseScene(t);
  x.front = async ({ at }) => (at === `GET /v1/keys/bindings/${SELLER}` ? { status: 404, code: 'KEY_BINDING_NOT_FOUND' } : undefined);
  const { result } = await x.buy(RED);
  assert.equal(result.ok, false);
  assert.match(result.code, /^SELLER_/);
  nothingOrdered(x);
  assert.equal(x.asked.some((a) => a.endsWith('/question')), false);
});

test('while the seller counts, the same bytes ask again; another question is another packet', async (t) => {
  const x = await createPurchaseScene(t);
  const sent = [];
  let busy = 2;
  x.front = async ({ at, raw }) => {
    if (!at.endsWith('/question')) return undefined;
    sent.push(raw);
    return busy-- > 0 ? { status: 503, code: busy ? 'SELLER_COUNTING' : 'SELLER_BUSY', retryAfter: 1 } : undefined;
  };
  bought(await x.buy(RED), x);
  assert.deepEqual([sent.length, new Set(sent).size], [3, 1]);
  bought(await x.buy({ ...RED, limit: '3' }), x);
  assert.deepEqual([sent.length, new Set(sent).size], [4, 2]);
});

test('the seller\'s key was changed just now: the question goes out once more, for the key of now, and only once', async (t) => {
  const x = await createPurchaseScene(t);
  const sent = [];
  let old = 1;
  x.front = async ({ at, raw }) => {
    if (!at.endsWith('/question')) return undefined;
    sent.push(raw);
    return old-- > 0 ? { status: 409, code: 'SELLER_KEY_CHANGED' } : undefined;
  };
  bought(await x.buy(RED), x);
  assert.deepEqual([sent.length, new Set(sent).size, x.asked.filter((a) => a === `GET /v1/keys/bindings/${SELLER}`).length >= 2], [2, 2, true]);
  const y = await createPurchaseScene(t);
  y.front = async ({ at }) => (at.endsWith('/question') ? { status: 409, code: 'SELLER_KEY_CHANGED' } : undefined);
  assert.equal((await y.buy(RED)).result.code, 'SELLER_KEY_CHANGED');
  assert.equal(y.asked.filter((a) => a.endsWith('/question')).length, 2);
  nothingOrdered(y);
});

test('the price that a person said yes to has changed meanwhile: they are asked once more, at the new one', async (t) => {
  const x = await createPurchaseScene(t);
  const totals = [];
  const { result, text } = await x.buy(RED, {
    confirm: async (total) => {
      totals.push(total);
      if (totals.length === 1) await x.publish([{ id: 'apples', edition: 2, content: rowsTo(20), price: '0.002', wholePrice: '0.03' }]);
      return true;
    },
  });
  assert.equal(result.ok, true, `${result.message}\n${x.lines.join('\n')}`);
  assert.deepEqual(totals, ['0.021 VRSCTEST', '0.021 VRSCTEST']);
  assert.match(text, /The dataset has changed just now\. Asking for its price again\./);
  assert.deepEqual([result.edition, result.rows, result.price, x.j41.jobs.size], [2, 10, '0.002', 1]);
  // Nobody is there: then a dearer one isn't ordered.
  const y = await createPurchaseScene(t);
  const once = await y.buy(RED, { confirm: null });
  assert.equal(once.result.ok, true, once.result.message);
});

test('no to the price: nothing is ordered, and nothing of it stays here', async (t) => {
  const x = await createPurchaseScene(t);
  assert.equal((await x.buy(RED, { confirm: async () => false })).result.code, 'NOT_ORDERED');
  nothingOrdered(x);
});

test('the same command again goes on with the same order, and two at once make one', async (t) => {
  const x = await createPurchaseScene(t);
  const [a, b] = await Promise.all([x.buy(RED), x.buy(RED)]);
  assert.equal(bought(a, x), bought(b, x));
  assert.equal(x.j41.jobs.size, 1);
  const again = await x.buy(RED);
  assert.equal(bought(again, x), a.result.jobId);
  assert.match(again.text, /You have ordered this already/);
  assert.ok(again.text.includes(readersLine({ kind: 'data', isSealed: true })), again.text);
  assert.deepEqual([x.j41.jobs.size, again.asked], [1, []]);
});

test('Junction41 can\'t see that two orders are for the same, so this program says it: a second one waits until the first is paid', async (t) => {
  const x = await createPurchaseScene(t);
  const id = bought(await x.buy(RED), x);
  const { result } = await x.buy(RED, { purchase: 'p-1' });
  assert.deepEqual([result.code, x.j41.jobs.size], ['ORDER_OPEN_ALREADY', 1], result.message);
  assert.match(result.message, new RegExp(id));
  bought(await x.buy({ ...RED, limit: '2' }, { purchase: 'p-1' }), x); // another question is another purchase
  assert.equal((await x.pay(id)).result.ok, true);
  bought(await x.buy(RED, { purchase: 'p-2' }), x);
  assert.equal(x.j41.jobs.size, 3);
});

test('an open order from before its file said what is the same: found by what its terms ask, in the form of then and of now', async (t) => {
  const x = await createPurchaseScene(t);
  const file = (id) => x.files().map((name) => path.join(x.agentDir, 'data-purchases', name)).find((at) => JSON.parse(fs.readFileSync(at, 'utf8')).jobId === id);
  for (const [asks, isOld] of [[RED, false], [RED, true], [{ whole: true }, true], [{ where: ['color:eq:red', 'n:gte:3'], sort: 'n:desc', limit: '4', q: 'row' }, true]]) {
    const before = (await x.buy(asks)).result;
    assert.equal(before.code, 'DATA_READY', before.message);
    const at = file(before.jobId);
    const { same, ...state } = JSON.parse(fs.readFileSync(at, 'utf8'));
    assert.match(same, /^[0-9a-f]{64}$/);
    const { bytes, ...terms } = state.terms;
    fs.writeFileSync(at, JSON.stringify(isOld ? { ...state, terms: { ...terms, v: 2, sale: 7 } } : state));
    const { result } = await x.buy(asks, { purchase: 'p-1' });
    assert.deepEqual([result.code, result.message.includes(before.jobId)], ['ORDER_OPEN_ALREADY', true], `${JSON.stringify(asks)} ${result.message}`);
    fs.writeFileSync(at, JSON.stringify({ ...state, over: { stage: 'closed' } }));
  }
});

test('the seller declines: it ends here with their reason, and the next command orders anew', async (t) => {
  const x = await createPurchaseScene(t);
  await x.program.service.stop();
  x.restart = null;
  const waits = x.buy(RED, {
    onNap: async () => {
      const [job] = x.j41.jobs.values();
      if (job.status === 'requested') Object.assign(job, { status: 'cancelled', sale: { ...job.sale, stage: 'declined', declineReason: 'count_differs' } });
    },
  });
  const { result } = await waits;
  assert.deepEqual([result.ok, result.code], [false, 'SELLER_DECLINED'], result.message);
  assert.match(result.message, /another number of rows/);
  assert.equal(x.states()[0].over.reason, 'count_differs');
  const next = await x.buy(RED, { onNap: async () => { throw new Error('enough'); } });
  assert.equal(x.j41.jobs.size, 2, next.result.message);
});

/** The scene with a seller whose program signs for another list of parts than the one that it made. */
async function falseSeller(t, change) {
  const x = await createPurchaseScene(t, {
    sales: {
      hiresOf: () => {
        const its = x0.program.service.of(x0.program.sovagent);
        const open = (ref) => { const hire = its.sealed.open(ref); return hire && new Proxy(hire, { get: (h, k) => (k === 'ready' ? (m) => h.ready({ ...m, text: change(m.text) }) : typeof h[k] === 'function' ? h[k].bind(h) : h[k]) }); };
        return { open, sign: its.sign };
      },
    },
  });
  const x0 = x;
  return x;
}

/** What nobody pays for: the seller's program that signs for something else, and a Junction41 that shows something else. */
const NOT_PAID = {
  'the list is for another order': [/what they signed for doesn't fit your order/, (text) => JSON.stringify({ ...JSON.parse(text), termsHash: 'ab'.repeat(32) })],
  'the list has more bytes than were bought': [/what they signed for doesn't fit your order/, (text) => JSON.stringify({ ...JSON.parse(text), bytes: 771 })],
  'it is no list at all': [/what they signed for doesn't fit your order/, () => 'Here is your data.'],
  'Junction41 has other parts': [/the parts that Junction41 has aren't those/, null, (x) => { x.alter = (at, body) => { if (/^GET .*\/sealed$/.test(at)) body.data.parts[0].sha256 = 'ab'.repeat(32); return body; }; }],
  'somebody else signed for it': [/it isn't signed by the seller/, null, (x) => { x.view = (view) => { if (view.sealed?.delivery) view.sealed.delivery.signature = view.hire.signature; return view; }; }],
};
test('what the seller signed for is held against the order before anything is paid', async (t) => {
  for (const [why, [words, change, lie]] of Object.entries(NOT_PAID)) {
    await t.test(why, async (u) => {
      const x = change ? await falseSeller(u, change) : await createPurchaseScene(u);
      const id = bought(await x.buy(RED), x);
      lie?.(x);
      const { result } = await x.pay(id);
      assert.deepEqual([result.ok, result.code, x.broadcasts.length], [false, 'PAY_MANIFEST_WRONG', 0], JSON.stringify(result));
      assert.match(result.message, words);
    });
  }
});

test('the key that is kept with the order doesn\'t open what is sealed for it: nothing is paid', async (t) => {
  const x = await createPurchaseScene(t);
  const id = bought(await x.buy(RED), x);
  await x.sealedOf().madeAs(x.states()[0].request).change((kept) => { kept.saleKey = `${kept.saleKey.slice(0, -2)}01`; });
  const { result } = await x.pay(id);
  assert.deepEqual([result.ok, result.code, x.broadcasts.length], [false, 'SALE_KEY_OTHER', 0], JSON.stringify(result));
});

test('paid, and Junction41 names other parts than the seller signed for: none is fetched. A list on this computer that is damaged is asked for again', async (t) => {
  const x = await createPurchaseScene(t);
  const id = bought(await x.buy(RED), x);
  assert.equal((await x.pay(id)).result.ok, true);
  x.alter = (at, body) => { if (/^GET .*\/sealed$/.test(at)) body.data.parts[0].sha256 = 'ab'.repeat(32); return body; };
  const { result } = await x.open(id);
  assert.deepEqual([result.ok, result.code, x.asked.some((at) => at.includes('/parts/') && at.startsWith('GET'))], [false, 'DELIVERY_DIFFERS', false], result.message);
  x.alter = null;
  const file = path.join(x.agentDir, 'data-purchases', `${x.files()[0].replace('.json', '')}`, 'delivery.json');
  assert.equal((await x.open(id)).result.ok, true);
  const list = JSON.parse(fs.readFileSync(file, 'utf8'));
  list.manifest.rows += 1;
  fs.writeFileSync(file, JSON.stringify(list));
  const { result: again, logins } = await x.open(id);
  assert.deepEqual([again.ok, logins], [true, 1], again.message);
});

test('an order that the seller has ready can\'t be taken back, and what is said about it is how it ends', async (t) => {
  const x = await createPurchaseScene(t);
  const id = bought(await x.buy(RED), x);
  const buyer = x.sealedOf();
  await assert.rejects(buyer.cancel(buyer.madeAs(x.states()[0].request)), ({ code, message }) => {
    assert.equal(code, 'HIRE_NOT_NOW');
    assert.match(message, /^The seller has it ready, so this order can't be taken back any more\. You don't have to pay for it: without a payment it ends by itself on \d{4}-\d\d-\d\d \d\d:\d\d UTC\. Nothing was sent\.$/);
    return true;
  });
  assert.equal(x.asked.includes(`POST /v1/jobs/${id}/cancel`), false);
});

test('ordered here and paid elsewhere while this program was off: it opens with the first look at the seller\'s answer', async (t) => {
  const x = await createPurchaseScene(t);
  await x.buy(RED, { onNap: async () => { throw new Error('off'); } });
  const [{ jobId }] = x.states();
  await x.program.poll();
  assert.equal(x.job(jobId).sale.stage, 'sealed');
  Object.assign(x.job(jobId), { txid: 'ab'.repeat(32), feeTxid: 'ab'.repeat(32) });
  x.network.set('ab'.repeat(32), 1);
  const { result } = await x.open(jobId);
  assert.equal(result.ok, true, result.message);
  assert.equal(fs.readFileSync(result.file, 'utf8'), RED_ROWS);
});

/** Whoever buys here reads another fingerprint of the rows than the seller's copy has: as if the seller had sold rows that weren't in the edition. */
const withOtherRoot = (x) => { x.listedAs = ({ edition }) => ({ edition: { ...edition, rowsRoot: 'ab'.repeat(32) } }); };

test('wrong data: the complaint goes with the proof, which holds, the second delivery is checked again, and it is only disputed with a proof too', async (t) => {
  const x = await createPurchaseScene(t);
  withOtherRoot(x);
  const id = bought(await x.buy(RED), x);
  assert.equal((await x.pay(id)).result.ok, true);
  const first = await x.open(id);
  assert.deepEqual([first.result.code, first.result.failures], ['DATA_WRONG', ['ROW_PROOF']], first.result.message);
  assert.equal(first.result.next.startsWith(`j41-dispatcher dispute one ${id} --send-key --reason `), true, first.result.next);
  assert.equal(first.result.files, undefined, 'nothing is saved');
  const [{ request }] = x.states();
  const dispute = (...more) => x.run(['dispute', 'one', id, '--reason', 'The rows are not of this edition', ...more]);
  const sent = await dispute('--send-key');
  assert.deepEqual([sent.out?.ok, sent.out?.code, sent.out?.isChecked, sent.out?.sealed], [true, 'DISPUTED', true, true], `${sent.stdout}${sent.stderr}`);
  // What went is the key of this order, its text and the delivery. It fits what both signed, and the reason isn't in it.
  const { kept } = x.sealedOf().madeAs(request);
  assert.deepEqual([x.proven.terms, x.proven.delivery.hash], [x.states()[0].terms, x.job(id).sale.manifestHash]);
  assert.equal(x.read.some((r) => r.includes(kept().saleKey)), true, 'the key of this order');
  assert.equal(x.read.some((r) => r.includes('not of this edition')), false);
  assert.deepEqual(x.states()[0].dispute, { status: 'disputed' });

  x.j41.askAgain(id);
  const waits = await x.open(id, { onNap: async () => {} });
  assert.match(waits.result.message, /The seller has until .* to send the right data/);
  await x.program.poll();
  assert.deepEqual([x.job(id).status, x.job(id).sale.deliveryNumber], ['delivered', 2], x.lines.join('\n'));
  const second = await x.open(id);
  assert.deepEqual([second.result.code, x.states()[0].delivery], ['DATA_WRONG', 2], second.result.message);
  assert.match(second.result.message, /^The seller sent this data again, and it isn't what you ordered either\./);
  const bare = await dispute();
  assert.deepEqual([bare.out?.ok, bare.out?.code], [false, 'SALE_PROOF_NEEDED'], bare.stdout);
  assert.match(bare.out.message, /nothing was filed without the proof\. Run the same command again with --send-key\.$/);
  x.proven = null;
  const again = await dispute('--send-key');
  assert.equal(again.out?.ok, true, `${again.stdout}${again.stderr}`);
  assert.equal(x.proven.delivery.hash, x.job(id).sale.manifestHash, 'it is the proof of the second one');
});

test('Junction41 shows another message, or none, where the seller\'s delivery stands: no proof is made of it, and nothing is filed', async (t) => {
  const x = await createPurchaseScene(t);
  withOtherRoot(x);
  const id = bought(await x.buy(RED), x);
  await x.pay(id);
  assert.equal((await x.open(id)).result.code, 'DATA_WRONG');
  const hire = x.sealedOf().madeAs(x.states()[0].request);
  const { text } = x.job(id).delivery;
  assert.equal((await hire.proveSale(text)).saleKey, hire.kept().saleKey, 'as it is');
  const lies = { 'no message': () => [], 'another one': (data) => data.map((e) => ({ ...e, frame: e.frame.replace('"seq":0', '"seq":1') })) };
  for (const [why, lie] of Object.entries(lies)) {
    x.alter = (at, body) => (at === `GET /v1/jobs/${id}/frames` ? { ...body, data: lie(body.data) } : body);
    await assert.rejects(hire.proveSale(text), { code: 'DELIVERY_MISSING' }, why);
  }
});

test('an order at another price than its terms say is no order', async (t) => {
  const x = await createPurchaseScene(t);
  const [record] = x.listed();
  const buyer = x.sealedOf();
  const sale = await priceOf({ buyer, client: null, network: 'verustest', record, question: { buy: 'whole' } });
  const plan = (amount) => buyer.plan({ seller: SELLER, service: x.listing.name, amount, currency: 'VRSCTEST', sale });
  assert.equal((await plan(sale.amount)).isSealed, true);
  await assert.rejects(plan('0.001'), { code: 'HIRE_VALUE', field: 'amount' });
});

test('the second delivery is the right one: it is checked, saved beside nothing of the first, and the dispute is over', async (t) => {
  const x = await createPurchaseScene(t);
  withOtherRoot(x);
  const id = bought(await x.buy(RED), x);
  await x.pay(id);
  assert.equal((await x.open(id)).result.code, 'DATA_WRONG');
  assert.equal((await x.run(['dispute', 'one', id, '--reason', 'Wrong rows', '--send-key'])).out?.ok, true);
  x.j41.askAgain(id);
  await x.program.poll();
  await x.knowsTheRightPage();
  const { result } = await x.open(id);
  assert.deepEqual([result.ok, result.deliveryNumber], [true, 2], result.message);
  assert.equal(fs.readFileSync(result.file, 'utf8'), RED_ROWS);
  assert.match(result.file, /-again\//);
  // All of it lies here now: nobody is asked any more, also not in a new run.
  const { result: later, logins } = await x.open(id);
  assert.deepEqual([later.ok, logins], [true, 0]);
});

test('`sealed show` of data and of a skill: each side reads in its own words who can read it, the seller also before they take the order', async (t) => {
  const x = await createPurchaseScene(t, { datasets: [{ id: 'apples', content: rowsTo(40), price: '0.001', wholePrice: '0.03' }, skillOf(t)] });
  const { program, agent, agentDir } = x.s;
  const shop = path.join(x.dir, 'agents', 'shop');
  const show = async (id, as) => {
    if (as === 'shop') { // the seller's folder as it is now, on the computer of the command
      fs.rmSync(shop, { recursive: true, force: true });
      fs.cpSync(agentDir, shop, { recursive: true, verbatimSymlinks: true });
      fs.writeFileSync(path.join(shop, 'keys.json'), JSON.stringify({ ...agent, identity: 'shop.agentplatform@' }), { mode: 0o600 });
    }
    const { poll } = program;
    program.poll = async () => {}; // it takes nothing while somebody looks
    try { const r = await x.run(['sealed', 'show', id, '--agent', as], { typed: '' }); assert.equal(r.status, 0, r.stderr); return r.stdout; } finally { program.poll = poll; }
  };
  const lineOf = (kind, side) => { const { short, aside } = whoCanRead(kind, { side }); return `\n  ${short}. ${aside.replace(/\.$/, '')}\n`; };
  for (const [flags, kind] of [[WHOLE, 'sealed-data'], [{ skill: true, dataset: 'get-weather', whole: true }, 'sealed-skill']]) {
    const said = {};
    const id = bought(await x.buy(flags, { onNap: async () => {
      said.open ??= await show([...x.s.j41.jobs.values()].at(-1).id, 'shop');
      await program.poll();
    } }), x);
    said.taken = await show(id, 'shop');
    assert.deepEqual([/It isn't taken/.test(said.open), /It isn't taken/.test(said.taken)], [true, false]);
    for (const [at, text] of Object.entries(said)) {
      assert.ok(text.includes(lineOf(kind, 'seller')), `${kind}, ${at}\n${text}`);
      assert.doesNotMatch(text, /your order|you buy/);
    }
    const mine = await show(id, 'one');
    assert.ok(mine.includes(lineOf(kind, 'buyer')), `${kind}\n${mine}`);
  }
});
