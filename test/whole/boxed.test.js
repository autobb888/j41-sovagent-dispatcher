'use strict';
// A hire that Junction41 can read, with its worker in a real job container of J41_RIG_IMAGE. The worker reaches Junction41 through the dispatcher's proxy,
// and so by another address than the one in Junction41's settings, and by https, as everywhere: its chat speaks nothing else through that proxy. The
// certificate is made here, and goes into an image of its own that is deleted at the end.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const tls = require('node:tls');
const { createRig, canRun, HOUR } = require('./rig');
const { good } = require('./scene');
const { standInModel, serviceOf, step, until, worker } = require('./sealed-scene');

const IMAGE = process.env.J41_RIG_IMAGE;
const skip = (!canRun() && 'no built Junction41 (README.md)') || (!IMAGE && 'J41_RIG_IMAGE names no image of the worker');

/** https in front of Junction41, under the name of the rig that a container can ask the proxy for: { url, ca, close }. */
async function httpsFront(folder, to) {
  const [key, ca] = ['key.pem', 'ca.pem'].map((f) => path.join(folder, f));
  const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '30', '-subj', '/CN=j41.rig.test', '-addext', 'subjectAltName=DNS:j41.rig.test', '-keyout', key, '-out', ca]);
  assert.equal(made.status, 0, String(made.stderr));
  const open = new Set();
  const server = tls.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(ca) }, (c) => {
    const up = net.connect(Number(new URL(to).port), '127.0.0.1');
    for (const [a, b] of [[c, up], [up, c]]) { open.add(a); a.on('error', () => b.destroy()); a.on('close', () => { open.delete(a); b.destroy(); }); a.pipe(b); }
  });
  server.on('tlsClientError', () => {});
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  return { url: `https://j41.rig.test:${server.address().port}`, ca, close() { for (const s of open) s.destroy(); server.close(); } };
}

