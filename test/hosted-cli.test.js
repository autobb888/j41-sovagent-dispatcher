'use strict';
/** The commands of a host and of an owner, at two computers with one made-up Junction41 between them: what each says, and that both signed one text. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { readGuestText } = require('@junction41/sovagent-sdk/dist/guests/index.js');
const { writeListingHost } = require('@junction41/sovagent-sdk/dist/index.js');
const { offerHash, readOffer } = require('@junction41/sovagent-sdk/dist/offers/index.js');
const { buildP2IDScript } = require('@junction41/sovagent-sdk/dist/tx/payment.js');
const { outputScriptFor } = require('../src/shield-live');
const { createDoor } = require('../src/signer');
const { HOST_AT } = require('./helpers/hosted-chain');
const { idOf } = require('./helpers/pay-scene');
const { loginAnswer } = require('./helpers/signed-login');

const CLI = path.join(__dirname, '..', 'src', 'cli.js');
const [HOST, ANN, HELPER] = ['iCo8Ld2j4aSKyRWb4AMHYYLEz4wESR35KN', 'iC6bdkugcFbRuPXFsFcK3utr7custBw52i', 'iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D'];
const BUYER = 'i3sFLdgQdcSonsXzhaZBmd6TCktZaaQTk9';
const NAMES = { 'cloud.agentplatform@': HOST, 'ann.agentplatform@': ANN };
const JOB = '1111111a-2222-4333-8444-000000000010';
const CONFIG = { profile: { name: 'Tester', description: 'Checks texts.' }, service: { name: 'A check', description: 'One text', price: 2, turnaround: '1 hour' }, model: 'big-one' };

/** One computer: its own home with one sovagent, and `run(args, typed)`. */
async function computer(t, url, id, iAddress) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `hosted-${id}-`));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const agentsDir = path.join(home, '.j41', 'dispatcher', 'agents');
  fs.mkdirSync(agentsDir, { recursive: true });
  const door = createDoor({ agentsDir, network: 'verustest', config: { signing: { mode: 'light' } } });
  await door.create(id);
  door.saveFacts(id, { iAddress, identity: `${id}.agentplatform@`, kind: 'agent' });
  const run = (args, typed = null) => new Promise((resolve) => {
    const { NODE_ENV: _testEnv, ...parent } = process.env; // NODE_ENV=test makes cli.js a module that runs nothing
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...parent, HOME: home, J41_API_URL: url, J41_CHAIN_RPC_URL: `${url}/chain`, J41_PLATFORM_SIGNER: '', J41_ALLOW_INSECURE: '1' }, stdio: [typed === null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    if (typed !== null) child.stdin.end(typed);
    let [out, stdout] = ['', ''];
    child.stdout.on('data', (c) => { out += c; stdout += c; });
    child.stderr.on('data', (c) => { out += c; });
    child.on('close', (status) => resolve({ status, out, stdout }));
  });
  return { home, agentsDir, door, run };
}

