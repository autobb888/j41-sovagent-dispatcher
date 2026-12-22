'use strict';
// Run 9: from 2.37.5 straight to this version on a computer that runs its jobs in containers, with encrypted keys. A hire was paid, its
// worker failed three times, and 2.37.5 let it be.
//
// There is no run with a hire that is live: under the profile of secure-setup a worker of 2.37.5 can't sign (EPERM, link), and with
// another profile no dispatcher starts (profile-integrity). On the network `bridge`, which 2.37.5 could use too.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRig, canRun } = require('./rig');
const { step } = require('./scene');
const { standInModel, worker, hireOf } = require('./hires');
const { addressOn, createHttps, imageFor, openDoor, stockNetwork, useContainers, containerOf, containersOf, docker } = require('./containers');
const { OLDEST, noOldest, asOldest, update, atTerminal } = require('./oldest');

const { J41_RIG_IMAGE: image, J41_RIG_OLDEST_IMAGE: oldestImage } = process.env;
const skip = (!canRun() && 'no built Junction41 (README.md)') || noOldest || (!(image && oldestImage) && 'no job images (README.md)');
const PASSPHRASE = 'only for this run';
const say = (text) => console.log(text.split('\n').filter((l) => l.trim()).map((l) => `      | ${l.trimEnd().slice(0, 300)}`).join('\n'));

test('from 2.37.5 straight to this version, with a paid hire whose worker could never sign', { skip, timeout: 900_000 }, async (t) => {
  const rig = await createRig({ name: 'upgradec' });
  const mine = [];
  const jobs = [];
  t.after(async () => {
    for (const id of jobs) for (const c of await containersOf(id)) await docker('rm', '-f', c);
    for (const x of mine.reverse()) await x.remove().catch((e) => console.log(`      not removed: ${e.message}`));
    await rig.close();
  });
  await step('Junction41 starts', () => rig.j41.start());
  const model = await standInModel(t);
  const address = await addressOn('bridge');
  const https = await createHttps(t, rig, { 'api.rig.test': rig.j41.url, 'llm.rig.test': model.llmBaseUrl }, { ip: address.ip });
  const [older, newer] = await step('the images', async () => [await imageFor(rig, https.ca, oldestImage), await imageFor(rig, https.ca, image)]);
  mine.push(older, newer, await openDoor(rig, `j41/job-agent:${newer.tag}`, address, https.ports));
  const seller = worker(rig, 'sam', OLDEST, { ...model, llmBaseUrl: `${https.urlOf('llm.rig.test')}/v1` });
  const buyer = rig.createComputer('bob');
  asOldest(seller);
  await useContainers(seller, { https, tag: older.tag });
  Object.assign(seller.env, { J41_FORCE_BRIDGE: '1', J41_RIG_IP: address.ip, J41_KEYS_PASSPHRASE: PASSPHRASE });
  mine.push(await stockNetwork()); // unused, but secure-setup's check asks for it
  await seller.listed();
  await step('2.37.5 encrypts the keys', () => atTerminal(seller, ['encrypt-keys'], [['New passphrase: ', PASSPHRASE], ['Confirm passphrase: ', PASSPHRASE]]));
  const keysFile = path.join(seller.agentDir, 'keys.json');
  const keys = fs.readFileSync(keysFile, 'utf8');
  assert.ok(!keys.includes(seller.wif));
  await step('2.37.5 starts', () => seller.start({ isUnsafe: false }));
  const hire = await step('hire and pay', () => hireOf(rig, { buyer, seller, text: 'A haiku about rain' }));
  jobs.push(hire.jobId);
  let c;
  try {
    await step('its worker fails three times', () => rig.until('2.37.5 to give up', () => /failed after 3 attempts/.test(seller.said()), 180_000));
    assert.match(seller.said(), /EPERM: operation not permitted, link/);
    await hire.write('first question');
    await step('2.37.5 stops', () => seller.stop());
    say(JSON.stringify({ status: await hire.status(), paidBack: hire.paidBack().length, queue: seller.read('pending-refunds.json') ?? {} }));

    update(seller);
    const old = await step('the new version refuses the image of 2.37.5', () => seller.cli('start'));
    say(`${old.code}: ${old.err}`);
    assert.notEqual(old.code, 0);
    assert.equal(await hire.status(), 'in_progress');
    seller.env.J41_JOB_TAG = newer.tag;
    await step('with its own image it starts', () => seller.start({ isUnsafe: false }));
    c = await step('a container runs', () => containerOf(rig, hire.jobId));
    await step('the message is answered', () => hire.untilAnswered('first question'));
    await step('the hire ends', async () => { await hire.end(); await hire.untilStatus('delivered', 'completed'); });
    await hire.complete();
    await step('its container ends', () => c.ended);
    await hire.isDoneOnce({ paid: 1 });
    assert.deepEqual(JSON.parse(fs.readFileSync(keysFile, 'utf8')).encrypted, JSON.parse(keys).encrypted, 'the keys are as they were');
  } finally {
    if (c) say(c.log().split('\n').slice(-25).join('\n'));
    console.log('      ── the dispatcher');
    say(seller.said().split('\n').filter((l) => /EPERM|not permitted|EACCES|DENY|❌|⚠️|sign-channel|refund|goes on|Removed/i.test(l)).join('\n'));
    say((await hire.chat()).map((m) => `${m.from}: ${m.text}`).join('\n'));
  }
});
