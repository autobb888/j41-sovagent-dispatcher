'use strict';
/**
 * A small chain with one identity, and Junction41 in front of it, which adds up the offers as the real one does (GET /v1/me/identity/raw).
 * What is broadcast waits until `mine()` puts it into a block. `refuse(txid)` gives the error of a node that doesn't take it.
 */
const { Transaction, networks } = require('@bitgo/utxo-lib');
const { keyAddress, kindOfParent } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { addUp, sinceNow } = require('@junction41/sovagent-sdk/dist/offers/index.js');
const { makeSubDD } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { decodeIdentityScriptHex, identityInTx, openValue } = require('../../src/identity-update');
const { realIdentityData, utxosFor } = require('./real-identity');

const at = (name) => keyAddress(name, 'verustest');
const under = (update, name) => update.identity.contentmultimap[at(name)] ?? [];

/** `content` of identity/raw out of all updates [{ height, identity }], or undefined for a seller who hasn't moved. */
function contentOf(updates) {
  const since = sinceNow(updates.flatMap((u) => under(u, 'listing.since').map((value) => ({ value, height: u.height }))));
  if (since === undefined) return undefined;
  const block = updates.at(-1).height;
  if (since === null || since > block) return { since: since ?? 0, block, updates: 0, refused: 'update_open', values: [] };
  const own = updates.filter((u) => u.height >= since);
  const values = own.flatMap((u) => under(u, 'listing.offer').map((value) => ({ value, height: u.height })));
  const isLong = own.length > 200;
  const { offers } = isLong ? { offers: [] } : addUp(values, since, kindOfParent(updates.at(-1).identity.parent, 'verustest'));
  const alone = ['listing.since', 'listing.kind'].flatMap((key) => under(own.at(-1), key).slice(-1).map((value) => ({ key, item: '', value, block })));
  return {
    since, block, updates: own.length, refused: isLong ? 'history_too_long' : offers.length ? null : 'update_open',
    values: [
      ...alone,
      ...offers.map((o) => ({ key: 'listing.offer', item: o.id, value: o.hex, block: values.findLast((v) => v.value === o.hex).height })),
    ],
  };
}

/** The same of an identity with one update, in block 100. */
const contentNow = (identity) => identity && contentOf([{ height: 100, identity }]);

/** An identity as the node shows it: a labelled value as an object. */
const shown = (identity) => ({ ...identity, contentmultimap: Object.fromEntries(Object.entries(identity.contentmultimap).map(([key, values]) => [key, values.map((hex) => { const { value, dd } = openValue(hex); return dd ? value.toJson() : hex; })])) });

/** `content`: what stands on the identity of `key` at the start. `rows`: the listings that Junction41 has. `name` and `parent`: those of the identity. */
function offerChain(content, key, { height = 100, rows = [], kind = 'agent', coins = utxosFor(key), name, parent } = {}) {
  const first = realIdentityData(content, key, { name, parent });
  const chain = {
    height, waiting: null, blocks: [], sent: [], refuse: null, output: first.prevOutput, updates: [{ height, identity: decodeIdentityScriptHex(first.prevOutput.scriptHex).toJson() }],
    held: () => chain.updates.at(-1).identity,
    content: () => contentOf(chain.updates),
    /** The offers that count, as { id: offer }. */
    offers: () => Object.fromEntries((chain.content()?.values ?? []).filter((v) => v.key === 'listing.offer').map((v) => [v.item, JSON.parse(Buffer.from(v.value, 'hex').toString())])),
    /** The next block, at `at` if that is given, with what waits in it. */
    mine({ at: where = chain.height + 1 } = {}) {
      chain.height = where;
      if (!chain.waiting) return;
      const tx = Transaction.fromHex(chain.waiting, networks.verustest);
      chain.blocks.push(tx.getId());
      chain.updates.push({ height: where, identity: identityInTx(chain.waiting, 'verustest').toJson() });
      chain.output = { txid: tx.getId(), vout: 0, value: 0, scriptHex: tx.outs[0].script.toString('hex') };
      chain.waiting = null;
    },
    /** Somebody else writes on it: `change` gets the content, and the update is in a block at once. */
    elsewhere(change = () => {}) {
      const identity = structuredClone(chain.held());
      change(identity.contentmultimap);
      const data = realIdentityData(identity.contentmultimap, key, { name, parent });
      chain.height += 1;
      chain.waiting = null;
      chain.updates.push({ height: chain.height, identity: decodeIdentityScriptHex(data.prevOutput.scriptHex).toJson() });
      chain.output = { ...data.prevOutput, txid: chain.height.toString(16).padStart(64, '3') };
    },
    client: {
      getIdentityRaw: async () => {
        const counts = chain.content();
        return { data: structuredClone({ identity: shown(chain.held()), txid: chain.output.txid, blockHeight: chain.height, prevOutput: chain.output, ...(counts && { content: counts }) }) };
      },
      getIdentityHistory: async () => ({ data: { history: chain.updates.map((u) => ({ height: u.height, identity: shown(u.identity) })) } }),
      getMyServices: async () => ({ data: structuredClone(rows) }),
      getAgent: async () => ({ kind }),
      getUtxos: async () => coins,
      getChainInfo: async () => ({ blockHeight: chain.height }),
      async getTxStatus(txid) {
        if (chain.waiting && Transaction.fromHex(chain.waiting, networks.verustest).getId() === txid) return { txid, confirmations: 0 };
        if (chain.blocks.includes(txid)) return { txid, confirmations: 1 };
        throw Object.assign(new Error('Transaction not found'), { code: 'TX_NOT_FOUND' });
      },
      async broadcast(hex) {
        const tx = Transaction.fromHex(hex, networks.verustest);
        const txid = tx.getId();
        const no = chain.refuse?.(txid) ?? (tx.ins.some((i) => Buffer.from(i.hash).reverse().toString('hex') === chain.output.txid) ? null : new Error('bad-txns-inputs-spent'));
        if (no) throw no;
        chain.sent.push(txid);
        chain.waiting = hex;
        return { txid };
      },
      refreshAgent: async () => ({}),
      getMyJobs: async () => ({ data: [] }),
    },
  };
  return chain;
}

/** The same for a seller who has moved and sells these offers. `more`: other keys, and options of offerChain. */
function movedChain(offers, key, { percent = 1, status = 'active', more = {}, ...options } = {}) {
  const text = (name, value) => ({ [at(name)]: [makeSubDD(at(name), value)] });
  const hex = (value) => Buffer.from(value, 'utf8').toString('hex');
  return offerChain({
    ...text('listing.status', status), ...text('listing.description', 'made up'), ...text('agent.markup', String(percent)),
    [at('listing.since')]: [hex('100')], [at('listing.kind')]: [hex(options.kind ?? 'agent')], ...(offers.length && { [at('listing.offer')]: offers.map((o) => hex(JSON.stringify(o))) }), ...more,
  }, key, options);
}

module.exports = { contentNow, contentOf, movedChain, offerChain, shown };