test('a readable hire in a job container, by another address', { skip, timeout: 1_800_000 }, async (t) => {
  const model = await standInModel();
  t.after(() => model.close());
  const rig = await createRig({ name: 'boxed' });
  t.after(() => rig.close());
  const docker = (...args) => { const is = spawnSync('docker', args); assert.equal(is.status, 0, String(is.stderr)); return Buffer.concat([is.stdout, is.stderr]).toString(); };
  const front = await httpsFront(rig.home, rig.j41.url);
  t.after(() => front.close());
  const image = `${IMAGE}-${path.basename(rig.home).toLowerCase()}`;
  const folder = fs.mkdtempSync(path.join(rig.home, 'image-'));
  fs.copyFileSync(front.ca, path.join(folder, 'ca.pem'));
  fs.writeFileSync(path.join(folder, 'Dockerfile'), `FROM ${IMAGE}\nCOPY --chmod=644 ca.pem /etc/rig-ca.pem\nENV NODE_EXTRA_CA_CERTS=/etc/rig-ca.pem\n`);
  docker('build', '-q', '-t', image, folder);
  t.after(() => { // a run that failed leaves its container: the image is of this run alone, and so is what runs from it
    for (const id of String(spawnSync('docker', ['ps', '-aq', '--filter', `ancestor=${image}`]).stdout).split('\n').filter(Boolean)) spawnSync('docker', ['rm', '-f', id]);
    spawnSync('docker', ['image', 'rm', image]);
  });
  const boxes = () => docker('ps', '-aq', '--filter', `ancestor=${image}`).split('\n').filter(Boolean).map((id) => JSON.parse(docker('inspect', id))[0]).filter((c) => c.Mounts.some((m) => m.Source.startsWith(rig.home)));
  await step('Junction41 starts', () => rig.j41.start());
  const sue = worker(rig, 'sue', model, { image, apiUrl: front.url, env: { J41_PUBLIC_URL: rig.j41.url, NODE_EXTRA_CA_CERTS: front.ca } });
  const ben = rig.createComputer('ben');
  await step('the seller is listed, and starts', async () => { await sue.listed(); await sue.start(); });
  const client = await ben.client();
  const chatOf = async (id) => (await client.getChatMessages(id)).data.map((m) => m.content).join('\n');
  const jobId = await step('a hire', async () => (await good(ben, 'hire', 'ben', sue.identity, '--service', await serviceOf(rig, sue), '--amount', '3', '--description', 'A poem in a box', '--pay', '--wait')).jobId);
  await step('its worker sits in a container with its walls, and answers', async () => {
    await until('its work', async () => (await chatOf(jobId)).includes('A poem in a box'), 240_000).catch((e) => { throw new Error(`${e.message}\n${sue.said().slice(-3000)}`); });
    const all = boxes();
    assert.equal(all.length, 1);
    const [{ HostConfig: h, NetworkSettings: n, Config }] = all;
    console.log(`  network ${Object.keys(n.Networks)}, read-only ${h.ReadonlyRootfs}, capabilities dropped ${h.CapDrop}`);
    assert.deepEqual([h.ReadonlyRootfs, h.CapDrop], [true, ['ALL']]);
    assert.ok(Config.Env.includes(`J41_PUBLIC_URL=${rig.j41.url}`));
    assert.ok(!Config.Env.some((e) => e.includes(sue.wif)), 'no key is in its settings');
  });
  await step('it answers a question', async () => { const { out } = await ben.types(`j41-dispatcher job-chat ben ${jobId} --message "and how are you?"`); assert.match(out, /./); await until('its answer', async () => /Answer to: .*and how are you/.test(await chatOf(jobId)), 120_000); });
  await step('its work comes with a file, and the buyer has the bytes', async () => {
    const out = path.join(sue.dir, 'jobs', jobId, 'out');
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'poem.txt'), 'the bytes of a poem');
    await client.request('POST', `/v1/jobs/${jobId}/end-session`, { reason: 'enough' });
    await until('the delivery', async () => (await rig.sql('SELECT status FROM jobs WHERE id = $1', [jobId]))[0].status === 'delivered', 240_000).catch((e) => { throw new Error(`${e.message}\n${sue.said().slice(-3000)}`); });
    const { code, out: said } = await ben.types(`j41-dispatcher artifacts ben ${jobId} --out got`);
    assert.equal(code, 0, said);
    const all = fs.readdirSync(path.join(ben.home, 'got'), { recursive: true }).map(String);
    console.log(`  the buyer has: ${all}`);
    assert.ok(all.length > 0);
  });
  await step('it is sent back twice: the container that waits does it again, and once that is gone a new one', async () => {
    const again = async (words) => {
      const { code, out } = await ben.types(`j41-dispatcher send-back ben ${jobId} --reason "${words}"`, [[/\(y\/N\)/, 'y']]);
      assert.equal(code, 0, out);
      await until(`the work after "${words}"`, async () => {
        const [{ status }] = await rig.sql('SELECT status FROM jobs WHERE id = $1', [jobId]);
        return status === 'delivered' && (await client.getChatMessages(jobId)).data.some((m) => m.content.includes('Answer to:') && m.content.includes(words));
      }, 240_000).catch((e) => { throw new Error(`${e.message}\n${sue.said().slice(-3000)}`); });
      return boxes().filter((c) => c.State.Running).map((c) => c.Id);
    };
    const [first] = boxes().map((c) => c.Id);
    assert.deepEqual(await again('it does not rhyme'), [first], 'the same container did it');
    await rig.passTime(3 * HOUR);
    docker('stop', first); // as its dispatcher ends one whose time is over
    await until('no container', () => boxes().length === 0, 60_000);
    const [second, ...more] = await again('the last line is missing');
    assert.deepEqual([Boolean(second), second === first, more], [true, false, []]);
  });
  await step('the hire is accepted, and its container goes', async () => {
    let is;
    for (let i = 0; i < 25; i += 1) { ({ json: is } = await ben.cli('complete', 'ben', jobId, '--rating', '5', '--yes', '--json')); if (is.ok || !/not mined yet/.test(is.message ?? '')) break; await new Promise((r) => { setTimeout(r, 5000); }); }
    await until('it to be completed', async () => (await rig.sql('SELECT status FROM jobs WHERE id = $1', [jobId]))[0].status === 'completed', 60_000);
    await until('no container', () => boxes().length === 0, 240_000);
  });
  assert.deepEqual(rig.j41.troubles(/ERROR|FATAL/), []);
});
