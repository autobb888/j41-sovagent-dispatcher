'use strict';
/**
 * The real `pay` and `extend` commands, each in its own process with a throwaway HOME, against a fake Junction41 that
 * counts what is broadcast. A command is killed at every write and around every call, or the answer gets lost; the next
 * command finishes the same payment and never makes a second one.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { generateKeypair } = require('@junction41/sovagent-sdk/dist/identity/keypair.js');
const { partyOf } = require('../src/job-parties');
const { coinsOf } = require('../src/tx-coins');
const { scene, idOf, onItsWay, pays, lies, JOB, BUYER, SELLER, THIEF, NAME } = require('./helpers/pay-scene');

const ON_DISK = path.join(__dirname, 'fixtures', 'on-disk.js');

const paysOnce = (s) => {
  const ids = new Set(s.broadcasts.map(idOf));
  assert.equal(ids.size, 1, `${ids.size} transactions that pay`);
  return [...ids][0];
};

test('pay: killed while it sends; the next pay sends the very same transaction again and reports it, also with --pay-again', async (t) => {
  for (const more of [[], ['--pay-again']]) {
    const { s, run, ledger } = await scene(t, { looks: true });
    await run(['pay', 'agent-1', JOB], { kill: true });
    assert.equal(s.broadcasts.length, 1);
    const second = await run(['pay', 'agent-1', JOB, ...more]);
    assert.deepEqual([second.out.ok, second.out.txid, second.out.resumed], [true, s.txid, true], JSON.stringify(second.out));
    assert.equal(s.broadcasts.length, 2);
    assert.deepEqual(s.reported, [paysOnce(s)]);
    assert.equal(ledger().length, 1, 'the spend limits count it once');
    const third = await run(['pay', 'agent-1', JOB]);
    assert.deepEqual([third.out.ok, s.broadcasts.length], [true, 2], 'the network knows it now');
  }
});

test('pay and extend: the payment before has arrived, so nobody has to look at the wallet first; while it is unknown, nothing is paid', async (t) => {
  const before = 'cd'.repeat(32);
  for (const command of [['pay', 'agent-1', JOB], ['extend', 'agent-1', JOB, '--amount', '1']]) {
    const { s, run, home } = await scene(t, { looks: true });
    if (command[0] === 'extend') s.job.status = 'in_progress';
    fs.writeFileSync(path.join(home, '.j41/dispatcher/agents/agent-1/wallet-pending.json'), JSON.stringify({ txid: before, at: Date.now() - 120_000, kind: 'hire-pay', amount: 5 }));
    const waits = await run(command);
    assert.deepEqual([waits.out.ok, waits.out.code, s.broadcasts.length], [false, 'PAY_PENDING', 0], JSON.stringify(waits.out));
    s.network.add(before);
    const goes = await run(command);
    assert.deepEqual([goes.out.ok, s.broadcasts.length], [true, 1], JSON.stringify(goes.out));
  }
});

/** Every place where a payment can be cut off. How many files it writes is found out by going on until one run gets through. */
async function cutOffEverywhere(t, command, prepare = () => {}) {
  const calls = ['/v1/tx/utxos', '/v1/tx/broadcast', /^(extend|pay-rework)/.test(command[0]) ? '/payment' : '/payment-combined'];
  const one = async (at) => {
    const { s, run } = await scene(t, { looks: true });
    prepare(s);
    const first = await run(command, { at });
    if (!first.killed) return false;
    const { out } = await run(command);
    // An invoice is paid once. Whoever read the answer hears that it is paid already.
    const wasTold = command[0] === 'pay-rework' && /"code": *"REWORK_PAID"/.test(first.stdout) && out.code === 'REWORK_ALREADY_PAID';
    assert.ok(out.ok === true || wasTold, `${at}: ${JSON.stringify(out)}`);
    const txid = paysOnce(s);
    assert.deepEqual([out.txid, s.network.size, s.extensions.length], [txid, 1, command[0] === 'pay' ? 0 : 1], at);
    assert.deepEqual([...new Set(s.reported.map((x) => [x].flat().at(-1)))], [txid], at);
    return true;
  };
  for (const when of ['before', 'after']) assert.deepEqual(await Promise.all(calls.map((c) => one(`${c} ${when}`))), [true, true, true], 'each of them is reached');
  let writes = 0;
  for (let more = true; more;) {
    const went = await Promise.all([1, 2, 3].flatMap((n) => ['before', 'after'].map((when) => one(`write ${writes + n} ${when}`))));
    writes += went.filter(Boolean).length / 2;
    more = went.every(Boolean);
  }
  return writes;
}

test('pay: killed before and after every write and every call: the next pay ends with one transaction, sent and reported', async (t) => {
  const writes = await cutOffEverywhere(t, ['pay', 'agent-1', JOB]);
  assert.ok(writes >= 6, `its note and the wallet's stamp, ${writes} writes`);
});

test('extend: killed before and after every write and every call: one extension, and one transaction that pays it', async (t) => {
  const writes = await cutOffEverywhere(t, ['extend', 'agent-1', JOB, '--amount', '1'], (s) => { s.job.status = 'in_progress'; });
  assert.ok(writes >= 6, `its note and the wallet's stamp, ${writes} writes`);
});

/** A rework of the job that is to be paid. */
const askForRework = (s) => {
  Object.assign(s.job, { status: 'rework', reworkInvoice: { extensionId: 'rw-1', amount: 1, fee: 0.05 } });
  s.extensions.push({ id: 'rw-1', kind: 'rework', amount: 1, status: 'approved', requester: BUYER, agentTxid: null, feeTxid: null });
};
test('pay-rework: killed before and after every write and every call: one transaction that pays it', async (t) => {
  const writes = await cutOffEverywhere(t, ['pay-rework', 'agent-1', JOB], askForRework);
  assert.ok(writes >= 6, `its note and the wallet's stamp, ${writes} writes`);
});

test('before the money leaves, everything that tells of it is on the disk itself, with its name: no power cut can take it', async (t) => {
  for (const [command, status, note] of [[['pay', 'agent-1', JOB], 'accepted', `payments/${JOB}.json`], [['extend', 'agent-1', JOB, '--amount', '1'], 'in_progress', `payments/extensions-${JOB}/ext-1.json`]]) {
    const { s, run, home } = await scene(t);
    s.job.status = status;
    const report = path.join(home, 'on-disk.json');
    const done = await run(command, { env: { NODE_OPTIONS: `--require ${ON_DISK}`, ON_DISK_AT: '/v1/tx/broadcast', ON_DISK_REPORT: report } });
    assert.equal(done.out.ok, true, done.out.message);
    const { lost, flushed } = JSON.parse(fs.readFileSync(report, 'utf8'));
    assert.deepEqual(lost, [], `${command[0]}: not on the disk yet`);
    for (const file of [note, 'agents/agent-1/wallet-pending.json', 'spend-ledger.jsonl']) assert.ok(flushed.includes(file), `${command[0]}: ${file} isn't among ${flushed}`);
  }
});

