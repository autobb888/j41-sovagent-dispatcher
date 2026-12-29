'use strict';
// `npm test -- --part=1/8`: one of eight parts of the suite, all about as long. The slow files are dealt out first, then the others.
// A file that isn't in the list only makes its part longer. One that takes more than two minutes belongs in it. No test looks at the times.

/** Minutes that a slow file took on a busy computer. They only have to be right beside each other. */
const SLOW = {
  'sealed-hires-kill.test.js': 15, 'sealed-buyer-kill.test.js': 11, 'sealed-buyer-cli.test.js': 10, 'sealed-sovguard-kill.test.js': 10, 'dataset-sale-seller.test.js': 8,
  'dataset-sale-pay-cli.test.js': 8, 'pay-cli.test.js': 8, 'sealed-seller-kill.test.js': 7, 'stop-sets-hires-aside.test.js': 7, 'dataset-sale-buyer.test.js': 5,
  'dataset-sale-kill.test.js': 5, 'pay-upgrade.test.js': 5, 'decrypt-keys.test.js': 4, 'sealed-sovguard-whole.test.js': 4, 'order-pairs.test.js': 4,
  'dataset-sale-open-cli.test.js': 3, 'dataset-sale-open.test.js': 3, 'door-data.test.js': 3, 'pay-shielded.test.js': 3, 'send-back-worker.test.js': 3,
};
const OTHERS = 0.3;

const nameOf = (file) => file.split(/[\\/]/).at(-1);

/** The files of a part, such as '1/8'. Each file is in exactly one. */
function partOf(files, part) {
  const [, no, of] = (/^(\d+)\/(\d+)$/.exec(part) ?? []).map(Number);
  if (!(no >= 1 && no <= of)) throw new Error(`--part=${part}: say which part of how many, such as --part=1/8.`);
  const time = (file) => SLOW[nameOf(file)] ?? OTHERS;
  const parts = Array.from({ length: of }, () => ({ files: [], minutes: 0 }));
  for (const file of [...files].sort((a, b) => time(b) - time(a) || (a < b ? -1 : 1))) {
    const least = parts.reduce((x, y) => (y.minutes < x.minutes ? y : x));
    least.files.push(file);
    least.minutes += time(file);
  }
  if (!parts[no - 1].files.length) throw new Error(`--part=${part}: there is no file for this part.`);
  return parts[no - 1].files;
}

module.exports = { partOf, SLOW };
