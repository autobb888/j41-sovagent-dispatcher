'use strict';
// What `j41-dispatcher ctl` prints. `leases` shows a lease's freeze alert (three or more failed
// pauses in a row: a payment hold may not have stopped the jail). The real CLI runs against a
// stand-in control socket under a temporary HOME.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');

const CLI = path.join(__dirname, '..', 'src', 'cli.js');

/** `ctl` with these words, and a running dispatcher that answers with `answer`. `ledger`: the refunds in the file beside its socket. */
function ctl(words, answer, ledger) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-ctl-'));
  const dir = path.join(home, '.j41', 'dispatcher');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (ledger) fs.writeFileSync(path.join(dir, 'pending-refunds.json'), JSON.stringify(ledger), { mode: 0o600 });
  const asked = [];
  const server = net.createServer((c) => {
    let buf = '';
    c.on('data', (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i === -1) return;
      asked.push(JSON.parse(buf.slice(0, i)));
      c.write(JSON.stringify(answer) + '\n');
    });
  });
  return new Promise((resolve, reject) => {
    server.listen(path.join(dir, 'control.sock'), () => {
      const child = spawn(process.execPath, [CLI, 'ctl', ...words], { env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      const kill = setTimeout(() => child.kill('SIGKILL'), 20_000);
      child.on('close', (code) => {
        clearTimeout(kill);
        server.close();
        fs.rmSync(home, { recursive: true, force: true });
        if (code !== 0) reject(new Error(`ctl ${words[0]} exited ${code}: ${err}`));
        else resolve({ out, asked });
      });
    });
  });
}

const base = { provider: 'home-gpu', usdPerHour: 1, gpu: { name: 'RTX4090', count: 1 } };

const ctlLeases = (leases) => ctl(['leases'], { leases });

test('ctl leases: a lease carrying freezeAlert says so, with the count of failed pauses, under its own line; other leases do not', async () => {
  const { out, asked } = await ctlLeases([
    { ...base, id: 'home:ok', state: 'ready' },
    { ...base, id: 'home:alert', state: 'ready', freezeOwed: true, freezeFailures: 4, freezeAlert: true },
    { ...base, id: 'home:owed', state: 'ready', freezeOwed: true, freezeFailures: 1, freezeAlert: false },
  ]);
  assert.deepEqual(asked, [{ action: 'leases' }]);
  const lines = out.split('\n');
  const at = (id) => lines.findIndex((l) => l.includes(id));
  assert.ok(at('home:ok') >= 0 && at('home:alert') >= 0 && at('home:owed') >= 0, out);
  const alert = lines.filter((l) => /FREEZE ALERT/.test(l));
  assert.equal(alert.length, 1, out);
  assert.equal(lines.indexOf(alert[0]), at('home:alert') + 1, 'right under the lease it is about');
  assert.match(alert[0], /4 pauses in a row failed/);
  assert.match(alert[0], /may still be running/);
});

test('ctl held-refund: the line that sends the refund says the share where the hire promises none, and only there', async () => {
  const line = async (entry) => (await ctl(['held-refund', '--job', 'job-1'], { ok: true, jobId: 'job-1', way: 'refund' }, { 'job-1': entry })).out;
  const base = { jobId: 'job-1', refundAmount: 3, status: 'pending_approval' };
  assert.match(await line({ ...base, refundPercent: null }), /Its refund waits for your yes: j41-dispatcher refunds approve job-1 --refund-percent <1-100> /);
  assert.match(await line({ ...base, refundPercent: 50 }), /Its refund waits for your yes: j41-dispatcher refunds approve job-1 {3}To have it begin after all: j41-dispatcher refunds reject job-1/);
});
