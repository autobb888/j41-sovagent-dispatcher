'use strict';
/**
 * A folder of a dispatcher from before our own signing code became a package of its own: three sovagents, no word on who signs, and an open hire. Real
 * dispatchers and workers (helpers/standin-j41.js), and the real commands of a buyer.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { LIGHT } = require('../src/signer/light-package');
const { scene, JOB } = require('./helpers/pay-scene');
const { createStandin, until } = require('./helpers/standin-j41');

const ID = 'aaaaaaaa-1111-4111-8111-111111111111';
const BLOCK = `❌ Not started. Say who signs for your 3 sovagents from now on, because our own signing code isn't part of the dispatcher any more:
   a Verus node of your own, the usual way:    j41-dispatcher signing full
   or our own code as before, fetched for it:  j41-dispatcher signing light
   Nothing is lost. Hires that are open wait until you start again, and their time runs on. If you have some, call
   signing light and start first, and then signing full while it runs.
`;
const SAYS_WHAT_TO_DO = /Say who signs for your sovagent from now on, because our own signing code isn't part of the dispatcher any more:[\s\S]*j41-dispatcher signing full[\s\S]*j41-dispatcher signing light[\s\S]*Nothing was signed\./;
const NOT_HERE = { J41_LIGHT_FETCHED: '1' }; // as an installed dispatcher: the one of this checkout doesn't count

/** What `fetchLight` leaves behind. */
function putLight(dir) {
  const at = path.join(dir, 'light-signer', LIGHT.version, 'index.js');
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.copyFileSync(path.join(__dirname, '..', 'packages', 'light-signer', 'index.js'), at);
}
/** Every file in a folder, with its content as a hash and when it was written. */
const everything = (dir) => Object.fromEntries(fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => path.join(f.parentPath, f.name)).sort()
  .map((f) => [path.relative(dir, f), `${crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')} ${fs.statSync(f).mtimeMs}`]));

test('an update over an open hire: `start` stops with what to do, changes nothing and asks nobody; once the code is there the hire goes on and is delivered', async (t) => {
  const s = await createStandin({ agents: [{ id: 'agent-1' }, { id: 'agent-2' }, { id: 'agent-3' }] });
  t.after(() => s.close());
  const answersTo = (text) => s.seller(ID).filter((said) => said === `Answer to: ${text}`).length;
  const before = await s.start();
  s.addJob(ID);
  await until('the first work', () => answersTo('Write a haiku about rain') > 0, 45_000);
  await before.stop();
  assert.deepEqual(s.read('reactivation-queue.json').map((e) => e.job.id), [ID]);

  s.st.env = NOT_HERE;
  const files = everything(s.home);
  const asked = s.st.calls.length;
  for (const args of [['start'], ['start', '--dev-unsafe']]) assert.deepEqual(await s.cli(...args), { code: 1, out: BLOCK }, args.join(' '));
  assert.deepEqual(everything(s.home), files);
  assert.equal(s.st.calls.length, asked, 'Junction41 wasn\'t asked');

  putLight(s.dir);
  await s.start();
  s.buyerSays(ID, 'One about snow, please');
  await until('the hire to go on', () => answersTo('One about snow, please') > 0, 45_000);
  const r = await s.cli('ctl', 'shutdown', '--finish');
  assert.equal(r.code, 0, r.out);
  await until('the delivery', () => s.calls('deliverJob', ID).length > 0, 45_000);
  assert.equal(answersTo('Write a haiku about rain'), 1);
});

/** Commands that need a signature sooner or later, a login at Junction41 for most of them. */
const SIGN = [
  ['pay', 'agent-1', JOB, '--yes'], ['hire', 'agent-1', 'shop.agentplatform@', '--yes'], ['complete', 'agent-1', JOB, '--yes'], ['review', 'agent-1', JOB, '--rating', '5', '--yes'],
  ['extend', 'agent-1', JOB, '--amount', '1', '--yes'], ['cancel', 'agent-1', JOB, '--yes'], ['dispute', 'agent-1', JOB, '--reason', 'late', '--yes'], ['send-back', 'agent-1', JOB, '--reason', 'half', '--yes'],
  ['end-session', 'agent-1', JOB, '--reason', 'done', '--yes'], ['pay-rework', 'agent-1', JOB, '--yes'], ['access', 'agent-1', 'shop.agentplatform@'], ['job-chat', 'agent-1', JOB],
  ['inbox', 'agent-1'], ['deactivate', 'agent-1', '--yes'], ['activate', 'agent-1'], ['sales-mode', 'agent-1', 'invite'], ['decline', 'agent-1', JOB], ['accept-job', 'agent-1', JOB],
  ['update-profile', 'agent-1', '--description', 'x'], ['my-bounties', 'agent-1'], ['z-address', 'agent-1', '--yes'], ['pay-shielded', 'agent-1', JOB, '--yes'],
  ['shield-proof', 'agent-1', '--amount', '1', '--yes'], ['reactivate', 'agent-1', JOB, '--yes'],
];
/** Commands that sign nothing. */
const SIGN_NOT = [['status'], ['doctor'], ['signing'], ['node', 'status'], ['refunds', 'list'], ['data-purchases', 'agent-1']];

test('each command that signs says the two commands, notes nothing and sends nothing; those that sign nothing work', async (t) => {
  const { s, home, url } = await scene(t);
  const dir = path.join(home, '.j41', 'dispatcher');
  fs.writeFileSync(path.join(dir, 'config.toml'), '[platform]\nnetwork = "verustest"\n');
  const { NODE_ENV: _, ...parent } = process.env;
  const run = (args) => new Promise((resolve) => {
    execFile(process.execPath, [path.join(__dirname, '..', 'src', 'cli.js'), ...args], { timeout: 60_000, env: { ...parent, HOME: home, J41_API_URL: url, J41_CHAIN_RPC_URL: `${url}/chain`, J41_ALLOW_INSECURE: '1', ...NOT_HERE } },
      (e, out, err) => resolve({ code: e ? e.code : 0, said: `${out}${err}` })).stdin.end();
  });
  const files = everything(dir);
  const wrong = [];
  for (const args of SIGN) {
    const { code, said } = await run(args);
    if (code === 0 || !SAYS_WHAT_TO_DO.test(said)) wrong.push(`${args.join(' ')}: ${code}\n${said}`);
    if (JSON.stringify(everything(dir)) !== JSON.stringify(files)) { wrong.push(`${args.join(' ')} wrote`); break; }
  }
  assert.deepEqual(wrong, []);
  assert.deepEqual([s.broadcasts, s.shielded, s.reported, s.ordered], [[], [], [], []]);
  for (const args of SIGN_NOT) {
    const { said } = await run(args);
    assert.doesNotMatch(said, /Nothing was signed|LIGHT_NOT_HERE|Error:/, args.join(' '));
    assert.ok(said.length > 10, args.join(' '));
  }
});
