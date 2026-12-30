'use strict';
/**
 * Closest automated stand-in for "curl | bash on a stock Ubuntu 24.04 VM".
 * Guest has curl/ca-certificates/xz-utils only — no Node, no Docker engine.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const INSTALL = path.join(ROOT, 'scripts', 'install.sh');
const NODE_PIN = /^NODE_PIN="([\d.]+)"$/m.exec(require('node:fs').readFileSync(INSTALL, 'utf8'))[1];

function dockerOk() {
  const r = spawnSync('docker', ['info'], { encoding: 'utf8', timeout: 8000, stdio: 'pipe' });
  return r.status === 0;
}

// It needs Ubuntu's servers, Docker Hub and nodejs.org. On GitHub it has a job of its own, which may be red (.github/workflows/ci.yml).
const SKIP = process.env.TESTS_WITHOUT_OUTSIDE === 'yes' ? 'needs other people\'s servers: it has a job of its own' : !dockerOk();

test('ubuntu 24.04 without node or docker: Node 22 tarball + fail-closed, no runtime=local', {
  skip: SKIP,
  timeout: 180000,
}, () => {
  const r = spawnSync('docker', [
    'run', '--rm',
    '-e', 'J41_SKIP_NPM=1',
    '-e', 'HOME=/root',
    '-v', `${INSTALL}:/install.sh:ro`,
    'ubuntu:24.04',
    'bash', '-lc',
    [
      'export DEBIAN_FRONTEND=noninteractive',
      'apt-get update -qq',
      'apt-get install -y -qq curl ca-certificates xz-utils >/dev/null',
      'bash /install.sh; ec=$?',
      'echo EXIT:$ec',
      'if [ -x /root/.local/node/bin/node ]; then /root/.local/node/bin/node --version; else echo NO_NODE; fi',
      'exit 0',
    ].join('\n'),
  ], { encoding: 'utf8', timeout: 170000 });

  const out = `${r.stdout || ''}\n${r.stderr || ''}`;
  assert.equal(r.status, 0, `docker run failed\n${out}`);
  assert.match(out, /EXIT:1/, `installer must fail-closed on missing Docker\n${out}`);
  assert.match(out, new RegExp(`v${NODE_PIN.replaceAll('.', '\\.')}`), `must install pinned Node ${NODE_PIN}\n${out}`);
  assert.doesNotMatch(out, /runtime:\s*local/i);
  assert.doesNotMatch(out, /NO_NODE/);
  assert.match(out, /docker/i);
});
