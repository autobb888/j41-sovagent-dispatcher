'use strict';
/** The setup of the node beside the command that asked for it (src/node/background.js): for real, with made-up servers of Verus. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFile, spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { noteSetup, setupNow, stopSetup } = require('../src/node/background');
const settings = require('../src/node/settings');
const { madeUpNode, TX_INFO } = require('./helpers/made-up-node');

const only = { skip: process.platform !== 'linux' };
const CLI = path.join(__dirname, '..', 'src', 'cli.js');
const BACKGROUND = JSON.stringify(path.join(__dirname, '..', 'src', 'node', 'background.js'));

async function until(what, why = '') {
  for (const end = Date.now() + 90_000; !(await what());) {
    assert.ok(Date.now() < end, `it never came${why && `: ${why()}`}`);
    await new Promise((r) => { setTimeout(r, 50); });
  }
}

/** An installation with a HOME of its own, and programs in it. */
async function place(t) {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'bg-'));
  const root = path.join(home, '.j41', 'dispatcher', 'verus', 'verustest');
  fs.mkdirSync(root, { recursive: true });
  let env;
  let end;
  t.after(() => end()); // before the made-up servers go
  const verus = await madeUpNode(t);
  const j41 = http.createServer((_q, r) => { r.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: TX_INFO })); });
  await new Promise((r) => { j41.listen(0, '127.0.0.1', r); });
  env = { ...process.env, ...verus.env, HOME: home, J41_API_URL: `http://127.0.0.1:${j41.address().port}`, J41_ALLOW_INSECURE: '1', J41_NETWORK: 'verustest' };
  delete env.NODE_ENV;
  const run = (...args) => spawnSync(process.execPath, args, { env, encoding: 'utf8', timeout: 60_000 });
  const w = {
    root, env, verus, log: () => { try { return fs.readFileSync(path.join(root, 'setup.log'), 'utf8'); } catch { return ''; } },
    note: () => JSON.parse(fs.readFileSync(path.join(root, 'setup.json'), 'utf8')),
    /** Another program calls startSetup, `times` times, and ends. Never this one: the setup gets the environment of whoever starts it, and ours has the real computer. */
    start: (times = 1) => {
      const { status, stdout, stderr } = run('-e', `(async () => {
        const root = ${JSON.stringify(root)};
        const did = [];
        for (let i = 0; i < ${times}; i++) did.push([await require(${BACKGROUND}).startSetup({ root }), (() => { try { return JSON.parse(require('node:fs').readFileSync(root + '/setup.json', 'utf8')).owner; } catch { return null; } })()]);
        console.log(JSON.stringify(did));
        process.exit();
      })()`);
      assert.equal(status, 0, stderr);
      const did = JSON.parse(stdout);
      assert.ok(did.every(([, owner]) => owner === did[0][1]), 'no second one beside the first');
      return did[0][0];
    },
    /** It runs, has the lock, and waits for the second half of the chain. */
    atTheChain: async () => { await until(() => verus.net.asked.some(([how, at]) => how === 'GET' && at === '/chain.tar.gz'), w.log); return Number(w.note().owner.split(':')[0]); },
    status: () => new Promise((r) => { execFile(process.execPath, [CLI, 'node', 'status', '--json'], { env }, (_e, out) => r(JSON.parse(out))); }),
  };
  end = async () => {
    await stopSetup({ root });
    const stop = run(CLI, 'node', 'stop');
    j41.closeAllConnections();
    j41.close();
    fs.rmSync(home, { recursive: true, force: true });
    assert.equal(stop.status, 0, stop.stdout + stop.stderr);
  };
  return w;
}

test('it goes on when the program that started it is gone, a second start joins it, and at the end the node is ready', only, async (t) => {
  const w = await place(t);
  assert.deepEqual(setupNow(w), { isRunning: false, step: null, done: 0, total: 0, fault: null });
  assert.equal(w.start(), true);
  assert.equal(setupNow(w).isRunning, true, 'from the first moment on');
  assert.equal(w.start(), true);
  const pid = await w.atTheChain();
  const [, , , session] = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ');
  assert.equal(Number(session), pid, 'a terminal that closes ends its own session, and this one isn\'t in it');
  assert.equal(w.start(), true);
  assert.equal(Number(w.note().owner.split(':')[0]), pid);
  assert.equal(w.verus.net.asked.filter(([, at]) => at === '/releases/latest').length, 1, 'there was one setup');
  w.verus.open();
  await until(() => !setupNow(w).isRunning, w.log);
  assert.equal(setupNow(w).fault, null, w.log());
  assert.equal((await w.status()).isReady, true);
  assert.equal(w.start(), false, 'there is nothing left to set up');
  assert.equal(setupNow(w).isRunning, false);
});

