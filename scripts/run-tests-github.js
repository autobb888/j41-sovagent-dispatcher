'use strict';
// For scripts/run-tests.js on GitHub: a note for each red test. Anyone can read the notes of a run, and its log only who is signed in.
const path = require('node:path');

const MOST = 1500;
const plain = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const name = (s) => plain(s).replace(/:/g, '%3A').replace(/,/g, '%2C');

module.exports = async function* notes(events) {
  for await (const { type, data } of events) {
    const error = data?.details?.error;
    // The test around a red one is red too, and has nothing of its own to say.
    if (type !== 'test:fail' || error?.failureType === 'subtestsFailed') continue;
    const said = error?.cause?.stack ?? error?.cause?.message ?? error?.cause ?? error?.message ?? 'no reason given';
    yield `::error file=${name(path.relative(process.cwd(), data.file ?? ''))},line=${data.line ?? 1},title=${name(data.name)}::${plain(String(said).slice(0, MOST))}\n`;
  }
};