async function junction41(t, s) {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
      const ok = (data) => send(200, { data });
      const url = new URL(req.url, 'http://x');
      const body = raw ? JSON.parse(raw) : null;
      if (url.pathname === '/chain') {
        const { id, method, params } = body;
        if (method === 'getinfo') return send(200, { id, result: { name: 'VRSCTEST', testnet: true, chainid: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq' }, error: null });
        if (method === 'getblockcount') return send(200, { id, result: 1000, error: null });
        if (method === 'getrawtransaction') return s.tx ? send(200, { id, result: { ...s.tx, txid: params[0] }, error: null }) : send(500, { id, result: null, error: { code: -5, message: 'No information available about transaction' } });
        const who = NAMES[params[0]] ?? params[0];
        if (who === HELPER && s.helper) return send(200, { id, result: { status: 'active', blockheight: 900, fullyqualifiedname: 'tester.agentplatform@', identity: s.helper }, error: null });
        const name = Object.keys(NAMES).find((n) => NAMES[n] === who);
        if (!name) return send(500, { id, result: null, error: { code: -5, message: 'Identity not found' } });
        return send(200, { id, result: { status: 'active', blockheight: 900, fullyqualifiedname: name, identity: { identityaddress: who, primaryaddresses: ['RAnn'], minimumsignatures: 1, flags: 0, contentmultimap: {} } }, error: null });
      }
      const at = `${req.method} ${url.pathname}`;
      const login = loginAnswer(req);
      if (login) return ok(login);
      if (at === 'POST /auth/consent/verify') { res.setHeader('Set-Cookie', 'verus_session=s1; Path=/'); return send(200, { data: { success: true } }); }
      if (at === 'GET /v1/version') return send(200, { version: '1', commit: 'c', features: s.isOld ? [] : ['guests.v1'], hosting: { kinds: { agent: { parent: 'agentplatform@', open: true } } } });
      s.calls.push([at, body]);
      if (at === 'GET /v1/me/guests') return ok(s.views);
      if (at === 'GET /v1/warnings' && s.warned) return ok(url.searchParams.get('accounts').split(',').filter((a) => s.warned[a]).map((account) => ({ account, warning: s.warned[account] })));
      if (at === 'POST /v1/guests' && s.refusesOffers) return send(400, { error: { code: 'RESERVED_NAME', message: 'This name is reserved. Choose another.' } });
      if (at === `GET /v1/jobs/${JOB}`) return ok({ id: JOB, buyerVerusId: s.buyer });
      if (at === `GET /v1/agents/${HELPER}`) return ok({ id: HELPER, hireable: !s.blocked, hireBlockedReason: s.blocked ?? null });
      if (at === 'GET /v1/tx/info') return ok({ blockHeight: 1000, longestChain: 1000, connections: 8 });
      if (at === 'GET /v1/tx/utxos' && !s.pays) return ok({ address: 'R', iAddress: HELPER, utxos: [] });
      if (at === 'GET /v1/tx/utxos') return ok({ address: s.pays.address, iAddress: ANN, utxos: [{ txid: '22'.repeat(32), vout: 0, satoshis: 5e8, address: s.pays.address, script: outputScriptFor(s.pays.address, 'verustest') }] });
      if (at === 'POST /v1/tx/broadcast') return ok({ txid: idOf(body.rawhex) });
      if (at === `POST /v1/jobs/${JOB}/dispute/refund-txid`) return ok({ ok: true });
      if (at === 'POST /v1/guests') {
        const said = readGuestText(body.text);
        const view = { id: 'agreement-1', state: 'asked', host: said.host, hostName: 'cloud.agentplatform@', owner: said.owner, ownerName: 'ann.agentplatform@', name: said.name, key: said.key, sovagent: null, text: body.text, listing: body.listing, hostSignature: body.signature,
          openUntil: '2027-01-03T10:00:00.000Z', waits: [], stoppedAt: null, hires: { open: 0, done: 0, paid: '0', complaints: [], refunds: [] }, warnings: { sovagent: null, host: [{ kind: 'not_passed_on', times: 1, last: '2026-12-20', text: 'Kept money of an owner.' }] } };
        s.views = [view];
        return ok({ ...view, ownerNeedsTwoKeys: false });
      }
      if (at === 'POST /v1/guests/agreement-1/agree') { Object.assign(s.views[0], { state: 'agreed', ownerSignature: body.signature }); return ok(s.views[0]); }
      if (at === 'POST /v1/guests/agreement-1/end') { Object.assign(s.views[0], { state: 'ended', endedBy: 'owner', endedAt: '2026-12-27T10:00:00.000Z' }); return ok(s.views[0]); }
      if (at === `POST /v1/jobs/${JOB}/dispute/respond` || at === `POST /v1/jobs/${JOB}/settled`) return ok({ settledAt: '2026-12-27T10:00:00.000Z' });
      return send(404, { error: { code: 'NOT_FOUND', message: `Route ${at}` } });
    });
  });
  server.keepAliveTimeout = 600_000;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

async function two(t, over = {}) {
  const s = { calls: [], views: [], ...over };
  const url = await junction41(t, s);
  const host = await computer(t, url, 'cloud', HOST);
  const ann = await computer(t, url, 'ann', ANN);
  const from = path.join(ann.home, 'tester');
  fs.mkdirSync(from);
  fs.writeFileSync(path.join(from, 'SOUL.md'), 'You check texts.');
  fs.writeFileSync(path.join(from, 'config.json'), JSON.stringify(CONFIG));
  return { s, host, ann, from };
}

