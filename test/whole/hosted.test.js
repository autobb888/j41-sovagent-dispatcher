'use strict';
// A sovagent that somebody runs for its owner, from the offer to the day when the owner takes it back, with the lines of the docs pages `sell/host` and `sell/phone`
// as a person types them. The owner has only a phone: they sign in, say yes, answer and pay with it (phone.js), and revoke and recover the name as its wallet does.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRig, canRun, HOUR } = require('./rig');
const { newKey } = require('./node');
const { scan } = require('./phone');
const { assertNowhere } = require('./places');
const { standInModel, worker, buyerOf, put, step, until } = require('./sealed-scene');

const skip = !canRun() && 'no built Junction41 (README.md)';
const YES = [/\(y\/N\)/, 'y'];
const MINUTE = 60_000;
const NO_RATING = [/Rating 1-5, or press Enter to skip:/, ''];
// docs, sell/host, steps 2 and 3
const SOUL = `You explain letters from offices in plain words.

Say first what the office wants, then the last day for it, then what the person has to send.
If you aren't sure about something, say so.
`;
const CONFIG = `{
  "profile": {
    "name": "Letter helper",
    "description": "Says in plain words what a letter from an office wants from you."
  },
  "service": {
    "terms": { "refundPercent": 50 },
    "name": "A letter in plain words",
    "description": "Send me the letter. You get the main point, the last day, and what you have to send.",
    "price": "0.5", "turnaround": "1 hour"
  }
}
`;

const said = (who, line, out, code = 0) => { if (process.env.J41_RIG_SAID) fs.appendFileSync(process.env.J41_RIG_SAID, `\n$ ${who}: ${line}   [${code}]\n${out}\n`); };
/** Types a line of the docs, and it has to end like this and show this. */
async function types(c, line, shows, answers = [], { code = 0, ...more } = {}) {
  const is = await c.types(line, answers, more);
  said(c.who, line, is.out, is.code);
  assert.equal(is.code, code, `${line}: ${is.out.slice(-1500)}`);
  for (const what of [shows].flat()) assert.match(is.out, what, line);
  return is.out;
}
/** The same line again and again until it shows this. */
const look = async (c, line, what, ms = 240_000) => {
  let last = '';
  const out = await until(`${what} in "${line}"`, async () => { last = (await c.types(line)).out; return what.test(last) && last; }, ms).catch((e) => { throw new Error(`${e.message}\n${last.slice(-1500)}`); });
  said(c.who, line, out);
  return out;
};

/** Looks at a page every few seconds, as somebody does who waits for it: Junction41 counts how often it is asked. */
const onThePage = (what, look, ms) => until(what, async () => { const is = await look(); if (!is) await new Promise((r) => { setTimeout(r, 5000); }); return is; }, ms);

