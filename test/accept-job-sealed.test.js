'use strict';
/** `accept-job`: a person can't take an order by hand either that Junction41 can read, once the seller's VerusID says that every order is sealed. The real command, over a made-up Junction41 and node. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { scene, BUYER, JOB, SELLER } = require('./helpers/pay-scene');
const { testKey } = require('./helpers/real-identity');
const { identityOf } = require('./helpers/sealed-seller-scene');
const { signedJob } = require('./helpers/signed-hire');

// Here the sovagent of the scene sells, and its shop buys.
for (const [what, serviceType] of Object.entries({ work: 'agent', 'a computer': 'gpu-rental', 'a model': 'api-endpoint' })) {
  test(`${what}: with the mark on the chain nothing is signed, without it the order is taken, and where the chain can't be read it waits`, async (t) => {
    const buyer = { ...testKey(), iAddress: SELLER };
    const byHand = async (more) => {
      const { s, run } = await scene(t, { payTo: buyer.address, ...more });
      s.job = signedJob({ buyer, seller: BUYER, id: JOB, serviceId: 'svc-1', serviceType });
      const { stdout, stderr } = await run(['accept-job', 'agent-1', JOB], { typed: '', env: { J41_ALLOW_LAN_RENTAL: '1' } });
      return { stderr, isShown: /Hire pays:/.test(stdout), sent: s.hits.filter((at) => at === `POST /v1/jobs/${JOB}/accept`).length, all: `${stdout}\n${stderr}` };
    };
    const marked = await byHand({ account: identityOf([], { iAddress: BUYER, isMarked: true }).contentmultimap });
    assert.match(marked.stderr, /SEALED_ONLY: Every hire is sealed, and this one can be read by Junction41, so it isn't taken.*Nothing was signed or accepted/, marked.all);
    assert.deepEqual([marked.isShown, marked.sent], [false, 0]);
    const dark = await byHand({ chainIsDown: true });
    assert.match(dark.stderr, /CHAIN_UNREAD: .*Nothing was signed or accepted\. Try again in a few minutes/, dark.all);
    assert.deepEqual([dark.isShown, dark.sent], [false, 0]);
    const open = await byHand({});
    assert.deepEqual([open.isShown, open.sent], [true, 1], open.all);
  });
}
