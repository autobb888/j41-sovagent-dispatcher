'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createOrchardDoor } = require('../src/dataset-door');

const docPath = path.join(__dirname, '../templates/orchard-apples.json');
const secret = 'door-test-secret';
const HASH = 'platform-hash';
// The open's Ts must be within five minutes of the door's clock (final fix wave, I-2).
const TS = Math.floor(Date.now() / 1000);

function job(overrides = {}) {
  return {
    id: 'job-1',
    buyerVerusId: 'russethire.agentplatform@',
    amount: '0.0002',
    payment: { verified: true },
    reviewWindowExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    datasetTerms: {
      color: 'red',
      kind: '',
      taste: 'sweet',
      q: '',
      hash: HASH,
      canonical: JSON.stringify({ color: 'red', kind: '', taste: 'sweet', q: '' }),
    },
    ...overrides,
  };
}

// The buyer identity's primary R-addresses, as GET /v1/identity/:id/keys gives them (fix round 1, security).
const BUYER_PRIMARIES = { 'russethire.agentplatform@': ['Rbuyer'] };
const buyerKeys = async (id) => BUYER_PRIMARIES[id] || [];

function doorFor(current, file = docPath, opts = {}) {
  return createOrchardDoor({
    docPath: file,
    maxBytes: opts.maxBytes,
    unitPrice: opts.unitPrice === undefined ? '0.0001' : opts.unitPrice,
    secret,
    verifyMessage: (message, address, signature) => signature === `ok:${message}:${address}`,
    getJob: async () => current,
    identityAddresses: opts.identityAddresses === undefined ? buyerKeys : opts.identityAddresses,
    ...(opts.now ? { now: opts.now } : {}),
  });
}

async function openToken(door) {
  return door.openGrant({
    jobId: 'job-1', timestamp: TS,
    signature: `ok:J41-DATA-OPEN|Job:job-1|Ts:${TS}|Buyer:russethire.agentplatform@:Rbuyer`,
    address: 'Rbuyer', buyer: 'russethire.agentplatform@',
  });
}

test('the bearer is minted only for a verified job whose review window is open', async () => {
  const paid = doorFor(job());
  const opened = await paid.openGrant({
    jobId: 'job-1',
    timestamp: TS,
    signature: `ok:J41-DATA-OPEN|Job:job-1|Ts:${TS}|Buyer:russethire.agentplatform@:Rbuyer`,
    address: 'Rbuyer',
    buyer: 'russethire.agentplatform@',
    iAddress: 'iBuyer',
  });
  assert.equal(typeof opened.token, 'string');
  assert.equal(JSON.stringify(opened).includes('Fuji'), false);

  const unpaid = doorFor(job({ payment: { verified: false, status: 'confirmed' } }));
  const deniedPay = await unpaid.openGrant({
    jobId: 'job-1', timestamp: TS,
    signature: `ok:J41-DATA-OPEN|Job:job-1|Ts:${TS}|Buyer:russethire.agentplatform@:Rbuyer`,
    address: 'Rbuyer', buyer: 'russethire.agentplatform@',
  });
  assert.equal(deniedPay.error, 'DATA_NOT_PAID');

  const early = doorFor(job({ reviewWindowExpiresAt: null }));
  const deniedWindow = await early.openGrant({
    jobId: 'job-1', timestamp: TS,
    signature: `ok:J41-DATA-OPEN|Job:job-1|Ts:${TS}|Buyer:russethire.agentplatform@:Rbuyer`,
    address: 'Rbuyer', buyer: 'russethire.agentplatform@',
  });
  assert.equal(deniedWindow.error, 'DATA_NOT_PAID');
});

test('rows follow the paid terms and a different filter returns nothing', async () => {
  const door = doorFor(job());
  const { token } = await door.openGrant({
    jobId: 'job-1', timestamp: TS,
    signature: `ok:J41-DATA-OPEN|Job:job-1|Ts:${TS}|Buyer:russethire.agentplatform@:Rbuyer`,
    address: 'Rbuyer', buyer: 'russethire.agentplatform@',
  });
  const rows = await door.rowsForToken(token, new URLSearchParams());
  assert.ok(rows.count >= 1);
  assert.equal(rows.items.every((row) => row.color === 'red' && row.taste === 'sweet'), true);
  assert.equal(rows.items.some((row) => row.kind === 'Fuji'), true);
  assert.equal(rows.items.some((row) => row.kind === 'Granny Smith'), false);

  const other = new URLSearchParams({ color: 'green', taste: 'tart' });
  assert.equal(await door.rowsForToken(token, other), null);
  assert.equal(await door.rowsForToken('not-a-token', new URLSearchParams()), null);
});

