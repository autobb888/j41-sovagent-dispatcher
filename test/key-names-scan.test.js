'use strict';
/**
 * Which address a key of Junction41 has, and what it is called, stands in one table: the SDK's. A copy of our own would keep
 * the old names when the identities have new ones. The scan reads every .js in src/ and scripts/ without its comments.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { KEYS_WITHOUT_NEW_NAME, KEY_ROWS } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { withoutComments } = require('./helpers/without-comments');

const ROOT = path.join(__dirname, '..');
const ADDRESSES = new Set([...KEYS_WITHOUT_NEW_NAME, ...KEY_ROWS, ...KEY_ROWS.flatMap((row) => row.before ?? [])].flatMap((k) => [k.address, k.verustest, k.verus]).filter(Boolean));
const FULL_NAME = /\b(?:agentplatform(?:\.vrsctest)?|junction41\.vrsc)::/i;
/** The SDK's tables of the old addresses alone. src/key-names.js is the one that knows when an old one is meant. */
const OLD_TABLE = /\b(?:VDXF_KEYS|PARENT_KEYS)\b/;

function findings(root) {
  const files = ['src', 'scripts'].flatMap((dir) => fs.readdirSync(path.join(root, dir), { recursive: true }).map((f) => path.join(dir, f))).filter((f) => f.endsWith('.js'));
  return files.flatMap((file) => withoutComments(fs.readFileSync(path.join(root, file), 'utf8')).split('\n').flatMap((line, i) => {
    const address = (line.match(/\bi[1-9A-HJ-NP-Za-km-z]{33}\b/g) || []).find((a) => ADDRESSES.has(a));
    const what = address || line.match(FULL_NAME)?.[0] || (file !== 'src/key-names.js' && line.match(OLD_TABLE)?.[0]);
    return what ? [`${file}:${i + 1} ${what}`] : [];
  }));
}

test('no file has the address or the whole name of a key: the SDK gives both, by src/key-names.js', () => {
  assert.ok(ADDRESSES.size > 100, 'the table is there');
  assert.deepEqual(findings(ROOT), []);
});

test('the scan finds each of them, in both networks, and reads no comment', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'key-names-scan-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const status = KEY_ROWS.find((row) => row.name === 'listing.status');
  for (const dir of ['src/deep', 'scripts']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  fs.writeFileSync(path.join(root, 'src/deep/a.js'), [
    `const a = '${status.before[0].address}';`, `const b = { ${status.verustest}: 1 };`, `// ${status.verus}`, `f("${status.verus}")`,
    `const c = '${KEYS_WITHOUT_NEW_NAME[0].address}';`, "const d = 'agentplatform::agent.status';", 'const e = `agentplatform.vrsctest::x`;',
    "const g = 'golden.agentplatform@';",
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'scripts/b.js'), "const { VDXF_KEYS } = require('sdk');\nconst h = 'junction41.vrsc::listing.kind';");
  assert.deepEqual(findings(root).map((f) => f.split(' ')[0]).sort(), ['scripts/b.js:1', 'scripts/b.js:2', ...[1, 2, 4, 5, 6, 7].map((n) => `src/deep/a.js:${n}`)].sort());
});
