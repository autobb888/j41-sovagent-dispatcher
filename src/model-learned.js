'use strict';
/**
 * What the providers of this computer's sovagents don't take, by address and model: ~/.j41/dispatcher/model-calls.json. It is learned from
 * a refusal (executors/model-call.js) and kept, so that the next hire begins with a call that is taken. No key stands in it.
 *
 * Only the dispatcher and the setup write it. A worker gets its line as J41_LLM_CALL. A file that can't be read counts as empty:
 * all that is lost is learned again. The same goes for two programs that write at once.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ifThere, makeFolder, ownTmp, replace } = require('./disk-files.js');
const { readLearned, learnedText } = require('./executors/model-call.js');

const fileOf = () => path.join(os.homedir(), '.j41', 'dispatcher', 'model-calls.json');
const keyOf = (baseUrl, model) => `${String(baseUrl || '').replace(/\/+$/, '')} ${model}`;

function readAll() {
  try {
    const calls = JSON.parse(ifThere(() => fs.readFileSync(fileOf(), 'utf8')) ?? '{}')?.calls;
    return calls && typeof calls === 'object' && !Array.isArray(calls) ? calls : {};
  } catch { return {}; }
}

function writeAll(calls) {
  makeFolder(path.dirname(fileOf()));
  replace(fileOf(), `${JSON.stringify({ v: 1, calls }, null, 2)}\n`, { tmp: ownTmp(fileOf()) });
}

/** What is known of this model at this address; {} where nothing is. */
const learnedOf = (baseUrl, model) => readLearned(readAll()[keyOf(baseUrl, model)]);

/** Keeps it, and says it once. A disk that doesn't take it costs a call more next time. */
function remember(baseUrl, model, learned, log = console.log) {
  const calls = readAll();
  const key = keyOf(baseUrl, model);
  if (JSON.stringify(readLearned(calls[key])) === JSON.stringify(readLearned(learned))) return;
  log(`  ℹ️  ${model} at ${keyOf(baseUrl, '').trim()} doesn't take every parameter that we send. From now on: ${learnedText(learned)}.`);
  try { writeAll({ ...calls, [key]: readLearned(learned) }); } catch (e) { log(`  ⚠️  That couldn't be kept (${e.message}); it is learned again next time.`); }
}

/** The seller chose this model anew: what was learned of it before doesn't count. */
function forget(baseUrl, model) {
  const { [keyOf(baseUrl, model)]: known, ...rest } = readAll();
  if (known !== undefined) writeAll(rest);
}

module.exports = { learnedOf, remember, forget };
