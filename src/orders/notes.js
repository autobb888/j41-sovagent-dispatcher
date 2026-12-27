'use strict';
/**
 * The seller's signed notes of what was used of a pack (J41-USED). A pack that is used up, over or stopped gets one, and so does a buyer who
 * says that nobody answers. A note that is due stands in the order's file first, and is sent until Junction41 has it.
 */
const { buildPackUsed } = require('@junction41/sovagent-sdk/dist/packs/index.js');
const { orderNo } = require('./errors');

/** When a note that wasn't taken goes out again: each time after twice as long. */
const AGAIN_MS = { first: 60_000, most: 6 * 3600_000 };

function createNotes({ store, watched, agents, client, signer, say, now }) {
  const tries = new Map(); // code → { at, wait }: when the next one goes out
  const sending = new Map();

  /** The last note of a pack: it ends here and now. Gives the order as it is then. */
  function end(code, state) {
    const order = store.change(code, (is) => (is?.state === 'open' ? { ...is, state, note: { state } } : undefined));
    if (order?.note) send(code);
    return order;
  }

  /** Sends the note that is due. true: Junction41 has it, or has the last one of this pack already. */
  async function sendNow(code) {
    const order = store.read(code);
    if (!order?.note) return true;
    const agent = agents().find((a) => a.id === order.agent);
    if (!agent) return false;
    const { state } = order.note;
    const taken = () => { store.change(code, (is) => (is.note?.state === state ? { ...is, note: null } : undefined)); return true; };
    try {
      const j41 = await client(agent);
      const { text, ts } = await j41.getUsedText(code, { used: order.used, state });
      if (text !== buildPackUsed({ code, units: order.units, used: order.used, state, ts })) throw Object.assign(new Error('another text'), { code: 'ANOTHER_TEXT' });
      const signature = await (await signer(agent)).signUsed(text, order.text);
      await j41.signUsed(code, { used: order.used, state, ts, signature });
      return taken();
    } catch (e) {
      if (orderNo(e).code === 'ORDER_ENDED') return taken();
      if (e?.code === 'USED_BEFORE') { // the file is an older copy: what this sovagent signed before counts
        const had = (await (await client(agent)).getOrder(code).catch(() => null))?.used?.used;
        if (Number.isInteger(had)) store.change(code, (is) => ({ ...is, used: Math.min(is.units, Math.max(is.used, had)) }));
      }
      say(code, `its note of what was used wasn't taken (${String(e?.code ?? e?.name).slice(0, 60)}). It goes out again by itself.`);
      return false;
    }
  }
  function send(code) {
    if (sending.has(code)) return sending.get(code);
    watched.add(code);
    const its = sendNow(code).catch(() => false).then((isSent) => {
      sending.delete(code);
      if (isSent) { tries.delete(code); return true; }
      const wait = Math.min(AGAIN_MS.most, (tries.get(code)?.wait ?? AGAIN_MS.first / 2) * 2);
      tries.set(code, { at: now() + wait, wait });
      return false;
    });
    sending.set(code, its);
    return its;
  }

  /** Looks at the packs that run: whose days are over, and which note is still to be sent. Asks nobody else. */
  function look() {
    for (const code of watched) {
      let order;
      try { order = store.read(code); } catch { continue; } // its disk; the next look tries again
      if (order?.state === 'open' && now() >= order.endsAt) order = end(code, 'over');
      if (order?.note) { if (now() >= (tries.get(code)?.at ?? 0)) send(code); } else if (order?.state !== 'open') { watched.delete(code); tries.delete(code); }
    }
  }

  return { end, send, look };
}

module.exports = { createNotes };
