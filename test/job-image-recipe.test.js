'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

test('the job image copies the modules the worker loads at startup', () => {
  const root = path.join(__dirname, '..');
  const docker = fs.readFileSync(path.join(root, 'Dockerfile.job-agent'), 'utf8');
  const build = fs.readFileSync(path.join(root, 'scripts/build-image.sh'), 'utf8');
  for (const name of ['chat-outbox.js', 'job-id.js', 'model-outage.js', 'identity-update.js']) {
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

// Task 4b item 7 follow-up / fix round 1 (M4): job-agent.js gained a module (budget-reversal.js)
// that the image did not copy, so every container would crash with MODULE_NOT_FOUND at startup.
// Every local module the worker can load must be in the image recipe and the build staging. The
// image is flat (src/x → /app/x; src/executors → /app/executors), so a module's path relative to
// src/ is its path in the image.
//
// The check walks the whole require graph from src/job-agent.js with a real parser (acorn, so
// comments never count): relative require() / import() / import-from, both quote styles, `../`,
// transitively. A require() or import() whose target it cannot resolve statically fails, unless it
// is listed in DYNAMIC_TARGETS with the file it loads. Only real COPY lines (Dockerfile) and real
// cp lines (build-image.sh) count — never comments — and each must put the file at its path.
const acorn = require('acorn');
const os = require('os');

// Dynamic loads the parser cannot follow, and what they load (asserted against the source).
const DYNAMIC_TARGETS = {
  'seal-package.js': [{ call: 'import(LIB_URL)', target: 'vendor/veruszsupportlib/index.mjs', proof: "path.join(__dirname, 'vendor', 'veruszsupportlib', 'index.mjs')" }],
};

function resolveLocal(fromFile, spec) {
  const base = path.resolve(path.dirname(fromFile), spec);
  for (const c of [base, `${base}.js`, `${base}.mjs`, `${base}.cjs`, `${base}.json`, path.join(base, 'index.js')]) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}

function walkAst(node, visit) {
  if (!node || typeof node.type !== 'string') return;
  visit(node);
  for (const k of Object.keys(node)) {
    const v = node[k];
    if (Array.isArray(v)) v.forEach((x) => walkAst(x, visit));
    else if (v && typeof v.type === 'string') walkAst(v, visit);
  }
}

/** The local modules reachable from `entry` (paths relative to srcDir), and every problem found. */
function requireGraph(srcDir, entry, dynamicTargets = DYNAMIC_TARGETS) {
  const needed = new Set();
  const problems = [];
  const todo = [path.join(srcDir, entry)];
  while (todo.length) {
    const file = todo.pop();
    const rel = path.relative(srcDir, file).split(path.sep).join('/');
    if (needed.has(rel)) continue;
    if (rel.startsWith('..')) { problems.push(`${rel}: outside src/ (not in the image)`); continue; }
    needed.add(rel);
    if (!/\.(c|m)?js$/.test(file)) continue;
    const code = fs.readFileSync(file, 'utf8');
    let ast;
    try {
      ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType: file.endsWith('.mjs') ? 'module' : 'script', allowHashBang: true, allowReturnOutsideFunction: true });
    } catch (e) {
      problems.push(`${rel}: cannot parse (${e.message})`);
      continue;
    }
    const allowed = [...(dynamicTargets[rel] || [])];
    const follow = (spec, how) => {
      if (!spec.startsWith('./') && !spec.startsWith('../')) return; // a package or a builtin
      const hit = resolveLocal(file, spec);
      if (!hit) problems.push(`${rel}: ${how}('${spec}') does not resolve`);
      else todo.push(hit);
    };
    const literal = (n) => (n && n.type === 'Literal' && typeof n.value === 'string' ? n.value
      : n && n.type === 'TemplateLiteral' && n.expressions.length === 0 ? n.quasis[0].value.cooked : null);
    const dynamic = (how, argNode) => {
      const call = `${how}(${code.slice(argNode ? argNode.start : 0, argNode ? argNode.end : 0)})`;
      const i = allowed.findIndex((d) => d.call === call);
      if (i < 0) { problems.push(`${rel}: ${call} cannot be resolved (add it to DYNAMIC_TARGETS with what it loads)`); return; }
      const d = allowed.splice(i, 1)[0];
      if (!code.includes(d.proof)) problems.push(`${rel}: ${call} no longer loads ${d.target} (${d.proof} not found)`);
      todo.push(path.join(srcDir, d.target));
    };
    walkAst(ast, (n) => {
      if (n.type === 'CallExpression' && n.callee.type === 'Identifier' && n.callee.name === 'require') {
        const spec = literal(n.arguments[0]);
        if (spec != null) follow(spec, 'require'); else dynamic('require', n.arguments[0]);
      } else if (n.type === 'ImportExpression') {
        const spec = literal(n.source);
        if (spec != null) follow(spec, 'import'); else dynamic('import', n.source);
      } else if ((n.type === 'ImportDeclaration' || n.type === 'ExportAllDeclaration' || n.type === 'ExportNamedDeclaration') && n.source) {
        follow(n.source.value, 'import');
      }
    });
    for (const d of allowed) problems.push(`${rel}: DYNAMIC_TARGETS lists ${d.call}, which is no longer there`);
  }
  return { needed, problems };
}

const norm = (p) => path.posix.normalize(p).replace(/^\.\//, '').replace(/\/$/, '');
const globRe = (g) => new RegExp(`^${g.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`);

/** Real COPY lines of a Dockerfile (comments and continuations handled), from src/ only. */
function dockerCopies(text) {
  const out = [];
  const lines = text.replace(/\\\r?\n/g, ' ').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!/^COPY\s/i.test(line)) continue; // comments start with '#'
    const parts = line.split(/\s+/).slice(1).filter((t) => !t.startsWith('--'));
    const dest = parts.pop();
    for (const src of parts) {
      if (!src.startsWith('src/')) continue;
      out.push({ src: norm(src.slice('src/'.length)), dest, dirDest: dest.endsWith('/') || dest === '.' });
    }
  }
  return out;
}

