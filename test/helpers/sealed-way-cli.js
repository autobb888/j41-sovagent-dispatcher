'use strict';
/**
 * The buyer's real commands (sealed-cli-scene.js) against the seller of a computer or a model (sealed-computer-scene.js, sealed-model-scene.js): each command is a process of its own, and the
 * stand-in for Junction41 between them can read nothing. `x.s` is the seller's scene; what it orders by itself (`s.order`, `s.hired`) lies in the folder that the commands work in.
 */
const fs = require('node:fs');
const path = require('node:path');
const { keepSeller } = require('../../src/seller-address');
const { createCliScene, BUYER, SELLER } = require('./sealed-cli-scene');

/** @param {() => Promise<object>} make - the seller's scene. `kind`: what Junction41 calls such a sovagent */
async function createWayCli(t, make, { kind, ...o } = {}) {
  const x = await createCliScene(t, { ...o, base: make });
  const { s, dir, agentDir } = x;
  fs.symlinkSync(agentDir, path.join(s.root, 'buyer'));
  Object.assign(x, { sellerKind: kind, listing: { ...s.listing, price: Number(s.listing.price) } });
  /** Hired without the command `hire`, as far as the seller's program goes by itself. */
  x.has = async (its) => {
    const hired = await s.hired(its);
    keepSeller(dir, hired.job.id, { ok: true, who: SELLER, name: 'shop.agentplatform.VRSCTEST@', amount: Number(hired.job.line.amount) });
    return hired;
  };
  return x;
}

module.exports = { createWayCli, BUYER, SELLER };
