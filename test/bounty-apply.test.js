process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { resolveApplyListing, buildBountyApplyMessage } = require('../src/bounty-apply.js');

const A = { id: 'svc-a', name: 'Alpha', status: 'active', service_type: 'agent' };
const B = { id: 'svc-b', name: 'Beta', status: 'active', service_type: 'agent' };
const DS = { id: 'svc-d', status: 'active', service_type: 'dataset' };
const OFF = { id: 'svc-o', status: 'inactive', service_type: 'agent' };

test('the single active agent listing is used when --service is omitted', () => {
  assert.deepEqual(resolveApplyListing([A, DS, OFF], undefined), { serviceId: 'svc-a' });
});

test('no active agent listing is a clear error', () => {
  const r = resolveApplyListing([DS, OFF], undefined);
  assert.match(r.error, /no active 'agent' listing/);
  assert.equal(r.serviceId, undefined);
});

test('several listings without --service is an error naming them', () => {
  const r = resolveApplyListing([A, B], undefined);
  assert.match(r.error, /--service/);
  assert.match(r.error, /svc-a/);
  assert.match(r.error, /svc-b/);
});

test('--service must be one of the active agent listings', () => {
  assert.deepEqual(resolveApplyListing([A, B], 'svc-b'), { serviceId: 'svc-b' });
  assert.match(resolveApplyListing([A, B], 'svc-d').error, /not one of your active/);
  assert.match(resolveApplyListing([A, DS], 'svc-d').error, /not one of your active/);
  assert.match(resolveApplyListing([A, OFF], 'svc-o').error, /not one of your active/);
});

// Wave 2: the canonical apply message, same golden as the backend, SDK, dashboard and MCP.
test('J41-BOUNTY-APPLY golden', () => {
  assert.equal(
    buildBountyApplyMessage('b-golden', 'svc-golden', 'iGoldenApplicant', 1700000000),
    'J41-BOUNTY-APPLY|Bounty:b-golden|Service:svc-golden|Applicant:iGoldenApplicant|Ts:1700000000|I apply to claim this bounty with this listing.',
  );
  assert.throws(() => buildBountyApplyMessage('b', '', 'i', 1), /serviceId/);
  assert.throws(() => buildBountyApplyMessage('b', 's', 'i', 1.5), /timestamp/);
});

// The real apply-bounty command, through commander, with the SDK's J41Agent faked
// (test/fixtures/buyer-cli-driver.js). It replaces two source scans.
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { generateKeypair, verifyMessage } = require('@junction41/sovagent-sdk/dist/index.js');
const { bountyHash } = require('@junction41/sovagent-sdk/dist/signing/bounty-v1.js');
const { signedBounty } = require('./helpers/sealed-j41-bounties');
const BOUNTY = signedBounty();
delete BOUNTY.id;
const DRIVER = path.join(__dirname, 'fixtures', 'buyer-cli-driver.js');

function applyBounty(argv, scenario) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-bounty-apply-'));
  const kp = generateKeypair('verustest');
  const dir = path.join(home, '.j41', 'dispatcher', 'agents', 'seller1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({ identity: 'seller1@', iAddress: 'iSeller11111111111111111111111', address: kp.address, wif: kp.wif }));
  const scen = path.join(home, 'scenario.json');
  const calls = path.join(home, 'calls.jsonl');
  fs.writeFileSync(scen, JSON.stringify({ bounty: BOUNTY, ...scenario }));
  fs.writeFileSync(calls, '');
  const r = spawnSync(process.execPath, [DRIVER, 'apply-bounty', 'seller1', ...argv], {
    encoding: 'utf8', input: '', timeout: 60_000,
    env: { ...process.env, HOME: home, J41_DRIVER_SCENARIO: scen, J41_DRIVER_CALLS: calls },
  });
  const log = fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const folder = path.join(dir, 'bounties');
  const notes = fs.existsSync(folder) ? fs.readdirSync(folder).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(folder, f), 'utf8'))) : [];
  return { r, kp, notes, applies: log.filter((c) => c.call === 'applyToBounty') };
}

