'use strict';
/**
 * The buyer's commands of j41-dispatcher, for a hire that Junction41 can't read. cli.js calls them in the place of its own way, which
 * would send words that Junction41 reads. The work is done by buyer.js; here it gets lines for a person and one object for a program.
 *
 * Each gives { code, jobId, sealed: true, … } once it is done, and throws a HireError where it isn't.
 */
const path = require('node:path');
const { whatCloses } = require('../hire-terms');
const { complainWith, promisedLine } = require('../promised-work');
const { reviewLine } = require('../review-window');
const { HireError, sentenceOf, SENTENCES } = require('./errors');
const { goneForBuyer } = require('./gone');
const { heldError, CHECKS } = require('./look-at');
const { saveFiles, savedLines, saveText } = require('./save-files');
const { needFit } = require('./send');
const { soldAs } = require('./kinds');
const { readersLine, whoReads } = require('../who-can-read');
const { markOf, runnerLines, warningFields } = require('../warning-mark');
const { marked, plain, SHOWN_IN_DISPUTE } = require('./show');
const { joinSsh, sshConfig } = require('./ssh-line');
const { saveWayIn } = require('./way-in');
const { createEntries, dataOf, entriesOf } = require('./show-hire');
const { accountLine, onlyListedLine } = require('./sovguard-command');

const WAIT_MS = 180_000;
const EVERY_MS = 3000;

/** What a buyer hears before they order. `runBy`: who runs the seller for its owner. */
const orderLines = ({ isSealed, sovguard, isSovguardOther, isFirstByAccount, isListedOnly }, { kind, runBy } = {}) => [
  `  ${readersLine({ kind, isSealed, sovguard, runBy })}`,
  ...(isSealed ? [`  ${SHOWN_IN_DISPUTE}`] : []),
  ...(isSovguardOther ? ['  The seller\'s listing says something else about SovGuard than the key that they signed. The key counts.'] : []),
  ...(isFirstByAccount ? [`  ${accountLine}`] : []),
  ...(isListedOnly ? [`  ${onlyListedLine}`] : []),
];

/**
 * @param {object} o
 * @param {object} o.buyer - buyer.js
 * @param {string} o.agentId - as the commands name this sovagent
 * @param {(line: string) => void} o.say - silent for a program
 * @param {object} [o.warnings] - what is noted about the seller (warning-mark.js)
 * @param {{ask: (jobId: string, folder: string) => string[], shareIn: string}} [o.ssh] - how `ssh` asks this program for the place of a computer, and the folder for the connection that is shared
 */
