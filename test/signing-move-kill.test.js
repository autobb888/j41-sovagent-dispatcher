'use strict';
/**
 * `signing full` and `signing light`, killed right before each of their steps (test/helpers/move-driver.js). After each: whoever signs by the setting and
 * the mark can do it, and the other one can't any more, or nobody signs; and the same command, called again, brings it to its end.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const toml = require('@iarna/toml');
const settings = require('../src/node/settings');
const { LIGHT, openLight } = require('../src/signer/light-package');
const { readMark } = require('../src/signer/marks');
const { whoSigns } = require('../src/signer/mode');
const { oldWallets } = require('../src/signer/node-wallet-files');
const { good, OURS, registry } = require('./helpers/light-registry');
const { moving } = require('./helpers/moving');

const only = { skip: process.platform === 'win32' };
const DRIVER = path.join(__dirname, 'helpers', 'move-driver.js');
const WORLDS = 3;

/** A folder with two sovagents, one of them with money from before its last change, and a wallet that is what its file says. */
async function world(t, npm) {
  const s = await moving(t, { a: { bornAt: 1000, changedAt: 3000, coins: [['i', 5, 2000]] }, b: {} });
  const real = s.wallet.call;
  const file = path.join(s.root, 'data', 'wallet.dat');
  s.wallet.call = async (method, params) => {
    const has = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { wifs: [], from: null };
    s.wallet.keys = new Map(has.wifs.map((wif) => { const signer = openLight().signerOf({ wif, network: 'verustest' }); return [signer.address, { signer, at: 5000 }]; }));
    s.wallet.from = has.from ?? Infinity;
    const answer = await real(method, params);
    if (method === 'importprivkey') has.wifs.push(params[0]);
    if (method === 'rescanfromheight') has.from = Math.min(has.from ?? Infinity, params[0]);
    if (['importprivkey', 'rescanfromheight'].includes(method)) fs.writeFileSync(file, JSON.stringify(has));
    return answer;
  };
  const keep = path.join(s.home, 'before');
  const lay = {
    /** As it is before the keys go to the node. */
    light() {
      settings.writeNote(s.root, { isSetUp: true, isWanted: true, version: '1.3.0-3' });
      fs.writeFileSync(path.join(s.root, 'runs'), '');
      const ours = path.join(s.dir, 'light-signer', LIGHT.version, 'index.js');
      fs.mkdirSync(path.dirname(ours), { recursive: true });
      fs.writeFileSync(ours, OURS);
      fs.writeFileSync(path.join(s.dir, 'config.toml'), '[platform]\nnetwork = "verustest"\n[signing]\nmode = "light"\n');
    },
    save() { fs.rmSync(keep, { recursive: true, force: true }); fs.cpSync(s.dir, keep, { recursive: true }); },
    again() { fs.rmSync(s.dir, { recursive: true, force: true }); fs.cpSync(keep, s.dir, { recursive: true }); },
  };
  /** Half a minute later: until then config.toml stays locked by one that was killed while it wrote there (src/config-loader.js). */
  const later = () => {
    const lock = path.join(s.dir, 'config.toml.lock');
    if (fs.existsSync(lock)) fs.utimesSync(lock, new Date(Date.now() - 31_000), new Date(Date.now() - 31_000));
  };
  const stepsIn = path.join(s.home, 'steps');
  /** Runs it. Gives {killed, code, out, steps}. */
  const run = (to, killAt = 0) => new Promise((done) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('J41_')));
    const child = spawn(process.execPath, [DRIVER, to, '--yes'], {
      env: { ...env, HOME: s.home, J41_LIGHT_FETCHED: '1', npm_config_registry: npm.from, WALLET: s.wallet.url, KILL_AT: String(killAt), KILL_STEPS_IN: stepsIn }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    for (const from of [child.stdout, child.stderr]) from.on('data', (d) => { out += d; });
    child.on('close', (code, signal) => done({ code, killed: signal === 'SIGKILL', out, steps: signal ? null : Number(fs.readFileSync(stepsIn, 'utf8')) }));
  });
  const is = () => {
    const { mode } = toml.parse(fs.readFileSync(path.join(s.dir, 'config.toml'), 'utf8')).signing;
    const wallet = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
    return {
      mode, wallet, who: ['a', 'b'].map((id) => whoSigns(mode, readMark(path.join(s.agentsDir, id)).state)),
      hasLight: fs.existsSync(path.join(s.dir, 'light-signer', LIGHT.version, 'index.js')), runs: fs.existsSync(path.join(s.root, 'runs')),
    };
  };
  return { s, lay, run, is, later };
}

/** Kills it right before each step until it isn't killed any more. `check(world, after)` looks at what is there then. */
async function everyStep(t, to, { prepare, check, atEnd, least }) {
  const npm = await registry(t, await good());
  let [next, last, killed] = [1, Infinity, 0];
  const ends = await Promise.allSettled(Array.from({ length: WORLDS }, async () => { // all of them, before their folders go
    const w = await world(t, npm);
    await prepare(w);
    w.lay.save();
    for (let at = next++; at < last; at = next++) {
      w.lay.again();
      try {
        const first = await w.run(to, at);
        if (!first.killed) { last = Math.min(last, at); assert.equal(first.code, 0, first.out); } else {
          killed += 1;
          check(w.is());
          w.later();
          const second = await w.run(to);
          assert.equal(second.code, 0, second.out);
        }
        await atEnd(w);
      } catch (e) { last = 0; e.message = `before step ${at}: ${e.message}`; throw e; }
    }
  }));
  for (const { reason } of ends) if (reason) throw reason;
  assert.ok(killed >= least, `only ${killed} steps`);
}

test('signing full, killed right before each step', only, async (t) => {
  await everyStep(t, 'full', {
    least: 25,
    prepare: (w) => w.lay.light(),
    check(is) {
      is.who.forEach((who, i) => {
        assert.notEqual([is.mode, who].join(' '), 'light null', 'before the setting says so, our own code signs on');
        if (who === 'light') assert.ok(is.hasLight, 'our own code signs, and is gone');
        if (who === 'full') assert.ok(is.wallet.wifs.length === 2 && is.wallet.from === 1000, `the node signs for ${i} and can't`);
      });
      if (is.who.includes(null)) assert.ok(is.hasLight, 'for the way back');
    },
    atEnd(w) {
      const { mode, who, hasLight, wallet, runs } = w.is();
      assert.deepEqual([mode, who, hasLight, wallet.from, runs], ['full', ['full', 'full'], false, 1000, true]);
    },
  });
});

test('signing light, killed right before each step', only, async (t) => {
  await everyStep(t, 'light', {
    least: 15,
    async prepare(w) {
      w.lay.light();
      const { code, out } = await w.run('full');
      assert.equal(code, 0, out);
    },
    check(is) {
      if (is.who.includes('light')) assert.ok(is.hasLight && !is.wallet && !is.runs, 'our own code signs, while the node still can or before our code is there');
      if (is.mode === 'light') assert.deepEqual(is.who, ['light', 'light'], 'the setting goes last');
      if (is.wallet === null || !is.runs) assert.ok(is.hasLight, 'it was fetched before anything else');
    },
    async atEnd(w) {
      const { mode, who, hasLight, wallet, runs } = w.is();
      assert.deepEqual([mode, who, hasLight, wallet, runs], ['light', ['light', 'light'], true, null, false]);
      const old = oldWallets(w.s.root);
      assert.deepEqual([old.length, fs.existsSync(path.join(old[0], 'wallet.dat'))], [1, true], 'nobody said that it can go');
    },
  });
});
