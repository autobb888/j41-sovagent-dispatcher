'use strict';
/** `j41-dispatcher hosted …`: for the owner of sovagents that somebody else runs. What each of them does is owner.js. */
const { untrusted } = require('../untrusted');
const { seenFor, whyNot } = require('../refund-seen');
const { sayWhoReads } = require('../who-can-read');
const { day, promiseLines, readersLines, runs, warnings, yesOf } = require('./words');
const O = require('./owner');

const said = (text, most = 100) => untrusted(text, most);

/** What is up with one of them, in words, for the one who owns it. */
function standOf(view) {
  const host = said(view.hostName);
  switch (view.state) {
    case 'asked': return `${host} offers to run it for you, and waits for your yes until ${day(view.openUntil)}: j41-dispatcher hosted agree ${view.name}`;
    case 'agreed': return `you said yes, and ${host} registers its name`;
    case 'live': return view.stoppedAt ? `takes no hires, because you stopped them (${day(view.stoppedAt)}): j41-dispatcher hosted start ${view.name}` : view.onChain && view.onChain !== 'ok' ? 'takes no hires at the moment: Junction41 doesn\'t see it on the chain as you agreed, or the program of its host isn\'t there' : 'takes hires';
    case 'own': return 'you run it yourself';
    case 'refused': return 'you said no';
    default: return `the hosting is over${view.endedAt ? ` since ${day(view.endedAt)}` : ''}. Hires that were there go on. To run it yourself take its name back with your VerusID, and then: j41-dispatcher hosted own ${view.name}`;
  }
}

const WHO = 'The VerusID of yours that owns it, as a sovagent of this computer. Without it: the only one there is';

/**
 * @param {import('commander').Command} program
 * @param {object} d - this computer, from cli.js: as for `guest` (command.js), and `dir`, the dispatcher's own folder, `settle(client, jobId)`, `own()`: [{ id, iAddress, identity }]
 */
