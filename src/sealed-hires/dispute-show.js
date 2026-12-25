'use strict';
/**
 * `j41-dispatcher dispute show <job> [lines…]`: single lines of a sealed hire in its dispute, for its buyer and its seller. Without
 * lines it says what both have shown, checked here, and what can be shown. With them it shows these to Junction41 and to the other
 * side, once a person has said yes (`--yes` for a program). See shown-lines.js.
 */
const { HireError } = require('./errors');
const { CHECKS, heldSentence } = require('./look-at');
const { marked, plain } = require('./show');
const { createEntries } = require('./show-hire');
const { createShownLines, ORDER, SAYS } = require('./shown-lines');

const ID = /^[0-9a-zA-Z-]{1,64}$/;
const PREVIEW = 90;
/** The same words as on the hire's page of the website. */
const UNCHECKED = 'Nobody has checked whether the other side could read it.';

const wrong = (code, sentence) => new HireError(code, { sentence });
const minute = (t) => { const at = new Date(t); return Number.isNaN(at.getTime()) ? 'an unknown time' : `${at.toISOString().slice(0, 16).replace('T', ' ')} UTC`; };
const preview = (text) => { const line = plain(text).split('\n').find((l) => l.trim()) ?? ''; return line.length > PREVIEW || plain(text).trim() !== line.trim() ? `${line.slice(0, PREVIEW)} …` : line; };

/**
 * @param {object} o
 * @param {() => string[]} o.agentIds
 * @param {(id: string) => object|null} o.partsOf - service.of() for that sovagent
 * @param {(question: string) => Promise<boolean>} o.askYes
 * @param {(line: string) => void} o.out
 */
