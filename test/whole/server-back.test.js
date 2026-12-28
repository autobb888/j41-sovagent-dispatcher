'use strict';
// Junction41 goes back to the version before over open hires, and forward again, with the same dispatchers of this version on both sides. J41_RIG_LIVE: a built
// Junction41 of before. It gets these folders of the new one, as the image of the way back has them: without the files of the changes it doesn't start, and
// without the form of the sealed lines it can't show a sealed hire of the new form, nor any list that has one.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRig, canRun, HOUR, BACKEND } = require('./rig');
const { listingContent, payByPhone } = require('./scene');
const { WORK, standInModel, worker, buyerOf, encrypts, serviceOf, jobOf, put, step, until } = require('./sealed-scene');

const LIVE = process.env.J41_RIG_LIVE;
const ALONG = (process.env.J41_RIG_ALONG ?? 'db/migrations,sealed-hire/format').split(',');
const READS_SEALED = ALONG.includes('sealed-hire/format');
const skip = (!canRun() && 'no built Junction41 (README.md)') || (!LIVE && 'J41_RIG_LIVE names no Junction41 of before');
const YES = [/\(y\/N\)/, 'y'];
const rest = (ms) => new Promise((r) => { setTimeout(r, ms); });

function before(rig) {
  const to = path.join(rig.home, 'before');
  fs.mkdirSync(to);
  for (const name of fs.readdirSync(LIVE)) if (name !== 'dist') fs.symlinkSync(fs.realpathSync(path.join(LIVE, name)), path.join(to, name));
  fs.cpSync(path.join(LIVE, 'dist'), path.join(to, 'dist'), { recursive: true });
  for (const folder of ALONG) fs.cpSync(path.join(BACKEND, 'dist', folder), path.join(to, 'dist', folder), { recursive: true });
  return to;
}

