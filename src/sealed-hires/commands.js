'use strict';
/**
 * `j41-dispatcher sealed …`: what a person sees of sealed hires, from either side, and what they decide. It works over the hires' own folders, beside a
 * running dispatcher or without one; that one sees at its next look what was decided here. Only what it has in its memory is asked over
 * its control socket: the list with everything that waits, and `take-over`.
 *
 * `show` is the only place where a text of a hire is shown, and it goes to the terminal and nowhere else.
 */
const { HireError, sentenceOf, SENTENCES } = require('./errors');
const { kindOfJob, soldAs } = require('./kinds');
const { orderOf } = require('./order-check');
const { heldSentence } = require('./look-at');
const { saveFiles, savedLines } = require('./save-files');
const { whoReads } = require('../who-can-read');
const { markOrNotSaid, NOBODY_ASKED, warningFields } = require('../warning-mark');
const { announcedLines, heldLines, overLines, plain, sealedLines } = require('./show');
const { entryWords, orderWords } = require('./plain-words');
const { createEntries, dataOf, entriesOf } = require('./show-hire');

const ACTIONS = ['list', 'show', 'allow', 'refuse', 'approve', 'reject', 'take-over', 'keys-lost'];
const ID = /^[0-9a-zA-Z-]{1,64}$/;
const HASH = /^[0-9a-f]{64}$/;
const STORED = /^[0-9a-f]{32}$/;

class CommandError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CommandError';
    this.code = code;
  }
}
const wrong = (code, message) => new CommandError(code, message);

/**
 * @param {object} o
 * @param {(cmd: object) => Promise<object>} o.sendCommand - to the running dispatcher; rejects when there is none
 * @param {() => string[]} o.agentIds
 * @param {(id: string) => object|null} o.partsOf - service.of() for that sovagent, null when it can't take hires
 * @param {(question: string) => Promise<boolean>} o.askYes
 * @param {(line: string) => void} o.out
 * @param {object} [o.warnings] - what is noted about the other side (warning-mark.js)
 * @param {(agentId: string, id: string) => boolean} [o.isSkill] - does this sovagent sell it as a skill? It throws where its catalog can't be read
 */
