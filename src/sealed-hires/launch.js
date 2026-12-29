'use strict';
/**
 * How the worker of a sealed hire runs: in a job container, or as a program beside this one where that was allowed ("local", for
 * trying things out). worker.js says what is done with it.
 *
 * A container sees two folders of this hire and nothing else of this machine: `worker`, where it writes, and `for-worker`, where it
 * reads. What it prints goes nowhere: it has words of the hire in it (sealed-door.js keeps it in the worker's own folder). Only one that ends before it has
 * read anything of the hire says here why (lastWords).
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { jobUser } = require('../job-image');

const IN_BOX = { work: '/app/job', way: '/app/hire' };
/** The label says whose container it is: more than one dispatcher may run on a machine. */
const OURS = 'j41.sealed.dispatcher';
const nameOf = (jobId) => `j41-sealed-${jobId}`;

const MOST_BYTES = 8 * 1024;
const MOST_LINES = 3;
/** Where the place of an error in a program stands, and what points at it. */
const PLACE = /^(?:at |\^+$)/;
const ERROR = /^(?:Uncaught )?\w*Error\b/;

/**
 * What a worker prints before it writes into a log of its own, which is the first thing that it does (printHere). From then on nothing of it is taken: it may
 * have words of the hire in it. `env`: what it was given; its keys are no text for a log either.
 */
function lastWords({ work, env }) {
  const log = () => { try { const { size, mtimeMs } = fs.statSync(path.join(work, 'worker.log')); return `${size} ${mtimeMs}`; } catch { return ''; } };
  const before = log();
  const secrets = Object.entries(env).filter(([k, v]) => v && (/KEY|TOKEN|SECRET|PASS/.test(k) || /^\w+:\/\/.*[@?]/.test(v))).map(([, v]) => String(v));
  let kept = Buffer.alloc(0);
  let isCut = false;
  return {
    write(chunk) {
      kept = Buffer.concat([kept, chunk]);
      isCut ||= kept.length > MOST_BYTES;
      kept = kept.subarray(-MOST_BYTES);
      return true;
    },
    /** @returns {string[]} the error, if there is one, else the last lines */
    said() {
      if (log() !== before) return [];
      const text = secrets.reduce((all, secret) => all.replaceAll(secret, '…'), kept.toString('utf8'));
      const lines = text.split('\n').slice(isCut ? 1 : 0).map((line) => line.trim()).filter((line) => line && !PLACE.test(line));
      const at = lines.findLastIndex((line) => ERROR.test(line));
      return (at < 0 ? lines.slice(-MOST_LINES) : lines.slice(at, at + MOST_LINES)).map((line) => line.slice(0, 200));
    },
  };
}
/** The last of what it printed may come a moment after its end. */
async function untilRead(isOver) {
  let timer;
  await Promise.race([isOver, new Promise((go) => { timer = setTimeout(go, 1000); })]);
  clearTimeout(timer);
}

/**
 * @param {object} o
 * @param {object} o.docker - dockerode
 * @param {string} o.image
 * @param {string} o.home - this dispatcher, for the label
 * @param {(own: object) => object} o.hostConfig - the walls, as every job container has them
 * @param {(hire: object, at: {work: string, way: string}) => {env: object, leave: () => void}} o.settings - `leave`: it has ended
 */
function inContainers({ docker, image, home, hostConfig, settings }) {
  /** Gone, also when it wasn't there or is going already. */
  const remove = (box) => box.remove({ force: true, v: true }).catch((e) => { if (![404, 409].includes(e.statusCode)) throw e; });

  async function launch({ hire, work, way }) {
    const { jobId, agentId } = hire;
    await remove(docker.getContainer(nameOf(jobId)));
    const { env, leave } = settings(hire, IN_BOX);
    let box = null;
    try {
      box = await docker.createContainer({
        name: nameOf(jobId), Image: image, User: jobUser(),
        Env: Object.entries(env).map(([k, v]) => `${k}=${v}`),
        HostConfig: hostConfig({ Binds: [`${work}:${IN_BOX.work}`, `${way}:${IN_BOX.way}:ro`], AutoRemove: true, LogConfig: { Type: 'none', Config: {} } }),
        Labels: { [OURS]: home, 'j41.agent.id': agentId, 'j41.ephemeral': 'true' },
      });
      // Asked before it starts: one that ends at once is gone before anybody could ask how. `removed`, so that its name is free by then.
      const words = lastWords({ work, env });
      const wait = box.wait({ condition: 'removed' }).then((is) => is?.StatusCode ?? null, async () => { await remove(box).catch(() => {}); return null; });
      const printed = await box.attach({ stream: true, stdout: true, stderr: true }).catch(() => null);
      const isOver = printed && new Promise((go) => { for (const is of ['end', 'close', 'error']) printed.once(is, go); });
      if (printed) docker.modem.demuxStream(printed, words, words);
      const gone = wait.then(async (code) => { if (isOver) await untilRead(isOver); return { code, said: words.said() }; });
      await box.start();
      return { ended: gone.finally(leave), end: () => remove(box) };
    } catch (e) {
      leave();
      if (box) await remove(box).catch(() => {});
      throw e;
    }
  }

  /** What a dispatcher left behind that was killed: nobody reads what those say, and their hires get new ones. */
  async function clearOld() {
    const old = await docker.listContainers({ all: true, filters: { label: [`${OURS}=${home}`] } });
    await Promise.all(old.map(({ Id }) => remove(docker.getContainer(Id))));
  }
  return { launch, clearOld, box: 'container' };
}

/** What a program beside this one is told of this machine. */
const FROM_HERE = ['PATH', 'LANG', 'TZ', 'NODE_ENV'];

/** @param {{settings: Function, isAllowed: () => boolean, program?: string}} o */
function besideUs({ settings, isAllowed, program = path.join(__dirname, '..', 'job-agent.js') }) {
  async function launch({ hire, work, way }) {
    if (!isAllowed()) throw Object.assign(new Error('Local mode runs a worker without any walls. It is only for development: start --dev-unsafe.'), { code: 'LOCAL_NOT_ALLOWED' });
    const { env, leave } = settings(hire, { work, way });
    const mine = Object.fromEntries(FROM_HERE.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
    // It ends when its input closes, which happens also when this program is killed.
    const child = spawn(process.execPath, [program], { cwd: work, env: { ...mine, HOME: work, ...env, J41_ENDS_WITH_DISPATCHER: '1' }, stdio: ['pipe', 'ignore', 'pipe'] });
    const words = lastWords({ work, env });
    child.stderr.on('data', (chunk) => words.write(chunk));
    child.stdin.on('error', () => {});
    const ended = new Promise((go) => { child.once('close', (code) => go({ code, said: words.said() })); child.once('error', () => go({ code: null, said: [] })); }).finally(leave);
    return { ended, end: async () => { child.kill('SIGKILL'); } };
  }
  return { launch, clearOld: async () => {}, box: 'process' };
}

module.exports = { inContainers, besideUs, nameOf, OURS };
