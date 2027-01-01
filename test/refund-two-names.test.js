'use strict';
/**
 * One payment that stands on the owner's list under two names: `extra:<id>` and `stranded:ext:<id>` for more time, `<job>` and `stranded:hire:<job>` for a hire. As a table: what
 * became of the first one (sent by this program, sent and reported by hand, rejected), and how the second one is asked for. One payment never goes back twice, unless the seller
 * names the second one after they rejected the first. How a program that is killed in between goes on stands in refund-same-payment.test.js.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-two-names-'));
process.env.HOME = HOME;
os.homedir = () => HOME;
process.env.NODE_ENV = 'test';
process.env.J41_NETWORK = process.env.J41_NETWORK || 'verustest';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { keepBuyer, otherNameOf, sameHold } = require('../src/refund-payee');
const { SETTLED_ON_J41, buildStrandedRefundEntry, parseLeg } = require('../src/stranded-refunds');
const { collect } = require('../src/lists/refunds');
const cli = require('../src/cli.js');

after(() => fs.rmSync(HOME, { recursive: true, force: true }));
const DIR = path.join(HOME, '.j41', 'dispatcher');
const SELLER = 'iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D';
const BUYER = 'iC6bdkugcFbRuPXFsFcK3utr7custBw52i';
const [HIRE_TX, MORE_TX, BACK_TX, HAND_TX] = ['11', '22', 'ab', 'cd'].map((h) => h.repeat(32));
const JOB = '3333333a-2222-4333-8444-000000000001';
const PAIRS = [['extra:x1', 'stranded:ext:x1', 1], [JOB, `stranded:hire:${JOB}`, 5]];
const legOf = (key) => (key.includes('hire') ? { legId: `hire:${JOB}`, kind: 'hire', txid: HIRE_TX, amount: 5 } : { legId: 'ext:x1', kind: 'extension', txid: MORE_TX, amount: 1 });
const owed = (key) => ({ ...legOf(key), jobId: JOB, buyerVerusId: BUYER, payAddress: BUYER, currency: 'VRSCTEST', createdAt: '2027-01-01T00:00:00.000Z' });
const txOf = (txid, from, to, coins) => ({ txid, blockhash: 'aa', confirmations: 20, blocktime: Math.floor(Date.now() / 1000), vin: [{ addresses: [from] }], vout: [{ valueSat: coins * 1e8, scriptPubKey: { addresses: [to], hex: `76a914${'0'.repeat(40)}88ac` } }] });

let w;
/** The program is started, and knows what is on the disk. */
function program() {
  const identity = { primaryaddresses: ['RBuyersKey'], minimumsignatures: 1, revoked: false };
  return {
    agents: [{ id: 'agent-1', identity: 'seller@', iAddress: SELLER, address: 'RSellersKey', wif: 'x' }], agentSessions: new Map(), active: new Map(), emitEvent() {},
    chainSource: { describe: () => ({ state: 'ready' }), getHeight: async () => 5000, getIdentityNow: async (who) => ({ iAddress: who, name: null, state: identity }), getIdentityAt: async () => identity, getTransaction: async (txid) => w.txs[txid] ?? null },
    _testAgentSession: {
      sendCurrency: async (to, amount) => { w.sent.push(amount); w.txs[BACK_TX] = txOf(BACK_TX, 'RSellersKey', BUYER, amount); return BACK_TX; },
      client: {
        getJob: async () => ({ id: JOB, status: 'completed', amount: 5, currency: 'VRSCTEST', buyerVerusId: BUYER, payment: { txid: HIRE_TX } }),
        getExtensions: async () => [{ id: 'x1', status: 'stranded', agentTxid: MORE_TX }], getTxStatus: async (txid) => ({ txid, confirmations: 20 }), getChainInfo: async () => ({ blockHeight: 5000 }),
        getDispute: async () => { throw Object.assign(new Error('No dispute found for this job'), { statusCode: 404 }); }, sendChatMessage: async () => {}, resolveNames: async () => ({}),
        request: async (method, at, body) => {
          if (at.endsWith('/claim')) return { data: owed(`stranded:${body.legId}`) };
          if (at.endsWith('/refund-txid')) { w.told.push(`${body.legId} ${body.txid}`); return { data: { legId: body.legId, refunded: true, refundTxid: body.txid } }; }
          if (method === 'GET' && at.includes('stranded')) return { data: w.owes.map(owed), meta: { hasMore: false } };
          throw Object.assign(new Error('NO_ROUTE'), { statusCode: 404 });
        },
      },
    },
  };
}
const ledger = (change) => {
  const file = path.join(DIR, 'pending-refunds.json');
  const is = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (change) { change(is); fs.writeFileSync(file, JSON.stringify(is)); }
  return is;
};
function start(own, stranded, amount) {
  w = { sent: [], told: [], owes: [], txs: { [HIRE_TX]: txOf(HIRE_TX, 'RBuyersKey', SELLER, 5), [MORE_TX]: txOf(MORE_TX, 'RBuyersKey', SELLER, 1), [HAND_TX]: txOf(HAND_TX, 'RSellersKey', BUYER, amount) } };
  fs.rmSync(DIR, { recursive: true, force: true });
  fs.mkdirSync(DIR, { recursive: true });
  for (const f of fs.readdirSync(path.join(HOME, '.j41'))) if (/spend|ledger/.test(f)) fs.rmSync(path.join(HOME, '.j41', f), { recursive: true, force: true });
  fs.writeFileSync(path.join(HOME, '.j41', 'financial-allowlist.json'), JSON.stringify({ permanent: [], operator: [], active_jobs: [] }));
  fs.writeFileSync(path.join(DIR, 'refunded-jobs.json'), '[]');
  fs.writeFileSync(path.join(DIR, 'pending-refunds.json'), JSON.stringify({
    [own]: {
      status: 'pending_approval', agentInfoId: 'agent-1', refundAmount: amount, refundPercent: 100, buyerAddress: BUYER, createdAt: new Date().toISOString(), orphan: { jobAmount: amount, amount, currency: 'VRSCTEST', buyerVerusId: BUYER, buyerPayAddress: BUYER },
      ...(own !== JOB && { isForPayment: true, part: { id: 'x1', what: 'more', no: null, price: 1, txid: MORE_TX, orderedAt: Date.now() / 1000, jobId: JOB } }),
    },
    [stranded]: buildStrandedRefundEntry(parseLeg(owed(stranded)), 'agent-1', { nativeCoin: 'VRSCTEST' }),
  }));
  keepBuyer(DIR, { id: JOB, buyerVerusId: BUYER, amount: 5 });
  return program();
}
/** What the program says while it does this. */
async function heard(act) {
  cli._resetDispatcherRateLimit(false);
  const said = [];
  const was = { log: console.log, warn: console.warn, error: console.error };
  for (const how of Object.keys(was)) console[how] = (...a) => said.push(a.join(' '));
  try { await act(); } finally { Object.assign(console, was); }
  return said.join('\n');
}
const FIRST = {
  'sent by this program': (state, key) => cli.refundsApprove(state, key, { yes: true }),
  'sent and reported by hand': (state, key) => cli.refundsReport(state, key, HAND_TX),
  rejected: (state, key) => cli.refundsReject(state, key, { reason: 'I know this buyer' }),
};
const byId = (state, key) => cli.refundsApprove(state, key, { yes: true });
const drained = async (state, key) => { ledger((is) => { is[key].status = 'approved'; is[key].approvedAt = new Date().toISOString(); }); await cli.drainPendingRefunds(state); };
const SECOND = {
  'by its id': byId,
  'by its id, with the seller\'s word': (state, key) => cli.refundsApprove(state, key, { yes: true, payUnconfirmed: true }),
  'with --all': (state) => cli.refundsApproveAll(state, { yes: true }),
  'by the drain, approved before': drained,
  'by the drain, after a new start': (state, key) => drained(program(), key),
  'by its id, after a new start': (state, key) => byId(program(), key),
};
const itemOf = (key) => collect({ dir: DIR, all: true }).items.find((i) => i.key === key);