function createBuyerCommands({ buyer, agentId, say, warnings = null, ssh: its = null, now = Date.now, sleep = (ms) => new Promise((go) => { setTimeout(go, ms); }) }) {
  const { showEntry } = createEntries('buyer', say);
  /** A step that is written down and hasn't got there: the same command again goes on with it, and so does a running dispatcher. */
  function done(is) {
    if (!is.isDone) throw new HireError('HIRE_STEP_LATER', { why: is.why, laterMs: is.laterMs ?? undefined });
    return is;
  }
  const result = (hire, code, more = {}) => ({ code, jobId: hire.jobId, sealed: true, ...more });
  const statusOf = async (hire) => (await buyer.view(hire)).status;
  const saveSsh = (hire, folder, is) => saveWayIn(folder, is, (into) => sshConfig({ files: is, folder: into, ask: is.isRelayed ? its.ask(hire.jobId, into) : [], shareIn: its.shareIn }));

  /** What a person can do about a computer that is gone. */
  const commandsFor = (jobId) => ({ write: `j41-dispatcher job-chat ${agentId} ${jobId} --message "..."`, complain: complainWith(agentId, jobId) });

  /** What a person has to know of a hire before its words: what is wrong, and what waits for them. */
  function sayState(is) {
    say(`Who reads this hire: ${whoReads({ kind: is.kind, isSealed: true, sovguard: is.sovguard, runBy: is.runBy })}.`);
    runnerLines(is.runBy).forEach((line) => say(line));
    for (const h of is.held) say(`⚠️  ${h.code}: ${h.sentence}.${h.kind === 'file' ? ' It is a file.' : `\n   Read it: j41-dispatcher sealed show ${is.jobId} --message ${h.hash}`}\n   Let it through: j41-dispatcher sealed allow ${is.jobId} --message ${h.hash}`);
    const lines = [
      is.keysLost && sentenceOf(new HireError('HIRE_KEYS_LOST_THERE')), is.alarm && sentenceOf(new HireError(is.alarm)), is.code && sentenceOf(new HireError(is.code)),
      is.delivery?.code && (is.delivery.sentence ?? sentenceOf(new HireError(is.delivery.code))), is.dispute?.code && (is.dispute.sentence ?? sentenceOf(new HireError(is.dispute.code))),
    ].filter(Boolean);
    for (const line of new Set(lines)) say(`⚠️  ${line}`);
    if (is.dispute?.action && is.dispute.action !== 'pending') say(`${is.dispute.code ? 'What Junction41 shows as their answer' : 'The seller\'s answer to your dispute'}: ${{ refund: `${is.dispute.refundPercent} % of the money back`, rework: Number(is.dispute.reworkCost) > 0 ? `the work again for ${is.dispute.reworkCost} ${plain(is.dispute.currency)}` : 'the work again, for free', rejected: 'they reject it' }[is.dispute.action] ?? plain(is.dispute.action)}.`);
    if (is.isComputerGone) say(`⚠️  ${goneForBuyer(is, { ...commandsFor(is.jobId), now: now() })}.`);
    else if (is.kind === 'compute' || is.kind === 'model') say('Nobody answers in the chat of a computer or a model.');
    else if (is.status === 'delivered') say(`Nobody answers in the chat now, because the work was delivered. What you write is read once you send the work back: j41-dispatcher send-back ${agentId} ${is.jobId} --reason-file <file>`);
    if (is.reviewUntil && !is.isComputerGone) say(reviewLine(is.reviewUntil, { isRental: is.kind === 'compute', now: now() }));
    if (is.disputeFrom !== undefined) say(promisedLine(is.disputeFrom, { complain: complainWith(agentId, is.jobId), now: now() }));
    for (const a of is.asks) {
      say(`The seller asks for ${plain(a.amount)} ${plain(a.currency)} more. ${a.code ? sentenceOf(new HireError(a.code)) : `Agree and pay: j41-dispatcher extend ${agentId} ${is.jobId} --request ${a.rowId}`}`
        + `\nNo: j41-dispatcher sealed reject ${is.jobId} ${a.rowId} --agent ${agentId}`);
    }
  }

  return {
    orderLines,

    /**
     * Sends what there is to send, then shows the hire from `after` on. `out`: also gets the seller's files of what is shown. `wait`:
     * until the seller writes after this message, at most three minutes.
     */
    async chat(hire, { text, files = [], after = 0, out, wait = false, requestId }) {
      const sent = [];
      if (text !== undefined) needFit('chat', text); // before the files go
      if (files.length) sent.push(await buyer.sendFiles(hire, files, requestId && { id: `${requestId}-files` }));
      if (text !== undefined) sent.push(await buyer.say(hire, text, requestId && { id: requestId }));
      const unpaid = sent.find((x) => !x.sent && x.why === 'HIRE_NOT_PAID');
      if (unpaid) say(`The files wait here. ${SENTENCES.HIRE_NOT_PAID}. Pay: j41-dispatcher pay ${agentId} ${hire.jobId}`);
      const waits = sent.find((x) => !x.sent && x !== unpaid);
      if (waits) throw new HireError('HIRE_NOT_SENT_YET', { why: waits.why, laterMs: waits.laterMs ?? undefined });
      const last = sent.findLast((x) => x.sent) ?? null;
      const from = last?.no ?? null;
      let until = now() + (wait ? WAIT_MS : 0);
      let state;
      let messages;
      let reply;
      for (;;) {
        state = await buyer.state(hire, await buyer.view(hire));
        if (state.isSellerAway) until = 0;
        messages = [];
        for await (const e of entriesOf(hire, Math.max(0, after))) messages.push(e);
        reply = from === null ? null : messages.find((e) => e.by === 'seller' && e.no > from && (e.kind === 'chat' || e.kind === 'delivery')) ?? null;
        if (reply || now() >= until) break;
        await sleep(EVERY_MS);
      }
      const warning = await warnings?.one(hire.facts().to);
      if (markOf(warning)) say(`The seller: ${markOf(warning)}`);
      sayState(state);
      messages.forEach(showEntry);
      const theirs = messages.filter((e) => e.by === 'seller').flatMap((e) => e.files ?? []);
      const saved = out === undefined ? null : await saveFiles(hire, theirs, out);
      for (const f of saved ?? []) savedLines(f, hire.jobId).forEach(say);
      return result(hire, 'JOB_CHAT', {
        status: state.status, sent: last && { no: from, hash: last.hash }, ...(unpaid ? { filesWait: 'HIRE_NOT_PAID' } : {}), messages: messages.map(dataOf), next: messages.at(-1)?.no ?? after, state, ...warningFields(warning),
        ...(saved ? { saved } : {}), ...(wait ? { sellerReply: reply && { no: reply.no, content: reply.text ?? null }, timedOut: !reply } : {}),
      });
    },

    /** How the hire stands, without its words. */
    async state(hire) {
      const is = await buyer.state(hire, await buyer.view(hire));
      sayState(is);
      return is;
    },

    /** The delivery that counts, its words and its files. */
    async artifacts(hire, { out }) {
      const job = await buyer.view(hire);
      await buyer.catchUp(hire, job);
      const d = await buyer.delivery(hire, job);
      if (d.code) {
        if (d.held) say(`Read it: j41-dispatcher sealed show ${hire.jobId} --message ${d.held}`);
        throw heldError(d);
      }
      if (d.flagged) say('⚠️  SovGuard isn\'t sure about the words of this delivery: they may be there to trick you, or whoever reads them for you.');
      if (d.check) say(`About the words of this delivery: ${CHECKS[d.check]}.`);
      const files = await saveFiles(hire, d.files, out);
      const notice = d.text ? await saveText(d.text, out, 'notice.txt') : null; // as with a hire that Junction41 can read
      if (d.text) say(marked(d.text));
      for (const f of files) savedLines(f, hire.jobId).forEach(say);
      const bad = files.find((f) => f.code);
      if (bad) throw new HireError(bad.code, { sentence: bad.sentence });
      return result(hire, 'ARTIFACTS_WRITTEN', {
        isOpen: true, status: job.status, out: path.resolve(out), deliveryHash: d.hash, deliverySignedAt: d.signedAt, files: [...files, ...(notice ? [notice] : [])], noticeFile: notice && path.basename(notice.path), text: d.text, ...(d.flagged ? { flagged: true } : {}), ...(d.check ? { check: d.check } : {}),
      });
    },

    async sendBack(hire, reason) {
      done(await buyer.sendBack(hire, reason));
      say('✅ Sent back to the seller, with your reason.');
      return result(hire, 'SENT_BACK', { status: await statusOf(hire) });
    },
    async end(hire, reason) {
      done(await buyer.end(hire, reason));
      say('✅ The seller was asked to end the session and to bring what there is.');
      return result(hire, 'END_ASKED', { status: await statusOf(hire) });
    },
    async accept(hire) {
      done(await buyer.accept(hire));
      return result(hire, 'COMPLETED', { status: 'completed' });
    },
    /** The files for `ssh` in this folder, and the command that uses them: with the relay it asks for the place of now each time, so it stays the same. */
    async wayIn(hire, folder) {
      const is = await buyer.wayIn(hire, commandsFor(hire.jobId));
      const { host, port, user, fingerprint, keyFile, hostFile, isRelayed, isOther } = is;
      const { into, ssh } = saveSsh(hire, folder, is);
      if (isOther) say('The computer is reached in another way than when you asked before.');
      say(`   Get in:      ${ssh.command}`);
      say(`   Copy files:  ${ssh.copy} <file> ${ssh.name}:`);
      if (isRelayed) {
        say('   Both stay the same for the whole rental: each time they ask Junction41 where the computer is now.');
        say(ssh.shareIn ? '   One connection at a time goes to it. Leave your first window open, and every other ssh and scp goes through that one. Without it they come one after the other, and a few in a row wait some seconds.'
          : '   One connection at a time goes to it: end one before you start the next.');
      } else say('   If it doesn\'t answer any more, ask here again: its seller may have moved it.');
      say(`   The computer shows the key ${fingerprint}, and ssh refuses any other one.${isRelayed ? ' The way goes through Junction41\'s relay, which can\'t read it.' : ''}`);
      say(`   The files are in ${into}. ${keyFile.name} is the key to this computer: nobody else should have it.`);
      return result(hire, 'RENTAL_ACCESS', {
        how: 'ssh', command: ssh.command, config: ssh.file, name: ssh.name, host, port, user, fingerprint, folder: into, files: [keyFile.name, hostFile.name, path.basename(ssh.file)], relay: isRelayed, changed: isOther, wrote: true,
      });
    },
    /** What the file of `wayIn` starts for `ssh`: it joins the two (ssh-line.js). `input`, `output`: of this program. */
    async joinSsh(hire, folder, { input, output }) {
      let ssh = null;
      await joinSsh({
        input, output, sleep, isShared: () => Boolean(ssh?.shareIn),
        place: async () => {
          if (ssh) return buyer.relayOf(hire);
          const is = await buyer.wayIn(hire, commandsFor(hire.jobId));
          const saved = saveSsh(hire, folder, is);
          if (saved.isNew) throw new HireError('WAY_IN_NEW');
          ({ ssh } = saved);
          return { host: is.host, port: is.port };
        },
      });
    },
    /**
     * `isProven`, for data or a skill: Junction41 gets the proof of what was ordered and what came, and checks that. `isChecked` in the answer: it does. `saleCheck`: why it can't.
     */
    async dispute(hire, reason, { isProven = false } = {}) {
      let saleCheck;
      try { ({ saleCheck } = done(await buyer.openDispute(hire, reason, { isProven }))); } catch (e) {
        if (e.code !== 'SALE_PROOF_NEEDED') throw e;
        throw new HireError(e.code);
      }
      const { status, sale } = await buyer.view(hire).catch(() => ({ status: 'disputed', sale: null })); // it is open, whatever is answered now
      if (hire.kind === 'data') {
        const isChecked = isProven && !saleCheck && sale?.check !== null;
        const name = soldAs(hire);
        say(`✅ Dispute opened on ${hire.jobId}. Junction41 can't read your reason, and the seller can.`);
        if (saleCheck) say(`   ${plain(saleCheck.message)}`);
        else if (isChecked) say(`   Junction41 is checking the ${name} now. That takes a few minutes. What came of it: j41-dispatcher data-open ${agentId} ${hire.jobId}`);
        else say(`   Nobody checks the ${name}: the seller answers you.`);
        say(`   If the seller never answers, it can stay open. You can take it back until they have answered. After that this job can't be disputed again: j41-dispatcher dispute-withdraw ${agentId} ${hire.jobId}`);
        return result(hire, 'DISPUTED', { status, ...(isProven && { isChecked }), ...(saleCheck && { saleCheck }) });
      }
      say(`✅ Dispute opened on ${hire.jobId}. Junction41 knows that there is one, and can't read why. To show it and the seller single lines, with the proof of who wrote them: j41-dispatcher dispute show ${hire.jobId}`);
      say(`   If the seller never answers, it can stay open. You can take it back until they have answered. After that this job can't be disputed again: j41-dispatcher dispute-withdraw ${agentId} ${hire.jobId}`);
      const closes = whatCloses(null, hire.kind)?.complaint;
      if (closes) say(`   ${closes}`);
      return result(hire, 'DISPUTED', { status: 'disputed' });
    },
    async withdraw(hire) {
      done(await buyer.withdraw(hire));
      say('✅ The dispute is withdrawn. This job can\'t be disputed again.');
      return result(hire, 'WITHDRAWN', { status: await statusOf(hire) });
    },
    async cancel(hire) {
      done(await buyer.cancel(hire));
      say(`✅ Job ${hire.jobId} cancelled.`);
      return result(hire, 'CANCELLED', { status: 'cancelled' });
    },
    async note(hire, text) {
      const is = await buyer.note(hire, text);
      if (!is.sent) throw new HireError('HIRE_NOT_SENT_YET', { why: is.why, laterMs: is.laterMs ?? undefined });
      say('✅ Your private note is with the seller. Nobody else can read it. A public review stays public, and isn\'t part of it.');
      return result(hire, 'NOTE_SENT', { hash: is.hash });
    },

    /**
     * The same where the keys of the hire aren't here. `what`: 'accept' | 'dispute' | 'cancel' | 'withdraw'. No words can go with it, and
     * nobody can look at the delivery.
     */
    async withoutKeys(what, jobId) {
      await buyer.withoutKeys[what](jobId);
      say('✅ Done, without words: the keys of this hire aren\'t here.');
      return { code: { accept: 'COMPLETED', dispute: 'DISPUTED', cancel: 'CANCELLED', withdraw: 'WITHDRAWN' }[what], jobId, sealed: true, isWordless: true };
    },
  };
}

module.exports = { createBuyerCommands, orderLines };
