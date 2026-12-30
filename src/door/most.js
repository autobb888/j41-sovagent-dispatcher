'use strict';
/**
 * A brake of the owner's own computer, against a program or a model that runs wild: how many purchases one program may have open, and how many new ones are
 * taken within an hour. The helpers of one sovagent count as one program for what is open, and those of each of its hires by themselves for the hour. 0 means none.
 */
const { doorNumber } = require('../junction41-rules');

/** @param {() => object} read - what stands under `[door]` in config.toml. A setting that is no whole number, or below 0, counts as not set, and so does a file that can't be read */
function mostOf(read) {
  let said = {};
  try { said = read() ?? {}; } catch { /* it says nothing */ }
  const of = (name, standard) => (Number.isInteger(said[name]) && said[name] >= 0 ? said[name] : doorNumber(standard));
  return { open: of('open', 'open'), newInAnHour: of('new_in_an_hour', 'new-in-an-hour') };
}

module.exports = { mostOf };
