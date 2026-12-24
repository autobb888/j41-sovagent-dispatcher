'use strict';
/**
 * A private chain of real Verus nodes in the place of node.js, for `createRig({ node })`. The chain, the name `agentplatform@` and the identities under
 * it are there before: J41_RIG_CHAIN names a JSON file with them, { url, user, password, fees, platform: {iAddress, address}, ids: { sue: {iAddress, address,
 * wif}, … } }. The node's wallet has the keys and some money.
 *
 * What real blocks can't do here: go on by an hour, take back a transaction. A run with it waits for its blocks.
 */
const fs = require('node:fs');

async function realNode(file) {
  const is = JSON.parse(fs.readFileSync(file, 'utf8'));
  const authorization = `Basic ${Buffer.from(`${is.user}:${is.password}`).toString('base64')}`;
  const rpc = async (method, ...params) => {
    const got = await fetch(is.url, { method: 'POST', headers: { authorization }, body: JSON.stringify({ id: 1, method, params }) });
    const { result, error } = JSON.parse(await got.text());
    if (error) throw Object.assign(new Error(`${method}: ${error.message}`), { code: error.code });
    return result;
  };
  const rest = (ms) => new Promise((r) => { setTimeout(r, ms); });
  const work = [];
  const mined = async (txid) => { for (;;) { const tx = await rpc('getrawtransaction', txid, 1).catch(() => null); if (tx?.confirmations > 0) return; await rest(1000); } };
  const cannot = (what) => () => { throw new Error(`a real chain can't ${what}`); };
  return {
    rpc, url: is.url, port: Number(new URL(is.url).port), user: is.user, password: is.password, platform: is.platform, from: await rpc('getblockcount'),
    /** One of the identities that are there. Its content is written with a real identity update: `settled` waits for it. */
    addIdentity(name, { contentmultimap = {} } = {}) {
      if (name === 'platformfees') return { address: is.fees };
      const id = is.ids[name];
      if (!id) throw new Error(`the private chain has no ${name}`);
      // One after the other is in a block: the node paid for a second one with the coin of the first.
      const before = work.at(-1);
      const isWritten = (async () => {
        await before;
        const { identity } = await rpc('getidentity', id.iAddress);
        await mined(await rpc('updateidentity', { name, parent: identity.parent, primaryaddresses: identity.primaryaddresses, minimumsignatures: 1, contentmultimap }));
      })();
      isWritten.catch(() => {}); // `settled` says it
      work.push(isWritten);
      return { identity: `${name}.agentplatform@`, ...id };
    },
    /** Everybody got coins when the chain was made, and each run spends some: who has too few gets more, from the platform's. */
    fund(address, coins) {
      const before = work.at(-1);
      const isSent = (async () => {
        await before;
        const has = (await rpc('listunspent', 1, 9_999_999, [address])).reduce((sum, u) => sum + u.amount, 0);
        if (has >= Math.min(coins, 4)) return;
        const opid = await rpc('sendcurrency', is.platform.address, [{ address, amount: Math.min(coins, 5) }]);
        for (;;) {
          const [op] = await rpc('z_getoperationstatus', [opid]);
          if (op.status === 'success') { await mined(op.result.txid); return; }
          if (op.status === 'failed') throw new Error(`sendcurrency: ${op.error.message}`);
          await rest(500);
        }
      })();
      isSent.catch(() => {});
      work.push(isSent);
    },
    everyBlock() {},
    settled: () => Promise.all(work),
    minePast: cannot('let time pass'), mine: cannot('make a block now'),
    async close() {},
  };
}

module.exports = { realNode };
