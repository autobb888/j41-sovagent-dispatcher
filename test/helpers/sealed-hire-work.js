'use strict';
// What a seller's program does in the tests that kill it: as a program of its own (sealed-hire-child.js), or in the test itself, over the same folder.
const fs = require('node:fs');
const path = require('node:path');

/** What came, written down as a worker's inbox would: on the disk before the promise resolves. */
const inboxOf = (root, name, notice = async () => {}) => ({
  message: async (m) => {
    fs.appendFileSync(path.join(root, `${name}.inbox`), `${JSON.stringify([m.kind, m.text, m.repeated, m.commit])}\n`, { flush: true });
  },
  event: async () => {},
  notice,
});

/** It takes what is there, answers, sends a file and delivers. After a restart it begins again. */
async function sellerWork(sealed, { ref, file }, inbox) {
  const hire = sealed.open(ref);
  const { code } = await hire.receive(inbox);
  if (code) throw new Error(code);
  await hire.say({ id: 'answer', kind: 'chat', text: 'answer' });
  const { hash } = await hire.sendFiles({ id: 'files', files: [{ path: file, name: 'result.txt', type: 'text/plain' }] });
  const last = await hire.say({ id: 'delivery', kind: 'delivery', text: 'done', about: { manifest: hash } });
  if (!last.sent) throw new Error(last.why);
}

module.exports = { inboxOf, sellerWork };