test('apply-bounty sends the listing it resolved and signs the canonical message with the session identity', () => {
  const { r, kp, applies } = applyBounty(['b-7', '--service', 'svc-b', '--message', 'hi'], { services: [A, B, DS], session: { verusId: 'iSessionApplicant' } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(applies.length, 1, r.stdout + r.stderr);
  const { bountyId, body } = applies[0];
  assert.equal(bountyId, 'b-7');
  assert.equal(body.serviceId, 'svc-b');
  assert.equal(body.message, 'hi');
  assert.ok(Number.isInteger(body.timestamp));
  const msg = buildBountyApplyMessage('b-7', 'svc-b', 'iSessionApplicant', body.timestamp);
  assert.ok(verifyMessage(msg, kp.address, body.signature, 'verustest'), 'signed over the listing and the session identity');
  assert.equal(verifyMessage(buildBountyApplyMessage('b-7', 'svc-a', 'iSessionApplicant', body.timestamp), kp.address, body.signature, 'verustest'), false);
});

test('apply-bounty without --service uses the single active agent listing; several listings refuse before applying', () => {
  const one = applyBounty(['b-8'], { services: [A, DS, OFF], session: { verusId: 'iS' } });
  assert.equal(one.r.status, 0, one.r.stderr);
  assert.equal(one.applies[0].body.serviceId, 'svc-a');
  const two = applyBounty(['b-9'], { services: [A, B], session: { verusId: 'iS' } });
  assert.equal(two.r.status, 1);
  assert.match(two.r.stderr, /--service/);
  assert.deepEqual(two.applies, []);
});

test('apply-bounty with no session identity applies nothing', () => {
  const { r, applies } = applyBounty(['b-10'], { services: [A], session: null });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no session identity/);
  assert.deepEqual(applies, []);
});

test('apply-bounty writes down the bounty and the listing before the application goes out, by the listing\'s name on the chain', () => {
  const offer = { ...B, offer: { id: 'offer-7' } };
  for (const [services, service] of [[[A], 'Alpha'], [[offer], 'offer-7']]) {
    const { r, applies: [sent] } = applyBounty(['b-7'], { services, session: { verusId: 'iS' } });
    assert.equal(r.status, 0, r.stderr);
    const [{ listings, ...note }] = sent.notes;
    assert.deepEqual(note, { v: 1, bountyId: 'b-7', bounty: bountyHash(BOUNTY.line) });
    assert.deepEqual(listings.map((l) => [l.service, l.serviceId]), [[service, services[0].id]]);
  }
});

test('the note stays when Junction41 says no, or its answer is lost: an application may be there all the same', () => {
  for (const applyThrows of [{ message: 'Bounty is no longer accepting applications', code: 'BOUNTY_CLOSED', statusCode: 400 }, { message: 'fetch failed' }]) {
    const { r, notes } = applyBounty(['b-7'], { services: [A], session: { verusId: 'iS' }, applyThrows });
    assert.equal(r.status, 1);
    assert.match(r.stderr, new RegExp(applyThrows.message));
    assert.equal(notes.length, 1);
  }
});

test('nothing is sent or written for a bounty that can\'t be awarded, or that says something else than its poster signed', () => {
  for (const [bounty, says] of [[{ ...BOUNTY, line: null }, /in the form of before/], [{ ...BOUNTY, amount: 30 }, /isn't what its poster signed/]]) {
    const { r, notes, applies } = applyBounty(['b-7'], { services: [A], session: { verusId: 'iS' }, bounty });
    assert.equal(r.status, 1);
    assert.match(r.stderr, says);
    assert.deepEqual([notes, applies], [[], []]);
  }
});

test('Junction41 has the application already: it is noted here, an award is taken now, and that is no failure', () => {
  const no = (code, statusCode = 409) => ({ code, statusCode, message: `no: ${code}` });
  const had = (more = {}) => ({ ...BOUNTY, applications: [{ id: 'x', applicant_verus_id: 'iOther', service_id: 'svc-z' }, { id: 'y', applicant_verus_id: 'iS', service_id: 'svc-a', ...more }] });
  const go = (applyThrows, bounty = had()) => applyBounty(['b-7'], { services: [A], session: { verusId: 'iS' }, bounty, applyThrows });
  for (const [e, bounty] of [[no('ALREADY_APPLIED')], [no('ALREADY_SELECTED'), had({ selected: true })], [no('BOUNTY_CLOSED', 400), had({ selected: true })]]) {
    const { r, notes } = go(e, bounty);
    assert.deepEqual([r.status, r.stderr], [0, ''], e.code);
    assert.match(r.stdout, /✅ Noted here\. Junction41 had this application already, and an award of this bounty is taken now\./);
    assert.deepEqual(notes.map((n) => [n.bountyId, n.listings.map((l) => l.serviceId)]), [['b-7', ['svc-a']]]);
  }
  const other = go(no('ALREADY_SELECTED'), had({ service_id: 'svc-b', selected: true }));
  assert.equal(other.r.status, 1);
  assert.match(other.r.stderr, /with another listing\. For that one: j41-dispatcher apply-bounty seller1 b-7 --service svc-b/);
  for (const [e, bounty] of [[no('BOUNTY_CLOSED', 400)], [no('BOUNTY_CLOSED', 400), BOUNTY], [no('SELF_AWARD', 403)]]) {
    const { r } = go(e, bounty);
    assert.equal(r.status, 1, 'it isn\'t among the winners, so it didn\'t work');
    assert.match(r.stderr, new RegExp(`❌ no: ${e.code}`));
  }
});
