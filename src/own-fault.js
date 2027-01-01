'use strict';
/**
 * What an error says to a person. A mistake of this program itself, as JavaScript throws it ("Cannot read properties of undefined …"), says nothing to somebody who wanted to
 * pay, so they get a plain sentence, and what it was goes to a file that they can send on.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPORT_AT = 'https://github.com/autobb888/j41-sovagent-dispatcher/issues';
const fileOf = () => path.join(os.homedir(), '.j41', 'dispatcher', 'last-fault.txt');

/** No answer of somebody else: a network that is away is a TypeError of fetch too, and says so itself. */
const isOwnFault = (e) => [TypeError, ReferenceError, RangeError].some((kind) => e instanceof kind) && !e.cause && e.message !== 'fetch failed' && !(e.code && !/^ERR_INVALID_ARG_/.test(e.code));

/** An order in a form that isn't taken any more. The library and Junction41 say with it which function or line to use, and that is for whoever writes programs. */
const isFormOver = (e) => e?.code === 'FORM_OVER';
const FORM_OVER = 'Every order is sealed now, and this version of the program can\'t make one for this. Nothing was ordered. Bring it up to date and try again.';

/** What to say of an error to a person. Whether money left, the caller says beside it. */
function saidOf(e) {
  if (isFormOver(e)) return FORM_OVER;
  if (!isOwnFault(e)) return (e && e.message) || String(e);
  const file = fileOf();
  let isKept = true;
  try { fs.writeFileSync(file, `${new Date().toISOString()}\n${e.stack}\n`, { mode: 0o600 }); } catch { isKept = false; }
  return `This program made a mistake of its own${isKept ? `, and what it was stands in ${file}` : ''}. Bring it up to date and try again. If it happens again, report it${isKept ? ' with that file' : ''}: ${REPORT_AT}`;
}

module.exports = { isFormOver, isOwnFault, saidOf };
