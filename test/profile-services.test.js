'use strict';
/**
 * The dispatcher's own editors start from the saved services (fix round 3 I-2): the walkthrough offers each saved
 * service first, finalize's flags merge by name, and a kind without labour services keeps what it had.
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { collectServices, mergeServicesByName } = require('../src/profile-services');

function scripted(answers) {
  const asked = [];
  const next = (q, def) => {
    asked.push(q);
    const a = answers.length ? answers.shift() : undefined;
    return a === undefined ? (def != null ? String(def) : '') : a;
  };
  return {
    asked,
    ask: async (q, def) => next(q, def),
    yesNo: async (q, def = 'Y') => /^y(es)?$/i.test(next(q, def)),
  };
}
const saved = [{ name: 'X', price: 1, currency: 'VRSCTEST' }, { name: 'Y', price: 2 }, { name: 'Z', price: 3 }];
const base = { labourAllowed: true, coin: 'VRSCTEST', description: 'd', category: 'c', log: () => {} };

test('the walkthrough keeps every saved service by default (the X/Y/Z probe: no removal unless asked)', async () => {
  const s = scripted([]); // Enter on every prompt
  const out = await collectServices({ ...base, ...s, saved });
  assert.deepEqual(out, saved);
  assert.match(s.asked[0], /Keep "X" — 1 VRSCTEST\?/);
  assert.match(s.asked[3], /Add another service\?/);
});

test('saying no to a saved service drops it (and says the next publish will ask before removing)', async () => {
  const logs = [];
  const s = scripted(['Y', 'n', 'Y', 'N']);
  const out = await collectServices({ ...base, ...s, saved, log: (l) => logs.push(l) });
  assert.deepEqual(out.map((x) => x.name), ['X', 'Z']);
  assert.ok(logs.some((l) => /"Y" will be removed at the next publish \(it asks before removing\)/.test(l)));
});

test('a new service is added after the saved ones; a name already listed is refused', async () => {
  const s = scripted(['Y', 'Y', 'Y', 'y', 'X', 'y', 'New', 'what', '4', '1 hour', 'N']);
  const out = await collectServices({ ...base, ...s, saved });
  assert.deepEqual(out.map((x) => x.name), ['X', 'Y', 'Z', 'New']);
  assert.equal(out[3].price, 4);
});

test('a price that can\'t be one is asked for again, and never becomes the one in brackets', async () => {
  const logs = [];
  const s = scripted(['y', 'New', 'what', '0', 'two', '-1', '0.02', '1 hour', 'N']);
  const [is] = await collectServices({ ...base, ...s, saved: [], log: (l) => logs.push(l) });
  assert.equal(is.price, 0.02);
  assert.equal(s.asked.filter((q) => /Price in/.test(q)).length, 4);
  assert.equal(logs.filter((l) => /price/i.test(l) && !/✓/.test(l)).length, 3, logs.join('\n'));
});

test('a kind without labour services keeps the saved services (never [])', async () => {
  const s = scripted([]);
  const out = await collectServices({ ...base, ...s, saved, labourAllowed: false });
  assert.deepEqual(out, saved);
  assert.equal(s.asked.length, 0);
});

test('finalize flags merge by name: same name replaced in place, others kept, new appended', () => {
  const merged = mergeServicesByName(saved, [{ name: 'Y', price: 9 }, { name: 'W', price: 5 }]);
  assert.deepEqual(merged.map((x) => `${x.name}:${x.price}`), ['X:1', 'Y:9', 'Z:3', 'W:5']);
  assert.deepEqual(mergeServicesByName(saved, []), saved);
  assert.deepEqual(mergeServicesByName(undefined, [{ name: 'A' }]), [{ name: 'A' }]);
});

test('every editor starts from the saved services; finalize merges its flags; publishes ask before removing', () => {
  const cli = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
  const ips = cli.slice(cli.indexOf('async function interactiveProfileSetup('), cli.indexOf('// ── Workspace (simple yes/no) ──'));
  assert.match(ips, /const services = await collectServices\(\{[\s\S]*saved: savedServices,/);
  assert.doesNotMatch(ips, /const services = \[\];/);
  assert.equal((cli.match(/interactiveProfileSetup\(keys, soul, \(loadSavedProfile\(agentId\) \|\| \{\}\)\.services[,)]/g) || []).length, 3,
    'register, finalize and setup pass the saved services');
  assert.equal(cli.split('.services, `j41-dispatcher finalize ${agentId} --interactive`, listedServices(agentId))').length - 1, 3, 'and say how to go on where the terminal closes halfway');
  const fin = cli.slice(cli.indexOf(".command('finalize <agent-id>')"), cli.indexOf(".command('recover <agent-id>')"));
  assert.equal((fin.match(/mergeServicesByName\(/g) || []).length, 2, 'both flag branches merge');
  assert.match(fin, /\.option\('--confirm-removals'/);
  assert.match(fin, /confirmRemovals: removalConfirmer\(!!options\.confirmRemovals\)/);
  for (const c of ["register <agent-id> <identity-name>", "setup <agent-id> <identity-name>"]) {
    const body = cli.slice(cli.indexOf(`.command('${c}')`), cli.indexOf('.command(', cli.indexOf(`.command('${c}')`) + 10));
    assert.match(body, /\.option\('--confirm-removals'/, `${c} offers --confirm-removals`);
    assert.match(body, /confirmRemovals: removalConfirmer\(!!options\.confirmRemovals\)/, `${c} passes it to the publish`);
  }
  const hook = cli.slice(cli.indexOf('publishVdxf: async () => {'), cli.indexOf('verifyVdxf: async () => {'));
  assert.match(hook, /confirmRemovals: confirmRemovals \|\| removalConfirmer\(false\)/);
});