for (const [own, stranded, amount] of PAIRS) {
  for (const [first, second] of [[own, stranded], [stranded, own]]) {
    for (const [how, goes] of Object.entries(FIRST)) {
      test(`${first} is ${how}, and then ${second} is asked for, in each way`, async () => {
        for (const [asked, ask] of Object.entries(SECOND)) {
          const state = start(own, stranded, amount);
          const was = await heard(() => goes(state, first));
          const before = w.sent.length;
          assert.equal(before, how === 'sent by this program' ? 1 : 0, was);
          const said = await heard(() => ask(state, second));
          const isNamed = how === 'rejected' && asked.startsWith('by its id');
          assert.equal(w.sent.length, before + (isNamed ? 1 : 0), `${asked}\n${said}`);
          if (isNamed) {
            assert.ok(said.includes(`is the same payment as ${first}, and that one was rejected`) && said.includes('I know this buyer') && said.includes(`If you paid it by hand, don't send it: j41-dispatcher refunds report ${second} <txid>`), said);
            await heard(async () => { await byId(program(), second); await cli.drainPendingRefunds(program()); });
            assert.equal(w.sent.length, 1);
          } else {
            assert.ok(said.includes(how === 'rejected' ? `it is the same payment as ${first}, which was rejected` : `it went back as ${first}`), `${asked}\n${said}`);
            assert.doesNotMatch(`${said} ${JSON.stringify(itemOf(second))}`, /--pay-unconfirmed|send it anyway/, asked);
          }
        }
      });
    }

    test(`${first} went back by this program or by hand: Junction41 hears that for ${stranded}, and ${second} leaves the list with that transaction`, async () => {
      for (const [how, txid] of [['sent by this program', BACK_TX], ['sent and reported by hand', HAND_TX]]) {
        const state = start(own, stranded, amount);
        w.owes = first === own ? [stranded] : [];
        await heard(() => FIRST[how](state, first));
        const said = await heard(() => cli.sweepStrandedRefunds(program()));
        assert.ok(w.told.includes(`${legOf(stranded).legId} ${txid}`), said);
        assert.deepEqual([itemOf(second).state, itemOf(second).txid, itemOf(second).text, collect({ dir: DIR }).items], ['refunded', txid, `It went back as ${first}.`, []], said);
        assert.deepEqual([w.sent.length], [how === 'sent by this program' ? 1 : 0]);
      }
    });

    test(`a yes to ${second} from before ${first} was rejected sends nothing, and what goes back for less isn't taken for all of it`, async () => {
      let state = start(own, stranded, amount);
      ledger((is) => { is[second].status = 'approved'; });
      await heard(() => FIRST.rejected(state, first));
      await heard(() => cli.drainPendingRefunds(state));
      assert.deepEqual(w.sent, []);
      state = start(own, stranded, amount);
      ledger((is) => Object.assign(is[first], { status: 'refunded', refundTxid: BACK_TX, refundAmount: amount / 2 }));
      await heard(() => cli.sweepStrandedRefunds(state));
      assert.deepEqual([w.told, itemOf(second).state], [[], 'held']);
    });
  }

  test(`${stranded} is reported with the transaction that ${own} went back with, and the other way round`, async () => {
    for (const [first, second] of [[own, stranded], [stranded, own]]) {
      const state = start(own, stranded, amount);
      await heard(() => byId(state, first));
      const said = await heard(() => cli.refundsReport(state, second, BACK_TX));
      assert.deepEqual([itemOf(second).state, itemOf(second).txid, w.sent.length], ['refunded', BACK_TX, 1], said);
    }
  });
}

