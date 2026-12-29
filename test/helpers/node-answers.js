'use strict';
/** A Verus node that says again what a real one said (test/fixtures/node-payments.json, node-writes.json), and only to exactly the same questions. */
const assert = require('node:assert/strict');

const payments = () => structuredClone(require('../fixtures/node-payments.json').payments);

/** The recorded writes, each with the whole parameters that it was asked with. */
function writes() {
  const { iAddress, identityData, utxos, writes: all } = structuredClone(require('../fixtures/node-writes.json'));
  const put = (hex) => (key, v) => (v === '<hex>' ? hex : v === '<spent>' ? identityData.prevOutput.scriptHex : v);
  return Object.fromEntries(Object.entries(all).map(([name, w]) => [name, {
    ...w, params: { identityData, iAddress, utxos, network: 'verustest', ...w.params }, calls: JSON.parse(JSON.stringify(w.calls), put(w.hex)),
  }]));
}

/** The error of `node.call` when the node goes away. */
const gone = () => Object.assign(new Error('Your Verus node doesn\'t run.'), { code: 'NODE_OFF', wasSent: false });

/**
 * @param {{method: string, params: any[], answer?: any, no?: object}[]} calls - as they were recorded
 * @param {{change?: (method: string, answer: any, n: number) => any, goneAt?: number, anyQuestion?: boolean}} [o] `change` has its hands on an answer (`n`: which one of
 *   this method, from 0) and gives the new one, or nothing. `goneAt`: the node is away from this call on
 * @returns {Function} `call`, with what it was asked in `call.asked`
 */
function replay(calls, { change = () => {}, goneAt = Infinity, anyQuestion = false } = {}) {
  const asked = [];
  const call = async (method, params) => {
    if (method === 'listlockunspent') return []; // not recorded: nothing is locked in it
    const n = asked.filter((a) => a.method === method).length;
    const at = asked.push({ method, params }) - 1;
    if (at >= goneAt) throw gone();
    const its = calls.filter((c) => c.method === method);
    const said = anyQuestion ? its[n] ?? its.at(-1) : calls[at];
    assert.ok(said, `the node was asked for ${method}, and nothing is recorded`);
    if (!anyQuestion) assert.deepEqual({ method, params: JSON.parse(JSON.stringify(params)) }, { method: said.method, params: said.params });
    if (said.no) throw Object.assign(new Error(said.no.message), said.no);
    const answer = structuredClone(said.answer);
    return change(method, answer, n) ?? answer;
  };
  return Object.assign(call, { asked, methods: () => asked.map((a) => a.method) });
}

module.exports = { payments, writes, replay, gone };
