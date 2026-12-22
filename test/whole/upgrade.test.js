'use strict';
// Run 7: from 2.37.5 straight to this version, on homes that 2.37.5 made and used. Three sellers and one buyer, each with a
// computer of their own: a stop as the program asks for it, a power cut with encrypted keys, refunds that a power cut left, and
// payments that Junction41 wasn't told of.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRig, canRun, until } = require('./rig');
const { step, good } = require('./scene');
const { between, HAIKU, standInModel, hireOf } = require('./hires');
const { OLDEST, noOldest, asOldest, update, powerCut, atTerminal } = require('./oldest');

const skip = (!canRun() && 'no built Junction41 (README.md)') || noOldest;
const PASSPHRASE = 'only for this run';
const say = (text) => console.log(text.split('\n').filter((l) => l.trim()).map((l) => `      | ${l.trimEnd().slice(0, 260)}`).join('\n'));

async function done(c, ...args) {
  const { code, out, err } = await c.cli(...args);
  assert.equal(code, 0, `${args.join(' ')} ended with ${code}: ${out.slice(-1200)}${err.slice(-1200)}`);
  return out + err;
}

/** A computer that 2.37.5 is installed on: its commands make the keys, and publish the sovagent. Only the name is minted by the rig. */
async function owner(rig, who, { model, env } = {}) {
  const c = rig.createComputer(who, { isNew: true, code: OLDEST, env });
  asOldest(c);
  await done(c, 'init', '-n', '1');
  c.mint('agent-1');
  // `register` can't mint here. This is what it writes when Junction41 takes too long, and `recover` goes on from it.
  const keysFile = path.join(c.agentDir, 'keys.json');
  fs.writeFileSync(keysFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(keysFile, 'utf8')), identity: c.identity, kind: 'agent', registrationStatus: 'timeout', registrationTimestamp: new Date().toISOString() }, null, 2));
  rig.node.mine();
  await done(c, 'recover', 'agent-1');
  if (model) {
    c.agentConfig(model);
    await done(c, 'finalize', 'agent-1', '--profile-name', who, '--profile-description', `${who}, for the whole run`, '--service-name', HAIKU.name, '--service-description', HAIKU.description,
      '--service-price', String(HAIKU.price), '--service-category', HAIKU.category, '--service-turnaround', HAIKU.turnaround);
    rig.node.mine();
    await done(c, 'config', '--job-timeout', '45', '--max-concurrent', '3', '--extension-max-cpu', '90');
    await c.listed();
  }
  return c;
}
const settingsOf = async (c) => (await done(c, 'config', '--show')).split('\n').filter((l) => /Runtime:|Max concurrent:|Job timeout:|Enabled:|Max CPU load:|Min free RAM:/.test(l));

/** Side by side in one rig. Not all in the same: Junction41 lets one address, and all of these have the same, sign in only so often. */
const upgrades = (name, parts) => test(`from 2.37.5 straight to this version: ${name}`, { skip, timeout: 1_500_000, concurrency: true }, async (t) => {
  const rig = await createRig({ name: 'upgrade' });
  t.after(() => rig.close());
  const model = await standInModel(t);
  await step('Junction41 starts', () => rig.j41.start());
  await Promise.all(Object.entries(parts).map(([part, run]) => t.test(part, (one) => run({ t: one, rig, model }))));
  await step('no trouble at Junction41 or the node', () => {
    say(rig.j41.troubles(/ERROR|FATAL/).map((x) => x.text.slice(0, 500)).join('\n'));
    assert.equal(rig.node.unknown, undefined);
    assert.equal(rig.node.faults, undefined);
  });
});

