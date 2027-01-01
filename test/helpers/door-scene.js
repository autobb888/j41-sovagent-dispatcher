'use strict';
/**
 * The local door in a real process (fixtures/door.js) against the whole world of sealed-cli-scene.js: a seller's program, a wallet, a Verus
 * node, and signatures that are checked. A program of the owner's calls it over HTTP with its token, as every program does.
 *
 *   await x.open()             the dispatcher starts; `kill`, `files`: as KILL_AT and KILL_FILES of fixtures/buyer-kill.js
 *   x.call('POST /v1/…', body) the program's call: { status, data, code, body, headers }
 *   x.owner('POST /v1/…')      the owner's
 *   x.boughtBefore('a')        a purchase of the version before, which Junction41 can read, put there while the door is shut. Its number
 *   x.goesTo(id, 'delivered')  waits until the purchase is in that state, while the seller works
 *   await x.shut()             a stop; x.dead: it runs no more, x.wasKilled: KILL_AT ended it
 */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { idOf } = require('../../src/door/book');
const { moneyOf } = require('../../src/door/money');
const { termsOf } = require('../../src/door/terms');
const { canonical } = require('../../src/harness-api');
const { createBuyLists } = require('../../src/harness-buylist');
const { createHarnessRegistry } = require('../../src/harness-registry');
const { createCliScene } = require('./sealed-cli-scene');
const { LISTING } = require('./sealed-seller-scene');

const FIXTURES = path.join(__dirname, '..', 'fixtures');
const once = { effect: 'allow', kind: 'any', modes: ['once'], maxTotal: '5', dailyCap: '100' };

/**
 * Called before the world is made: what a test cleans up goes in that order, and a door that still writes must be gone before its folder is.
 * Else the folder can't be removed on a busy computer, and the test is red though nothing in it was.
 */
function doorGoesFirst(t) {
  const ends = [];
  t.after(async () => { for (const end of ends) await end(); });
  return ends;
}

/**
 * What the head of this file says of a door, for a world of its own: `x` has home, dir, url, chainUrl, agents, token and `tick`, what the
 * world does in the meantime.
 */
