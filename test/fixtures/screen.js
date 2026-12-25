'use strict';
/**
 * One screen of the real dashboard, against the made-up Junction41 of test/helpers/pay-scene.js. Prints what a person sees: the lines,
 * and the choices of each question. Arguments: the screen, what it gets after the prompts (JSON), and the answers in their order (JSON).
 * After the last answer it is over.
 */
const [, , screen, args, answers] = process.argv;
const left = JSON.parse(answers);
class Separator { constructor(line = '') { this.name = line; } }
const prompt = async ([q]) => {
  console.log(`? ${q.message}${q.default === undefined ? '' : ` (${q.default})`}`);
  for (const choice of q.choices ?? []) console.log(choice.name);
  if (left.length === 0) process.exit(0);
  return { [q.name]: left.shift() };
};
require('../../src/dashboard')[screen]({ prompt, Separator }, ...JSON.parse(args)).then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