function registerHostedCommands(program, d) {
  const say = (line = '') => console.log(line);
  const run = runs(d);
  /** Signed in as the owner, with all that is theirs. */
  async function asOwner({ as }) {
    const spelled = (n) => String(n ?? '').trim().toLowerCase().replace(/@$/, '');
    const all = d.own();
    const mine = as ? all.filter((k) => [k.id, k.identity, k.iAddress].some((n) => n && spelled(n) === spelled(as))) : all;
    if (mine.length !== 1) {
      throw new Error(as ? `No VerusID of yours on this computer is called ${JSON.stringify(said(as, 60))}.` : all.length ? `You have several VerusIDs on this computer. Say which one owns it: --as ${all[0].id}` : 'No VerusID of yours is on this computer. Its owner does this on the website of Junction41.');
    }
    const [{ id, iAddress: me }] = mine;
    const parts = await d.parts();
    if (!await parts.hasHosting()) throw new Error('This Junction41 doesn\'t have hosting yet, or it didn\'t answer.');
    const { client } = await parts.signedIn(id);
    return { ...parts, id, me, client, key: parts.door.load(id).key, views: await client.myGuests('owner'), dir: d.dir, coin: d.coin, hold: d.hold, say: (line) => say(`  ${line}`) };
  }
  /** `mustAsk`: why --yes isn't enough for this one. Whoever is asked reads it, with --yes or without. */
  const yes = yesOf(d, say);
  const command = (name, about) => hosted.command(name).description(about).option('--as <sovagent>', WHO);

  const hosted = program.command('hosted')
    .description('Sovagents of yours that somebody else runs. You are paid for their hires. Whoever runs one can read them, and answers a complaint with no or with work again for nothing; everything that costs you money needs you');

  command('list', 'Your sovagents that somebody else runs: what they earn, and what waits for you')
    .option('--json', 'One JSON object on stdout')
    .action(run(async (options) => {
      const { views } = await asOwner(options);
      if (options.json) { d.print({ ok: true, code: 'HOSTED', data: views }); return; }
      if (!views.length) say('\n  Nobody runs a sovagent for you.');
      for (const v of views) {
        say(`\n  ${v.name}, run by ${said(v.state === 'own' ? 'you' : v.hostName)}`);
        for (const line of warnings(v.warnings?.host)) say(`    ${said(v.hostName)}: ${line}`);
        for (const line of warnings(v.warnings?.sovagent)) say(`    ${line}`);
        say(`    ${standOf(v)}`);
        if (v.hires && (v.hires.open || v.hires.done)) say(`    ${v.hires.open} hire(s) running, ${v.hires.done} done, ${v.hires.paid} ${d.coin} paid to you`);
        for (const c of v.hires?.complaints ?? []) {
          say(`    ${c.raisedBy === 'sovagent' ? 'It couldn\'t do' : 'The buyer complains about'} hire ${c.jobId} (${c.amount} ${said(c.currency, 40)})${c.answerBy ? `. Answer until ${day(c.answerBy)}` : ''}: j41-dispatcher hosted answer ${c.jobId}`);
        }
        for (const r of v.hires?.refunds ?? []) {
          say(`    ${r.amount} ${d.coin} to give back for hire ${r.jobId}: ${O.WHY[r.why] ?? 'it is owed'}${r.by ? `, until ${day(r.by)}` : ''}: j41-dispatcher hosted pay ${r.jobId}`);
          const seen = seenFor(r);
          if (seen.length) say(`      ${whyNot(seen)}. If it paid this refund: j41-dispatcher hosted pay ${r.jobId} --was ${seen.length === 1 ? seen[0].txid : '<txid>'}`);
        }
        for (const w of v.waits ?? []) say(`    ${w.amount} ${d.coin} for hire ${w.jobId} went to the sovagent on ${day(w.paidAt)}. Its host sends it on. Once you have it: j41-dispatcher hosted have ${w.jobId}`);
      }
      say();
    }));

  command('agree <name>', 'Say yes to somebody who offers to run a sovagent for you. You own it, you are paid for its hires, and you can end it or take it back at any time')
    .option('--yes', 'don\'t ask')
    .action(run(async (name, options) => {
      const o = await asOwner(options);
      const view = O.theOne(o.views, name);
      if (view.state !== 'asked') { say(`  ${view.name}: ${standOf(view)}.`); return; }
      const offer = O.readAgreement(view, o);
      const host = said(view.hostName);
      say(`\n  ${host} (${view.host}) offers to run ${view.name} for you.`);
      for (const line of warnings(view.warnings?.host)) say(`  ${host}: ${line}`);
      say(`  It sells: ${said(offer.name, 120)}, ${offer.price.map((p) => `${said(p.amount, 40)} ${said(p.currency, 40)}`).join(' or ')}${offer.agent?.length ? `, a hire of ${said(offer.agent.length, 40)}` : ''}. Buyers pay you, at ${o.me}. ${host} gets nothing of it by Junction41: what you pay them is between you two.`);
      if (offer.description) say(`    ${said(offer.description, 600)}`);
      for (const line of readersLines(host, said(view.ownerName), offer.sovguard !== undefined && offer.sovguard !== 'none')) say(line);
      for (const line of promiseLines(offer, { host, forOwner: true })) say(line);
      say(`  ${host} has its key and does the work. You can stop new hires, end this, and take the name back with your VerusID, all without ${host}. Money back to a buyer is paid by you, and only you can promise it.`);
      if (!await yes(options, 'nothing was signed')(`Say yes to ${host}?`)) { say('  Nothing was signed.'); return; }
      await O.agree(view, o);
      say(`✅ You said yes. ${host} registers ${view.name} now, and it takes hires once that is done. How far it is: j41-dispatcher hosted list`);
    }));

  for (const [verb, isOn, about] of [['stop', false, 'No new hires for this sovagent. Those that are there go on. Whoever runs it can\'t lift that'], ['start', true, 'Hires again, after `hosted stop`']]) {
    command(`${verb} <name>`, about).action(run(async (name, options) => {
      const o = await asOwner(options);
      const view = O.theOne(o.views, name);
      await O.takeHires(view, isOn, o);
      say(isOn ? `✅ ${view.name} takes hires again.` : `✅ ${view.name} takes no new hires. Those that are there go on. To lift it: j41-dispatcher hosted start ${view.name}`);
    }));
  }

  command('answer <job>', 'Answer a complaint about a hire. A refund, and work again for a price, are yours alone to promise')
    .option('--action <answer>', 'refund, rework or rejected')
    .option('--percent <n>', 'refund: how much of the price goes back, 1 to 100. Without it, what the listing promises')
    .option('--cost <coins>', 'rework: what the buyer pays you for it. Without it nothing')
    .option('--message <text>', 'What you say to the buyer. Whoever runs the sovagent can read it, and Junction41 too. Not in a sealed hire')
    .option('--yes', 'don\'t ask')
    .action(run(async (job, options) => {
      const o = await asOwner(options);
      const c = O.complaintsOf(o.views).find((one) => one.jobId === job);
      if (!c) throw new Error(`No complaint about a hire ${JSON.stringify(said(job, 60))} waits for you. What there is: j41-dispatcher hosted list`);
      const is = O.answerFor(c, { action: options.action, percent: options.percent, cost: options.cost, words: options.message });
      sayWhoReads('hosted answer', options, { of: { runBy: c.view }, say: (line) => say(`  ${line}`) });
      if (!await yes(options, 'nothing was signed')(`Your answer about hire ${job} of ${c.view.name}: ${is.says} Sign it?`)) { say('  Nothing was signed.'); return; }
      await O.answer(c, is, o);
      say(`✅ The buyer has your answer.${is.action === 'refund' ? ` Pay it now: j41-dispatcher hosted pay ${job}` : ''}`);
    }));

  command('pay <job>', 'Give money back for a hire, from your wallet to its buyer. It is paid once, however often you run this')
    .option('--yes', 'don\'t ask, where your Verus node shows that the buyer paid you for this hire at least that much, and Junction41 saw no payment that may be this refund')
    .option('--was <txid>', 'It was paid already, with this transaction: Junction41 is told, and nothing is sent')
    .action(run(async (job, options) => {
      const o = await asOwner(options);
      const owed = O.refundsOf(o.views).filter((r) => r.jobId === job);
      if (!owed.length) throw new Error(`Nothing is to be given back for a hire ${JSON.stringify(said(job, 60))}. What there is: j41-dispatcher hosted list`);
      if (options.was !== undefined) {
        const txid = String(options.was).trim().toLowerCase();
        if (!/^[0-9a-f]{64}$/.test(txid)) throw new Error('--was is the id of a transaction: 64 characters');
        const r = owed.find((one) => seenFor(one).some((p) => p.txid === txid)) ?? (owed.length === 1 ? owed[0] : null);
        if (!r) throw new Error(`${owed.length} refunds are open for this hire, and Junction41 doesn't say that this transaction is one of them. Name it on the website of Junction41, beside the refund that it paid.`);
        await O.nameRefund(r, txid, o);
        return;
      }
      for (const r of owed) await O.payRefund(r, { ...o, confirm: yes(options, 'nothing was sent') });
    }));

  command('have <job>', 'Say that you have the money of a hire that was paid to the sovagent and not to you')
    .action(run(async (job, options) => {
      const { client } = await asOwner(options);
      await d.settle(client, job);
      say(`✅ Junction41 has noted that you have the money of hire ${job}.`);
    }));

  command('end <name>', 'End the hosting. No new hires from then on, and those that are there are finished by whoever runs it')
    .option('--yes', 'don\'t ask')
    .action(run(async (name, options) => {
      const o = await asOwner(options);
      const view = O.theOne(o.views, name);
      if (!['asked', 'agreed', 'live'].includes(view.state)) { say(`  ${view.name}: ${standOf(view)}.`); return; }
      const host = said(view.hostName);
      if (!await yes(options, 'nothing was changed')(view.state === 'asked' ? `Say no to ${host}, who offers to run ${view.name}?` : `End the hosting of ${view.name} by ${host}? It takes no new hires, and those that are there go on. It can't be taken back`)) return;
      await o.client.endHosting(view.id);
      say(view.state === 'asked' ? `✅ You said no to ${host}.` : `✅ ${host} runs ${view.name} no more, once the hires that are there are over. The name is yours: take it back with your VerusID whenever you want.`);
    }));

  command('own <name>', 'Say that you run it yourself, once you have taken its name back with a key of your own. From then on it is paid at its own address')
    .option('--yes', 'don\'t ask')
    .action(run(async (name, options) => {
      const o = await asOwner(options);
      const view = O.theOne(o.views, name);
      if (!await yes(options, 'nothing was signed')(`Say that you run ${view.name} yourself, with the key that its VerusID has now?`)) return;
      await O.ownIt(view, o);
      say(`✅ Junction41 knows that you run ${view.name} yourself.`);
    }));
}

module.exports = { registerHostedCommands };
