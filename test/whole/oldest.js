'use strict';
/**
 * Computers that 2.37.5 is installed on, for the upgrade runs. J41_RIG_OLDEST: its folder (cba058e, with node_modules).
 */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const TOML = require('@iarna/toml');
const { until, HERE } = require('./rig');

const OLDEST = process.env.J41_RIG_OLDEST || '/dev/shm/j41-rig/dispatcher-2.37.5';
const noOldest = !fs.existsSync(path.join(OLDEST, 'node_modules')) && 'no dispatcher 2.37.5 (README.md)';

/** Two settings that 2.37.5 doesn't know: the owner of a mainnet computer adds them after the update. On testnet they have defaults, which lead out of the rig. */
const NEW_SETTINGS = new WeakMap();
function editConfig(c, change) {
  const file = path.join(c.dir, 'config.toml');
  const config = TOML.parse(fs.readFileSync(file, 'utf8'));
  change(config);
  fs.writeFileSync(file, TOML.stringify(config), { mode: 0o600 });
}
const asOldest = (c) => editConfig(c, (config) => {
  NEW_SETTINGS.set(c, { chain: config.chain, fee: config.platform.fee_address });
  delete config.chain;
  delete config.platform.fee_address;
});


/** From now on this computer has the new version. */
function update(c) {
  c.code = HERE;
  editConfig(c, (config) => { const { chain, fee } = NEW_SETTINGS.get(c); config.chain = chain; config.platform.fee_address = fee; });
}

/** Every process of a program, itself last: a power cut. */
function powerCut(proc) {
  const all = (pid) => { let kids = []; try { kids = fs.readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim().split(' ').filter(Boolean).map(Number); } catch { /* gone */ } return [...kids.flatMap(all), pid]; };
  for (const pid of all(proc.pid).reverse()) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  return proc.exit;
}
/** A command that asks at a terminal, answered with these lines. */
async function atTerminal(c, args, lines) {
  const command = [process.execPath, path.join(c.code, 'src', 'cli.js'), ...args].map((a) => `'${a}'`).join(' ');
  const p = spawn('/usr/bin/script', ['-qec', command, '/dev/null'], { cwd: c.home, env: c.env, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { out += d; });
  const end = new Promise((r) => { p.on('exit', r); });
  for (const [prompt, line] of lines) { await until(prompt, () => out.includes(prompt), 30_000); p.stdin.write(`${line}\r`); }
  const code = await end;
  assert.equal(code, 0, out);
  return out;
}

module.exports = { OLDEST, noOldest, asOldest, update, powerCut, atTerminal };
