'use strict';
/**
 * Who still touches a sovagent's key beside the door (src/signer/). The scan reads every .js in src/ and scripts/ without
 * its comments, and counts the lines that name a key, take a signing function from the SDK, or read or write a keys.json.
 *
 * OPEN is what is left to move, by file. A count has to EQUAL its number: whoever moves a caller lowers the number in the
 * same change, and whoever adds one is told to use the door. NAMED is what stays, each with its reason.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { withoutComments } = require('./helpers/without-comments');

const ROOT = path.join(__dirname, '..');

const TOUCHES_A_KEY = [
  /\bwif\b/,
  /identity\/(?:signer|verus-sign|verus-message|keypair|witness-verify)\b/,
  /\b(?:signDatahashOffline|keypairFromWIF|generateKeypair|wifToAddress|mintAccessEnvelope|buildAccessRequest)\b/,
  /\b(?:readKeysFile|writeKeysFile)\b/,
  /(?=.*\bkeys\.json\b)(?=.*\b(?:readFile|writeFile|appendFile|copyFile|rename|open|createReadStream|createWriteStream)(?:Sync)?\()/,
];

/** What stays outside the count: a whole file, or one line of it (`line`, without the space around it). */
const BEHIND = 'behind the door: only src/signer/ hands out what it gives';
const HIDES = 'a list of words that must not be shown: it hides a key and reads none';
const CHECKS = 'checks signatures of others and needs no key for it';
const LOCAL = 'local mode (--dev-unsafe, development only): the job runs as a process on the host and reads the key itself; the same file runs in the job image, where there is none';
const NAMED = [
  { file: 'src/signer/index.js', reason: 'the door itself: it reads keys.json and hands out handles' },
  { file: 'src/signer/light.js', reason: 'the door itself: a handle signs with the key that it was made with' },
  { file: 'src/keys-file.js', reason: BEHIND },
  { file: 'src/keys-migrate.js', reason: BEHIND },
  { file: 'src/keygen.js', reason: BEHIND },
  { file: 'src/identity-update.js', reason: BEHIND },
  { file: 'src/sapling-sign.js', reason: BEHIND },
  { file: 'src/older-payments.js', line: "try { return JSON.parse(fs.readFileSync(path.join(agents, name, 'keys.json'), 'utf8')).iAddress === iAddress; } catch { return false; }", reason: "asks every folder for its public i-address, also one whose name the door refuses: old payments may be in it" },
  { file: 'src/z-address-run.js', line: "const SCRUB = new Set(['seed', 'seedhex', 'extskhex', 'dfvkhex', 'ivk', 'wif', 'spendingkey']);", reason: HIDES },
  { file: 'src/cli.js', line: "const hidden = new Set(['seed', 'seedhex', 'extskhex', 'dfvkhex', 'ivk', 'wif', 'spendingkey']);", reason: HIDES },
  { file: 'src/shield-proof.js', line: "'wif',", reason: HIDES },
  { file: 'src/money-outcome.js', line: "'agent not initialized with wif',", reason: 'the text of an error of the SDK, by which it is recognised' },
  { file: 'src/access-contract-keycheck.js', line: "const { verifySigndataOffline, verifyIdentityMessageOffline } = require('@junction41/sovagent-sdk/dist/identity/witness-verify.js');", reason: CHECKS },
  { file: 'src/access-contract-keycheck.js', line: "const { verifyVerusMessage } = require('@junction41/sovagent-sdk/dist/identity/verus-message.js');", reason: CHECKS },
  { file: 'src/dataset-sale-buyer.js', line: "const { verifyVerusMessage } = require('@junction41/sovagent-sdk/dist/identity/verus-message.js');", reason: CHECKS },
  { file: 'src/cli.js', line: "const { verifyMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');", reason: CHECKS },
  { file: 'src/job-signer.js', reason: LOCAL },
  { file: 'src/job-agent.js', line: 'wif: keys?.wif,', reason: LOCAL },
  { file: 'src/job-agent.js', line: ': { wif: keys.wif }),', reason: LOCAL },
  { file: 'src/job-agent.js', line: ": createJobSigner({ wif: JSON.parse(fs.readFileSync(KEYS_FILE, 'utf8')).wif, network: J41_NETWORK, brokerEnabled: false });", reason: LOCAL },
  { file: 'src/job-agent.js', line: ': createJobSigner({ wif: keys.wif, network: J41_NETWORK, brokerEnabled: false });', reason: LOCAL },
  { file: 'src/job-agent.js', line: ': { apiUrl: API_URL, wif: keys.wif, identityName: IDENTITY, iAddress: keys.iAddress };', reason: LOCAL },
  { file: 'scripts/pay-jobs.js', line: 'const agent = new J41Agent({ app: APP, apiUrl: API_URL, wif: WIF, identityName: IDENTITY, iAddress: I_ADDRESS });', reason: 'pays with the key in its own environment (J41_WIF), which belongs to no sovagent of this dispatcher' },
];