upgrades('hires and keys', {
  'a hire is live, and the owner starts the new version': async ({ rig, model }) => {
    const [seller, buyer] = await step('sue: 2.37.5 is set up, and a buyer', () => Promise.all([owner(rig, 'sue', { model }), owner(rig, 'ben')]));
    await step('sue: 2.37.5 starts', () => seller.start());
    const first = await step('sue: a hire with 2.37.5, to its end', async () => {
      const h = await hireOf(rig, { buyer, seller, text: 'A haiku about snow' });
      await h.untilStatus('in_progress');
      await h.ask('first question');
      await h.end();
      await h.untilStatus('delivered', 'completed');
      await h.complete();
      return h;
    });
    await first.isDoneOnce({ paid: 1 });
    const live = await step('sue: a second hire, which is live', async () => {
      const h = await hireOf(rig, { buyer, seller, text: 'A haiku about rain' });
      await h.untilStatus('in_progress');
      await h.ask('before the update');
      return h;
    });
    const keys = fs.readFileSync(path.join(seller.agentDir, 'keys.json'), 'utf8');
    const settings = await settingsOf(seller);

    update(seller);
    const older = seller.proc;
    const no = await step('sue: `start` of the new version says what would happen, and stops nothing', () => seller.cli('start', '--dev-unsafe'));
    assert.equal(no.code, 1, no.out.slice(-1500));
    say(no.err);
    assert.match(no.err, /1 live hire/);
    assert.deepEqual([older.exited, await live.status()], [null, 'in_progress']);

    await step('sue: `start --end-live-hires`', () => seller.start({ args: ['--end-live-hires'] }));
    assert.ok(older.exited, '2.37.5 is gone');
    await step('sue: the live hire was delivered', () => live.untilStatus('delivered', 'completed'));
    say(seller.said().split('\n').filter((l) => /previous|Previous|orphan|refund|Refund|set aside|goes on|webhook|WARN|⚠️/.test(l)).slice(0, 20).join('\n'));
    await live.complete();
    await live.isDoneOnce({ paid: 2 });
    assert.equal(fs.readFileSync(path.join(seller.agentDir, 'keys.json'), 'utf8'), keys, 'keys.json is untouched');
    assert.deepEqual(await settingsOf(seller), settings, 'the settings count as before');

    update(buyer);
    const next = await step('sue: a hire with the new version on both sides', async () => {
      const h = await hireOf(rig, { buyer, seller, text: 'A haiku about sun' });
      await h.untilStatus('in_progress');
      await h.ask('after the update');
      await h.end();
      await h.untilStatus('delivered', 'completed');
      await h.complete();
      return h;
    });
    await next.isDoneOnce({ paid: 3 });
    for (const h of [first, live]) await h.isDoneOnce({ paid: 3 });
  },

  'the power fails while a hire is live': async ({ rig, model }) => {
    const [seller, buyer] = await step('sam: 2.37.5 is set up, and a buyer', () => Promise.all([owner(rig, 'sam', { model }), owner(rig, 'bob')]));
    await step('sam: 2.37.5 starts', () => seller.start());
    const live = await step('sam: a hire is live', async () => {
      const h = await hireOf(rig, { buyer, seller, text: 'A haiku about wind' });
      await h.untilStatus('in_progress');
      await h.ask('before the power cut');
      return h;
    });
    await step('sam: the power fails', () => powerCut(seller.proc));
    await live.write('while it is off');
    const atStop = await live.chat();

    update(seller);
    await step('sam: the new version starts', () => seller.start());
    say(seller.said().split('\n').filter((l) => /orphan|refund|Refund|set aside|goes on|⚠️/.test(l)).slice(0, 20).join('\n'));
    await step('sam: the message from meanwhile is answered', () => live.untilAnswered('while it is off'));
    await live.ask('after the power cut');
    await new Promise((r) => { setTimeout(r, 25_000); });
    const after = (await live.chat()).slice(atStop.length);
    say(after.map((m) => `${m.from}: ${m.text}`).join('\n'));
    assert.deepEqual(after.filter((m) => m.from === 'seller').map((m) => m.text), ['Answer to: while it is off', 'Answer to: after the power cut'], 'each once, and no new greeting');
    await step('sam: the hire ends', async () => { await live.end(); await live.untilStatus('delivered', 'completed'); await live.complete(); });
    await live.isDoneOnce({ paid: 1 });
  },

  // In local mode a worker needs the key itself, with both versions, so no hire is live here (container.test.js has one).
  'the keys are encrypted': async ({ rig, model }) => {
    const seller = await step('kim: 2.37.5 is set up', () => owner(rig, 'kim', { model, env: { J41_KEYS_PASSPHRASE: PASSPHRASE } }));
    await step('kim: 2.37.5 encrypts the keys', () => atTerminal(seller, ['encrypt-keys'], [['New passphrase: ', PASSPHRASE], ['Confirm passphrase: ', PASSPHRASE]]));
    const keysFile = path.join(seller.agentDir, 'keys.json');
    const read = () => fs.readFileSync(keysFile, 'utf8');
    const keys = read();
    const isLocked = () => !read().includes(seller.wif) && JSON.parse(read()).v === 2;
    assert.ok(isLocked(), 'encrypted');
    await step('kim: 2.37.5 starts and stops', async () => { await seller.start(); await seller.stop(); });

    update(seller);
    delete seller.env.J41_KEYS_PASSPHRASE;
    const locked = await step('kim: without the passphrase the new version doesn\'t start', () => seller.cli('start', '--dev-unsafe'));
    assert.notEqual(locked.code, 0);
    say(locked.err);
    assert.equal(read(), keys, 'untouched');
    seller.env.J41_KEYS_PASSPHRASE = PASSPHRASE;
    const signs = async () => {
      await step('kim: it starts, and signs with the key', async () => { await seller.start(); assert.match(seller.said(), /agent-1/); });
      say(seller.said().split('\n').filter((l) => /unlock|encrypt|⚠️|❌/i.test(l)).slice(0, 12).join('\n'));
      const wallet = await seller.cli('wallet', 'show', 'agent-1', '--json');
      say(JSON.stringify(wallet.json).slice(0, 250));
      assert.equal(wallet.code, 0);
      await seller.stop();
    };
    await signs();
    const again = await step('kim: `encrypt-keys` once more, as the changelog says', () => seller.cli('encrypt-keys'));
    say(`${again.code}: ${again.out}${again.err}`);
    assert.ok(isLocked(), 'still encrypted');
    await signs();
  },
});

