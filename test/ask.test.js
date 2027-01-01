'use strict';
// Every command that asks for a yes, each as its own program in a home of its own, against a fake Junction41. Where nobody
// can answer it does nothing, says so, and ends with 1: a script would take 0 for a yes.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { askLine } = require('../src/ask');
const { keepBuyer } = require('../src/refund-payee');
const { generateKeypair } = require('@junction41/sovagent-sdk/dist/identity/keypair.js');
const { buildReviewMessage } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { MAINNET_ENV, loginAnswer } = require('./helpers/signed-login');

const SRC = path.join(__dirname, '..', 'src');
const JOB = '11111111-2222-4333-8444-555555555555';
const BUYER = 'iBuyerTest111111111111111111111111';
const SELLER = 'iGo1denSe11erAAAAAAAAAAAAAAAAAAAA';
/** Preloaded: the program takes its input for a terminal. */
const TERMINAL = '--import=data:text/javascript,process.stdin.isTTY=true';

async function setUp(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-'));
  const dir = path.join(home, '.j41', 'dispatcher');
  const keys = generateKeypair('verustest');
  for (const [id, key] of [['agent-1', keys], ['agent-2', generateKeypair('verustest')]]) {
    fs.mkdirSync(path.join(dir, 'agents', id), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'agents', id, 'keys.json'), JSON.stringify({ ...key, identity: `${id}.agentplatform@`, iAddress: BUYER }), { mode: 0o600 });
  }
  const s = { job: {}, asked: [] };
  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://x');
    // The chain: the seller's identity, whose key is the address that the job is paid to.
    if (pathname === '/chain') {
      let raw = '';
      req.on('data', (c) => { raw += c; }).on('end', () => {
        const { id, method } = JSON.parse(raw);
        const result = {
          getinfo: { name: 'VRSCTEST', testnet: true, chainid: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq' },
          getblockcount: 1000,
          getidentity: { status: 'active', blockheight: 900, identity: { identityaddress: SELLER, primaryaddresses: [s.job.payment?.address ?? keys.address], minimumsignatures: 1, flags: 0 } },
        }[method];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id, result: result ?? null, error: result ? null : { code: -32601, message: method } }));
      });
      return;
    }
    const at = `${req.method} ${pathname}`;
    const send = (status, body, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
    const payment = { address: keys.address, platformFeeAddress: keys.address, feeAmount: 0.1, verified: false, txid: null };
    const answers = {
      [`GET /v1/jobs/${JOB}`]: { id: JOB, buyerVerusId: BUYER, sellerVerusId: SELLER, amount: 2, currency: 'VRSCTEST', payment, ...s.job },
      [`GET /v1/jobs/${JOB}/extensions`]: [],
      [`GET /v1/jobs/${JOB}/dispute`]: { action: 'rework', rework_cost: 1 },
      'GET /v1/tx/info': { chain: 'VRSCTEST', blockHeight: 1000 },
      'GET /v1/me/inbox': [{ id: 'i1', type: 'job_record', status: 'pending' }],
      'GET /v1/tx/utxos': { address: keys.address, utxos: [keys.address, BUYER].map((address, i) => ({ txid: `${i}7`.repeat(32), vout: 0, satoshis: 900_000_000, height: 10, address })) },
    };
    if (at === 'POST /auth/consent/verify') return send(200, { data: { success: true } }, { 'Set-Cookie': 'verus_session=s1; Path=/' });
    const login = loginAnswer(req, s.network);
    if (!login) s.asked.push(at);
    if (s.answers?.({ at, send, req })) return undefined;
    if (s.down) return send(500, { error: { code: 'DOWN', message: 'Junction41 is being repaired' } });
    if (login) return send(200, { data: login });
    if (at.endsWith('/dispute') && at in answers) return send(200, { dispute: answers[at] });
    return at in answers ? send(200, { data: answers[at] }) : send(404, { error: { code: 'NOT_FOUND', message: at } });
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  t.after(() => { server.closeAllConnections(); server.close(); fs.rmSync(home, { recursive: true, force: true }); });

  /** `typed`: what comes in before the input closes. A list: one line for each question, and the input stays open, or closes with the last one. */
  const run = (args, { typed = '', closes = false, terminal = false, env = {}, script = [path.join(SRC, 'cli.js')] } = {}) => new Promise((resolve) => {
    const { NODE_ENV: _, ...parent } = process.env; // with NODE_ENV=test, cli.js is a module and runs nothing
    const child = spawn(process.execPath, [...script, ...args], {
      env: { ...parent, HOME: home, J41_API_URL: `http://127.0.0.1:${server.address().port}`, J41_CHAIN_RPC_URL: `http://127.0.0.1:${server.address().port}/chain`, J41_PLATFORM_SIGNER: '', J41_ALLOW_INSECURE: '1', NODE_OPTIONS: terminal ? TERMINAL : '', ...env },
    });
    const limit = setTimeout(() => child.kill('SIGKILL'), 60_000);
    const out = { stdout: '', stderr: '' };
    for (const name of ['stdout', 'stderr']) child[name].on('data', (c) => { out[name] += c; });
    if (Array.isArray(typed)) child.stdout.on('data', (c) => { if (/: $/.test(c) && typed.length) child.stdin[closes && typed.length === 1 ? 'end' : 'write'](`${typed.shift()}\n`); });
    else child.stdin.end(typed);
    child.on('close', (code) => { clearTimeout(limit); resolve({ code, ...out, last: out.stderr.trim().split('\n').at(-1) }); });
  });
  const files = () => Object.fromEntries(fs.readdirSync(dir, { recursive: true }).filter((f) => f.endsWith('.json')).map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));
  const writes = () => s.asked.filter((at) => !at.startsWith('GET '));
  return { s, dir, run, files, writes };
}

