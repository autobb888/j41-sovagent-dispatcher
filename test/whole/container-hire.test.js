'use strict';
// Run 8: an ordinary hire with its job in a container, as an operator has it (containers.js says what differs). From the payment to
// the delivery, with a stop and a start of the dispatcher in the middle, and between them a start that is refused because of the
// firewall. Whatever the worker signs, it asks for from inside. And the same on the network `bridge`, without the proxy.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRig, canRun } = require('./rig');
const { step } = require('./scene');
const { standInModel, worker, hireOf } = require('./hires');
const { GATEWAY, addressOn, createHttps, imageFor, openDoor, stockNetwork, networkWithDoor, useContainers, containerOf, containersOf, docker } = require('./containers');

const image = process.env.J41_RIG_IMAGE;
const skip = (!canRun() && 'no built Junction41 (README.md)') || (!image && 'no job image (README.md)');
const PROFILE = path.join(__dirname, '..', '..', 'node_modules/@junction41/secure-setup/profiles/seccomp-agent.json');
const say = (text) => console.log(text.split('\n').filter((l) => l.trim()).map((l) => `      | ${l.trimEnd().slice(0, 300)}`).join('\n'));
const FIREWALL = /sudo ufw allow proto tcp from 172\.\d+\.0\.0\/16 to 172\.\d+\.0\.1 port \d+/;

/** What a dispatcher keeps about its hires, as it lies on the disk. */
function hiresOnDisk(c) {
  const files = {};
  const look = (dir) => {
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, f.name);
      if (f.isDirectory()) look(file); else if (f.isFile() && /jobs\/|queue|reactivation|active-jobs|refund|seen/.test(file)) files[path.relative(c.dir, file)] = fs.readFileSync(file, 'utf8');
    }
  };
  look(c.dir);
  return files;
}

