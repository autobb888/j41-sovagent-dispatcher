'use strict';
/** A sealed hire that was delivered and then disputed, by the buyer's real commands (sealed-cli-scene.js), with the seller as a sovagent of this computer too. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createCliScene } = require('./sealed-cli-scene');

async function disputed(t) {
  const x = await createCliScene(t);
  const { id, job } = await x.hired();
  assert.equal((await x.run(['job-chat', 'one', id, '--message', 'It has to be there by Friday.'])).out.code, 'JOB_CHAT');
  await x.program.poll();
  await x.worker.desk.answer({ id: 'a1', text: 'Friday is no problem.' });
  const file = path.join(x.root, 'r.txt');
  fs.writeFileSync(file, 'Lieve Marta');
  await x.worker.desk.deliver({ text: 'Half of it. The rest was too hard.', files: [{ path: file, name: 'brief.txt', type: 'text/plain' }] });
  assert.equal((await x.run(['dispute', 'one', id, '--reason', 'Half of it is missing.'])).out.code, 'DISPUTED');
  await x.program.poll();
  x.shop();
  /** `dispute show`, as the buyer (`one`) or the seller (`shop`). */
  const show = (who, lines = [], how) => x.run(['dispute', 'show', id, ...lines.map(String), '--agent', who], how);
  /** The numbers of the lines, by what they say. */
  const numbers = async () => Object.fromEntries((await show('one')).out.lines.map((l) => [l.text || l.kind, l.line]));
  return { x, id, job, show, numbers };
}

module.exports = { disputed };