const SHIELDED = { payment: { kind: 'shielded' } };
/** The buyer's commands: the job, what is asked, and what didn't happen. */
const BUYERS = [
  [['pay', 'agent-1', JOB], { status: 'accepted' }, `Broadcast dual payment of 2.1 (2 to the seller, and a fee of 0.1) to ${SELLER}? This spends the buyer's wallet.`, 'nothing was paid'],
  [['pay', 'agent-1', JOB], { status: 'accepted', payment: { address: 'RBgxQwD7mMLCfciTN68RjBQHsH68vcnUKb' } }, `Broadcast dual payment of 2 to ${SELLER}? This spends the buyer's wallet.`, 'nothing was paid'],
  [['extend', 'agent-1', JOB, '--amount', '1'], { status: 'in_progress' }, `Extend job ${JOB} for 1? If the seller, ${SELLER}, approves, that and the platform fee are paid from your wallet, and a payment can't be taken back.`],
  [['extend', 'agent-1', JOB, '--amount', '1', '--no-pay'], { status: 'in_progress' }, `Ask the seller to extend job ${JOB} for 1? Nothing is paid yet.`],
  [['complete', 'agent-1', JOB], { status: 'delivered' }, `Confirm that job ${JOB} is done? After that it can't be disputed, and a rental or paid access ends with it. Its record is then written to your identity on the chain, for a network fee.`],
  [['complete', 'agent-1', JOB], { status: 'delivered', ...SHIELDED }, `Confirm that job ${JOB} is done? After that it can't be disputed, and a rental or paid access ends with it.`],
  [['complete', 'agent-1', JOB], { status: 'in_progress', serviceType: 'api-endpoint' }, `End your use of this model, job ${JOB}? It takes no more calls then, what you haven't used up doesn't come back by itself, and it can't be disputed any more. Its record is then written to your identity on the chain, for a network fee.`],
  [['review', 'agent-1', JOB, '--rating', '5'], { status: 'completed' }, `Send a rating of 5 for job ${JOB}? It can't be changed later. The seller can publish it, and it is then written to your identity on the chain, for a network fee.`],
  [['review', 'agent-1', JOB, '--rating', '5'], { status: 'completed', ...SHIELDED }, `Send a rating of 5 for job ${JOB}? It can't be changed later.`],
  [['review-session', 'agent-1', SELLER, '--rating', '4'], {}, `Send a rating of 4 for your last session with ${SELLER}? It can't be changed later.`],
  [['inbox', 'agent-1'], {}, 'Publish pending job_record, review, and attestation items for agent-1? This spends identity-update fees. Leave it running until the write confirms.'],
  [['cancel', 'agent-1', JOB], { status: 'requested' }, `Cancel job ${JOB}? That can't be undone, and coins already paid don't come back by themselves.`],
  [['dispute', 'agent-1', JOB, '--reason', 'late'], { status: 'delivered' }, `Open a dispute on job ${JOB}? The seller gets your reason, signed. Until the seller answers you can take it back (dispute-withdraw), but then you can't dispute this job again. No coins come back by themselves.`],
  [['dispute', 'agent-1', JOB, '--reason', 'late'], { status: 'delivered', serviceType: 'gpu-rental' }, `Open a dispute on job ${JOB}? The seller gets your reason, signed. The connection to the computer ends at once. Taking the complaint back later doesn't open it again: that ends the hire, and what is left of the time isn't paid back. Until the seller answers you can take it back (dispute-withdraw), but then you can't dispute this job again. No coins come back by themselves.`],
  [['dispute', 'agent-1', JOB, '--reason', 'late'], { status: 'in_progress', serviceType: 'api-endpoint' }, `Open a dispute on job ${JOB}? The seller gets your reason, signed. The model answers no more of your calls from then on. Taking the complaint back later doesn't change that: it ends the hire, and what is left of the tokens isn't paid back. Until the seller answers you can take it back (dispute-withdraw), but then you can't dispute this job again. No coins come back by themselves.`],
  [['dispute-withdraw', 'agent-1', JOB], { status: 'disputed' }, `Take the dispute back? That ends the hire, and it can't be disputed again.`],
  [['rework-accept', 'agent-1', JOB], { status: 'disputed' }, `Accept the seller's offer to redo job ${JOB}? That can't be taken back. It comes on top of what you paid, and costs 1 VRSCTEST + 0.05 platform fee = 1.05 VRSCTEST, to be paid within 24h (\`j41-dispatcher pay-rework agent-1 ${JOB}\`).`],
];

