'use strict';
/**
 * Hires of a dataset as Junction41 makes them: the text that the buyer signs, and the job's hash. Both come out of the
 * backend's own two functions, cut out of its src/api/routes/jobs.ts and run as they are. The seller's program has to
 * calculate that hash from the text (src/dataset-sale-seller.js).
 * Run (Node 22.13 or later): node test/fixtures/make-sale-hire-vectors.js <path to junction41> <commit> > test/fixtures/sale-hire-vectors.json
 */
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { stripTypeScriptTypes } = require('node:module');

const [repo, commit] = process.argv.slice(2);
const FILE = 'src/api/routes/jobs.ts';
const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 1 << 26 });
const source = git('show', `${commit}:${FILE}`);
const cut = (name) => stripTypeScriptTypes(new RegExp(`^export (function ${name}\\([^]*?^})$`, 'm').exec(source)[1]);
const { generateJobHash, generateJobRequestMessage } = new Function('createHash', `${cut('generateJobHash')}
${cut('generateJobRequestMessage')}
return { generateJobHash, generateJobRequestMessage };`)(createHash);

const BUYER = 'iPiVpd42L8USkzhvXNttuQCgioesR3Xf9x';
const SELLER = 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq';
const TERMS = createHash('sha256').update('the terms').digest('hex');
const falseHash = 'ab'.repeat(32);
const usual = { to: SELLER, description: 'SovData', amount: 0.01, currency: 'VRSCTEST', timestamp: 1765929600 };

const cases = {
  'an ordinary one': {},
  'the seller by name': { to: 'shop.agentplatform@' },
  'half a coin': { amount: 0.5, currency: 'VRSC' },
  'the smallest amount': { amount: 1e-4 },
  'four decimals': { amount: 1234567.8901 },
  'the largest amount that is signed exactly': { amount: 900719925474.0992 },
  'a whole number': { amount: 20000 },
  'line breaks and spaces around it': { description: '  Two\nlines\r\nand a tab\t \n' },
  'other writing, and a mark that turns it': { description: 'Δεδομένα 剧情 🍎 ‮dne' },
  'half a character, as it is stored': { description: 'a\ud800b' },
  'colons and bars': { description: `a:b|Amt:5.0000 VRSC|DataFilter:${falseHash}|Deadline:x|Ts:1|` },
  'the longest description': { description: 'x'.repeat(2000) },
  'a deadline that looks like the end': { deadline: `soon|Ts:1|I request this job and agree to pay upon delivery.` },
  'the longest deadline': { deadline: `|${'y'.repeat(99)}` },
  'a time with a fraction': { timestamp: 1765929600.25 },
  'other conditions': { paymentTerms: 'postpay', sovguardEnabled: false, dataTerms: { retention: '30-days', allowTraining: true, allowThirdParty: true, requireDeletionAttestation: false } },
  'split payment': { paymentTerms: 'split', dataTerms: { retention: 'job-duration' } },
  // z.coerce.number().min(0) lets all of these through.
  'no fee': { fee: 0 },
  'a fee under the last decimal': { fee: 1e-9 },
  'a fee of 21 digits': { fee: 123456789012345680000 },
  'a fee that is written another way': { fee: 1e21 },
  'and another': { fee: 1.5e300 },
  'a fee without an end': { fee: Infinity },
};

const vectors = Object.entries(cases).map(([name, over]) => {
  const h = { ...usual, ...over };
  const text = generateJobRequestMessage(h.to, h.description, h.amount, h.currency, h.deadline, h.timestamp, h.sovguardEnabled, h.fee, h.dataTerms, h.paymentTerms, TERMS);
  return {
    name, amount: h.amount, jobHash: generateJobHash(BUYER, SELLER, h.description, h.amount, h.timestamp, TERMS),
    text: Buffer.from(text, 'utf8').toString('utf8'), // as it comes back out of Postgres
  };
});
console.log(JSON.stringify({
  _note: `Made by make-sale-hire-vectors.js with generateJobRequestMessage and generateJobHash of junction41 ${git('rev-parse', '--short', commit).trim()}, ${FILE}.`,
  buyer: BUYER, seller: SELLER, termsHash: TERMS, vectors,
}, null, 2));