test('a host offers, the owner reads who that is and says yes, and both have signed one text', async (t) => {
  const { s, host, ann, from } = await two(t);
  const none = await host.run(['guest', 'list']);
  assert.match(none.out, /You run no sovagent for anybody here/);
  const added = await host.run(['guest', 'add', 'tester', '--owner', 'ann.agentplatform@', '--from', from]);
  assert.equal(added.status, 0, added.out);
  for (const line of [/You offer to run tester\.agentplatform@ for ann\.agentplatform@/, /A check, 2 VRSCTEST\. ann\.agentplatform@ is paid/, /Not taken from config\.json.*: model/, /What buyers read before a hire of it:\s+Junction41 can read this hire\.\s+cloud\.agentplatform@ runs this sovagent for ann\.agentplatform@ and can read everything in this hire/, /hosted agree tester\.agentplatform@/, /j41-dispatcher start/]) assert.match(added.out, line);
  const listed = await host.run(['guest', 'list']);
  assert.match(listed.out, /tester \(tester\.agentplatform@\), of ann\.agentplatform@\s+waits for the yes of ann\.agentplatform@, until 2027-01-03/);

  const seen = await ann.run(['hosted', 'list']);
  assert.match(seen.out, /cloud\.agentplatform@ offers to run it for you/);
  assert.match(seen.out, /cloud\.agentplatform@: \[!\] Warning: Kept money of an owner\./);
  const no = await ann.run(['hosted', 'agree', 'tester'], 'n\n');
  assert.match(no.out, /Nothing was signed/);
  assert.equal(s.views[0].state, 'asked');
  const agreed = await ann.run(['hosted', 'agree', 'tester'], 'y\n');
  assert.equal(agreed.status, 0, agreed.out);
  for (const line of [/\[!\] Warning: Kept money/, /It sells: A check, 2 VRSCTEST, a hire of/, new RegExp(`Buyers pay you, at ${ANN}`), /cloud\.agentplatform@ runs this sovagent for ann\.agentplatform@ and can read everything in this hire/, /You said yes/]) assert.match(agreed.out, line);
  const { text, key, hostSignature, ownerSignature } = s.views[0];
  assert.equal(readGuestText(text).key, key);
  assert.equal(hostSignature, await host.door.load('cloud').key.signMessage(text));
  assert.equal(ownerSignature, await ann.door.load('ann').key.signMessage(text));
  const ended = await ann.run(['hosted', 'end', 'tester', '--yes']);
  assert.match(ended.out, /cloud\.agentplatform@ runs tester\.agentplatform@ no more/);
});