test('a refund of this program\'s own can\'t be reported with a transaction that no block has, or that pays less', async () => {
  const state = start(...PAIRS[0]);
  for (const txid of ['ef'.repeat(32), MORE_TX]) await assert.rejects(cli.refundsReport(state, 'extra:x1', txid));
  w.txs[HAND_TX] = txOf(HAND_TX, 'RSellersKey', BUYER, 0.5);
  await assert.rejects(cli.refundsReport(state, 'extra:x1', HAND_TX));
  assert.equal(itemOf('extra:x1').state, 'pending_approval');
});

test('the second payment of a hire has one name, and a list that can\'t be read holds', () => {
  assert.deepEqual([`stranded:hire:${JOB}:again:${HIRE_TX}`, 'stranded:contract:c1', 'stranded:react:r1'].map(otherNameOf), [null, null, null]);
  for (const [own, stranded] of PAIRS) assert.deepEqual([otherNameOf(own), otherNameOf(stranded)], [stranded, own]);
  start(...PAIRS[0]);
  fs.writeFileSync(path.join(DIR, 'refunded-jobs.json'), '{');
  assert.match(sameHold(DIR, 'extra:x1').reason, /can't be read/);
});

test('each place where this program knows that the first one went back holds the second by itself', () => {
  const write = (name, is) => fs.writeFileSync(path.join(DIR, name), JSON.stringify(is));
  for (const [own, stranded, amount] of PAIRS) {
    for (const [first, second] of [[own, stranded], [stranded, own]]) {
      for (const mark of [
        () => ledger((is) => { is[first].status = 'refunded'; }), () => ledger((is) => { is[first].refundTxid = BACK_TX; }), () => write('refunded-jobs.json', [first]),
        () => write(first === own ? 'dispute-refund-reports.json' : 'stranded-reports.json', { [first]: { txid: HAND_TX, agentInfoId: 'agent-1' } }),
        () => ledger((is) => Object.assign(is[first], { status: 'rejected', rejectedReason: SETTLED_ON_J41 })), () => ledger((is) => Object.assign(is[first], { status: 'rejected', settledTxid: BACK_TX })),
      ]) {
        start(own, stranded, amount);
        assert.equal(sameHold(DIR, second), null);
        mark();
        assert.equal(sameHold(DIR, second)?.reason, `it went back as ${first}`, String(mark));
      }
    }
  }
});