test('a buyer\'s command that nobody can answer: exit code 1, nothing done, and it names --yes; a no stays a no', async (t) => {
  const { s, run, files, writes } = await setUp(t);
  const before = files();
  for (const [args, job, question, undone = 'nothing was done'] of BUYERS) {
    s.job = job;
    const [nobody, no, json] = await Promise.all([run(args), run(args, { typed: 'n\n' }), run([...args, '--json'])]);
    assert.deepEqual([nobody.code, nobody.last], [1, `❌ Nobody answered, so ${undone}. Without a terminal, pass --yes.`], `${args[0]}: ${nobody.stdout}${nobody.stderr}`);
    assert.equal(nobody.stdout.trimStart().split('\n').at(-1), `${question} (y/N) `);
    assert.deepEqual([no.code, no.stdout.endsWith(`${question} (y/N) Cancelled.\n`)], [0, true], `${args[0]}: ${no.stdout}${no.stderr}`);
    assert.deepEqual([json.code, JSON.parse(json.stdout).ok, JSON.parse(json.stdout).code], [1, false, 'JSON_REQUIRES_YES'], args[0]);
  }
  assert.deepEqual([writes(), files()], [[], before]);
});

test('a yes is a yes, however it is typed', async (t) => {
  const { s, run, writes } = await setUp(t);
  s.job = { status: 'requested' };
  const said = await Promise.all(['y\n', ' YES \n', 'yy\n', '\n', 'no\n'].map(async (typed) => ({ typed, ...await run(['cancel', 'agent-1', JOB], { typed }) })));
  assert.deepEqual(writes(), [`POST /v1/jobs/${JOB}/cancel`, `POST /v1/jobs/${JOB}/cancel`], JSON.stringify(said, null, 1));
});

test('to do it again is no answer to a dispute about a computer or the calls of a model, also in a hire from before: it names the refund, and nothing is sent', async (t) => {
  const { s, run, writes } = await setUp(t);
  for (const [serviceType, says] of [['gpu-rental', /a whole new period that nobody paid for\. Give money back instead, with --action refund/], ['api-endpoint', /no more calls than they have paid for already\. Give money back instead, with --action refund/]]) {
    s.job = { status: 'disputed', serviceType };
    const { code, stdout, stderr } = await run(['respond-dispute', JOB, '--agent', 'agent-1', '--action', 'rework', '--message', 'Once more.', '--yes']);
    assert.match(stdout + stderr, says, serviceType);
    assert.deepEqual([code === 0, writes()], [false, []], serviceType);
  }
});

