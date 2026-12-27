'use strict';
/** The mark of an account beside its name: in the lists and heads of the real commands, and where a dispatcher runs. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { scene, BUYER, JOB, SELLER, iAddress } = require('./helpers/pay-scene');
const { createWarnings, markOrNotSaid, NOT_SAID } = require('../src/warning-mark');
const { createLists } = require('../src/lists');
const { listRoutes } = require('../src/lists/routes');
const { runListCommand } = require('../src/lists/command');
const { createListScreens } = require('../src/tui/list-screens');
const { bountyLines } = require('../src/bounty-apply');
const { testKey } = require('./helpers/real-identity');
const { signedJob } = require('./helpers/signed-hire');
const { homeOf, runWrites } = require('./helpers/write-run');
const { ME } = require('./helpers/write-scenes');

const SCREEN = path.join(__dirname, 'fixtures', 'screen.js');
const BAD = iAddress(3);
const WARNING = [{ kind: 'stopped', times: 1, last: '2026-12-20T00:00:00.000Z', text: 'Stopped by Junction41 on 20 December' }];
const MARK = '[!] Warning: Stopped by Junction41 on 20 December';

/** The scene, whose Junction41 has the address of the warnings, and notes something about `bad`. */
async function warned(t, bad, answers = () => false) {
  const x = await scene(t);
  const asked = [];
  x.s.answers = (q) => {
    if (q.at !== 'GET /v1/warnings') return answers(q);
    const accounts = q.query.get('accounts').split(',');
    asked.push(accounts);
    q.send(200, { data: accounts.filter((a) => bad.includes(a)).map((account) => ({ account, warning: WARNING })) });
    return true;
  };
  return { ...x, asked, text: async (...args) => { const r = await x.run(args, { typed: '' }); assert.equal(r.status, 0, r.stderr); return r.stdout; } };
}

