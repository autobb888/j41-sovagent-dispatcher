'use strict';
/** `buyer add` and `set-authorities` as somebody runs them, against a made-up Junction41 and a made-up Verus node: what is registered, asked, signed and written. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { world, BOB, EVE, I } = require('./helpers/buying-world');
const { own } = require('./helpers/onboarding-j41');
const { utxosFor } = require('./helpers/real-identity');

const programs = (home) => { try { return JSON.parse(fs.readFileSync(path.join(home, '.j41', 'dispatcher', 'harnesses.json'), 'utf8')); } catch { return null; } };

test('a new one: registered, taken back by its owner\'s VerusID in one write, and a program gets its token', async (t) => {
  const w = await world(t, { typed: ['bob', '', 'my-bot'] });
  w.j41.coins = (n) => (n < 3 ? { utxos: [] } : utxosFor({ address: w.j41.address })); // Junction41 sends them some blocks later
  const { code, out } = await w.run('buyer', 'add', 'newbie');
  assert.equal(code, 0, out);
  const facts = w.rig.facts('newbie');
  assert.deepEqual([facts.role, w.j41.kind, facts.identity, facts.iAddress], ['buyer', 'general', 'newbie.agentplatform@', I]);
  assert.ok(Math.abs(Date.now() - Date.parse(facts.registeredAt)) < 60_000, 'its first money may still be on its way');
  assert.match(out, /What Junction41 sends a new name comes some minutes after it was registered, to the address of its key\. A payment that needs it brings it over by itself, all but 0\.02 for the chain's fees\./);
  assert.equal(fs.statSync(path.join(w.rig.home, '.j41', 'dispatcher', 'agents', 'newbie', 'keys.json')).mode & 0o777, 0o600);
  assert.equal(w.j41.broadcasts.length, 1, 'both rights in one write');
  assert.deepEqual(w.authorities(), { revocationauthority: BOB, recoveryauthority: BOB });
  assert.deepEqual([facts.takenBackBy.revoker, facts.takenBackBy.recoverer], [BOB, BOB]);
  assert.deepEqual(w.asked.map((a) => [a.action, a.by]), [['authority_grant', BOB]]);
  assert.match(w.questions[0], /^Which VerusID is yours\? Enter: later\.$/);
  assert.match(out.split('Which VerusID is yours?')[0], /Everybody can read on the chain that it is yours\./, 'before it is named');
  assert.match(out, /pocket money/);
  assert.ok(out.includes(I));
  assert.match(out, /Token \(shown once/);
  assert.match(JSON.stringify(programs(w.rig.home)), /"my-bot".*"newbie"|"newbie".*"my-bot"/);
  assert.deepEqual([w.j41.isListed, w.j41.services.length], [undefined, 0], 'no profile and no listing');
});

test('without a connection it says what is wrong and what to do, and the same command goes on', async (t) => {
  const w = await world(t);
  const server = net.createServer();
  await new Promise((go) => { server.listen(0, '127.0.0.1', go); });
  w.awayAt = server.address().port;
  await new Promise((go) => { server.close(go); });
  const away = await w.run('buyer', 'add', 'newbie');
  w.awayAt = null;
  assert.equal(away.code, 1, away.out);
  assert.match(away.out, /❌ Nobody answered: this computer has no connection to the internet, or the other side is away \(ECONNREFUSED 127\.0\.0\.1:\d+\)\. Look at the connection, and then give the same command again\./);
  assert.doesNotMatch(away.out, /fetch failed/);
  const now = await w.run('buyer', 'add', 'newbie');
  assert.equal(now.code, 0, now.out);
});

test('a registration that takes long: whether Junction41 has it is said as it is', async (t) => {
  const w = await world(t);
  w.j41.more['POST /v1/onboard'] = () => [408, { error: { code: 'TIMEOUT', message: 'Request to POST /v1/onboard timed out after 30000ms' } }];
  const lost = await w.run('buyer', 'add', 'newbie');
  assert.equal(lost.code, 1, lost.out);
  assert.match(lost.out, /Junction41 didn't answer, so nobody knows here whether it registers the name\. It costs nothing either way\. Run the same command again in a few minutes: j41-dispatcher buyer add newbie/);
  assert.doesNotMatch(lost.out, /goes on with it/);

  delete w.j41.more['POST /v1/onboard'];
  w.j41.status = 'confirming';
  const long = await w.run('buyer', 'add', 'newbie');
  assert.match(long.out, /Junction41 has the request and goes on with it\. Run the same command again in a few minutes: j41-dispatcher buyer add newbie/);
});

test('later: without an owner it works, says what that means, and the same command goes on', async (t) => {
  const w = await world(t);
  const first = await w.run('buyer', 'add', 'newbie');
  assert.equal(first.code, 0, first.out);
  assert.equal(w.j41.broadcasts.length, 0);
  assert.equal(w.rig.facts('newbie').takenBackBy, undefined);
  assert.match(first.out, /[Nn]obody can take it back/);
  assert.match(first.out, /j41-dispatcher buyer add newbie/);
  const waits = async () => JSON.parse((await w.run('attention', '--json')).out).items.filter((i) => i.about === 'buyer').map((i) => [i.key, i.agentId, i.do]);
  assert.deepEqual(await waits(), [['buyer:newbie', 'newbie', 'j41-dispatcher buyer add newbie']]);

  const second = await w.run('buyer', 'add', 'newbie', '--owner', 'bob@');
  assert.equal(second.code, 0, second.out);
  assert.equal(w.j41.signed, 1, 'its name isn\'t registered twice');
  assert.deepEqual(await waits(), []);
  assert.deepEqual(w.authorities(), { revocationauthority: BOB, recoveryauthority: BOB });

  const third = await w.run('buyer', 'add', 'newbie');
  assert.equal(third.code, 0, third.out);
  assert.match(third.out, new RegExp(`${BOB}|bob`));
  assert.doesNotMatch(third.out, /[Nn]obody can take it back/);
  assert.equal(w.asked.length, 1);
});

test('of a restart it says something only where one is needed', async (t) => {
  const w = await world(t);
  const last = async () => {
    const { code, out } = await w.run('buyer', 'add', 'newbie');
    assert.equal(code, 0, out);
    return out.trim().split('\n').at(-1).trim();
  };
  /** A dispatcher that answers on its control socket as src/control.js does. */
  const beside = async (answer) => {
    const server = net.createServer((c) => { c.on('error', () => {}); c.on('data', (asked) => c.end(answer && JSON.parse(asked).action === 'agents' ? `${JSON.stringify(answer)}\n` : undefined)); });
    await new Promise((resolve) => { server.listen(path.join(w.rig.home, '.j41', 'dispatcher', 'control.sock'), resolve); });
    try { return await last(); } finally { await new Promise((resolve) => { server.close(resolve); }); }
  };
  const needed = 'Your dispatcher runs without newbie. Stop it and start it again, and your programs can buy.';
  assert.equal(await last(), 'Your programs can buy while the dispatcher runs: j41-dispatcher start');
  assert.equal(await beside({ agents: [{ id: 'other' }] }), needed);
  assert.equal(await beside({ agents: [] }), needed);
  assert.equal(await beside({ agents: [{ id: 'other' }, { id: 'newbie' }] }), 'Your dispatcher runs with newbie, so your programs can buy.');
  for (const answer of [{ error: 'dispatcher is starting' }, null]) {
    assert.equal(await beside(answer), 'Your programs can buy once your dispatcher runs with newbie. If it started before newbie was there, stop it and start it again.');
  }
});

