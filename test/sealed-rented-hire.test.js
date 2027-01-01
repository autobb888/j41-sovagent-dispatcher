'use strict';
/**
 * `hire` for a computer and for the calls of a model, with the real commands: the order goes out sealed or not at all, and what it takes to get in comes back without Junction41 reading
 * any of it.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-rented-hire-'));
os.homedir = () => process.env.HOME;
process.env.NODE_ENV = 'test';
process.env.J41_ALLOW_INSECURE = '1';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readOrderText } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { createComputerScene } = require('./helpers/sealed-computer-scene');
const { createModelScene } = require('./helpers/sealed-model-scene');
const { createWayCli, SELLER } = require('./helpers/sealed-way-cli');

const WORDS = 'Rendering a film about my grandmother.';
const KINDS = {
  computer: { kind: 'compute', make: createComputerScene, amount: '0.5' },
  model: { kind: 'model', make: createModelScene, amount: '1' },
};
async function world(t, name, o) {
  const { kind, make, amount } = KINDS[name];
  const x = await createWayCli(t, () => make(t, o), { kind });
  x.order = (more = [], how) => x.run(['hire', 'one', SELLER, '--service', 'svc-1', '--amount', amount, '--currency', 'VRSCTEST', ...more], how);
  /** Ordered, taken and paid with the commands, until the seller's program has done what follows from it. */
  x.rents = async (more = [], is) => {
    const { out } = await x.order(more);
    assert.equal(out.code, 'HIRED', JSON.stringify(out));
    await x.s.program.poll();
    const pay = await x.run(['pay', 'one', out.jobId]);
    assert.equal(pay.out.code, 'PAID', JSON.stringify(pay.out));
    await x.paid(out.jobId);
    await x.goes(() => is(x.job(out.jobId)));
    return { out, job: x.job(out.jobId) };
  };
  /** The order as its seller reads it. */
  x.reads = (jobId) => { const { sealed } = x.s.program.service.of(x.s.program.sovagent); return sealed.open(sealed.list().find((h) => h.jobId === jobId).ref).orderText(); };
  /** The wallet has only so much. */
  x.hasOnly = (satoshis) => { x.front = ({ at }) => (at === 'GET /v1/tx/utxos' ? { data: { utxos: [{ txid: 'ab'.repeat(32), vout: 0, satoshis, height: 10, address: x.me.address }] } } : undefined); };
  x.nothingOrdered = () => assert.deepEqual([x.s.j41.jobs.size, x.ordered.length, x.broadcasts.length], [0, 0, 0]);
  return x;
}

test('a computer: ordered sealed with a key of this hire\'s own, paid, and its buyer gets in. Junction41 has no word of it', async (t) => {
  const x = await world(t, 'computer');
  const { out, job } = await x.rents(['--description', WORDS], (is) => is.status === 'delivered');
  assert.equal(out.sealed, true);
  assert.equal(x.ordered.length, 0, 'no order that Junction41 can read');
  const way = await x.run(['rental-access', 'one', job.id]);
  assert.equal(way.out.code, 'RENTAL_ACCESS', JSON.stringify(way.out));
  const at = JSON.stringify([...x.s.j41.jobs.values()]);
  for (const word of ['grandmother', 'ssh-ed25519', x.s.hostKey(), way.out.user]) assert.ok(!at.includes(word), word);
});

test('a model: the words are optional, more than its least can be paid in advance, and it can be called', async (t) => {
  const x = await world(t, 'model');
  const { out, job } = await x.rents([], () => [...x.s.j41.jobs.values()].every((j) => x.s.book({ job: j })?.sealed?.isOpen));
  assert.deepEqual([out.sealed, x.ordered.length, job.status], [true, 0, 'in_progress']);
  assert.equal(readOrderText('model', x.reads(job.id)), '', 'nobody wrote anything, and nothing of ours is put in its place');
});

test('a computer that may be rented out: before the wait a buyer reads that the order waits for it, that nothing is paid, and how to take it back. A model has no such wait', async (t) => {
  for (const name of ['computer', 'model']) {
    const x = await world(t, name);
    const { stdout, out } = await x.order([], { typed: 'y\n' });
    const [job] = [...x.s.j41.jobs.values()];
    const words = /If their computer is rented out now, your order waits until it is free, for a day at most\. Nothing is paid before they have taken it\. To take it back: j41-dispatcher cancel one (\S+)/.exec(stdout);
    assert.equal(words?.[1] ?? null, name === 'computer' ? job.id : null, `${stdout}${JSON.stringify(out)}`);
  }
});