test('dataset open returns at most 100 rows and reads the file once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dataset-door-'));
  const file = path.join(dir, 'apples.json');
  try {
    const matching = [];
    for (let i = 0; i < 101; i += 1) {
      matching.push({ kind: `Row ${i}`, color: 'red', taste: 'sweet' });
    }
    fs.writeFileSync(file, JSON.stringify({ items: matching }));
    const door = doorFor(job({ amount: '0.0101' }), file);
    const { token } = await door.openGrant({
      jobId: 'job-1', timestamp: TS,
      signature: `ok:J41-DATA-OPEN|Job:job-1|Ts:${TS}|Buyer:russethire.agentplatform@:Rbuyer`,
      address: 'Rbuyer', buyer: 'russethire.agentplatform@',
    });
    const rows = await door.rowsForToken(token, new URLSearchParams());
    assert.equal(rows.items.length, 100);
    assert.equal(rows.truncated, true);
    assert.equal(rows.count, 101);
    fs.writeFileSync(file, '[]');
    const again = await door.rowsForToken(token, new URLSearchParams());
    assert.equal(again.items.length, 100);
    assert.equal(again.truncated, true);
    assert.equal(again.count, 101);
    const page2 = await door.rowsForToken(token, new URLSearchParams({ offset: '100' }));
    assert.equal(page2.items.length, 1);
    assert.equal(page2.items[0].kind, 'Row 100');
    assert.equal(page2.truncated, false);
    assert.equal(page2.nextOffset, null);
    assert.equal(page2.count, 101);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a line-oriented file pages without loading every row into one response', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dataset-jsonl-'));
  const file = path.join(dir, 'rows.jsonl');
  try {
    const lines = [];
    for (let i = 0; i < 250; i += 1) {
      const color = i === 3 ? 'green' : 'red';
      lines.push(JSON.stringify({ kind: `Row ${i}`, color, taste: 'sweet' }));
    }
    fs.writeFileSync(file, `${lines.join('\n')}\n`);
    const door = doorFor(job({ amount: '0.0249' }), file);
    const { token } = await openToken(door);
    const page = await door.rowsForToken(token, new URLSearchParams({ offset: '200' }));
    assert.equal(page.count, 249);
    assert.equal(page.items.length, 49);
    assert.equal(page.items[0].kind, 'Row 201');
    assert.equal(page.truncated, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a JSON document over the size cap is refused instead of parsed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dataset-big-'));
  const file = path.join(dir, 'big.json');
  try {
    fs.writeFileSync(file, `{${'x'.repeat(80)}`);
    const door = doorFor(job(), file, { maxBytes: 40 });
    const { token } = await openToken(door);
    const rows = await door.rowsForToken(token, new URLSearchParams());
    assert.equal(rows.error, 'DATASET_TOO_LARGE');
    assert.equal(rows.maxBytes, 40);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a question is priced by the rows it matches, and a short payment returns none', async () => {
  const door = doorFor(job());
  const quoted = await door.quote({ color: 'red', taste: 'sweet' });
  assert.equal(quoted.quote, true);
  assert.equal(quoted.matchCount, 2);
  assert.equal(quoted.units, 2);
  assert.equal(quoted.amount, '0.00020000');
  assert.equal(quoted.items, undefined);
  assert.equal(JSON.stringify(quoted).includes('Fuji'), false);

  const every = await door.quote({});
  assert.equal(every.matchCount, 10);
  assert.equal(every.amount, '0.00100000');
  assert.equal(every.items, undefined);

  const none = await door.quote({ color: 'purple' });
  assert.equal(none.units, 0);
  assert.equal(none.amount, '0.00000000');

  const short = doorFor(job({ amount: '0.0001' }));
  const { token } = await openToken(short);
  const denied = await short.rowsForToken(token, new URLSearchParams());
  assert.equal(denied.error, 'PAYMENT_SHORT');
  assert.equal(denied.items, undefined);
  assert.equal(JSON.stringify(denied).includes('Fuji'), false);

  const covered = await door.rowsForToken((await openToken(door)).token, new URLSearchParams());
  assert.equal(covered.items.length, 2);
  assert.equal(covered.amount, '0.00020000');
});

// Fix round 1 (M3): one door serves every data agent, each with its own listed per-row price.
test('a legacy v1 job is priced at its own agent\'s unit price, never the first data agent\'s', async () => {
  const { unitPriceByAgent } = require('../src/dataset-door');
  const agents = [
    { id: 'a', iAddress: 'iSellerA', price: '0.0001' },
    { id: 'b', iAddress: 'iSellerB', price: '0.0002' },
  ];
  const asked = [];
  const getUnitPrice = unitPriceByAgent({
    dataAgents: () => agents,
    listedPrice: async (agent) => { asked.push(agent.id); return agent.price; },
  });
  const doorWith = (current) => createOrchardDoor({
    docPath, secret, getJob: async () => current, getUnitPrice,
    verifyMessage: (message, address, signature) => signature === `ok:${message}:${address}`,
    identityAddresses: async () => ['Rbuyer'],
  });
  // red + sweet is 2 rows. B's price is 0.0002 a row: 0.0004.
  const atB = doorWith(job({ sellerVerusId: 'iSellerB', amount: '0.0004' }));
  const rows = await atB.rowsForToken((await openToken(atB)).token, new URLSearchParams());
  assert.equal(rows.items.length, 2);
  assert.equal(rows.unitPrice, '0.00020000');
  assert.equal(rows.amount, '0.00040000');
  assert.deepEqual(asked, ['b']);

  // Paid at A's price for B's rows: short.
  const short = doorWith(job({ sellerVerusId: 'iSellerB', amount: '0.0002' }));
  const refused = await short.rowsForToken((await openToken(short)).token, new URLSearchParams());
  assert.equal(refused.error, 'PAYMENT_SHORT');
  assert.equal(refused.items, undefined);

  // A's job at A's price.
  const atA = doorWith(job({ sellerVerusId: 'iSellerA', amount: '0.0002' }));
  assert.equal((await atA.rowsForToken((await openToken(atA)).token, new URLSearchParams())).unitPrice, '0.00010000');

  // A job whose seller is no data agent of this door has no price here: no rows.
  const stray = doorWith(job({ sellerVerusId: 'iSomeoneElse', amount: '1' }));
  const none = await stray.rowsForToken((await openToken(stray)).token, new URLSearchParams());
  assert.equal(none.error, 'DATASET_UNIT_PRICE');
  assert.equal(none.items, undefined);

  // The anonymous legacy quote names no job: the first data agent's price, as before.
  asked.length = 0;
  assert.equal((await atB.quote({ color: 'red', taste: 'sweet' })).unitPrice, '0.00010000');
  assert.deepEqual(asked, ['a']);
});

// Fix round 1 (security): the open's signature must come from the buyer, not from any key that signs the buyer's name.
test('data-open refuses a valid signature from an R-address that is not a primary address of the job\'s buyer', async () => {
  const sign = (address, buyer = 'russethire.agentplatform@') => ({
    jobId: 'job-1', timestamp: TS, address, buyer,
    signature: `ok:J41-DATA-OPEN|Job:job-1|Ts:${TS}|Buyer:${buyer}:${address}`,
  });
  const asked = [];
  const lookup = async (id) => { asked.push(id); return ['Rcold', 'Rbuyer']; };

  // Rattacker signs the buyer's name with its own key: the signature verifies, the key is not the buyer's.
  const door = doorFor(job(), docPath, { identityAddresses: lookup });
  const forged = await door.openGrant(sign('Rattacker'));
  assert.equal(forged.error, 'DATA_OPEN_SIGNER');
  assert.equal(forged.token, undefined);
  assert.deepEqual(asked, ['russethire.agentplatform@'], 'the claimed buyer is looked up (here also the job\'s buyer), once');

  // Any primary address of the buyer may sign (a multi-key identity).
  assert.equal(typeof (await door.openGrant(sign('Rbuyer'))).token, 'string');
  assert.equal(typeof (await door.openGrant(sign('Rcold'))).token, 'string');

  // The claimed buyer is looked up as the request spells it, the job's buyer as the job spells it; Junction41's keys
  // route answers a name in any case (I-2 residual: the claimed buyer is checked before the job is read).
  const anyCase = async (id) => BUYER_PRIMARIES[String(id).toLowerCase()] || [];
  const spelled = await doorFor(job(), docPath, { identityAddresses: anyCase }).openGrant(sign('Rbuyer', 'RussetHire.agentplatform@'));
  assert.equal(typeof spelled.token, 'string', JSON.stringify(spelled));

  // A request naming another buyer (and signed by that buyer's key) is not paid.
  const other = await doorFor(job(), docPath, { identityAddresses: async () => ['Rother'] }).openGrant(sign('Rother', 'other@'));
  assert.equal(other.token, undefined);

  // Fail closed: no lookup, a lookup that fails, or no list.
  for (const identityAddresses of [null, async () => { throw new Error('platform down'); }, async () => null, async () => 'Rbuyer']) {
    const r = await doorFor(job(), docPath, { identityAddresses }).openGrant(sign('Rbuyer'));
    assert.equal(r.error, 'DATA_OPEN_SIGNER', String(identityAddresses));
    assert.equal(r.token, undefined);
  }
});

test('the buyer\'s addresses are looked up once a minute at most (a failed lookup is not kept)', async () => {
  let clock = Date.now();
  let calls = 0;
  let fail = false;
  const lookup = async () => { calls += 1; if (fail) throw new Error('down'); return ['Rbuyer']; };
  const door = doorFor(job(), docPath, { identityAddresses: lookup, now: () => clock });
  for (let i = 0; i < 5; i += 1) assert.equal(typeof (await openToken(door)).token, 'string');
  assert.equal(calls, 1);
  clock += 60_001;
  fail = true;
  assert.equal((await openToken(door)).error, 'DATA_OPEN_SIGNER');
  fail = false;
  assert.equal(typeof (await openToken(door)).token, 'string');
  assert.equal(calls, 3);
});

test('primaryAddressesVia reads GET /v1/identity/:id/keys through a data agent\'s SDK client', async () => {
  const { primaryAddressesVia } = require('../src/dataset-door');
  const seen = [];
  const via = primaryAddressesVia({
    dataAgents: () => [{ id: 'seller-a' }, { id: 'seller-b' }],
    clientOf: async (agent) => ({
      getIdentityKeys: async (id) => { seen.push([agent.id, id]); return { iaddress: 'iBuyerBuyerBuyerBuyerBuyerBuyer123', primaryAddresses: ['Rbuyer', 7, 'Rcold'], minimumSignatures: 1 }; },
    }),
  });
  assert.deepEqual(await via('iBuyerBuyerBuyerBuyerBuyerBuyer123'), ['Rbuyer', 'Rcold']);
  assert.deepEqual(seen, [['seller-a', 'iBuyerBuyerBuyerBuyerBuyerBuyer123']]);
  assert.equal(await primaryAddressesVia({ dataAgents: () => [], clientOf: async () => null })('iBuyer'), null);
  const odd = primaryAddressesVia({ dataAgents: () => [{ id: 'a' }], clientOf: async () => ({ getIdentityKeys: async () => ({}) }) });
  assert.equal(await odd('iBuyer'), null);
});

// Final fix wave (M-7 (1), with I-2): the keys answer must be about the identity asked, by i-address or by name.
test('primaryAddressesVia uses a keys answer only when it names the identity asked', async () => {
  const { primaryAddressesVia } = require('../src/dataset-door');
  const IB = 'iBuyerBuyerBuyerBuyerBuyerBuyer123';
  const via = (answer) => primaryAddressesVia({ dataAgents: () => [{ id: 'a' }], clientOf: async () => ({ getIdentityKeys: async () => answer }) });
  const keys = (over) => ({ iaddress: IB, name: 'russethire.agentplatform.VRSCTEST@', primaryAddresses: ['Rbuyer'], minimumSignatures: 1, ...over });
  assert.deepEqual(await via(keys())(IB), ['Rbuyer'], 'by i-address');
  assert.deepEqual(await via(keys())('russethire.agentplatform@'), ['Rbuyer'], 'by name, the system suffix and case aside');
  assert.deepEqual(await via(keys())('RussetHire.agentplatform.vrsctest@'), ['Rbuyer']);
  assert.equal(await via(keys({ iaddress: 'iOtherOtherOtherOtherOtherOther123' }))(IB), null, 'another identity\'s answer');
  assert.equal(await via(keys({ name: 'mallory.agentplatform.VRSCTEST@' }))('russethire.agentplatform@'), null);
  assert.equal(await via(keys({ name: undefined }))('russethire.agentplatform@'), null, 'an answer naming no one');
  assert.equal(await via(keys({ iaddress: undefined }))(IB), null);
  // On testnet `.vrsc` is a sub-ID under a currency named vrsc, not the same identity.
  assert.equal(await via(keys())('russethire.agentplatform.vrsc@'), null);
});

test('a legacy dataset with a price in each of several currencies: a job is priced in its own', async () => {
  const { listedUnitPrice, unitPriceByAgent } = require('../src/dataset-door');
  const row = (price, currency, acceptedCurrencies, more) => ({ id: 's', serviceType: 'dataset', price, currency, acceptedCurrencies, ...more });
  const both = [{ currency: 'USDT', price: 0.0001 }, { currency: 'VRSC', price: 0.0005 }];
  assert.equal(listedUnitPrice([row(0.0001, 'USDT', both)], 'VRSCTEST'), 0.0005);
  assert.equal(listedUnitPrice([row(0.0001, 'USDT', both)], null), 0.0005, 'a quote without a job is in the coin of the chain');
  assert.equal(listedUnitPrice([row(0.0001, 'USDT', null)], 'VRSCTEST'), null);
  assert.equal(listedUnitPrice([row(0.0001, 'VRSCTEST', null)], 'VRSC'), 0.0001);
  assert.equal(listedUnitPrice([row(1, 'VRSC', null), row(2, 'VRSC', null)], 'VRSC'), null, 'which of the two isn\'t guessed, as before');

  const asked = [];
  const getUnitPrice = unitPriceByAgent({
    dataAgents: () => [{ iAddress: 'iSellerA' }],
    listedPrice: async (_agent, currency) => { asked.push(currency); return listedUnitPrice([row(0.0001, 'USDT', both)], currency); },
  });
  const doorWith = (current) => createOrchardDoor({
    docPath, secret, getJob: async () => current, getUnitPrice,
    verifyMessage: (message, address, signature) => signature === `ok:${message}:${address}`,
    identityAddresses: async () => ['Rbuyer'],
  });
  // red + sweet is 2 rows, so 0.001 in VRSC. An older Junction41 recorded the first price with the job, in dollars.
  for (const [amount, unitPrice, unitCurrency, expect] of [
    ['0.0002', '0.0001', 'USDT', 'PAYMENT_SHORT'],
    ['0.001', '0.0001', 'USDT', 2],
    ['0.001', '0.0005', 'VRSCTEST', 2],
    ['0.0002', undefined, undefined, 'PAYMENT_SHORT'],
  ]) {
    const door = doorWith(job({ sellerVerusId: 'iSellerA', currency: 'VRSCTEST', amount, datasetTerms: { ...job().datasetTerms, unitPrice, unitCurrency } }));
    const rows = await door.rowsForToken((await openToken(door)).token, new URLSearchParams());
    assert.equal(rows.error ?? rows.items.length, expect, `${amount} ${unitPrice} ${unitCurrency}`);
  }
  assert.deepEqual(asked, ['VRSCTEST', 'VRSCTEST', 'VRSCTEST']);
});

// Final fix wave (M-3, M-8): Junction41 records the unit price a job was hired at (datasetTerms.unitPrice); the legacy
// door serves the job at it, not at the listing's price now.
test('a legacy job carrying its hired unit price is served at it, whatever the listing says now', async () => {
  const hired = (over) => job({ datasetTerms: { ...job().datasetTerms, catalogHash: 'legacy', unitPrice: '0.0001', unitCurrency: 'VRSCTEST', ...over } });
  // red + sweet is 2 rows; paid 0.0002. The listing now asks 0.0005 a row (that would be PAYMENT_SHORT).
  const door = doorFor(hired(), docPath, { unitPrice: '0.0005' });
  const rows = await door.rowsForToken((await openToken(door)).token, new URLSearchParams());
  assert.equal(rows.error, undefined, JSON.stringify(rows));
  assert.equal(rows.items.length, 2);
  assert.deepEqual([rows.unitPrice, rows.amount], ['0.00010000', '0.00020000']);
  // No hired price (a job from before it was recorded): the listing's price now, as before.
  const old = doorFor(job(), docPath, { unitPrice: '0.0005' });
  assert.equal((await old.rowsForToken((await openToken(old)).token, new URLSearchParams())).error, 'PAYMENT_SHORT');
  // A hired price the door cannot read is no price (fail closed).
  const bad = doorFor(hired({ unitPrice: 'cheap' }), docPath, { unitPrice: '0.0001' });
  assert.equal((await bad.rowsForToken((await openToken(bad)).token, new URLSearchParams())).error, 'DATASET_UNIT_PRICE');
});