function openDoorFor(ends, x) {
  let child = null;

  x.open = ({ kill = '', files = '', env = {} } = {}) => new Promise((resolve, reject) => {
    const { NODE_ENV: _, ...parent } = process.env;
    const me = spawn(process.execPath, [path.join(FIXTURES, 'door.js')], {
      env: {
        ...parent, HOME: x.home, J41_API_URL: x.url, J41_CHAIN_RPC_URL: x.chainUrl, J41_PLATFORM_SIGNER: '', J41_ALLOW_INSECURE: '1', DOOR_AGENTS: x.agents, ...(x.passphrase ? { J41_KEYS_PASSPHRASE: x.passphrase } : {}), J41_REFUND_COOLDOWN_MS: '0',
        SEALED_HIRES: 'on', NODE_OPTIONS: ['sealed-hires-on', ...(x.ours ? ['sovguard-ours'] : []), 'buyer-kill'].map((name) => `--require ${path.join(FIXTURES, `${name}.js`)}`).join(' '),
        ...(x.ours && { SOVGUARD_OURS: JSON.stringify(x.ours.known) }), KILL_AT: kill, KILL_FILES: files, ...env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child = me;
    const began = Date.now();
    x.dead = false;
    let said = '';
    x.said = () => said;
    me.stdin.on('error', () => {});
    me.stderr.on('data', (c) => { x.log += c; });
    me.stdout.on('data', (c) => {
      said += c;
      x.log += c;
      const line = said.split('\n').find((l) => l.startsWith('{"port"'));
      if (line) { x.at = JSON.parse(line); resolve(x); }
    });
    me.on('close', (code, signal) => {
      if (child === me) Object.assign(x, { dead: true, wasKilled: signal === 'SIGKILL' });
      x.log += `\n[scene] the door is gone: ${code ?? signal}, ${((Date.now() - began) / 1000).toFixed(1)} s after its start\n`;
      if (!x.at) reject(new Error(`the door didn't open (${code ?? signal})\n${x.log.slice(-3000)}`));
      resolve(x);
    });
  });
  const over = () => (x.dead || !child ? null : new Promise((go) => { child.once('close', go); }));
  x.shut = async () => { const end = over(); child?.kill('SIGTERM'); await end; };
  x.kill = async () => { const end = over(); child?.kill('SIGKILL'); await end; };
  ends.push(x.kill);
  /** Junction41 tells the dispatcher of something. */
  x.tells = (event, jobId) => child.stdin.write(`${JSON.stringify({ event, jobId })}\n`);

  const request = (token_) => async (call, body) => {
    const [method, at] = call.split(' ');
    const answer = await fetch(`http://127.0.0.1:${x.at.port}${at}`, {
      method, headers: { Authorization: `Bearer ${token_()}`, Connection: 'close', ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }) }, ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }),
    }).catch(async (e) => {
      await new Promise((go) => { setTimeout(go, 500); }); // so that its end is in the log
      throw new Error(`${call}: ${e.cause?.code ?? e.message}\n${x.log.slice(-1500)}`);
    });
    const bytes = Buffer.from(await answer.arrayBuffer());
    let is = null;
    if (answer.headers.get('content-type')?.includes('json')) is = JSON.parse(bytes.toString());
    return { status: answer.status, data: is?.data, code: is?.code, body: is ?? bytes, headers: answer.headers };
  };
  x.call = request(() => x.token);
  /** The same where it has to go through: its data. */
  x.does = async (call, body) => {
    const is = await x.call(call, body);
    assert.equal(is.status, 200, `${call}: ${JSON.stringify(is.body)}\n${x.log.slice(-1500)}`);
    return is.data;
  };
  x.as = (other) => request(() => other);
  x.owner = request(() => x.at.token);
  x.get = async (id) => (await x.call(`GET /v1/harness/purchases/${id}`)).data ?? null;
  x.until = async (is, why) => {
    for (const end = Date.now() + 120_000; !await is();) {
      if (Date.now() > end) assert.fail(`${why()}\n${x.log.slice(-2500)}\n${(x.s?.lines ?? []).slice(-5).join('\n')}`);
      await x.tick();
      await new Promise((go) => { setTimeout(go, 40); });
    }
  };
  x.goesTo = async (id, ...states) => {
    let p = null;
    const how = () => `${id} was ${JSON.stringify(p)}\nits hire: ${JSON.stringify([...(x.j41?.jobs ?? [])].filter(([job]) => job === p?.jobId).map(([, j]) => [j.status, j.txid, j.entries?.length]))}`;
    await x.until(async () => {
      if (x.dead) assert.fail(`the door is gone; ${how()}\n${x.log.slice(-1500)}`);
      p = await x.get(id).catch((e) => { throw new Error(`${how()}\n${e.message}`); }) ?? p;
      return p && states.includes(p.state);
    }, how);
    return p;
  };
}