test('`hire --pay` that waits no longer: it says that nothing is paid, that the order stands, and what pays it once the seller has taken it', async (t) => {
  const x = await world(t, 'computer');
  const { out } = await x.order(['--pay'], { env: { J41_ACCEPT_WAIT_MS: '1' } });
  const [job] = [...x.s.j41.jobs.values()];
  assert.deepEqual([out.code, out.retryable, out.jobId, job.status, x.broadcasts.length], ['ACCEPT_PENDING', true, job.id, 'requested', 0], JSON.stringify(out));
  for (const words of ['so nothing is paid. The order stands: don\'t order again.', `pay for it with: j41-dispatcher pay one ${job.id}   While your dispatcher runs, j41-dispatcher attention names it then.`, `j41-dispatcher cancel one ${job.id}`]) assert.ok(out.message.includes(words), out.message);
  await x.s.program.poll();
  assert.equal((await x.run(['pay', 'one', job.id])).out.code, 'PAID', 'and that command does it');
});

test('who orders a computer without a word sends its seller none: only the key', async (t) => {
  const x = await world(t, 'computer');
  const { out } = await x.order();
  await x.s.program.poll();
  const { note, ssh } = readOrderText('computer', x.reads(out.jobId));
  assert.deepEqual([note, ssh.split(' ')[0]], ['', 'ssh-ed25519']);
});