function createDisputeShow({ agentIds, partsOf, askYes, out, now }) {
  /** Whose hire it is: the one that was named, or the one that has its keys here. */
  async function find(jobId, agentId) {
    if (!ID.test(String(jobId ?? ''))) throw wrong('HIRE_VALUE', 'Name the hire: its number stands in j41-dispatcher sealed list');
    if (agentId !== undefined && !agentIds().includes(agentId)) throw wrong('AGENT_NOT_FOUND', 'There is no sovagent with this name here');
    const ids = agentId === undefined ? agentIds() : [agentId];
    const here = ids.map((id) => ({ id, p: partsOf(id) })).filter(({ p }) => p);
    const [has, other] = here.filter(({ p }) => p.sealed.list().some((h) => h.jobId === jobId));
    if (other) throw wrong('AGENT_NEEDED', `Both sides of this hire are here. Say for which one: --agent ${has.id} or --agent ${other.id}`);
    if (has) return { ...has, hire: has.p.sealed.byJob(jobId) };
    if (here.length !== 1) throw wrong('HIRE_UNKNOWN', 'No sealed hire with this number is known here. Name the sovagent too: --agent <id>');
    const job = await here[0].p.sealed.junction41().job(jobId);
    if (!job) throw wrong('HIRE_UNKNOWN', 'Junction41 has no hire with this number for this sovagent');
    throw job.sealed ? new HireError('HIRE_FOLDER_NONE') : wrong('NOT_A_SEALED_HIRE', SAYS.NOT_A_SEALED_HIRE);
  }

  /** All that was shown, with what is wrong beside it. */
  function sayShown({ shown, problems }, { id, role }) {
    const WHO = { buyer: role === 'buyer' ? 'you' : 'the buyer', seller: role === 'seller' ? 'you' : 'the seller' };
    out(shown.length ? `\nShown until now (${shown.length}):` : '\nNothing was shown until now.');
    for (const s of shown) {
      const by = WHO[s.shownBy] ?? 'somebody that Junction41 doesn\'t name';
      const about = problems.filter((x) => x.item === s);
      if (!s.holds) {
        out(`\n── ${plain(s.line)}. ${s.holds === null ? 'can\'t be read' : 'NOT PROVEN'}: shown by ${by}, says Junction41 ──`);
      } else {
        const price = s.about?.amount ? `, ${plain(s.about.amount)} ${plain(s.about.currency ?? '')}` : '';
        if (s.flagged) out('\n   SovGuard isn\'t sure about the next one: it may be there to trick you, or whoever reads it for you.');
        if (Object.hasOwn(CHECKS, String(s.check))) out(`\n   About the next one: ${CHECKS[s.check]}.`);
        out(`\n── ${plain(s.line)}. ${WHO[s.by]} wrote: ${plain(s.kind).replace(/_/g, ' ')}${price} ──`);
        out(s.code ? `(${s.code}: ${heldSentence(s.code, s.why)}.${s.hash ? ` Read it: j41-dispatcher sealed show ${id} --message ${s.hash}` : ''})` : marked(s.text));
        out(`   The proof holds, checked here: ${WHO[s.by]} wrote it. It came to Junction41 on ${minute(s.storedAt)}, says Junction41${Math.abs(Date.parse(s.storedAt) - s.ts * 1000) > 600_000 ? `; its writer's clock said ${minute(s.ts * 1000)}` : ''}. Shown by ${by} on ${minute(s.shownAt)}.${s.isReadUnchecked ? ` ${UNCHECKED}` : ''}`);
      }
      for (const { sentence } of about) out(`   ⚠️  ${sentence}.`);
    }
    const others = problems.filter((x) => !x.item);
    if (others.length) out('');
    for (const { code, sentence } of others) out(`⚠️  ${code}: ${sentence}.`);
  }

  /** What can be shown, each with its number. */
  function sayLines(lines, { id, agentId, role, isOpen }) {
    const WHO = { buyer: role === 'buyer' ? 'you' : 'the buyer', seller: role === 'seller' ? 'you' : 'the seller' };
    out(`\n${isOpen ? 'What you can show' : 'What could be shown while the dispute was open'}: your own lines and the other side's.`);
    for (const l of lines) {
      const what = l.cant ? SAYS[l.cant] : l.code ? `held back, ${l.code}: ${heldSentence(l.code, l.why)}. Read it: j41-dispatcher sealed show ${id} --message ${l.hash}` : preview(l.text);
      out(`  ${String(l.line).padStart(5)}  ${WHO[l.by] ?? 'somebody'}, ${plain(l.kind ?? 'message').replace(/_/g, ' ')}: ${what}${l.isShown ? '   [shown]' : ''}`);
    }
    if (lines.some((l) => l.kind === 'file' || l.about?.manifest)) out('  Which file was delivered can\'t be proven to Junction41. You can show what was written about it.');
    if (isOpen) out(`\nShow some: j41-dispatcher dispute show ${id} <number> <number> …  --agent ${agentId}   All of a long one: j41-dispatcher sealed show ${id}`);
  }

  /** For a program. A text that SovGuard holds back isn't in it. */
  const shownData = ({ line, hash, by, kind, ts, text, about, holds, code, why, flagged, check, isReadUnchecked, shownBy, shownAt, storedAt }) => ({
    line, hash, holds, by, kind, text, ...(about?.amount ? { amount: about.amount, currency: about.currency } : {}), storedAt, ts, shownBy, shownAt,
    ...(code ? { code, ...(why ? { why } : {}) } : {}), ...(flagged ? { flagged: true } : {}), ...(check ? { check } : {}), ...(isReadUnchecked ? { isReadUnchecked } : {}),
  });
  const lineData = ({ line, hash = null, by = null, kind = null, at, ts = null, text = null, code, why, cant, isShown }) => ({
    line, hash, by, kind, at, ts, text, canShow: !cant, isShown, ...(cant || code ? { code: cant ?? code } : {}), ...(why ? { why } : {}),
  });

  /** @param {{id: string, lines?: string[], agent?: string, yes?: boolean, json?: boolean}} o */
  return async function run({ id, lines: names = [], agent, yes = false, json = false }) {
    if (json && names.length && !yes) throw wrong('JSON_REQUIRES_YES', '--json requires --yes');
    const { id: agentId, p, hire } = await find(id, agent);
    if (!hire.isAccepted) throw new HireError('HIRE_NOT_ACCEPTED');
    const { role } = hire;
    const other = role === 'buyer' ? 'the seller' : 'the buyer';
    const junction41 = p.sealed.junction41();
    const status = (await junction41.job(id))?.status ?? null;
    const isOpen = status === 'disputed';
    const does = createShownLines({ hire, junction41, lookAt: p.sovguard.lookAt, now });
    const is = await does.look();
    const problems = is.problems.map(({ item, ...x }) => x);
    const about = { jobId: id, agentId, sealed: true, role, status, isOpen };

    if (!names.length) {
      if (json) { out(JSON.stringify({ ok: true, code: 'DISPUTE_LINES', ...about, shown: is.shown.map(shownData), problems, lines: is.lines.map(lineData) }, null, 2)); return; }
      out(`Sealed hire ${id}, ${role === 'buyer' ? 'which you bought' : 'which you sold'}. ${isOpen ? 'Its dispute is open.' : `No dispute is open about it (${plain(status ?? 'unknown')}).`}`);
      out('Junction41 can\'t read it. In a dispute either side can show single lines. Junction41 can read those then, says when they came, and judges nothing.');
      sayShown(is, { id, role });
      sayLines(is.lines, { id, agentId, role, isOpen });
      return;
    }

    if (!isOpen) throw wrong('NO_OPEN_DISPUTE', SAYS.NO_OPEN_DISPUTE);
    const picked = await does.pick(is.lines, names);
    if (!json) {
      const { showEntry, showText } = createEntries(role, out);
      out(`These lines of the sealed hire ${id}:`);
      for (const l of picked) {
        if (l.line === ORDER) showText(`order. ${role === 'buyer' ? 'you' : 'the buyer'}: the order`, l.text); else showEntry(l);
        if (l.isShown) out('   This one was shown already.');
      }
      const one = picked.length === 1;
      out(`\nJunction41 and ${other} can read ${one ? 'this line' : `these ${picked.length} lines`} from then on, for good: nobody can take ${one ? 'it' : 'them'} back. The proof of who wrote ${one ? 'it' : 'each'} goes with ${one ? 'it' : 'them'}.`);
      out('Nothing else in this hire becomes readable.');
    }
    if (!yes && !await askYes(`Show ${picked.length === 1 ? 'it' : 'them'}? (y/N) `)) { out('Nothing was shown.'); return; }
    const shown = await does.show(picked).catch((e) => {
      if (!json && e.shown?.length) out(`Shown before it stopped: ${e.shown.map((s) => s.line).join(', ')}.`);
      throw e;
    });
    if (json) {
      out(JSON.stringify({ ok: true, code: 'LINES_SHOWN', ...about, reads: ['junction41', role === 'buyer' ? 'seller' : 'buyer'], lines: shown.map((s, i) => ({ ...s, wasShown: picked[i].isShown, ...(picked[i].heldFor ? { heldFor: picked[i].heldFor } : {}) })), problems }, null, 2));
      return;
    }
    out(`✅ Shown: ${shown.map((s) => s.line).join(', ')}. Both of you find ${shown.length === 1 ? 'it' : 'them'} on the hire's page and with j41-dispatcher dispute show ${id}`);
    for (const { line, sentence } of is.problems) out(`⚠️  ${line === undefined ? '' : `Line ${plain(line)}: `}${sentence}.`);
  };
}

module.exports = { createDisputeShow };