async function hireInContainer(t, { isBridge }) {
  const rig = await createRig({ name: isBridge ? 'bridge' : 'container' });
  const mine = []; // what isn't the rig's own, in the order in which it is made
  const jobs = [];
  t.after(async () => {
    for (const id of jobs) for (const c of await containersOf(id)) await docker('rm', '-f', c);
    for (const x of mine.reverse()) await x.remove().catch((e) => console.log(`      not removed: ${e.message}`));
    await rig.close();
  });
  await step('Junction41 starts', () => rig.j41.start());
  const model = await standInModel(t);
  const address = isBridge ? await addressOn('bridge') : null;
  const https = await createHttps(t, rig, { 'api.rig.test': rig.j41.url, 'llm.rig.test': model.llmBaseUrl }, { ip: address?.ip });
  const its = await step('the image', () => imageFor(rig, https.ca));
  mine.push(its);
  const { tag } = its;
  if (isBridge) mine.push(await openDoor(rig, `j41/job-agent:${tag}`, address, https.ports));
  const seller = worker(rig, 'sam', undefined, { ...model, llmBaseUrl: `${https.urlOf('llm.rig.test')}/v1` });
  const buyer = rig.createComputer('bob');
  await useContainers(seller, { https, tag });
  if (isBridge) Object.assign(seller.env, { J41_FORCE_BRIDGE: '1', J41_RIG_IP: address.ip });
  await step('the seller is listed', () => seller.listed());

  let network = await stockNetwork();
  mine.push({ remove: () => network.remove() });
  const change = async (make) => { await network.remove(); network = await make(); };
  const withDoor = () => networkWithDoor(rig, `j41/job-agent:${tag}`, Number(seller.env.J41_EGRESS_PROXY_PORT));
  if (!isBridge) {
    const no = await step('`start` refuses while the firewall keeps the containers from the proxy', () => seller.cli('start'));
    say(no.err);
    assert.equal(no.code, 1);
    assert.match(no.err, FIREWALL);
    await change(withDoor);
  }
  await step('the seller\'s dispatcher starts', () => seller.start({ isUnsafe: false }));
  say(seller.said().split('\n').filter((l) => /Security:|\[egress\]|\[security\]|⚠️|image/i.test(l)).join('\n'));

  const hire = await step('hire and pay', () => hireOf(rig, { buyer, seller, text: 'A haiku about rain' }));
  jobs.push(hire.jobId);
  const isAsAnOperatorHasIt = ({ info: { HostConfig: host, Config: config }, info }) => {
    const env = Object.fromEntries(config.Env.map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)]));
    say(JSON.stringify({ user: config.User, readOnly: host.ReadonlyRootfs, network: host.NetworkMode, dns: host.Dns, capDrop: host.CapDrop, security: host.SecurityOpt.map((o) => o.slice(0, 26)), binds: host.Binds.map((b) => b.split(':').slice(1).join(':')), proxy: env.J41_EGRESS_PROXY }));
    assert.deepEqual([host.ReadonlyRootfs, host.NetworkMode, host.CapDrop], [true, isBridge ? 'bridge' : 'j41-isolated', ['ALL']]);
    assert.equal(env.J41_EGRESS_PROXY, isBridge ? undefined : `http://${GATEWAY}:${seller.env.J41_EGRESS_PROXY_PORT}`);
    assert.deepEqual(JSON.parse(host.SecurityOpt.find((o) => o.startsWith('seccomp=')).slice(8)), JSON.parse(fs.readFileSync(PROFILE, 'utf8')), 'the stock profile');
    assert.ok(!JSON.stringify(info).includes(seller.wif), 'the key isn\'t in the container');
  };
  const first = await step('its container runs', () => containerOf(rig, hire.jobId));
  let second;
  try {
    isAsAnOperatorHasIt(first);
    await step('the job runs', () => hire.untilStatus('in_progress'));
    await step('the first message is answered', () => hire.ask('first question'));
    await step('Junction41 has started the hire\'s clock', () => rig.until('the clock', async () => (await hire.row()).session_started_at));
    await step('the dispatcher stops', () => seller.stop());
    const atStop = await hire.chat();
    await first.ended;
    assert.deepEqual(await containersOf(hire.jobId), [], 'its container is gone');
    await step('the buyer writes meanwhile', () => hire.write('second question'));

    if (!isBridge) {
      // The firewall is in the way again: `start` refuses, and the hire that waits doesn't notice.
      await change(stockNetwork);
      const state = async () => ({ files: hiresOnDisk(seller), job: await hire.row(), chat: await hire.chat() });
      const before = await state();
      say(`on the disk: ${Object.keys(before.files).filter((f) => !f.startsWith('jobs/')).join(', ')}`);
      const refused = await step('`start` is refused while the hire waits', () => seller.cli('start'));
      say(refused.err);
      assert.equal(refused.code, 1);
      assert.match(refused.err, FIREWALL);
      assert.doesNotMatch(refused.out, /\[Poll\]|goes on|Container started/);
      assert.deepEqual(await containersOf(hire.jobId), []);
      const after = await state();
      delete before.job.updated_at; delete after.job.updated_at;
      assert.deepEqual(after, before, 'the hire is as it was');
      await change(withDoor);
    }
    await step('the dispatcher starts', () => seller.start({ isUnsafe: false }));
    second = await step('a new container runs', () => containerOf(rig, hire.jobId, { but: first.id }));
    isAsAnOperatorHasIt(second);
    await step('that message is answered', () => hire.untilAnswered('second question'));
    await step('and one more', () => hire.ask('third question'));
    const after = (await hire.chat()).slice(atStop.length);
    assert.deepEqual(after.filter((m) => m.from === 'seller').map((m) => m.text), ['Answer to: second question', 'Answer to: third question']);
    await step('the buyer ends the session', () => hire.end());
    await step('delivered', () => hire.untilStatus('delivered', 'completed'));
    await hire.complete();
    await step('its container ends', () => second.ended);
    await hire.isDoneOnce({ paid: 1 });
  } finally {
    for (const c of [first, second].filter(Boolean)) { console.log(`      ── container ${c.id.slice(0, 12)}`); say(c.log()); }
    const signed = fs.readFileSync(path.join(seller.home, 'signed.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    console.log('      ── what the workers asked the dispatcher to sign or write');
    say(signed.map((s) => `${s.method} ${s.what} ${s.ok ? 'ok' : JSON.stringify(s.error)}`).join('\n'));
    console.log('      ── the dispatcher');
    say(seller.said().split('\n').filter((l) => /EPERM|not permitted|EACCES|denied|DENY|❌|⚠️|refund/i.test(l)).join('\n'));
    say((await hire.chat()).map((m) => `${m.from}: ${m.text}`).join('\n'));
  }
}

test('an ordinary hire with its job in a container', { skip, timeout: 900_000 }, (t) => hireInContainer(t, { isBridge: false }));
test('the same on the network `bridge`', { skip, timeout: 900_000 }, (t) => hireInContainer(t, { isBridge: true }));