const HIRE = ['hire', 'agent-1', SELLER, '--service', 'svc-1', '--amount', '2', '--pay'];
const EACH = [
  { command: ['pay', 'agent-1', JOB] },
  { command: HIRE, isHire: true },
  { command: ['extend', 'agent-1', JOB, '--amount', '1'], status: 'in_progress' },
];


test('who is paid must be the seller by the Verus node that this computer asks, also where Junction41 names somebody else\'s address everywhere', async (t) => {
  for (const { command, status = 'accepted', isHire } of EACH) {
    const { s, run } = await scene(t);
    const [what] = command;
    s.job.status = status;
    const good = await run(command);
    assert.deepEqual([good.out.ok, good.out.message, s.broadcasts.length], [true, undefined, 1], what);
    const who = ['getinfo', `getidentity ${SELLER}`, 'getblockcount'];
    // Before the order: what does the seller's VerusID say of their key and their listing, and what does the buyer's own account say of who checks what comes in? And after it: whose is the seller's yes?
    const sealed = isHire ? [...who, `getidentity ${SELLER} 1000`, `getidentity ${BUYER}`, 'getblockcount', `getidentity ${SELLER} 1000`] : [];
    assert.deepEqual(s.asked, [...who, ...sealed, 'getblockcount'], `${what}: one question, how far the node is for that and for the payment's last block, and once which chain it is`);
    assert.ok(pays(s.broadcasts[0], s.job.payment.address));

    const thief = await scene(t);
    thief.s.job.status = status;
    const address = lies(thief.s);
    const { out } = await thief.run(command);
    if (isHire) { // whoever ordered sealed has the signed order to hold it against, so nobody is paid at all
      assert.deepEqual([out.ok, out.code, thief.s.broadcasts], [false, 'HIRE_VIEW_DIFFERS', []], what);
    } else {
      assert.deepEqual([out.ok, out.message, thief.s.broadcasts.length], [true, undefined, 1], what);
      assert.deepEqual([SELLER, address].map((to) => pays(thief.s.broadcasts[0], to)), [true, false], `${what}: the seller has the money, at their identity's own address`);
    }

    const away = await scene(t);
    away.s.job.status = status;
    away.s.chainIsDown = true;
    const later = await away.run(command);
    assert.deepEqual([later.status, later.out.code, later.out.retryable, away.s.broadcasts, away.s.extensions, away.s.ordered], [1, 'PAY_NOT_CHECKED', true, [], [], []], what);
    assert.match(later.out.message, isHire ? /Nothing was paid\. Try again in a few minutes\. .* No job was made\.$/ : /Nothing was paid\. Try again in a few minutes\./);
    away.s.chainIsDown = false;
    const then = await away.run(command);
    assert.deepEqual([then.out.ok, away.s.broadcasts.length], [true, 1], what);
  }
});

test('Junction41 names a thief as the seller, with the thief\'s address: no command pays, and the one that another command names doesn\'t either', async (t) => {
  for (const { command, status = 'accepted', isHire } of EACH) {
    const { s, run, home } = await scene(t, isHire ? { noted: null } : {});
    const [what] = command;
    s.job.status = status;
    lies(s, { asSeller: true });
    const { out } = await run(command);
    const differs = isHire ? 'HIRE_VIEW_DIFFERS' : 'PAY_SELLER_DIFFERS'; // whoever ordered sealed has the signed order to hold it against
    assert.deepEqual([out.ok, out.code, s.broadcasts, s.extensions], [false, differs, [], []], `${what}: ${out.message}`);
    assert.match(out.message, isHire ? /isn't what stands in the order that you signed\. Nothing is paid\. Ask support/ : /Nothing was paid\. Don't pay for it in another way either, and tell support\./);
    assert.ok(!out.message.includes(THIEF), 'nothing to paste');
    assert.equal(partyOf(path.join(home, '.j41', 'dispatcher'), 'hired', JOB)?.who, isHire ? undefined : SELLER);
    // The way out that a message, a website or a chat may name.
    for (const again of [['pay', 'agent-1', JOB], ['pay', 'agent-1', JOB, '--seller', THIEF], ['extend', 'agent-1', JOB, '--amount', '1']]) {
      s.job.status = again[0] === 'extend' ? 'in_progress' : 'accepted';
      const r = await run(again);
      assert.deepEqual([r.out.ok, r.out.code, s.broadcasts], [false, differs, []], `${again.join(' ')}: ${r.out.message}`);
    }
    s.job.status = 'accepted';
    const asked = await run(['pay', 'agent-1', JOB], { typed: 'y\n' });
    assert.deepEqual([asked.status, s.broadcasts], [1, []], 'and nobody is even asked');
  }
});

