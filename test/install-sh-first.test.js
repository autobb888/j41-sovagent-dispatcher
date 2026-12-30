'use strict';
/**
 * Which j41-dispatcher does a new terminal start after scripts/install.sh? `npm install -g` puts it beside the npm that is used, and that can come before
 * the installer's own place (~/.local) in the PATH. The installer runs whole here, in a home of its own. npm and Docker are made up: npm puts a program
 * into the folder that it is told, and this program says its version and writes down that it was called. The new terminal is a real one: `bash -i`.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const INSTALL = path.join(__dirname, '..', 'scripts', 'install.sh');
const LINE = 'export PATH="$HOME/.local/node/bin:$HOME/.local/bin:$PATH"\n';
const SCOPED = '@junction41/dispatcher';

/** npm as far as the installer uses it: `install -g` and `uninstall -g` with `--prefix`. A program of another package at the same place stops it, as in npm. */
const NPM = `#!/usr/bin/env bash
echo "npm $*" >> "$HOME/calls"
prefix="$(dirname "$(dirname "$0")")"; words=()
while [ $# -gt 0 ]; do case "$1" in --prefix) prefix="$2"; shift ;; -*) ;; *) words+=("$1") ;; esac; shift; done
[ "$prefix" = "$(cat "$HOME/npm-fails-at" 2>/dev/null)" ] && { echo "npm error network" >&2; exit 1; }
do="\${words[0]}"; lib="$prefix/lib/node_modules"; bin="$prefix/bin/j41-dispatcher"
for spec in "\${words[@]:1}"; do
  name="$spec"; version=3.1.0
  case "$spec" in ?*@*) name="\${spec%@*}"; version="\${spec##*@}" ;; esac
  if [ "$do" = uninstall ]; then
    [ -d "$lib/$name" ] || continue
    rm -r "$lib/$name" && rm -f "$bin" || exit 243
  else
    [ -e "$bin" ] && [ ! -e "$lib/$name" ] && { echo "npm error EEXIST: file already exists $bin" >&2; exit 1; }
    mkdir -p "$lib/$name" "$prefix/bin" && echo "{\\"name\\":\\"$name\\",\\"version\\":\\"$version\\"}" > "$lib/$name/package.json" || exit 243
    printf '#!/bin/sh\\n[ "$1" = --version ] && echo %s && exit 0\\necho "%s $0 $*" >> "$HOME/calls"\\n' "$version" "$version" > "$lib/$name/cli.js" || exit 243
    chmod +x "$lib/$name/cli.js"; ln -sf "$lib/$name/cli.js" "$bin" || exit 243
  fi
done
`;

/** A home where the installer has everything but the dispatcher. `line`: it ran here before, so a terminal reads its PATH line. */
function computer(t, { line = true, hasDocker = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-first-'));
  t.after(() => { spawnSync('chmod', ['-R', 'u+w', home]); fs.rmSync(home, { recursive: true, force: true }); });
  const put = (file, text) => { fs.mkdirSync(path.dirname(path.join(home, file)), { recursive: true }); fs.writeFileSync(path.join(home, file), text, { mode: 0o755 }); };
  const node = `#!/bin/sh\nexec "${process.execPath}" "$@"\n`;
  put('.local/node/bin/node', node);
  put('.local/node/bin/npm', NPM);
  put('system/uname', '#!/bin/sh\n[ "$1" = -m ] && echo x86_64 || echo Linux\n');
  put('system/docker', `#!/bin/sh\nexit ${hasDocker ? 0 : 1}\n`);
  put('.hushlogin', ''); // or Ubuntu's own bashrc says something in each new terminal
  put('.bashrc', line ? `# j41-dispatcher\n${LINE}` : '# mine\n');
  const env = { HOME: home, SHELL: '/bin/bash', PATH: [path.join(home, 'usr-local/bin'), path.join(home, 'system'), '/usr/bin', '/bin'].join(':') };
  const inTerminal = (command) => spawnSync('bash', ['-ic', command], { env, encoding: 'utf8' });
  const c = {
    home,
    at: (...p) => path.join(home, ...p),
    /** As a person types it into a terminal. */
    types: (command) => { const r = inTerminal(command); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); },
    /** `curl … | bash` in a terminal that is open: the installer has its PATH. */
    installs: ({ from = '' } = {}) => {
      fs.rmSync(c.at('calls'), { force: true });
      const r = inTerminal(`${from}bash "${INSTALL}" 2>&1`);
      const calls = fs.existsSync(c.at('calls')) ? fs.readFileSync(c.at('calls'), 'utf8').trim().split('\n') : [];
      return { status: r.status, said: r.stdout, calls, built: calls.filter((l) => / build-image$/.test(l)) };
    },
    newTerminal: () => c.types('command -v j41-dispatcher; j41-dispatcher --version').split('\n'),
    versionIn: (prefix, name = SCOPED) => JSON.parse(fs.readFileSync(c.at(prefix, 'lib/node_modules', name, 'package.json'), 'utf8')).version,
  };
  return c;
}

