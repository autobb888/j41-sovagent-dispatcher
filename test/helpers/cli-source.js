'use strict';
/**
 * The text of cli.js for a test that reads it, with src/buy in the place of the calls to it: `hire`, `pay` and `artifacts` are a few
 * lines there, and what they do stands in hire-run.js, pay-run.js and files-run.js.
 */
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.join(__dirname, '../../src');
const read = (name) => fs.readFileSync(path.join(SRC, name), 'utf8');

function cliSource() {
  let text = read('cli.js');
  for (const [command, file] of [['hire', 'hire-run.js'], ['pay', 'pay-run.js'], ['artifacts', 'files-run.js']]) {
    const call = `require('./buy/${file.slice(0, -3)}').run`;
    const from = text.indexOf(call, text.indexOf(`.command('${command} <`));
    if (from < 0) throw new Error(`cli.js doesn't call ${file} for ${command}`);
    const end = text.indexOf('\n', from) + 1;
    text = text.slice(0, end) + read(`buy/${file}`) + text.slice(end);
  }
  return text;
}

module.exports = { cliSource };
