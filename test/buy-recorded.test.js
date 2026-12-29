'use strict';
/**
 * `hire`, `pay` and `artifacts` say what they always said: every answer, for a person and for a program, with its exit code, and what was
 * ordered, paid and reported for it: each order as it was sent and signed, and each payment with whom it pays how much. The answers in
 * fixtures/buy-recorded.json were taken before the three moved into src/buy/. A change that is wanted: J41_RECORD=1 writes the file anew, and
 * its diff shows what people and programs will read from now on. What is signed and paid for a seller whom nobody runs changes with none.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { generateKeypair } = require('@junction41/sovagent-sdk/dist/identity/keypair.js');
const { verifyMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');
const { buildJobRequestMessage } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const utxolib = require('../src/verus-utxo-lib');
const { scene, lies, pays, JOB, SELLER, THIEF, BUYER } = require('./helpers/pay-scene');

const FILE = path.join(__dirname, 'fixtures', 'buy-recorded.json');
const RECORDS = process.env.J41_RECORD === '1';
const known = RECORDS ? {} : JSON.parse(fs.readFileSync(FILE, 'utf8'));

const HIRE = ['hire', 'agent-1', SELLER, '--service', 'svc-1', '--amount', '2'];
const PAY = ['pay', 'agent-1', JOB];
const on = (...answers) => (s) => { s.answers = (q) => answers.some(([at, status, body]) => (q.at === at ? (q.send(status, body), true) : false)); };
const job = (more) => (s) => { s.job = { ...s.job, ...more, payment: { ...s.job.payment, ...more.payment } }; };
const both = (...fns) => (...a) => fns.forEach((f) => f(...a));
const warned = (s) => { s.warned = { [SELLER]: [{ kind: 'stopped', times: 1, last: '2026-12-20', text: 'Owes 1 buyer a refund since 20 December' }] }; };
const notSaid = (s) => { s.warned = null; };
const inHome = (name, text) => (_s, home) => { fs.mkdirSync(path.dirname(path.join(home, '.j41/dispatcher', name)), { recursive: true }); fs.writeFileSync(path.join(home, '.j41/dispatcher', name), text); };
const WORKS = (s) => { s.seller = { kind: 'agent' }; s.service = { serviceType: 'agent' }; };
const stamp = inHome('agents/agent-1/wallet-pending.json', JSON.stringify({ txid: 'ee'.repeat(32), at: Date.now(), kind: 'hire-pay', amount: 5 }));

const WORK = Buffer.from('the work');
const sha = (b) => createHash('sha256').update(b).digest('hex');
const delivered = (hash = sha(WORK), message = 'Here it is.') => (s) => {
  Object.assign(s.job, { status: 'delivered', delivery: { hash, message } });
  s.answers = ({ at, send, req }) => {
    if (at === `GET /v1/jobs/${JOB}/files`) { send(200, { data: [{ id: 'f1', filename: 'work.txt', checksum: sha(WORK) }] }); return true; }
    if (at !== `GET /v1/jobs/${JOB}/files/f1`) return false;
    req.socket.end(`HTTP/1.1 200 OK\r\nContent-Disposition: attachment; filename="work.txt"\r\nX-File-Checksum: ${sha(WORK)}\r\nContent-Length: ${WORK.length}\r\nConnection: close\r\n\r\n${WORK}`);
    return true;
  };
};

/** name: [arguments, what is different, what is typed (a program types nothing), what else `scene` and `run` get] */
const PATHS = {
  'hire: no job is paid, for a program': [HIRE],
  'hire: no job is paid, for a person who says yes': [HIRE, null, 'y\n'],
  'hire: a person says no': [[...HIRE, '--pay'], null, 'n\n'],
  'hire: nobody is there to be asked': [[...HIRE, '--pay'], null, ''],
  'hire: --json without --yes': [[...HIRE, '--json'], null, ''],
  'hire: paid, for a program': [[...HIRE, '--pay']],
  'hire: paid, for a person who says yes': [[...HIRE, '--pay'], null, 'y\n'],
  'hire: paid, with --yes and no --json': [[...HIRE, '--pay', '--yes'], null, ''],
  'hire: something is noted about the seller, for a person who says yes': [[...HIRE, '--pay'], warned, 'y\n'],
  'hire: something is noted about the seller, for a program': [[...HIRE, '--pay'], warned],
  'hire: Junction41 doesn\'t say whether anything is noted, for a person who says yes': [[...HIRE, '--pay'], notSaid, 'y\n'],
  'hire: Junction41 doesn\'t say whether anything is noted, for a program': [[...HIRE, '--pay'], notSaid],
  'hire: paid, and waited for': [[...HIRE, '--pay', '--wait'], (s) => { s.known = true; }],
  'hire: an amount that is none': [['hire', 'agent-1', SELLER, '--service', 'svc-1', '--amount', '-1']],
  'hire: no amount': [['hire', 'agent-1', SELLER, '--service', 'svc-1']],
  'hire: another amount than the listing asks': [[...HIRE.slice(0, -1), '1']],
  'hire: a buyer that isn\'t here': [['hire', 'agent-9', SELLER, '--service', 'svc-1', '--amount', '2']],
  'hire: a buyer that isn\'t registered': [HIRE, (_s, home) => { const f = path.join(home, '.j41/dispatcher/agents/agent-1/keys.json'); const k = JSON.parse(fs.readFileSync(f, 'utf8')); delete k.identity; fs.writeFileSync(f, JSON.stringify(k)); }],
  'hire: no listing named': [['hire', 'agent-1', SELLER, '--amount', '2']],
  'hire: a text and a file with one': [[...HIRE, '--description', 'a', '--description-file', 'b']],
  'hire: a file with a text that isn\'t there': [[...HIRE, '--description-file', '/none/such']],
  'hire: Junction41 names another seller': [HIRE, (s) => { s.sellers[THIEF] = s.payTo; s.listedAs = THIEF; }],
  'hire: the seller is revoked': [[...HIRE, '--pay'], (s) => { s.revoked = SELLER; }],
  'hire: the seller is revoked, and nothing is to be paid now': [HIRE, (s) => { s.revoked = SELLER; }],
  'hire: the node is away, to be paid': [[...HIRE, '--pay'], (s) => { s.chainIsDown = true; }],
  'hire: the node is away, not to be paid': [HIRE, (s) => { s.chainIsDown = true; }, 'y\n'],
  // One that is far behind says nothing about who is paid. An order goes out all the same, and its payment waits for the node.
  'hire: the node is behind, and still is at `pay`, and then isn\'t': [HIRE, (s) => { s.chainHeight = 900; }, 'y\n', { noted: null, again: [PAY, { change: (s) => { s.chainHeight = null; }, args: PAY }] }],
  'hire: the node is behind, and away at `pay`, and then isn\'t; the seller is paid at their identity': [HIRE, both((s) => { s.chainHeight = 900; }, job({ payment: { address: SELLER } })), 'y\n', { noted: null, again: [{ change: (s) => { s.chainIsDown = true; }, args: PAY }, { change: (s) => { Object.assign(s, { chainIsDown: false, chainHeight: null }); }, args: PAY }] }],
  'hire: Junction41 says that somebody runs a seller whom nobody runs': [[...HIRE, '--pay'], (s) => { s.service = { runBy: { host: THIEF, owner: THIEF } }; }],
  'hire: a currency that the listing doesn\'t take': [[...HIRE, '--currency', 'Bridge.vETH']],
  'hire: a number that is none': [[...HIRE, '--request-id', 'a b']],
  'hire: --out without data': [[...HIRE, '--pay', '--out', '/tmp/x']],
  'hire: --sovguard for data': [[...HIRE, '--sovguard', '--whole']],
  // The scene sells a model. The work of a sovagent is only hired sealed, whatever an old file says, and this seller takes no such hires.
  'hire: work, of a seller without sealed hires': [HIRE, WORKS],
  'hire: Junction41 calls work a model': [HIRE, (s) => { s.onChain = { name: 'Chat', serviceType: 'agent', price: 2, currency: 'VRSCTEST' }; }],
  'hire: the chain has no such listing': [HIRE, (s) => { s.onChain = { name: 'Another', serviceType: 'api-endpoint', price: 2, currency: 'VRSCTEST' }; }],
  'hire: work, with the setting of before': [HIRE, both(WORKS, inHome('config.toml', '[seal]\nonly = false\n'))],
  'hire: work, with --sovguard': [[...HIRE, '--sovguard'], WORKS],
  'hire: the wallet waits for another payment': [[...HIRE, '--pay'], stamp],
  'hire: the same, by force': [[...HIRE, '--pay', '--force'], stamp],
  'hire: above the limits, for a program': [[...HIRE.slice(0, -1), '2000', '--pay'], (s) => { s.service = { price: 2000 }; job({ amount: 2000, payment: { feeAmount: 100 } })(s); }],
  'hire: sending is switched off': [[...HIRE, '--pay'], inHome('financial-suspended', new Date().toISOString())],
  'hire: Junction41 names somebody else\'s address': [[...HIRE, '--pay'], (s) => { lies(s); }],
  'hire: a fee that is too high': [[...HIRE, '--pay'], job({ payment: { feeAmount: 50 } })],
  'hire: the order is refused': [[...HIRE, '--pay'], on(['POST /v1/jobs', 409, { error: { code: 'SELLER_AWAY', message: 'This seller takes no hires now' } }])],
  'hire: Junction41 is broken before the order': [HIRE, on(['GET /v1/services/svc-1', 502, {}])],
  'hire: the wallet is empty': [[...HIRE, '--pay'], (s) => { s.coins = []; }],
  'hire: the payment is refused by the network': [[...HIRE, '--pay'], (s) => { s.onBroadcast = 'refused'; }],
  'hire: nobody knows whether the payment went out': [[...HIRE, '--pay'], (s) => { s.onBroadcast = 'lost'; }],
  'hire: with a number, then again, then another order with it': [[...HIRE, '--request-id', 'r-1', '--pay'], on(['GET /v1/me/jobs', 200, { data: [], meta: {} }]), null, { again: [null, [...HIRE.slice(0, -1), '3', '--request-id', 'r-1']] }],

  'pay: for a program': [PAY],
  'pay: for a person who says yes': [PAY, null, 'y\n'],
  'pay: something is noted about the seller, for a person who says yes': [PAY, warned, 'y\n'],
  'pay: something is noted about the seller, for a program': [PAY, warned],
  'pay: Junction41 doesn\'t say whether anything is noted, for a person who says yes': [PAY, notSaid, 'y\n'],
  'pay: Junction41 doesn\'t say whether anything is noted, for a program': [PAY, notSaid],
  'pay: a person says no': [PAY, null, 'n\n'],
  'pay: --yes without --json, and waited for': [[...PAY, '--yes', '--wait'], (s) => { s.known = true; }, ''],
  'pay: --json without --yes': [[...PAY, '--json'], null, ''],
  'pay: a transaction id that is none': [[...PAY, '--txid', 'x']],
  'pay: a job of somebody else': [PAY, job({ buyerVerusId: THIEF })],
  'pay: a buyer that isn\'t here': [['pay', 'agent-9', JOB]],
  'pay: it is paid already': [PAY, job({ payment: { txid: 'aa'.repeat(32), verified: true } })],
  'pay: Junction41 has another payment': [PAY, job({ payment: { txid: 'aa'.repeat(32) } })],
  'pay: the job was cancelled': [PAY, job({ status: 'cancelled' })],
  'pay: only the fee is paid': [PAY, job({ payment: { platformFeeTxid: 'aa'.repeat(32) } })],
  'pay: ordered on the website, no seller named': [PAY, null, null, { noted: null }],
  'pay: ordered on the website, seller and price named': [[...PAY, '--seller', SELLER, '--amount', '2'], null, null, { noted: null }],
  'pay: ordered on the website, by a person': [PAY, null, 'y\n', { noted: null }],
  'pay: Junction41 names somebody else\'s address': [PAY, (s) => { lies(s); }],
  'pay: Junction41 names another seller': [PAY, (s) => { lies(s, { asSeller: true }); }],
  'pay: Junction41 says that somebody runs a seller whom nobody runs': [PAY, job({ runBy: { host: THIEF, owner: THIEF } })],
  'pay: the wallet waits for another payment': [PAY, stamp],
  'pay: sending is switched off': [PAY, inHome('financial-suspended', new Date().toISOString())],
  'pay: Junction41 doesn\'t answer': [PAY, (s) => { s.jobFails = true; }],
  'pay: nobody knows whether it went out, and then it did': [PAY, (s) => { s.onBroadcast = 'lost'; }, null, { again: [(s) => { s.onBroadcast = null; s.known = true; }] }],
  'pay: twice': [PAY, null, null, { again: [null, null] }],
  'pay: a transaction that was found': [[...PAY, '--txid', 'ab'.repeat(32)], (s) => { s.known = true; }],
  'pay: a transaction that nobody knows': [[...PAY, '--txid', 'ab'.repeat(32)]],

  'artifacts: written, for a program': [['artifacts', 'agent-1', JOB, '--out', 'OUT'], delivered()],
  'artifacts: written, for a person': [['artifacts', 'agent-1', JOB, '--out', 'OUT'], delivered(), ''],
  'artifacts: --json without --yes': [['artifacts', 'agent-1', JOB, '--out', 'OUT', '--json'], delivered(), ''],
  'artifacts: not delivered yet': [['artifacts', 'agent-1', JOB, '--out', 'OUT']],
  'artifacts: it is reworked': [['artifacts', 'agent-1', JOB, '--out', 'OUT'], job({ status: 'rework' })],
  'artifacts: a job of somebody else': [['artifacts', 'agent-1', JOB, '--out', 'OUT'], both(delivered(), job({ buyerVerusId: THIEF }))],
  'artifacts: Junction41 doesn\'t answer': [['artifacts', 'agent-1', JOB, '--out', 'OUT'], (s) => { s.jobFails = true; }],
  'artifacts: other bytes than were signed': [['artifacts', 'agent-1', JOB, '--out', 'OUT'], both(delivered(), (s) => { s.job.delivery.hash = sha(WORK); s.job.delivery.hash = 'ab'.repeat(32); s.answers = ((before) => (q) => (q.at.endsWith('/files') ? (q.send(200, { data: [{ id: 'f1', filename: 'work.txt', checksum: 'ab'.repeat(32) }] }), true) : before(q)))(s.answers); })],
  'artifacts: nothing in it': [['artifacts', 'agent-1', JOB, '--out', 'OUT'], (s) => { delivered()(s); s.job.delivery = {}; }],
  'artifacts: the list doesn\'t come': [['artifacts', 'agent-1', JOB, '--out', 'OUT'], both((s) => { s.job.status = 'delivered'; s.job.delivery = { message: 'x' }; }, on([`GET /v1/jobs/${JOB}/files`, 500, {}]))],
  'artifacts: a rented computer': [['artifacts', 'agent-1', JOB, '--out', 'OUT'], (s) => { s.job.status = 'delivered'; s.job.serviceType = 'gpu-rental'; }],
  'artifacts: an order of data': [['artifacts', 'agent-1', JOB, '--out', 'OUT'], (s) => { s.job.status = 'delivered'; s.job.serviceType = 'dataset'; s.job.sale = { stage: 'released' }; }],
};