test('guest add: what is noted about the owner stands there before the offer goes out, and where that isn\'t known it says so', async (t) => {
  const MARK = '[!] Warning: Kept money of a host';
  const { s, host, from } = await two(t, { warned: { [ANN]: [{ kind: 'x', times: 1, last: '2026-12-20', text: 'Kept money of a host' }] }, refusesOffers: true });
  const add = async () => (await host.run(['guest', 'add', 'tester', '--owner', 'ann.agentplatform@', '--from', from])).out;
  const refused = await add();
  assert.match(refused, /This name is reserved/);
  assert.ok(refused.includes(`The owner, ann.agentplatform@  ${MARK}\n`), refused);
  s.refusesOffers = false;
  s.warned = null;
  const unknown = await add();
  assert.ok(unknown.indexOf('Junction41 didn\'t say whether anything is noted about this owner.') < unknown.indexOf('You offer to run') && /didn't say/.test(unknown), unknown);
  s.warned = {};
  assert.doesNotMatch(await add(), /didn't say|\[!\]/, 'and nothing where nothing is noted');
});

test('what the listing promises stands in the owner\'s folder: both read it, the owner is told that they pay it, and their signature covers it', async (t) => {
  const { s, host, ann, from } = await two(t);
  const none = await host.run(['guest', 'add', 'plain', '--owner', 'ann.agentplatform@', '--from', from]);
  assert.match(none.out, /What it promises to buyers:\s+Money back: the seller promises none\..*\s[\s\S]*Beforehand it promises no money back\. After a complaint ann\.agentplatform@ decides, and pays\./);
  const plain = await ann.run(['hosted', 'agree', 'plain'], 'n\n');
  assert.match(plain.out, /Beforehand it promises no money back\. After a complaint you decide, and what you promise then you pay\./);

  fs.writeFileSync(path.join(from, 'config.json'), JSON.stringify({ ...CONFIG, service: { ...CONFIG.service, terms: { refundPercent: 50, complainHours: 48 } } }));
  const added = await host.run(['guest', 'add', 'tester', '--owner', 'ann.agentplatform@', '--from', from]);
  assert.equal(added.status, 0, added.out);
  for (const line of [/Money back: at least 50% if you are right or if nothing is delivered/, /You can complain up to 48 hours after a delivery/, /50% of the price comes back.* ann\.agentplatform@ promises that with their yes, and pays it\. You don't\./]) assert.match(added.out, line);
  const agreed = await ann.run(['hosted', 'agree', 'tester'], 'y\n');
  assert.equal(agreed.status, 0, agreed.out);
  for (const line of [/What it promises to buyers:\s+Money back: at least 50%/, /With your yes you promise every buyer 50% of the price back, if they are right or nothing is delivered\. You pay that out of your own wallet, and not cloud\.agentplatform@\./]) assert.match(agreed.out, line);
  const { text, listing, ownerSignature } = s.views[0];
  assert.deepEqual(readOffer(listing).offer.terms, { refundPercent: 50, complainHours: 48 });
  assert.equal(readGuestText(text).listing, offerHash(listing));
  assert.equal(ownerSignature, await ann.door.load('ann').key.signMessage(text));
});

test('the list of a host says it where the owner takes no new hires', async (t) => {
  const { s, host, from } = await two(t);
  await host.run(['guest', 'add', 'tester', '--owner', 'ann.agentplatform@', '--from', from]);
  Object.assign(s.views[0], { state: 'live', sovagent: HELPER, onChain: 'ok' });
  host.door.saveFacts('tester', { iAddress: HELPER, identity: 'tester.agentplatform@', kind: 'agent' });
  const note = path.join(host.agentsDir, 'tester', 'guest.json');
  fs.writeFileSync(note, JSON.stringify({ ...JSON.parse(fs.readFileSync(note, 'utf8')), step: 'live' }));
  assert.match((await host.run(['guest', 'list'])).out, /^ {4}takes hires$/m);
  // What buyers paid to the address of its key, and what has left for the owner.
  const wait = { jobId: JOB, amount: '2.5', paidAt: '2026-12-26T08:00:00.000Z', atKey: true };
  s.views[0].waits = [wait];
  assert.match((await host.run(['guest', 'list'])).out, /^ {4}2\.5 VRSCTEST were paid to the address of its key and belong to ann\.agentplatform@: j41-dispatcher guest pass-on tester$/m);
  const [open, done] = [{ txid: '55'.repeat(32), sats: 2.4999e8, at: '2026-12-27T08:00:00.000Z', waits: [`${JOB} ${wait.paidAt} 2.5`] }, { txid: '66'.repeat(32), sats: 1e8, at: '2026-12-20T08:00:00.000Z', waits: [], state: 'counts' }];
  fs.writeFileSync(note, JSON.stringify({ ...JSON.parse(fs.readFileSync(note, 'utf8')), passedOn: [open, done] }));
  const { out } = await host.run(['guest', 'list']);
  assert.ok(out.includes(`    2.4999 VRSCTEST left for ann.agentplatform@ on 2026-12-27 (${open.txid}). Junction41 hasn't seen it on the chain yet.\n`), out);
  assert.doesNotMatch(out, new RegExp(`${done.txid}|address of its key`));
  const [row] = JSON.parse((await host.run(['guest', 'list', '--json'])).stdout).data;
  assert.deepEqual([row.atKey, row.passedOn], ['0', [{ txid: open.txid, amount: '2.4999', at: open.at, state: 'waiting' }, { txid: done.txid, amount: '1', at: done.at, state: 'counts' }]]);
  s.blocked = 'OWNER_STOPPED';
  assert.match((await host.run(['guest', 'list'])).out, /^ {4}takes no new hires, because ann\.agentplatform@ stopped them\. Only they can start them again$/m);
  s.blocked = 'SELLER_SUSPENDED';
  assert.match((await host.run(['guest', 'list'])).out, /^ {4}takes no hires at the moment\. Junction41 shows why: SELLER_SUSPENDED$/m);
});

test('an older Junction41, a guest that is somebody\'s, and an answer that costs the owner something', async (t) => {
  const { s, host, ann, from } = await two(t, { isOld: true });
  const old = await host.run(['guest', 'add', 'tester', '--owner', 'ann.agentplatform@', '--from', from]);
  assert.equal(old.status, 1);
  assert.match(old.out, /doesn't have hosting yet/);
  assert.equal(fs.existsSync(path.join(host.agentsDir, 'tester')), false);
  s.isOld = false;
  await host.run(['guest', 'add', 'tester', '--owner', 'ann.agentplatform@', '--from', from]);
  const cant = await host.run(['hire', 'tester', 'shop@', '--service', 'x']);
  assert.match(cant.out, /tester is run here for ann\.agentplatform@\. It works, and buys nothing itself/);

  Object.assign(s.views[0], { state: 'live', sovagent: HELPER, onChain: 'ok', waits: [{ jobId: JOB, amount: '2', paidAt: '2026-12-26T08:00:00.000Z' }],
    hires: { open: 0, done: 3, paid: '6', complaints: [{ jobId: JOB, raisedBy: 'buyer', jobHash: 'ab'.repeat(32), amount: '2', currency: 'VRSCTEST', signedSteps: true, sealed: false, answerBy: '2026-12-29T08:00:00.000Z' }], refunds: [] } });
  const list = await ann.run(['hosted', 'list']);
  for (const line of [/takes hires/, /0 hire\(s\) running, 3 done, 6 VRSCTEST paid to you/, new RegExp(`complains about hire ${JOB} \\(2 VRSCTEST\\)\\. Answer until 2026-12-29`), new RegExp(`2 VRSCTEST for hire ${JOB} went to the sovagent`)]) assert.match(list.out, line);
  const answered = await ann.run(['hosted', 'answer', JOB, '--action', 'refund', '--percent', '50', '--message', 'Half of it was right.', '--yes']);
  assert.match(answered.out, /Who reads it: Junction41 can read this hire\. cloud\S* runs this sovagent for ann\S* and can read everything in this hire\.[^]*The buyer has your answer/);
  assert.match(answered.out, new RegExp(`The buyer has your answer\\. Pay it now: j41-dispatcher hosted pay ${JOB}`));
  const [, sent] = s.calls.find(([at]) => at.endsWith('/dispute/respond'));
  assert.match(sent.text, /Action:refund\|Percent:50\|Amt:1 VRSCTEST/);
  const have = await ann.run(['hosted', 'have', JOB]);
  assert.match(have.out, /has noted that you have the money/);
  const json = JSON.parse((await ann.run(['hosted', 'list', '--json'])).stdout);
  assert.deepEqual([json.ok, json.code, json.data[0].name], [true, 'HOSTED', 'tester.agentplatform@']);
  const mine = JSON.parse((await host.run(['guest', 'list', '--json'])).stdout);
  assert.deepEqual([mine.ok, mine.data[0].id, mine.data[0].owner, mine.data[0].step, mine.data[0].waits.length], [true, 'tester', ANN, 'asked', 1]);
});

test('money back with --yes: without a payment that the owner\'s node shows it asks all the same, and with one it is paid', async (t) => {
  const { s, host, ann, from } = await two(t);
  await host.run(['guest', 'add', 'tester', '--owner', 'ann.agentplatform@', '--from', from]);
  s.pays = { address: ann.door.load('ann').address };
  const refund = { jobId: JOB, why: 'agreed', amount: '1.5', to: BUYER, legId: null, by: null };
  Object.assign(s.views[0], { state: 'live', sovagent: HELPER, onChain: 'ok', hires: { open: 0, done: 1, paid: '2', complaints: [], refunds: [refund] } });
  const left = () => s.calls.filter(([at]) => at === 'POST /v1/tx/broadcast').length;
  const pay = (typed) => ann.run(['hosted', 'pay', JOB, '--yes'], typed);
  const alone = await pay();
  assert.deepEqual([alone.status, left()], [1, 0], alone.out);
  assert.match(alone.out, /--yes isn't enough here: Junction41 doesn't say with which payment this hire was paid\./);
  assert.match(alone.out, /Nobody answered, so nothing was sent\.\s*$/, 'and it doesn\'t name --yes as the way');
  await pay('n\n');
  assert.equal(left(), 0);
  refund.paidWith = ['a1'.repeat(32)];
  s.tx = { confirmations: 9, vin: [{ txid: 'ee'.repeat(32), vout: 0, address: BUYER }], vout: [{ valueSat: 1e8, scriptPubKey: { addresses: [ANN], hex: buildP2IDScript(ANN).toString('hex') } }] };
  const more = await pay('n\n');
  assert.deepEqual([more.status, left()], [0, 0], more.out);
  assert.match(more.out, /--yes isn't enough here: by your Verus node the buyer paid 1 for this hire, and this is more than what is left\./);
  assert.match((await ann.run(['hosted', 'pay', JOB], 'n\n')).out, /^ {2}By your Verus node the buyer paid 1 for this hire, and this is more than what is left\.$/m, 'and without --yes it is read too');
  s.tx.vout[0].valueSat = 2e8;
  // Paid with a phone, and Junction41 can't tell whether it was for this.
  const seen = 'c3'.repeat(32);
  refund.paymentAmbiguities = [{ txid: seen, legs: [`refund:${JOB}`, 'ext:1'] }];
  const maybe = await pay();
  assert.deepEqual([maybe.status, left()], [1, 0], maybe.out);
  assert.match(maybe.out, new RegExp(`--yes isn't enough here: Junction41 has seen a payment.*${seen}`));
  const piped = await ann.run(['hosted', 'pay', JOB], 'y\n');
  assert.deepEqual([piped.status, left()], [1, 0], piped.out);
  assert.match(piped.out, /somebody types at a terminal, so nothing was sent/);
  assert.match((await ann.run(['hosted', 'list'])).out, new RegExp(`hosted pay ${JOB} --was ${seen}`));
  assert.match((await ann.run(['hosted', 'pay', JOB, '--was', 'nothing'])).out, /64 characters/);
  const named = await ann.run(['hosted', 'pay', JOB, '--was', seen.toUpperCase()]);
  assert.deepEqual([named.status, left()], [0, 0], named.out);
  assert.equal(s.calls.findLast(([at]) => at.startsWith('POST') && at.includes('refund-txid'))[1].txid, seen);
  delete refund.paymentAmbiguities;
  const paid = await pay();
  assert.deepEqual([paid.status, left()], [0, 1], paid.out);
  assert.doesNotMatch(paid.out, /isn't enough|\(y\/N\)/);
});

test('guest pass-on --yes: what lies at the address of its key leaves without a question only where the host\'s node shows who paid it', async (t) => {
  const { s, host, from } = await two(t);
  await host.run(['guest', 'add', 'tester', '--owner', 'ann.agentplatform@', '--from', from]);
  const { address } = host.door.load('tester');
  host.door.saveFacts('tester', { iAddress: HELPER, identity: 'tester.agentplatform@', kind: 'agent' });
  const note = path.join(host.agentsDir, 'tester', 'guest.json');
  fs.writeFileSync(note, JSON.stringify({ ...JSON.parse(fs.readFileSync(note, 'utf8')), step: 'live' }));
  Object.assign(s.views[0], { state: 'live', sovagent: HELPER, onChain: 'ok', waits: [{ jobId: JOB, amount: '2', paidAt: '2026-12-26T08:00:00.000Z', atKey: true }] });
  s.helper = { identityaddress: HELPER, primaryaddresses: [address], minimumsignatures: 1, flags: 0, revocationauthority: ANN, recoveryauthority: ANN, contentmultimap: { [HOST_AT]: [writeListingHost(HOST)] } };
  s.pays = { address };
  s.buyer = BUYER;
  const left = () => s.calls.filter(([at]) => at === 'POST /v1/tx/broadcast').length;
  const pass = (typed) => host.run(['guest', 'pass-on', 'tester', '--yes'], typed);
  const alone = await pass();
  assert.equal(left(), 0, alone.out);
  assert.match(alone.out, /--yes isn't enough here: your Verus node doesn't show that the 2 VRSCTEST at the address of its key came from the buyers of these hires\./);
  assert.match(alone.out, /Nobody answered, so nothing was sent\.\s*$/);
  s.tx = { confirmations: 9, vin: [{ txid: 'ee'.repeat(32), vout: 0, address: HOST }], vout: [{ valueSat: 5e8, scriptPubKey: { addresses: [address], hex: outputScriptFor(address, 'verustest') } }] };
  s.buyer = HOST;
  assert.match((await pass('n\n')).out, new RegExp(`--yes isn't enough here: Junction41 says that you bought ${JOB} yourself\\.`), 'those are the host\'s own coins');
  assert.equal(left(), 0);
  s.buyer = BUYER;
  s.tx.vin[0].address = BUYER;
  const sent = await pass();
  assert.deepEqual([sent.status, left()], [0, 1], sent.out);
  assert.doesNotMatch(sent.out, /isn't enough|\(y\/N\)/);
});