/** @param {object} [o] - as createCliScene's; `rules`: the buy list, by default one that allows each purchase up to 5. `world`: makes another one than that scene, as createWayCli does */
async function createDoorScene(t, { rules = [once], world = createCliScene, ...o } = {}) {
  const ends = doorGoesFirst(t);
  const x = await world(t, o);
  const registry = createHarnessRegistry({ dir: x.dir });
  const { harness, token } = await registry.addHarness({ name: 'brain' });
  Object.assign(x, { registry, harness, token, log: '' });
  x.rules = (list) => createBuyLists({ dir: x.dir }).put(harness.id, list);
  if (rules.length) x.rules(rules);
  Object.assign(x, { chainUrl: `${x.url}/chain`, passphrase: 'a passphrase for a test', agents: 'one' });
  openDoorFor(ends, x);

  x.wish = (key, more = {}) => ({ idempotencyKey: key, kind: 'agent', seller: x.SELLER, listingId: 'svc-1', text: `Translate this into Dutch. ${key}`, maxTotal: '2', ...more });
  x.buy = (key, more) => x.call('POST /v1/harness/purchases', x.wish(key, more));
  /** `order`: orders it (`before` of order-scene.js), null: it was agreed to and not ordered yet. `more`: what else stands in the purchase. */
  x.boughtBefore = async (key, { order = x.orderedBefore, wish = {}, ...more } = {}) => {
    const { idempotencyKey: _, ...body } = x.wish(key, { readableBy: 'junction41', ...wish });
    const id = idOf(harness.id, key);
    const now = new Date();
    const job = order && await order(`door-${id}`, { description: body.text });
    const listing = x.listing ?? {};
    const p = {
      v: 1, version: 1, createdAt: now.toISOString(), updatedAt: now.toISOString(), id, harnessId: harness.id, bodyHash: createHash('sha256').update(canonical(body)).digest('hex'), purpose: null, ...body,
      begun: Boolean(job), jobId: null, paid: [], spent: '0.00000000', asks: [], files: [], reviewUntil: null, deliverySignedAt: null, state: 'placed', reason: null, cause: null, taken: [], ruleId: null, isOwners: true,
      offer: {
        listingName: listing.name ?? LISTING.name, sellerName: 'shop.agentplatform@', ...moneyOf('1', 'VRSCTEST'), sealed: false, sovguard: { toBuyer: null, toSeller: null, mine: null, theirs: null },
        terms: termsOf(listing, { facts: null }), warning: null, rows: null, bytes: null, edition: null, listing: null, runBy: null,
      },
      buyerAgent: 'one', todo: 'buy', expiresAt: null, endedAt: null, judgedAt: now.getTime(), orderBy: new Date(now.getTime() + 3600_000).toISOString(), changes: null, ...more,
    };
    fs.mkdirSync(path.join(x.dir, 'purchases'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(x.dir, 'purchases', `${id}.json`), JSON.stringify(p), { mode: 0o600 });
    return id;
  };
  /** The seller asks another price, in its content map and so at Junction41. */
  x.asksPrice = (price) => {
    x.s.pass(61_000); // the seller's program reads its own once a minute
    x.s.show({ list: [{ ...LISTING, price: String(price) }] });
    x.listing = { ...x.listing, price };
  };
  /** What the seller does with each hire once it is paid; null: nothing by itself. */
  x.delivers = { text: 'Here it is.', files: { 'brief.txt': 'Lieve Marta', 'bijlage.csv': 'a,b\n1,2\n' } };
  const delivered = new Map();
  /** The rest of the world goes on a little: the seller looks, blocks come, and what is paid is worked on. */
  const status = new Map();
  x.isTold = true; // false: no news comes from Junction41
  x.tick = async () => {
    await x.program.poll();
    for (const [id, job] of x.j41.jobs) {
      const is = `${job.status} ${job.entries.length}`;
      if (status.get(id) === is) continue;
      status.set(id, is);
      if (x.isTold && !x.dead) x.tells(`job.${job.status}`, id);
    }
    for (const [id, job] of x.j41.jobs) {
      if (job.txid && job.status === 'accepted') await x.paid(id);
      if (!x.delivers || job.status !== 'in_progress' || delivered.get(id) === x.delivers) continue;
      const desk = x.worker.desks.get(id);
      if (!desk) continue; // it is paid, and its work hasn't begun yet
      delivered.set(id, x.delivers);
      const files = Object.entries(x.delivers.files ?? {}).map(([name, text], i) => {
        const file = path.join(x.s.root, `work-${id}-${i}`);
        fs.writeFileSync(file, text);
        return { path: file, name, type: 'text/plain' };
      });
      await desk.deliver({ text: x.delivers.text, files });
      job.reviewWindowExpiresAt = new Date(Date.now() + 3600_000).toISOString(); // as Junction41 does with a delivery
    }
  };
  return x;
}

module.exports = { createDoorScene, doorGoesFirst, openDoorFor, once };