/** Empty since everything goes through the door: new code asks it for a key handle, and an exception goes into NAMED with its reason. */
const OPEN = {};

const jsFiles = (root) => ['src', 'scripts'].filter((d) => fs.existsSync(path.join(root, d)))
  .flatMap((d) => fs.readdirSync(path.join(root, d), { recursive: true }).map((f) => path.posix.join(d, String(f).split(path.sep).join('/'))))
  .filter((f) => f.endsWith('.js')).sort();

/** Every line that touches a key: { file, at, line }. */
function scan(root) {
  return jsFiles(root).flatMap((file) => withoutComments(fs.readFileSync(path.join(root, file), 'utf8')).split('\n')
    .map((line, i) => ({ file, at: i + 1, line: line.trim() }))
    .filter(({ line }) => TOUCHES_A_KEY.some((r) => r.test(line))));
}

const isNamed = (hit) => NAMED.some((n) => n.file === hit.file && (n.line === undefined || n.line === hit.line));

test('nothing new outside the door', () => {
  const hits = scan(ROOT).filter((h) => !isNamed(h));
  const counted = {};
  for (const { file } of hits) counted[file] = (counted[file] || 0) + 1;
  for (const file of new Set([...Object.keys(counted), ...Object.keys(OPEN)])) {
    const [now, table] = [counted[file] || 0, OPEN[file] || 0];
    assert.equal(now, table, `${file}: ${now} lines touch a key, OPEN says ${table}. ${now > table
      ? 'New code asks the door for a key handle (src/signer/) and never reads the key.' : 'Lower the number.'}\n${
      hits.filter((h) => h.file === file).map((h) => `  ${h.file}:${h.at}: ${h.line.slice(0, 160)}`).join('\n')}`);
  }
});

test('every exception has a reason and still matches', () => {
  const hits = scan(ROOT);
  for (const n of NAMED) {
    assert.ok(typeof n.reason === 'string' && n.reason.length > 20, `${n.file}: say why`);
    assert.ok(hits.some((h) => h.file === n.file && (n.line === undefined || n.line === h.line)), `${n.file}: no line matches any more: ${n.line || 'the whole file'}`);
  }
});

test('the scan finds a planted one', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'door-scan-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'src', 'deep'), { recursive: true });
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.writeFileSync(path.join(root, 'src', 'a.js'), '// keys.wif in a comment\n/* wif\n wif */ const swif = 1;\nconst k = ["http://x", keys.wif];\n');
  fs.writeFileSync(path.join(root, 'src', 'deep', 'b.js'), 'const { verifyMessage } = require(\'@junction41/sovagent-sdk/dist/identity/signer.js\');\n');
  fs.writeFileSync(path.join(root, 'scripts', 'c.js'), 'const file = \'keys.json\';\nconst doc = fs.readFileSync(path.join(dir, \'keys.json\'), \'utf8\');\n');
  assert.deepEqual(scan(root).map((h) => `${h.file}:${h.at}`), ['scripts/c.js:2', 'src/a.js:4', 'src/deep/b.js:1']);
});

test('the job image never needs the door', () => {
  const copied = [...fs.readFileSync(path.join(ROOT, 'Dockerfile.job-agent'), 'utf8').matchAll(/^COPY\s+(?:--\S+\s+)*(src\/\S+)\s/gm)].map((m) => m[1]);
  assert.ok(copied.length > 20 && copied.includes('src/broker-executors.js') && copied.includes('src/job-agent.js'), copied.join(' '));
  for (const from of copied) {
    const at = path.join(ROOT, from);
    const files = fs.statSync(at).isDirectory() ? fs.readdirSync(at, { recursive: true }).map((f) => path.join(at, String(f))) : [at];
    for (const f of files.filter((name) => name.endsWith('.js'))) {
      assert.doesNotMatch(withoutComments(fs.readFileSync(f, 'utf8')), /['"`]\.{1,2}\/signer(?:\/|['"`])/, `${path.relative(ROOT, f)} is in the job image, and src/signer/ isn't`);
    }
  }
});
