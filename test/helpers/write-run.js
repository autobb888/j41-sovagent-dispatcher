'use strict';
/** Runs a real command or screen that writes on an identity (test/fixtures/write-driver.js), in a home of its own with the sovagent `a`. */
const { execFile } = require('node:child_process');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const g = require('./signing-goldens');
const { addressOfName } = require('../../src/verus-primitives');
const { ME } = require('./write-scenes');

const ORCHARD = { id: 'orchard-2026', file: 'data/orchard.json', title: 'Orchard 2026', description: 'Apples of 2026.', edition: 1, fields: [{ name: 'name', type: 'string' }], price: { currency: 'VRSCTEST', amount: '0.5' } };

/** That home, for the length of the test `t`. `identity`: the name of `a`, where it isn't golden.agentplatform@. */
function homeOf(t, kind = 'agent', identity = 'golden.agentplatform@') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'writes-cli-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, '.j41', 'dispatcher', 'agents', 'a');
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({ wif: g.goldenWif(), address: g.GOLDEN_ADDRESS, network: 'verustest', identity, iAddress: identity === 'golden.agentplatform@' ? ME : addressOfName(identity, 'verustest'), kind }), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, ORCHARD.file), JSON.stringify({ items: [{ name: 'Elstar' }] }));
  if (kind === 'data') fs.writeFileSync(path.join(dir, 'agent-config.json'), JSON.stringify({ kind, datasets: [ORCHARD] }));
  return home;
}

/** Gives { code, said, sent }: how it ended, what it printed, and what was broadcast. It is killed as soon as it has said `killAt`. */
async function runWrites(home, args, { env = {}, killAt } = {}) {
  const SENT = path.join(home, 'sent');
  fs.writeFileSync(SENT, '');
  const [code, said] = await new Promise((resolve) => {
    const child = execFile(process.execPath, ['--require', path.join(__dirname, 'no-network.js'), path.join(__dirname, '..', 'fixtures', 'write-driver.js'), ...args], {
      timeout: 60_000,
      env: { ...process.env, HOME: home, SENT, NODE_ENV: '', J41_API_URL: 'http://127.0.0.1:9', J41_NETWORK: 'verustest', J41_SIGNING_MODE: 'light', J41_CONTRACT_MODES: 'pass', J41_ACTIVATE_CONFIRM_MS: '0', ...env },
    }, (e, out, err) => resolve([e ? e.code ?? e.signal : 0, `${e ? `${e.message}\n` : ''}${out}${err}`]));
    child.stdin.end();
    let heard = '';
    if (killAt) child.stdout.on('data', (text) => { heard += text; if (killAt.test(heard)) child.kill('SIGKILL'); });
  });
  assert.equal(said.includes(g.goldenWif()), false, 'shows no key');
  return { code, said, sent: fs.readFileSync(SENT, 'utf8').split('\n').filter(Boolean) };
}

/** An earlier update of `a` from this home is out and in no block yet: the environment for the next command. */
function writeWaits(home) {
  const { iAddress } = JSON.parse(fs.readFileSync(path.join(home, '.j41', 'dispatcher', 'agents', 'a', 'keys.json'), 'utf8'));
  const folder = path.join(home, '.j41', 'dispatcher', 'last-writes');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, `${iAddress}.json`), JSON.stringify({ txid: 'e1'.repeat(32), at: Date.now() }));
  return { WAITS: 'e1'.repeat(32) };
}
/** What each command says then. */
const WAITS = /An earlier change of this VerusID isn't in a block yet, and the next one has to start from it\. Nothing was written\. Try again in a few minutes\./;

/** A dispatcher that is running, and answers every question on its socket with `answer`. */
async function running(t, home, answer) {
  fs.writeFileSync(path.join(home, '.j41', 'dispatcher', 'dispatcher.pid'), String(process.pid));
  const server = net.createServer((c) => { c.on('error', () => {}); c.on('data', () => c.end(`${JSON.stringify(answer)}\n`)); });
  await new Promise((resolve) => { server.listen(path.join(home, '.j41', 'dispatcher', 'control.sock'), resolve); });
  t.after(() => server.close());
}

module.exports = { homeOf, runWrites, running, writeWaits, WAITS };
