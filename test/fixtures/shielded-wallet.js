'use strict';
// Preloaded into `pay-shielded` and `shield-proof` by their tests: a shielded account with one note, a prover that takes no minute, and a
// lightwalletd that is the fake Junction41 (POST /lwd). What is planned, checked, noted and reported is the command's own.
const Module = require('node:module');
const real = Module._load;
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { rawTx } = require('../helpers/raw-tx');
const HEX = 'ab'.repeat(43);
class LightwalletdClient {
  async getLatestHeight() { return Number(process.env.LWD_HEIGHT || 1000); }
  async sendTransaction(hex) {
    const r = await fetch(`${process.env.J41_API_URL}/lwd`, { method: 'POST', body: JSON.stringify({ hex }), headers: { 'Content-Type': 'application/json' } });
    return r.ok ? { errorCode: 0 } : { errorCode: -25, errorMessage: 'the spend was rejected' };
  }
  close() {}
}
function proves() {
  if (process.env.PROVED) fs.appendFileSync(process.env.PROVED, 'x');
  if (process.env.PROOF_FAILS) throw new Error('the proof failed');
}
const sapling = {
  verifyCanonicalParams: async () => {},
  deriveSaplingAccount: async () => ({ extskHex: 'cd'.repeat(169) }),
  // It spends the note it is told to. The outputs can be read from what comes behind it, and no two of them are the same.
  // PROVED: a file with one letter for each proof. PROOF_FAILS: there is none.
  buildShieldedSpend: async (_lwd, _prove, { note, transparentOutputs, expiryHeight }) => (proves(), { hex: rawTx({ notes: [createHash('sha256').update(`${note.txid}:${note.outputIndex}`).digest('hex')], last: expiryHeight }).rawhex + Buffer.from(JSON.stringify({ outs: transparentOutputs.map((o) => [o.scriptHex, String(o.valueSats)]), at: process.hrtime.bigint().toString() })).toString('hex') }),
};
const fakes = {
  './shield-live': (m) => ({
    ...m, readStoredAccount: () => ({ seedHex: 'ef'.repeat(64) }), ensureParams: async () => ({ ok: true }), readParams: () => ({}),
    // NOTES: their numbers. The wallet takes the smallest that is enough, and that is the first.
    scanNotes: async () => ({ notes: [...(process.env.NOTES || '1')].map((n, i) => ({ txid: n.repeat(64), outputIndex: 1, valueSats: 900_000_000 + i, height: 4 })) }),
    loadLibrary: async () => ({ sapling, LightwalletdClient }),
    liveShieldProof: async ({ key }) => ({ ok: false, code: 'NOTHING_PROVED', by: key.address }), // the real one would fetch its parameters from the internet
  }),
  './z-address-run': (m) => ({ ...m, readLocalZAddress: async () => ({ ok: true, addressHex: HEX, changeAddress: 'zs1testchange', birthdayHeight: 1 }) }),
};
const made = {};
Module._load = function load(request, ...more) {
  const m = real.call(this, request, ...more);
  if (!fakes[request]) return m;
  made[request] ||= fakes[request](m);
  return made[request];
};
