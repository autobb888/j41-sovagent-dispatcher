'use strict';
/**
 * A stop, a kill and a host shutdown with REAL worker containers, against the stand-in Junction41
 * (test/helpers/standin-j41.js). Run by hand, not by `npm test`: it needs Docker and a job image built
 * from this checkout.
 *
 *   J41_JOB_IMAGE=j41-check J41_JOB_TAG=latest bash scripts/build-image.sh
 *   HOME=$(mktemp -d) node test/docker/stop-start.js j41-check
 *
 * It adds one layer to that image (the stand-in's SDK, as `standin`), starts a dispatcher in a new HOME
 * with keys made for this run, and removes its containers and that layer again. Test keys only, no
 * outside host. A small relay container puts the stand-in on Docker's bridge.
 */
const assert = require('node:assert');
const path = require('path');
const { execFileSync, spawn } = require('child_process');
const { createStandin, until } = require('../helpers/standin-j41');

const BASE = process.argv[2];
if (!BASE) { console.error('usage: node test/docker/stop-start.js <job image>'); process.exit(2); }
const IMAGE = `${BASE}-standin`;
const JOB = `dockerproof-${Date.now().toString(36)}`;
const docker = (...a) => execFileSync('docker', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const mine = (...a) => docker('ps', ...a, '--no-trunc', '--format', '{{.ID}}', '--filter', `label=j41.job.id=${JOB}`).split('\n').filter(Boolean);
const t0 = Date.now();
const step = (s) => console.log(`${String(Math.round((Date.now() - t0) / 1000)).padStart(4)}s  ${s}`);

(async () => {
  let relay = null;
  const s = await createStandin({ docker: { image: IMAGE, url: async (socket) => {
    relay = docker('run', '-d', '--rm', '--user', `${process.getuid()}:${process.getgid()}`, '-v', `${path.dirname(socket)}:/s`, '--entrypoint', 'node', BASE, '-e',
      `const net = require('net'); net.createServer((a) => { const b = net.connect('/s/${path.basename(socket)}'); a.pipe(b).pipe(a); a.on('error', () => b.destroy()); b.on('error', () => a.destroy()); }).listen(8080)`);
    const url = `http://${docker('inspect', '--format', '{{.NetworkSettings.Networks.bridge.IPAddress}}', relay)}:8080`;
    await until('the relay', () => fetch(url).then(() => true, () => false), 20000);
    return url;
  } } });
  let d = null;
  const says = (text) => s.seller(JOB).filter((x) => x === `Answer to: ${text}`).length;
  const answered = (text) => until(`an answer to "${text}"`, () => says(text), 90000);
  const clean = (when) => {
    assert.strictEqual(s.st.jobs.get(JOB).status, 'in_progress', `${when}: the hire goes on`);
    for (const m of ['deliverJob', 'submitAttestation']) assert.strictEqual(s.calls(m).length, 0, `${when}: no ${m}`);
    assert.deepStrictEqual(Object.keys(s.read('pending-refunds.json') || {}), [], `${when}: no refund`);
  };
  try {
    execFileSync('docker', ['build', '-q', '-t', IMAGE, '-f', '-', path.join(__dirname, '..', 'helpers')], {
      input: [`FROM ${BASE}`, 'COPY . /standin/',
        `ENV NODE_OPTIONS="-r /standin/standin-preload.js" J41_STANDIN_ROLE=worker J41_STANDIN_URL=${s.url}`,
        `ENV J41_STANDIN_AGENTS='${JSON.stringify(s.recs)}'`, ''].join('\n'),
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    s.addJob(JOB);
    d = await s.start();
    const [first] = await until('the container', () => { const c = mine(); return c.length && c; }, 60000);
    step(`the hire runs in container ${first.slice(0, 12)}`);
    s.buyerSays(JOB, 'one');
    await answered('one');
    step('the buyer has an answer');

    const r = await s.cli('ctl', 'shutdown');
    assert.strictEqual(r.code, 0, r.out);
    assert.strictEqual((await d.exit).code, 0);
    assert.deepStrictEqual(mine('-a'), [], 'the container is gone');
    clean('after ctl shutdown');
    assert.strictEqual(s.seller(JOB).filter((x) => /paid time keeps running/.test(x)).length, 1);
    s.buyerSays(JOB, 'in the break');
    step('ctl shutdown: the dispatcher and the container are gone, the hire is not delivered, the buyer was told; the buyer writes');
    d = await s.start();
    await answered('in the break');
    step('start: answered');

    d.child.kill('SIGKILL');
    await d.exit;
    const orphan = mine();
    step(`kill -9 of the dispatcher; the container is ${orphan.length ? 'still up' : 'gone'}`);
    s.buyerSays(JOB, 'after the kill');
    d = await s.start();
    await until('a new container', () => { const c = mine(); return c.length === 1 && c[0] !== orphan[0]; }, 60000);
    await answered('after the kill');
    clean('after the kill');
    step('start: a new container, answered, no refund');

    const [c] = mine();
    d.child.kill('SIGTERM');
    const stopping = spawn('docker', ['stop', '-t', '30', c], { stdio: 'ignore' }); // Docker stops the workers too
    await new Promise((res) => stopping.on('exit', res));
    assert.strictEqual((await d.exit).code, 0);
    clean('after a host shutdown');
    s.buyerSays(JOB, 'after the shutdown');
    step('SIGTERM to the dispatcher and `docker stop` of the worker at once: nothing attested or delivered');
    s.st.jobs.get(JOB).session = { endsAt: new Date(Date.now() + 60000).toISOString() };
    d = await s.start();
    await answered('after the shutdown');
    step('start: answered');
    await until('the delivery', () => s.st.jobs.get(JOB).status === 'delivered', 120000);
    assert.strictEqual(s.calls('deliverJob').length, 1);
    step('the hire was delivered at its end, once');
    for (const text of ['one', 'in the break', 'after the kill', 'after the shutdown']) assert.strictEqual(says(text), 1, `"${text}" is answered once`);
    assert.strictEqual(s.seller(JOB).filter((x) => x === 'Answer to: Write a haiku about rain').length, 1, 'the first work was done once');
    console.log('\nPASS');
  } catch (e) {
    process.exitCode = 1;
    console.error(e);
    console.error(`\n--- what the dispatcher printed last ---\n${d ? d.out.slice(-6000) : ''}\n--- the chat ---\n${s.seller(JOB).join('\n')}`);
  } finally {
    await s.close();
    for (const id of mine('-a')) { try { docker('rm', '-f', id); } catch { /* gone */ } }
    if (relay) docker('rm', '-f', relay);
    try { docker('rmi', IMAGE); } catch { /* never built */ }
  }
})();