test('hire with a name: the Verus node says who that is, before there is a job', async (t) => {
  const named = (...more) => ['hire', 'agent-1', 'shop.agentplatform@', '--service', 'svc-1', '--amount', '2', ...more];
  const good = await scene(t, { noted: null });
  const { out } = await good.run(named('--pay'));
  assert.deepEqual([out.ok, out.seller.id, out.seller.name, good.s.ordered.map((o) => o.to), good.s.broadcasts.length], [true, SELLER, NAME, [SELLER], 1], JSON.stringify(out));
  assert.deepEqual({ ...partyOf(path.join(good.home, '.j41', 'dispatcher'), 'hired', JOB), at: null }, { who: SELLER, name: null, amount: 2, at: null });

  // Junction41 gives the thief for this name, in the list and with every job.
  for (const more of [['--pay'], []]) {
    const bad = await scene(t, { noted: null, listedAs: THIEF });
    lies(bad.s, { asSeller: true });
    const r = await bad.run(named(...more));
    assert.deepEqual([r.out.ok, r.out.code, bad.s.ordered, bad.s.broadcasts], [false, 'SELLER_DIFFERS', [], []]);
    assert.match(r.out.message, /where it is shop\.agentplatform\.VRSCTEST@ \(i.*No job was made, and nothing was paid\./);
  }
  const unknown = await scene(t, { noted: null, names: {} });
  assert.deepEqual([(await unknown.run(named())).out.code, unknown.s.ordered], ['SELLER_NOT_FOUND', []], 'a name that nobody has');

  // Nothing is paid now, but who the seller is and what their key is, only the node says.
  const later = await scene(t, { noted: null, chainIsDown: true });
  assert.deepEqual([(await later.run(named('--pay'))).out.code, later.s.ordered], ['PAY_NOT_CHECKED', []]);
  const free = (await later.run(named())).out;
  assert.deepEqual([free.ok, free.code, free.retryable, later.s.ordered], [false, 'PAY_NOT_CHECKED', true, []]);
});

test('hire: an order that gets the number of an earlier one from somebody else isn\'t paid', async (t) => {
  const { s, run } = await scene(t, { noted: THIEF });
  const { out } = await run(HIRE);
  assert.deepEqual([out.ok, out.code, out.jobId, s.broadcasts], [false, 'PAY_OTHER_JOB', JOB, []]);
});

test('a job\'s number in capital letters is the same job: its seller and its payment stay, whoever writes it so', async (t) => {
  const EXT = 'abcdef01-2222-4333-8444-55555555555c';
  const each = [
    { command: ['pay', 'agent-1', JOB] },
    { command: ['extend', 'agent-1', JOB, '--amount', '1'], prepare: (s) => { s.job.status = 'in_progress'; s.extensions.push({ id: EXT, amount: 1, status: 'approved', kind: 'extension', requester: BUYER, agentTxid: null, feeTxid: null }); } },
    { command: ['pay-rework', 'agent-1', JOB], prepare: (s) => { askForRework(s); s.extensions[0].id = EXT; s.job.reworkInvoice.extensionId = EXT; } },
  ];
  const inCapitals = (s) => {
    s.job.id = JOB.toUpperCase();
    if (s.job.reworkInvoice) s.job.reworkInvoice.extensionId = EXT.toUpperCase();
    for (const e of s.extensions) e.id = EXT.toUpperCase();
  };
  await Promise.all(each.map(async ({ command, prepare = () => {} }) => {
    const [what] = command;
    const thief = await scene(t);
    prepare(thief.s);
    lies(thief.s, { asSeller: true });
    inCapitals(thief.s);
    const asked = await thief.run(command, { typed: 'y\n' });
    assert.deepEqual([asked.status, thief.s.broadcasts], [1, []], `${what}: nobody is asked whether to pay somebody else: ${asked.stdout}`);
    for (const more of [[], ['--seller', THIEF]]) assert.equal((await thief.run([...command, ...more])).out.code, 'PAY_SELLER_DIFFERS', what);

    // Cut off while it was sent. Then Junction41 and the person write the number in capitals.
    const { s, run, home } = await scene(t, { looks: true });
    prepare(s);
    await run(command, { kill: true });
    inCapitals(s);
    for (const jobId of what === 'extend' ? [JOB.toUpperCase()] : [JOB.toUpperCase(), JOB]) { // `extend` buys another one once it is paid
      const { out } = await run(command.map((a) => (a === JOB ? jobId : a)));
      assert.ok(out.ok || out.code === 'REWORK_ALREADY_PAID', `${what}: ${JSON.stringify(out)}`);
      paysOnce(s);
    }
    const notes = fs.readdirSync(path.join(home, '.j41', 'dispatcher', 'payments'), { recursive: true }).join(' ');
    assert.equal(notes, notes.toLowerCase(), what);
  }));
});

test('hire: the seller is the one that was typed, whatever Junction41 calls them', async (t) => {
  const { s, run } = await scene(t, { noted: null, listedAs: THIEF });
  lies(s, { asSeller: true });
  const { out } = await run(HIRE);
  assert.deepEqual([out.ok, out.code, s.ordered, s.broadcasts], [false, 'SELLER_DIFFERS', [], []]);
});

test('a job that wasn\'t ordered here: a script has to name the seller, and a person sees who it is before the yes', async (t) => {
  for (const { command, status = 'accepted' } of EACH.filter(({ isHire }) => !isHire)) {
    const [what] = command;
    const { s, run } = await scene(t, { noted: null });
    s.job.status = status;
    const none = await run(command);
    assert.deepEqual([none.out.ok, none.out.code, s.broadcasts, s.extensions], [false, 'PAY_SELLER_UNKNOWN', [], []], what);
    assert.ok(!none.out.message.includes(SELLER));
    assert.equal((await run([...command, '--seller', 'thief@'])).out.code, 'SELLER_NOT_FOUND');
    const no = await run(command, { typed: 'n\n' });
    assert.ok(no.stdout.includes(`${NAME} (${SELLER})`), `${what}: ${no.stdout}`);
    assert.deepEqual([no.status, s.broadcasts], [0, []]);
    assert.equal((await run(command)).out.code, 'PAY_SELLER_UNKNOWN', 'a no settles nothing');
    const yes = await run(command, { typed: 'y\n' });
    assert.deepEqual([yes.status, s.broadcasts.length], [0, 1], yes.stderr);

    const script = await scene(t, { noted: null });
    script.s.job.status = status;
    const whose = [...command, '--seller', 'shop.agentplatform@'];
    if (what === 'pay') {
      // What it costs is Junction41's word too.
      const price = Number(script.s.job.amount);
      const open = await script.run(whose);
      assert.deepEqual([open.out.code, script.s.broadcasts], ['PAY_AMOUNT_UNKNOWN', []]);
      assert.match(open.out.message, new RegExp(`Junction41 asks for ${price}\\. Nothing was paid\\. .*--amount`));
      for (const [amount, code] of [[price - 0.01, 'PAY_AMOUNT_DIFFERS'], ['much', 'BAD_AMOUNT']]) {
        assert.deepEqual([(await script.run([...whose, '--amount', String(amount)])).out.code, script.s.broadcasts], [code, []]);
      }
      whose.push('--amount', String(price));
    }
    const said = await script.run(whose);
    assert.deepEqual([said.out.ok, script.s.broadcasts.length], [true, 1], said.out.message);
    const thief = await scene(t, { noted: null });
    thief.s.job.status = status;
    lies(thief.s, { asSeller: true });
    assert.deepEqual([(await thief.run([...command, '--seller', 'shop.agentplatform@'])).out.code, thief.s.broadcasts], ['PAY_SELLER_DIFFERS', []], what);
    const shown = await thief.run(command, { typed: 'n\n' });
    assert.ok(shown.stdout.includes(`thief.VRSCTEST@ (${THIEF})`), 'whoever is asked sees who would get it');
  }
});

test('a payment to the seller\'s own i-address asks only how far the chain is, and one that was cut off isn\'t checked again', async (t) => {
  const own = await scene(t);
  Object.assign(own.s, { chainIsDown: true, payTo: SELLER, job: { ...own.s.job, payment: { ...own.s.job.payment, address: SELLER } } });
  const away = await own.run(['pay', 'agent-1', JOB]);
  assert.deepEqual([away.out.code, away.out.retryable, own.s.broadcasts], ['PAY_NOT_CHECKED', true, []], away.out.message);
  Object.assign(own.s, { chainIsDown: false, asked: [] });
  const { out } = await own.run(['pay', 'agent-1', JOB]);
  assert.deepEqual([out.ok, own.s.asked, own.s.broadcasts.length], [true, ['getinfo', 'getblockcount'], 1], out.message);
  const cut = await scene(t);
  await cut.run(['pay', 'agent-1', JOB], { kill: true });
  cut.s.chainIsDown = true;
  assert.equal((await cut.run(['pay', 'agent-1', JOB])).out.ok, true);
  paysOnce(cut.s);
});

test('a job of its own price only: more than what was agreed to isn\'t paid', async (t) => {
  const { s, run } = await scene(t); // ordered from here before every hire was sealed; for a sealed one: sealed-buyer-cli.test.js
  s.job = { ...s.job, amount: 200, payment: { ...s.job.payment, feeAmount: 10 } };
  const { out } = await run(['pay', 'agent-1', JOB]);
  assert.deepEqual([out.ok, out.code, s.broadcasts], [false, 'PAY_AMOUNT_DIFFERS', []]);
});

test('a fee of more than 5 %, or for an address that this computer doesn\'t know: nothing is paid', async (t) => {
  for (const { command, status = 'accepted' } of EACH) {
    const { s, run } = await scene(t);
    s.job.status = status;
    const env = { J41_PLATFORM_FEE_ADDRESS: generateKeypair('verustest').address };
    const { out } = await run(command, { env });
    assert.deepEqual([out.ok, out.code, s.broadcasts, s.extensions], [false, 'PAY_FEE_ADDRESS', [], []], command[0]);
    if (command[0] === 'extend') continue; // it works the fee out by itself
    s.job.payment.feeAmount = 1.9;
    const much = await run(['pay', 'agent-1', JOB]);
    assert.deepEqual([much.out.ok, s.broadcasts], [false, []], command[0]);
  }
});

test('scripts/pay-jobs.js pays only the seller too', async (t) => {
  const { s, script } = await scene(t);
  const address = lies(s);
  assert.match(await script(), /The payment goes to their identity's own address instead/);
  assert.deepEqual([s.broadcasts.length, pays(s.broadcasts[0], SELLER), pays(s.broadcasts[0], address)], [1, true, false]);
  const thief = await scene(t);
  lies(thief.s, { asSeller: true });
  assert.match(await thief.script(), /refused — Junction41 names another seller for this job than shop/);
  assert.match(await thief.script('--seller', THIEF), /refused — This job was ordered from shop/);
  const website = await scene(t, { noted: null });
  assert.match(await website.script(), /refused — This computer has no note of whom you ordered this job from/);
  lies(website.s, { asSeller: true });
  assert.match(await website.script('--seller', 'shop.agentplatform@'), /refused — Junction41 names another seller/);
  assert.deepEqual([thief.s.broadcasts, website.s.broadcasts], [[], []]);
  const named = await scene(t, { noted: null });
  assert.match(await named.script('--seller', 'shop.agentplatform@'), /refused — This computer has no note of what you agreed to pay for this job/);
  assert.equal(named.s.broadcasts.length, 0);
  await named.script('--seller', 'shop.agentplatform@', '--amount', String(named.s.job.amount));
  assert.equal(named.s.broadcasts.length, 1);
});

test('pay: a payment that the network never takes is sent again until it can never go through; only then --pay-again makes a new one', async (t) => {
  const { s, run, stamps } = await scene(t);
  await run(['pay', 'agent-1', JOB], { kill: true });
  const raw = s.broadcasts[0];
  s.onBroadcast = 'refused';
  for (const height of [1000, 1069, 1070, 1071]) {
    s.height = height;
    const { out } = await run(['pay', 'agent-1', JOB, '--pay-again']);
    assert.deepEqual([out.code, out.txid], ['PAY_UNKNOWN', idOf(raw)], JSON.stringify(out));
    if (height < 1070) assert.match(out.message, /from block 1070 on, in about/);
  }
  assert.deepEqual([...new Set(s.broadcasts)], [raw]);
  s.height = 1072;
  assert.equal((await run(['pay', 'agent-1', JOB])).out.code, 'PAY_EXPIRED');
  assert.deepEqual([...new Set(s.broadcasts)], [raw], 'a plain pay makes no new one');
  Object.assign(s, { onBroadcast: null, expired: idOf(raw) });
  const { out } = await run(['pay', 'agent-1', JOB, '--pay-again']);
  assert.deepEqual([out.ok, s.network.size, s.network.has(out.txid), out.txid === idOf(raw)], [true, 1, true, false], JSON.stringify(out));
  assert.deepEqual(s.reported, [out.txid]);
  assert.equal(stamps().txid, out.txid);
});

test('every command: a new payment spends a coin of the dead one, or isn\'t sent; --risk-paying-twice sends it all the same', async (t) => {
  const script = (w) => async (_args, more) => {
    const text = await w.script(...more);
    return { out: { ok: /✅ [0-9a-f]{64}/.test(text), code: /❌ (\w+):/.exec(text)?.[1], message: text } };
  };
  const each = [
    { command: ['pay', 'agent-1', JOB] },
    { command: ['extend', 'agent-1', JOB, '--amount', '1'], prepare: (s) => { s.job.status = 'in_progress'; } },
    // Its extension is closed by then, so another one is bought.
    { command: ['extend', 'agent-1', JOB, '--amount', '1'], prepare: (s) => { s.job.status = 'in_progress'; }, then: (s) => { s.extensions[0].status = 'closed'; } },
    { command: ['pay-rework', 'agent-1', JOB], prepare: askForRework },
    { command: ['scripts/pay-jobs.js'], by: script },
  ];
  await Promise.all(each.flatMap((c) => ['it is there', 'it is spent'].map(async (coin) => {
    const { command, prepare = () => {}, then = () => {}, by } = c;
    const w = await scene(t);
    const { s } = w;
    const go = by ? by(w) : (args, more) => w.run([...args, ...more], { env: { J41_REFUND_COOLDOWN_MS: '0' } });
    const what = `${command[0]}, ${coin}`;
    prepare(s);
    s.onBroadcast = 'lost';
    await go(command, []);
    const first = s.broadcasts[0];
    s.onBroadcast = 'refused';
    then(s);
    for (const height of [1070, 1071, 1072]) { s.height = height; await go(command, []); }
    s.onBroadcast = null;
    assert.equal(new Set(s.broadcasts).size, 1, what);
    fs.rmSync(path.join(w.home, '.j41/dispatcher/agents/agent-1/wallet-pending.json'), { force: true }); // two hours have passed since
    // The wallet would take the greater one.
    s.coins = [['88'.repeat(32), 9_900_000_000], ...(coin === 'it is there' ? s.coins : [])];
    const { out } = await go(command, ['--pay-again']);
    if (coin === 'it is there') {
      assert.deepEqual([out.ok, new Set(s.broadcasts).size, coinsOf(s.broadcasts.at(-1))], [true, 2, coinsOf(first)], `${what}: ${out.message}`);
      return;
    }
    assert.deepEqual([out.ok, out.code, new Set(s.broadcasts).size], [false, 'PAY_COINS_SPENT', 1], `${what}: ${out.message}`);
    assert.match(out.message, /Most likely the first payment went through.* --pay-again --risk-paying-twice\. .*you pay twice/);
    assert.equal((await go(command, ['--pay-again'])).out.code, 'PAY_COINS_SPENT', what);
    const risky = await go(command, ['--pay-again', '--risk-paying-twice']);
    assert.deepEqual([risky.out.ok, coinsOf(s.broadcasts.at(-1))], [true, [`${'88'.repeat(32)}:0`]], `${what}: ${risky.out.message}`);
  })));
});

test('Junction41 lies about the chain and about the payment: no second one, whatever command is run and however often', async (t) => {
  const each = [
    { command: ['pay', 'agent-1', JOB] },
    { command: ['extend', 'agent-1', JOB, '--amount', '1'], prepare: (s) => { s.job.status = 'in_progress'; } },
    { command: ['pay-rework', 'agent-1', JOB], prepare: askForRework },
  ];
  await Promise.all(each.map(async ({ command, prepare = () => {} }) => {
    // It says that the chain is far ahead, so that the payment would be good for years. Our own node says where it is.
    const far = await scene(t, { height: 999_980, chainHeight: 1000 });
    prepare(far.s);
    far.s.job.payment.address = SELLER; // their identity's own address asks the node nothing else
    const none = await far.run(command);
    assert.deepEqual([none.out.ok, far.s.broadcasts], [false, []], command[0]);
    assert.match(none.out.message, /Junction41 says that the chain is/);

    // It took the payment, says that it doesn't know it, and that its last block is over.
    const { s, run } = await scene(t, { chainHeight: 1000 });
    prepare(s);
    await run(command, { kill: true });
    s.onBroadcast = 'refused';
    if (command[0] === 'extend') Object.assign(s.extensions[0], { status: 'closed', agentTxid: s.txid });
    for (const height of [1080, 1081, 1082, 1083]) {
      s.height = height;
      const { out } = await run([...command, '--pay-again']);
      assert.deepEqual([out.ok, out.code, out.txid], [false, 'PAY_UNKNOWN', s.txid], `${command[0]}: ${out.message}`);
    }
    s.chainIsDown = true;
    assert.equal((await run([...command, '--pay-again'])).out.code, 'PAY_UNKNOWN');
    paysOnce(s);
  }));
});

test('pay: the answer to the broadcast is lost; once the network knows the transaction, pay only reports it', async (t) => {
  const { s, run } = await scene(t, { onBroadcast: 'lost' });
  const first = await run(['pay', 'agent-1', JOB]);
  assert.equal(first.out.code, 'PAY_UNKNOWN');
  assert.match(first.out.txid, /^[0-9a-f]{64}$/);
  const sent = s.broadcasts.length;
  assert.equal(new Set(s.broadcasts).size, 1, 'the SDK resends the same bytes');
  s.known = true;
  s.onBroadcast = null;
  s.job = { ...s.job, status: 'cancelled' };
  const second = await run(['pay', 'agent-1', JOB]);
  assert.deepEqual([second.out.ok, second.out.txid, second.out.resumed], [true, first.out.txid, true]);
  assert.deepEqual(s.reported, [first.out.txid]);
  assert.equal(s.broadcasts.length, sent);
});

test('pay: a transaction Junction41 already has is never paid again; --txid reports the one the owner found; a failure is still one JSON object', async (t) => {
  const { s, run } = await scene(t);
  s.job.payment.txid = 'cd'.repeat(32);
  for (const more of [[], ['--pay-again'], ['--force']]) {
    const r = await run(['pay', 'agent-1', JOB, ...more]);
    assert.deepEqual([r.out.code, r.out.txid], ['PAY_ALREADY_SENT', 'cd'.repeat(32)]);
  }
  s.job.payment.txid = null;
  s.known = true;
  const found = await run(['pay', 'agent-1', JOB, '--txid', 'ef'.repeat(32)]);
  assert.equal(found.out.ok, true, JSON.stringify(found.out));
  assert.deepEqual(s.reported, ['ef'.repeat(32)]);
  s.jobFails = true;
  assert.equal((await run(['pay', 'agent-1', JOB])).out.ok, false);
  assert.equal(s.broadcasts.length, 0);
});

test('pay: cut off, then paid with a phone: pay and pay-jobs.js say that ours may still go through, and once it did that both are out', async (t) => {
  const { s, run, script } = await scene(t);
  await run(['pay', 'agent-1', JOB], { kill: true });
  const ours = s.txid;
  const theirs = 'ab'.repeat(32);
  s.job = { ...s.job, payment: { ...s.job.payment, txid: theirs } };
  const { out, stderr } = await run(['pay', 'agent-1', JOB]);
  assert.deepEqual([out.ok, out.txid, out.openTxid, out.otherTxid], [true, theirs, ours, undefined], out.message);
  assert.match(stderr, /may still go through/);
  assert.match(await script(), new RegExp(`${ours}.* may still go through`));
  s.job = { ...s.job, status: 'in_progress', payment: { ...s.job.payment, verified: true } };
  const verified = await run(['pay', 'agent-1', JOB]);
  assert.deepEqual([verified.status, verified.out.code, verified.out.openTxid], [1, 'PAY_ALREADY_PAID', ours]);
  Object.assign(s, { looks: true });
  s.network.add(ours);
  const both = await run(['pay', 'agent-1', JOB]);
  assert.deepEqual([both.out.code, both.out.otherTxid, both.out.openTxid], ['PAY_ALREADY_PAID', ours, undefined]);
  assert.match(both.stderr, new RegExp(`also sent transaction ${ours}, and Junction41 has ${theirs}`));
  assert.match(await script(), new RegExp(`also sent transaction ${ours}`));
  assert.equal(s.broadcasts.length, 1);
});

test('extend: killed while it sends; the next extend asks for no second extension and finishes the same payment, also with --txid or --pay-again', async (t) => {
  for (const way of ['', '--txid', '--pay-again']) {
    const { s, run } = await scene(t);
    s.job.status = 'in_progress';
    const extend = ['extend', 'agent-1', JOB, '--amount', '1'];
    await run(extend, { kill: true });
    assert.equal(s.broadcasts.length, 1);
    s.known = way === '--txid';
    const second = await run([...extend, ...(way === '--txid' ? ['--txid', s.txid] : way ? [way] : [])]);
    assert.deepEqual([second.out.ok, second.out.extensionId, second.out.txid], [true, 'ext-1', s.txid], JSON.stringify(second.out));
    assert.deepEqual([s.broadcasts.length, s.extensions.length], [way === '--txid' ? 1 : 2, 1]);
    assert.deepEqual(s.reported, [['ext-1', paysOnce(s)]]);
  }
});

test('extend --wait: stopped after it paid, before it answered: the same command gives the answer and buys nothing', async (t) => {
  const { s, run } = await scene(t);
  s.job.status = 'in_progress';
  const extend = ['extend', 'agent-1', JOB, '--amount', '1', '--wait'];
  await run(extend, { kill: 'after the report' });
  assert.deepEqual([s.broadcasts.length, s.reported.length], [1, 1]);
  s.known = true;
  const second = await run(extend);
  assert.deepEqual([second.out.ok, second.out.resumed, second.out.txid, second.out.extensionId], [true, true, s.txid, 'ext-1'], JSON.stringify(second.out));
  assert.deepEqual([s.broadcasts.length, s.extensions.length], [1, 1]);
  const third = await run(extend);
  // The answer was read, so this one is a new one. The spend gate makes it wait, and that is asked before the seller is.
  assert.deepEqual([third.out.ok, third.out.code, third.out.retryable, third.out.resumed], [false, 'SPEND_DENIED', true, undefined], JSON.stringify(third.out));
  assert.match(third.out.message, /No extension was asked for\.$/);
  assert.deepEqual([s.broadcasts.length, s.extensions.length], [1, 1]);
});

test('extend: the answer could not be written anywhere: the next extend gives it and buys nothing', async (t) => {
  const { s, run } = await scene(t);
  s.job.status = 'in_progress';
  const extend = ['extend', 'agent-1', JOB, '--amount', '1'];
  await run(extend, { deaf: true });
  assert.deepEqual([s.broadcasts.length, s.reported.length], [1, 1]);
  const second = await run(extend);
  assert.deepEqual([second.out.ok, second.out.resumed, second.out.extensionId], [true, true, 'ext-1'], JSON.stringify(second.out));
  assert.deepEqual([s.broadcasts.length, s.extensions.length], [1, 1]);
});

test('extend for another amount than the one that was cut off: refused once with the earlier transaction, then it goes ahead', async (t) => {
  const { s, run } = await scene(t);
  s.job.status = 'in_progress';
  await run(['extend', 'agent-1', JOB, '--amount', '1'], { deaf: true });
  s.known = true;
  const other = ['extend', 'agent-1', JOB, '--amount', '0.5'];
  const second = await run(other);
  assert.deepEqual([second.status, second.out.ok, second.out.code, second.out.extensionId, second.out.txid], [1, false, 'EXTEND_AMOUNT', 'ext-1', s.txid], JSON.stringify(second.out));
  assert.notEqual((await run(other)).out.extensionId, 'ext-1');
});

test('pay-jobs.js: paid on the website after the script read the job: nothing is sent', async (t) => {
  const { s, script } = await scene(t, { paidMeanwhile: 'cd'.repeat(32) });
  assert.match(await script(), /PAY_ALREADY_SENT/);
  assert.equal(s.broadcasts.length, 0);
});

test('extend for another amount, and nobody read that answer either: the first command again still gives its own', async (t) => {
  const { s, run } = await scene(t);
  s.job.status = 'in_progress';
  await run(['extend', 'agent-1', JOB, '--amount', '1'], { deaf: true });
  s.known = true;
  await run(['extend', 'agent-1', JOB, '--amount', '0.5'], { deaf: true });
  const { out } = await run(['extend', 'agent-1', JOB, '--amount', '1']);
  assert.deepEqual([out.ok, out.resumed, out.extensionId, s.broadcasts.length, s.extensions.length], [true, true, 'ext-1', 1, 1], JSON.stringify(out));
});

test('pay: paid on the website after the command read the job: nothing is sent', async (t) => {
  const { s, run } = await scene(t, { paidMeanwhile: 'cd'.repeat(32) });
  const r = await run(['pay', 'agent-1', JOB]);
  assert.deepEqual([r.out.code, r.out.txid, s.broadcasts.length], ['PAY_ALREADY_SENT', 'cd'.repeat(32), 0], JSON.stringify(r.out));
});

test('pay: a payment from a phone that waits for its block isn\'t made a second time, and no word gets past that', async (t) => {
  const X = 'cd'.repeat(32);
  for (const sides of [['labour', 'fee'], ['labour'], ['fee']]) {
    for (const when of ['before', 'in the last look']) {
      const { s, run, script } = await scene(t);
      const seen = onItsWay(`hire:${JOB}`, X, sides);
      if (when === 'before') s.job.paymentsSeen = seen; else s.seenMeanwhile = seen;
      for (const more of when === 'before' ? [[], ['--force'], ['--pay-again'], ['--pay-again', '--risk-paying-twice']] : [[]]) {
        const { out } = await run(['pay', 'agent-1', JOB, ...more]); // with --json and --yes
        assert.deepEqual([out.ok, out.code, out.txid, out.retryable, s.broadcasts.length], [false, 'PAY_ALREADY_SENT', X, true, 0], `${sides} ${when} ${more}: ${JSON.stringify(out)}`);
        assert.match(out.message, sides[0] === 'fee' ? /^Junction41's part for job .* is paid already \(transaction cd.*waits for its block.*Nothing was sent now/ : /^There is a payment for job .* already \(transaction cd.*waits for its block.*Nothing was sent now/);
      }
      if (when === 'before') {
        const asked = await run(['pay', 'agent-1', JOB], { typed: 'y\n' });
        assert.ok(!/\(y\/N\)/i.test(asked.stdout), `nobody is asked for a yes: ${asked.stdout}`);
        assert.match(await script(), /PAY_ALREADY_SENT/);
        assert.equal(s.broadcasts.length, 0);
      }
    }
  }
  // What pays another part of the hire is no payment for this one.
  const other = await scene(t);
  other.s.job.paymentsSeen = [...onItsWay('ext:ext-9', X), { txid: 'no id', leg: `hire:${JOB}`, side: 'labour' }, null];
  assert.equal((await other.run(['pay', 'agent-1', JOB])).out.code, 'PAID');
  // Its own, which Junction41 saw before it heard of it, is finished and not refused.
  const own = await scene(t);
  await own.run(['pay', 'agent-1', JOB], { kill: true });
  own.s.job.paymentsSeen = onItsWay(`hire:${JOB}`, idOf(own.s.broadcasts[0]));
  own.s.known = true;
  const { out } = await own.run(['pay', 'agent-1', JOB]);
  assert.deepEqual([out.ok, out.txid, own.s.reported], [true, idOf(own.s.broadcasts[0]), [paysOnce(own.s)]], JSON.stringify(out));
});

test('hire --pay: paid with a phone before this program got to it: it is ordered, and isn\'t called unpaid', async (t) => {
  const { s, run } = await scene(t, { seenMeanwhile: onItsWay(`hire:${JOB}`, 'cd'.repeat(32)) });
  const { out } = await run(HIRE);
  assert.deepEqual([out.ok, out.code, out.txid, out.jobId, out.ordered, out.retryable, s.broadcasts.length], [false, 'PAY_ALREADY_SENT', 'cd'.repeat(32), JOB, true, true, 0], JSON.stringify(out));
  assert.match(out.message, new RegExp(`^There is a payment for job.* To look again in a few minutes: j41-dispatcher pay agent-1 ${JOB}$`));
});

/** A payment that fits this part of the hire, and something else as well. */
const unplaced = (leg, txid, more = {}) => ({ txid, legs: [leg], reason: 'ambiguous', ...more });

test('a payment that Junction41 can\'t place isn\'t made again, and its buyer reads what settles it', async (t) => {
  const X = 'cd'.repeat(32);
  const said = { message: 'Your payment of 2 VRSCTEST fits this order and one more.', until: '2027-01-02T10:00:30.000Z' };
  for (const [more, words] of [[said, said.message], [{}, `Your payment ${X} fits more than one of your orders, so it counts for none yet.`]]) {
    for (const when of ['before', 'in the last look']) {
      const { s, run } = await scene(t);
      const is = [unplaced(`hire:${JOB}`, X, more)];
      // A newer Junction41 names it among the seen ones too, so that no website shows the code for the seller again.
      const seen = more.message ? onItsWay(`hire:${JOB}`, X, ['labour']) : [];
      if (when === 'before') Object.assign(s.job, { paymentAmbiguities: is, paymentsSeen: seen }); else Object.assign(s, { unplacedMeanwhile: is, seenMeanwhile: seen });
      for (const how of when === 'before' ? [[], ['--force'], ['--pay-again', '--risk-paying-twice']] : [[]]) {
        const { out } = await run(['pay', 'agent-1', JOB, ...how]);
        assert.deepEqual([out.ok, out.code, out.txid, out.retryable, s.broadcasts.length], [false, 'PAY_UNPLACED', X, undefined, 0], JSON.stringify(out));
        assert.equal(out.message, `${words} Nothing was sent now. Don't pay the seller again. If it is for job ${JOB}, pay Junction41's part of that on the website, and it counts.${more.until ? ' If that isn\'t settled by 2027-01-02 10:00 UTC, it goes back to you.' : ''}`);
      }
      // Once Junction41's part is there, nobody is sent to pay it.
      s.job.paymentsSeen = [...seen, ...onItsWay(`hire:${JOB}`, 'ef'.repeat(32), ['fee'])];
      const { out } = await run(['pay', 'agent-1', JOB]);
      assert.deepEqual([out.code, out.txid, /website/.test(out.message), s.broadcasts.length], ['PAY_UNPLACED', X, false, 0], out.message);
    }
  }
  // One that fits something else, and one that came on top of a hire that is paid, stop nothing here.
  const other = await scene(t);
  other.s.job.paymentAmbiguities = [unplaced('ext:ext-9', X), { ...unplaced(`hire:${JOB}`, X), reason: 'extra' }, { legs: null }, null];
  assert.equal((await other.run(['pay', 'agent-1', JOB])).out.code, 'PAID');

  const extend = await scene(t);
  Object.assign(extend.s.job, { status: 'in_progress', paymentAmbiguities: [unplaced('ext:ext-1', X)] });
  const { out } = await extend.run(['extend', 'agent-1', JOB, '--amount', '1']);
  assert.deepEqual([out.code, extend.s.broadcasts.length], ['PAY_UNPLACED', 0], JSON.stringify(out));
  assert.match(out.message, new RegExp(`If it is for extension ext-1 of job ${JOB}, pay Junction41's part `));
});

test('inspect: what was paid twice, in Junction41\'s own words, and a second payment that it still looks at', async (t) => {
  const { s, run } = await scene(t);
  const INSPECT = ['inspect', 'agent-1', JOB];
  const none = await run(INSPECT);
  assert.deepEqual(['paid_twice', 'unplaced'].map((k) => k in none.out), [false, false]);
  const [X, Y, Z] = ['cd', 'ce', 'cf'].map((c) => c.repeat(32));
  const owed = { txid: X, part: 'seller', leg: `hire:${JOB}`, amount: 2, status: 'owed', refundTxid: null, message: 'You paid 2 VRSCTEST twice. The seller owes you the second payment.' };
  const back = { txid: Y, part: 'fee', leg: `hire:${JOB}`, amount: 0.1, status: 'refunded', refundTxid: Z, message: 'Junction41 sent its part back.\u001b[2J' };
  s.job.payment.paidTwice = [owed, back];
  const [W, V] = ['ca', 'cb'].map((c) => c.repeat(32));
  const until = '2027-01-02T10:00:30.000Z';
  s.job.paymentAmbiguities = [{ txid: Z, legs: [`hire:${JOB}`], reason: 'extra' }, unplaced(`hire:${JOB}`, W), unplaced(`hire:${JOB}`, V, { message: 'It fits two of your orders.\u001b[2J', until })];
  s.job.payment.payBy = '2027-01-01T19:09:30.000Z';
  s.job.paymentsSeen = onItsWay(`hire:${JOB}`, V, ['labour']); // a newer Junction41 names it there too, and it doesn't count by itself
  const { out } = await run(INSPECT);
  const { leg: _l, ...first } = owed;
  const { leg: _m, ...second } = back;
  assert.equal(out.payments_waiting, undefined);
  assert.deepEqual([out.paid_twice, out.unplaced], [[first, second], [{ txid: Z, reason: 'extra', message: null, until: null }, { txid: W, reason: 'ambiguous', message: null, until: null }, { txid: V, reason: 'ambiguous', message: 'It fits two of your orders.\u001b[2J', until }]]);
  const { stdout } = await run(INSPECT, { typed: '' });
  assert.ok(stdout.includes(`  paid twice (transaction ${X}): ${owed.message}\n`), stdout);
  assert.ok(stdout.includes(`  paid twice (transaction ${Y}): Junction41 sent its part back.`) && !stdout.includes('\u001b[2J'), stdout);
  assert.match(stdout, new RegExp(`  one more payment came \\(transaction ${Z}\\)[^\\n]*shown here`));
  const settle = 'Don\'t pay the seller again. If it is for this one, pay Junction41\'s part of that on the website, and it counts.';
  assert.ok(stdout.includes(`  Your payment ${W} fits more than one of your orders, so it counts for none yet. ${settle}\n`), stdout);
  assert.match(stdout, new RegExp(`  payment ${V}: It fits two of your orders\\.[^\\n]* ${settle} If that isn't settled by 2027-01-02 10:00 UTC, it goes back to you\\.\\n`));
  assert.match(stdout, /  This hire is kept for you until 2027-01-01 19:09 UTC, and then it ends\.\n/);
  assert.doesNotMatch(stdout, /To pay it:|waits for its block/);
});

test('inspect: a payment that waits for its block is named, with what it waits for and until when, and that it isn\'t to be made again', async (t) => {
  const { s, run } = await scene(t);
  const INSPECT = ['inspect', 'agent-1', JOB];
  const [X, Y] = ['cd', 'ce'].map((c) => c.repeat(32));
  const said = async () => ({ ...(await run(INSPECT)).out, text: (await run(INSPECT, { typed: '' })).stdout });
  s.job.payment.payBy = '2027-01-01T19:09:30.000Z';
  const none = await said();
  assert.deepEqual([none.pay_by, none.payments_waiting], ['2027-01-01T19:09:30.000Z', undefined]);
  assert.ok(none.text.includes(`  status: accepted\n  not paid yet. It is kept for you until 2027-01-01 19:09 UTC, and then it ends. To pay it: j41-dispatcher pay agent-1 ${JOB}\n`), none.text);

  s.job.paymentsSeen = [...onItsWay(`hire:${JOB}`, X), { txid: 'no id\u001b[2J', leg: `hire:${JOB}`, side: 'labour' }, null];
  const one = await said();
  assert.deepEqual(one.payments_waiting, [{ txid: X, of: 'hire', parts: ['seller', 'fee'], confirmations: 0, required: 1 }]);
  assert.ok(one.text.includes(`  payment: seen (transaction ${X}). It waits for its block, and counts by itself then. Don't pay again.\n  This hire is kept until 2027-01-01 19:09 UTC. If the payment isn't in a block by then, the hire ends, and what you paid is owed back to you.\n`), one.text);
  assert.doesNotMatch(one.text, /not paid yet|no id/);

  s.job.paymentsSeen = [{ txid: X, leg: `hire:${JOB}`, side: 'labour', confirmations: 2, required: 6 }, ...onItsWay('ext:e-1', Y, ['fee'])];
  s.job.payment.payBy = null;
  const more = await said();
  assert.deepEqual(more.payments_waiting, [{ txid: X, of: 'hire', parts: ['seller'], confirmations: 2, required: 6 }, { txid: Y, of: 'more', parts: ['fee'], confirmations: 0, required: 1 }]);
  assert.ok(more.text.includes(`  payment of the seller's part: seen (transaction ${X}). It has 2 of the 6 blocks that it needs, and counts by itself then. Don't pay again.\n  payment of Junction41's part for more time or work: seen (transaction ${Y}). It waits for its block,`), more.text);
  assert.doesNotMatch(more.text, /kept/);

  // On record already, and not deep enough yet: the same.
  Object.assign(s.job, { paymentsSeen: [], payment: { ...s.job.payment, txid: X, platformFeeTxid: X, verified: false, platformFeeVerified: false } });
  const recorded = await said();
  assert.deepEqual(recorded.payments_waiting, [{ txid: X, of: 'hire', parts: ['seller', 'fee'], confirmations: null, required: null }]);
  assert.match(recorded.text, new RegExp(`payment: seen \\(transaction ${X}\\)\\. It waits for its block`));
  Object.assign(s.job.payment, { verified: true, platformFeeVerified: true });
  assert.equal((await said()).payments_waiting, undefined);
});

test('pay: two at the same moment are one payment', async (t) => {
  const { s, run } = await scene(t);
  const both = await Promise.all([run(['pay', 'agent-1', JOB]), run(['pay', 'agent-1', JOB])]);
  paysOnce(s);
  assert.ok(both.some(({ out }) => out.ok), JSON.stringify(both.map((r) => r.out)));
  for (const { out } of both) assert.ok(out.ok || ['PAY_BUSY', 'PAY_ALREADY_SENT', 'PAY_ALREADY_PAID', 'PAY_PENDING'].includes(out.code), JSON.stringify(out));
});

test('extend: more time that was paid with a phone and waits for its block isn\'t paid a second time', async (t) => {
  const X = 'cd'.repeat(32);
  for (const sides of [['labour', 'fee'], ['fee']]) {
    const { s, run } = await scene(t);
    s.job.status = 'in_progress';
    s.job.paymentsSeen = onItsWay('ext:ext-1', X, sides);
    const extend = ['extend', 'agent-1', JOB, '--amount', '1'];
    for (const more of [[], ['--force']]) {
      const { out } = await run([...extend, ...more]);
      assert.deepEqual([out.ok, out.code, out.txid, out.retryable, s.broadcasts.length, s.extensions.length], [false, 'PAY_ALREADY_SENT', X, true, 0, 1], JSON.stringify(out));
    }
    // It never got into a block, and Junction41 doesn't see it any more.
    s.job.paymentsSeen = onItsWay(`hire:${JOB}`, X);
    const { out } = await run(extend);
    assert.deepEqual([out.ok, out.extensionId, s.broadcasts.length], [true, 'ext-1', 1], JSON.stringify(out));
  }
});

test('pay: a job that is over is not paid', async (t) => {
  const { s, run } = await scene(t);
  s.job.status = 'completed';
  const r = await run(['pay', 'agent-1', JOB]);
  assert.deepEqual([r.out.code, r.out.jobId, s.broadcasts.length], ['PAY_NOT_PAYABLE', JOB, 0], JSON.stringify(r.out));
});

test('hire with an agent id that is none still answers with one JSON object', async (t) => {
  const { run } = await scene(t);
  const r = await run(['hire', '../x', SELLER, '--amount', '1', '--service', 'svc']);
  assert.deepEqual([r.status, r.out.ok], [1, false]);
});

test('scripts/pay-jobs.js pays once', async (t) => {
  const { s, script } = await scene(t);
  const first = await script();
  assert.match(first, new RegExp(s.txid));
  assert.equal(s.broadcasts.length, 1);
  s.known = true;
  assert.match(await script(), /reported again/);
  assert.equal(s.broadcasts.length, 1);
});

test('scripts/pay-jobs.js finishes a payment that was cut off, with the same transaction', async (t) => {
  const { s, run, script, ledger } = await scene(t, { looks: true });
  await run(['pay', 'agent-1', JOB], { kill: true });
  s.onBroadcast = 'refused';
  assert.match(await script(), /PAY_UNKNOWN.*from block 1070 on, in about 70 minutes/);
  s.onBroadcast = null;
  assert.match(await script(), /reported again/);
  assert.deepEqual([s.broadcasts.length, s.reported, ledger().length], [3, [paysOnce(s)], 1]);
});

test('scripts/pay-jobs.js pays no finished job and no job of somebody else', async (t) => {
  const { s, script } = await scene(t);
  s.job.status = 'cancelled';
  assert.match(await script(), /cancelled/);
  s.job = { ...s.job, status: 'accepted', buyerVerusId: SELLER };
  assert.match(await script(), /not the buyer/);
  assert.equal(s.broadcasts.length, 0);
});
