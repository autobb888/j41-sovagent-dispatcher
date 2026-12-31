'use strict';
/** What a buyer reads of a computer: what its seller says, and nothing that nobody said. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { offerSays, readOffer } = require('@junction41/sovagent-sdk/dist/offers/index.js');
const { planRentalServiceWrite } = require('../src/rental-period');
const { machineLine, machineOf } = require('../src/rental-setup');
const { homeOf, runWrites } = require('./helpers/write-run');

const HOME_GPU = { type: 'home-gpu', gpu: 'RTX 4090', vram_gb: 24, memory_mb: 32768, disk_gb: 100 };

test('of one\'s own computer its settings say it, and what is typed counts before them', () => {
  assert.deepEqual(machineOf({}, HOME_GPU), { gpu: 'RTX 4090', vramGb: 24, ramGb: 32, diskGb: 100 });
  assert.deepEqual(machineOf({ gpus: '2', cpu: ' Ryzen  9 ', cores: '16', region: 'nl', disk: '50' }, HOME_GPU), { gpu: 'RTX 4090', count: 2, vramGb: 24, cpu: 'Ryzen 9', cores: 16, ramGb: 32, diskGb: 50, region: 'NL' });
  assert.deepEqual(machineOf({}, { ...HOME_GPU, gpu: 'GPU', vram_gb: undefined, memory_mb: 512 }), { diskGb: 100 }, 'what an earlier version proposed is no name, and less than a GB isn\'t rounded up');
});

test('a rented computer says only what is typed, and where nobody says anything there is nothing', () => {
  assert.equal(machineOf({}, { type: 'vast', min_vram_gb: 24 }), undefined, 'the least that is looked for isn\'t what a buyer gets');
  assert.equal(machineOf(), undefined);
  assert.match(machineLine(undefined), /says nothing about the computer itself/);
  assert.equal(machineLine({ gpu: 'RTX 4090', count: 2, vramGb: 24, cores: 16, ramGb: 32, region: 'NL' }), 'Buyers read of the computer: 2 × RTX 4090 with 24 GB, 16 cores, 32 GB of memory, in NL.');
});

test('what can\'t be right is refused with what it takes', () => {
  for (const [option, value] of [['gpus', 'two'], ['vram', '0'], ['cores', '1.5'], ['region', 'Holland'], ['gpu', ' '], ['disk', '-1'], ['ram', '']]) {
    assert.throws(() => machineOf({ [option]: value }), (e) => e.code === 'MACHINE_INVALID' && e.message.startsWith(`--${option} is `) && /Nothing was written/.test(e.message), option);
  }
});

test('an offer of a computer takes exactly these', () => {
  const machine = machineOf({ gpus: '2', cpu: 'Ryzen 9', cores: '16', region: 'nl' }, HOME_GPU);
  const { body } = planRentalServiceWrite({ services: [], turnaround: '1 hour', price: 1, machine });
  assert.deepEqual([body.machine, 'description' in body && body.description], [machine, undefined], 'and no text of ours');
  const offer = { v: 1, id: 'a-box', name: 'A box', status: 'active', price: [{ currency: 'VRSCTEST', amount: '1' }], compute: { length: '60m', machine }, sovguard: 'none' };
  const read = readOffer(Buffer.from(JSON.stringify(offer)).toString('hex'));
  assert.ok(read.ok, read.field);
  assert.deepEqual(JSON.parse(JSON.stringify(offerSays(read.offer).machine)), machine);
});

test('a listing in the form of before has no place for it: that is said, and what it had it keeps', async (t) => {
  const home = homeOf(t, 'compute');
  fs.writeFileSync(path.join(home, '.j41', 'dispatcher', 'config.toml'), '[compute]\nenabled = true\n[compute.providers.box]\ntype = "vast"\nagent_id = "a"\napi_key = "not-a-key"\n', { mode: 0o600 });
  const { code, said } = await runWrites(home, ['rental-setup', 'a', '--price', '1', '--hours', '1', '--gpu', 'RTX 4090']);
  assert.equal(code, 1, said);
  assert.match(said, /--gpu: the listing of a name like this one has no place for it\. Nothing was written\./);
  const old = await runWrites(home, ['rental-setup', 'a', '--price', '1', '--hours', '1']);
  const [listing] = [...old.said.matchAll(/^registered: (.*)$/gm)].map(([, json]) => JSON.parse(json));
  assert.deepEqual([old.code, 'machine' in listing, /^Raw GPU rental\./.test(listing.description)], [0, false, true], old.said);
});
