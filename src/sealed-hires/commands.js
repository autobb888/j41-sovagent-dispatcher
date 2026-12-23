'use strict';
/**
 * `j41-dispatcher sealed …`: what a person sees of sealed hires, and what they decide. It works over the hires' own folders, beside a
 * running dispatcher or without one; that one sees at its next look what was decided here. Only what it has in its memory is asked over
 * its control socket: the list with everything that waits, and `take-over`.
 *
 * `show` is the only place where a text of a hire is shown, and it goes to the terminal and nowhere else.
 */
const { HireError, sentenceOf, SENTENCES } = require('./errors');
const { orderOf } = require('./order-check');
const { withdrawDispute } = require('./disputes');
const { announcedLines, plain, readBy, sealedLines } = require('./show');

const ACTIONS = ['list', 'show', 'allow', 'refuse', 'approve', 'reject', 'withdraw', 'take-over'];
const ID = /^[0-9a-zA-Z-]{1,64}$/;
const HASH = /^[0-9a-f]{64}$/;
const PAGE = 100;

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
 */
function createSealedCommands({ sendCommand, agentIds, partsOf, askYes, out }) {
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

  /** Its view at Junction41. */
  async function viewOf(p, jobId) {
    let job = null;
    try { job = await p.sealed.junction41().job(jobId); } catch (e) { if (e?.statusCode !== 403) throw e; } // somebody else's
    if (!job?.sealed || job.sellerVerusId !== p.seller.me.iAddress) throw wrong('HIRE_UNKNOWN', 'Junction41 has no sealed hire with this number for this sovagent.');
    return job;
  }
  const orderAt = async (p, jobId) => { const job = await viewOf(p, jobId); return { job, ...orderOf(job) }; };
  const mine = (p, jobId) => {
    const hire = p.sealed.byJob(jobId);
    if (hire && hire.role !== 'seller') throw new HireError('HIRE_WRONG_SIDE');
    return hire;
  };
  const needHire = (p, jobId) => { const hire = mine(p, jobId); if (!hire) throw wrong('HIRE_NOT_TAKEN', 'This hire isn\'t taken here, so there is nothing in it to decide. Look at the order: j41-dispatcher sealed show <job>'); return hire; };

  function showLine(line, jobId) {
    out(`Sealed hire ${jobId}, from ${line.from}`);
    out(`  listing ${plain(line.service)}, ${line.amount} ${line.currency}, ordered ${new Date(line.ts * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`
      + `${line.deadline ? `, wanted by ${new Date(line.deadline * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC` : ''}`);
    out(`  ${readBy({ toBuyer: line.sovguardToBuyer, toSeller: line.sovguardToSeller })}`);
  }
  const showText = (who, text) => { out(`\n── ${who} ──`); out(plain(text)); };

  const WHO = { buyer: 'the buyer', seller: 'your sovagent' };
  function showEntry(e) {
    const who = WHO[e.by] ?? 'Junction41';
    if (e.event) { out(`\n── ${e.no}. ${who}: ${plain(e.event).replace(/_/g, ' ')} ──`); return; }
    if (e.code) { out(`\n── ${e.no}. ${who}: ${e.code}: ${sentenceOf({ code: e.code })} ──`); if (e.hash) out(`   Its number: ${e.hash}`); return; }
    const price = e.about?.amount ? `, ${plain(e.about.amount)} ${plain(e.about.currency ?? '')}` : '';
    showText(`${e.no}. ${who}: ${plain(e.kind).replace(/_/g, ' ')}${price}`, e.text ?? '');
    for (const f of e.files ?? []) out(`   file: ${plain(f.name)} (${f.size} bytes)`);
  }

  const DO = {
    async list({ json }) {
      const said = await live();
      const hires = said ? said.hires : agentIds().flatMap((agentId) => (partsOf(agentId)?.sealed.list() ?? []).filter((h) => h.role !== 'buyer').map((h) => ({ jobId: h.jobId, agentId, code: h.code ?? null, sealed: true })));
      if (json) { out(JSON.stringify({ isLive: Boolean(said), hires, announced: said?.announced ?? null }, null, 2)); return; }
      if (said) {
        for (const line of announcedLines(said.announced)) out(line);
        out('');
        const lines = sealedLines(hires);
        for (const line of lines.length ? lines : ['No sealed hires.']) out(line);
        return;
      }
      out(`The dispatcher isn't running, so nothing is known but what lies on this computer: ${hires.length ? `${hires.length} sealed hire(s).` : 'no sealed hires.'}`);
      for (const h of hires) out(`  ${h.jobId ?? '(no number yet)'}  agent=${h.agentId}${h.code ? `  ${h.code}: ${SENTENCES[h.code]}` : ''}`);
    },

    /** The order, and what was written since. `message`: one that SovGuard holds back, for whoever has to decide. */
    async show({ id, agent, message }) {
      const p = await find(id, agent);
      const hire = mine(p, id);
      if (!hire) {
        const { text, order, line } = await orderAt(p, id);
        const opened = await p.sealed.openOrder({ line: text, order, intakeKeys: await p.announcer.keys(), isAllowed: true });
        showLine(line, id);
        out('  It isn\'t taken. What the buyer writes here was sealed for this sovagent, and nobody has checked it for you.');
        showText('the order', opened.text);
        out(`\nTake it all the same: j41-dispatcher sealed allow ${id} --agent ${p.agentInfo.id}   Refuse it: j41-dispatcher sealed refuse ${id} --agent ${p.agentInfo.id}`);
        return;
      }
      if (message !== undefined) {
        if (!HASH.test(message)) throw new HireError('HIRE_VALUE', { field: 'message' });
        const e = await hire.find(message, { isHeldToo: true });
        if (!e) throw new HireError('HIRE_MESSAGE_NONE');
        showEntry(e);
        out(`\nLet it through: j41-dispatcher sealed allow ${id} --message ${message}`);
        return;
      }
      showLine(hire.facts(), id);
      showText('the order', hire.orderText());
      for (let after = 0, more = true; more;) {
        const page = await hire.history({ after, limit: PAGE });
        page.entries.forEach(showEntry);
        more = page.more && page.next > after;
        after = page.next;
      }
    },

    async allow({ id, agent, message }) {
      const p = await find(id, agent);
      if (message !== undefined) {
        await needHire(p, id).allow(message);
        out('It goes through. A running dispatcher hands it on at its next look.');
        return;
      }
      await decide(p, id, 'allow');
      out('SovGuard doesn\'t hold this order back any more. A running dispatcher takes it at its next look, if everything else is right.');
    },
    async refuse({ id, agent }) {
      await decide(await find(id, agent), id, 'refuse');
      out('This order isn\'t taken, now or later. Junction41 has no way to say no to an order, so the buyer sees that nobody took it, and can cancel it. Nothing was paid.');
    },

    approve: (o) => answerAsk(o, true),
    reject: (o) => answerAsk(o, false),

    async withdraw({ id, agent }) {
      const p = await find(id, agent);
      const job = await viewOf(p, id);
      const { isDone, why } = await withdrawDispute({ seller: p.seller, job });
      out(isDone ? 'The dispute is withdrawn.' : `It is written down, and goes out as soon as it can (${why}).`);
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