test('one that `npm install -g` put before ~/.local/bin is updated too, and a new terminal starts the new version', (t) => {
  const c = computer(t);
  c.types(`npm install -g ${SCOPED}@2.43.0`);
  assert.deepEqual(c.newTerminal(), [c.at('.local/node/bin/j41-dispatcher'), '2.43.0']);
  const { status, said, built } = c.installs();
  assert.equal(status, 0, said);
  assert.deepEqual(c.newTerminal(), [c.at('.local/node/bin/j41-dispatcher'), '3.1.0'], said);
  assert.equal(c.versionIn('.local'), '3.1.0');
  assert.ok(said.includes(`Another j41-dispatcher (2.43.0) comes first in your PATH: ${c.at('.local/node/bin/j41-dispatcher')}`), said);
  assert.match(said, /It is updated too[^]*3\.1\.0/);
  assert.equal(built.length, 1);
  assert.match(built[0], /^3\.1\.0 /, 'the image of the version that is started');
});

test('the same for one that was installed by its short name, and for a version that somebody asks for', (t) => {
  const c = computer(t);
  c.types('npm install -g j41-dispatcher@2.43.0');
  const { status, said } = c.installs({ from: 'J41_DISPATCHER_VERSION=3.0.0 ' });
  assert.equal(status, 0, said);
  assert.deepEqual(c.newTerminal(), [c.at('.local/node/bin/j41-dispatcher'), '3.0.0'], said);
});

test('one of a Node of its own is updated with that Node\'s npm: its parts are built for it', (t) => {
  const c = computer(t);
  fs.mkdirSync(c.at('nvm/bin'), { recursive: true });
  for (const f of ['node', 'npm']) fs.copyFileSync(c.at('.local/node/bin', f), c.at('nvm/bin', f));
  fs.writeFileSync(c.at('nvm/bin/npm'), NPM.replace('echo "npm $*"', 'echo "nvm\'s npm $*"'), { mode: 0o755 });
  fs.appendFileSync(c.at('.bashrc'), 'export PATH="$HOME/nvm/bin:$PATH"\n');
  c.types(`npm install -g ${SCOPED}@2.43.0`);
  const { status, said, calls } = c.installs();
  assert.equal(status, 0, said);
  assert.deepEqual(c.newTerminal(), [c.at('nvm/bin/j41-dispatcher'), '3.1.0'], said);
  assert.ok(calls.includes(`nvm's npm install -g --prefix ${c.at('nvm')} ${SCOPED}`), calls.join('\n'));
});

test('one that this user may not write: it says so with one command, ends with 1, and builds no image for a version that isn\'t started', { skip: process.getuid?.() === 0 && 'root may write everywhere' }, (t) => {
  for (const [name, command] of [[SCOPED, `sudo npm install -g --prefix PREFIX ${SCOPED}`], ['j41-dispatcher', 'sudo npm uninstall -g --prefix PREFIX j41-dispatcher']]) {
    const c = computer(t);
    fs.appendFileSync(c.at('.bashrc'), 'export PATH="$HOME/usr-local/bin:$PATH"\n');
    c.types(`npm install -g --prefix "$HOME/usr-local" ${name}@2.43.0`);
    for (const f of ['bin', 'lib/node_modules']) fs.chmodSync(c.at('usr-local', f), 0o555);
    const { status, said, built } = c.installs();
    assert.deepEqual([status, built], [1, []], said);
    assert.ok(said.includes(`Another j41-dispatcher (2.43.0) comes first in your PATH: ${c.at('usr-local/bin/j41-dispatcher')}`), said);
    assert.ok(said.includes(`\n    ${command.replace('PREFIX', c.at('usr-local'))}\n`), said);
    assert.doesNotMatch(said, /Installation Complete|is updated too/);
    assert.equal(c.newTerminal()[1], '2.43.0');
  }
});