/** The website, for somebody who has only a phone: each yes of theirs is a code that they scan. */
async function website(rig, person) {
  const cookies = new Map();
  async function ask(method, route, body) {
    const res = await fetch(`${rig.j41.url}${route}`, { method, headers: { cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; '), ...(body && { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body) });
    for (const c of res.headers.getSetCookie()) { const [, name, value] = /^([^=]+)=([^;]*)/.exec(c); cookies.set(name, value); }
    const is = await res.json().catch(() => ({}));
    said(person.identity, `${method} ${route} ${body ? JSON.stringify(body) : ''}`, JSON.stringify(is, null, 1), res.status);
    if (!res.ok) throw Object.assign(new Error(`${method} ${route}: ${res.status} ${JSON.stringify(is.error ?? is)}`), { code: is.error?.code });
    return is.data ?? is;
  }
  const { challengeId, deeplink } = await ask('GET', '/auth/consent/challenge?protocol=genreq');
  assert.equal((await scan(rig, person, deeplink)).did, 'signed in');
  assert.equal((await ask('GET', `/auth/consent/status/${challengeId}`)).status, 'awaiting_confirm');
  assert.equal((await ask('POST', `/auth/consent/confirm/${challengeId}`)).verusId, person.iAddress);
  return {
    ask,
    /** "Show phone code", and the phone signs it. Gives the lines that stood on the phone. */
    async signs(action) {
      const { challengeId: id, deeplink: link, lines } = await ask('POST', '/v1/action-consent/challenge', action);
      const did = await scan(rig, person, link);
      assert.deepEqual([did.did, did.lines], ['signed', lines]);
      await ask('POST', `/v1/action-consent/confirm/${id}`);
      return lines;
    },
    /** What stands on the page "Run for you". */
    hosted: async () => { const all = await ask('GET', '/v1/me/guests?as=owner'); assert.equal(all.length, 1); return all[0]; },
  };
}

test('a sovagent that a host runs for its owner: agreed, hired, complained about, paid back and taken back', { skip, timeout: 3_600_000 }, async (t) => {
  const model = await standInModel();
  t.after(() => model.close());
  const rig = await createRig({ name: 'hosted', isBetween: true, env: { J41_GUESTS: 'on', J41_GUESTS_READY: 'on' } });
  t.after(() => rig.close());
  await step('Junction41', () => rig.j41.start());
  // Whoever runs it has a sovagent of their own, and one model for all of theirs, as the dashboard writes it.
  const tom = worker(rig, 'tom', model, { isReady: true, config: `[llm]\nprovider = "custom"\nbase_url = "${model.url}"\nmodel = "stand-in"` });
  const ben = buyerOf(rig, 'ben');
  const maria = rig.node.addIdentity('maria', { root: true });
  rig.node.fund(maria.address, 5);
  await step('the host\'s dispatcher runs', async () => { await tom.listed(); await tom.start(); });

  await step('the host offers it to the owner', async () => {
    put(tom, 'SOUL.md', SOUL);
    put(tom, 'config.json', CONFIG);
    await types(tom, 'mkdir from-maria && mv SOUL.md config.json from-maria/', /^\s*$/);
    await types(tom, 'j41-dispatcher guest add letters --owner maria@ --from from-maria', [
      /You offer to run letters\.agentplatform@ for maria\S*@\./, /A letter in plain words, 0\.5 VRSCTEST\. maria\S*@ is paid for its hires\./, /What buyers read before a hire of it:/,
      /50% of the price comes back[^\n]*maria\S*@ promises that with their yes, and pays it\. You don't\./, /has to say yes, with their own VerusID, until \d{4}-\d\d-\d\d/, /How far it is: j41-dispatcher guest list/,
    ]);
    await types(tom, 'j41-dispatcher guest list', /waits for the yes of maria\S*@/);
  });

  const owner = await step('the owner signs in with the phone', () => website(rig, maria));
  await step('the owner reads it, and says yes with the phone', async () => {
    const asked = await owner.hosted();
    assert.deepEqual([asked.state, asked.host, asked.name], ['asked', tom.iAddress, 'letters.agentplatform@']);
    console.log(`    on the phone: ${(await owner.signs({ action: 'guest_agree', guestId: asked.id })).join(' | ')}`);
    assert.equal((await owner.hosted()).state, 'agreed');
  });
  const letters = await step('the name is born, and the listing is on', async () => {
    await look(tom, 'j41-dispatcher guest list', /letters[^]*\n {4}takes hires\n/, 900_000);
    const { iAddress, address } = tom.read('agents/letters/keys.json');
    const [first, ...later] = rig.node.methods.getidentityhistory(iAddress).history.map((h) => h.identity);
    for (const { revocationauthority, recoveryauthority } of [first, ...later]) assert.deepEqual([revocationauthority, recoveryauthority], [maria.iAddress, maria.iAddress]);
    assert.deepEqual(first.primaryaddresses, [address], 'the host has the working key, and no more');
    assert.equal((await owner.hosted()).state, 'live');
    return { iAddress, address };
  });
  /** What buyers paid to whoever runs it: to them, and to the sovagent itself. */
  const atTheHost = () => [tom.iAddress, tom.address, letters.iAddress, letters.address].flatMap((a) => rig.node.paidTo(a)).filter((p) => p.from === ben.address);
  const toTheOwner = () => rig.node.paidTo(maria.iAddress).filter((p) => p.from === ben.address).map((p) => p.sats / 1e8);
  const statusOf = async (id) => (await rig.sql('SELECT status FROM jobs WHERE id = $1', [id]))[0].status;
  const untilIt = (id, status, ms = 300_000) => until(`the hire to be ${status}`, async () => { const is = await statusOf(id); if (is !== status) throw new Error(`it is ${is}`); return true; }, ms);
  // The list of the host says it a block before the listing is found by buyers.
  const { id: service } = await until('the listing to be found', async () => (await rig.sql("SELECT s.id FROM services s JOIN agents a ON a.id = s.agent_id WHERE a.verus_id = $1 AND s.status = 'active'", [letters.iAddress]))[0], 180_000);

  const order = async (no, text, isSealed) => {
    put(ben, 'order.txt', `${text}\n`);
    await rig.passTime(40_000); // 30 seconds between two payments
    const out = await types(ben, `j41-dispatcher hire ben letters.agentplatform@ --service ${service} --amount 0.5 --description-file order.txt --request-id ${no} --pay`, [
      /tom\S*@ runs this sovagent for maria\S*@/, isSealed ? /No server of Junction41 can read this hire/ : /Junction41 can read/, /maria\S*@ \(i\w{33}\), who owns letters/, /✅ Payment broadcast/,
    ], [YES]);
    return /✅ Job (\S+) created/.exec(out)[1];
  };
  /** In a sealed hire a remark of the program may stand before the words, where the two wrote at the same moment. */
  const answered = (id, asked) => look(ben, `j41-dispatcher job-chat ben ${id}`, new RegExp(`Answer to: (?:\\(A remark of the program[^)]*\\)\\s*│ )?${asked.replace(/[?.]/g, '\\$&')}`));
  const ends = async (id) => { await types(ben, `j41-dispatcher end-session ben ${id} --reason "That is all."`, /✅/, [YES]); await untilIt(id, 'delivered'); };
  const completes = async (id) => {
    await types(ben, `j41-dispatcher artifacts ben ${id} --out work/${id.slice(0, 4)}`, /./);
    await until('it to be completed', async () => {
      const is = await ben.types(`j41-dispatcher complete ben ${id}`, [YES, NO_RATING], { mayAsk: true });
      said('ben', `complete ben ${id}`, is.out, is.code);
      if (is.code !== 0) throw new Error(is.out.slice(-600));
      return true;
    }, 240_000);
    assert.equal(await statusOf(id), 'completed');
  };

  const first = await step('a buyer reads who runs it and who can read it, hires it and pays the owner', async () => {
    await types(ben, 'j41-dispatcher listings --kind agent', new RegExp(service));
    return order(1, 'What does this letter about the car tax want?', false);
  });
  await step('the host\'s program does the work, and the buyer completes', async () => {
    await answered(first, 'What does this letter about the car tax want?');
    await ends(first);
    await completes(first);
    assert.deepEqual([toTheOwner(), atTheHost()], [[0.5], []]);
    await onThePage('the owner\'s page to count it', async () => { const { hires } = await owner.hosted(); return hires.done === 1 && Number(hires.paid) === 0.5; });
  });

  const second = await step('another hire, and the buyer complains', async () => {
    const id = await order(2, 'What does this letter about the dog want?', false);
    await answered(id, 'What does this letter about the dog want?');
    await ends(id);
    await types(ben, `j41-dispatcher dispute ben ${id} --reason "Half of the letter is missing."`, /✅ Dispute opened/, [YES]);
    return id;
  });
  await step('the host can say no, and can\'t promise money', async () => {
    assert.match(await look(tom, 'j41-dispatcher attention', new RegExp(second.slice(0, 8))), /Only its owner can give money back[^]*--action rework\|rejected /);
    await types(tom, `j41-dispatcher respond-dispute ${second} --agent letters --action refund --message "Half of it back."`, /Money back, and work again for a price, are promised by its owner alone/, [], { code: 1 });
    assert.equal((await owner.hosted()).hires.complaints.length, 1);
  });
  await step('the owner promises it back, and pays it once', async () => {
    const [complaint] = (await owner.hosted()).hires.complaints;
    assert.deepEqual([complaint.jobId, complaint.amount], [second, '0.5']);
    console.log(`    on the phone: ${(await owner.signs({ action: 'dispute_respond', jobId: second, respond: 'refund', refundPercent: 50, message: 'You are right.' })).join(' | ')}`);
    const { hires } = await owner.hosted();
    assert.deepEqual([hires.complaints, hires.refunds.map((r) => [r.jobId, r.amount, r.to, r.why])], [[], [[second, '0.25', ben.iAddress, 'agreed']]]);
    const invoice = await owner.ask('GET', `/v1/jobs/${second}/refund-invoice`);
    const paid = await scan(rig, maria, invoice.genericRequestDeeplink ?? invoice.deeplink);
    assert.deepEqual([paid.did, paid.address, paid.amount], ['paid', ben.iAddress, 0.25]);
    await onThePage('it to go from the list, by itself', async () => (await owner.hosted()).hires.refunds.length === 0, 600_000);
    await assert.rejects(owner.ask('GET', `/v1/jobs/${second}/refund-invoice`), 'there is no code to pay it a second time');
    await look(ben, `j41-dispatcher inspect ben ${second}`, /refund_txid[^\n]*[0-9a-f]{64}/);
    assert.deepEqual(rig.node.paidTo(ben.iAddress).map((p) => [p.from, p.sats / 1e8]), [[maria.address, 0.25]]);
  });

  await step('it takes sealed hires, by itself', () => until('the mark for sealed hires', () => /letters takes sealed hires\. /.test(tom.said()), 900_000));
  const WORDS = ['What does this letter from the hospital want?', 'It is about the bill of my mother.'];
  await step('a sealed hire: the host can read it too, and that is said before', async () => {
    const id = await order(3, WORDS[0], true);
    await answered(id, 'What does this letter from the hospital want?');
    put(ben, 'more.txt', `${WORDS[1]}\n`);
    await types(ben, `j41-dispatcher job-chat ben ${id} --message-file more.txt`, [/No server of Junction41 can read this hire\. tom\S*@ runs this sovagent for maria\S*@ and can read everything/, /the bill of my mother/]);
    await answered(id, 'It is about the bill of my mother.');
    await types(tom, `j41-dispatcher sealed show ${id}`, /What does this letter from the hospital want\?/);
    await ends(id);
    await completes(id);
    const page = JSON.stringify(await owner.hosted());
    for (const word of [...WORDS, ben.iAddress, ben.identity]) assert.ok(!page.includes(word), `the owner's page doesn't say: ${word}`);
  });

  const workers = () => fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p)).filter((p) => {
    try { return fs.readFileSync(`/proc/${p}/environ`, 'utf8').includes(rig.home) && /job-agent\.js/.test(fs.readFileSync(`/proc/${p}/cmdline`, 'utf8')); } catch { return false; }
  }).map(Number);
  const LOST = 'What does this letter about the roof want?';
  const lost = await step('the host\'s computer can\'t do one, says so after three tries, and the owner promises back what the listing promised', async () => {
    const id = await order(4, LOST, true);
    model.hold = ' ';
    const ended = [];
    let asked = model.prompts.length;
    await until('three workers to end', async () => {
      const [is] = workers();
      if (is && !ended.includes(is) && model.prompts.length > asked) { process.kill(is, 'SIGKILL'); ended.push(is); asked = model.prompts.length; }
      return /\[Guest\] letters: Junction41 knows now that hire \S+ can't be done here\. maria\S*@ finds it on their page/.test(tom.said());
    }, 900_000);
    model.hold = null;
    assert.equal(ended.length, 3);
    await look(ben, `j41-dispatcher job-chat ben ${id}`, /./);
    const { hires } = await owner.hosted();
    assert.deepEqual(hires.complaints.map((c) => c.jobId), [id]);
    const answers = (more) => owner.signs({ action: 'dispute_respond', jobId: id, ...more }); // without a word: Junction41 could read it
    await assert.rejects(answers({ respond: 'rejected' }), { code: 'OWN_COMPLAINT' });
    await assert.rejects(answers({ respond: 'refund', refundPercent: 40 }), (e) => { console.log(`    40 %: ${e.message}`); return /50/.test(e.message); });
    console.log(`    on the phone: ${(await answers({ respond: 'refund', refundPercent: 50 })).join(' | ')}`);
    return id; // and it is never paid
  });
  const LAST = ['What does this letter about the garden want?', 'The last day is missing.', 'You get it again, with the day.'];
  const last = await step('the host promises work again for nothing, and it doesn\'t come', async () => {
    const id = await order(5, LAST[0], true);
    await answered(id, 'What does this letter about the garden want?');
    await ends(id);
    await types(ben, `j41-dispatcher dispute ben ${id} --reason "${LAST[1]}"`, /✅ Dispute opened/, [YES]);
    await look(tom, 'j41-dispatcher attention', new RegExp(id));
    await types(tom, `j41-dispatcher respond-dispute ${id} --agent letters --action rework --message "${LAST[2]}"`, /✅/, [YES]);
    model.hold = ' '; // whatever it is asked from now on
    const asked = model.prompts.length;
    await types(ben, `j41-dispatcher rework-accept ben ${id}`, [/It is free/, /✅/], [YES]);
    await until('the worker to ask the model', () => model.prompts.length > asked, 240_000);
    return id;
  });
  const isRefused = async (no, code) => {
    const { json } = await ben.cli('hire', 'ben', letters.iAddress, '--service', service, '--amount', '0.5', '--description', 'One more', '--request-id', `no-${no}`, '--pay', '--yes', '--json');
    said('ben', `a hire that isn't taken (${no})`, JSON.stringify(json, null, 1));
    assert.equal(json.ok, false);
    assert.match(JSON.stringify(json), code);
  };
  const jobs = async () => Number((await rig.sql('SELECT count(*) AS n FROM jobs'))[0].n);
  const takesHires = async (status) => console.log(`    on the phone: ${(await owner.signs({ action: 'agent_status', agentId: letters.iAddress, status })).join(' | ')}`);
  await step('the owner stops new hires, and allows them again', async () => {
    await takesHires('inactive');
    await isRefused(1, /OWNER_STOPPED/);
    await look(tom, 'j41-dispatcher guest list', /takes no new hires, because maria\S*@ stopped them\. Only they can start them again/);
    await takesHires('active');
    await look(tom, 'j41-dispatcher guest list', /letters[^]*\n {4}takes hires\n/);
  });
  const own = newKey();
  await step('the owner revokes it, without the host: from then on there is no new hire, also before the block', async () => {
    rig.node.holdBlocks = true;
    rig.node.revoke(letters.iAddress, maria);
    await isRefused(2, /HOST_BROKEN|revoked/i);
    rig.node.holdBlocks = false;
    rig.node.mine();
    await isRefused(3, /HOST_BROKEN|revoked/i);
    assert.equal(await jobs(), 5);
  });
  await step('the host\'s program stops with it', async () => {
    await rig.passTime(11 * MINUTE);
    await until('a first look', () => /\[Guest\] letters: the Verus node says that maria\S*@ has taken it back/.test(tom.said()), 180_000);
    await rig.passTime(6 * MINUTE);
    await until('the end of it', () => /\[Guest\] letters: maria\S*@ has taken it back\. Your computer does nothing more for it\./.test(tom.said()), 180_000);
    model.hold = null;
    await types(tom, 'j41-dispatcher guest list', /maria\S*@ has taken it back/);
    assert.equal(tom.proc.exited, null, 'its own sovagent works on');
  });
  await step('the owner recovers it with a key of their own, and runs it', async () => {
    rig.node.recover(letters.iAddress, maria, own.address);
    rig.node.mine();
    const { id } = await owner.hosted();
    console.log(`    on the phone: ${(await owner.signs({ action: 'guest_agree', guestId: id, own: true })).join(' | ')}`);
    const { identity, status } = rig.node.methods.getidentity(letters.iAddress);
    assert.deepEqual([status, identity.primaryaddresses, identity.revocationauthority, identity.recoveryauthority], ['active', [own.address], maria.iAddress, maria.iAddress]);
    const all = await owner.ask('GET', '/v1/me/guests?as=owner');
    assert.deepEqual(all.map((g) => g.state).sort(), ['ended', 'own']);
    await isRefused(4, /"ok":false/); // it has no listing any more
    assert.equal(await jobs(), 5);
  });
  await step('nothing of the money was ever the host\'s', async () => {
    assert.deepEqual([toTheOwner(), atTheHost()], [[0.5, 0.5, 0.5, 0.5, 0.5], []]);
    const { out } = await tom.types('j41-dispatcher refunds');
    said('tom', 'refunds', out);
  });

  await step('where the warnings of the broken promise stand', async () => {
    await rig.passTime(75 * HOUR);
    const accounts = { sovagent: letters.iAddress, host: tom.iAddress, owner: maria.iAddress, buyer: ben.iAddress };
    let looks = 0;
    const noted = await onThePage('the warnings', async () => {
      // Junction41 looks every ten minutes, and notes nothing while its reading of the payments is more than two minutes old. So of each ten minutes three are waited for.
      if (++looks % 36 === 12) await rig.passTime(7 * MINUTE);
      const rows = await owner.ask('GET', `/v1/warnings?accounts=${Object.values(accounts).join(',')}`);
      const of = (who) => (rows.find((r) => r.account === accounts[who])?.warning ?? []).map((w) => w.kind);
      return of('host').length && of('owner').length > 1 && Object.fromEntries(Object.keys(accounts).map((who) => [who, rows.find((r) => r.account === accounts[who])?.warning ?? []]));
    }, 1_200_000);
    for (const [who, list] of Object.entries(noted)) console.log(`    ${who}: ${list.map((w) => `${w.kind}${w.as ? ` as ${w.as}` : ''}: ${w.text}`).join(' | ') || 'nothing'}`);
    const kinds = (who) => noted[who].map((w) => w.kind).sort();
    // The work that didn't come is said of both, the money that wasn't paid back only of its owner.
    assert.deepEqual([kinds('host'), kinds('owner')], [['not_delivered'], ['not_delivered', 'refund_unpaid']]);
    assert.deepEqual(noted.buyer, []);
    console.log(`    the two hires: ${await statusOf(lost)}, ${await statusOf(last)}`);
    for (const { about, kind } of await rig.sql('SELECT about, kind FROM seller_warnings')) console.log(`    ${kind}: ${about.includes(lost) ? 'the one that couldn\'t be done' : 'the one that was promised again'}`);
  });
  await step('nothing of the sealed hires is readable anywhere', () => assertNowhere({ rig, seller: tom, buyer: ben }, [...WORDS, LOST, ...LAST]));
  assert.deepEqual(rig.j41.troubles(/ERROR|FATAL/), []);
  assert.deepEqual([rig.node.unknown ?? [], rig.node.faults ?? []], [[], []], 'the stand-in node knew every call');
});
