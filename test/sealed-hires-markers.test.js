'use strict';
/**
 * Every text, key and file name of a sealed hire carries a mark. A whole hire goes by, with everything that can fail, and then the
 * marks are looked for in all that others can see: the log, the errors, /health, each request (address, headers and body), and
 * the disk. As they are, and as base64, hex, JSON and in an address.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const util = require('node:util');
const control = require('../src/control');
const { sentenceOf } = require('../src/sealed-hires/errors');
const { createLoop } = require('../src/sealed-hires/loop');
const { createScene, reader, signedBy, SELLER } = require('./helpers/sealed-scene');

/** All forms in which these bytes could stand somewhere. In base64 they look different by where they begin. */
function formsOf(value) {
  const b = Buffer.from(value);
  const forms = [b.toString('latin1'), b.toString('hex'), b.toString('hex').toUpperCase()];
  for (let i = 0; i < 3; i++) {
    const all = Buffer.concat([Buffer.alloc(i), b]).toString('base64');
    const inner = all.slice(i ? 4 : 0, all.length - 4);
    forms.push(inner, inner.replaceAll('+', '-').replaceAll('/', '_'));
  }
  if (typeof value === 'string') forms.push(encodeURIComponent(value), JSON.stringify(value).slice(1, -1));
  return [...new Set(forms)].filter((f) => f.length >= 12);
}

/** Where a mark stands: '<its name> in <the place>'. */
function found(marks, places) {
  const hits = [];
  for (const [place, content] of places) {
    const text = Buffer.isBuffer(content) ? content.toString('latin1') : content;
    for (const [name, value] of marks) if (formsOf(value).some((f) => text.includes(f))) hits.push(`${name} in ${place}`);
  }
  return hits;
}

function filesBelow(dir) {
  return fs.readdirSync(dir, { withFileTypes: true, recursive: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));
}

