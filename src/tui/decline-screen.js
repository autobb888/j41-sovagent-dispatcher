'use strict';
/** The menu's no to a hire: one is picked from the list, then the reason. The no itself is the command `decline`. */
const { HIRE_DECLINE_REASONS, OWED, isOwedBack } = require('../not-invited');
const { untrusted } = require('../untrusted');
const { markOrNotSaid, warningOf } = require('../warning-mark');
const { ofJob, sayWhoReads } = require('../who-can-read');

const BACK = '__back';
const WORDS = { invite_only: 'I pick who can order', no_time: 'I have no time', not_mine: 'I don\'t do this', other: 'Another reason' };

/** One that isn't taken yet, paid or not, and one that is taken. Has somebody paid the latter, Junction41 refuses the no. */
const canBeDeclined = (job) => job?.status === 'requested' || (job?.status === 'accepted' && !isOwedBack(job));

const rowOf = (j) => `${untrusted(j.id, 8)}  ${untrusted(`${j.amount} ${j.currency ?? ''}`, 40)}  ${j.sealed ? 'sealed' : untrusted(j.description ?? '', 60)}${isOwedBack(j) ? '  (paid)' : ''}`;

/** The hires that Junction41 lists as not begun, up to a hundred: an older one isn't among the newest twenty. If it doesn't answer, those that are known. */
async function openHires(client, known) {
  try {
    const { data } = await client.getMyJobs({ role: 'seller', status: 'requested,accepted', limit: 100 });
    if (Array.isArray(data)) return data;
  } catch { /* those that are known */ }
  return known;
}

/**
 * @param {object} o
 * @param {(question: object) => Promise<object>} o.prompt - one question; throws where a person goes back
 * @param {(args: string[]) => Promise<*>} o.run - runs a command of this program
 * @param {object[]} o.jobs - the hires of this sovagent, as Junction41 shows them to it
 */
async function declineScreen({ prompt, run, agentId, jobs, print = console.log, clear = console.clear }) {
  clear();
  print(`\n  ═══ Say no to a hire: ${agentId} ═══\n`);
  const open = jobs.filter(canBeDeclined);
  if (open.length === 0) {
    print('  No hire of this sovagent can be declined now. A no is for one that you haven\'t taken, or that nobody has paid.\n');
    await prompt({ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' });
    return;
  }
  const pick = async (name, message, choices) => (await prompt({ type: 'list', name, pageSize: 20, message, choices: [...choices, { name: '← Back', value: BACK }] }))[name];

  const id = await pick('jobId', 'Which one:', open.map((j) => ({ name: rowOf(j), value: j.id })));
  const job = open.find((j) => j.id === id);
  if (!job) return;
  const mark = markOrNotSaid(warningOf(job), 'buyer');
  if (mark) print(`  The buyer: ${mark}`);

  const reason = await pick('reason', 'Why? The buyer reads it:', HIRE_DECLINE_REASONS.map((value) => ({ name: WORDS[value] ?? value, value })));
  if (!HIRE_DECLINE_REASONS.includes(reason)) return;

  let note = '';
  if (!job.sealed) { // Junction41 could read it, so a sealed hire takes none
    sayWhoReads('decline', { note: 'x' }, { of: ofJob(job), say: (line) => print(`  ${line}`) });
    note = String((await prompt({ type: 'input', name: 'note', message: 'A sentence for the buyer, at most 200 characters (Enter for none):' })).note ?? '').trim();
  }
  const { sure } = await prompt({
    type: 'confirm', name: 'sure', default: false,
    message: isOwedBack(job) ? `The hire ends. It is paid already, so you owe that back (${OWED}). Say no?` : 'The hire ends, and it counts against nobody. Say no?',
  });
  if (!sure) return;
  print('');
  await run(['decline', agentId, job.id, '--reason', reason, ...(note ? ['--note', note] : [])]);
  await prompt({ type: 'input', name: 'ok', message: 'Press Enter or ESC to go back' });
}

module.exports = { canBeDeclined, declineScreen, openHires };
