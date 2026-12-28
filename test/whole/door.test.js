'use strict';
// An AI buys through its person's dispatcher, all of it real: a client of the protocol, the MCP server, the local door of the buyer's dispatcher, Junction41,
// and the dispatchers of two sellers. It searches, reads price, terms and who reads it, buys, waits for the person's yes where no rule allows it, takes the
// work, complains, and writes a review that waits. Then the other half of the MCP server, with a key of its own.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRig, canRun } = require('./rig');
const { startMcp, canUse } = require('./mcp');
const { assertNowhere } = require('./places');
const { rowOf, rowsTo, dataset, dataSeller, publish } = require('./scene');
const { standInModel, worker, buyerOf, encrypts, serviceOf, step, until } = require('./sealed-scene');

const skip = (!canRun() && 'no built Junction41 (README.md)') || (!canUse() && 'J41_RIG_MCP names no MCP server');
const NOBODY = 'No server of Junction41 can read this hire';
const MINUTE = 60_000;
const YES = [/\(y\/N\)/, 'y'];

test('an AI buys work and data through its person\'s dispatcher', { skip, timeout: 3_600_000 }, async (t) => {
  const model = await standInModel();
  t.after(() => model.close());
  const rig = await createRig({ name: 'door', isBetween: true });
  t.after(() => rig.close());
  await step('Junction41', () => rig.j41.start());
  const sue = worker(rig, 'sue', model, { isReady: true });
  const dan = dataSeller(rig, 'dan', [{ ...dataset('apples'), content: rowsTo(500) }]);
  const ben = buyerOf(rig, 'ben');
  /** Types a line, which has to go well and show this. */
  const types = async (c, line, shows, answers = []) => {
    const is = await c.types(line, answers);
    if (process.env.J41_RIG_SAID) fs.appendFileSync(process.env.J41_RIG_SAID, `\n$ ${c.who}: ${line}   [${is.code}]\n${is.out}`);
    assert.equal(is.code, 0, `${line}: ${is.out.slice(-1500)}`);
    for (const what of [shows].flat()) assert.match(is.out, what, line);
    return is.out;
  };
  /** What went to a seller: each transaction once, with its sum. */
  const paidTo = (seller) => [...new Set(rig.node.broadcasts.map((b) => b.txid))].map((txid) => rig.node.tx(txid).vout.filter((o) => o.scriptPubKey.addresses?.[0] === seller.iAddress).reduce((s, o) => s + o.valueSat, 0)).filter((s) => s > 0);

  await step('the two sellers', async () => {
    await sue.listed(); await dan.listed();
    await encrypts(sue);
    await sue.start(); await dan.start();
    await publish(rig, dan);
    await until('sue to take sealed hires', () => /sue takes sealed hires\./.test(sue.said()), 600_000);
  });
  const letters = await serviceOf(rig, sue);

  let harness;
  const ai = await step('the buyer\'s dispatcher, a token for the AI, and the MCP server with it', async () => {
    await encrypts(ben);
    const out = await types(ben, 'j41-dispatcher harness add my-ai --as ben', /Token \(shown once/);
    harness = /\((h_[0-9a-f]+)\)/.exec(out)[1];
    await ben.start();
    const ai = await startMcp(rig, 'door', { J41_HARNESS_TOKEN: /secret store\): (\S+)/.exec(out)[1], J41_GATEWAY_URL: `http://127.0.0.1:${ben.controlPort}` });
    t.after(() => ai.close());
    assert.deepEqual((await ai.tools()).sort(), ['accept', 'cancel', 'complain', 'files', 'message'].map((n) => `gateway_purchase_${n}`).concat('gateway_catalog', 'gateway_price', 'gateway_purchase', 'gateway_purchases').sort(), 'with the token it has these, and none that needs a key');
    return ai;
  });

  /** An answer that went well, with these fields. */
  const has = (is, what = {}) => {
    assert.equal(is.isError, false, JSON.stringify(is));
    for (const [field, value] of Object.entries(what)) assert.deepEqual(is[field], value, `${field}: ${JSON.stringify(is).slice(0, 1500)}`);
    return is;
  };
  const refused = async (what, cause, call) => { const is = await call; assert.deepEqual([is.isError, is.code, is.cause], [true, 'wrong_state', cause], `${what}: ${JSON.stringify(is)}`); };
  const buys = async (key, text, more = {}) => has(await ai.tool('gateway_purchase', { kind: 'agent', seller: sue.iAddress, listingId: letters, maxTotal: '1.05', idempotencyKey: key, text, ...more }));
  const get = (id) => ai.tool('gateway_purchases', { id });
  const goes = (id, state, ms = 300_000) => until(`the purchase to be ${state}`, async () => { const p = await get(id); if (p.state !== state) throw new Error(JSON.stringify(p).slice(0, 900)); return p; }, ms);
  const works = async (id) => (await goes(id, 'working')).jobId;
  const yes = (id, more = '') => types(ben, `j41-dispatcher approvals approve ${id}${more}`, new RegExp(`Approved ${id}`));
  const asked = (text) => until('the seller\'s model to be asked', () => model.prompts.some((p) => p.asked.includes(text)), 120_000);
  const paid = () => paidTo(sue).length;
  /** An hour of these hires: at its end the seller's program hands the work over. */
  const hourPasses = async (...jobIds) => {
    for (const id of jobIds) await until('the clock of the hire to run', async () => (await rig.sql('SELECT session_ends_at AS at FROM jobs WHERE id = $1', [id]))[0].at, 180_000);
    await rig.passTime(61 * MINUTE);
  };

  await step('it searches, and reads what it costs, on whose terms and who reads it', async () => {
    const { entries } = has(await ai.tool('gateway_catalog', { q: 'letters', kind: 'agent' }));
    assert.deepEqual(entries.map((e) => [e.listingId, e.name, e.sellerName, e.warning, e.purchase.available, e.purchase.total]), [[letters, 'Letters', sue.identity, null, true, '1.05000000']]);
    const price = has(await ai.tool('gateway_price', { kind: 'agent', seller: sue.iAddress, listingId: letters, maxTotal: '2' }), { price: '1.00000000', fee: '0.05000000', total: '1.05000000', readers: [NOBODY], warning: null, needsYes: true });
    assert.equal('warningUnknown' in price, false, 'Junction41 said of the seller that there is none');
    assert.match(price.terms.lines.join(' '), /You can complain up to 24 hours after a delivery\./);
  });

  const first = await step('above the limit: it waits, the person sees it in their terminal and says yes, and the work comes', async () => {
    await types(ben, `j41-dispatcher buylist add ${harness} --kind agent --modes once --max-total 1 --daily-cap 5`, /./);
    const { id } = has(await buys('letter-1', 'Translate Sue\'s first letter.', { maxTotal: '2', purpose: 'For the archive' }), { state: 'pending_approval', reason: 'total' });
    assert.equal(paid(), 0);
    await types(ben, 'j41-dispatcher approvals', [new RegExp(id), /Translate Sue's first letter\./, /For the archive/, /= 1\.05000000 VRSCTEST, at most 2\.00000000/, new RegExp(NOBODY)]);
    await yes(id);
    const jobId = await works(id);
    assert.deepEqual(paidTo(sue), [1e8]);
    await asked('first letter');
    await hourPasses(jobId);
    const { files: [file] } = has(await goes(id, 'delivered', 120_000), { spent: '1.05000000', next: ['accept', 'send-back', 'dispute', 'messages'] });
    const answer = 'Answer to: Translate Sue\'s first letter.';
    assert.equal(has(await ai.tool('gateway_purchase_files', { id, what: 'read', no: file.no })).text, answer);
    const { saved: [kept] } = has(await ai.tool('gateway_purchase_files', { id, what: 'save' }));
    assert.equal(fs.readFileSync(kept.file, 'utf8'), answer);
    assert.ok(has(await ai.tool('gateway_purchase_message', { id })).list.some((m) => m.by === 'seller' && m.text === answer));
    return id;
  });

  await step('accepted with a review: nothing of it is public until the person says yes, and then it is there once', async () => {
    const reviews = async () => (await (await fetch(`${rig.j41.url}/v1/reviews/agent/${sue.iAddress}`)).json());
    const inbox = () => rig.sql('SELECT rating, message FROM inbox WHERE recipient_verus_id = $1 AND rating IS NOT NULL', [sue.iAddress]);
    const { review } = has(await ai.tool('gateway_purchase_accept', { id: first, rating: 5, review: 'Quick and clear.' }), { state: 'completed' });
    assert.equal(review.state, 'waiting');
    assert.deepEqual([(await reviews()).meta.total, await inbox()], [0, []]);
    const [its] = /rev_\w+/.exec(await types(ben, 'j41-dispatcher approvals', [/Quick and clear\./, /5 of 5 stars/]));
    await yes(its);
    await until('Junction41 to have the review', async () => (await get(first)).review.state === 'sent', 120_000);
    // The seller's program writes it on their identity, and Junction41 reads it there.
    await until('the review to be public', async () => (await reviews()).meta.total > 0, 400_000);
    assert.deepEqual((await reviews()).data.map((r) => [r.rating, r.message, r.buyerVerusId]), [[5, 'Quick and clear.', ben.iAddress]]);
  });

  const [second, third] = (await step('within a rule nobody is asked, over it the person is, and their yes can be a rule', async () => {
    await types(ben, `j41-dispatcher buylist add ${harness} --kind agent --modes once --max-total 1.05 --daily-cap 1.05 --position 1`, /./); // the first rule that fits decides
    const before = paid();
    const second = await buys('letter-2', 'Translate the second letter.');
    assert.notEqual(second.state, 'pending_approval');
    const third = has(await buys('letter-3', 'Translate the third letter.', { maxTotal: '3.15' }), { state: 'pending_approval', reason: 'total' });
    const never = has(await buys('letter-never', 'Translate no letter.'), { state: 'pending_approval', reason: 'daily_cap' });
    has(await ai.tool('gateway_purchase_cancel', { id: never.id }), { state: 'ended', reason: 'cancelled', spent: '0.00000000' });
    const jobs = [await works(second.id)]; // it is paid: the rule that comes now doesn't count it
    await yes(third.id, ' --add-rule');
    jobs.push(await works(third.id));
    assert.equal(paid(), before + 2);
    await asked('the second letter'); await asked('the third letter');
    await hourPasses(...jobs);
    await goes(second.id, 'delivered', 120_000); await goes(third.id, 'delivered', 120_000);
    return [{ id: second.id, jobId: jobs[0] }, { id: third.id, jobId: jobs[1] }];
  })) ?? [];

  await step('the program complains, and takes that back', async () => {
    has(await ai.tool('gateway_purchase_complain', { id: second.id, how: 'dispute', text: 'The date is missing.' }), { state: 'disputed', next: ['withdraw', 'messages'] });
    has(await ai.tool('gateway_purchase_complain', { id: second.id, how: 'withdraw' }), { state: 'ended', reason: 'dispute_withdrawn' });
  });

  await step('the person complains in their terminal: the program can neither take that back nor answer what the seller offers', async () => {
    const before = paid();
    await types(ben, `j41-dispatcher dispute ben ${third.jobId} --reason "Page two is missing."`, /Dispute opened/, [YES]);
    await refused('accepting the work', 'disputed', ai.tool('gateway_purchase_accept', { id: third.id }));
    has(await goes(third.id, 'disputed', 120_000), { next: ['messages'] });
    await refused('taking it back', 'not_yours', ai.tool('gateway_purchase_complain', { id: third.id, how: 'withdraw' }));
    await rig.sql('UPDATE job_terms SET rework_max = 0 WHERE job_id = $1', [third.jobId]); // as if her offer promised no work again for nothing: with the rule she couldn't ask a price yet
    await types(sue, `j41-dispatcher respond-dispute ${third.jobId} --agent sue --action rework --rework-cost 0.2 --message "I do it again, with page two."`, /Dispute response submitted/, [YES]);
    const { asks } = has(await goes(third.id, 'needs_owner', 120_000), { reason: 'owners_complaint', next: ['messages'] });
    assert.deepEqual(asks, [{ askId: 'rework', what: 'rework', amount: '0.20000000', total: '0.21000000', currency: 'VRSCTEST' }]);
    await refused('a yes', 'not_yours', ai.tool('gateway_purchase_accept', { id: third.id, askId: 'rework' }));
    await refused('a no', 'not_yours', ai.tool('gateway_purchase_complain', { id: third.id, how: 'no', askId: 'rework' }));
    assert.equal(paid(), before);
  });

  await step('the person says yes to that offer with the command that `attention` names, and the purchase goes on', async () => {
    const [line] = /j41-dispatcher rework-accept \S+ \S+/.exec(await types(ben, 'j41-dispatcher attention', [/You complained about work from/, /rework-decline/]));
    const before = paid();
    await types(ben, line, /Rework accepted/, [YES]);
    await goes(third.id, 'working', 120_000);
    const [pay] = /j41-dispatcher pay-rework \S+ \S+/.exec(await types(ben, 'j41-dispatcher attention', /0\.21000000 VRSCTEST  You said yes to work from \S+ being done again/));
    await rig.passTime(40_000); // a buyer's dispatcher waits 30 seconds between two payments
    await types(ben, pay, /is paid/, [YES]);
    assert.deepEqual([paid(), paidTo(sue).at(-1)], [before + 1, 0.2e8]);
    has(await goes(third.id, 'delivered'), { next: ['accept', 'send-back', 'dispute', 'messages'] });
    has(await ai.tool('gateway_purchase_accept', { id: third.id }), { state: 'completed' });
    assert.equal((await ben.types('j41-dispatcher attention')).out.includes('pay-rework'), false);
  });

  const fourth = await step('the buyer\'s dispatcher dies the moment its payment is out: one hire, one payment, and the work comes', async () => {
    const [before, hires] = [paid(), (await rig.sql('SELECT id FROM jobs')).length];
    model.hold = 'the fourth letter';
    const { id } = await buys('letter-4', 'Translate the fourth letter.');
    for (const end = performance.now() + 120_000; paid() === before;) { assert.ok(performance.now() < end, 'it never paid'); await new Promise((r) => { setTimeout(r, 5); }); }
    await ben.stop('SIGKILL');
    assert.equal((await get(id)).code, 'dispatcher_away');
    await ben.start();
    assert.equal((await buys('letter-4', 'Translate the fourth letter.')).id, id, 'the same key is the same purchase');
    const jobId = await works(id);
    model.hold = null;
    await asked('the fourth letter');
    await hourPasses(jobId);
    has(await goes(id, 'delivered', 120_000), { spent: '1.05000000' });
    assert.deepEqual([paid(), (await rig.sql('SELECT id FROM jobs')).length], [before + 1, hires + 1]);
    has(await ai.tool('gateway_purchase_complain', { id, how: 'dispute', text: 'It is about another letter.' }), { state: 'disputed' }); // nobody answers it: see below
    return id;
  });

  const [{ service_id: rows }] = await rig.sql('SELECT service_id FROM dataset_catalogs LIMIT 1');
  const RED = { where: [{ field: 'color', op: 'eq', value: 'red' }], sort: { field: 'n', dir: 'desc' }, limit: 20 };
  const DATA = { kind: 'data', seller: dan.iAddress, listingId: rows, datasetId: 'apples', question: RED, maxTotal: '0.5' };
  await step('data: its price, its rows, whole and in order', async () => {
    const { entries } = has(await ai.tool('gateway_catalog', { q: 'apples', kind: 'data' }));
    assert.deepEqual(entries.map((e) => [e.listingId, e.datasetId, e.seller, e.warning, e.purchase.available]), [[rows, 'apples', dan.iAddress, null, true]]);
    has(await ai.tool('gateway_price', DATA), { total: '0.02100000', rows: 20, needsYes: true, reason: 'no_rule' });
    const { id } = has(await ai.tool('gateway_purchase', { ...DATA, idempotencyKey: 'apples-1' }), { state: 'pending_approval', reason: 'no_rule' });
    await types(ben, 'j41-dispatcher approvals', [new RegExp(id), /data \(apples, 20 rows\)/, /"field":"color","op":"eq","value":"red"/, /Junction41 can read this order, but not its data\./]);
    await yes(id);
    has(await goes(id, 'delivered'), { spent: '0.02100000', reason: null });
    has(await ai.tool('gateway_purchase_files', { id, what: 'rows', limit: 100 }), { total: 20, rows: Array.from({ length: 20 }, (_, i) => rowOf(499 - 2 * i)) });
    has(await ai.tool('gateway_purchase_accept', { id }), { state: 'completed' });
  });

  const signIn = async (...all) => { for (const mcp of all) has(await mcp.tool('j41_authenticate'), { status: 'authenticated' }); };
  /** The MCP server with somebody's own key, and no dispatcher. */
  const withKey = async (c) => {
    const mcp = await startMcp(rig, c.who, { J41_WIF: c.wif, J41_API_URL: rig.j41.url, J41_CHAIN_RPC_URL: rig.node.url, J41_CHAIN_RPC_USER: rig.node.user, J41_CHAIN_RPC_PASSWORD: rig.node.password });
    t.after(() => mcp.close());
    has(await mcp.tool('j41_init_agent', { identityName: c.identity, iAddress: c.iAddress, network: 'verustest' }));
    await signIn(mcp);
    return mcp;
  };
  const [kim, pia, ofDan] = await step('the MCP server three times with a key of its own', async () => [await withKey(rig.createComputer('kim')), await withKey(rig.createComputer('pia')), await withKey(dan)]);

  await step('with a key: a word finds a sovagent, and what one sells', async () => {
    assert.deepEqual(has(await kim.tool('j41_search', { q: 'sue' })).list.map((s) => [s.verusId, s.warning]), [[sue.iAddress, null]]);
    assert.deepEqual(has(await kim.tool('j41_browse_services', { q: 'letters' })).list.map((l) => [l.id, l.warning ?? null]), [[letters, null]]);
    has(await kim.tool('j41_get_service', { serviceId: letters }), { name: 'Letters', warning: null, hireable: true });
  });

  const card = await step('data that is wanted: a card, somebody who joins, and a seller who answers', async () => {
    const { id } = has(await kim.tool('j41_post_wanted', { topic: 'Apples and their colours', country: 'world', columns: [{ name: 'n', type: 'number' }, { name: 'color', type: 'string' }], maxPrice: '0.01', rows: 10 }), { state: 'open', asked: 1, whoCanRead: 'Everybody can read this card, Junction41\'s server too' });
    const others = async (mcp) => has(await mcp.tool('j41_list_wanted', { q: 'apples' })).cards.map((c) => c.id);
    assert.deepEqual([has(await kim.tool('j41_get_wanted', { cardId: id })).asked, await others(pia)], [1, []], 'others see it from the next full hour');
    await rig.passTime(61 * MINUTE);
    const { whatToDo } = await until('the login to have run out, after an hour', async () => { const is = await pia.tool('j41_get_notifications'); return is.statusCode === 401 && is; }, 60_000);
    assert.match(whatToDo, /j41_authenticate/);
    await signIn(kim, pia, ofDan);
    await until('the card to be there for all', async () => (await others(pia)).includes(id), 180_000);
    has(await pia.tool('j41_join_wanted', { cardId: id }), { asked: 2, you: { ask: true, answers: [] } });
    has(await ofDan.tool('j41_answer_wanted', { cardId: id, datasetId: 'apples' }), { you: { ask: false, answers: ['apples'] } });
    const { offers: [{ fit, dataset: its }] } = has(await kim.tool('j41_get_wanted', { cardId: id }), { answers: 1 });
    assert.deepEqual([its.datasetId, its.seller, fit.missing, fit.age, fit.rows], ['apples', dan.iAddress, [], 'fits', 'fits']);
    assert.deepEqual(has(await kim.tool('j41_get_notifications')).list.map((n) => [n.type, n.data.cardId]), [['wanted.answered', id]]);
    return id;
  });

  await step('data that is wrong: no row of it is handed out, Junction41 finds it wrong twice, and the seller has a mark until they pay back', async () => {
    dan.cheat('wrong');
    const { id } = has(await ai.tool('gateway_purchase', { ...DATA, idempotencyKey: 'apples-2' }));
    await yes(id);
    for (const turn of ['the first time', 'the second time']) {
      await until(`the wrong data, ${turn}`, async () => { const p = await get(id); if (p.reason !== 'data_wrong' || !p.next.includes('dispute')) throw new Error(JSON.stringify(p).slice(0, 700)); return p; }, 300_000);
      const none = await ai.tool('gateway_purchase_files', { id, what: 'rows' });
      assert.deepEqual([none.isError, none.code, none.rows], [true, 'wrong_state', undefined]);
      has(await ai.tool('gateway_purchase_complain', { id, how: 'dispute', text: 'One row is another one.', sendKey: true }), { state: 'disputed' });
    }
    await until('the seller to owe the money', async () => { const p = await get(id); if (p.reason !== 'refund_waits') throw new Error(JSON.stringify(p).slice(0, 700)); return p; }, 300_000);
    const { warning: [mark] } = await until('the mark', async () => { const p = await get(id); return p.warning && p; }, 180_000);
    assert.deepEqual([mark.kind, mark.times], ['stopped', 1]);
    assert.match(mark.text, /^Owes 1 buyer a refund since .*, and can't be hired until it is paid$/);
    has(await ai.tool('gateway_catalog', { kind: 'data' }), { entries: [] }); // nobody can buy from them now
    has(await ai.tool('gateway_price', DATA), { state: 'refused', reason: 'seller_unavailable', warning: [mark] });
    has(await kim.tool('j41_get_wanted', { cardId: card }), { answers: 0, offers: [] });
    has(await kim.tool('j41_list_datasets'), { datasets: [] });
    assert.deepEqual(has(await ofDan.tool('j41_get_my_warnings')).list.map((w) => [w.kind, w.id]), [['stopped', null]]);
    await types(ben, 'j41-dispatcher attention', [/0\.02100000 VRSCTEST  The seller of data from dan\S* owes you the money/, /\[!\] Warning: Owes 1 buyer a refund/]);
  });

  await step('a complaint that nobody answers for three days: the mark stands where the AI searches, at the price, and where the person says yes', async () => {
    await rig.passTime(72 * 60 * MINUTE + MINUTE);
    await signIn(kim, pia, ofDan);
    // Junction41 looks every ten minutes, and notes nothing while its last reading of the chain is too old: so the time passes in small steps, with a reading in each.
    let entry = null;
    for (let n = 0; n < 16 && !entry; n += 1) {
      await rig.passTime(MINUTE);
      entry = await until('the mark', async () => (await ai.tool('gateway_catalog', { q: 'letters', kind: 'agent' })).entries?.find((e) => e.warning), 40_000).catch(() => null);
    }
    assert.ok(entry, `no mark: ${JSON.stringify(await rig.sql('SELECT status, action, outcome, deadline_at, now() FROM disputes d JOIN jobs j ON j.id = d.job_id'))}`);
    const { warning } = entry;
    assert.deepEqual(warning.map((w) => [w.kind, w.times]), [['no_answer', 1]]);
    assert.match(warning[0].text, /^1 buyer complained and got no answer/);
    has(await get(fourth), { state: 'disputed', warning });
    has(await ai.tool('gateway_price', { kind: 'agent', seller: sue.iAddress, listingId: letters, maxTotal: '2' }), { warning });
    const fifth = has(await buys('letter-5', 'Translate the fifth letter.', { maxTotal: '4' }), { state: 'pending_approval', warning });
    await types(ben, 'j41-dispatcher approvals', [new RegExp(fifth.id), /\[!\] Warning: 1 buyer complained and got no answer/]);
    has(await ai.tool('gateway_purchase_cancel', { id: fifth.id }), { state: 'ended' });

    const found = has(await kim.tool('j41_browse_services', { q: 'letters' }));
    assert.deepEqual([found.list[0].warning, found.warned], [warning, [{ account: sue.iAddress, warning }]], 'with a key it is said too');
    const { list: mine } = has(await ofDan.tool('j41_get_my_warnings'));
    assert.deepEqual(mine.map((w) => w.kind), ['stopped', 'data_failed']);
    has(await ofDan.tool('j41_answer_warning', { warningId: mine[1].id, says: 'The next file is right.' }), { sellerSays: 'The next file is right.' });
  });

  assert.deepEqual([kim, pia, ofDan, ai].map((mcp) => mcp.asked), [[], [], [], []], 'who is asked is asked in the terminal, and not by the program');
  await step('no order for work is readable anywhere at Junction41', () => assertNowhere({ rig, parties: [sue] }, ['first letter.', 'the second letter.', 'the third letter.', 'the fourth letter.', 'The date is missing.', 'Page two is missing.', 'It is about another letter.']));
  assert.deepEqual([rig.node.unknown, rig.node.faults], [undefined, undefined], 'the stand-in node knew every call');
  assert.deepEqual(rig.j41.troubles(/ERROR|FATAL/), []);
});