test('killed: it doesn\'t run any more, and the next one goes on where it was', only, async (t) => {
  const w = await place(t);
  w.start();
  process.kill(await w.atTheChain(), 'SIGKILL');
  await until(() => !setupNow(w).isRunning);
  assert.equal(setupNow(w).fault, null);
  const before = w.verus.net.asked.length;
  w.verus.open();
  assert.equal(w.start(), true);
  await until(() => !setupNow(w).isRunning, w.log);
  assert.equal((await w.status()).isReady, true, w.log());
  assert.deepEqual(w.verus.net.asked.slice(before).filter(([, at]) => at.includes('releases') || at === '/a.params'), [], 'the program and the files were there');
});

test('it fails: why stands there, and the next one begins without it', only, async (t) => {
  const w = await place(t);
  w.verus.here({ freeDisk: 5e9 });
  w.start();
  await until(() => setupNow(w).fault, w.log);
  const { isRunning, fault } = setupNow(w);
  assert.deepEqual([isRunning, fault.code, fault.canMakeRoom], [false, 'NODE_ROOM', true]);
  assert.match(fault.message, /^A node doesn't fit here:\n {3}5\.0 GB are free/);
  await until(() => /NODE_ROOM/.test(w.log()), w.log);
  w.verus.here({});
  w.start();
  assert.equal(setupNow(w).fault, null);
  await w.atTheChain();
  assert.equal(setupNow(w).fault, null);
});

test('stopSetup ends the one in the background, and not one that somebody called', only, async (t) => {
  const w = await place(t);
  w.start(2); // at the second time the first one hasn't its lock yet
  const pid = await w.atTheChain();
  await stopSetup(w);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.deepEqual([setupNow(w).isRunning, fs.existsSync(path.join(w.root, 'setup.json'))], [false, false]);

  w.verus.net.asked.length = 0;
  const byHand = spawn(process.execPath, [CLI, 'node', 'setup', '--yes'], { env: w.env, stdio: 'ignore' });
  assert.equal(await w.atTheChain(), byHand.pid);
  assert.equal(setupNow(w).isRunning, true);
  await stopSetup(w);
  const [isAlive, now] = [(byHand.exitCode ?? byHand.signalCode) === null, setupNow(w)];
  const isOver = new Promise((r) => { byHand.on('close', r); });
  byHand.kill('SIGKILL');
  await isOver;
  assert.deepEqual([isAlive, now.isRunning], [true, true]);
});

test('a number that another program has by now is no setup', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-'));
  const other = spawn('sleep', ['60']);
  t.after(() => { other.kill(); fs.rmSync(root, { recursive: true, force: true }); });
  const says = (at) => fs.writeFileSync(path.join(root, 'setup.json'), JSON.stringify({ owner: `${other.pid}:${at}`, isOurs: true }));
  says(Date.now());
  assert.equal(setupNow({ root }).isRunning, true);
  says(Date.now() - 60_000);
  assert.equal(setupNow({ root }).isRunning, false);
  await stopSetup({ root });
  assert.equal(other.exitCode ?? other.signalCode, null, 'and it isn\'t ended');
  fs.writeFileSync(path.join(root, 'setup.json'), '{');
  assert.equal(setupNow({ root }).isRunning, false);
});

test('what it does is noted at each step, and what was given to it hears it too', async (t) => {
  const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bg-')), 'a', 'b');
  t.after(() => fs.rmSync(path.join(root, '..', '..'), { recursive: true, force: true }));
  const heard = [];
  const now = () => { const { step, done, total } = setupNow({ root }); return [step, done, total]; };
  const seen = await noteSetup({ root, onProgress: (...a) => heard.push(a) }, async (d) => {
    const all = [now()];
    for (const far of [['fetch', { done: 1, total: 9 }], ['check', { done: 2, total: 9 }], [null]]) { d.onProgress(...far); all.push(now()); }
    return all;
  });
  assert.deepEqual(seen, [[null, 0, 0], ['fetch', 1, 9], ['check', 2, 9], ['start', 0, 0]]);
  assert.deepEqual(heard, [['fetch', { done: 1, total: 9 }], ['check', { done: 2, total: 9 }], [null, undefined]]);
  assert.equal(fs.existsSync(path.join(root, 'setup.json')), false);
  assert.equal(settings.readNote(root), null, 'and it makes no node of it');
});
