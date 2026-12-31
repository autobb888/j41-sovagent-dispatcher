'use strict';
/**
 * 2.40.1, finding 11: a newcomer's `setup` never finished. The identity stood two blocks before Junction41's starting money, and
 * step 4 wrote at once; and step 4 registered the service of step 3 again, which Junction41 refuses.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { onboardingRig, own } = require('./helpers/onboarding-j41.js');
const { utxosFor, identityOfTx } = require('./helpers/real-identity.js');
const { waitForStartingMoney, WAIT_MS } = require('../src/starting-money.js');
const { keyAddress } = require('../src/key-names.js');

const SETUP = ['setup', 'agent-1', 'newbie', '--template', 'code-review', '--service-price', '0.5', '--service-turnaround', '1 hour', '--yes'];
const none = { utxos: [] };

for (const form of ['before', 'new']) {
  test(`a first setup, undisturbed: it waits for the starting money, and the service is registered once (key names: ${form})`, async (t) => {
    const { j41, start } = await onboardingRig(t, { isQuick: true, form });
    j41.status = 'registered';
    // What the address has when it is asked: first nothing, then only a coin that isn't its own, then the starting money.
    j41.coins = (n) => (n < 3 ? none : n < 5 ? utxosFor({ address: 'iPiVpd42L8USkzhvXNttuQCgioesR3Xf9x' }) : utxosFor({ address: j41.address }));
    const run = start(...SETUP);
    assert.equal(await run.done, 0, run.out);
    assert.equal(run.out.match(/starting money/gi).length, 1, run.out);
    assert.match(run.out, /Setup Complete/);
    assert.match(run.out, /already registered|already listed/);
    assert.equal(run.out.match(/Buyers read now: "Money back: the seller promises none\. [^"]+" To promise more: j41-dispatcher keys move agent-1, once, and then j41-dispatcher offer set agent-1 <offer> --refund-percent <n>/g)?.length, 1, run.out);
    assert.match(run.out, /Buyers' orders to agent-1: no server of Junction41 can read them\.$/m);
    assert.deepEqual(j41.services.map((s) => s.name), ['Code Review']);
    assert.equal(j41.broadcasts.length, 1);
    // The listing goes under the names that the registration began with, and none under the others.
    const written = Object.keys(identityOfTx(j41.broadcasts[0]).contentmultimap);
    const other = form === 'new' ? 'before' : 'new';
    for (const name of ['terms.policy', 'listing.status', 'listing.displayname']) {
      assert.deepEqual([form, other].map((f) => written.includes(keyAddress(name, 'verustest', f))), [true, false], name);
    }
  });
}

const TEMPLATE = SETUP.filter((a, i) => !/^--service/.test(a) && !/^--service/.test(SETUP[i - 1]));

test('a template without a terminal: nothing is made or registered before the price and the length are named, and the line to type stands there', async (t) => {
  const { home, j41, start } = await onboardingRig(t, { isQuick: true });
  for (const [more, left] of [[[], '--service-price <how much> --service-turnaround <how long, like 1h>'], [['--service-price', '2'], '--service-turnaround <how long, like 1h>'], [['--service-turnaround', '2h'], '--service-price <how much>']]) {
    const run = start(...TEMPLATE, ...more);
    assert.equal(await run.done, 1, run.out);
    assert.ok(run.out.includes(`yours to say, and nothing was made yet. Type:\n   j41-dispatcher setup agent-1 newbie --template code-review ${left}\n`), run.out);
  }
  assert.equal(fs.existsSync(path.join(home, '.j41', 'dispatcher', 'agents', 'agent-1')), false);
  assert.deepEqual([j41.broadcasts, j41.services], [[], []]);
});

test('a template at a terminal: the price and the length are asked, again until they can be read, and stand in the listing, without a markup', async (t) => {
  const asked = [];
  const answers = { price: ['', 'cheap', '0', '1.25'], last: ['', 'long', '3 hours'] };
  const { j41, start } = await onboardingRig(t, {
    isQuick: true,
    answer: (question) => { asked.push(question.trim()); assert.deepEqual(j41.broadcasts, []); return answers[/Price/.test(question) ? 'price' : 'last'].shift(); },
  });
  j41.status = 'registered';
  const run = start(...TEMPLATE);
  assert.equal(await run.done, 0, run.out);
  assert.deepEqual([...new Set(asked)], ['Price of a hire, in VRSCTEST:', 'How long does a hire last? (e.g. "1 hour", "24h"):']);
  assert.ok(run.out.indexOf('Price of a hire') < run.out.indexOf('Step 1/4'), run.out);
  const [service] = j41.services;
  assert.deepEqual([service.name, Number(service.price), service.turnaround], ['Code Review', 1.25, '3 hours']);
  assert.doesNotMatch(JSON.stringify(identityOfTx(j41.broadcasts[0]).contentmultimap), /markup/i);
});

test('the same command again after it is all there: the success box again', async (t) => {
  const { j41, start } = await onboardingRig(t, { isQuick: true });
  j41.status = 'registered';
  assert.equal(await start(...SETUP).done, 0);
  const again = start(...SETUP);
  assert.equal(await again.done, 0, again.out);
  assert.match(again.out, /Setup Complete/);
  assert.equal(j41.services.length, 1);
});

test('any other refusal of the service still fails', async (t) => {
  const { j41, start } = await onboardingRig(t, { isQuick: true });
  j41.status = 'registered';
  j41.refuseService = { code: 'DATASET_SERVICE_EXISTS', message: 'This seller already has an active dataset service.' };
  const run = start(...SETUP);
  assert.equal(await run.done, 1, run.out);
  assert.match(run.out, /Setup INCOMPLETE/);
});

test('register --finalize goes the same way, also with an identity that it takes up', async (t) => {
  const { j41, start, facts } = await onboardingRig(t, { isQuick: true });
  await start('init', '-n', '1').done;
  j41.address = facts().address;
  j41.names.newbie = own(j41.address);
  j41.coins = (n) => (n < 3 ? none : utxosFor({ address: j41.address }));
  const run = start('register', 'agent-1', 'newbie', '--finalize', '--profile-name', 'Newbie', '--profile-description', 'Reviews of code', '--service-name', 'Reviews', '--service-price', '1', '--service-description', 'd');
  assert.equal(await run.done, 0, run.out);
  assert.match(run.out, /Finalize stage: ready/, run.out);
  assert.equal(j41.services.length, 1);
});

test('waiting for the starting money: how long, and when not', async () => {
  const world = (answers, map = {}) => {
    const w = { at: 0, asked: 0, lines: [] };
    w.client = {
      getUtxos: async () => { const a = answers[Math.min(w.asked, answers.length - 1)]; w.asked += 1; if (a instanceof Error) throw a; return { utxos: a }; },
      getIdentityRaw: async () => ({ data: { identity: { contentmultimap: map } } }),
    };
    w.run = () => waitForStartingMoney({ client: w.client, address: 'Rme', now: () => w.at, sleep: async (ms) => { w.at += ms; }, log: (l) => w.lines.push(l) });
    return w;
  };
  const coin = (satoshis, address = 'Rme') => [{ satoshis, address }];

  const tooLittle = world([coin(1)]);
  await tooLittle.run();
  assert.deepEqual([tooLittle.asked, tooLittle.at, tooLittle.lines.length], [1, 0, 0], 'a coin that does not suffice: no wait');

  const older = world([[]], { iKind: ['00'], iSomething: ['00'] });
  await older.run();
  assert.equal(older.at, 0, 'one that has written before had its starting money');

  const never = world([[]], { iKind: ['00'] });
  await never.run();
  assert.ok(never.at >= WAIT_MS && never.at < WAIT_MS + 20_000);
  assert.equal(never.lines.length, 1);

  const shaky = world([[], new Error('503'), coin(0), coin(330_000)]);
  await shaky.run();
  assert.equal(shaky.asked, 4, 'a failed look is no answer');
});
