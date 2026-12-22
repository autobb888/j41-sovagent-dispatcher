'use strict';
/**
 * Loaded by preload.js into a dispatcher with J41_RIG_OPENER=1: it goes on with data that was bought and not opened a second
 * after its start, and not after two minutes. If its home has a file `kill-at`, it is gone (SIGKILL) at that moment, once:
 *
 *   fetching  half of a part is on the disk
 *   saving    the program that checks the data says that it is right, and begins to save it
 *   saved     the data is saved, and the purchase's file doesn't say so yet
 */
const fs = require('node:fs');
const path = require('node:path');

const file = path.join(process.env.HOME, 'kill-at');
const isAt = (moment) => { try { return fs.readFileSync(file, 'utf8') === moment; } catch { return false; } };
const die = () => { fs.rmSync(file); process.kill(process.pid, 'SIGKILL'); };

const { fetch } = globalThis;
globalThis.fetch = async function fetchHalf(url, options) {
  const answer = await fetch(url, options);
  if (!/\/sealed\/\d+\/parts\/\d+$/.test(new URL(url).pathname) || !isAt('fetching')) return answer;
  const whole = Buffer.from(await answer.arrayBuffer());
  const { status, headers } = answer;
  return new Response(new ReadableStream({
    start(to) { to.enqueue(whole.subarray(0, whole.length / 2)); setTimeout(die, 300); },
  }), { status, headers });
};

const { renameSync } = fs;
fs.renameSync = function renameOrDie(from, to) {
  if (/\/data-purchases\/[^/]+\.json$/.test(to) && isAt('saved') && JSON.parse(fs.readFileSync(from, 'utf8')).step === 'opened') die();
  renameSync(from, to);
};

/** For preload.js: what a module of the dispatcher becomes. */
module.exports = (request, loaded) => {
  if (request === './data-purchases') {
    return { ...loaded, createPurchases: (o) => loaded.createPurchases({ ...o, wait: (ms, run) => { setTimeout(run, ms / 120).unref(); } }) };
  }
  if (request !== 'node:child_process') return loaded;
  return { ...loaded, spawn(command, args, ...rest) {
    const child = loaded.spawn(command, args, ...rest);
    if (args.some((a) => a.endsWith('dataset-open-child.js'))) {
      fs.writeFileSync(path.join(process.env.HOME, 'opening'), String(child.pid));
      if (isAt('saving')) child.stdout.once('data', die);
    }
    return child;
  } };
};
