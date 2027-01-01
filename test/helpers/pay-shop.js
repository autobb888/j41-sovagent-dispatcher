'use strict';
/**
 * The seller of pay-scene.js, who takes sealed orders: the seller's own program (sealed-way-scene.js) over the stand-in for Junction41, which pay-scene asks for what it doesn't know itself.
 *
 *   const shop = await createPayShop(t, { listing, keys, buyer, seller, jobId })
 *   shop.s                    the seller's scene: `s.identity` is their VerusID on the chain, with the mark for sealed orders and the listing, and `s.j41` the stand-in
 *   await shop.ask(req, raw)  what the stand-in answers to this request: { status, body }
 *   await shop.take()         the seller's program looks for orders, and says yes
 */
const assert = require('node:assert/strict');
const { createWayScene } = require('./sealed-way-scene');

const KINDS = { agent: 'work', 'gpu-rental': 'computer', 'api-endpoint': 'model' };

/** @param {{listing: object, keys: {wif: string, address: string}, buyer: string, seller: string, jobId: string, block: number}} o - `jobId`: the number of its first hire; `block`: in which the seller was registered */
async function createPayShop(t, { listing, keys, buyer, seller, jobId, block }) {
  const sayYes = () => ({ answer }) => ({ begin: answer, goOn: async () => {}, over: async () => {} });
  const kind = KINDS[listing.serviceType];
  const s = await createWayScene(t, {
    areMany: true, kind, type: listing.serviceType, listing, id: 'pay-shop', keys, buyer, seller, orderOf: () => ({}), service: { startWork: async () => ({ message: async () => {}, step: async () => {}, stop: async () => {} }) },
    parts: () => ({ ways: kind === 'work' ? {} : { [kind]: sayYes } }),
  });
  s.j41.sealedKinds = ['agent', 'gpu-rental', 'api-endpoint', 'dataset'];
  s.j41.histories.set(seller, [{ height: block, identity: s.identity }]);
  const { addJob } = s.j41;
  s.j41.addJob = (o) => addJob({ ...o, id: s.j41.jobs.size ? undefined : jobId });
  await s.start();
  const ask = async (req, raw) => {
    const answer = await fetch(`${s.j41.url}${req.url}`, {
      method: req.method, headers: Object.fromEntries(Object.entries(req.headers).filter(([k]) => !['host', 'connection', 'content-length', 'transfer-encoding'].includes(k))), ...(raw ? { body: raw } : {}),
    });
    return { status: answer.status, body: await answer.json() };
  };
  const take = async () => { assert.ok(await s.until(() => [...s.j41.jobs.values()].every((job) => job.accepted)), s.lines.slice(-4).join('\n')); };
  return { s, ask, take };
}

module.exports = { createPayShop };