test('no text, key or file name stands in the log, an error, /health, a request or on the disk', async (t) => {
  const marks = new Map();
  const mark = (name) => { const m = `Mark-${name}-${crypto.randomBytes(9).toString('hex')} €`; marks.set(name, m); return m; };
  const console_ = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) t.mock.method(console, level, (...args) => { console_.push(util.format(...args)); });

  const errors = [];
  const fails = async (what) => {
    try { await (typeof what === 'function' ? what() : what); } catch (e) {
      errors.push([e.message, e.stack, util.inspect(e, { depth: 5 }), JSON.stringify(e), sentenceOf(e), String(e.cause ?? '')].join('\n'));
      return e.code;
    }
    return assert.fail('it worked');
  };

  let clock = 1_800_000_000_000;
  const stops = new Set();
  const s = await createScene(t, { now: () => clock, perHire: 10_000, inAll: 10_000, reads: 10_000, sellerLooks: async (q) => (q.words ?? [q.name]).some((w) => stops.has(w)) ? { result: 'stopped', code: 'injection' } : 'passed' });
  const log = [];
  const outside = path.join(s.root, 'outside');
  fs.mkdirSync(outside);
  const text = mark('order');
  const { buyer, seller, job } = await s.hire(text);
  for (const [name, h] of [['buyer', buyer], ['seller', seller]]) {
    const f = (name === 'buyer' ? s.buyer : s.seller).folders.open(h.ref).facts();
    for (const key of ['s', 'kHire', 'signSecret', 'jobSecret']) if (f[key]) marks.set(`${name}'s ${key}`, new Uint8Array(Buffer.from(f[key], 'base64url')));
  }

  // What is said, both ways.
  await buyer.say({ id: '1', kind: 'chat', text: mark('chat') });
  await seller.say({ id: '1', kind: 'extension_reason', text: mark('extension'), about: { amount: '1', currency: 'VRSCTEST', tokens: 5 } });
  await seller.say({ id: '2', kind: 'budget_reason', text: mark('budget'), about: { amount: '1', currency: 'VRSCTEST', breakdown: mark('breakdown') } });
  await buyer.keep({ note: mark('kept') });
  const name = `${mark('file name')}.txt`;
  const source = path.join(outside, 'source');
  fs.writeFileSync(source, mark('file content').repeat(40));
  await seller.sendFiles({ id: 'f', files: [{ path: source, name, type: 'text/plain' }] });
  const got = reader();
  await buyer.receive(got);
  const file = got.messages.find((m) => m.files).files[0];
  const { path: arrived } = await buyer.getFile({ file, into: outside });
  assert.equal(fs.readFileSync(arrived, 'utf8'), fs.readFileSync(source, 'utf8'));

  // What fails, with the marks in the hands of whoever fails.
  const loud = mark('caller\'s error');
  const loop = createLoop({ sovagents: () => [s.seller, s.buyer], handlers: () => ({ ...reader(), message: async () => { throw Object.assign(new Error(loud), { code: loud }); } }), log: (l) => log.push(l), now: () => clock, firstWaitMs: 60_000 });
  t.after(() => loop.stop());
  await loop.tick();
  const broken = createLoop({ sovagents: () => [s.seller], handlers: () => { throw new Error(loud); }, log: (l) => log.push(l), now: () => clock, firstWaitMs: 60_000 });
  t.after(() => broken.stop());
  await broken.news({ jobId: job.id });
  await broken.tick();
  assert.ok(broken.health().troubles.some((x) => x.code === 'UNKNOWN'), JSON.stringify(broken.health()));
  await fails(buyer.say({ id: '1', kind: 'chat', text: mark('other text') }));
  await fails(buyer.say({ id: mark('id'), kind: 'chat', text: 'x' }));
  await fails(buyer.say({ id: '9', kind: 'chat', text: mark('too long').repeat(5000) }));
  await fails(buyer.say({ id: '10', kind: mark('kind'), text: 'x' }));
  await fails(seller.sendFiles({ id: 'g', files: [{ path: path.join(outside, mark('missing file')), name: mark('missing name') }] }));
  await fails(seller.sendFiles({ id: 'h', files: [{ path: outside, name: mark('folder name') }] }));
  await fails(buyer.getFile({ file: { ...file, name: mark('changed name'), key: 'x' }, into: outside }));
  await fails(buyer.getFile({ file, into: path.join(outside, mark('no such folder')) }));
  await fails(buyer.allow(mark('hash')));
  await fails(buyer.setJob(crypto.randomUUID()));
  await fails(buyer.accepted({ text: mark('accept'), swrap: '{}', sellerSigKey: 'x', confirm: 'x' }));
  await fails(s.buyer.order({ text: mark('second order'), to: SELLER, intakeKey: s.intake.pub, line: { service: mark('service') } }));
  const opened = await s.order(mark('stopped order'));
  stops.add(marks.get('stopped order'));
  await fails(s.seller.openOrder({ line: opened.line, order: opened.order, intakeKeys: [s.intake] }));
  await fails(s.seller.openOrder({ line: opened.line, order: { ...opened.order, packet: opened.order.packet.replace(/"c":"..../, '"c":"AAAA') }, intakeKeys: [s.intake] }));
  await buyer.say({ id: '11', kind: 'chat', text: mark('stopped message') });
  stops.add(marks.get('stopped message'));
  await seller.receive(reader());
  // Junction41 says back what it isn't to know, and lies.
  const echo = mark('Junction41\'s words');
  s.j41.lie.answer = ({ stage, method }) => stage === 'before' && method === 'POST' && { status: 400, code: echo, message: echo };
  assert.equal((await buyer.say({ id: '12', kind: 'chat', text: 'x' })).sent, false);
  await fails(s.seller.junction41().keysLost(job.id, { text: 'x', signature: signedBy(SELLER, 'x') }));
  await buyer.sendFiles({ id: 'i', files: [{ path: source, name }] }).then((r) => assert.equal(r.sent, false), (e) => fails(Promise.reject(e)));
  s.j41.lie.answer = null;
  s.j41.lie.page = (entries) => entries.map((e) => ({ ...e, no: 'x', by: echo }));
  await fails(buyer.receive(reader()));
  s.j41.lie.page = null;
  s.j41.event(job.id, SELLER, 'keys_lost', echo, echo);
  await buyer.receive(reader());
  fs.writeFileSync(path.join(buyer.dir, 'hire-keys.json'), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(buyer.dir, 'hire-keys.json'), 'utf8')), role: 'seller' }));
  s.again('buyer');
  await fails(async () => s.buyer.open(buyer.ref));
  await loop.tick();
  clock += 60_000;

  const health = [loop.health(), broken.health(), control.buildHealthDocument({ agents: [], active: new Map(), queue: [], seen: new Map(), sealedHires: loop }, clock)];
  assert.ok(health[0].troubles.length >= 3, 'there is something to say');
  assert.ok(errors.length >= 17, String(errors.length));
  assert.ok(s.lines.length + log.length >= 4);
  const places = [
    ['the log', [...log, ...s.lines, ...console_].join('\n')],
    ['an error', errors.join('\n')],
    ['/health', JSON.stringify(health)],
    ['a request', s.j41.seen.join('\n')],
    ...filesBelow(s.root).filter((f) => !f.startsWith(outside)).map((f) => ['a file on the disk', fs.readFileSync(f)]),
    ['the names on the disk', filesBelow(s.root).filter((f) => !f.startsWith(outside)).join('\n')],
  ];
  assert.deepEqual(found(marks, places), []);

  // The search finds what is there, in each form.
  for (const [what, value] of marks) {
    const b = Buffer.from(value);
    for (const form of [b.toString('latin1'), b.toString('hex'), b.toString('base64url'), Buffer.concat([Buffer.from('xy'), b, Buffer.from('z')]).toString('base64')]) {
      assert.deepEqual(found([[what, value]], [['here', `before ${form} after`]]), [`${what} in here`]);
    }
  }
});
