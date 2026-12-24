'use strict';
/**
 * How the worker of a sealed hire runs: in a job container, or as a program beside this one where that was allowed ("local", for
 * trying things out). worker.js says what is done with it.
 *
 * A container sees two folders of this hire and nothing else of this machine: `worker`, where it writes, and `for-worker`, where it
 * reads. What it prints goes nowhere: it has words of the hire in it (sealed-door.js keeps it in the worker's own folder).
 */
const { spawn } = require('node:child_process');
const path = require('node:path');

const IN_BOX = { work: '/app/job', way: '/app/hire' };
/** The label says whose container it is: more than one dispatcher may run on a machine. */
const OURS = 'j41.sealed.dispatcher';
const nameOf = (jobId) => `j41-sealed-${jobId}`;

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
        name: nameOf(jobId), Image: image, User: `${process.getuid()}:${process.getgid()}`,
        Env: Object.entries(env).map(([k, v]) => `${k}=${v}`),
        HostConfig: hostConfig({ Binds: [`${work}:${IN_BOX.work}`, `${way}:${IN_BOX.way}:ro`], AutoRemove: true, LogConfig: { Type: 'none', Config: {} } }),
        Labels: { [OURS]: home, 'j41.agent.id': agentId, 'j41.ephemeral': 'true' },
      });
      // Asked before it starts: one that ends at once is gone before anybody could ask how. `removed`, so that its name is free by then.
      const gone = box.wait({ condition: 'removed' }).then((is) => ({ code: is?.StatusCode ?? null }), async () => { await remove(box).catch(() => {}); return { code: null }; });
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
    const child = spawn(process.execPath, [program], { cwd: work, env: { ...mine, HOME: work, ...env, J41_ENDS_WITH_DISPATCHER: '1' }, stdio: ['pipe', 'ignore', 'ignore'] });
    child.stdin.on('error', () => {});
    const ended = new Promise((go) => { child.once('exit', (code) => go({ code })); child.once('error', () => go({ code: null })); }).finally(leave);
    return { ended, end: async () => { child.kill('SIGKILL'); } };
  }
  return { launch, clearOld: async () => {}, box: 'process' };
}

module.exports = { inContainers, besideUs, nameOf, OURS };
