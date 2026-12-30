'use strict';
// `npm test`: all tests, or the files that you name: `npm test -- test/session-length.test.js`. `--part=1/8`: one of
// eight parts that are about as long (scripts/run-tests-parts.js). What else begins with `-` goes to the test runner of Node.js.
// The name of this file must not look like a test to Node (test/scripts-not-tests.test.js).
//
// The tests get an empty home folder, which is deleted afterwards, and none of your own J41_ settings. So no test can read or change your ~/.j41, sign
// with your key, or ask the Junction41 that you use. And none reaches another computer: test/helpers/no-network.js.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { partOf } = require('./run-tests-parts');

process.chdir(path.join(__dirname, '..'));
const PART = '--part=';
const part = process.argv.slice(2).find((a) => a.startsWith(PART));
const options = process.argv.slice(2).filter((a) => a.startsWith('-') && a !== part);
const named = process.argv.slice(2).filter((a) => !a.startsWith('-'));
const gone = named.filter((f) => !fs.existsSync(f));
if (gone.length) {
  console.error(`There is no ${gone.join(', ')}.`);
  process.exit(2);
}
const testsIn = (folder) => fs.readdirSync(folder).filter((f) => /\.test\.m?js$/.test(f)).map((f) => path.join(folder, f));
// A folder that is named, such as test/wiring, means the tests in it.
const all = named.length ? named.flatMap((f) => (fs.statSync(f).isDirectory() ? testsIn(f) : [f])) : testsIn('test');
const files = part ? partOf(all, part.slice(PART.length)) : all;

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-test-home-'));
/** What only a test asks for: an image to try (J41_SEALED_IMAGE), or that a run's folder stays. */
const FOR_TESTS = /^J41_(SEALED_IMAGE|WIRING_KEEP)$/;
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => FOR_TESTS.test(name) || !/^(J41_|XDG_|npm_)/i.test(name)));
Object.assign(env, { HOME: home, USERPROFILE: home });
// Node would start as many files at once as there are cores, less one. Many tests start several dispatchers of their own, and some have a time to keep.
const atOnce = `--test-concurrency=${Math.max(1, Math.floor(os.availableParallelism() / 2))}`; // one of yours comes after it, and counts
// On GitHub a red test also writes a note, which anyone can read without signing in.
const noted = process.env.GITHUB_ACTIONS === 'true' && !options.some((o) => o.startsWith('--test-reporter'));
const reporters = noted ? ['spec', './scripts/run-tests-github.js'].flatMap((r) => [`--test-reporter=${r}`, '--test-reporter-destination=stdout']) : [];
const tests = spawn(process.execPath, ['--require', './test/helpers/no-network.js', '--test', atOnce, ...reporters, ...options, ...files], { env, stdio: 'inherit' });
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => tests.kill(signal));
tests.on('close', (code) => {
  fs.rmSync(home, { recursive: true, force: true });
  process.exit(code ?? 1);
});
