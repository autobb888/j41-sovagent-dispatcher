'use strict';
/** `--help` of a buyer's commands is read by people who rent a computer or hire a sovagent, and not by whoever writes programs. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const path = require('node:path');
const { promisify } = require('node:util');

const CLI = path.join(__dirname, '..', 'src', 'cli.js');
const helpOf = async (command) => {
  const { NODE_ENV: _testEnv, ...env } = process.env;
  const { stdout } = await promisify(execFile)(process.execPath, [CLI, command, '--help'], { env: { ...env, COLUMNS: '400' } });
  return stdout.replace(/\s+/g, ' ');
};
/** The names of things inside the program. `--json` is for programs, and its line may say so. */
const INSIDE = /SDK|ECDH|TTY|api-endpoint|labour|Cat-1|dual|broadcast|poll\b|in_progress|wallet-pending|\.json\b|job_record|budget/i;

const says = {
  access: [/key and the address for the calls of a model that you hired/],
  extend: [/More work, more time with a computer, or more calls of a model/, /Only ask/, /needs J41_HEADLESS_MAINNET_PAY=1/],
  complete: [/rented computer ends at once/, /everybody can read/],
};
for (const [command, words] of Object.entries(says)) test(`the help of ${command} is in plain sentences`, async () => {
  const help = await helpOf(command);
  assert.doesNotMatch(help, INSIDE);
  for (const word of words) assert.match(help, word);
});