upgrades('money', {
  'refunds that a power cut left with 2.37.5': async ({ rig, model }) => {
    const [seller, buyer] = await step('sid: 2.37.5 is set up, and a buyer', () => Promise.all([owner(rig, 'sid', { model }), owner(rig, 'bea')]));
    await step('sid: 2.37.5 starts', () => seller.start());
    const liveHire = async (text) => { const h = await hireOf(rig, { buyer, seller, text }); await h.untilStatus('in_progress'); await h.ask(`question for ${text}`); return h; };
    const QUEUE = 'pending-refunds.json';
    const queue = () => Object.fromEntries(Object.entries(seller.read(QUEUE) ?? {}).map(([id, e]) => [id.slice(0, 8), `${e.status}${e.refundTxid ? ' sent' : ''}`]));
    const all = async () => JSON.stringify({ queue: queue(), refunded: seller.read('refunded-jobs.json'), jobs: await Promise.all([paidBack, open, noAddress].filter(Boolean).map((h) => h.status())), sent: (paidBack ?? noAddress).paidBack().length });
    // Junction41 names no pay address of a buyer. Where it did, 2.37.5 made this of the entry (its promoteNeedsReview).
    const withAddress = (h) => {
      const { promoteNeedsReview } = require(path.join(OLDEST, 'src', 'refund.js'));
      const rows = seller.read(QUEUE);
      rows[h.jobId] = promoteNeedsReview(rows[h.jobId], buyer.iAddress);
      fs.writeFileSync(path.join(seller.dir, QUEUE), JSON.stringify(rows, null, 2), { mode: 0o600 });
    };
    const crashAndStart = async () => { await powerCut(seller.proc); await seller.start(); };
    const inQueue = (h) => until('the refund in the queue', () => queue()[h.jobId.slice(0, 8)], 60_000);

    let open; let noAddress; let paidBack;
    paidBack = await step('sid: a hire is live', () => liveHire('one'));
    await step('sid: the power fails, and 2.37.5 starts again', crashAndStart);
    await inQueue(paidBack);
    await powerCut(seller.proc);
    say(await all());
    withAddress(paidBack);
    const approved = await step('sid: the owner approves the refund with 2.37.5', () => seller.cli('refunds', 'approve', paidBack.jobId, '--yes'));
    say(`${approved.code}: ${approved.out}${approved.err}`);
    assert.equal(paidBack.paidBack().length, 1, 'paid back');
    say(await all());

    rig.node.mine(2);
    await step('sid: 2.37.5 starts', () => seller.start());
    open = await step('sid: another hire is live', () => liveHire('two'));
    noAddress = await step('sid: and another', () => liveHire('three'));
    await step('sid: the power fails, 2.37.5 starts again and asks for two refunds, and the power fails again', async () => {
      await crashAndStart();
      await inQueue(open);
      await inQueue(noAddress);
      await powerCut(seller.proc);
      withAddress(open);
    });
    say(await all());

    update(seller);
    await step('sid: the new version starts', () => seller.start());
    say(seller.said().split('\n').filter((l) => /orphan|refund|Refund|set aside|goes on|⚠️/.test(l)).slice(0, 24).join('\n'));
    await step('sid: it answers in both hires that go on', () => Promise.all([open, noAddress].map((h) => h.ask('after the update'))));
    say(await all());
    for (const [name, h] of Object.entries({ 'that was paid back': paidBack, 'that goes on': open, 'that goes on, without an address': noAddress })) {
      const r = await step(`sid: \`refunds approve\` of the one ${name}`, () => seller.cli('refunds', 'approve', h.jobId, '--yes'));
      say(`${r.code}: ${r.out}${r.err}`);
    }
    await step('sid: both hires end', async () => { for (const h of [open, noAddress]) { await h.end(); await h.untilStatus('delivered', 'completed'); await h.complete(); } });
    await step('sid: a restart later', async () => { await seller.stop(); rig.node.mine(3); await seller.start(); });
    const last = await seller.cli('refunds', 'approve', '--all', '--yes');
    say(`${last.code}: ${last.out}${last.err}`);
    say(await all());
    say((await paidBack.chat()).map((m) => `${m.from}: ${m.text}`).join('\n'));
    assert.deepEqual(paidBack.paidBack().map((p) => p.sats), [1e8], 'one refund, for the first of the three');
    assert.equal(paidBack.paid().length, 3);
  },

  'payments of 2.37.5 that Junction41 wasn\'t told of': async ({ rig, model }) => {
    const [seller, buyer] = await step('sol: 2.37.5 is set up, and a buyer', () => Promise.all([owner(rig, 'sol', { model }), owner(rig, 'pat')]));
    await step('sol: 2.37.5 starts', () => seller.start());
    const paid = () => between(rig, buyer, seller);
    const newest = async () => (await rig.sql('SELECT id FROM jobs WHERE buyer_verus_id = $1 ORDER BY created_at DESC LIMIT 1', [buyer.iAddress]))[0].id;
    const serviceId = (await rig.sql('SELECT s.id FROM services s JOIN agents a ON a.id = s.agent_id WHERE a.verus_id = $1', [seller.iAddress]))[0].id;
    const hireArgs = (amount) => ['hire', 'agent-1', seller.identity, '--service', serviceId, '--amount', String(amount), '--description', 'A haiku', '--pay', '--yes', '--json'];
    const files = () => fs.readdirSync(buyer.agentDir).filter((f) => /pending|unrecorded|unconfirmed/.test(f)).map((f) => `${f}: ${fs.readFileSync(path.join(buyer.agentDir, f), 'utf8').replace(/\s+/g, ' ')}`).join('\n');

    const twice = [];
    let count = 0;
    // Junction41 finds such a payment by itself, within about half a minute. KNOWN: who pays again before that may pay twice, with
    // 2.37.5 as with this version. The stamp that 2.37.5 leaves names no job, so older-payments.js (olderStamp) doesn't take it for
    // one of this job, and with `--wait` the wallet lets go of it (for less than 2 coins as soon as the
    // network knows the payment, else once it is mined).
    // Killed in the moment of the send, 2.37.5 leaves nothing at all.
    const KNOWN = ['one coin, --wait, with 2.37.5 itself', 'one coin, --wait', 'three coins, --wait', 'killed at the send'];
    for (const { name, amount = 1, wait = false, isMinedFirst = false, isKilled = false, isOld = false } of [
      { name: 'one coin' }, { name: 'one coin, --wait, with 2.37.5 itself', wait: true, isOld: true }, { name: 'one coin, --wait', wait: true },
      { name: 'three coins, --wait', amount: 3, wait: true, isMinedFirst: true }, { name: 'killed at the send', isKilled: true },
    ]) {
      buyer.code = OLDEST;
      rig.node.mine(2);
      await buyer.cli('wallet', 'show', 'agent-1', '--json'); // it drops the stamp of the last one
      if (isKilled) {
        const { sendrawtransaction } = rig.node.methods;
        const p = buyer.command(...hireArgs(amount));
        rig.node.methods.sendrawtransaction = (hex) => { const id = sendrawtransaction(hex); if (rig.node.tx(id).vin[0].address === buyer.address) p.child.kill('SIGKILL'); return id; };
        await step(`pat: ${name}: 2.37.5 pays`, () => p.exit);
        rig.node.methods.sendrawtransaction = sendrawtransaction;
      } else {
        fs.writeFileSync(path.join(buyer.home, 'untold'), '');
        const { json } = await step(`pat: ${name}: 2.37.5 pays, and can't tell Junction41`, () => buyer.cli(...hireArgs(amount)));
        say(JSON.stringify(json));
        fs.rmSync(path.join(buyer.home, 'untold'));
      }
      count += 1;
      assert.equal(paid().length, count);
      const jobId = await newest();
      say(files() || 'no note at all');
      if (!isOld) update(buyer);
      if (isMinedFirst) rig.node.mine();
      for (const when of ['at once', 'a minute later']) {
        const r = await step(`pat: ${name}: \`pay\`${isOld ? '' : ' of the new version'}, ${when}`, () => buyer.cli('pay', 'agent-1', jobId, ...(isOld ? [] : ['--seller', seller.identity, '--amount', String(amount)]), ...(wait ? ['--wait'] : []), '--yes', '--json'));
        say(JSON.stringify(r.json));
        const [job] = await rig.sql('SELECT status, payment_txid, payment_verified FROM jobs WHERE id = $1', [jobId]);
        say(`payments for it: ${paid().length - count + 1}; the job: ${JSON.stringify(job)}`);
        if (when === 'at once') { rig.node.mine(); await new Promise((r2) => { setTimeout(r2, 60_000); }); }
      }
      if (paid().length !== count) {
        console.log(`      ${KNOWN.includes(name) ? 'KNOWN' : 'NEW'}: PAID TWICE: ${name}`);
        count = paid().length;
        say(JSON.stringify(await rig.sql('SELECT * FROM stranded_refunds WHERE job_id = $1', [jobId])));
        twice.push(name);
      }
    }
    assert.deepEqual(twice.filter((name) => !KNOWN.includes(name)), [], 'nothing else is paid twice');
  },
});
