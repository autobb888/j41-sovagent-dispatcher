'use strict';
const fs = require('node:fs');

/**
 * Does the folder of a job stay for the worker that comes after a crash? It has what the last one noted (answered.json), so
 * that nobody is greeted twice, no work is done twice and none is left out. Not where that worker attested that the data is
 * gone: then it goes, as it said.
 */
function staysForNextWorker(jobDir) {
  try { return !fs.readdirSync(jobDir).some((name) => name.startsWith('deletion-attestation')); } catch { return false; }
}

module.exports = { staysForNextWorker };
