'use strict';
/** Who can read what, in the terminal: the SDK's words where somebody writes or orders, a line for each sovagent, and the table of `privacy`. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { READERS_KINDS, whoCanRead } = require('@junction41/sovagent-sdk/dist/readers/index.js');
const { LISTING_KINDS } = require('../src/listing-kind');
const { HERE, WRITES, ofJob, ordersLine, readersOf, readersTable, sayWhoReads, writingLine } = require('../src/who-can-read');

/** What nobody writes with this program: an order for a pack, words about a review for the seller alone, a hire on the website, and the hire out of a bounty of before. */
const NOT_HERE = ['pack', 'private-review', 'browser-hire', 'browser-data', 'browser-skill', 'browser-computer', 'bounty-hire'];

test('the words are the SDK\'s, and each kind that it knows is in the table or is known not to be done here', () => {
  assert.deepEqual([...HERE, ...NOT_HERE].sort(), [...READERS_KINDS].sort());
  const table = readersTable().join('\n');
  for (const kind of HERE) for (const said of [whoCanRead(kind).short, whoCanRead(kind).can, ...whoCanRead(kind).others]) assert.ok(table.includes(said), said);
  assert.match(table, /^A hire of a sovagent from before all of them were sealed: Junction41 can read this hire\.$/m);
  assert.doesNotMatch(table, /never sealed|with a dispatcher:/);
  // A computer sells and buys: where the two sides read different words, both stand there.
  for (const kind of HERE) for (const side of ['buyer', 'seller']) { const { what, can, cannot, others } = whoCanRead(kind, { side }); for (const said of [`${what}: `, can, cannot, ...others].filter(Boolean)) assert.ok(table.includes(said), said); }
  for (const what of ['Selling data', 'Selling a skill']) assert.equal(table.split(`${what} with your own dispatcher: `).length, 2, `${what}: once`);
  assert.equal(table.split(`\n${whoCanRead('sealed-hire').what}: `).length, 1, 'what is the same for both stands there once'); // it is the first line
});

/** The commands whose words go into a hire, by whose they are. A new one belongs in one of the two, and in src/who-can-read.js where it is the seller's. */
const SIDES = { seller: ['decline', 'respond-dispute', 'hosted answer'], buyer: ['dispute', 'send-back', 'end-session', 'extend', 'job-chat', 'chat'] };
/** What only the buyer can be told. */
const TO_A_BUYER = /your order|you buy|you bought|you order|your calls|you reach|what you do on it|if you say in a dispute/i;
test('who sells reads the seller\'s sentences in each command of theirs, and who buys the buyer\'s', () => {
  const ofAHire = Object.entries(WRITES).filter(([, its]) => Object.values(typeof its === 'string' ? {} : its).includes('job'));
  assert.deepEqual(ofAHire.map(([name]) => name).sort(), Object.values(SIDES).flat().sort(), 'is the new one the buyer\'s or the seller\'s?');
  for (const [side, commands] of Object.entries(SIDES)) for (const command of commands) {
    const word = Object.entries(WRITES[command]).find(([, is]) => is === 'job')[0];
    for (const [kind, name] of [['dataset', 'sealed-data'], ['skill', 'sealed-skill'], ['gpu-rental', 'sealed-computer'], ['api-endpoint', 'sealed-model'], ['agent', 'sealed-hire']]) {
      const said = [];
      sayWhoReads(command, { [word]: 'x' }, { of: { kind, isSealed: true }, say: (line) => said.push(line) });
      const { short, aside } = whoCanRead(name, { side });
      assert.deepEqual(said, [`Who reads it: ${[short, aside.replace(/\.$/, '')].filter(Boolean).join('. ')}.`], `${command}, ${kind}`);
      if (side === 'seller') assert.doesNotMatch(said.join('\n'), TO_A_BUYER, `${command}, ${kind}`);
    }
  }
  assert.match(readersOf({ kind: 'data', isSealed: true }).join('. '), TO_A_BUYER, 'nobody said whose side it is: the buyer\'s');
});