test('a dispute about what is rented, also in a hire from before: with --yes too the buyer reads that it closes at once, and nobody else reads that', async (t) => {
  const { s, run, writes } = await setUp(t);
  s.answers = ({ at, send }) => at === `POST /v1/jobs/${JOB}/dispute` && (send(200, { data: { id: JOB, status: 'disputed' } }), true);
  for (const [serviceType, says] of [['gpu-rental', /The connection to the computer ends at once\. Taking the complaint back later doesn't open it again/], ['api-endpoint', /The model answers no more of your calls from then on\./], ['agent', null]]) {
    s.job = { status: 'delivered', serviceType, jobHash: 'ab'.repeat(32) };
    const { code, stdout, stderr } = await run(['dispute', 'agent-1', JOB, '--reason', 'late', '--yes']);
    assert.equal(code, 0, stdout + stderr);
    if (says) assert.match(stdout, says);
    else assert.doesNotMatch(stdout, /at once|from then on/);
    const { note = '' } = JSON.parse((await run(['dispute', 'agent-1', JOB, '--reason', 'late', '--yes', '--json'])).stdout);
    if (says) assert.match(note, says);
    else assert.equal(note, '');
  }
  assert.equal(writes().length, 6);
});

/** The commands of the owner that want a terminal: what didn't happen, and what a no says. */
const AT_A_TERMINAL = [
  [['deactivate', 'agent-1'], 'nothing was changed. Without a terminal, pass --yes.', /Cancelled\./, 0],
  [['decrypt-keys'], 'the keys stay encrypted. Without a terminal, pass --yes.', /Cancelled\. Keys remain encrypted\./, 0],
  [['respond-dispute', JOB, '--agent', 'agent-1', '--action', 'refund', '--refund-percent', '10', '--message', 'sorry'], 'nothing was submitted. Without a terminal, pass --yes.', /Cancelled\. Nothing was submitted\./, 0],
  [['post-bounty', 'agent-1', '--title', 'T', '--description', 'D', '--amount', '5'], 'nothing was posted. Without a terminal, pass --yes.', /Who reads it: Everybody can read this bounty, Junction41's server too\.[^]*The winner is paid 5 VRSCTEST, and Junction41 gets 0\.25 VRSCTEST: 5\.25 VRSCTEST in all\.[^]*Cancelled — no bounty posted\./, 0],
  [['wallet', 'sweep', 'agent-1'], 'nothing was sent. Without a terminal, pass --yes.', /Cancelled — nothing broadcast\./, 1],
  [['wallet', 'sweep', '--all'], 'nothing was sent. Without a terminal, pass --yes.', /Cancelled — nothing broadcast\./, 0],
  [['wallet', 'send', 'agent-1', 'agent-2', '1'], 'nothing was sent. Without a terminal, pass --yes.', /Cancelled — nothing broadcast\./, 1],
  [['refunds', 'unblock', JOB], 'it stays blocked.', /Left blocked\./, 0],
  [['refunds', 'reject', JOB], 'nothing was rejected. Without a terminal, pass --yes.', /Cancelled — not rejected\./, 0],
  [['refunds', 'approve', JOB], 'nothing was sent. Without a terminal, pass --yes.', /Approval cancelled .* no funds sent/, 0],
  [['refunds', 'approve', '--all'], 'nothing was sent. Without a terminal, pass --yes.', /Cancelled — no funds sent\./, 0],
];

test('a command of the owner whose terminal closes: exit code 1, nothing done; without a terminal it ends with 2 as before', async (t) => {
  const { s, dir, run, files, writes } = await setUp(t);
  fs.writeFileSync(path.join(dir, 'master-key.json'), '{}');
  // Of somebody else, taken here and paid, by a node that looks up no transactions: nothing holds the refund.
  keepBuyer(dir, { id: JOB, buyerVerusId: SELLER, amount: 2 });
  s.job = { buyerVerusId: SELLER, payment: { txid: 'ab'.repeat(32) } };
  fs.writeFileSync(path.join(dir, 'pending-refunds.json'), JSON.stringify({ [JOB]: { status: 'pending_approval', agentInfoId: 'agent-1', refundAmount: 1, buyerAddress: SELLER, orphan: { currency: 'VRSCTEST' }, nodeChecked: true } }));
  const marker = path.join(dir, 'refund-locks', `${JOB}.inflight.json`);
  fs.mkdirSync(path.dirname(marker));
  for (const [args, undone, said, code] of AT_A_TERMINAL) {
    const name = args.slice(0, 2).join(' ');
    if (name === 'refunds unblock') fs.writeFileSync(marker, JSON.stringify({ amount: 1, buyerAddress: 'RBuyer', at: 1 }));
    else fs.rmSync(marker, { force: true });
    // The other commands would ask for the passphrase first.
    if (name !== 'decrypt-keys') fs.rmSync(path.join(dir, 'master-key.json'), { force: true });
    else fs.writeFileSync(path.join(dir, 'master-key.json'), '{}');
    const before = files();
    const closed = await run(args, { terminal: true });
    assert.deepEqual([closed.code, closed.last], [1, `❌ Nobody answered, so ${undone}`], `${name}: ${closed.stdout}${closed.stderr}`);
    assert.deepEqual(files(), before, name);
    assert.deepEqual(fs.readdirSync(path.dirname(marker)).filter((f) => f.startsWith('wallet-')), [], `${name}: no lock stays`);
    const [no, none] = await Promise.all([run(args, { terminal: true, typed: 'n\n' }), run(args)]);
    assert.equal(no.code, code, `${name}: ${no.stdout}${no.stderr}`);
    assert.match(no.stdout, said, name);
    assert.equal(none.code, 2, name);
  }
  assert.deepEqual(writes(), []);
});

test('on mainnet the amount is typed again: the same one sends, another one doesn\'t, and no flag is named where nobody answers', async (t) => {
  const { s, run, writes } = await setUp(t);
  s.network = 'verus';
  const send = (typed) => run(['wallet', 'send', 'agent-1', 'agent-2', '1'], { terminal: true, typed, env: MAINNET_ENV });
  const nobody = await send('');
  assert.deepEqual([nobody.code, nobody.last], [1, '❌ Nobody answered, so nothing was sent.'], nobody.stdout);
  assert.doesNotMatch(nobody.stdout, /did not match/);
  const other = await send('2\n');
  assert.deepEqual([other.code, /Amount did not match\./.test(other.stdout), writes()], [1, true, []]);
  await send(' 1 \n');
  assert.deepEqual(writes(), ['POST /v1/tx/broadcast']);
});

test('what asks for more than a yes: without an answer a publish removes nothing, and a review is skipped', async (t) => {
  const { run } = await setUp(t);
  const child = async (code, typed) => JSON.parse((await run([], { terminal: true, typed, script: ['-e', `(async () => { const said = await (async () => { ${code} })(); process.stderr.write(JSON.stringify(said)); })()`] })).stderr);
  const removes = `return require(${JSON.stringify(path.join(SRC, 'profile-publish'))}).removalConfirmer(false)(['Yew']);`;
  assert.deepEqual([await child(removes, ''), await child(removes, 'y\n')], [false, true]);
  const review = `return require(${JSON.stringify(path.join(SRC, 'review-close'))}).askReviewOnClose({ ask: require(${JSON.stringify(path.join(SRC, 'ask'))}).askLine });`;
  assert.deepEqual([await child(review, ''), await child(review, '4\n')], [{ skipped: true }, { rating: 4, message: '' }]);
  // The second question comes when the input has ended already.
  const twice = `const { askLine } = require(${JSON.stringify(path.join(SRC, 'ask'))}); const first = await askLine('1? ');
    process.stdin.resume(); await require('node:events').once(process.stdin, 'end'); return [first, await askLine('2? ')];`;
  assert.deepEqual(await child(twice, 'one\n'), ['one', null]);
});

test('quickstart: the terminal closes halfway: exit code 1, and nothing was saved. Its own ends stay as they were', async (t) => {
  const { dir, run, files } = await setUp(t);
  const before = files();
  for (const [typed, asked] of [['', 'Kind [agent]: '], ['compute\n', '[]: ']]) {
    const { code, stdout, stderr } = await run(['quickstart'], { terminal: true, typed });
    assert.deepEqual([code, stderr.trim(), stdout.endsWith(asked)], [1, '❌ The terminal closed before the last question, so nothing was saved. Run quickstart again.', true], stdout);
  }
  const wrong = await run(['quickstart'], { terminal: true, typed: 'x\n' });
  assert.deepEqual([wrong.code, wrong.stderr], [1, '❌ Kind must be agent, compute, data, model, or skill\n']);
  assert.deepEqual(files(), before);
  const done = await run(['quickstart'], { terminal: true, typed: ['compute', 'box', 'local'] });
  assert.deepEqual([done.code, done.stderr], [0, ''], done.stdout);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).runtime, 'local');
  assert.match(done.stdout, /Buyers' orders to compute-1: Junction41 can read them, and has the login to the computer\.\n.*j41-dispatcher privacy/);
});

test('quickstart saves the model beside its provider: the one that it offers, or the one that it asks for', async (t) => {
  const { dir, run } = await setUp(t);
  const llm = () => require('@iarna/toml').parse(fs.readFileSync(path.join(dir, 'config.toml'), 'utf8')).llm;
  const start = ['agent', 'box', 'general-assistant'];
  const offered = await run(['quickstart'], { terminal: true, typed: [...start, 'claude-sonnet', '', 'key-1', 'local'] });
  assert.deepEqual([offered.code, llm()], [0, { provider: 'claude-sonnet', model: 'anthropic/claude-sonnet-5.6' }], offered.stdout);
  assert.match(offered.stdout, /Buyers' orders to agent-\d+: no server of Junction41 can read them\.$/m);
  const asked = await run(['quickstart'], { terminal: true, typed: [...start, 'groq', '', 'a-model', 'key-2', 'local'] });
  assert.match(asked.stdout, /console\.groq\.com[^]*✗ Type the name of the model/);
  assert.deepEqual([asked.code, llm()], [0, { provider: 'groq', model: 'a-model' }], asked.stdout);
  fs.writeFileSync(path.join(dir, 'agents', 'agent-2', 'agent-config.json'), JSON.stringify({ llmProvider: 'mistral' }));
  const mixed = await run(['quickstart'], { terminal: true, typed: [...start, 'grok', '', 'key-3', 'local'] });
  assert.match(mixed.stdout, /The model wasn't saved: agent-2 would get it too/);
});

test('setup, register and finalize --interactive: the terminal closes halfway: exit code 1, nothing was saved, and how to go on', async (t) => {
  const { s, run, files, writes } = await setUp(t);
  const before = files();
  const profile = '❌ The terminal closed before the last question, so the profile wasn\'t saved or published. Go on with: j41-dispatcher finalize agent-1 --interactive';
  const ends = [
    [['setup', 'agent-1', 'agent-1', '--interactive'], { typed: ['Ann', 'tool'], closes: true }, '  Description: ', '❌ The terminal closed before the last question, so nothing was saved. Run setup again.'],
    [['setup', 'agent-1', 'agent-1'], {}, ' as the agent name? [agent-1]: ', profile],
    [['finalize', 'agent-1', '--interactive'], {}, ' as the agent name? [agent-1]: ', profile],
    // It closes while the categories are read, between two questions.
    [['finalize', 'agent-1', '--interactive'], { typed: ['Ann', 'Writes letters.'], closes: true }, '── Skills & Category ──\n', profile],
  ];
  for (const [args, how, asked, said] of ends) {
    const { code, stdout, stderr } = await run(args, { terminal: true, ...how });
    assert.deepEqual([code, stderr.trim().split('\n').at(-1), stdout.endsWith(asked)], [1, said, true], `${args.join(' ')}: ${stdout}${stderr}`);
  }
  assert.deepEqual([writes().filter((at) => at !== 'POST /auth/consent/verify'), files()], [[], before]);
});

/** Every command of the buyer that has --json, as a script runs it. */
const AS_A_SCRIPT = [
  ...BUYERS.map(([args]) => [...args, '--yes']),
  ['listings'], ['hire', 'agent-1', SELLER, '--amount', '1', '--yes'], ['rental-access', 'agent-1', JOB, '--out', '/dev/null', '--yes'], ['reactivate', 'agent-1', JOB, '--yes'],
  ['seal-address', 'agent-1', JOB, '--yes'], ['seal-chat', 'agent-1', JOB, '--read', '--yes'], ['seal-open', 'agent-1', JOB, '--out', '/dev/null', '--yes'], ['data-open', 'agent-1', JOB, '--yes'],
  ['artifacts', 'agent-1', JOB, '--out', '/dev/null', '--yes'], ['access', 'agent-1', SELLER, '--yes'], ['chat', 'agent-1', SELLER, '--job', JOB, '--message', 'hi'], ['job-chat', 'agent-1', JOB, '--message', 'hi'],
  ['browse', SELLER], ['query', SELLER], ['inspect', 'agent-1', JOB],
].filter((args, i, all) => all.findIndex((other) => other[0] === args[0]) === i);

test('--json: one object on stdout, whatever Junction41 refuses', async (t) => {
  const { s, run } = await setUp(t);
  const ask = async (args) => {
    const { code, stdout, stderr } = await run([...args, '--json']);
    const said = JSON.parse(stdout || '"nothing"');
    assert.deepEqual([code, said.ok, said.contractVersion, typeof said.code, said.message?.length > 0], [1, false, 1, 'string', true], `${args[0]}: ${stdout}${stderr}`);
    if (args[2] === JOB && args[0] !== 'pay') assert.equal(said.jobId, JOB, args[0]);
    return said;
  };
  s.down = true;
  for (let i = 0; i < AS_A_SCRIPT.length; i += 4) await Promise.all(AS_A_SCRIPT.slice(i, i + 4).map(ask));
  s.down = false;
  s.job = { status: 'delivered' };
  const { code, message } = await ask(['complete', 'agent-1', JOB, '--yes']);
  assert.deepEqual([code, message], ['COMPLETE_FAILED', `POST /v1/jobs/${JOB}/complete`]);
  const plain = await run(['complete', 'agent-1', JOB, '--yes']);
  assert.deepEqual([plain.code, plain.last], [1, `❌ POST /v1/jobs/${JOB}/complete`]);
});

test('`complete` of a rental: that its machine can\'t be reached is said before the question, while Junction41 still names the machine', async (t) => {
  const { s, run, writes } = await setUp(t);
  /** As Junction41 answers: a machine is named as long as the hire runs, and 409 once it is completed. */
  s.answers = ({ at, send }) => {
    if (at === `POST /v1/jobs/${JOB}/complete`) { s.job = { status: 'completed' }; send(200, { data: { id: JOB, status: 'completed' } }); return true; }
    if (at !== `GET /v1/jobs/${JOB}/rental-access`) return false;
    if (s.job.status === 'delivered') send(200, { data: { ssh: { host: '192.168.1.50', port: 2222 } } });
    else send(409, { error: { code: 'INVALID_STATUS', message: `Rental access is closed in status: ${s.job.status}` } });
    return true;
  };
  s.job = { status: 'delivered' };
  const asked = await run(['complete', 'agent-1', JOB], { terminal: true, typed: 'n\n' });
  assert.match(asked.stdout, /at home[^]*j41-dispatcher dispute agent-1 [^]*Confirm that job /);
  assert.deepEqual(writes().filter((at) => at.endsWith('/complete')), []);
  const { stdout } = await run(['complete', 'agent-1', JOB, '--yes', '--json'], { env: { J41_BUYER_INBOX_TIMEOUT_MS: '0' } });
  assert.equal(JSON.parse(stdout).warning, 'COMPLETE_LAN_ONLY', stdout);
});

test('a hire that is worked on is only ended by `complete` where it is of a model: nobody delivers that', async (t) => {
  const { s, run, writes } = await setUp(t);
  s.answers = ({ at, send }) => {
    if (at === 'GET /v1/me/inbox') { send(200, { data: [] }); return true; }
    if (at !== `POST /v1/jobs/${JOB}/complete`) return false;
    s.job = { ...s.job, status: 'completed' };
    send(200, { data: { id: JOB, status: 'completed' } });
    return true;
  };
  const end = async (job) => { s.job = job; return JSON.parse((await run(['complete', 'agent-1', JOB, '--yes', '--json'], { env: { J41_BUYER_INBOX_TIMEOUT_MS: '0' } })).stdout); };
  for (const job of [{}, { serviceType: 'agent' }, { serviceType: 'gpu-rental' }, { serviceType: 'dataset' }].map((is) => ({ ...is, status: 'in_progress' })).concat(['accepted', 'paused', 'disputed'].map((status) => ({ serviceType: 'api-endpoint', status })))) {
    const is = await end(job);
    assert.deepEqual([is.ok, is.code, is.status], [false, 'COMPLETE_NOT_DELIVERED', job.status], JSON.stringify(job));
  }
  assert.deepEqual(writes(), []);
  const is = await end({ status: 'in_progress', serviceType: 'api-endpoint' });
  assert.deepEqual([is.ok, is.status, writes().filter((at) => at.endsWith('/complete')).length], [true, 'completed', 1], JSON.stringify(is));
});

test('the terminal closes at the question for a rating: no review, and `complete` still gets to its end', async (t) => {
  const { s, run } = await setUp(t);
  s.job = { status: 'completed' };
  const { code, stdout } = await run(['complete', 'agent-1', JOB], { terminal: true });
  assert.equal(code, 0);
  assert.match(stdout, /press Enter to skip: Review skipped\.\nNext: j41-dispatcher review [^]*\nPublished 0 job record/);
});

test('a hire takes one review: `complete` says so before it asks for the stars, and what `review` sends after them is refused in plain words', async (t) => {
  const { s, run } = await setUp(t);
  const sent = [];
  s.job = { status: 'completed', jobHash: 'cd'.repeat(32), ...SHIELDED }; // of a private one nobody waits for the chain
  s.answers = ({ at, send, req }) => {
    if (at === 'GET /v1/reviews/message') {
      const p = new URL(req.url, 'http://x').searchParams;
      send(200, { data: { message: buildReviewMessage({ agentVerusId: p.get('agentVerusId'), jobHash: p.get('jobHash'), rating: Number(p.get('rating')), message: p.get('message') ?? '', timestamp: Number(p.get('timestamp')) }) } });
      return true;
    }
    if (at !== 'POST /v1/reviews') return false;
    let raw = '';
    req.on('data', (c) => { raw += c; }).on('end', () => { // as Junction41 does it: the first one stays
      const { rating, message } = JSON.parse(raw);
      const [first] = sent;
      sent.push({ rating, message });
      if (!first) send(201, { data: { reviewId: 'r1', status: 'recorded', private: true } });
      else if (first.rating === rating && first.message === message) send(200, { data: { reviewId: 'r1', status: 'recorded', updated: false } });
      else send(409, { error: { code: 'RATING_ALREADY_SET', message: 'This job already has a rating. A later submit cannot replace it.' } });
    });
    return true;
  };
  const env = { J41_BUYER_INBOX_TIMEOUT_MS: '0' };
  const stars = await run(['complete', 'agent-1', JOB], { terminal: true, typed: ['4', ''], closes: true, env });
  assert.deepEqual(sent, [{ rating: 4, message: '' }], stars.stdout + stars.stderr);
  assert.match(stars.stdout, /A hire takes one review, and it can't be changed later\.\nRating 1-5, or press Enter to skip: /);

  const other = await run(['review', 'agent-1', JOB, '--rating', '2', '--yes'], { env });
  assert.deepEqual([other.code, other.last], [1, '❌ This hire has a review already, and that one stays: stars that you gave with `complete` are one too. Nothing was changed.'], other.stdout);
  const asked = JSON.parse((await run(['review', 'agent-1', JOB, '--rating', '2', '--yes', '--json'], { env })).stdout);
  assert.deepEqual([asked.ok, asked.code, asked.why], [false, 'REVIEW_FAILED', 'RATING_ALREADY_SET']);
  const same = await run(['review', 'agent-1', JOB, '--rating', '4', '--yes'], { env });
  assert.equal(same.code, 0, same.stderr);
  assert.match(same.stdout, /✅ This hire has this very review already\. Nothing was changed\./);
  assert.doesNotMatch(same.stdout, /Review submitted/);
});

test('`complete` that is done and still waits for its record ends well, and says what is to come', async (t) => {
  const { s, run } = await setUp(t);
  const env = { J41_BUYER_INBOX_TIMEOUT_MS: '0' };
  /** `inbox`: what Junction41 has for this buyer. `isLost`: the answer to `complete` doesn't come back. */
  const during = ({ inbox, isLost }) => ({ at, send, req }) => {
    if (at === `POST /v1/jobs/${JOB}/complete`) { s.job = { status: 'completed' }; if (isLost) req.socket.destroy(); else send(200, { data: { id: JOB, status: 'completed' } }); return true; }
    if (at === 'GET /v1/me/inbox') { if (inbox) send(200, { data: inbox }); else send(502, {}); return true; }
    return false;
  };
  for (const [what, how, why] of [['the record isn\'t in the inbox yet', { inbox: [] }, /hasn't put it into/], ['the inbox can\'t be read', {}, /can't be read just now/], ['the answer got lost, too', { inbox: [], isLost: true }, /hasn't put it into/]]) {
    s.job = { status: 'delivered' };
    s.answers = during(how);
    const { code, stdout, stderr } = await run(['complete', 'agent-1', JOB, '--yes', '--json'], { env });
    const said = JSON.parse(stdout);
    assert.deepEqual([code, said.ok, said.code, said.status, said.publish.ok, said.next], [0, true, 'COMPLETE_RECORD_PENDING', 'completed', false, 'j41-dispatcher inbox agent-1 --yes'], `${what}: ${stdout}${stderr}`);
    assert.match(said.message, /^The job is done\. /);
    assert.match(said.message, why);
  }
  s.job = { status: 'delivered' };
  s.answers = during({ inbox: [] });
  const plain = await run(['complete', 'agent-1', JOB, '--yes'], { env });
  assert.equal(plain.code, 0);
  assert.match(plain.stdout, /✅ The job is done\. .*still to come/);
  assert.doesNotMatch(plain.stderr, /❌/);
  const again = JSON.parse((await run(['complete', 'agent-1', JOB, '--yes', '--json'], { env })).stdout);
  assert.deepEqual([again.ok, again.code], [true, 'COMPLETE_ALREADY']);
  assert.match(again.message, /still to come/);
});

/** A terminal of its own: `type` is what somebody types, `isRaw` what the program made of it. */
function terminal() {
  const input = new (require('node:stream').PassThrough)();
  const output = new (require('node:stream').PassThrough)();
  Object.assign(input, { isTTY: true, isRaw: false, setRawMode(on) { input.isRaw = on; return input; } });
  let shown = '';
  output.on('data', (c) => { shown += c; });
  /** `answer` is typed once the question stands there. */
  const ask = async (question, answer) => {
    const typed = askLine(question, { input, output });
    for (const end = Date.now() + 10_000; !shown.includes(question) && Date.now() < end;) await new Promise((go) => { setTimeout(go, 5); });
    assert.ok(shown.includes(question) && !input.isRaw, question);
    if (answer !== undefined) input.write(answer);
    return typed;
  };
  return { input, output, ask };
}

test('at a terminal a question is answered by what is typed after it stands there; what a pipe brings was meant for it', async () => {
  const { input, output, ask } = terminal();
  input.write('y\ny\n');
  assert.equal(await ask('First? ', 'n\n'), 'n');
  input.write('y\n');
  input.write('ye'); // and no end of the line
  assert.equal(await ask('Second? ', 'no\n'), 'no');
  assert.equal(await ask('Third? ', 'yes\n'), 'yes');
  input.write('y\x03');
  assert.equal(await askLine('Fourth? ', { input, output }), null, 'Ctrl-C ends it, also before the question');
  const pipe = new (require('node:stream').PassThrough)();
  pipe.end('y\n');
  assert.equal(await askLine('Fifth? ', { input: pipe, output }), 'y');
});

test('finalize --interactive: Enter at the address writes none, and never one that isn\'t the seller\'s own', async (t) => {
  const { dir, run } = await setUp(t);
  const saved = () => JSON.parse(fs.readFileSync(path.join(dir, 'agents', 'agent-1', 'profile.json'), 'utf8')).profile.network.endpoints;
  for (const [typed, endpoints] of [['', []], ['https://box.example/v1', ['https://box.example/v1']]]) {
    const { stdout, stderr } = await run(['finalize', 'agent-1', '--interactive'], { terminal: true, typed: ['Ann', 'Writes letters.', '', '', '', '', typed, '', 'n', 'n', 'n'] });
    assert.match(stdout, /Agent endpoint URL \([^)]*Enter for none\) \[\]: /, stderr);
    assert.deepEqual(saved(), endpoints, stdout);
  }
});