/** Is module `rel` (relative to src/) put at /app/<rel> by a real COPY? */
function copiedInImage(copies, srcDir, rel) {
  return copies.some(({ src, dest, dirDest }) => {
    const isDir = fs.existsSync(path.join(srcDir, src)) && fs.statSync(path.join(srcDir, src)).isDirectory();
    if (isDir) return rel.startsWith(`${src}/`) && norm(path.posix.join(dest, rel.slice(src.length + 1))) === rel;
    if (src.includes('*')) return globRe(src).test(rel) && dirDest && norm(path.posix.join(dest, path.posix.basename(rel))) === rel;
    if (src !== rel) return false;
    return norm(dirDest ? path.posix.join(dest, path.posix.basename(src)) : dest) === rel;
  });
}

/** Real cp lines of build-image.sh: sources under $DISPATCHER_DIR/src, staged under .build-temp/src. */
function buildStages(text) {
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!/^cp\s/.test(line)) continue; // comments start with '#'
    const parts = line.replace(/["']/g, '').split(/\s+/).slice(1);
    const recursive = parts.some((t) => /^-[a-zA-Z]*r/.test(t));
    const args = parts.filter((t) => !t.startsWith('-'));
    const dest = args.pop();
    if (!dest.startsWith('.build-temp/src')) continue;
    const destRel = dest.slice('.build-temp/src'.length).replace(/^\//, '');
    for (const src of args) {
      if (!src.startsWith('$DISPATCHER_DIR/src/')) continue;
      out.push({ src: norm(src.slice('$DISPATCHER_DIR/src/'.length)), destRel, dirDest: dest.endsWith('/') || destRel === '', recursive });
    }
  }
  return out;
}

function stagedByBuild(stages, rel) {
  return stages.some(({ src, destRel, dirDest, recursive }) => {
    if (src.includes('*')) return globRe(src).test(rel) && dirDest && norm(path.posix.join(destRel, path.posix.basename(rel))) === rel;
    if (recursive && rel.startsWith(`${src}/`)) return norm(path.posix.join(destRel, path.posix.basename(src), rel.slice(src.length + 1))) === rel;
    if (src !== rel) return false;
    return norm(dirDest ? path.posix.join(destRel, path.posix.basename(src)) : destRel) === rel;
  });
}

function recipeGaps(root) {
  const srcDir = path.join(root, 'src');
  const { needed, problems } = requireGraph(srcDir, 'job-agent.js');
  const copies = dockerCopies(fs.readFileSync(path.join(root, 'Dockerfile.job-agent'), 'utf8'));
  const stages = buildStages(fs.readFileSync(path.join(root, 'scripts/build-image.sh'), 'utf8'));
  for (const rel of needed) {
    if (!copiedInImage(copies, srcDir, rel)) problems.push(`Dockerfile.job-agent does not COPY ${rel} to ./${rel}`);
    if (!stagedByBuild(stages, rel)) problems.push(`scripts/build-image.sh does not stage ${rel} at .build-temp/src/${rel}`);
  }
  return { needed, problems };
}

test('every local module job-agent.js can load (the full require graph) is copied into the job image and staged by the build', () => {
  const root = path.join(__dirname, '..');
  const { needed, problems } = recipeGaps(root);
  assert.deepEqual(problems, []);
  // The walk is transitive and follows `../`, double quotes and the listed dynamic import.
  for (const rel of ['budget-reversal.js', 'job-id.js', 'config-loader.js', 'executors/base.js', 'model-outage.js', 'vendor/veruszsupportlib/index.mjs']) {
    assert.ok(needed.has(rel), `${rel} not reached: ${[...needed].join(', ')}`);
  }
});

test('every file that the Dockerfile copies from src/ is staged by the build: docker build stops at one that is not there', () => {
  const root = path.join(__dirname, '..');
  const srcDir = path.join(root, 'src');
  const stages = buildStages(fs.readFileSync(path.join(root, 'scripts/build-image.sh'), 'utf8'));
  const files = dockerCopies(fs.readFileSync(path.join(root, 'Dockerfile.job-agent'), 'utf8')).filter(({ src }) => !fs.statSync(path.join(srcDir, src)).isDirectory());
  assert.ok(files.length > 20);
  assert.deepEqual(files.filter(({ src }) => !stagedByBuild(stages, src)).map(({ src }) => src), []);
});

test('the recipe check itself: comments never count, `../` / double quotes / transitive requires are followed, an unlisted dynamic load fails', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-recipe-'));
  const w = (rel, body) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), body); };
  w('src/job-agent.js', `// require('./ghost')\n/* require("./ghost2") */\nconst a = require("./a");\nconst s = \`require('./ghost3')\`;\n`);
  w('src/a.js', "module.exports = require('./sub/c');\n");
  w('src/sub/c.js', "const d = require('../d.js');\n");
  w('src/d.js', 'module.exports = 1;\n');
  w('Dockerfile.job-agent', [
    'COPY src/job-agent.js ./', 'COPY src/a.js ./', '# COPY src/d.js ./', 'COPY --chown=node:node src/sub \\', '  ./sub',
  ].join('\n'));
  w('scripts/build-image.sh', [
    'cp "$DISPATCHER_DIR/src/job-agent.js" .build-temp/src/', 'cp "$DISPATCHER_DIR/src/a.js" .build-temp/src/',
    '# cp "$DISPATCHER_DIR/src/d.js" .build-temp/src/', 'mkdir -p .build-temp/src/sub', 'cp "$DISPATCHER_DIR/src/sub/"*.js .build-temp/src/sub/',
  ].join('\n'));
  let r = recipeGaps(root);
  assert.deepEqual([...r.needed].sort(), ['a.js', 'd.js', 'job-agent.js', 'sub/c.js'], 'comments and strings are not requires');
  assert.deepEqual(r.problems.sort(), [
    'Dockerfile.job-agent does not COPY d.js to ./d.js',
    'scripts/build-image.sh does not stage d.js at .build-temp/src/d.js',
  ], 'a commented-out COPY / cp does not count');
  // copied, but to the wrong place
  w('Dockerfile.job-agent', ['COPY src/job-agent.js ./', 'COPY src/a.js ./', 'COPY src/d.js ./lib/', 'COPY src/sub ./sub'].join('\n'));
  w('scripts/build-image.sh', ['cp "$DISPATCHER_DIR/src/job-agent.js" .build-temp/src/', 'cp "$DISPATCHER_DIR/src/a.js" .build-temp/src/', 'cp "$DISPATCHER_DIR/src/d.js" .build-temp/src/', 'cp "$DISPATCHER_DIR/src/sub/"*.js .build-temp/src/sub/'].join('\n'));
  assert.deepEqual(recipeGaps(root).problems, ['Dockerfile.job-agent does not COPY d.js to ./d.js']);
  // a dynamic load it cannot follow, and a require that does not resolve
  w('src/d.js', "const x = './e'; module.exports = require(x); import('./missing.mjs');\n");
  r = recipeGaps(root);
  assert.ok(r.problems.some((p) => /d\.js: require\(x\) cannot be resolved/.test(p)), r.problems.join('\n'));
  assert.ok(r.problems.some((p) => /d\.js: import\('\.\/missing\.mjs'\) does not resolve/.test(p)), r.problems.join('\n'));
  // a listed dynamic target is followed (and must still be in the source)
  const g = requireGraph(path.join(root, 'src'), 'job-agent.js', { 'd.js': [{ call: 'require(x)', target: 'sub/c.js', proof: "const x = './e'" }] });
  assert.equal(g.problems.some((p) => /require\(x\)/.test(p)), false, g.problems.join('\n'));
  const stale = requireGraph(path.join(root, 'src'), 'job-agent.js', { 'd.js': [{ call: 'require(x)', target: 'sub/c.js', proof: 'not there' }] });
  assert.ok(stale.problems.some((p) => /no longer loads sub\/c\.js/.test(p)), stale.problems.join('\n'));
  fs.rmSync(root, { recursive: true, force: true });
});