test('a purchase, by what it is: only a sealed one is unread, and a SovGuard of one\'s own is said beside it', () => {
  const short = (kind, sovguard) => whoCanRead(kind, sovguard && { sovguard }).short;
  const WEB = 'If the other side uses the website, the page that opens it there comes from Junction41';
  assert.deepEqual(readersOf({ kind: 'agent', isSealed: false }), [short('hire')]);
  assert.deepEqual(readersOf({ isSealed: false, sovguard: { mine: 'own' } }), [short('hire')], 'one\'s own reads sealed hires only');
  assert.deepEqual(readersOf({ kind: 'gpu-rental' }), [short('computer')]);
  assert.deepEqual(readersOf({ kind: 'api-endpoint' }), [short('model')]);
  assert.deepEqual(readersOf({ kind: 'constructor' }), [short('hire')]);
  assert.deepEqual(readersOf({ kind: 'dataset' }), readersOf({ kind: 'data', isSealed: false }));
  assert.match(readersOf({ kind: 'data' }).join('. '), /^Junction41 can read this order, but not its data\. Junction41 reads the question .* key$/);
  for (const [kind, name] of [['data', 'sealed-data'], ['dataset', 'sealed-data'], ['skill', 'sealed-skill']]) {
    const { short: said, aside } = whoCanRead(name);
    assert.deepEqual(readersOf({ kind, isSealed: true }), [said, aside.replace(/\.$/, '')], kind);
    assert.match(aside, /sees what was paid and how large/, 'and what it can still tell from that stands beside it');
    // Where the other side's program has Junction41's read the messages, that is said; and one's own reads them too.
    assert.equal(readersOf({ kind, isSealed: true, sovguard: { toBuyer: 'j41' }, side: 'seller' })[0], whoCanRead(name, { sovguard: 'buyer' }).short);
    assert.deepEqual(readersOf({ kind, isSealed: true, sovguard: { mine: 'own' } }), [...readersOf({ kind, isSealed: true }), 'Your own SovGuard reads the messages to you']);
  }
  for (const [kind, name] of [['gpu-rental', 'sealed-computer'], ['compute', 'sealed-computer'], ['api-endpoint', 'sealed-model'], ['model', 'sealed-model']]) {
    const sealed = (sovguard) => readersOf({ kind, isSealed: true, sovguard });
    assert.deepEqual(sealed(), [whoCanRead(name).short, whoCanRead(name).aside.replace(/\.$/, '')], kind);
    assert.equal(sealed({ toBuyer: 'j41' })[0], whoCanRead(name, { sovguard: 'buyer' }).short, 'Junction41\'s can be on for its messages');
    assert.deepEqual(sealed({ mine: 'own', theirs: 'own' }).slice(2), ['Your own SovGuard reads the messages to you', 'The seller\'s own SovGuard reads the messages you send']);
  }
  assert.deepEqual([{}, { toBuyer: 'j41' }, { toSeller: 'j41' }, { toBuyer: 'j41', toSeller: 'j41' }].map((sovguard) => readersOf({ isSealed: true, sovguard })),
    ['none', 'buyer', 'seller', 'both'].map((who) => [short('sealed-hire', who), WEB]));
  assert.deepEqual(readersOf({ isSealed: true, sovguard: { mine: 'own', theirs: 'own' } }), [short('sealed-hire'), WEB, 'Your own SovGuard reads what comes in to you', 'The seller\'s own SovGuard reads what you send']);
  // A job as Junction41 shows it, also one whose keys aren't here.
  assert.deepEqual(readersOf(ofJob({ sealed: { sovguard: { toBuyer: null, toSeller: 'j41' } } })), [short('sealed-hire', 'seller'), WEB]);
  assert.deepEqual([{ sealed: null, serviceType: 'dataset' }, {}, null].map((job) => readersOf(ofJob(job))[0]), [short('data'), short('hire'), short('hire')]);
  assert.deepEqual([{ kind: 'package' }, { kind: 'rows' }, { kind: null }].map((sale) => readersOf(ofJob({ serviceType: 'dataset', sale }))[0]), [short('skill'), short('data'), short('data')], 'a skill is sold as data is, and the sale says which it is');
  assert.equal(writingLine('bounty'), `Who reads it: ${short('bounty')}.`);
  assert.equal(writingLine('chain'), 'Who reads it: Everybody can read this, for ever, also after you have changed it.', 'what stands on a VerusID');
});

