// Anybody may send a pull request to this repo. This holds what that needs: checks in GitHub that have nothing to take, pages that say how it goes,
// and code that explains itself to somebody who sees only this repo. The same file lies in our four public repos: the dispatcher, the SDK, the MCP
// server and the docs. Change it in all four. What only one of them has stands in public-repo.json beside it.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const here = (file) => fs.existsSync(path.join(root, file));
const known = JSON.parse(read('test/public-repo.json'));

/** The files that git knows. In a copy without git: all but what is installed or built. */
function allFiles() {
  try {
    const out = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 26 });
    const files = out.split('\0').filter((f) => f && here(f));
    if (files.length) return files;
  } catch { /* no git here */ }
  const skip = new Set(['node_modules', 'build', 'dist', 'cache', '.git']);
  const walk = (dir) => fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) => {
    if (skip.has(e.name)) return [];
    const f = path.posix.join(dir, e.name);
    return e.isDirectory() ? walk(f) : [f];
  });
  return walk('.');
}
const files = allFiles();
const lineOf = (text, at) => text.slice(0, at).split('\n').length;

// ── the checks in GitHub ────────────────────────────────────────────────────────────────────────────────────────────────

const STARTS = 'on:\n  pull_request:\n  push:\n    branches: [main]';
const RIGHTS = 'permissions:\n  contents: read';

/**
 * What is wrong in a workflow. It names what may be there, not what may not, and refuses what it can't read. Whoever sends a pull request decides what
 * runs in it, so the only thing that helps is that there is nothing to take: no secret, no right to write, no computer of ours.
 */