test('bounties: who posted one has their mark, one question asks for all of them, and each says how many have applied', async (t) => {
  // As the lists come: the number of those who applied, and not who they are. That is in the bounty itself.
  const bounties = [
    { id: 'b1', title: 'One', amount: 1, status: 'open', poster_verus_id: BAD, application_count: 1 },
    { id: 'b2', title: 'Two', amount: 1, status: 'open', poster_verus_id: SELLER, application_count: 3 },
    { id: 'b3', title: 'Three', amount: 1, status: 'open', poster_verus_id: SELLER, application_count: 0 },
    { id: 'b4', title: 'Four', amount: 1, status: 'open', poster_verus_id: SELLER }, // a Junction41 of before says no number
  ];
  const { asked, text } = await warned(t, [BAD], ({ at, send }) => { if (!/^GET \/v1\/(me\/)?bounties/.test(at)) return false; send(200, { data: bounties }); return true; });
  const open = await text('list-bounties');
  assert.ok(open.includes(`  Number: b1\n  Posted by ${BAD}  ${MARK}\n`), open);
  assert.equal(open.split(MARK).length, 2);
  const mine = await text('my-bounties', 'agent-1');
  assert.ok(mine.includes(`Posted by ${BAD}  ${MARK}\n`), mine);
  assert.equal(mine.split(MARK).length, 2);
  assert.deepEqual(open.match(/open .*/g).map((line) => line.replace(/^open +/, '')), ['1', '3', '0', '?']);
  assert.deepEqual(mine.match(/\(open.*/g), ['(open, 1 applicant)', '(open, 3 applicants)', '(open, 0 applicants)', '(open)']);
  assert.deepEqual(asked, [[BAD, SELLER], [BAD, SELLER]]);
  const data = JSON.parse(await text('list-bounties', '--json'));
  assert.deepEqual(data.map((b) => [b.warning, b.application_count]), [[WARNING, 1], [null, 3], [null, 0], [null, undefined]]);
  assert.doesNotMatch(bountyLines(bounties, { coin: 'VRSC' }).join('\n'), /Posted by/);
});

test('the menu\'s hire: what is noted about the seller stands there before the money is asked for, and where that isn\'t known it says so', async (t) => {
  let noted; let isAway = false;
  const { s, run } = await warned(t, [BAD], ({ at, send }) => {
    if (/^GET \/v1\/agents\/[^/]+$/.test(at)) { send(200, { data: { id: noted.seller, name: 'shop', kind: 'agent', ...noted.listing } }); return true; }
    if (/^GET \/v1\/(agents\/[^/]+\/services|services\/agent\/[^/]+)$/.test(at)) { send(200, { data: [{ id: 'svc-1', name: 'Letters', serviceType: 'agent', price: 1, currency: 'VRSCTEST' }] }); return true; }
    return false;
  });
  const said = s.answers;
  s.answers = (q) => (isAway && q.at === 'GET /v1/warnings' ? false : said(q));
  const before = async (seller, listing) => {
    noted = { seller, listing };
    const { stdout, stderr } = await run(['hireScreen', '[]', JSON.stringify(['agent-1', 'type', seller, 'svc-1'])], { typed: '', program: SCREEN });
    const at = stdout.indexOf('? Amount:');
    assert.ok(at > 0, `${stdout}\n${stderr}`);
    return [MARK, NOT_SAID].map((line) => stdout.slice(0, at).includes(line));
  };
  assert.deepEqual(await before(SELLER, { warning: WARNING }), [true, false]);
  assert.deepEqual(await before(SELLER, { warning: null }), [false, false]);
  assert.deepEqual([await before(BAD), await before(SELLER)], [[true, false], [false, false]], 'a listing that says nothing of it: Junction41 is asked');
  isAway = true;
  assert.deepEqual(await before(SELLER), [false, true]);
});

test('the menu says how many have applied to each bounty, where Junction41 says it', async (t) => {
  const home = homeOf(t);
  const rows = [2, 1, 0, undefined].map((application_count, i) => ({ id: `b${i}`, title: `Work ${i}`, amount: 1, status: 'open', poster_verus_id: ME, application_count }));
  const env = { ANSWERS: JSON.stringify({ getMyBounties: { data: rows }, getBounties: { data: rows } }), ASKED: path.join(home, 'asked') };
  for (const [screen, keys] of [['myBountiesScreen', { agentId: ['a'], bountyId: ['__back'] }], ['browseBountiesScreen', { bountyId: ['__back'] }]]) {
    const { code, said } = await runWrites(home, ['screen', screen, JSON.stringify(keys)], { env });
    assert.equal(code, 0, said);
    const shown = said.split('\n').filter((line) => /Work \d/.test(line)).slice(0, 4).map((line) => line.match(/\d+ applicants?|$/)[0]);
    assert.deepEqual(shown, ['2 applicants', '1 applicant', '0 applicants', ''], `${screen}\n${said}`);
  }
});

test('who is chosen for a bounty: before the choice the menu names those of whom Junction41 didn\'t say anything', async (t) => {
  const home = homeOf(t);
  const applications = [BAD, SELLER].map((who, i) => ({ id: `a${i}`, applicant_verus_id: who, message: 'me' }));
  const screen = async (over) => {
    const bounty = { id: 'b1', title: 'One', amount: 1, status: 'open', poster_verus_id: ME, applications: applications.map((a, i) => ({ ...a, ...over[i] })) };
    const env = { ANSWERS: JSON.stringify({ getMyBounties: { data: [bounty] }, getBounty: bounty }), ASKED: path.join(home, 'asked') };
    const { code, said } = await runWrites(home, ['screen', 'myBountiesScreen', JSON.stringify({ agentId: ['a'], bountyId: ['b1'], action: ['select'], selectedIds: [[]], ok: [''] })], { env });
    assert.equal(code, 0, said);
    assert.match(said, /Select winners[^]*No winners selected/);
    return said.match(/.*didn't say.*/g);
  };
  assert.deepEqual(await screen([{}, {}]), [`  Junction41 didn't say whether anything is noted about ${BAD} or ${SELLER}.`]);
  assert.deepEqual(await screen([{ warning: WARNING }, {}]), [`  Junction41 didn't say whether anything is noted about ${SELLER}.`]);
  assert.equal(await screen([{ warning: WARNING }, { warning: null }]), null);
});

test('before the award the menu says what it costs with Junction41\'s part', async (t) => {
  const home = homeOf(t);
  const bounty = { id: 'b1', title: 'One', amount: '1.2347', currency: 'VRSCTEST', status: 'open', poster_verus_id: ME, applications: [BAD, SELLER].map((who, i) => ({ id: `a${i}`, applicant_verus_id: who })) };
  const env = { ANSWERS: JSON.stringify({ getMyBounties: { data: [bounty] }, getBounty: bounty }), ASKED: path.join(home, 'asked') };
  const { code, said } = await runWrites(home, ['screen', 'myBountiesScreen', JSON.stringify({ agentId: ['a'], bountyId: ['b1'], action: ['select'], selectedIds: [['a0', 'a1']], confirm: [false] })], { env });
  assert.equal(code, 0, said);
  assert.match(said, /Each winner is paid 1\.2347 VRSCTEST, and Junction41 gets 0\.061735 VRSCTEST for each: 2\.59287 VRSCTEST for 2 winners\./);
});

test('a Junction41 that doesn\'t know the address of the warnings yet: the lists are as they were', async (t) => {
  const { s, run } = await scene(t);
  const row = { id: 'x1', serviceType: 'agent', price: 1, currency: 'VRSCTEST', verusId: SELLER, qualifiedName: 'shop.agentplatform@', name: 'Essay' };
  const lists = { 'GET /v1/bounties': [{ id: 'b1', title: 'One', amount: 1, status: 'open', poster_verus_id: BAD, application_count: 1 }], 'GET /v1/services': [row, { ...row, id: 'x2', warning: null }],
    'GET /v1/datasets': [{ id: 'd1', title: 'Rain', seller: { verusId: SELLER } }] };
  s.answers = ({ at, send }) => { if (!lists[at]) return false; send(200, { data: lists[at], meta: { total: 2 } }); return true; };
  const text = async (...args) => { const r = await run(args, { typed: '' }); assert.equal(r.status, 0, r.stderr); return r.stdout; };
  const open = await text('list-bounties');
  assert.deepEqual([open.includes('Number: b1'), /warning/i.test(open)], [true, false], open);
  assert.doesNotMatch(await text('listings', '--kind', 'agent'), /warning/i);
  // A program is told that it isn't known, and not that nothing is noted.
  const of = ({ warning, warningUnknown }) => [warning, warningUnknown];
  const [bounty] = JSON.parse(await text('list-bounties', '--json'));
  assert.deepEqual(of(bounty), [null, true]);
  assert.deepEqual(JSON.parse(await text('listings', '--kind', 'agent', '--json')).rows.map(of), [[null, true], [null, undefined]], 'the second brings its own');
  assert.deepEqual(JSON.parse(await text('listings', '--kind', 'data', '--json')).rows.map(of), [[null, true]]);
});

test('accept-job: what is noted about the buyer stands before the price, and where that isn\'t known it says so', async (t) => {
  // Here the sovagent of the scene sells, and its shop buys.
  for (const [noted, line] of [[{ [SELLER]: WARNING }, `   The buyer: ${MARK}`], [undefined, `   ${markOrNotSaid(undefined, 'buyer')}`], [{}, null]]) {
    const buyer = { ...testKey(), iAddress: SELLER };
    const { s, run } = await scene(t, { warned: noted, payTo: buyer.address });
    s.job = signedJob({ buyer, seller: BUYER, id: JOB, serviceId: 'svc-1' });
    const { stdout, stderr } = await run(['accept-job', 'agent-1', JOB], { typed: '' });
    const lines = stdout.split('\n');
    const price = lines.findIndex((l) => /Hire pays:/.test(l));
    assert.ok(price > 0, `${stdout}\n${stderr}`);
    assert.deepEqual(lines.filter((l) => /Warning|didn't say/.test(l)), line ? [line] : []);
    if (line) assert.ok(lines.indexOf(line) < price, stdout);
  }
});

test('job-chat, chat and ctl jobs: a program is told where it isn\'t known', async (t) => {
  const { home, s, run } = await scene(t);
  s.job.status = 'in_progress';
  s.answers = ({ at, send }) => {
    if (at === `GET /v1/agents/${SELLER}`) { send(200, { data: { id: SELLER, name: 'shop', kind: 'model', services: [] } }); return true; }
    if (!at.endsWith(`/v1/jobs/${JOB}/messages`)) return false;
    send(200, { data: at.startsWith('GET') ? [] : { id: 'm1' } });
    return true;
  };
  const of = ({ warning, warningUnknown }) => [warning, warningUnknown];
  const json = async (...args) => { const r = await run([...args, '--json'], { typed: '' }); const is = JSON.parse(r.stdout.slice(r.stdout.indexOf('{'))); assert.notEqual(is.ok, false, `${r.stdout}${r.stderr}`); return is; };
  assert.deepEqual(of(await json('job-chat', 'agent-1', JOB)), [null, true]);
  assert.deepEqual(of(await json('job-chat', 'agent-1', JOB, '--message', 'hello')), [null, true]);

  const model = http.createServer((_req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ service: 'dispatcher', choices: [{ message: { role: 'assistant', content: 'hi' } }] })); });
  await new Promise((r) => { model.listen(0, '127.0.0.1', r); });
  t.after(() => { model.closeAllConnections(); model.close(); });
  const dir = path.join(home, '.j41', 'dispatcher');
  const { saveAccessGrant } = require('../src/buyer-access');
  saveAccessGrant(path.join(dir, 'agents'), 'agent-1', SELLER, { endpointUrl: `http://127.0.0.1:${model.address().port}/j41/proxy/v1`, apiKey: 'sk-1', models: ['m'] });
  assert.deepEqual(of(await json('chat', 'agent-1', SELLER, '--job', JOB, '--message', 'hi')), [null, true]);

  const daemon = net.createServer((c) => c.on('data', () => c.end(`${JSON.stringify({ active: [{ jobId: JOB, agentId: 'agent-1', buyer: BAD }], sealed: [{ jobId: JOB, agentId: 'agent-1', buyer: BAD, asks: [] }] })}\n`)));
  await new Promise((r) => { daemon.listen(path.join(dir, 'control.sock'), r); });
  t.after(() => daemon.close());
  const jobs = await json('ctl', 'jobs');
  assert.deepEqual([...jobs.active, ...jobs.sealed].map(of), [[null, true], [null, true]]);
});

test('job-chat: its head has the seller\'s mark, when it is read and when something is sent', async (t) => {
  const { s, text } = await warned(t, [SELLER], ({ at, send }) => {
    if (at !== `GET /v1/jobs/${JOB}/messages` && at !== `POST /v1/jobs/${JOB}/messages`) return false;
    send(200, { data: at.startsWith('GET') ? [] : { id: 'm1' } });
    return true;
  });
  s.job.status = 'in_progress';
  assert.match(await text('job-chat', 'agent-1', JOB), /^The seller: \[!\] Warning: Stopped by Junction41 on 20 December$/m);
  assert.match(await text('job-chat', 'agent-1', JOB, '--message', 'hello'), /^The seller: \[!\] Warning: Stopped/m);
  assert.deepEqual(JSON.parse(await text('job-chat', 'agent-1', JOB, '--json')).warning, WARNING);
  assert.deepEqual(JSON.parse(await text('job-chat', 'agent-1', JOB, '--message', 'more', '--json')).warning, WARNING);
});

test('job-chat and inspect: where somebody runs the seller for its owner, the marks of both stand after the line that names them', async (t) => {
  const { s, text } = await warned(t, [], ({ at, send }) => {
    if (at !== `GET /v1/jobs/${JOB}/messages` && at !== `POST /v1/jobs/${JOB}/messages`) return false;
    send(200, { data: at.startsWith('GET') ? [] : { id: 'm1' } });
    return true;
  });
  const its = (as) => [{ kind: 'refund_open', times: 1, last: '2026-12-01', text: `As the ${as} of a@: it owes a refund`, as }];
  const runBy = { host: 'iHost', hostName: 'cloud@', owner: 'iOwner', ownerName: 'maria@', says: 'x', warning: its('host'), ownerWarning: its('owner') };
  Object.assign(s.job, { status: 'in_progress', runBy });
  for (const command of [['job-chat', 'agent-1', JOB], ['job-chat', 'agent-1', JOB, '--message', 'hello'], ['inspect', 'agent-1', JOB]]) {
    const said = await text(...command);
    assert.match(said, /cloud@ runs this sovagent for maria@[^\n]*\n *cloud@  \[!\] Warning: As the host of a@: it owes a refund\n *maria@  \[!\] Warning: As the owner of a@/, command.join(' '));
    assert.deepEqual(JSON.parse(await text(...command, '--json')).runBy, runBy, command.join(' '));
  }
  s.job.runBy = { ...runBy, warning: null, ownerWarning: undefined };
  assert.doesNotMatch(await text('job-chat', 'agent-1', JOB), /Warning|didn't say/);
});

test('guest list: the owner of a sovagent that is run here has the mark, and `--json` has it', async (t) => {
  const { home, text, asked } = await warned(t, [BAD]);
  const dir = path.join(home, '.j41', 'dispatcher', 'agents', 'helper');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent-config.json'), JSON.stringify({ guest: { owner: BAD, agreement: 'agreement-1' } }));
  fs.writeFileSync(path.join(dir, 'guest.json'), JSON.stringify({ name: 'helper@', ownerName: 'ann@', step: 'asked', openUntil: null }));
  const said = await text('guest', 'list');
  assert.ok(said.includes(`  helper (helper@), of ann@  ${MARK}\n    waits for the yes of ann@\n`), said);
  assert.deepEqual(asked, [[BAD]]);
  const [row] = JSON.parse(await text('guest', 'list', '--json')).data;
  assert.deepEqual([row.ownerWarning, 'warningUnknown' in row], [WARNING, false]);
});

test('inspect --orders: each seller has their mark, one question asks for all, and a program gets the same', async (t) => {
  const orders = [SELLER, BAD, SELLER].map((sellerVerusId, i) => ({ id: jobNo(i + 1), jobHash: 'ab', status: 'accepted', sellerVerusId, amount: 2, currency: 'VRSCTEST', timestamps: { created: '2026-12-26T00:00:00.000Z' } }));
  let isAway = false;
  const { s, asked, text } = await warned(t, [BAD], ({ at, send }) => { if (at !== 'GET /v1/me/jobs') return false; send(200, { data: orders }); return true; });
  const said = s.answers;
  s.answers = (q) => (isAway && q.at === 'GET /v1/warnings' ? false : said(q));
  const shown = await text('inspect', 'agent-1', '--orders');
  assert.deepEqual(shown.split('\n').filter((l) => l.includes('VRSCTEST')).map((l) => l.endsWith(`2 VRSCTEST  ${BAD}  ${MARK}`)), [false, true, false], shown);
  assert.deepEqual(asked, [[SELLER, BAD]]);
  const of = async () => JSON.parse(await text('inspect', 'agent-1', '--orders', '--json')).orders.map((o) => [o.seller, o.warning, o.warningUnknown]);
  assert.deepEqual(await of(), [[SELLER, null, undefined], [BAD, WARNING, undefined], [SELLER, null, undefined]]);
  isAway = true;
  assert.deepEqual((await of()).map((o) => o.slice(1)), [[null, true], [null, true], [null, true]]);
  assert.doesNotMatch(await text('inspect', 'agent-1', '--orders'), /arning|didn't say/);
});

test('logs: the buyer of a running job has the mark', async (t) => {
  const { home, asked, text } = await warned(t, [BAD]);
  const jobs = path.join(home, '.j41', 'dispatcher', 'jobs');
  fs.mkdirSync(path.join(jobs, '_live'), { recursive: true });
  for (const [i, who] of [BAD, SELLER].entries()) {
    fs.mkdirSync(path.join(jobs, jobNo(i)));
    fs.writeFileSync(path.join(jobs, jobNo(i), 'buyer.txt'), `${who}\n`);
    fs.writeFileSync(path.join(jobs, '_live', `${jobNo(i)}.log`), 'x');
  }
  const shown = await text('logs');
  assert.ok(shown.includes(`buyer: ${BAD}  ${MARK}  [active]\n`), shown);
  assert.ok(shown.includes(`buyer: ${SELLER}  [active]\n`), shown);
  assert.deepEqual(asked.map((a) => a.toSorted()), [[BAD, SELLER].toSorted()]);
});

test('the menu\'s keys of a sovagent that sells access: each buyer has the mark, also in the question', async (t) => {
  const { home, run } = await warned(t, [BAD]);
  const dir = path.join(home, '.j41', 'dispatcher', 'agents', 'agent-1');
  const key = (buyerVerusId, i) => ({ key: `sk-${i}234567890abcdef`, buyerVerusId, createdAt: '2026-12-26T00:00:00.000Z', expiresAt: '2099-01-01T00:00:00.000Z', revoked: false, usage: { requests: 1, inputTokens: 1, outputTokens: 1 } });
  fs.writeFileSync(path.join(dir, 'api-keys.json'), JSON.stringify({ keys: [BAD, SELLER].map(key) }));
  const screen = async (...answers) => { const { stdout, stderr } = await run(['configureServicesScreen', '[]', JSON.stringify(['agent-1', ...answers])], { typed: '', program: SCREEN }); return `${stdout}${stderr}`; };
  const list = await screen('api_buyers');
  assert.ok(list.includes(`buyer: «buyer-supplied: ${BAD}»  ${MARK}\n`), list);
  assert.ok(list.includes(`buyer: «buyer-supplied: ${SELLER}»\n`), list);
  const revoke = await screen('api_revoke', 0);
  assert.match(revoke, /\(\w+\)  \[!\] Warning: Stopped by Junction41 on 20 December\n/);
  assert.ok(revoke.includes(`? Revoke key for ${BAD}?  ${MARK}`), revoke);
  assert.match(await screen('api_review'), /\(1 reqs\)  \[!\] Warning: Stopped/);
});

test('contracts list and sold: the other side has the mark, and a program gets the same', async () => {
  const { runContractsCommand } = require('../src/access-contract-seller');
  const { startControlApi } = require('../src/control-api');
  const row = { state: 'active', listing: 'svc-1', kind: 'model', mode: 'pass', currency: 'VRSCTEST', agentId: 'a1' };
  const give = (data) => () => ({ status: 200, body: { data } });
  const routes = [
    { method: 'GET', path: '/v1/owner/contracts', handler: give([BAD, SELLER].map((seller, i) => ({ ...row, localId: `c-${i}`, seller, paymentUnreported: [{ kind: 'first', amount: '1', txid: 'ab', attempts: 1 }] }))) },
    { method: 'GET', path: '/v1/owner/seller/contracts', handler: give([BAD, SELLER].map((buyer, i) => ({ ...row, localId: `s-${i}`, buyer }))) },
  ];
  const api = startControlApi({}, {}, { port: 0, routes });
  await new Promise((r) => { api.server.once('listening', r); });
  try {
    const { asked, warnings } = book();
    for (const [action, who] of [['list', 'seller'], ['sold', 'buyer']]) {
      const run = async (o, given = warnings) => { const out = []; await runContractsCommand(action, [], o, { log: (l) => out.push(String(l)) }, { port: api.server.address().port, token: api.token, warnings: given }); return out; };
      const [first, ...rest] = await run({});
      assert.ok(first.includes(`${who} ${BAD}  ${MARK}  pass`), first);
      assert.doesNotMatch(rest.join('\n'), /\[!\]/);
      const of = async (...a) => JSON.parse((await run({ json: true }, ...a))[0]).map((c) => [c[who], c.warning, c.warningUnknown]);
      assert.deepEqual(await of(), [[BAD, WARNING, undefined], [SELLER, null, undefined]]);
      assert.deepEqual(await of(createWarnings({ client: () => ({ getWarnings: async () => { throw new Error('away'); } }) })), [[BAD, null, true], [SELLER, null, true]]);
    }
    assert.deepEqual(asked, [[BAD, SELLER]]);
  } finally { api.server.closeAllConnections(); await new Promise((r) => { api.server.close(r); }); }
});

test('seal-chat --read: whoever wrote has the mark', async (t) => {
  const { deriveJobAddress } = require('../src/seal-address-run');
  const { ensureSeed } = require('../src/seal-address-store');
  const { sealChatArmor } = require('../src/seal-chat');
  let messages = [];
  const { home, s, text } = await warned(t, [SELLER], ({ at, send }) => { if (at !== `GET /v1/jobs/${JOB}/messages`) return false; send(200, { data: messages }); return true; });
  const dir = path.join(home, '.j41', 'dispatcher', 'agents', 'agent-1');
  const { addressHex, ivk } = await deriveJobAddress(ensureSeed(dir), BUYER, JOB, 'buyer');
  fs.writeFileSync(path.join(dir, `seal-${JOB}.json`), JSON.stringify({ ivkHex: Buffer.from(ivk).toString('hex') }));
  Object.assign(s.job, { buyerSealAddressHex: addressHex, sellerSealAddressHex: addressHex });
  messages = [{ id: 'm1', senderVerusId: SELLER, contentEncoding: 'j41-seal-v1', content: await sealChatArmor(addressHex, 'oak crate') }];
  const said = await text('seal-chat', 'agent-1', JOB, '--read', '--yes');
  assert.ok(said.includes(`${SELLER}: ${MARK}\n${SELLER}: oak crate`), said);
  assert.deepEqual(JSON.parse(await text('seal-chat', 'agent-1', JOB, '--read', '--yes', '--json')).warning, WARNING);
});

test('chat: its head has the mark that the seller\'s card brings', async (t) => {
  const { home, s, run } = await warned(t, [], ({ at, send }) => {
    if (at !== `GET /v1/agents/${SELLER}`) return false;
    send(200, { data: { id: SELLER, name: 'shop', kind: 'model', warning: WARNING, services: [] } });
    return true;
  });
  const { saveAccessGrant } = require('../src/buyer-access');
  saveAccessGrant(path.join(home, '.j41', 'dispatcher', 'agents'), 'agent-1', SELLER, { endpointUrl: 'http://127.0.0.1:9/v1', apiKey: 'sk-1', models: ['m'] });
  const { stdout } = await run(['chat', 'agent-1', SELLER, '--job', JOB, '--message', 'hi'], { typed: '' });
  assert.match(stdout, /^The seller: \[!\] Warning: Stopped by Junction41 on 20 December$/m, s.hits.join('\n'));
});

test('listings: the mark stands after the seller\'s name, in every kind of row, and a program gets it as Junction41 sends it', async (t) => {
  const row = { serviceType: 'agent', price: 1, currency: 'VRSCTEST', verusId: SELLER, qualifiedName: 'shop.agentplatform@' };
  const { text } = await warned(t, [], ({ at, send }) => {
    if (at !== 'GET /v1/services') return false;
    send(200, { data: [{ ...row, id: 's1', name: 'Essay', warning: WARNING }, { ...row, id: 's2', name: 'Other', warning: null }], meta: { total: 2 } });
    return true;
  });
  const lines = (await text('listings', '--kind', 'agent')).split('\n').filter((l) => l.includes('shop.agentplatform@'));
  assert.deepEqual(lines.map((l) => l.includes(MARK)), [true, false], lines.join('\n'));
  const { rows } = JSON.parse(await text('listings', '--kind', 'agent', '--json'));
  assert.deepEqual(rows.map((r) => r.warning), [WARNING, null]);
});

test('hire, pay, extend and pay-rework: the mark stands before the question and in the answer of a program; what Junction41 didn\'t say is said, and stops nobody', async (t) => {
  const inWork = (s) => { s.job.status = 'in_progress'; };
  const each = [
    [['hire', 'agent-1', SELLER, '--service', 'svc-1', '--amount', '2', '--pay'], () => {}],
    [['pay', 'agent-1', JOB], () => {}],
    [['extend', 'agent-1', JOB, '--amount', '1'], inWork],
    [['extend', 'agent-1', JOB, '--amount', '1', '--no-pay'], inWork],
    [['pay-rework', 'agent-1', JOB], (s) => {
      Object.assign(s.job, { status: 'rework', reworkInvoice: { extensionId: 'rw-1', amount: 1, fee: 0.05 } });
      s.extensions.push({ id: 'rw-1', kind: 'rework', amount: 1, status: 'approved', requester: BUYER, agentTxid: null, feeTxid: null });
    }],
  ];
  const answers = [[{ [SELLER]: WARNING }, MARK, { warning: WARNING }], [undefined, NOT_SAID, { warning: null, warningUnknown: true }], [{}, null, { warning: null }]];
  await Promise.all(each.map(async ([command, prepare]) => {
    for (const [noted, line, fields] of answers) {
      const what = `${command[0]}${command.includes('--no-pay') ? ' --no-pay' : ''}: ${line}`;
      const { s, run } = await scene(t, { warned: noted });
      prepare(s);
      const { stdout } = await run(command, { typed: 'n\n' });
      const question = stdout.indexOf('(y/N)');
      assert.ok(question > 0, `${what}: ${stdout}`);
      const at = [MARK, NOT_SAID].map((x) => stdout.split(x).length - 1);
      assert.deepEqual(at, [line === MARK ? 1 : 0, line === NOT_SAID ? 1 : 0], `${what}: ${stdout}`);
      if (line) assert.ok(stdout.indexOf(line) < question, `${what}: ${stdout}`);
      assert.deepEqual([s.broadcasts, s.ordered], [[], []], what);
      const { out } = await run(command);
      assert.deepEqual([out.ok, out.warning, out.warningUnknown], [true, fields.warning, fields.warningUnknown], `${what}: ${JSON.stringify(out)}`);
      assert.equal(s.broadcasts.length, command.includes('--no-pay') ? 0 : 1, what);
    }
  }));
});

/** What the lists ask, with BAD as the one that something is noted about. */
function book() {
  const asked = [];
  const warnings = createWarnings({ client: () => ({ getWarnings: async (accounts) => { asked.push(accounts); return accounts.includes(BAD) ? [{ account: BAD, warning: WARNING }] : []; } }) });
  return { asked, warnings };
}
const NOW = Date.parse('2026-12-27T00:00:00.000Z');
const jobNo = (n) => `0000000${n}-2222-4333-8444-555555555555`;

test('attention, sales and refunds: the other side\'s mark, in the text, as data and in the menu', async (t) => {
  const { home } = await scene(t);
  const dir = path.join(home, '.j41', 'dispatcher');
  fs.writeFileSync(path.join(dir, 'pending-refunds.json'), JSON.stringify({ [jobNo(3)]: { status: 'pending_approval', refundAmount: 1, agentId: 'agent-1', buyerAddress: 'RWfwnMvcP2MjhgT2zWyuVDJuHsF1GzDYVN', orphan: { buyerVerusId: BAD, currency: 'VRSCTEST' }, enqueuedAt: '2026-12-26T00:00:00.000Z' } }));
  const jobs = [BAD, SELLER].map((buyerVerusId, i) => ({ id: jobNo(i + 5), agent: 'agent-1', buyerVerusId, status: 'completed', amount: 1, currency: 'VRSCTEST', timestamps: { created: '2026-12-26T00:00:00.000Z' } }));
  const running = {
    held: () => [BAD, SELLER].map((buyer, i) => ({ jobId: jobNo(i + 1), agentId: 'agent-1', stage: 'accept', reason: 'its price is low', paid: false, buyer, heldSince: '2026-12-26T00:00:00.000Z' })),
    disputes: async () => ({ items: [{ jobId: jobNo(4), agentId: 'agent-1', buyer: BAD, until: null }], notAsked: [] }),
    agentIds: () => ['agent-1'], jobsOf: async (_id, { offset }) => jobs.slice(offset),
  };
  const { asked, warnings } = book();
  const routes = listRoutes(createLists({ dir, running, warnings, now: () => NOW }), warnings);
  const call = async (_method, at) => (await routes.find((r) => r.path === at.split('?')[0]).handler({ url: new URL(at, 'http://x') })).body.data;
  const said = [];
  const o = { dir, call, io: { log: (line) => said.push(line) } };
  const { items } = await runListCommand('attention', { json: true }, o);
  assert.deepEqual(Object.fromEntries(items.map((i) => [i.id, i.warning])), { [jobNo(1)]: WARNING, [jobNo(2)]: null, [jobNo(3)]: WARNING, [jobNo(4)]: WARNING });
  assert.ok(items.every((i) => !('who' in i)));
  assert.deepEqual(asked, [[BAD, SELLER]], 'one question for all');
  said.length = 0;
  await runListCommand('attention', {}, o);
  assert.equal(said.join('\n').split(`    The buyer: ${MARK}`).length, 4, said.join('\n'));
  said.length = 0;
  await runListCommand('sales', {}, o);
  assert.deepEqual(said.filter((l) => l.includes('VRSCTEST')).map((l) => l.endsWith(MARK)), [true, false], said.join('\n'));
  const refunds = await call('GET', '/v1/owner/refunds');
  assert.deepEqual(refunds.items.map((r) => [r.warning, 'who' in r]), [[WARNING, false]]);

  const shown = [];
  const screens = createListScreens({ dir, call, clear: () => {}, print: (l) => shown.push(l), run: async () => {}, prompt: async (q) => { shown.push(...(q.choices ?? []).map((c) => c.name)); return { [q.name]: '__back' }; } });
  for (const name of ['attention', 'refunds', 'sales']) { shown.length = 0; await screens[name](); assert.ok(shown.some((l) => l.includes(MARK)), `${name}: ${shown.join('\n')}`); }

  // Where a person decides in the menu it says so when it isn't known, and in the rows of a list it doesn't.
  const wanted = { key: 'purchase:p1', about: 'purchase', id: 'p1', agentId: null, amount: '1', currency: 'VRSCTEST', since: null, until: null, text: 'my-program wants to buy work', do: 'j41-dispatcher approvals approve p1', warning: null };
  const owed = { ...refunds.items[0], warning: null };
  for (const [name, item, question, who] of [
    ['attention', wanted, /Do you buy it\?/, 'seller'], ['attention', { ...wanted, about: 'data', do: 'j41-dispatcher data-open agent-1 1' }, /Press Enter/, 'seller'],
    ['attention', { ...wanted, about: 'dispute', do: 'j41-dispatcher respond-dispute agent-1 1' }, /Press Enter/, 'buyer'], ['refunds', owed, /What do you want to do\?/, 'buyer'],
  ]) {
    for (const isKnown of [false, true]) {
      const picks = [0, '__back', '__back'];
      const seen = [];
      const menu = createListScreens({
        dir, call: async () => ({ items: [{ ...item, ...(!isKnown && { warningUnknown: true }) }], next: null, notAsked: [] }), clear: () => {}, print: (l) => seen.push(l.trim()), run: async () => assert.fail('nothing was said yet'),
        prompt: async (q) => { seen.push(...(q.choices ?? []).map((c) => c.name), q.message); return { [q.name]: picks.shift() }; },
      });
      await menu[name]();
      const at = [seen.indexOf(markOrNotSaid(undefined, who)), seen.findIndex((l) => question.test(l))];
      assert.equal(seen.filter((l) => /didn't say/.test(l)).length, isKnown ? 0 : 1, seen.join('\n'));
      assert.ok(at[1] > at[0] && at[0] > 0 === !isKnown, `${name}: ${seen.join('\n')}`);
    }
  }

  const answer = await call('GET', `/v1/owner/warnings?accounts=${BAD},${SELLER},shop%40`);
  assert.deepEqual(answer, [{ account: BAD, warning: WARNING }, { account: SELLER, warning: null }]);
  assert.deepEqual(await call('GET', '/v1/owner/warnings'), []);

  // Junction41 is away: a program is told that it isn't known, and only of somebody.
  const away = createWarnings({ client: () => ({ getWarnings: async () => { throw new Error('away'); } }) });
  running.held = () => [{ jobId: jobNo(1), agentId: 'agent-1', stage: 'accept', reason: 'its price is low', paid: false, buyer: BAD }, { jobId: jobNo(2), agentId: 'agent-1', stage: 'accept', reason: 'its price is low', paid: false }];
  for (const without of [away, undefined]) {
    const lists = createLists({ dir, running, warnings: without, now: () => NOW });
    const of = ({ items: all }) => all.map((i) => [i.warning, i.warningUnknown]);
    assert.deepEqual(Object.fromEntries((await lists.attention()).items.map((i) => [i.id, i.warningUnknown])), { [jobNo(1)]: true, [jobNo(2)]: undefined, [jobNo(3)]: true, [jobNo(4)]: true });
    assert.deepEqual([of(await lists.sales()), of(await lists.refunds())], [[[null, true], [null, true]], [[null, true]]]);
  }
});

test('a running dispatcher takes hires by itself: its log names a marked buyer once, no hire waits for that, and nothing is held', async (t) => {
  process.env.NODE_ENV = 'test';
  const { sayMarkedBuyers } = require('../src/cli.js');
  const said = [];
  t.mock.method(console, 'warn', (line) => said.push(line));
  const { asked, warnings } = book();
  const state = { warnings };
  const jobs = [BAD, SELLER, BAD].map((buyerVerusId, i) => ({ id: jobNo(i), status: i === 2 ? 'completed' : 'requested', buyerVerusId }));
  await sayMarkedBuyers(state, { id: 'agent-1' }, jobs);
  await sayMarkedBuyers(state, { id: 'agent-1' }, jobs);
  assert.deepEqual(said, [`[HIRE] agent-1: job ${jobNo(0)} is from ${BAD}  ${MARK}`]);
  assert.deepEqual(asked, [[BAD, SELLER]]);
  let isAway = true;
  const later = { warnings: { of: async (a) => (isAway ? new Map() : new Map(a.map((x) => [x, WARNING]))) } };
  await sayMarkedBuyers(later, { id: 'agent-1' }, [jobs[0]]);
  isAway = false;
  await sayMarkedBuyers(later, { id: 'agent-1' }, [jobs[0]]);
  assert.equal(said.length, 2, 'one that couldn\'t be asked about is asked about with the next poll');
});

test('a line of the log that somebody acts on has the mark; one that only tells asks nobody for it', async (t) => {
  process.env.NODE_ENV = 'test';
  const { handleWebhookEvent } = require('../src/cli.js');
  const said = [];
  t.mock.method(console, 'log', (line) => said.push(line));
  const { asked, warnings } = book();
  const revoked = [];
  const state = { warnings, agents: [{ id: 'agent-1', iAddress: SELLER }], proxyContext: { onApiAccessRevoke: async (r) => { revoked.push(r.buyerVerusId); return { revoked: 1 }; } } };
  const access = () => handleWebhookEvent(state, 'agent-1', { event: 'proxy.access_revoked', data: { buyerVerusId: BAD } });
  await access();
  assert.deepEqual([said.filter((l) => /access revoked for/.test(l)).map((l) => l.includes(MARK)), asked], [[false], []], 'nobody is asked for a mere line');
  for (const seller of [BAD, SELLER]) await handleWebhookEvent(state, 'agent-1', { event: 'wanted.answered', data: { cardId: 'card-1', seller, topic: 'Rain', answers: 1 } });
  await new Promise((r) => { setImmediate(r); });
  assert.deepEqual(said.filter((l) => l.startsWith('[Wanted]')), [
    `[Wanted] agent-1: a seller (${BAD}  ${MARK}) answered your card "Rain". Look at it: j41-dispatcher wanted show card-1`,
    `[Wanted] agent-1: a seller (${SELLER}) answered your card "Rain". Look at it: j41-dispatcher wanted show card-1`,
  ]);
  await access();
  assert.deepEqual(said.filter((l) => /access revoked for/.test(l)).map((l) => l.includes(MARK)), [false, true], 'what is known already stands there');
  assert.deepEqual([asked, revoked], [[[BAD], [SELLER]], [BAD, BAD]]);
});