test('the update of the first one fails: that isn\'t called done, and the command is there to try it again', (t) => {
  const c = computer(t);
  c.types(`npm install -g ${SCOPED}@2.43.0`);
  fs.writeFileSync(c.at('npm-fails-at'), c.at('.local/node'));
  const { status, said, built } = c.installs();
  assert.deepEqual([status, built, c.newTerminal()[1]], [1, [], '2.43.0'], said);
  assert.ok(said.includes(`\n    npm install -g --prefix ${c.at('.local/node')} ${SCOPED}\n`), said);
  assert.doesNotMatch(said, /Installation Complete/);
});

test('one that npm didn\'t put there, or a working copy (`npm link`), is left alone, and it says how to start the new one', (t) => {
  const c = computer(t);
  fs.mkdirSync(c.at('work'), { recursive: true });
  fs.writeFileSync(c.at('work/cli.js'), '#!/bin/sh\necho 9.9.9-mine\n', { mode: 0o755 });
  fs.writeFileSync(c.at('work/package.json'), '{}');
  fs.mkdirSync(c.at('.local/node/lib/node_modules/@junction41'), { recursive: true });
  fs.symlinkSync(c.at('work'), c.at('.local/node/lib/node_modules', SCOPED));
  fs.symlinkSync('../lib/node_modules/@junction41/dispatcher/cli.js', c.at('.local/node/bin/j41-dispatcher'));
  const { status, said, built } = c.installs();
  assert.deepEqual([status, built, c.newTerminal()[1]], [1, [], '9.9.9-mine'], said);
  assert.ok(fs.lstatSync(c.at('.local/node/lib/node_modules', SCOPED)).isSymbolicLink());
  assert.ok(said.includes(`Another j41-dispatcher (9.9.9-mine) comes first in your PATH: ${c.at('.local/node/bin/j41-dispatcher')}`), said);
  assert.ok(said.includes(`\n    ${c.at('.local/bin/j41-dispatcher')} --version\n`), said);
});

test('an old one that comes later in the PATH stays as it is. This terminal still starts it, and that is said, also where Docker is missing', (t) => {
  for (const hasDocker of [true, false]) {
    const c = computer(t, { line: false, hasDocker });
    c.types(`"$HOME/.local/node/bin/npm" install -g --prefix "$HOME/usr-local" ${SCOPED}@2.43.0`);
    const { status, said, calls } = c.installs();
    assert.equal(status, hasDocker ? 0 : 1, said);
    assert.deepEqual(c.newTerminal(), [c.at('.local/bin/j41-dispatcher'), '3.1.0'], said);
    assert.equal(c.versionIn('usr-local'), '2.43.0');
    assert.ok(!calls.some((l) => l.includes('usr-local')), calls.join('\n'));
    assert.match(said, /This terminal still starts the old one \(2\.43\.0\)\. Open a new terminal, or type here:\n {4}export PATH="\$HOME\/\.local\/node\/bin:\$HOME\/\.local\/bin:\$PATH"\n/);
  }
});

test('the first install, and the next one in a terminal that knows the way: nothing about another one', (t) => {
  const c = computer(t, { line: false });
  const first = c.installs();
  assert.equal(first.status, 0, first.said);
  assert.match(first.said, /This terminal doesn't find it yet\. Open a new terminal, or type here:/);
  assert.deepEqual(c.newTerminal(), [c.at('.local/bin/j41-dispatcher'), '3.1.0']);
  const again = c.installs();
  assert.equal(again.status, 0, again.said);
  for (const { said } of [first, again]) assert.doesNotMatch(said, /Another j41-dispatcher|the old one/);
  assert.doesNotMatch(again.said, /Open a new terminal, or/);
});
