'use strict';
// The version before (2.41.0, as npm gives it) as the seller and as the buyer, beside this one; the MCP server; a buyer who comes back a day later; a lost
// folder on either side. J41_RIG_OLD241 is the folder of the installed old one, J41_RIG_MCP a checkout of the MCP server with its packages.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const { createRig, canRun } = require('./rig');
const { assertNowhere } = require('./places');
const { writesOnTheirList } = require('./scene');
const { standInModel, worker, buyerOf, encrypts, serviceOf, put, step, until } = require('./sealed-scene');

const OLD = process.env.J41_RIG_OLD241;
const MCP = process.env.J41_RIG_MCP;
const skip = (!canRun() && 'no built Junction41 (README.md)') || (!OLD && 'J41_RIG_OLD241 names no 2.41.0');
const YES = [/\(y\/N\)/, 'y'];
const HOUR = 3_600_000;
const rest = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** The MCP server as a program that talks over stdin and stdout. */
function mcpServer(env, log) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], { cwd: MCP, env: { PATH: process.env.PATH, ...env }, stdio: ['pipe', 'pipe', fs.openSync(log, 'w')] });
  const waits = new Map();
  let text = '';
  let n = 0;
  child.stdout.on('data', (c) => { text += c; for (let at; (at = text.indexOf('\n')) >= 0; text = text.slice(at + 1)) { const m = JSON.parse(text.slice(0, at)); waits.get(m.id)?.(m); waits.delete(m.id); } });
  const send = (method, params, isNote = false) => new Promise((resolve) => { const id = isNote ? undefined : (n += 1); if (!isNote) waits.set(id, resolve); child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); if (isNote) resolve(); });
  return {
    async start() { await send('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'rig', version: '1' } }); await send('notifications/initialized', {}, true); },
    async tool(name, args = {}) { const { result, error } = await send('tools/call', { name, arguments: args }); const said = result?.content?.[0]?.text ?? JSON.stringify(error); try { return { isError: result?.isError === true, ...JSON.parse(said) }; } catch { return { isError: true, said }; } },
    stop: () => child.kill('SIGKILL'),
  };
}

test('the version before and this one, the MCP server, a day away, and lost folders', { skip, timeout: 3_600_000 }, async (t) => {
  const model = await standInModel();
  t.after(() => model.close());
  const rig = await createRig({ name: 'sealedold', isBetween: true });
  t.after(() => rig.close());
  await rig.j41.start();
  const newSeller = worker(rig, 'sue', model, { isReady: true });
  // Its keys aren't encrypted: a worker beside the dispatcher (for development only) can't do a readable hire with keys that are.
  const plainSeller = worker(rig, 'pia', model);
  const oldSeller = worker(rig, 'old1', model, { code: OLD });
  const buyer = buyerOf(rig, 'ben');
  const oldBuyer = buyerOf(rig, 'old2', { code: OLD });
  await newSeller.listed(); await oldSeller.listed(); await plainSeller.listed();
  for (const c of [newSeller, buyer]) { await encrypts(c); for (const buying of ['', ' --buying']) await c.types(`j41-dispatcher sovguard off${buying}`); }
  await newSeller.start(); await oldSeller.start(); await plainSeller.start();
  await until('it takes sealed hires', () => /sue takes sealed hires\./.test(newSeller.said()), 400_000);
  const [ofNew, ofOld, ofPlain] = [await serviceOf(rig, newSeller), await serviceOf(rig, oldSeller), await serviceOf(rig, plainSeller)];
  const jobOf = async (id) => (await rig.sql('SELECT status, description, amount FROM jobs WHERE id = $1', [id]))[0];
  const isSealed = async (id) => (await rig.sql('SELECT 1 FROM job_sealed_hires WHERE job_id = $1', [id])).length === 1;
  const heard = (text) => model.prompts.some((p) => p.asked.includes(text));
  let n = 0;
  const hire = async (from, seller, service, text, more = ['--pay']) => {
    put(from, 'order.txt', text);
    const go = () => from.cli('hire', from.who, seller.iAddress, '--service', service, '--amount', '1', '--currency', 'VRSCTEST', ...(from === oldBuyer ? ['--description', text] : ['--description-file', 'order.txt', '--request-id', `r${n += 1}`]), '--yes', ...more, '--json');
    let is = await go();
    // 2.41.0 pays nothing until somebody has looked at the wallet and the last payment is in a block. This one looks by itself.
    for (let i = 0; from === oldBuyer && is.json.code === 'PAY_PENDING' && i < 30; i += 1) { await rest(5000); await from.cli('wallet', 'show', from.who, '--json'); is = await go(); }
    return is;
  };
  /** The transactions that spend this computer's coins: each has their change. A seller's program writes to the chain too. */
  const { address } = createRequire(require.resolve('@junction41/sovagent-sdk/dist/index.js'))('@bitgo/utxo-lib');
  const paidBy = (c) => rig.node.broadcasts.filter((b) => b.hex.includes(address.fromBase58Check(c.address).hash.toString('hex'))).length;
  const good = async (is) => { const r = await is; assert.equal(r.json.ok, true, r.out.slice(-900)); return r.json; };
  const ends = async (from, job) => {
    await until('the first answer', async () => ['in_progress', 'delivered'].includes((await jobOf(job)).status), 300_000);
    await rest(4000);
    await (await from.client()).request('POST', `/v1/jobs/${job}/end-session`, { reason: 'enough' }).catch(() => {});
    await until('the work', async () => (await jobOf(job)).status === 'delivered', 400_000);
    // Its payment has to be in a block first.
    let done;
    for (let i = 0; i < 20; i += 1) { done = await from.cli('complete', from.who, job, '--yes', '--json'); if (done.json.ok || !/not mined yet/.test(done.json.message)) break; await rest(5000); }
    assert.equal((await jobOf(job)).status, 'completed', done.out.slice(-600));
  };

  await step('this buyer, the old seller: a hire that Junction41 can read, and both know it', async () => {
    const is = await good(hire(buyer, oldSeller, ofOld, 'An order for the old one.'));
    assert.equal(await isSealed(is.jobId), false);
    assert.equal(is.sealed, false, JSON.stringify(is).slice(0, 500));
    await until('its model hears it', () => heard('An order for the old one.'), 300_000);
    await ends(buyer, is.jobId);
  });
  await step('the old buyer, a seller of this version who takes sealed hires: readable, taken and paid', async () => {
    const is = await good(hire(oldBuyer, newSeller, ofNew, 'An order to who takes sealed ones.'));
    assert.equal(await isSealed(is.jobId), false);
    await until('it is paid', async () => (await jobOf(is.jobId)).status === 'in_progress', 120_000);
  });
  await step('the old buyer, this seller: the whole hire', async () => {
    const is = await good(hire(oldBuyer, plainSeller, ofPlain, 'An order of the old one.'));
    assert.equal(await isSealed(is.jobId), false);
    await until('its model hears it', () => heard('An order of the old one.'), 300_000);
    await ends(oldBuyer, is.jobId);
  });
  await step('a buyer who wants only sealed ones, and the old seller', async () => {
    const before = (await rig.sql('SELECT count(*) AS n FROM jobs'))[0].n;
    const config = fs.readFileSync(path.join(buyer.dir, 'config.toml'), 'utf8');
    fs.appendFileSync(path.join(buyer.dir, 'config.toml'), '\n[seal]\nonly = true\n');
    const is = await hire(buyer, oldSeller, ofOld, 'Not to be read.', []);
    console.log(`  ${is.json.code}: ${is.json.message}`);
    assert.equal(is.json.ok, false);
    assert.equal((await rig.sql('SELECT count(*) AS n FROM jobs'))[0].n, before);
    fs.writeFileSync(path.join(buyer.dir, 'config.toml'), config);
  });
  await step('a buyer who went back to 2.41.0 pays a sealed hire: once at most, and the right sum', async () => {
    // Ordered with this version; then the same sovagent has only the old one.
    const { jobId } = await good(hire(buyer, newSeller, ofNew, 'Sealed, then paid with the old one.', []));
    assert.equal(await isSealed(jobId), true);
    const old = async (...line) => {
      const env = { ...process.env, HOME: buyer.home, J41_KEYS_PASSPHRASE: 'a passphrase of the rig', J41_ALLOW_INSECURE: '1', NODE_OPTIONS: `--require ${JSON.stringify(path.join(__dirname, 'preload.js'))}`, J41_RIG_CLOCK: path.join(rig.home, 'clock'), J41_RIG_DOORS: JSON.stringify(rig.doors) };
      const p = spawn(process.execPath, [path.join(OLD, 'src', 'cli.js'), ...line], { cwd: buyer.home, env });
      let out = '';
      for (const s of [p.stdout, p.stderr]) s.on('data', (c) => { out += c; });
      await new Promise((r) => { p.on('exit', r); });
      return out;
    };
    const sent = paidBy(buyer);
    let out;
    for (let i = 0; i < 30; i += 1) {
      out = await old('pay', 'ben', jobId, '--yes', '--json');
      if (!out.includes('PAY_PENDING')) break;
      await old('wallet', 'show', 'ben', '--json');
      await rest(5000);
    }
    console.log(`  2.41.0 pays a sealed hire: ${out.slice(-700).replace(/\s+/g, ' ')}`);
    await rest(15_000);
    const [row] = await rig.sql('SELECT status, payment_verified, platform_fee_verified FROM jobs WHERE id = $1', [jobId]);
    console.log(`  payments: ${paidBy(buyer) - sent}; the hire: ${JSON.stringify(row)}`);
    assert.ok(paidBy(buyer) - sent <= 1);
    if (paidBy(buyer) > sent) await until('the paid hire goes on', () => heard('Sealed, then paid with the old one.'), 120_000);
    else await buyer.cli('cancel', 'ben', jobId, '--yes', '--json');
  });
  await step('the seller goes back to 2.41.0: nobody takes a sealed order, nobody pays for one', async () => {
    await newSeller.stop();
    const p = spawn(process.execPath, [path.join(OLD, 'src', 'cli.js'), 'start', '--dev-unsafe'], { cwd: newSeller.home, env: { ...process.env, PATH: `${path.join(newSeller.home, 'bin')}:/usr/bin:/bin`, HOME: newSeller.home, TMPDIR: newSeller.home, J41_KEYS_PASSPHRASE: 'a passphrase of the rig', J41_ALLOW_INSECURE: '1', J41_RIG_DISPATCHER: '1', NODE_OPTIONS: `--require ${JSON.stringify(path.join(__dirname, 'preload.js'))}`, J41_RIG_CLOCK: path.join(rig.home, 'clock'), J41_RIG_DOORS: JSON.stringify(rig.doors) }, stdio: ['ignore', fs.openSync(path.join(newSeller.home, 'old.log'), 'w'), fs.openSync(path.join(newSeller.home, 'old.err'), 'w')] });
    try {
      await until('it to be up', () => fs.readFileSync(path.join(newSeller.home, 'old.log'), 'utf8').includes('Startup complete'), 120_000);
      const sent = paidBy(buyer);
      const is = await hire(buyer, newSeller, ofNew, 'Who takes this one?');
      console.log(`  ${is.json.code}: ${String(is.json.message).slice(0, 200)}`);
      assert.equal(is.json.ok, false);
      const [row] = await rig.sql('SELECT id, status FROM jobs ORDER BY created_at DESC LIMIT 1');
      assert.equal(row.status, 'requested');
      assert.equal(heard('Who takes this one?'), false);
      assert.equal(paidBy(buyer), sent, 'nothing was paid');
      const log = fs.readFileSync(path.join(newSeller.home, 'old.log'), 'utf8') + fs.readFileSync(path.join(newSeller.home, 'old.err'), 'utf8');
      console.log(`  the old one says: ${log.split('\n').filter((l) => l.includes(row.id.slice(0, 8))).slice(-3).join(' / ').slice(0, 500)}`);
    } finally { p.kill('SIGTERM'); await new Promise((r) => { p.on('exit', r); }); }
    await newSeller.start();
    const latest = async () => (await rig.sql('SELECT status FROM jobs ORDER BY created_at DESC LIMIT 1'))[0].status;
    await until('the new one takes it after all', async () => (await latest()) !== 'requested', 300_000);
    assert.equal(await latest(), 'accepted');
  });

  if (MCP) {
    await step('the MCP server: a readable hire with the old seller, none with this one, nothing readable into a sealed hire', async () => {
      const mcp = mcpServer({ HOME: path.join(rig.home, 'tmp'), J41_WIF: buyer.wif, J41_API_URL: rig.j41.url, J41_ALLOW_INSECURE: '1', J41_CHAIN_RPC_URL: rig.node.url, J41_CHAIN_RPC_USER: rig.node.user, J41_CHAIN_RPC_PASSWORD: rig.node.password, NODE_OPTIONS: `--require ${JSON.stringify(path.join(__dirname, 'preload.js'))}`, J41_RIG_CLOCK: path.join(rig.home, 'clock') }, path.join(rig.home, 'mcp.log'));
      t.after(() => mcp.stop());
      await mcp.start();
      console.log(`  init: ${JSON.stringify(await mcp.tool('j41_init_agent', { identityName: buyer.identity, iAddress: buyer.iAddress, network: 'verustest' })).slice(0, 200)}`);
      console.log(`  sign in: ${JSON.stringify(await mcp.tool('j41_authenticate')).slice(0, 200)}`);
      const orders = () => mcp.tool('j41_create_job', { sellerVerusId: oldSeller.iAddress, serviceId: ofOld, description: 'An order of the MCP server.', amount: 1, currency: 'VRSCTEST' });
      const stranger = await orders();
      assert.match(stranger.error, /^Nothing was signed or ordered: This program can't ask you/);
      writesOnTheirList(stranger.error);
      const readable = await orders();
      console.log(`  with the old seller: ${JSON.stringify(readable).slice(0, 300)}`);
      assert.equal(readable.isError, false);
      const sealed = await mcp.tool('j41_create_job', { sellerVerusId: newSeller.iAddress, serviceId: ofNew, description: 'My secret order.', amount: 1, currency: 'VRSCTEST' });
      console.log(`  with this one: ${JSON.stringify(sealed).slice(0, 300)}`);
      assert.equal(sealed.isError, true);
      assert.match(sealed.error, /This seller takes sealed hires, which Junction41 can't read/, 'refused for that, and not only because nobody was asked');
      assert.equal((await rig.sql("SELECT 1 FROM jobs WHERE description LIKE '%My secret order%'")).length, 0);
      assert.equal(rig.between.hits.some((h) => h.body.includes('My secret order')), false, 'and nothing of it was sent');
      const other = await good(hire(buyer, newSeller, ofNew, 'Sealed, beside the MCP server.'));
      const chat = await mcp.tool('j41_send_message', { jobId: other.jobId, content: 'My second secret.' });
      console.log(`  a message into a sealed hire: ${JSON.stringify(chat).slice(0, 300)}`);
      assert.equal(rig.between.hits.some((h) => h.body.includes('My second secret')), false);
      console.log(`  j41_get_job says: ${JSON.stringify(await mcp.tool('j41_get_job', { jobId: other.jobId })).slice(0, 400)}`);
      mcp.stop();
    });
  }

  await step('a buyer orders, leaves, and comes back a day later', async () => {
    const unpaid = await good(hire(buyer, newSeller, ofNew, 'Never paid in time.', []));
    const paid = await good(hire(buyer, newSeller, ofNew, 'Paid, then away for a day.'));
    await until('the answer', () => heard('Paid, then away for a day.'), 300_000);
    // Hour by hour, so that what Junction41 does at certain times is done in between.
    for (let h = 0; h < 25; h += 1) { await rig.passTime(HOUR); await rest(3000); }
    await until('the hire that nobody paid to end by itself, after the payments of that day are read', async () => (await jobOf(unpaid.jobId)).status === 'cancelled', 600_000);
    const sentBefore = paidBy(buyer);
    const late = await buyer.cli('pay', 'ben', unpaid.jobId, '--yes', '--json');
    console.log(`  pay after a day: ${late.json.code}: ${String(late.json.message).slice(0, 200)}; the hire is ${(await jobOf(unpaid.jobId)).status}`);
    assert.equal(late.json.ok, false);
    assert.equal(paidBy(buyer), sentBefore, 'and nothing went out');
    const is = await buyer.types(`j41-dispatcher inspect ben ${paid.jobId}`, [[/Rating 1-5, or press Enter to skip:/, '']], { mayAsk: true });
    console.log(`  inspect: ${is.out.split('\n').filter((l) => /status|dispute|review|left/i.test(l)).join(' / ').slice(0, 400)}`);
    const work = await buyer.types(`j41-dispatcher artifacts ben ${paid.jobId} --out day`);
    assert.equal(work.code, 0, work.out.slice(-800));
    const all = work.out + fs.readdirSync(path.join(buyer.home, 'day')).map((f) => fs.readFileSync(path.join(buyer.home, 'day', f), 'utf8')).join('\n');
    assert.match(all, /Answer to: Paid, then away for a day\./);
  });

  await step('the buyer\'s folder is lost', async () => {
    const { jobId } = await good(hire(buyer, newSeller, ofNew, 'The buyer loses this one.'));
    await until('the answer', () => heard('The buyer loses this one.'), 300_000);
    fs.rmSync(path.join(buyer.agentDir, 'sealed-hires'), { recursive: true });
    const chat = await buyer.types(`j41-dispatcher job-chat ben ${jobId}`);
    console.log(`  job-chat: ${chat.out.trim().split('\n').at(-1).slice(0, 300)}`);
    assert.notEqual(chat.code, 0);
    const told = await buyer.types(`j41-dispatcher sealed keys-lost ${jobId} --agent ben`, [YES]);
    assert.match(told.out, /The seller knows it now\./);
    await until('the seller hears it', async () => /lost/i.test((await newSeller.types(`j41-dispatcher sealed show ${jobId}`)).out), 120_000);
    await (await buyer.client()).request('POST', `/v1/jobs/${jobId}/end-session`, { reason: 'x' }).catch((e) => console.log(`  end-session: ${e.message.slice(0, 100)}`));
    // Junction41 starts the clock of a hire within a minute of its beginning.
    await until('its clock to run', async () => (await rig.sql('SELECT session_ends_at AS at FROM jobs WHERE id = $1', [jobId]))[0].at, 120_000);
    await rig.passTime(61 * 60_000);
    await until('the work', async () => (await jobOf(jobId)).status === 'delivered', 400_000);
    const plain = await buyer.types(`j41-dispatcher complete ben ${jobId}`, [YES], { mayAsk: true });
    console.log(`  complete: ${plain.out.trim().split('\n').at(-1).slice(0, 300)}`);
    let done;
    for (let i = 0; i < 30; i += 1) { done = await buyer.types(`j41-dispatcher complete ben ${jobId} --without-keys`, [YES], { mayAsk: true }); if (!done.out.includes('not mined yet')) break; await rest(5000); }
    assert.equal((await jobOf(jobId)).status, 'completed', done.out.slice(-800));
  });
  await step('the seller\'s folder is lost', async () => {
    const { jobId } = await good(hire(buyer, newSeller, ofNew, 'The seller loses this one.'));
    await until('the answer', () => heard('The seller loses this one.'), 300_000);
    await newSeller.stop();
    fs.rmSync(path.join(newSeller.agentDir, 'sealed-hires'), { recursive: true });
    await newSeller.start();
    await until('the seller\'s program says something about it', () => newSeller.said().includes(jobId.slice(0, 8)), 200_000);
    console.log(`  the seller reads: ${newSeller.said().split('\n').filter((l) => l.includes(jobId.slice(0, 8))).slice(0, 3).join(' / ').slice(0, 700)}`);
    await rest(30_000);
    const is = await buyer.types(`j41-dispatcher job-chat ben ${jobId}`);
    console.log(`  the buyer reads: ${is.out.trim().split('\n').slice(-4).join(' / ').slice(0, 500)}`);
    const status = (await jobOf(jobId)).status;
    console.log(`  the hire is ${status}`);
    put(buyer, 'why.txt', 'They lost it.');
    const dispute = await buyer.types(`j41-dispatcher dispute ben ${jobId} --reason-file why.txt`, [YES], { mayAsk: true });
    console.log(`  dispute: ${dispute.out.trim().split('\n').slice(-2).join(' / ').slice(0, 400)}`);
    // "It can still be ended, disputed and refunded": all of it goes back, and no word of the answer is sent anywhere.
    const answer = await newSeller.types(`j41-dispatcher respond-dispute ${jobId} --agent sue --action refund --refund-percent 100 --message "We lost it."`, [YES], { mayAsk: true });
    console.log(`  the seller answers: ${answer.out.trim().split('\n').slice(-3).join(' / ').slice(0, 500)}`);
    assert.equal(answer.code, 0, answer.out.slice(-900));
    await until('the refund to be asked for', async () => (await newSeller.types('j41-dispatcher refunds')).out.includes(jobId.slice(0, 8)), 400_000);
    let sent;
    await until('the refund to go out', async () => { sent = await newSeller.types(`j41-dispatcher refunds approve ${jobId.slice(0, 8)}`, [YES], { mayAsk: true }); return /txid|refunded|sent/i.test(sent.out) && !/HELD/.test(sent.out); }, 300_000);
    let seen;
    await until('the buyer to see it', async () => { seen = await buyer.types(`j41-dispatcher inspect ben ${jobId}`); return /refund_txid[^\n]*[0-9a-f]{64}/.test(seen.out); }, 400_000);
    console.log(`  the buyer sees: ${seen.out.split('\n').filter((l) => /refund|status|keys/i.test(l)).join(' / ').slice(0, 500)}`);
  });
  (buyer.texts ??= new Set()).add('day'); // where they fetched their work to
  await step('nothing of the sealed ones is readable anywhere', () => assertNowhere({ rig, parties: [newSeller, oldSeller, buyer, oldBuyer] }, ['Not to be read.', 'Sealed, then paid with the old one.', 'Never paid in time.',
    'Paid, then away for a day.', 'The buyer loses this one.', 'The seller loses this one.', 'They lost it.', 'We lost it.', ...(MCP ? ['My secret order.', 'Sealed, beside the MCP server.', 'My second secret.'] : [])]));
});