export function wrongIn(workflow) {
  const text = workflow.split('\n').filter((l) => !/^\s*(#|$)/.test(l)).join('\n');
  const lines = text.split('\n');
  const wrong = [];
  const each = (word, right, what) => { for (const l of lines) if (word.test(l) && !right.test(l)) wrong.push(`${what}: ${l.trim()}`); };

  const parts = text.split(/\n(?=\S)/).map((p) => p.trimEnd());
  if (!/^name: [\w ]+$/.test(parts[0]) || parts[1] !== STARTS || parts[2] !== RIGHTS || !/^jobs:\n/.test(parts[3] ?? '') || parts.length !== 4) {
    wrong.push('it isn\'t name, on, permissions and jobs, in this order and with nothing else: it starts for a pull request and a push to main, and may only read');
  }
  if ((text.match(/permissions/g) ?? []).length !== 1) wrong.push('a job has rights of its own');
  each(/\buses\b/, /^\s+(- )?uses: actions\/[\w-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, 'only actions of GitHub itself, by their commit, with the version behind it');
  each(/runs-on/, /^\s+runs-on: ubuntu-\d\d\.\d\d$/, 'only computers of GitHub');
  each(/\$\{\{/, /^[^$]*\$\{\{ matrix\.\w+ \}\}[^$]*$/, 'a value from outside can hold a command');
  each(/\bsecrets?\b|github\.token|github_token|npm_token|node_auth_token|id-token|:\s*write|\benvironment\b|npm publish/i, /$^/, 'a secret, a right to write, or publishing');
  each(/^\s*(- )?["'?&*!{[<]|<<|\\[xuU]|\t/, /$^/, 'written in a way that this test can\'t read');
  const count = (word) => (text.match(word) ?? []).length;
  if (count(/uses: actions\/checkout@/g) !== count(/^\s+persist-credentials: false$/gm)) wrong.push('a checkout keeps GitHub\'s token in the folder: persist-credentials: false');
  if (count(/runs-on:/g) !== count(/^\s+timeout-minutes: \d+$/gm)) wrong.push('a job without timeout-minutes');
  return wrong;
}

describe('the checks that GitHub runs for a pull request', () => {
  it('are one file, and there is nothing to take in it', () => {
    assert.deepEqual(files.filter((f) => /^\.github\/(workflows|actions)\//.test(f)), ['.github/workflows/ci.yml']);
    assert.deepEqual(wrongIn(read('.github/workflows/ci.yml')), []);
  });

  const good = `name: CI\n# words\n${STARTS}\n\n${RIGHTS}\n\njobs:\n  test:\n    runs-on: ubuntu-24.04\n    timeout-minutes: 5\n    steps:\n`
    + `      - uses: actions/checkout@${'a'.repeat(40)} # v1.2.3\n        with:\n          persist-credentials: false\n      - run: npm test\n`;
  it('are right in the plain form', () => assert.deepEqual(wrongIn(good), []));
  const bad = {
    'a start with the rights of this repo': [/^ {2}pull_request:$/m, '  pull_request_target:'],
    'a start after another workflow': ['\n  push:', '\n  workflow_run:\n    workflows: [CI]\n  push:'],
    'a second start': ['\njobs:', '\non: pull_request_target\njobs:'],
    'a right to write': ['contents: read', 'contents: write'],
    'a right to write in a job': ['    steps:', '    permissions: write-all\n    steps:'],
    'other rights in a job': ['    steps:', '    permissions:\n      packages: read\n    steps:'],
    'a secret': ['npm test', 'npm test ${{ secrets.NPM_TOKEN }}'],
    'all secrets': ['    steps:', '    secrets: inherit\n    steps:'],
    'the token of GitHub': ['npm test', 'curl -H "x: ${{ github.token }}" x'],
    'words of a stranger in a command': ['npm test', 'echo ${{ github.event.pull_request.title }}'],
    'a computer of our own': ['ubuntu-24.04', 'self-hosted'],
    'a computer that a value names': ['ubuntu-24.04', '${{ matrix.where }}'],
    'an action by its tag': [/@a+ # v1\.2\.3/, '@v4'],
    'an action of somebody else': ['actions/checkout', 'someone/checkout'],
    'an action in short form': ['- run: npm test', '- { uses: someone/thing@v1 }'],
    'a workflow of somebody else': ['    steps:', '    uses: someone/x/.github/workflows/y.yml@main\n    steps:'],
    'a checkout that keeps the token': ['persist-credentials: false', 'fetch-depth: 1'],
    'publishing': ['npm test', 'npm publish'],
    'a job without an end': [/ {4}timeout-minutes: 5\n/, ''],
    'a name that is written in a hidden way': ['- run: npm test', '- "\\x75ses": someone/thing@v1'],
  };
  for (const [what, [from, to]] of Object.entries(bad)) {
    it(`are refused with ${what}`, () => {
      const text = good.replace(from, to);
      assert.notEqual(text, good);
      assert.notDeepEqual(wrongIn(text), []);
    });
  }
});

// ── the packages that are installed ─────────────────────────────────────────────────────────────────────────────────────

/** What a lock file takes from elsewhere than npm, under another name than its own, or without its hash. Nobody sees that in a long diff. */
export function strangePackages(file, text) {
  const wrong = [];
  const look = (name, address, hasHash) => {
    if (known.packagesFromGithub.includes(address)) return;
    const from = /^https:\/\/registry\.(?:npmjs\.org|yarnpkg\.com)\/((?:@[^/]+\/)?[^/]+)\/-\/[^/]+$/.exec(address ?? '')?.[1];
    if (from !== name || !hasHash) wrong.push(`${name}: ${address}`);
  };
  if (file.endsWith('.json')) {
    for (const [at, p] of Object.entries(JSON.parse(text).packages)) if (at && !p.inBundle) look(at.split('node_modules/').pop(), p.resolved, Boolean(p.integrity));
    return wrong;
  }
  for (const block of text.split(/\n{2,}/)) {
    const head = /^([^\s#].*):$/m.exec(block)?.[1];
    if (!head) continue;
    const names = new Set(head.split(', ').map((wanted) => /^"?((?:@[^/]+\/)?[^@"]+)@/.exec(wanted)?.[1]));
    look([...names].join(' and '), /^ {2}resolved "([^"]+)"$/m.exec(block)?.[1], /^ {2}integrity \S/m.test(block));
  }
  return wrong;
}

describe('the lock files', () => {
  it('take each package from npm, under its own name and with its hash', () => {
    const locks = files.filter((f) => /(^|\/)(yarn\.lock|package-lock\.json|npm-shrinkwrap\.json)$/.test(f));
    assert.ok(locks.length);
    assert.deepEqual(locks.flatMap((f) => strangePackages(f, read(f)).map((p) => `${f}: ${p}`)), []);
  });

  it('are refused with a package from elsewhere, of another name, or without a hash', () => {
    const yarn = (resolved, more = '\n  integrity sha512-x') => `# yarn lockfile v1\n\n\nleft@^1.0.0, left@^1.1.0:\n  version "1.1.0"\n  resolved "${resolved}"${more}\n\n`;
    const npm = (p) => JSON.stringify({ packages: { '': {}, 'node_modules/a/node_modules/@s/left': p } });
    const url = 'https://registry.npmjs.org/@s/left/-/left-1.1.0.tgz';
    assert.deepEqual(strangePackages('yarn.lock', yarn('https://registry.yarnpkg.com/left/-/left-1.1.0.tgz#abc')), []);
    assert.deepEqual(strangePackages('package-lock.json', npm({ resolved: url, integrity: 'sha512-x' })), []);
    for (const text of [yarn('https://registry.yarnpkg.com.evil.test/left/-/left-1.1.0.tgz'), yarn('https://registry.yarnpkg.com/right/-/right-1.1.0.tgz'),
      yarn('https://codeload.github.com/someone/left/tar.gz/abc'), yarn('https://registry.yarnpkg.com/left/-/left-1.1.0.tgz', '')]) assert.equal(strangePackages('yarn.lock', text).length, 1, text);
    for (const p of [{ resolved: url }, { resolved: url.replaceAll('left', 'right'), integrity: 'sha512-x' }, { resolved: 'git+ssh://git@github.com/s/left.git#abc' }]) {
      assert.equal(strangePackages('package-lock.json', npm(p)).length, 1, JSON.stringify(p));
    }
  });
});

// ── the pages for somebody from outside ─────────────────────────────────────────────────────────────────────────────────

describe('somebody from outside finds', () => {
  const pkg = JSON.parse(read('package.json'));
  const address = /^(?:git\+)?(https:\/\/github\.com\/[\w-]+\/[\w-]+?)(?:\.git)?$/.exec(pkg.repository?.url)?.[1];

  it('how to change something, where to report a hole, and the licence', () => {
    for (const f of ['CONTRIBUTING.md', 'SECURITY.md', '.github/pull_request_template.md', 'LICENSE']) assert.ok(here(f), `${f} is missing`);
    assert.equal(pkg.license, 'MIT');
    assert.match(read('LICENSE'), /^MIT License\n/);
  });

  it('the page for a private report of this repo, and no other one', () => {
    assert.ok(address, 'package.json doesn\'t name the repo');
    assert.deepEqual([...new Set(read('SECURITY.md').match(/https:\/\/github\.com\/\S*security\S*[^\s).]/g))], [`${address}/security/advisories/new`]);
  });

  it('only commands that are there', () => {
    const text = ['CONTRIBUTING.md', 'README.md'].map(read).join('\n');
    const own = [...text.matchAll(/(?:^|`)(?:npm run |yarn |npm (?=test|start))([a-z][\w:-]*)/gm)].map((m) => m[1]).filter((n) => !['install', 'global', 'add'].includes(n));
    assert.ok(own.includes('test'));
    assert.deepEqual([...new Set(own)].filter((n) => !pkg.scripts[n]), []);
  });
});

// ── code that explains itself ───────────────────────────────────────────────────────────────────────────────────────────

/** Names for a home folder in an example. Any other one is somebody's own computer. */
const ANYBODY = new Set(['you', 'me', 'user', 'u', 'owner', 'someone', 'runner', 'node', 'j41', 'verus', 'renter', 'realuser-mock']);

/** Each file name, migration or working copy in a comment that somebody with only this repo can't look up. */
function unknownNames(text) {
  const found = [];
  for (const comment of text.matchAll(/\/\*[^]*?\*\/|(?<![:'"`\\])\/\/.*/g)) {
    for (const m of comment[0].matchAll(/[\w./-]*\w\.tsx?\b|\bmig(?:ration)?s? ?\d{3}\b|\bwt-[a-z][\w-]*|\bverus-platform\b/g)) {
      const name = m[0].replace(/^(\.\.?\/)+/, '');
      if (/\.tsx?$/.test(name) && files.some((f) => f === name || f.endsWith(`/${name}`))) continue;
      // Our other public repos: with its name before it, everybody finds the file.
      if (/\.tsx?$/.test(name) && /\b(SDK|dispatcher|MCP server|website)('s)?:? $/.test(comment[0].slice(0, m.index))) continue;
      found.push(`${lineOf(text, comment.index + m.index)}: ${m[0]}`);
    }
  }
  return found;
}

describe('somebody with only this repo can follow it', () => {
  it('no file names a folder of somebody\'s own computer', () => {
    const wrong = files.filter((f) => f !== 'test/public-repo.test.mjs').flatMap((f) => {
      const text = read(f);
      return [...text.matchAll(/(?<![\w.])\/(?:home|Users)\/([A-Za-z0-9][\w.-]*)/g)].filter((m) => !ANYBODY.has(m[1])).map((m) => `${f}:${lineOf(text, m.index)}: ${m[0]}`);
    });
    assert.deepEqual(wrong, []);
  });

  it('the check for unknown names finds them', () => {
    const mine = files.find((f) => /^src\/.*\.tsx?$/.test(f));
    const say = (words) => unknownNames(`const a = 'b.ts';\n// ${words}`).length;
    for (const words of ['see its src/no/such-file.ts', 'since migration 058', 'mig 138', 'wt-j41-ar', 'verus-platform/src', 'the server\'s no-such-file.ts']) assert.equal(say(words), 1, words);
    for (const words of ['the SDK\'s src/no/such-file.ts', 'in the SDK: such-file.ts', ...(mine ? [mine, path.basename(mine)] : [])]) assert.equal(say(words), 0, words);
  });

  const code = (folder) => files.filter((f) => f.startsWith(folder) && /\.(ts|js|mjs|cjs)$/.test(f) && f !== 'test/public-repo.test.mjs');
  it('a comment in src/ says the rule in words, and doesn\'t send the reader to a file that isn\'t public', () => {
    assert.deepEqual(code('src/').flatMap((f) => unknownNames(read(f)).map((n) => `${f}:${n}`)), []);
  });

  it('the comments in test/ that still do that get fewer, never more', () => {
    const now = Object.fromEntries(code('test/').map((f) => [f, unknownNames(read(f)).length]).filter(([, n]) => n));
    assert.deepEqual(now, known.unknownNamesInTests, 'more than in test/public-repo.json: say it in words. Fewer: lower the number there');
  });
});