/** Without what is new in every run: addresses, transactions, folders, ports and times. */
function plain(text, { s, home, url, names }) {
  let out = String(text ?? '').split(home).join('<home>').split(url).join('<url>');
  for (const [address, name] of names) out = out.split(address).join(name);
  const ids = [];
  return out.replace(/[0-9a-f]{64}|[0-9a-f]{16}…/g, (id) => {
    if (/^(..)\1+…?$/.test(id)) return id;
    const full = [...s.network].find((x) => x.startsWith(id.replace('…', ''))) || id;
    if (!ids.includes(full)) ids.push(full);
    return `<tx${ids.indexOf(full) + 1}>${id.endsWith('…') ? '…' : ''}`;
  }).replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, (id) => (id === JOB ? id : '<number>')).replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>').replace(/^\(node:\d+\) .*Warning: .*\n|^\(Use `node .*\n/gm, ''); // Node's own
}

/** The order as it was sent, and the text that its buyer signed: the one that these very fields make. */
function orderOf(body, me) {
  const { timestamp, signature, ...rest } = body;
  const signed = buildJobRequestMessage(body);
  assert.ok(verifyMessage(signed, me.address, signature), 'signed by the buyer');
  return { ...rest, signed: signed.replace(String(timestamp), '<time>') };
}
/** Whom a payment pays how much, in the order of its outputs. */
const outputsOf = (rawhex, addresses) => utxolib.Transaction.fromHex(rawhex, utxolib.networks.verustest).outs.map(({ script, value }) => ({ to: addresses.find((a) => pays(script.toString('hex'), a)) ?? script.toString('hex'), sats: value }));