function createSealedCommands({ sendCommand, agentIds, partsOf, askYes, out, warnings = null, isSkill = () => false }) {
  /** What the running dispatcher says, or null when none runs, or one that doesn't know sealed hires. */
  async function live() {
    try {
      const said = await sendCommand({ action: 'sealed' });
      return Array.isArray(said?.hires) ? said : null;
    } catch { return null; }
  }

  const needId = (id, what = 'job') => { if (!ID.test(String(id ?? ''))) throw wrong('HIRE_VALUE', `Name the ${what}: its number stands in j41-dispatcher sealed list.`); return id; };
  function needParts(agentId) {
    const p = agentIds().includes(agentId) ? partsOf(agentId) : null;
    if (!p) throw wrong('AGENT_NOT_FOUND', `There is no sovagent ${plain(agentId)} here with a VerusID and a key.`);
    return p;
  }

  /** Whose job it is: the one that was named, the one with its folder, or the one that the running dispatcher has it for. */
  async function find(jobId, agentId) {
    needId(jobId);
    if (agentId) return needParts(agentId);
    const ids = agentIds();
    const has = ids.map(partsOf).find((p) => p?.sealed.list().some((h) => h.jobId === jobId));
    if (has) return has;
    const row = (await live())?.hires.find((h) => h.jobId === jobId);
    if (row) return needParts(row.agentId);
    if (ids.length === 1) return needParts(ids[0]);
    throw wrong('HIRE_UNKNOWN', 'No sealed hire with this number is known here. Name the sovagent too: --agent <id>');
  }

  /** The job as Junction41 has it, or null where it is somebody else's. */
  async function jobAt(p, jobId) {
    try { return await p.sealed.junction41().job(jobId); } catch (e) { if (e?.statusCode !== 403) throw e; }
    return null;
  }
  /** The order, from its view at Junction41. */
  async function orderAt(p, jobId) {
    const job = await jobAt(p, jobId);
    if (job?.sealed && job.buyerVerusId === p.seller.me.iAddress) throw new HireError('HIRE_FOLDER_NONE');
    if (!job?.sealed || job.sellerVerusId !== p.seller.me.iAddress) throw wrong('HIRE_UNKNOWN', 'Junction41 has no sealed hire with this number for this sovagent.');
    return { job, ...orderOf(job) };
  }
  const mine = (p, jobId) => {
    const hire = p.sealed.byJob(jobId);
    if (hire && hire.role !== 'seller') throw new HireError('HIRE_WRONG_SIDE');
    return hire;
  };
  const either = (p, jobId) => p.sealed.byJob(jobId) ?? needHire(p, jobId);
  const needHire = (p, jobId) => { const hire = mine(p, jobId); if (!hire) throw wrong('HIRE_NOT_TAKEN', 'This hire isn\'t taken here, so there is nothing in it to decide. Look at the order: j41-dispatcher sealed show <job>'); return hire; };

  /** An order for a skill is written as one for data is, so before it is taken only the seller's catalog says which it is. */
  const wantedAs = (p, text) => { try { return isSkill(p.agentInfo.id, JSON.parse(text).dataset) ? 'skill' : 'data'; } catch { return 'data'; } };

  const timeOf = (t) => `${new Date(t * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  const noted = async (line, role = 'seller') => warnings?.one(role === 'seller' ? line.from : line.to);
  /** `kind`: of the hire, and `sold`: what it was, in the words of who-can-read.js. */
  function showLine(p, line, jobId, { role = 'seller', guard = null, warning, kind, sold } = {}) {
    out(`Sealed hire ${jobId}, ${role === 'seller' ? `from ${line.from}` : `ordered from ${line.to}`}`);
    const mark = markOrNotSaid(warning, role === 'seller' ? 'buyer' : 'seller');
    if (mark) out(`  ${mark}`);
    out(`  listing ${plain(line.service)}, ${line.amount} ${line.currency}, ordered ${timeOf(line.ts)}${line.deadline ? `, wanted by ${timeOf(line.deadline)}` : ''}`);
    out(`  ${whoReads({ kind: sold, isSealed: true, sovguard: p.sovguard.readsIn({ role, line, guard, kind }), side: role })}`);
  }

  /** Buyer and seller may both be sovagents of this computer. Then a person reads whose side this is, and how to see the other one. */
  function sideLine(p, line, jobId, role) {
    const other = agentIds().find((id) => {
      const its = id === p.agentInfo.id ? null : partsOf(id);
      return its && (its.sealed.byJob(jobId) || (role === 'buyer' && its.seller.me.iAddress === line.to)); // a seller has no folder before it is taken
    });
    if (!other) return;
    const [mine, theirs] = role === 'buyer' ? ['buyer', 'seller'] : ['seller', 'buyer'];
    out(`  This is the side of the ${mine}, ${plain(p.agentInfo.id)}. The ${theirs}, ${plain(other)}, is on this computer too: j41-dispatcher sealed show ${jobId} --agent ${other}`);
  }

  const DO = {
    async list({ json }) {
      const said = await live();
      const here = said ? [] : agentIds().flatMap((agentId) => (partsOf(agentId)?.sealed.list() ?? []).map((h) => ({ ...h, agentId })));
      // What SovGuard holds back lies in the folder of the hire, so it is said while the dispatcher is off too.
      const heldIn = async (h) => ((await partsOf(h.agentId)?.sealed.byJob(h.jobId)?.notes())?.held ?? []).map(({ hash, kind, code = 'SOVGUARD_STOPPED', why = null }) => ({ stored: hash, kind, code, why }));
      const bare = await Promise.all((said ? said.hires : here.filter((h) => h.role !== 'buyer').map((h) => ({ jobId: h.jobId, agentId: h.agentId, code: h.code ?? null, sealed: true }))).map(async (h) => ({ ...h, held: await heldIn(h) })));
      const hires = await (warnings ?? NOBODY_ASKED).add(bare, (h) => h.buyer);
      const bought = said ? said.bought ?? [] : here.filter((h) => h.role === 'buyer').map(({ jobId, agentId, at }) => ({ jobId, agentId, at, sealed: true }));
      const limits = agentIds().flatMap((agentId) => partsOf(agentId)?.sovguard?.limits?.() ?? []);
      if (json) { out(JSON.stringify({ isLive: Boolean(said), hires, bought, announced: said?.announced ?? null, limits }, null, 2)); return; }
      const showBought = () => {
        for (const line of limits) out(`⚠️  ${line}.`);
        if (bought.length) out(`\nBought from here (${bought.length}):`);
        for (const h of bought) out(`  ${h.jobId ?? '(no number yet)'}  buyer=${plain(h.agentId)}   Read it: j41-dispatcher sealed show ${h.jobId ?? '<job>'}`);
      };
      if (said) {
        for (const line of announcedLines(said.announced)) out(line);
        out('');
        const lines = sealedLines(hires);
        for (const line of [...(lines.length ? lines : ['No sealed hires.']), ...overLines(hires)]) out(line);
        showBought();
        return;
      }
      out(`The dispatcher isn't running, so nothing is known but what lies on this computer: ${hires.length ? `${hires.length} sealed hire(s).` : 'no sealed hires.'}`);
      for (const h of hires) for (const line of [`  ${h.jobId ?? '(no number yet)'}  agent=${h.agentId}${h.code ? `  ${h.code}: ${SENTENCES[h.code]}` : ''}`, ...heldLines(h)]) out(line);
      showBought();
    },

    /**
     * The hire as this side has it, for the buyer and for the seller: the order, and all that was written since. `message`: one that
     * SovGuard holds back, for whoever has to decide. `files`: a folder that the other side's files are saved in.
     */
    async show({ id, agent, message, json, files }) {
      const p = await find(id, agent);
      const hire = p.sealed.byJob(id);
      const { showEntry, showText } = createEntries(hire?.role ?? 'seller', json ? () => {} : out);
      const say = json ? () => {} : out;
      if (!hire) {
        const { job, text, order, line } = await orderAt(p, id);
        const kind = kindOfJob(job);
        const opened = await p.sealed.openOrder({ line: text, order, intakeKeys: await p.announcer.keys(), kind, isAllowed: true });
        const warning = await noted(line);
        if (json) { out(JSON.stringify({ jobId: id, sealed: true, role: 'seller', agentId: p.agentInfo.id, isTaken: false, line, ...warningFields(warning), text: opened.text, entries: [] }, null, 2)); return; }
        showLine(p, line, id, { warning, kind, sold: kind === 'data' ? wantedAs(p, opened.text) : job.serviceType });
        sideLine(p, line, id, 'seller');
        out('  It isn\'t taken. What the buyer writes here was sealed for this sovagent, and nobody has checked it for you.');
        showText('the order', orderWords(kind, opened.text));
        out(`\nTake it all the same: j41-dispatcher sealed allow ${id} --agent ${p.agentInfo.id}\nRefuse it: j41-dispatcher sealed refuse ${id} --agent ${p.agentInfo.id}`);
        return;
      }
      if (message !== undefined) {
        if (STORED.test(message)) { // a file: what is in it isn't shown before a person lets it through
          const held = (await hire.notes()).held.find((x) => x.hash === message);
          if (!held) throw new HireError('HIRE_MESSAGE_NONE');
          if (json) out(JSON.stringify({ jobId: id, sealed: true, role: hire.role, agentId: p.agentInfo.id, file: { stored: message, code: held.code, why: held.why ?? null } }, null, 2));
          else out(`A file, held back, ${held.code}: ${heldSentence(held.code, held.why)}.\nLet it through: j41-dispatcher sealed allow ${id} --message ${message}`);
          return;
        }
        if (!HASH.test(message)) throw new HireError('HIRE_VALUE', { field: 'message' });
        const found = await hire.find(message, { isHeldToo: true });
        const e = found && entryWords(hire, found);
        if (!e) throw new HireError('HIRE_MESSAGE_NONE');
        if (json) { out(JSON.stringify({ jobId: id, sealed: true, role: hire.role, agentId: p.agentInfo.id, entries: [dataOf(e)] }, null, 2)); return; }
        showEntry(e);
        out(`\nLet it through: j41-dispatcher sealed allow ${id} --message ${message}`);
        return;
      }
      const line = hire.facts();
      const text = orderWords(hire.kind, hire.orderText());
      const warning = await noted(line, hire.role);
      if (!json) { showLine(p, line, id, { role: hire.role, guard: hire.guard, warning, kind: hire.kind, sold: soldAs(hire) }); sideLine(p, line, id, hire.role); showText('the order', text); }
      const entries = [];
      if (hire.isAccepted) for await (const e of entriesOf(hire)) { entries.push(e); showEntry(e); }
      else say(`\n${hire.role === 'buyer' ? 'The seller hasn\'t taken it yet, or their answer wasn\'t checked here yet.' : 'It has no messages yet.'}`);
      const theirs = entries.filter((e) => e.by && e.by !== hire.role).flatMap((e) => e.files ?? []);
      const saved = files === undefined ? null : await saveFiles(hire, theirs, files);
      for (const f of saved ?? []) savedLines(f, id).forEach(say);
      if (json) out(JSON.stringify({ jobId: id, sealed: true, role: hire.role, agentId: p.agentInfo.id, isTaken: hire.isAccepted, line, ...warningFields(warning), text, entries: entries.map(dataOf), ...(saved ? { saved } : {}) }, null, 2));
    },

    async allow({ id, agent, message }) {
      const p = await find(id, agent);
      if (message !== undefined) {
        const hire = either(p, id);
        await hire.allow(message);
        out(hire.role === 'buyer' ? 'It goes through. The next look at this hire shows it.' : 'It goes through. A running dispatcher hands it on at its next look.');
        return;
      }
      await decide(p, id, 'allow');
      out('SovGuard doesn\'t hold this order back any more. A running dispatcher takes it at its next look, if everything else is right.');
    },
    async refuse({ id, agent }) {
      await decide(await find(id, agent), id, 'refuse');
      out('This order isn\'t taken, now or later. A running dispatcher declines it at its next look, and the buyer reads that you said no. Nothing was paid.');
    },

    approve: (o) => answerAsk(o, true),
    reject: (o) => answerAsk(o, false),

    /** Tells the seller of a hire that was bought here that its keys are lost. It can't be taken back, so it is only done when a person says so. */
    async 'keys-lost'({ id, agent, yes }) {
      needId(id);
      if (!agent) throw wrong('HIRE_VALUE', 'Name the sovagent that bought it: --agent <id>');
      const p = needParts(agent);
      const job = await jobAt(p, id);
      if (!job?.sealed || job.buyerVerusId !== p.sealed.me.iAddress) throw wrong('HIRE_UNKNOWN', 'This sovagent didn\'t buy a sealed hire with this number.');
      if (!yes && !await askYes('\n  The seller is told that the keys of this hire are lost here. From then on nothing can be read or written in it from this side, also if the folder comes back.\n  Tell them? (y/N) ')) {
        out('Nothing was sent.');
        return;
      }
      await p.sealed.lose({ ref: job.jobHash, jobId: id });
      out('The seller knows it now. The hire can still be accepted, disputed and refunded, without words (--without-keys).');
    },

    async 'take-over'({ id, yes }) {
      needParts(id);
      if (!yes && !await askYes(`\n  Orders for ${id} are sealed for another dispatcher now. From here on they would be sealed for this one, and what that one hasn't taken yet can't be opened by anybody else.\n  Take over? (y/N) `)) {
        out('Nothing was changed.');
        return;
      }
      let said;
      try { said = await sendCommand({ action: 'sealed-take-over', agentId: id }); } catch { throw wrong('NOT_RUNNING', 'The dispatcher isn\'t running. Start it first: j41-dispatcher start'); }
      if (said?.isAnnounced) out(`${id} takes sealed hires with this dispatcher from now on.`);
      else throw wrong(said?.code ?? 'NOT_ANNOUNCED', `${id} doesn't take sealed hires here: ${announcedLines([{ agentId: id, isAnnounced: false, code: said?.code }])[0].split(': ').slice(1).join(': ')}.`);
    },
  };

  async function decide(p, jobId, said) {
    if (mine(p, jobId)) throw wrong('HIRE_TAKEN', 'This hire is taken already. To end it, answer what the buyer opens, or give the money back: j41-dispatcher respond-dispute');
    const { job, line } = await orderAt(p, jobId);
    if (job.status !== 'requested') throw wrong('HIRE_NOT_WAITING', 'This order doesn\'t wait for an answer any more.');
    await p.book.decide({ ref: job.jobHash, ts: line.ts, jobId }, said);
  }

  async function answerAsk({ id, row, agent }, isYes) {
    const p = await find(id, agent);
    const bought = p.sealed.byJob(id);
    if (bought?.role === 'buyer') {
      await p.buyer.catchUp(bought, await p.buyer.view(bought));
      if (isYes) {
        const { amount, currency } = await p.buyer.agree(bought, needId(row, 'request'));
        out(`Agreed: ${amount} ${currency} more. Pay it: j41-dispatcher extend ${p.agentInfo.id} ${id} --request ${row}`);
      } else {
        await p.buyer.decline(bought, needId(row, 'request'));
        out('Rejected: the seller doesn\'t get more money.');
      }
      return;
    }
    const { amount, currency } = await p.seller.decideAsk(needHire(p, id), needId(row, 'request'), isYes);
    out(isYes ? `Approved: the buyer can pay ${amount} ${currency} for more work now.` : `Rejected: the buyer's ${amount} ${currency} for more work isn't taken.`);
  }

  /** Runs one. Throws an error with a `code` and one sentence. */
  return async function run(action, options) {
    if (!ACTIONS.includes(action)) throw wrong('UNKNOWN_ACTION', `j41-dispatcher sealed ${ACTIONS.join(' | ')}`);
    await DO[action](options);
  };
}

module.exports = { createSealedCommands, ACTIONS };