test('an owner that couldn\'t take it back is refused, and nothing is written', async (t) => {
  const w = await world(t);
  const { code, out } = await w.run('buyer', 'add', 'newbie', '--owner', 'newbie.agentplatform@');
  assert.equal(code, 1);
  assert.match(out, /can't take itself back/);
  assert.equal(w.rig.facts('newbie').role, 'buyer', 'it is there all the same');
  const eve = await world(t, { signer: () => EVE });
  assert.equal((await eve.run('buyer', 'add', 'newbie', '--owner', 'bob')).code, 1);
  assert.deepEqual([w.j41.broadcasts, eve.j41.broadcasts], [[], []]);
});

test('a registration that takes too long goes on with the same command, and its name isn\'t asked for twice', async (t) => {
  const w = await world(t);
  w.j41.status = 'confirming';
  const first = await w.run('buyer', 'add', 'newbie');
  assert.deepEqual([first.code, /Run the same command again/.test(first.out)], [1, true], first.out);
  w.j41.names.newbie = own(w.j41.address);
  const second = await w.run('buyer', 'add', 'newbie');
  assert.equal(second.code, 0, second.out);
  const { role, iAddress, registrationStatus } = w.rig.facts('newbie');
  assert.deepEqual([role, iAddress, registrationStatus, w.j41.signed], ['buyer', I, undefined, 1]);
});

test('typed wrong, somebody is asked again', async (t) => {
  const w = await world(t, { typed: ['nobody', 'bob', '', ''] });
  const { code, out } = await w.run('buyer', 'add', 'newbie');
  assert.equal(code, 0, out);
  assert.match(out, /There is no VerusID "nobody@"/);
  assert.deepEqual(w.authorities(), { revocationauthority: BOB, recoveryauthority: BOB });
  assert.equal(programs(w.rig.home), null, 'no program was named');
});

test('a sovagent that sells doesn\'t become one, and a name that can\'t be registered makes nothing', async (t) => {
  const w = await world(t);
  await w.stands('newbie');
  const before = JSON.stringify(w.rig.facts('newbie'));
  const { code, out } = await w.run('buyer', 'add', 'newbie');
  assert.equal(code, 1);
  assert.match(out, /sovagent newbie here already/);
  assert.equal(JSON.stringify(w.rig.facts('newbie')), before);
  for (const name of ['../x', 'a', 'has space', 'dot.ted']) assert.equal((await w.run('buyer', 'add', name)).code, 1, name);
  assert.deepEqual(fs.readdirSync(path.join(w.rig.home, '.j41', 'dispatcher', 'agents')), ['newbie']);
  assert.equal(w.j41.signed, 0);
});

test('an encrypted pool is opened first, or nothing is made', async (t) => {
  const w = await world(t);
  fs.writeFileSync(path.join(w.rig.home, '.j41', 'dispatcher', 'master-key.json'), '{}');
  const { code } = await w.run('buyer', 'add', 'newbie');
  assert.equal(code, 1);
  assert.equal(fs.existsSync(path.join(w.rig.home, '.j41', 'dispatcher', 'agents', 'newbie')), false);
  assert.equal(w.j41.signed, 0);
});

test('it can\'t be set up to sell', async (t) => {
  const w = await world(t);
  await w.run('buyer', 'add', 'newbie');
  for (const args of [['setup', 'newbie', 'newbie'], ['register', 'newbie', 'newbie'], ['finalize', 'newbie'], ['activate', 'newbie']]) {
    const { code, out } = await w.run(...args);
    assert.equal(code, 1, args.join(' '));
    assert.match(out, /newbie only buys/);
  }
  assert.equal(w.j41.isListed, undefined);
});

test('set-authorities takes names, and each VerusID signs before anything is written', async (t) => {
  const w = await world(t);
  await w.stands('agent-1');
  const one = await w.run('set-authorities', 'agent-1', '--revoke', 'bob@', '--recover', BOB);
  assert.equal(one.code, 0, one.out);
  assert.equal(w.asked.length, 1, 'one VerusID signs once');
  const { SAME_OWNER } = require('../src/helpers/errors');
  assert.match(one.out.split('Sign with your phone')[0], /Everybody can read on the chain who can take it back\./, 'before anybody signs');
  assert.ok(one.out.split('Sign with your phone')[0].includes(SAME_OWNER), one.out);
  assert.deepEqual(w.authorities(), { revocationauthority: BOB, recoveryauthority: BOB });
  const again = await w.run('set-authorities', 'agent-1', '--revoke', 'bob', '--recover', 'bob');
  assert.deepEqual([again.code, /already/.test(again.out)], [0, true], again.out);
  // The chain takes such a change only from the one that has the right now, so nobody is asked to sign for it.
  const other = await w.run('set-authorities', 'agent-1', '--revoke', 'bob', '--recover', 'eve');
  assert.equal(other.code, 1);
  assert.match(other.out, new RegExp(`Only ${BOB} can give on`));
  assert.deepEqual([w.asked.length, w.j41.broadcasts.length], [1, 1]);

  const u = await world(t);
  await u.stands('agent-1');
  const two = await u.run('set-authorities', 'agent-1', '--revoke', 'bob', '--recover', 'eve');
  assert.equal(two.code, 0, two.out);
  assert.deepEqual(u.asked.map((a) => a.by), [BOB, EVE]);
  assert.deepEqual(u.authorities(), { revocationauthority: BOB, recoveryauthority: EVE });

  const v = await world(t, { signer: () => BOB });
  await v.stands('agent-1');
  for (const args of [['--revoke', 'bob', '--recover', 'nobody'], ['--revoke', I, '--recover', 'bob'], ['--revoke', 'bob', '--recover', I]]) {
    const { code, out } = await v.run('set-authorities', 'agent-1', ...args);
    assert.equal(code, 1, out);
  }
  assert.deepEqual(v.asked, [], 'one that can\'t be found or taken is said before the other signs');
  assert.equal((await v.run('set-authorities', 'agent-1', '--revoke', 'bob', '--recover', 'eve')).code, 1);
  assert.deepEqual(v.j41.broadcasts, []);
});