for (const name of Object.keys(KINDS)) {
  test(`a ${name} is ordered sealed or not at all: a Junction41 or a seller's program that can't do that is named, and nothing is ordered`, async (t) => {
    const x = await world(t, name);
    x.s.j41.sealedKinds = ['agent'];
    const old = await x.order(['--pay']);
    assert.equal(old.out.code, 'HIRE_KIND_NOT_YET', JSON.stringify(old.out));
    assert.match(old.out.message, /Junction41 doesn't take sealed orders for this yet/);
    x.nothingOrdered();
    x.s.j41.sealedKinds = ['agent', x.s.listing.serviceType];
    x.s.j41.programs.set(SELLER, ['hire-1']);
    const { out } = await x.order(['--pay']);
    assert.deepEqual([out.code, out.retryable], ['SELLER_PROGRAM_TOO_OLD', true], JSON.stringify(out));
    assert.match(out.message, /If it was started only just now, try again in a minute/);
    x.nothingOrdered();
  });

  test(`a seller who offers to do a ${name} again: a yes would bring its buyer nothing, so it isn't sent, and with their no the seller can give money back`, async (t) => {
    const x = await world(t, name);
    const { job } = await x.rents([], (is) => is.status === (name === 'computer' ? 'delivered' : 'in_progress'));
    assert.equal((await x.run(['dispute', 'one', job.id, '--reason', 'It is broken.'])).status, 0);
    await x.s.offersAgain({ job }, 0.5);
    const yes = await x.run(['rework-accept', 'one', job.id]);
    assert.deepEqual([yes.status, yes.out.code, job.status], [1, 'REWORK_RENTED', 'disputed'], JSON.stringify(yes.out));
    const no = /j41-dispatcher (rework-decline one \S+)\. Nothing was accepted\.$/.exec(yes.out.message);
    const { out } = await x.run(no[1].split(' '));
    assert.deepEqual([out.code, out.status, job.dispute.action ?? 'pending', x.broadcasts.length], ['REWORK_DECLINED', 'disputed', 'pending', 1], JSON.stringify(out));
  });

  test(`a complaint about a ${name} that runs, and taking it back: its buyer reads before each yes what that closes, and that nothing opens again, and a program reads it in the answer`, async (t) => {
    const x = await world(t, name);
    const { job } = await x.rents([], (is) => is.status === (name === 'computer' ? 'delivered' : 'in_progress'));
    const [closed, over] = name === 'computer' ? [/The connection to the computer ends at once\. Taking the complaint back later doesn't open it again: that ends the hire/, /the way in to the computer doesn't open again, and what is left of the time isn't paid back/]
      : [/The model answers no more of your calls from then on\. Taking the complaint back later doesn't change that: it ends the hire/, /the model answers no more of your calls, and what is left of the tokens isn't paid back/];
    const before = job.status;
    const asked = await x.run(['dispute', 'one', job.id, '--reason', 'It is broken.'], { typed: 'n\n' });
    assert.match(asked.stdout, closed);
    assert.equal(job.status, before, 'a no stays a no');
    const made = await x.run(['dispute', 'one', job.id, '--reason', 'It is broken.']);
    assert.deepEqual([made.out.code, job.status], ['DISPUTED', 'disputed'], JSON.stringify(made.out));
    assert.match(made.out.note, closed);
    const back = await x.run(['dispute-withdraw', 'one', job.id], { typed: 'n\n' });
    assert.match(back.stdout, over);
    assert.match(back.stdout, /Take the dispute back\? That ends the hire/);
    assert.equal(job.status, 'disputed');
    const { out } = await x.run(['dispute-withdraw', 'one', job.id]);
    assert.deepEqual([out.code, job.status], ['WITHDRAWN', 'resolved_rejected'], JSON.stringify(out));
    assert.match(out.note, over);
  });

  test(`Junction41 calls something else a ${name}: nothing is ordered, and the buyer's words stay here`, async (t) => {
    const x = await world(t, name);
    const [type, kind] = name === 'computer' ? ['api-endpoint', 'model'] : ['gpu-rental', 'compute'];
    Object.assign(x, { sellerKind: kind, listing: { ...x.listing, serviceType: type } });
    x.s.j41.sealedKinds.push(type);
    x.s.j41.programs.get(SELLER).push('computer-1', 'model-1');
    const { out } = await x.order(['--pay', '--description', WORDS]);
    assert.deepEqual([out.code, out.ordered], ['SELLER_LISTING_KIND', false], JSON.stringify(out));
    x.nothingOrdered();
  });

  test(`a ${name} that nobody says yes to, for lack of a terminal: exit code 1, nothing ordered, and it names --yes. A no stays a no, and a yes a yes`, async (t) => {
    const x = await world(t, name);
    for (const more of [[], ['--pay']]) {
      const none = await x.order(more, { typed: '' });
      assert.deepEqual([none.status, none.stderr.trim().split('\n').at(-1)], [1, '❌ Nobody answered, so nothing was ordered. Without a terminal, pass --yes.'], none.stdout);
      assert.match(none.stdout, /\(y\/N\)/);
    }
    for (const no of ['n\n', '\n']) {
      const said = await x.order([], { typed: no });
      assert.deepEqual([said.status, /Cancelled\./.test(said.stdout)], [0, true], said.stderr);
    }
    x.nothingOrdered();
    assert.equal((await x.order([], { typed: 'y\n' })).status, 0);
    assert.equal(x.s.j41.jobs.size, 1);
  });

  test(`a person reads before the yes who can read the hire of a ${name}, and what holds for it`, async (t) => {
    const x = await world(t, name);
    const { stdout } = await x.order([], { typed: 'n\n' });
    assert.match(stdout, /No server of Junction41 can read/i);
    assert.match(stdout, /Amount: +(0\.5|1) VRSCTEST/);
    assert.doesNotMatch(stdout, /undefined|createJob|orderSealed|\bagent\.[a-z]+[A-Z]/);
    x.nothingOrdered();
  });
}

/** `hire` without an amount, or with this one. */
const hire = (x, more = [], how) => x.run(['hire', 'one', SELLER, '--service', 'svc-1', '--currency', 'VRSCTEST', ...more], how);

test('what it costs: a computer exactly the price of its time and a model at least what is asked, also where nobody names an amount', async (t) => {
  const computer = await world(t, 'computer');
  for (const amount of ['0.4', '0.6', '5']) {
    const { out } = await hire(computer, ['--amount', amount, '--pay']);
    assert.equal(out.code, 'COMPUTE_PRICE', JSON.stringify(out));
  }
  computer.nothingOrdered();
  const rented = (await hire(computer)).out;
  assert.deepEqual([rented.code, rented.amount], ['HIRED', 0.5], JSON.stringify(rented));
  // Junction41 shows another price than the chain has: that is no price.
  computer.listing = { ...computer.listing, price: 0.2 };
  const { out } = await hire(computer, ['--pay']);
  assert.equal(out.code, 'SELLER_PRICE_TIME', JSON.stringify(out));
  assert.match(out.message, /On the chain this computer costs 0\.5 VRSCTEST for its time, and exactly that is paid\. You offer 0\.2\. Nothing was ordered/);
  assert.equal(computer.s.j41.jobs.size, 1);

  const model = await world(t, 'model');
  const few = (await hire(model, ['--amount', '0.9', '--pay'])).out;
  assert.equal(few.code, 'LISTING_PRICE', JSON.stringify(few));
  assert.doesNotMatch(few.message, /10x|ceiling/);
  model.nothingOrdered();
  const much = (await hire(model, ['--amount', '40'])).out;
  assert.deepEqual([much.code, much.amount], ['HIRED', 40], 'there is no most');
});

test('a model that names no price is paid as it is used: it is hired for the least that Junction41 takes, or for more', async (t) => {
  const { createModelScene: make } = require('./helpers/sealed-model-scene');
  const free = { name: 'small model', description: 'Answers questions.', price: '0', currency: 'VRSCTEST', status: 'active', paymentTerms: 'prepay', serviceType: 'api-endpoint', modelPricing: [{ model: 'small', inputTokenRate: '0.00001', outputTokenRate: '0.00001' }] };
  const x = await createWayCli(t, () => make(t, { listing: free }), { kind: 'model' });
  const { out } = await hire(x);
  assert.deepEqual([out.code, out.amount, [...x.s.j41.jobs.values()][0].line.amount], ['HIRED', 0.0001, '0.0001'], JSON.stringify(out));
});

for (const name of Object.keys(KINDS)) {
  test(`a ${name} that is ordered and paid in one go is paid once the seller has taken it, and the same number again is the same hire`, async (t) => {
    const x = await world(t, name);
    x.sellsAtOnce = true;
    const all = ['--request-id', 'mine', '--pay', '--description', WORDS];
    const { out } = await x.order(all);
    assert.deepEqual([out.code, out.paid, x.broadcasts.length, x.s.j41.jobs.size], ['HIRED', true, 1, 1], JSON.stringify(out));
    const again = (await x.order(all)).out;
    assert.deepEqual([again.code, again.isAgain, again.txid, again.jobId, x.broadcasts.length, x.s.j41.jobs.size], ['HIRED', true, out.txid, out.jobId, 1, 1], JSON.stringify(again));
    const other = (await x.order(['--request-id', 'mine', '--pay', '--description', 'Something else.'])).out;
    assert.equal(other.code, 'REQUEST_ID_USED', JSON.stringify(other));
    assert.equal(x.broadcasts.length, 1);
  });

  test(`a ${name} that was ordered by the version before goes on as it is, and where that order never arrived no new one is made that Junction41 can read`, async (t) => {
    const x = await world(t, name);
    const amount = x.listing.price;
    const job = await x.orderedBefore('old', { description: WORDS, amount });
    const { out } = await x.order(['--request-id', 'old', '--description', WORDS, '--pay']);
    assert.deepEqual([out.code, out.jobId, out.sealed, out.isAgain, out.paid, x.broadcasts.length], ['HIRED', job.id, undefined, true, true, 1], JSON.stringify(out));
    await x.orderedBefore('lost', { description: 'Another film.', amount, isNowhere: true });
    const reads = x.s.j41.programs.get(SELLER);
    x.s.j41.programs.set(SELLER, ['hire-1']);
    const no = (await x.order(['--request-id', 'lost', '--description', 'Another film.'])).out;
    assert.deepEqual([no.code, no.ordered, no.jobId], ['SELLER_PROGRAM_TOO_OLD', false, undefined], 'it never got there, so nothing is ordered');
    x.s.j41.programs.set(SELLER, reads);
    await x.orderedBefore('lost', { description: 'Another film.', amount, isNowhere: true });
    const anew = (await x.order(['--request-id', 'lost', '--description', 'Another film.'])).out;
    assert.deepEqual([anew.code, anew.sealed, x.ordered.length, x.readable.length, x.s.j41.jobs.size], ['HIRED', true, 0, 1, 1], JSON.stringify(anew));
  });

  test(`everything that keeps a ${name} from being ordered or paid is known before the yes: nobody is asked, nothing is ordered and no money moves`, async (t) => {
    const x = await world(t, name);
    /** As a person, who would be asked, and as a program. */
    const refuses = async (code, more = []) => {
      const { out } = await x.order(['--pay', ...more]);
      assert.equal(out.code, code, JSON.stringify(out));
      const { stdout, stderr } = await x.order(['--pay', ...more], { typed: 'y\n' });
      assert.doesNotMatch(stdout, /\(y\/N\)/, `${code}: ${stdout}${stderr}`);
      for (const text of [out.message, stdout, stderr]) assert.doesNotMatch(text, /createJob|orderSealed|\bagent\.[a-z]+[A-Z]|POST \/v1|undefined/);
      x.nothingOrdered();
    };
    x.hasOnly(1_000_000);
    await refuses('PAY_FAILED');
    x.front = null;
    await refuses('SOVGUARD_NOT_HERE', ['--sovguard']);
    await refuses('OVER_MAX_TOTAL', ['--max-total', '0.5']);
    x.s.j41.programs.set(SELLER, null);
    await refuses('SELLER_PROGRAM_TOO_OLD');
    x.s.j41.sealedKinds = ['agent', 'dataset'];
    await refuses('HIRE_KIND_NOT_YET');
  });
}
