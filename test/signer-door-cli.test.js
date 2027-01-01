'use strict';
/**
 * What `init`, `register`, `recover` and `setup` leave in keys.json, and what a seller's commands send, through the real program.
 * Only the SDK's agent is a stand-in, with what Junction41 answers (a name that is registered, or is never there in time, and whose key it has, as the test
 * says). The key itself has to stay the same in all of it.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const keystore = require('../src/keystore');
const { readKeysFile, writeKeysFile } = require('../src/keys-file');
const { generateKeypair } = require('../src/keygen');
const { buildBountyApplyMessage } = require('../src/bounty-apply');
const { signedBounty } = require('./helpers/sealed-j41-bounties');
const { BUYER, newBuyer, signedJob } = require('./helpers/signed-hire');
const { buildAcceptMessage } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { verifyVerusMessage } = require('@junction41/sovagent-sdk/dist/identity/verus-message.js');

const CLI = path.join(__dirname, '..', 'src', 'cli.js');
const PASSPHRASE = 'a passphrase';
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'door-cli-'));
test.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const STANDIN = path.join(ROOT, 'standin.js');
fs.writeFileSync(STANDIN, `
const at = require.resolve('@junction41/sovagent-sdk/dist/index.js', { paths: [${JSON.stringify(__dirname)}] });
const real = require(at);
const say = JSON.parse(process.env.STANDIN);
let chainByJ41;
require(${JSON.stringify(path.join(__dirname, 'helpers', 'quick-waits.js'))}); // so often it asks for a name that isn't there yet
const its = say.registered ?? { identity: say.timeout?.identityName };
const junction41 = {
  onboard: async () => ({ status: 'challenge', challenge: 'Is this key yours?', token: 't', identity: its.identity }),
  onboardWithSignature: async () => ({ onboardId: say.timeout?.onboardId ?? 'o-9', identity: its.identity }),
  onboardStatus: async () => say.onboard ?? { identity: its.identity, ...(say.registered ? { status: 'registered', iAddress: its.iAddress } : { status: say.timeout?.lastStatus ?? 'pending' }) },
  getIdentityKeys: async (name) => {
    if (!say.owner) throw Object.assign(new Error('nobody has it'), { statusCode: 404 });
    return { iaddress: say.iAddress, name, primaryAddresses: [say.owner], minimumSignatures: 1 };
  },
};
if (say.buyer) { // the buyer's keys, as a Verus node and Junction41 give them
  const { client, nodeAnswer } = require(${JSON.stringify(path.join(__dirname, 'helpers', 'signed-hire.js'))}).chainOf(say.buyer);
  chainByJ41 = client;
  globalThis.fetch = async (to, { body }) => Response.json(await nodeAnswer(JSON.parse(body)));
}
class J41Agent {
  constructor(o) {
    this.address = o.keyHolder.address;
    this.client = this._client = { ...junction41, ...chainByJ41 };
    for (const [name, answer] of Object.entries(say.answers || {})) {
      this.client[name] = async (...args) => { require('node:fs').appendFileSync(process.env.STANDIN_CALLS, JSON.stringify({ name, args }) + '\\n'); return answer; };
    }
  }
  async authenticate() { if (this.address !== say.owner) throw new Error('not the key of this identity'); }
  async registerWithJ41() { throw new Error('no profile in this test'); }
  stop() {}
}
require.cache[at].exports = new Proxy(real, { get: (t, name) => (name === 'J41Agent' ? J41Agent : t[name]) });
`);

let made = 0;
/** A home with these sovagents ({ id: fields }), each with a key of its own; and what the program does and leaves there. */
function home(t, pool, sovagents = {}) {
  const dir = path.join(ROOT, `h-${made += 1}`);
  const base = path.join(dir, '.j41', 'dispatcher');
  fs.mkdirSync(path.join(base, 'agents'), { recursive: true });
  t.after(() => keystore.lock());
  if (pool === 'encrypted') keystore.initMasterKey(PASSPHRASE, path.join(base, 'master-key.json'));
  const fileOf = (id) => path.join(base, 'agents', id, 'keys.json');
  const keys = {};
  for (const [id, fields] of Object.entries(sovagents)) {
    fs.mkdirSync(path.dirname(fileOf(id)), { recursive: true });
    keys[id] = { ...generateKeypair('verustest'), network: 'verustest' };
    writeKeysFile(fileOf(id), { ...keys[id], ...fields });
  }
  return {
    keys,
    fileOf,
    /** All of the file but the key's own four fields, which have to be as they were. */
    left(id) {
      assert.equal(fs.readFileSync(fileOf(id), 'utf8').includes('"wif"'), pool === 'plain');
      const { wif, address, pubkey, network, ...rest } = readKeysFile(fileOf(id));
      delete rest.v;
      if (keys[id]) assert.deepEqual({ wif, address, pubkey, network }, keys[id]);
      else keys[id] = { wif, address, pubkey, network };
      assert.deepEqual([require('@junction41/sovagent-sdk/dist/index.js').wifToAddress(wif, 'verustest'), network], [address, 'verustest']);
      return rest;
    },
    run(args, say = {}) {
      const calls = path.join(dir, 'calls');
      fs.writeFileSync(calls, '');
      const { status, stdout, stderr } = spawnSync(process.execPath, ['-r', STANDIN, CLI, ...args], {
        encoding: 'utf8', timeout: 60_000,
        env: { ...process.env, HOME: dir, NODE_ENV: '', J41_API_URL: 'http://127.0.0.1:9', J41_SIGNING_MODE: 'light', J41_KEYS_PASSPHRASE: PASSPHRASE, STANDIN: JSON.stringify(say), STANDIN_CALLS: calls },
      });
      const said = stdout + stderr;
      for (const { wif } of Object.values(keys)) assert.equal(said.includes(wif), false);
      assert.doesNotMatch(said, /\[keys\]|⚠️ {2}Invalid agent|TypeError|ReferenceError/);
      return { status, said, sent: (name) => fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((c) => c.name === name).map((c) => c.args) };
    },
  };
}