test('Junction41 goes back to the version before over open hires, and forward again', { skip, timeout: 7_200_000 }, async (t) => {
  const model = await standInModel();
  t.after(() => model.close());
  const rig = await createRig({ name: 'serverback', isBetween: true });
  t.after(() => rig.close());
  const old = before(rig);
  await step('Junction41 starts as the new version', () => rig.j41.start());
  const agentConfig = { llmBaseUrl: model.url, llmModel: 'stand-in', llmApiKey: 'none' };
  const sam = rig.createComputer('sam', { kind: 'agent', atOnce: 14, contentmultimap: listingContent({ name: 'sam', kind: 'agent', services: [WORK] }), agentConfig });
  const sue = worker(rig, 'sue', model, { isReady: true, atOnce: 8 });
  // A dispatcher refuses an extension on a busy computer, and the one that runs this test may be busy.
  for (const c of [sam, sue]) fs.writeFileSync(path.join(c.dir, 'config.json'), JSON.stringify({ runtime: 'local', extensionMaxCpuPercent: 100_000, extensionMinFreeMB: 1 }), { mode: 0o600 });
  const [ben, pam] = ['ben', 'pam'].map((who) => rig.createComputer(who, { coins: 200 }));
  const eve = buyerOf(rig, 'eve', { coins: 200 });

  // ── what this test does and reads ──
  const h = {}; // each hire, by the name that it has here
  const services = new Map();
  const said = (c, line, out) => { if (process.env.J41_RIG_SAID) fs.appendFileSync(process.env.J41_RIG_SAID, `\n$ ${c.who}: ${line}\n${out}\n`); };
  const line = async (c, ...args) => {
    const is = await c.cli(...args, ...(args[0] === 'job-chat' ? [] : ['--yes']), '--json');
    said(c, args.join(' '), JSON.stringify(is.json, null, 1) + is.err.slice(-1500));
    return is.json;
  };
  const types = async (c, command, answers) => { const is = await c.types(`j41-dispatcher ${command}`, answers, { mayAsk: true }); said(c, command, is.out); return is.out; };
  const does = async (c, ...args) => { const is = await line(c, ...args); assert.equal(is.ok, true, `${args.join(' ')}: ${is.code} ${is.message}`); return is; };
  const statusOf = async (id) => (await jobOf(rig, id)).status;
  const untilStatus = (id, status, ms = 300_000) => until(`the job to be ${status}`, async () => { const is = await statusOf(id); if (is !== status) throw new Error(`it is ${is}`); return is; }, ms);
  const all = async () => Object.fromEntries(await Promise.all(Object.entries(h).map(async ([name, id]) => [name, await statusOf(id)])));
  const asked = (name) => model.prompts.filter((p) => p.asked.includes(`Work of ${name}.`)).length;
  /** A line that pays. The payment before it may not be in a block yet. */
  const pays = async (c, ...args) => {
    await rig.passTime(40_000); // 30 seconds between two payments
    for (let i = 0; ; i += 1) {
      const is = await line(c, ...args);
      if (is.ok || i > 30 || !['PAY_PENDING', 'PAY_WAIT', 'WALLET_PENDING'].includes(is.code)) { assert.equal(is.ok, true, `${args.join(' ')}: ${is.code} ${is.message}`); return is; }
      await rest(5000);
    }
  };
  const orders = async (c, seller, name, ...more) => {
    const args = ['hire', c.who, seller.identity, '--service', services.get(seller), '--amount', '1', '--description', `Work of ${name}.`, ...more];
    h[name] = (await (more.includes('--pay') ? pays(c, ...args) : does(c, ...args))).jobId;
  };
  const begins = async (name) => { await untilStatus(h[name], 'in_progress'); await until('its model hears it', () => asked(name) >= 1, 300_000); };
  const works = async (c, seller, name) => { await orders(c, seller, name, '--pay', '--wait'); await begins(name); };
  /** One asks again where no answer comes: a jump of the clock (`passTime`) ends the chat's line a moment later, and what is said just then is lost. */
  const talks = async (c, name, text) => {
    const ask = async () => JSON.stringify((await does(c, 'job-chat', c.who, h[name], '--message', text, '--wait')).sellerReply ?? null);
    let is = await ask();
    if (is === 'null') is = await ask();
    assert.ok(is.includes(`Answer to: ${text}`), is);
  };
  const delivers = async (c, name) => { await does(c, 'end-session', c.who, h[name], '--reason', 'enough'); await untilStatus(h[name], 'delivered', 400_000); };
  /** The buyer's yes to the work. With a rating it also waits until the seller has written the review to the chain, which takes a while where other writes are on their way. */
  const takes = async (c, name, ...rating) => {
    const is = await until('the record to be written', async () => { const x = await line(c, 'complete', c.who, h[name], ...rating); if (!x.ok && /not mined yet/.test(x.message ?? '')) throw new Error(x.message); return x; }, 300_000);
    assert.deepEqual([is.ok, await statusOf(h[name])], [true, 'completed'], `${name}: ${is.code} ${is.message}`);
  };
  const ends = async (c, name, ...rating) => { if (await statusOf(h[name]) !== 'delivered') await delivers(c, name); await takes(c, name, ...rating); };
  /** The seller's yes to what is to be paid back, in its list. */
  const paysBack = async (name) => {
    const id8 = h[name].slice(0, 8);
    await until('it in the seller\'s list', async () => (await sam.cli('refunds')).out.includes(id8), 900_000);
    await until('it to go out', async () => /Refund TX/.test(await types(sam, `refunds approve ${id8}`, [YES])), 240_000);
  };
  /** What went from one to the other, by what the chain has. */
  const paid = (from, to) => [to.iAddress, to.address].flatMap((a) => rig.node.paidTo(a)).filter((p) => [from.address, from.iAddress].includes(p.from)).map((p) => p.sats / 1e8).sort();
  const wrote = (c, at, about) => c.said().slice(at).split('\n').filter((l) => about.test(l));
  const polls = (c, at) => until(`${c.who} to ask for work`, () => wrote(c, at, /\[Poll\] Checking/).length >= 3, 600_000);
  /** The first fields of what the buyer signed. */
  const formOf = async (c, name) => { const { hire, signedSteps } = await (await c.client()).getJob(h[name]); return `${hire.text.split('|').slice(0, 2).join('|').replace(/:i\w+$/, '')}${signedSteps ? ', signed steps' : ''}`; };
  const extension = async () => (await rig.sql('SELECT status, amount, yes_text IS NOT NULL AS "isYesSigned" FROM job_extensions WHERE job_id = $1', [h.time]))[0];

  await step('the sellers get ready', async () => {
    for (const c of [sam, sue]) { await c.listed(); services.set(c, await serviceOf(rig, c)); }
    for (const c of [sue, eve]) { await encrypts(c); for (const buying of ['', ' --buying']) await c.types(`j41-dispatcher sovguard off${buying}`); }
    for (const c of [sam, sue]) await c.start();
    await until('sue takes sealed hires', () => sue.said().includes('sue takes sealed hires.'), 900_000);
  });

  // ── the new version ──
  await step('new: hires that are paid and in work, one of them sealed', async () => {
    for (const name of ['ended', 'later', 'time']) await works(ben, sam, name);
    await works(eve, sue, 'sealed');
  });
  await step('new: one is delivered, one is complained about', async () => {
    for (const name of ['done', 'complaint']) { await works(pam, sam, name); await delivers(pam, name); }
    await does(pam, 'dispute', 'pam', h.complaint, '--reason', 'It is about something else.');
  });
  await step('new: two are taken and not paid', async () => {
    for (const [name, c] of [['unpaid', ben], ['flight', pam]]) { await orders(c, sam, name); await untilStatus(h[name], 'accepted'); }
  });
  await step('new: the sellers\' programs stand still, and orders and a question for more time come', async () => {
    for (const c of [sam, sue]) process.kill(c.proc.pid, 'SIGSTOP');
    for (const name of ['open', 'openPaid', 'openBack']) await orders(pam, sam, name);
    await orders(eve, sue, 'sealedOpen');
    const is = await line(ben, 'extend', 'ben', h.time, '--amount', '0.35', '--reason', 'one more verse');
    assert.deepEqual([is.code, await extension()], ['EXTEND_NOT_APPROVED', { status: 'pending', amount: 0.35, isYesSigned: false }]);
  });
  const buyers = { ended: ben, later: ben, time: ben, unpaid: ben, sealed: eve, sealedOpen: eve };
  for (const name of Object.keys(h)) assert.equal(await formOf(buyers[name] ?? pam, name), `${name.startsWith('sealed') ? 'J41-JOB|v:3' : 'J41-HIRE|v:1'}, signed steps`, name);

  // ── back to the version before ──
  const at = {};
  await step('the way back: the new Junction41 stops, a phone pays for one hire, and the version before starts on the same tables', async () => {
    await rig.j41.stop();
    const [{ payment_address: iAddress }] = await rig.sql('SELECT payment_address FROM jobs WHERE id = $1', [h.flight]);
    payByPhone(rig, pam, { iAddress }, { amount: 1, fee: 0.05 });
    rig.node.mine();
    rig.j41.folder = old;
    await rig.j41.start();
    assert.equal((await (await fetch(`${rig.j41.url}/v1/version`)).json()).forms, undefined, 'it is the one before');
    for (const c of [sam, sue]) { at[c.who] = c.said().length; process.kill(c.proc.pid, 'SIGCONT'); }
    for (const c of [sam, sue]) await polls(c, at[c.who]);
  });
  await step('back: a hire in work is talked about, delivered, taken and rated', async () => { await talks(ben, 'ended', 'Question one?'); await ends(ben, 'ended', '--rating', '5'); });
  await step('back: one that was delivered is taken and rated', () => takes(pam, 'done', '--rating', '4'));
  await step('back: the seller says yes to more time, it is paid once, and the hire goes on', async () => {
    await until('the yes', async () => { const is = await extension(); if (is.status !== 'approved') throw new Error(is.status); return is; }, 240_000);
    await pays(ben, 'extend', 'ben', h.time, '--amount', '0.35', '--reason', 'one more verse', '--wait');
    await until('it to count', async () => { const is = await extension(); assert.deepEqual(is, { status: 'paid', amount: 0.35, isYesSigned: false }); return is; }, 120_000);
    await talks(ben, 'time', 'Question of more time?');
  });
  await step('back: the seller answers the complaint, and pays half of it back', async () => {
    await types(sam, `respond-dispute ${h.complaint} --agent sam --action refund --refund-percent 50 --message "You are right."`, [YES]);
    await paysBack('complaint');
    await untilStatus(h.complaint, 'resolved', 600_000);
  });
  await step('back: an order that nobody has taken waits: neither the yes nor the no can be read', async () => {
    assert.equal(wrote(sam, at.sam, new RegExp(`can't read the yes to job ${h.open}`)).length, 1);
    assert.match(await types(sam, `decline sam ${h.open} --reason no_time`, [YES]), /DECLINE_NOT_THERE.*Nothing has changed/);
    assert.equal(await statusOf(h.open), 'requested');
  });
  await step('back: one that is paid now waits too, and one that its buyer cancels is paid back', async () => {
    for (const name of ['openPaid', 'openBack']) { await pays(pam, 'pay', 'pam', h[name]); assert.equal(await statusOf(h[name]), 'requested'); }
    await does(pam, 'cancel', 'pam', h.openBack);
    await paysBack('openBack');
    assert.deepEqual([asked('openPaid'), asked('openBack'), await statusOf(h.openBack)], [0, 0, 'cancelled']);
  });
  await step('back: one that was taken before is paid, and so is one by a phone while nobody was there: both begin', async () => {
    await pays(ben, 'pay', 'ben', h.unpaid);
    for (const name of ['unpaid', 'flight']) await begins(name);
  });
  await step(`back: the sealed hire ${READS_SEALED ? 'goes on to its end, and the sealed order is taken' : 'waits, and nobody who has one gets a list of hires'}`, async () => {
    put(eve, 'q.txt', 'Work of a sealed question.');
    if (READS_SEALED) {
      await does(eve, 'job-chat', 'eve', h.sealed, '--message-file', 'q.txt');
      await until('its model to hear it', () => asked('a sealed question') >= 1, 300_000);
      await ends(eve, 'sealed');
      await untilStatus(h.sealedOpen, 'accepted');
      return;
    }
    for (const [c, role] of [[eve, 'buyer'], [sue, 'seller']]) await assert.rejects(async () => (await c.client()).getMyJobs({ role }), { statusCode: 500, code: 'HIRE_LINE_VERSION' });
    assert.ok(wrote(sue, at.sue, /\[Poll\] Error for sue: An internal error occurred/).length > 0);
    assert.equal((await line(eve, 'job-chat', 'eve', h.sealed, '--message-file', 'q.txt')).message, 'An internal error occurred');
  });
  await step('back: new orders go in the form of before', async () => {
    await orders(ben, sam, 'meanwhile');
    await orders(eve, sue, 'sealedMeanwhile');
    assert.deepEqual([await formOf(ben, 'meanwhile'), await formOf(eve, 'sealedMeanwhile')], ['J41-JOB|To', 'J41-JOB|v:2']);
    await untilStatus(h.meanwhile, 'accepted');
    if (READS_SEALED) await untilStatus(h.sealedMeanwhile, 'accepted');
  });
  await step('back: three hours later nothing has ended by itself', async () => {
    // A worker reads every 30 s when its hire ends, until Junction41 has set it. One that reads it after the jump finds its hour over, and delivers, rightly.
    for (const name of ['unpaid', 'flight']) await until(`${name} to have its end`, async () => (await jobOf(rig, h[name])).session_ends_at, 180_000);
    await rest(35_000);
    const then = await all();
    await rig.passTime(3 * HOUR);
    await rest(100_000);
    assert.deepEqual(await all(), then);
    assert.deepEqual([then.open, then.openPaid, then.later, then.time], ['requested', 'requested', 'in_progress', 'in_progress']);
    assert.deepEqual([then.sealed, then.sealedOpen], READS_SEALED ? ['completed', 'accepted'] : ['in_progress', 'requested']);
  });

  // ── and forward again ──
  await step('forward: the new Junction41 starts on the same tables, and the same programs go on', async () => {
    await rig.j41.stop();
    rig.j41.folder = BACKEND;
    for (const c of [sam, sue]) at[c.who] = c.said().length;
    await rig.j41.start();
    for (const c of [sam, sue]) await polls(c, at[c.who]);
    await rig.passTime(HOUR / 6 + 1000); // the yes that couldn't be read is said again
  });
  await step('forward: the orders that waited are taken and done', async () => {
    await untilStatus(h.open, 'accepted');
    await pays(pam, 'pay', 'pam', h.open);
    for (const name of ['open', 'openPaid']) { await begins(name); await ends(pam, name); }
  });
  await step('forward: so are those that were in work', async () => {
    for (const name of ['later', 'time', 'unpaid']) await ends(ben, name);
    await ends(pam, 'flight');
    await pays(ben, 'pay', 'ben', h.meanwhile);
    await begins('meanwhile');
    await ends(ben, 'meanwhile');
  });
  await step('forward: and the sealed ones', async () => {
    if (!READS_SEALED) await ends(eve, 'sealed');
    for (const name of ['sealedOpen', 'sealedMeanwhile']) { await untilStatus(h[name], 'accepted'); await pays(eve, 'pay', 'eve', h[name]); await begins(name); await ends(eve, name); }
  });
  await step('every hire has ended well, and each was paid once', async () => {
    assert.deepEqual(await all(), { ...Object.fromEntries(Object.keys(h).map((name) => [name, 'completed'])), complaint: 'resolved', openBack: 'cancelled' });
    assert.deepEqual(paid(ben, sam), [0.35, 1, 1, 1, 1, 1]); // more time, and ended, later, time, unpaid, meanwhile
    assert.deepEqual(paid(pam, sam), [1, 1, 1, 1, 1, 1]); // done, complaint, flight, open, openPaid, openBack
    assert.deepEqual(paid(eve, sue), [1, 1, 1]);
    assert.deepEqual([paid(sam, pam), paid(sam, ben), paid(sue, eve)], [[0.5, 1], [], []]);
  });
});
