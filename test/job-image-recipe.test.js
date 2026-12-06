'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

test('the job image copies the modules the worker loads at startup', () => {
  const root = path.join(__dirname, '..');
  const docker = fs.readFileSync(path.join(root, 'Dockerfile.job-agent'), 'utf8');
  const build = fs.readFileSync(path.join(root, 'scripts/build-image.sh'), 'utf8');
  for (const name of ['chat-outbox.js', 'job-id.js', 'model-outage.js']) {
    assert.match(docker, new RegExp(`COPY src/${name.replace('.', '\\.')} \\./`));
    assert.match(build, new RegExp(`src/${name.replace('.', '\\.')}`));
    assert.equal(fs.existsSync(path.join(root, 'src', name)), true);
  }
  const worker = fs.readFileSync(path.join(root, 'src/job-agent.js'), 'utf8');
  assert.match(worker, /require\('\.\/chat-outbox'\)/);
  assert.match(worker, /require\('\.\/model-outage'\)/);
  const llm = fs.readFileSync(path.join(root, 'src/executors/local-llm.js'), 'utf8');
  assert.match(llm, /require\('\.\.\/model-outage'\)/);
  const outbox = fs.readFileSync(path.join(root, 'src/chat-outbox.js'), 'utf8');
  const teardown = fs.readFileSync(path.join(root, 'src/job-agent-teardown.js'), 'utf8');
  assert.match(outbox, /require\('\.\/job-id'\)/);
  assert.match(teardown, /require\('\.\/job-id'\)/);
});

// Task 4b item 7 follow-up: job-agent.js gained a module (budget-reversal.js) that the image
// did not copy, so every container would crash with MODULE_NOT_FOUND at startup. Every local
// module the worker requires must be in the image recipe and the build staging.
test('every local module job-agent.js requires is copied into the job image and staged by the build', () => {
  const root = path.join(__dirname, '..');
  const docker = fs.readFileSync(path.join(root, 'Dockerfile.job-agent'), 'utf8');
  const build = fs.readFileSync(path.join(root, 'scripts/build-image.sh'), 'utf8');
  const worker = fs.readFileSync(path.join(root, 'src/job-agent.js'), 'utf8');
  const names = new Set();
  for (const m of worker.matchAll(/require\('\.\/([^']+)'\)/g)) {
    if (m[1].startsWith('executors/')) continue; // the whole executors dir is copied
    names.add(m[1].endsWith('.js') ? m[1] : `${m[1]}.js`);
  }
  assert.ok(names.has('budget-reversal.js'), [...names].join(', '));
  for (const name of names) {
    const esc = name.replace(/[.]/g, '\\.');
    assert.match(docker, new RegExp(`COPY src/${esc} \\./`), `Dockerfile.job-agent misses ${name}`);
    assert.match(build, new RegExp(`src/${esc}`), `scripts/build-image.sh misses ${name}`);
  }
});