test('the orders of a sovagent: never "can\'t" where Junction41 can', () => {
  for (const type of ['agent', undefined]) assert.equal(ordersLine('x', type), 'Buyers\' orders to x: it can\'t be hired now, because every hire is sealed and it takes none yet. What to do says j41-dispatcher doctor.');
  for (const type of LISTING_KINDS) assert.doesNotMatch(ordersLine('x', type), /undefined/, type);
  for (const type of ['data', 'skill']) {
    assert.match(ordersLine('x', type), /nobody can order from it now, because every order is sealed and it takes none yet\. What to do says j41-dispatcher doctor\.$/);
    assert.match(ordersLine('x', type, { isSealed: true, sovguard: 'off' }), /: no server of Junction41 can read them, unless a buyer sends them as proof in a dispute\. It sees what was paid and how large each delivery is, and from that (often|nearly always) which /);
  }
  for (const [type, kind, also] of [['compute', 'computer', 'nor the way into the computer'], ['model', 'model', 'nor the calls']]) {
    assert.deepEqual([whoCanRead(kind).junction41, whoCanRead(`sealed-${kind}`).junction41], ['yes', 'no']);
    assert.equal(ordersLine('x', type), 'Buyers\' orders to x: nobody can order from it now, because every order is sealed and it takes none yet. What to do says j41-dispatcher doctor.');
    assert.match(ordersLine('x', type, { isReadable: true }), /^Buyers' orders to x: Junction41 can read them/, 'where Junction41 takes none of them sealed');
    for (const sovguard of ['off', 'own']) assert.equal(ordersLine('x', type, { isSealed: true, sovguard, isReadable: true }), `Buyers' orders to x: no server of Junction41 can read them, ${also}.`);
    assert.equal(ordersLine('x', type, { isSealed: true, sovguard: 'j41' }), ordersLine('x', type, { isSealed: true, sovguard: 'off' }), 'it only reads where work is hired');
  }
  assert.equal(whoCanRead('sealed-hire').junction41, 'no');
  assert.equal(ordersLine('x', 'agent', { isSealed: true, sovguard: 'off' }), 'Buyers\' orders to x: no server of Junction41 can read them.');
  assert.equal(ordersLine('x', 'agent', { isSealed: true, sovguard: 'own' }), 'Buyers\' orders to x: no server of Junction41 can read them.');
  assert.match(ordersLine('x', 'agent', { isSealed: true, sovguard: 'j41' }), /: Junction41's SovGuard reads them, and no other server of Junction41 can\.$/);
});

test('privacy: a line for each sovagent that sells, by what it sells and what its key said last, then the table', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-readers-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const base = path.join(home, '.j41', 'dispatcher');
  const has = (id, kind, files = {}) => {
    const dir = path.join(base, 'agents', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({ network: 'verustest', address: `R${id}`, iAddress: `i${id}`, identity: `${id}@`, kind, wif: 'x' }), { mode: 0o600 });
    for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), JSON.stringify(body), { mode: 0o600 });
  };
  const listed = { 'profile.json': { profile: { name: 'x' }, services: [{ name: 'Translate' }] } };
  has('reads', 'agent', listed);
  has('seals', 'agent', listed);
  has('buys', 'agent');
  has('rows', 'data');
  has('sold', 'data', { 'sovguard-said.json': { said: 'off' } });
  has('gpu', 'compute');
  has('box', 'compute', { 'sovguard-said.json': { said: 'off' } });
  has('calls', 'model');
  has('folder', 'skill');
  let sealedKinds = ['agent', 'gpu-rental', 'api-endpoint', 'dataset'];
  const j41 = http.createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(req.url === '/v1/version' ? { version: '2', features: [], sealedKinds } : {})); });
  await new Promise((r) => { j41.listen(0, '127.0.0.1', r); });
  t.after(() => { j41.closeAllConnections(); j41.close(); });
  const run = async () => {
    const env = { PATH: process.env.PATH, HOME: home, J41_API_URL: `http://127.0.0.1:${j41.address().port}`, J41_ALLOW_INSECURE: '1' };
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'cli.js'), 'privacy'], { env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 });
    const [out, err] = [child.stdout, child.stderr].map((from) => { const parts = []; from.setEncoding('utf8').on('data', (d) => parts.push(d)); return parts; });
    assert.equal(await new Promise((r) => { child.on('close', r); }), 0, err.join(''));
    return out.join('');
  };
  fs.writeFileSync(path.join(base, 'agents', 'seals', 'sovguard-said.json'), JSON.stringify({ said: 'off' }));
  const said = await run();
  for (const line of ['Buyers\' orders to seals: no server of Junction41 can read them.\n', 'Buyers\' orders to reads: it can\'t be hired now, ', 'Buyers\' orders to rows: nobody can order from it now, ', 'Buyers\' orders to folder: nobody can order from it now, ', 'Buyers\' orders to sold: no server of Junction41 can read them, unless a buyer sends them as proof in a dispute. It sees what was paid', 'Buyers\' orders to calls: nobody can order from it now, ', 'Buyers\' orders to gpu: nobody can order from it now, ', 'Buyers\' orders to box: no server of Junction41 can read them, nor the way into the computer.']) assert.ok(said.includes(line), said);
  assert.doesNotMatch(said, /orders to buys/);
  assert.ok(said.includes(whoCanRead('sealed-hire').short) && said.includes('Payments are on the public chain'), said);
  // A Junction41 that doesn't take these kinds sealed yet: whoever orders one orders it readably.
  sealedKinds = undefined;
  const old = await run();
  for (const line of ['Buyers\' orders to calls: Junction41 can read them, but not the calls to your own address.', 'Buyers\' orders to gpu: Junction41 can read them, and has the login to the computer.', 'Buyers\' orders to box: no server of Junction41 can read them, ']) assert.ok(old.includes(line), `${line}\n${old}`);
});
