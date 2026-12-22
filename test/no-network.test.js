'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const GUARD = path.join(__dirname, 'helpers', 'no-network.js');
// 192.0.2.1 is an address for documents: nothing answers there, so without the guard this would wait, and not be refused.
const AWAY = '192.0.2.1';
/** A program that connects, and says what came of it. */
const tries = (how) => `const say = (w) => { console.log(w); process.exit(); }; setTimeout(say, 10_000, 'waits'); ${how}`;
/** A lookup that names this address, as a program has one that checked an address before. */
const pinnedTo = (ip) => `lookup: (name, o, done) => (o.all ? done(null, [{ address: '${ip}', family: 4 }]) : done(null, '${ip}', 4))`;
const BY_NET = tries(`require('net').connect(8099, '${AWAY}').on('error', (e) => say(e.code + ' ' + e.message)).on('connect', () => say('connected'));`);

/** Runs it as `npm test` does: the guard is preloaded, whoever was preloaded before. */
function start(code) {
  const { NODE_OPTIONS: _, ...clean } = process.env;
  return childProcess.spawnSync(process.execPath, ['--require', GUARD, '-e', code], { env: { ...clean, J41_TEST_FILE: 'test/no-network.test.js' }, encoding: 'utf8', timeout: 20_000 });
}

test('a connection to another computer is refused, and the test is named', () => {
  const ways = {
    net: BY_NET,
    'net, with an object': tries(`require('net').connect({ port: 8099, host: '${AWAY}' }).on('error', (e) => say(e.code + ' ' + e.message));`),
    'a socket of its own': tries(`new (require('net').Socket)().on('error', (e) => say(e.code + ' ' + e.message)).connect(8099, '${AWAY}');`),
    http: tries(`require('http').get('http://${AWAY}:8099/').on('error', (e) => say(e.code + ' ' + e.message));`),
    https: tries(`require('https').get('https://${AWAY}:8099/').on('error', (e) => say(e.code + ' ' + e.message));`),
    fetch: tries(`fetch('http://${AWAY}:8099/').catch((e) => say(e.cause.code + ' ' + e.cause.message));`),
    'a pinned address': tries(`require('http').get({ host: 'localhost', port: 8099, ${pinnedTo(AWAY)} }).on('error', (e) => say(e.code + ' ' + e.message));`),
  };
  for (const [way, code] of Object.entries(ways)) {
    const { stdout, stderr } = start(code);
    assert.match(stdout, /^ECONNREFUSED test\/no-network\.test\.js: .*192\.0\.2\.1.* isn't this computer/, `${way}: ${stdout}${stderr}`);
    assert.match(stderr, /^\[no-network\] test\/no-network\.test\.js: /, way);
  }
});

test('what a test starts is held to it too, also with an environment of its own', () => {
  const starts = {
    'the same environment': 'cp.spawnSync(process.execPath, ["-e", code])',
    'its own': 'cp.spawnSync(process.execPath, ["-e", code], { env: { PATH: process.env.PATH } })',
    'its own options for Node': 'cp.spawnSync(process.execPath, ["-e", code], { env: { NODE_OPTIONS: "--no-warnings" } })',
    'a command line': '({ stdout: cp.execSync(`"${process.execPath}" -e "$CODE"`, { env: { CODE: code } }) })',
    'a file': '({ stdout: cp.execFileSync(process.execPath, ["-e", code], { env: {} }) })',
    'one that runs beside it': 'await new Promise((done) => cp.execFile(process.execPath, ["-e", code], { env: {} }, (e, stdout) => done({ stdout })))',
    'the same as a promise': 'await require("util").promisify(cp.execFile)(process.execPath, ["-e", code], { env: {} })',
    'a program of its program': '({ stdout: cp.execFileSync(process.execPath, ["-e", `process.stdout.write(require("child_process").execFileSync(process.execPath, ["-e", ${JSON.stringify(code)}], { env: {} }))`], { env: {} }) })',
  };
  for (const [way, code] of Object.entries(starts)) {
    const { stdout, stderr } = start(`(async () => { const cp = require('child_process'); const code = ${JSON.stringify(BY_NET)}; const { stdout } = ${code}; console.log(String(stdout)); })();`);
    assert.match(stdout, /^ECONNREFUSED test\/no-network\.test\.js: 192\.0\.2\.1 isn't this computer/, `${way}: ${stdout}${stderr}`);
  }
  const titled = start("require('child_process').spawnSync(process.execPath, ['-p', 'process.title'], { env: { NODE_OPTIONS: '--title=mine' }, stdio: 'inherit' })");
  assert.equal(titled.stdout, 'mine\n', `what it asked Node for itself stays: ${titled.stderr}`);
});

test('this computer answers as before, by each of its names and by a socket file', async (t) => {
  const server = http.createServer((req, res) => res.end('here')).listen(0);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'j41-no-network-')), 's');
  const byFile = http.createServer((req, res) => res.end('here')).listen(file);
  t.after(() => { server.close(); byFile.close(); fs.rmSync(path.dirname(file), { recursive: true }); });
  await Promise.all([once(server, 'listening'), once(byFile, 'listening')]);
  const { port } = server.address();
  const places = ['', "host: 'localhost'", "host: '127.0.0.1'", "host: '::ffff:127.0.0.1'", `host: 'shop.example', ${pinnedTo('127.0.0.1')}`].map((host) => `port: ${port}, ${host}`);
  for (const where of [...places, `createConnection: () => require('net').connect(${port})`, `socketPath: '${file}', host: 'shop.example'`]) {
    const code = `http.get({ ${where} }, (res) => res.on('data', (d) => say(String(d)))).on('error', (e) => say(e.message));`;
    const child = childProcess.spawn(process.execPath, ['--require', GUARD, '-e', tries(code)], { stdio: ['ignore', 'pipe', 'inherit'] });
    let said = '';
    child.stdout.on('data', (d) => { said += d; });
    await once(child, 'close');
    assert.equal(said, 'here\n', where);
  }
});

test('`npm test` and `npm run test:wiring` preload it', () => {
  const { scripts } = require('../package.json');
  for (const name of ['test', 'test:wiring']) assert.match(scripts[name], /node --require \.\/test\/helpers\/no-network\.js --test test\//, name);
});
