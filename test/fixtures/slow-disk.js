'use strict';
// Preloaded into a program (NODE_OPTIONS=--require): whatever is put in the place of a file that SLOW_FILES names takes SLOW_MS longer, both before
// it has its name and after it.
const fs = require('node:fs');

const files = new RegExp(process.env.SLOW_FILES || '$^');
const rest = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.SLOW_MS) || 0);
const { renameSync } = fs;
fs.renameSync = (from, to) => {
  if (!files.test(to)) return renameSync(from, to);
  rest();
  renameSync(from, to);
  rest();
};