const MINE = `i${'M'.repeat(33)}`;
const REGISTERED = { identity: 'mine.agentplatform@', iAddress: MINE, kind: 'agent' };
const TIMED_OUT = { identity: 'mine.agentplatform@', kind: 'agent', registrationStatus: 'timeout', registrationTimestamp: 'then', onboardId: 'o-1', lastOnboardStatus: 'pending', note: 'stays' };

for (const pool of ['plain', 'encrypted']) {
  test(`init makes a key for each (${pool})`, (t) => {
    const h = home(t, pool);
    const { status, said } = h.run(['init', '-n', '2']);
    assert.equal(status, 0, said);
    assert.deepEqual([h.left('agent-1'), h.left('agent-2')], [{}, {}]);
    assert.notEqual(h.keys['agent-1'].address, h.keys['agent-2'].address);
    for (const { address } of Object.values(h.keys)) assert.ok(said.includes(`created (${address})`));
    h.run(['init', '-n', '2']);
    assert.deepEqual([h.left('agent-1'), h.left('agent-2')], [{}, {}], 'and the same keys after a second time');
  });

  test(`register saves the identity, or how far it came (${pool})`, (t) => {
    const h = home(t, pool, { a: { note: 'stays' }, b: { note: 'stays' } });
    h.run(['register', 'a', 'mine'], { registered: REGISTERED });
    assert.deepEqual(h.left('a'), { note: 'stays', ...REGISTERED });
    const { status, said } = h.run(['register', 'b', 'other'], { timeout: { identityName: 'other.agentplatform@', onboardId: 'o-2', lastStatus: 'confirming' } });
    assert.equal(status, 1, said);
    const { registrationTimestamp, ...rest } = h.left('b');
    assert.ok(Date.parse(registrationTimestamp) > 0);
    assert.deepEqual(rest, { note: 'stays', identity: 'other.agentplatform@', registeringAs: 'other.agentplatform@', kind: 'agent', registrationStatus: 'timeout', onboardId: 'o-2', lastOnboardStatus: 'confirming' });
  });

  test(`recover, by what J41 says of the registration (${pool})`, (t) => {
    const h = home(t, pool, { a: { ...TIMED_OUT, pendingName: 'mine' }, b: { ...TIMED_OUT, pendingName: 'mine' } });
    const one = h.run(['recover', 'a'], { onboard: { status: 'registered', identity: 'mine.agentplatform@', iAddress: MINE } });
    assert.equal(one.status, 0, one.said);
    assert.deepEqual(h.left('a'), { note: 'stays', ...REGISTERED });
    const two = h.run(['recover', 'b'], { onboard: { status: 'failed', identity: 'mine.agentplatform@', error: 'taken' } });
    assert.equal(two.status, 1, two.said);
    assert.deepEqual(h.left('b'), { note: 'stays', kind: 'agent' });
  });

  test(`recover, by whose key logs in (${pool})`, (t) => {
    const { onboardId, ...noId } = TIMED_OUT;
    const h = home(t, pool, { a: noId, b: { ...noId, pendingName: 'mine' }, c: { identity: 'mine.agentplatform@', registrationStatus: 'timeout', note: 'the owner' }, d: { ...noId }, e: { identity: 'other.agentplatform@', registrationStatus: 'timeout' } });
    const one = h.run(['recover', 'a'], { owner: h.keys.a.address, iAddress: MINE });
    assert.equal(one.status, 0, one.said);
    assert.deepEqual(h.left('a'), { note: 'stays', ...REGISTERED });
    const two = h.run(['recover', 'b'], { owner: h.keys.c.address, iAddress: MINE });
    assert.equal(two.status, 0, two.said);
    assert.deepEqual(h.left('b'), { note: 'stays', kind: 'agent' });
    assert.deepEqual(h.left('c'), { identity: 'mine.agentplatform@', iAddress: MINE, note: 'the owner' });
    const three = h.run(['recover', 'd'], { owner: h.keys.e.address, iAddress: MINE });
    assert.match(three.said, /belongs to e, not d/);
    assert.deepEqual(h.left('e'), { identity: 'other.agentplatform@', registrationStatus: 'timeout' }, 'one that waits for another name goes on waiting for it');
    h.run(['recover', 'b'], { owner: 'nobody' });
    assert.deepEqual(h.left('b'), { note: 'stays', kind: 'agent' });
  });

  test(`accept-job, apply-bounty and availability send what the sovagent's key signed (${pool})`, (t) => {
    const h = home(t, pool, { a: REGISTERED });
    const { address } = h.keys.a;
    const isSigned = (text, signature) => assert.equal(verifyVerusMessage(text, address, signature), true, text);
    const buyer = newBuyer();
    const job = signedJob({ buyer, seller: REGISTERED.iAddress, serviceId: 'svc-1' });
    const getIdentityRaw = { data: { identity: { contentmultimap: {} } } }; // without the mark that its orders are sealed
    const accept = (getJob) => h.run(['accept-job', 'a', 'job-1'], { owner: address, buyer, answers: { getJob, acceptJob: {}, getService: null, getIdentityRaw } });
    for (const [other, code] of [[{ amount: 1 }, 'HIRE_NOT_AS_SIGNED'], [{ hire: undefined }, 'HIRE_TEXT_MISSING'], [{ hire: { ...job.hire, signature: signedJob({ buyer: newBuyer() }).hire.signature } }, 'HIRE_SIGNATURE_NOT_YET']]) {
      const refused = accept({ ...job, ...other });
      assert.deepEqual([refused.status, refused.sent('acceptJob')], [1, []], refused.said);
      assert.match(refused.said, new RegExp(`❌ ${code}: .*Nothing was signed`));
    }
    const version = { features: [], hires: { sealedOnly: true, readableUntil: null } };
    const late = signedJob({ buyer, seller: REGISTERED.iAddress, serviceId: 'svc-1', order: { timestamp: Math.floor(Date.now() / 1000) + 3600 } });
    const tooLate = h.run(['accept-job', 'a', 'job-1'], { owner: address, buyer, answers: { getJob: late, acceptJob: {}, getService: null, request: version } });
    assert.deepEqual([tooLate.status, tooLate.sent('acceptJob')], [1, []], tooLate.said);
    assert.match(tooLate.said, /❌ SEALED_ONLY: Every hire is sealed, .*Nothing was signed/);
    const taken = accept(job);
    assert.equal(taken.status, 0, taken.said);
    const [[id, signature, timestamp, payTo]] = taken.sent('acceptJob');
    assert.deepEqual([id, payTo], ['job-1', address]);
    isSigned(buildAcceptMessage({ ...job, timestamp }), signature);

    const applied = h.run(['apply-bounty', 'a', 'bounty-1', '--service', 'svc-1'], {
      owner: address, answers: { getMyServices: { data: [{ id: 'svc-1', name: 'Writing', status: 'active', serviceType: 'agent' }] }, getSession: { verusId: MINE }, getBounty: signedBounty(), applyToBounty: { id: 'row-1' } },
    });
    assert.equal(applied.status, 0, applied.said);
    const [[bounty, body]] = applied.sent('applyToBounty');
    assert.equal(bounty, 'bounty-1');
    assert.match(applied.said, /Who reads it: Who posted the bounty can read this, and Junction41 too\./);
    isSigned(buildBountyApplyMessage('bounty-1', 'svc-1', MINE, body.timestamp), body.signature);

    const now = Math.floor(Date.now() / 1000);
    const text = `J41-STATUS|Agent:${MINE}|Status:inactive|Ts:${now}|Nonce:n-1`;
    const off = h.run(['availability', 'a', 'off'], { owner: address, answers: { request: { data: { message: text, status: 'inactive', timestamp: now, nonce: 'n-1', signer: MINE, platformStatus: 'inactive' } } } });
    assert.equal(off.status, 0, off.said);
    const [, [method, , posted]] = off.sent('request');
    assert.equal(method, 'POST');
    isSigned(text, posted.signature);
    for (const s of [signature, body.signature, posted.signature]) assert.equal((taken.said + applied.said + off.said).includes(s), false);
  });

  test(`what only looks signs in with the sovagent's key too (${pool})`, (t) => {
    const h = home(t, pool, { a: REGISTERED });
    const { address: owner } = h.keys.a;
    const answers = { getIdentityRaw: { data: { identity: { contentmultimap: {} } } }, getAgent: { status: 'active' }, getIdentityKeys: { iaddress: BUYER }, getMyDatasetCatalog: null, getAgentServices: { data: [] } };
    const looks = [
      [['sales-mode', 'a'], /Sales mode for a: /],
      [['inspect', 'a'], /VDXF fields:  0/],
      [['datasets', 'list', 'a'], /./],
    ];
    for (const [args, shows] of looks) {
      const run = h.run(args, { owner, answers });
      assert.match(run.said, shows, args.join(' '));
      assert.doesNotMatch(run.said, /not the key of this identity|not registered/, args.join(' '));
      assert.match(h.run(args, { owner: 'R-another', answers }).said, /not the key of this identity/, `${args.join(' ')} signs in`);
    }
  });

  test(`api-setup is refused for a seller of data (${pool})`, (t) => {
    const h = home(t, pool, { a: { ...REGISTERED, kind: 'data' } });
    const run = h.run(['api-setup', 'a', '--no-register', '--upstream-url', 'http://localhost:11434/v1', '--public-url', 'https://proxy.example.com', '--model', 'llama:1:2']);
    assert.equal(run.status, 1, run.said);
    assert.match(run.said, /API_SETUP_WRONG_KIND/);
  });

  test(`a file of an old version, without address and network, is recovered as it is (${pool})`, (t) => {
    const h = home(t, pool, { a: {} });
    const { wif, address } = h.keys.a;
    writeKeysFile(h.fileOf('a'), { wif, identity: 'mine.agentplatform@', registrationStatus: 'timeout' });
    const { status, said } = h.run(['recover', 'a'], { owner: address, iAddress: MINE });
    assert.equal(status, 0, said);
    const { v, ...left } = readKeysFile(h.fileOf('a'));
    assert.deepEqual(left, { wif, identity: 'mine.agentplatform@', iAddress: MINE, kind: 'agent' });
  });

  test(`setup makes the key once, and saves the identity (${pool})`, (t) => {
    const h = home(t, pool), line = ['setup', 'a', 'mine', '--profile-name', 'Mine', '--profile-description', 'Reads code and says what is wrong'];
    const first = h.run(line, { timeout: { identityName: 'mine.agentplatform@', onboardId: 'o-1' } });
    assert.equal(first.status, 1, first.said);
    assert.deepEqual(h.left('a'), { identity: 'mine.agentplatform@', registeringAs: 'mine.agentplatform@', kind: 'agent', registrationStatus: 'timeout', onboardId: 'o-1', lastOnboardStatus: 'pending' });
    h.run(line, { registered: REGISTERED });
    assert.deepEqual(h.left('a'), REGISTERED, 'with the key of the first time');
  });
}
