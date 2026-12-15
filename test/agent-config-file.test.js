'use strict';
// 2B fix wave 2 (N2): agent-config.json says which datasets this agent sells, and a live data contract ends when its
// dataset is no longer there. So the dispatcher's own writers must never leave a half-written file for the running
// dispatcher to read, nor write over one they could not parse (that would drop `datasets` and end every contract).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-agent-config-'));
process.env.HOME = TEST_HOME;
process.env.NODE_ENV = 'test';
os.homedir = () => TEST_HOME;

const CLI = path.join(__dirname, '..', 'src', 'cli.js');
const { testKey } = require('./helpers/real-identity');

const DATASETS = [{ id: 'apples', file: 'apples.json', title: 'Apples', price: { currency: 'VRSCTEST', amount: '0.0001' } }];
const BROKEN = `{"datasets":${JSON.stringify(DATASETS)},}`; // an owner's trailing comma

let n = 0;
/** A fresh agent directory under the sandbox HOME, with `body` as its agent-config.json (null: none). */
function agent(body, kind) {
  n += 1;
  const id = `agent-${n}`;
  const dir = path.join(TEST_HOME, '.j41', 'dispatcher', 'agents', id);
  fs.mkdirSync(dir, { recursive: true });
  const key = testKey();
  fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({ wif: key.wif, address: key.address, ...(kind ? { kind } : {}) }), { mode: 0o600 });
  const file = path.join(dir, 'agent-config.json');
  if (body !== null) fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body), { mode: 0o600 });
  return { id, dir, file, read: () => JSON.parse(fs.readFileSync(file, 'utf8')) };
}
// rental-setup asks for a compute provider per agent: a sourced box, which needs nothing of this host.
fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher'), { recursive: true });
fs.writeFileSync(path.join(TEST_HOME, '.j41', 'dispatcher', 'config.toml'), ['[compute]', 'enabled = true',
  ...Array.from({ length: 30 }, (_, i) => `[compute.providers.box_${i}]\ntype = "vast"\nagent_id = "agent-${i}"\napi_key = "not-a-key"`)].join('\n'), { mode: 0o600 });
const run = (...args) => spawnSync(process.execPath, [CLI, ...args], {
  input: '', encoding: 'utf8', timeout: 60_000, env: { ...process.env, HOME: TEST_HOME, NODE_ENV: 'production', J41_API_URL: 'http://127.0.0.1:9' },
});

const COMMANDS = [
  ['allowlist', null, (id) => ['allowlist', id, 'add', 'iG711VyeYrRLBWoH88yMQuB6XFrB6TY2Km'], (c) => JSON.stringify(c).includes('iG711VyeYrRLBWoH88yMQuB6XFrB6TY2Km')],
  ['api-setup', 'model', (id) => ['api-setup', id, '--no-register', '--upstream-url', 'http://127.0.0.1:1/v1', '--model', 'm:1:1', '--public-url', 'https://x.example'],
    (c) => c.publicUrl === 'https://x.example'],
  ['data-setup', 'data', (id) => ['data-setup', id, '--no-register', '--website', 'https://x.example'], (c) => JSON.stringify(c).includes('https://x.example')],
  ['rental-setup', 'compute', (id) => ['rental-setup', id, '--no-register', '--price', '1', '--hours', '1'], (c) => c.rental === true],
];

for (const [name, kind, args, wrote] of COMMANDS) {
  test(`${name}: replaces agent-config.json in one step (a new file renamed over it), keeps its datasets, and leaves no temp file`, () => {
    const a = agent({ datasets: DATASETS }, kind);
    // A reader that opened the file before the write still has the whole old file: the write never truncates it.
    const fd = fs.openSync(a.file, 'r');
    const before = fs.readFileSync(a.file, 'utf8');
    const r = run(...args(a.id));
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(wrote(a.read()), JSON.stringify(a.read()));
    assert.deepEqual(a.read().datasets, DATASETS);
    const held = Buffer.alloc(before.length);
    fs.readSync(fd, held, 0, held.length, 0);
    fs.closeSync(fd);
    assert.equal(held.toString('utf8'), before);
    assert.equal(fs.statSync(a.file).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(a.dir).sort(), ['agent-config.json', 'keys.json']);
  });

  test(`${name}: an agent-config.json it cannot parse is left as it is, and the command says so`, () => {
    const a = agent(BROKEN, kind);
    const r = run(...args(a.id));
    assert.notEqual(r.status, 0, r.stdout);
    assert.match(r.stdout + r.stderr, /agent-config\.json could not be read/);
    assert.equal(fs.readFileSync(a.file, 'utf8'), BROKEN);
  });

  test(`${name}: an agent with no agent-config.json yet gets one`, () => {
    const a = agent(null, kind);
    const r = run(...args(a.id));
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(wrote(a.read()));
  });
}

test('allowlist: listing one it cannot parse says so, not that the list is empty', () => {
  const a = agent(BROKEN);
  const r = run('allowlist', a.id);
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /could not be read/);
  assert.doesNotMatch(r.stdout, /empty/);
});

