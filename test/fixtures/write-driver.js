'use strict';
/**
 * One command of the real cli.js, or one screen of the real dashboard, that writes on a sovagent's identity. Only the SDK's
 * agent is a stand-in: it has the Junction41 of test/helpers/write-scenes.js, and what is broadcast goes to the file SENT.
 * Started by test/identity-writes-cli.test.js, with the arguments of cli.js, or `screen <name> <answers>`, or `function <name>`:
 * what a running dispatcher calls. HELD is what stands on the identity, if not what stands there in all scenes. With MINES what
 * is broadcast is in a block at once. With KIND the name stands below the parent of that kind, and UPDATES is all that was written on it. REFUSED: the node's words for not taking what is broadcast. WAITS: a transaction that is in no block yet. ANSWERS has what other calls of the client give, as { name: answer }; for `request` by method and
 * path. What they were asked goes to the file ASKED, a line for each.
 */
const fs = require('node:fs');
const path = require('node:path');
const { keyOf } = require('../helpers/key-of');
const g = require('../helpers/signing-goldens');
const { junction41, HELD, ME, PROSE, TALLY } = require('../helpers/write-scenes');

const at = require.resolve('@junction41/sovagent-sdk/dist/index.js');
const real = require(at);
class J41Agent {
  constructor(o) {
    if (!o.keyHolder) throw new Error('a session without a key handle');
    this.options = o;
    this.identityName = o.identityName;
    this.iAddress = o.iAddress;
    const sent = { push: (hex) => { globalThis.tellSent?.(hex); fs.appendFileSync(process.env.SENT, `${hex}\n`); } }; // tellSent: test/fixtures/tell-sent.js
    this.client = this._client = Object.assign(junction41(sent, process.env.HELD ? JSON.parse(process.env.HELD) : HELD, { mines: Boolean(process.env.MINES), kind: process.env.KIND, updates: process.env.UPDATES && JSON.parse(process.env.UPDATES) }), {
      getBaseUrl: () => o.apiUrl,
      getInbox: async () => ({ data: [{ id: 'in-1', type: 'reputation_tally', vdxfData: { [TALLY]: '7b2276223a317d', [PROSE]: '7b2270223a317d' } }] }),
      getAgent: async () => ({ status: 'active', kind: 'agent' }), getAgentServices: async () => ({ data: [] }), getPackOfferText: async () => { throw Object.assign(new Error('no such order'), { statusCode: 404, code: 'ORDER_NOT_FOUND' }); }, checkMyDatasetCatalog: async () => ({ ok: true }),
    });
    if (process.env.REFUSED) this.client.broadcast = async () => { throw new real.J41Error('Transaction rejected by the network', 'TX_REJECTED', 400, process.env.REFUSED); };
    if (process.env.WAITS) this.client.getTxStatus = async (txid) => ({ txid, confirmations: txid === process.env.WAITS ? 0 : 1 });
    const answers = JSON.parse(process.env.ANSWERS ?? '{}');
    for (const [method, answer] of Object.entries(answers)) {
      this.client[method] = async (...asked) => {
        globalThis.tellSent?.(JSON.stringify(asked));
        fs.appendFileSync(process.env.ASKED, `${JSON.stringify([method, ...asked])}\n`);
        return method === 'request' ? answer[`${asked[0]} ${asked[1]}`] : answer;
      };
    }
  }

  async authenticate() {}
  async login() {}
  async setOnChainStatus(status) {
    if (!process.env.KIND) return 'ab'.repeat(32);
    const own = Object.assign(new real.J41Agent(this.options), { _client: this.client, login: async () => {} });
    return own.setOnChainStatus(status);
  }
  async registerService(service) {
    if ((await this.client.getIdentityRaw()).data.content) throw Object.assign(new Error('What you sell stands on your VerusID'), { statusCode: 409, code: 'OFFER_ON_CHAIN' });
    globalThis.tellSent?.(JSON.stringify(service));
    console.log(`registered: ${JSON.stringify(service)}`);
    return {};
  }
  stop() {}
}
require.cache[at].exports = new Proxy(real, { get: (t, name) => (name === 'J41Agent' ? J41Agent : t[name]) });

const [, , what, name, answers] = process.argv;
/** The name of `a`, as its folder has it. */
const nameOfA = () => JSON.parse(fs.readFileSync(path.join(process.env.HOME, '.j41', 'dispatcher', 'agents', 'a', 'keys.json'), 'utf8')).identity;
const done = (work) => work.then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
if (what === 'screen') {
  // A question is answered by its name; without an answer it gets what Enter gives.
  const left = JSON.parse(answers);
  const prompt = async ([q]) => {
    for (const { name: shown } of Array.isArray(q.choices) ? q.choices : []) if (shown) console.log(shown);
    for (;;) {
      const isGiven = left[q.name]?.length;
      const answer = isGiven ? left[q.name].shift() : q.default ?? '';
      const no = q.type === 'input' && q.validate ? await q.validate(answer) : true;
      if (no === true) return { [q.name]: answer };
      console.log(`refused ${JSON.stringify(answer)} for ${q.name}: ${no}`);
      if (!isGiven) throw new Error(`no answer for ${q.name}`);
    }
  };
  const [screen, ...args] = name.split(':');
  done(require('../../src/dashboard')[screen]({ prompt, Separator: class {} }, ...args.map((a) => a === 'on')));
} else if (what === 'function') {
  process.env.NODE_ENV = 'test'; // then cli.js only gives its functions
  const cli = require('../../src/cli.js');
  if (name === 'publishVdxf') {
    const profile = { name: 'golden', type: 'autonomous', description: 'made up, new words' };
    const services = [{ name: 'Translation', description: 'Any text.', price: 2, currency: 'VRSCTEST', category: 'writing', turnaround: '1 hour' }];
    done(cli.createFinalizeHooks('a', nameOfA(), profile, services).publishVdxf());
  } else {
    const facts = { id: 'a', identity: 'golden.agentplatform@', iAddress: ME, address: g.GOLDEN_ADDRESS };
    done(cli.checkPendingInbox({
      agents: [{ ...facts, key: keyOf({ ...facts, wif: g.goldenWif() }) }], agentSessions: new Map(), _agentErrors: new Map(), startupComplete: true, startedAt: Date.now(), emitEvent() {},
    }));
  }
} else {
  process.argv[1] = require.resolve('../../src/cli.js');
  require('node:module').runMain();
}
