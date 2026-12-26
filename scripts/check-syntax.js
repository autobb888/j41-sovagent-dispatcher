'use strict';
// `npm run lint`: every program of this repo can be read by Node.js. It runs none of them. (`node --check a.js b.js` looks at a.js only.)
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { wrap } = require('node:module');
const { Script } = require('node:vm');

const root = path.join(__dirname, '..');
const filesIn = (folder) => fs.readdirSync(path.join(root, folder), { recursive: true }).map((f) => path.join(folder, f)).filter((f) => /\.[cm]?js$/.test(f) && !f.includes('node_modules'));
const files = process.argv.length > 2 ? process.argv.slice(2) : ['src', 'scripts', 'test', 'templates', 'docker', 'packages'].flatMap(filesIn);
const wrong = [];
for (const file of files) {
  const at = path.resolve(root, file);
  try {
    if (file.endsWith('.mjs')) execFileSync(process.execPath, ['--check', at], { stdio: 'pipe', encoding: 'utf8' });
    else new Script(wrap(fs.readFileSync(at, 'utf8').replace(/^#!.*/, '')), { filename: file });
  } catch (e) { wrong.push(e.stderr || e.stack.split('\n    at ')[0]); }
}
if (wrong.length) {
  console.error(wrong.join('\n\n'));
  process.exit(1);
}
console.log(`${files.length} files can be read.`);