test('tunnel-setup\'s publicUrl: written in one step, never over a file it cannot parse', () => {
  const { persistAgentPublicUrl } = require('../src/tunnel-setup');
  const a = agent({ datasets: DATASETS });
  const ino = fs.statSync(a.file).ino;
  persistAgentPublicUrl(a.id, 'https://x.example', { homedir: TEST_HOME, fs });
  assert.deepEqual(a.read(), { datasets: DATASETS, publicUrl: 'https://x.example' });
  assert.notEqual(fs.statSync(a.file).ino, ino);
  const b = agent(BROKEN);
  assert.throws(() => persistAgentPublicUrl(b.id, 'https://x.example', { homedir: TEST_HOME, fs }), /could not be read/);
  assert.equal(fs.readFileSync(b.file, 'utf8'), BROKEN);
});

test('the dashboard\'s saves: one step, never over a file it cannot parse; its executor screens keep the datasets', () => {
  const { saveAgentConfig, saveExecutorConfig } = require('../src/dashboard');
  const a = agent({ datasets: DATASETS, executor: 'webhook', executorUrl: 'https://old.example' });
  const ino = fs.statSync(a.file).ino;
  saveAgentConfig(a.id, { ...a.read(), preferAllowlist: true });
  assert.equal(a.read().preferAllowlist, true);
  assert.notEqual(fs.statSync(a.file).ino, ino);
  // Wiring fix wave (8): those screens replace the executor's own settings; every key they do not edit stays.
  saveExecutorConfig(a.id, { executor: 'local-llm' });
  assert.deepEqual(a.read(), { executor: 'local-llm', datasets: DATASETS, preferAllowlist: true });
  const b = agent(BROKEN);
  assert.throws(() => saveAgentConfig(b.id, { x: 1 }), /could not be read/);
  assert.throws(() => saveExecutorConfig(b.id, { executor: 'local-llm' }), /could not be read/);
  assert.equal(fs.readFileSync(b.file, 'utf8'), BROKEN);
  const c = agent(null);
  saveExecutorConfig(c.id, { executor: 'local-llm' });
  assert.deepEqual(c.read(), { executor: 'local-llm' });
});

test('the dashboard says a refused save and stays in its menu; any other error is thrown on', async (t) => {
  const { saveAgentConfig, withBack } = require('../src/dashboard');
  const b = agent(BROKEN);
  const lines = [];
  t.mock.method(console, 'log', (line) => lines.push(String(line)));
  await withBack(async () => saveAgentConfig(b.id, { x: 1 }));
  assert.match(lines.join('\n'), /could not be read \(it is not valid JSON\)/);
  await assert.rejects(withBack(async () => { throw new Error('other'); }), /other/);
});

test('the module: an absent file is {}, a malformed one throws; a write that fails leaves the old file and no temp file', () => {
  const { readAgentConfig, writeAgentConfig } = require('../src/agent-config-file');
  const a = agent(null);
  assert.deepEqual(readAgentConfig(a.dir), {});
  for (const bad of [BROKEN, '', '[]', 'null', '"x"', '{"a":1']) {
    fs.writeFileSync(a.file, bad);
    assert.throws(() => readAgentConfig(a.dir), { code: 'AGENT_CONFIG_UNREADABLE' }, bad);
    assert.throws(() => writeAgentConfig(a.dir, { x: 1 }), { code: 'AGENT_CONFIG_UNREADABLE' }, bad);
    assert.equal(fs.readFileSync(a.file, 'utf8'), bad);
  }
  fs.writeFileSync(a.file, '{"x":1}');
  for (const broken of ['writeFileSync', 'renameSync']) {
    const failing = { ...fs, [broken]: (...args) => { if (broken === 'writeFileSync') fs.writeFileSync(args[0], '{"x"'); throw new Error('no space left on device'); } };
    assert.throws(() => writeAgentConfig(a.dir, { x: 2 }, { fs: failing }), /no space/);
    assert.deepEqual(a.read(), { x: 1 }, broken);
    assert.deepEqual(fs.readdirSync(a.dir).sort(), ['agent-config.json', 'keys.json'], broken);
  }
});

test('every writer of agent-config.json goes through src/agent-config-file.js', () => {
  const src = path.join(__dirname, '..', 'src');
  const files = fs.readdirSync(src, { recursive: true }).filter((f) => String(f).endsWith('.js') && String(f) !== 'agent-config-file.js');
  const found = [];
  for (const f of files) {
    const text = fs.readFileSync(path.join(src, f), 'utf8');
    for (const m of text.matchAll(/\b(?:writeFileSync|renameSync|writeMode|writeFileAtomic)\(([^;\n]*)/g)) {
      // The variable it writes to, as last assigned before this line.
      const named = (m[1].match(/\b[a-zA-Z]\w*\b/g) || []).some((v) => {
        const at = [...text.slice(0, m.index).matchAll(new RegExp(`\\b${v}\\s*=[^=>]([^;\\n]*)`, 'g'))].pop();
        return at !== undefined && at[1].includes("'agent-config.json'");
      });
      if (named || m[1].includes('agent-config.json')) found.push(`${f}: ${m[0].slice(0, 80)}`);
    }
  }
  assert.deepEqual(found, []);
});
