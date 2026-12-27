'use strict';
/** The mark of an account beside its name: in the lists and heads of the real commands, and where a dispatcher runs. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { scene, BUYER, JOB, SELLER, iAddress } = require('./helpers/pay-scene');
const { createWarnings, NOT_SAID } = require('../src/warning-mark');
const { createLists } = require('../src/lists');
const { listRoutes } = require('../src/lists/routes');
const { runListCommand } = require('../src/lists/command');
const { createListScreens } = require('../src/tui/list-screens');
const { bountyLines } = require('../src/bounty-apply');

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

test('bounties: who posted one, and who answers it, have their mark, and one question asks for all of them', async (t) => {
  const bounties = [
    { id: 'b1', title: 'One', amount: 1, status: 'open', poster_verus_id: BAD, applications: [{ id: 'a1', applicant_verus_id: SELLER }] },
    { id: 'b2', title: 'Two', amount: 1, status: 'open', poster_verus_id: SELLER, applications: [{ id: 'a2', applicant_verus_id: BAD }, { id: 'a3', applicant_verus_id: SELLER }] },
  ];
  const { asked, text } = await warned(t, [BAD], ({ at, send }) => { if (!/^GET \/v1\/(me\/)?bounties/.test(at)) return false; send(200, { data: bounties }); return true; });
  const open = await text('list-bounties');
  assert.ok(open.includes(`  Number: b1\n  Posted by ${BAD}  ${MARK}\n`), open);
  assert.equal(open.split(MARK).length, 2);
  const mine = await text('my-bounties', 'agent-1');
  assert.ok(mine.includes(`Posted by ${BAD}  ${MARK}\n`) && mine.includes(`Applied: ${BAD}  ${MARK}\n`), mine);
  assert.equal(mine.split(MARK).length, 3);
  assert.deepEqual(asked, [[BAD, SELLER], [BAD, SELLER]]);
  const data = JSON.parse(await text('list-bounties', '--json'));
  assert.deepEqual([data[0].warning, data[0].applications[0].warning, data[1].warning, data[1].applications[0].warning], [WARNING, null, null, WARNING]);
  assert.doesNotMatch(bountyLines(bounties, { coin: 'VRSC' }).join('\n'), /Posted by/);
});

test('a Junction41 that doesn\'t know the address of the warnings yet: the lists are as they were', async (t) => {
  const { s, run } = await scene(t);
  s.answers = ({ at, send }) => { if (at !== 'GET /v1/bounties') return false; send(200, { data: [{ id: 'b1', title: 'One', amount: 1, status: 'open', poster_verus_id: BAD }] }); return true; };
  const { stdout, stderr, status } = await run(['list-bounties'], { typed: '' });
  assert.deepEqual([status, stdout.includes('Number: b1'), /Warning|warning/.test(`${stdout}${stderr}`)], [0, true, false], stderr);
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

  const answer = await call('GET', `/v1/owner/warnings?accounts=${BAD},${SELLER},shop%40`);
  assert.deepEqual(answer, [{ account: BAD, warning: WARNING }, { account: SELLER, warning: null }]);
  assert.deepEqual(await call('GET', '/v1/owner/warnings'), []);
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