test('hire, pay and artifacts answer as they were recorded', { concurrency: 4 }, async (t) => {
  await Promise.all(Object.entries(PATHS).map(([name, [args, change, typed = null, more = {}]]) => t.test(name, async (tt) => {
    const { again = [], noted } = more;
    const me = generateKeypair('verustest');
    const x = await scene(tt, { me, warned: {}, ...(noted === null ? { noted } : {}) });
    const { s, home, run } = x;
    const names = [[s.payTo, '<seller>'], [s.job.payment.platformFeeAddress, '<fee>'], [s.address, '<me>'], [BUYER, '<buyer>']];
    if (change) change(s, home);
    if (s.payTo !== names[0][0]) names.push([s.payTo, '<thief>']);
    const got = [];
    const once = async (words) => {
      const { status, stdout, stderr, out } = await run(words.map((a) => (a === 'OUT' ? path.join(home, 'out') : a)), { typed });
      const see = { s, home, url: x.url, names };
      got.push({ status, ...(out ? { out: JSON.parse(plain(JSON.stringify(out), see)) } : { stdout: plain(stdout, see).split('\n') }), stderr: plain(stderr, see).split('\n').filter(Boolean),
        ordered: JSON.parse(plain(JSON.stringify(s.ordered.map((body) => orderOf(body, me))), see)), paid: JSON.parse(plain(JSON.stringify([...new Set(s.broadcasts)].map((hex) => outputsOf(hex, [...names.map(([a]) => a).filter((a) => a !== BUYER), SELLER, THIEF]))), see)), reported: s.reported.length });
    };
    await once(args);
    for (const next of again) { // a change, other arguments, or both
      const { change: another = typeof next === 'function' ? next : null, args: words = Array.isArray(next) ? next : args } = next ?? {};
      another?.(s);
      await once(words);
    }
    if (RECORDS) known[name] = got; else assert.deepEqual(got, known[name]);
  })));
  if (RECORDS) fs.writeFileSync(FILE, `${JSON.stringify(Object.fromEntries(Object.keys(PATHS).map((name) => [name, known[name]])), null, 1)}\n`);
});
