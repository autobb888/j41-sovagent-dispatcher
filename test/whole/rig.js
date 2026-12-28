'use strict';
/**
 * The whole run: Junction41, Postgres, a seller's and a buyer's dispatcher as the processes that they are, with one stand-in
 * Verus node for all of them (node.js). Every run has its own database, folders, ports and clock.
 *
 *   J41_RIG_BACKEND  Junction41, built (`dist/`). Default /dev/shm/j41-rig/j41. rig.js builds nothing: see README.md.
 *   J41_RIG_PG       a throwaway Postgres server. Default 127.0.0.1:55461, in the container j41-pg-check.
 *   J41_RIG_DIR      where the homes are. Default /dev/shm/j41-rig.
 *   J41_RIG_KEEP=1   leaves the folders and the database for a look at them.
 *
 * `createRig({ node })` takes another node than the stand-in: real-node.js has a private chain of real ones.
 */
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { createRequire } = require('node:module');

const DIR = process.env.J41_RIG_DIR || '/dev/shm/j41-rig';
// This process loads parts of the dispatcher too. It must not find the real ~/.j41.
process.env.HOME = path.join(DIR, 'h');
fs.mkdirSync(process.env.HOME, { recursive: true });
const { createBetween } = require('./between');
const { createNames } = require('./names');
const { createNode } = require('./node');

process.env.J41_ALLOW_INSECURE = '1'; // http to loopback, for the SDK in this process too
const HERE = path.join(__dirname, '..', '..');
const PRELOAD = path.join(__dirname, 'preload.js');
const BACKEND = process.env.J41_RIG_BACKEND || '/dev/shm/j41-rig/j41';
const PG = process.env.J41_RIG_PG || 'postgres://postgres:x@127.0.0.1:55461';
const TEMPLATE = 'j41_throwaway_rig';
const HOUR = 3_600_000;
const templateOf = (backend) => (backend === BACKEND ? TEMPLATE : `${TEMPLATE}_of_${crypto.createHash('sha256').update(backend).digest('hex').slice(0, 8)}`);

const canRun = () => fs.existsSync(path.join(BACKEND, 'dist', 'index.js'));

/** Free ports that differ: all are held until the last is known. */
async function freePorts(count) {
  const held = await Promise.all(Array.from({ length: count }, () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => resolve(s)); })));
  const ports = held.map((s) => s.address().port);
  await Promise.all(held.map((s) => new Promise((r) => { s.close(r); })));
  return ports;
}

async function until(what, fn, ms = 90_000) {
  const end = performance.now() + ms;
  let last;
  for (;;) {
    try { const v = await fn(); if (v) return v; last = undefined; } catch (e) { if (e.isOver) throw e; last = e; }
    if (performance.now() > end) throw new Error(`waited ${Math.round(ms / 1000)} s for: ${what}${last ? ` (${last.message})` : ''}`);
    await new Promise((r) => { setTimeout(r, 200); });
  }
}

// ── Postgres ────────────────────────────────────────────────────────────────

const pg = () => createRequire(path.join(BACKEND, 'package.json'))('pg');
async function withClient(database, use) {
  const client = new (pg().Client)({ connectionString: `${PG}/${database}` });
  await client.connect();
  try { return await use(client); } finally { await client.end(); }
}

/** Every database of the rig is a copy of this one, which is made from nothing by Junction41's own migrations, once for each state of them. Another Junction41 has one of its own. */
async function template(backend) {
  const TEMPLATE = templateOf(backend);
  const folder = path.join(backend, 'dist', 'db', 'migrations');
  const files = fs.readdirSync(folder).filter((f) => f.endsWith('.js')).sort();
  const hash = crypto.createHash('sha256');
  for (const f of files) hash.update(f).update(fs.readFileSync(path.join(folder, f)));
  const mark = hash.digest('hex');
  await withClient('postgres', async (admin) => {
    await admin.query('SELECT pg_advisory_lock(4141100)'); // runs side by side
    const { rows: [is] } = await admin.query("SELECT shobj_description(oid, 'pg_database') AS mark FROM pg_database WHERE datname = $1", [TEMPLATE]);
    if (is?.mark === mark) return;
    await admin.query(`DROP DATABASE IF EXISTS ${TEMPLATE} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${TEMPLATE}`);
    const child = spawn(process.execPath, [path.join(backend, 'dist', 'db', 'migrate.js')], { cwd: backend, env: { PATH: '/usr/bin:/bin', DATABASE_URL: `${PG}/${TEMPLATE}` }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    for (const s of [child.stdout, child.stderr]) s.on('data', (c) => { out += c; });
    const code = await new Promise((r) => { child.on('close', r); });
    if (code !== 0) throw new Error(`the migrations failed:\n${out.slice(-2000)}`);
    // now() of the rig: this schema stands before pg_catalog, and after public, where new tables go.
    await withClient(TEMPLATE, async (db) => {
      await db.query('CREATE SCHEMA rig');
      await db.query('CREATE TABLE rig.clock (ahead interval NOT NULL)');
      await db.query("INSERT INTO rig.clock VALUES ('0')");
      await db.query('CREATE FUNCTION rig.now() RETURNS timestamptz LANGUAGE sql STABLE AS $$ SELECT pg_catalog.now() + (SELECT ahead FROM rig.clock) $$');
      // The defaults of the columns were bound to the other now() when their tables were made.
      const { rows } = await db.query(`SELECT c.oid::regclass::text AS tab, a.attname AS col, pg_get_expr(d.adbin, d.adrelid) AS def FROM pg_attrdef d JOIN pg_class c ON c.oid = d.adrelid
        JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND pg_get_expr(d.adbin, d.adrelid) ~* 'now\\(\\)|CURRENT_TIMESTAMP'`);
      for (const { tab, col, def } of rows) await db.query(`ALTER TABLE ${tab} ALTER COLUMN "${col}" SET DEFAULT ${def.replace(/(?<![.\w])now\(\)|CURRENT_TIMESTAMP/gi, 'rig.now()')}`);
    });
    await admin.query(`COMMENT ON DATABASE ${TEMPLATE} IS '${mark}'`);
  });
}

async function createDatabase(name, backend) {
  await template(backend);
  await withClient('postgres', async (admin) => {
    await admin.query('SELECT pg_advisory_lock(4141100)');
    await admin.query(`CREATE DATABASE ${name} TEMPLATE ${templateOf(backend)}`);
    await admin.query(`ALTER DATABASE ${name} SET search_path = public, rig, pg_catalog`);
  });
  const pool = new (pg().Pool)({ connectionString: `${PG}/${name}`, max: 2 });
  pool.on('error', () => {});
  return {
    url: `${PG}/${name}`,
    /** A look into Junction41's tables, for what no program shows. */
    sql: async (text, values = []) => (await pool.query(text, values)).rows,
    async drop() {
      await pool.end();
      await withClient('postgres', (admin) => admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`));
    },
  };
}

// ── processes ───────────────────────────────────────────────────────────────

/** What was asked of Junction41, by its log: `POST /v1/jobs/{p}/accept`, each once. */
const askedRoutes = (log) => [...new Set([...log.matchAll(/"method": "([A-Z]+)",\s+"url": "([^"?]+)/g)].map(([, method, url]) => `${method} ${url.split('/').map((p) => (/[0-9a-f]{8}|@|%40|^i[A-Za-z0-9]{33}$/.test(p) ? '{p}' : p)).join('/')}`))].sort();

/** A process of the rig. Its output goes to a file, and `said()` reads it. */
function start(file, args, { cwd, env, log, errors = log, stdin = 'ignore' }) {
  const from = fs.existsSync(log) ? fs.statSync(log).size : 0;
  const fd = fs.openSync(log, 'a', 0o600);
  const fdErrors = errors === log ? fd : fs.openSync(errors, 'a', 0o600);
  const child = spawn(process.execPath, [file, ...args], { cwd, env, stdio: [stdin, fd, fdErrors] });
  for (const f of new Set([fd, fdErrors])) fs.closeSync(f);
  const p = { child, pid: child.pid, log, exited: null, said: () => fs.readFileSync(log).subarray(from).toString() };
  p.exit = new Promise((r) => { child.on('exit', (code, signal) => { p.exited = { code, signal }; r(p.exited); }); });
  /** Ends it, and waits until it is gone. */
  p.stop = async (signal = 'SIGTERM', ms = 60_000) => {
    if (p.exited) return p.exited;
    child.kill(signal);
    const timer = setTimeout(() => child.kill('SIGKILL'), ms);
    const how = await p.exit;
    clearTimeout(timer);
    return how;
  };
  return p;
}

/** Memory and processor time of a process until now, from the kernel. */
function usage(pid) {
  try {
    const peak = /VmHWM:\s+(\d+) kB/.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'));
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ');
    return { peakMB: Math.round(Number(peak[1]) / 1024), cpuSeconds: (Number(stat[11]) + Number(stat[12])) / 100 };
  } catch { return null; }
}

// ── the rig ─────────────────────────────────────────────────────────────────

/**
 * @param {{name: string, contracts?: string, env?: object, blockMs?: number, backend?: string}} o `contracts`: J41_CONTRACT_MODES for Junction41.
 *   `backend`: another built Junction41 to begin with. `rig.j41.folder` is the one that the next start takes.
 *   `hasNames`: sellers have https://<name>.rig.test, as behind a tunnel, and `rig.names` can give such a name to anything (names.js).
 */
async function createRig({ name, contracts = '', env: more = {}, blockMs = 5000, port, node: given = null, isBetween = false, hasNames = false, backend = BACKEND } = {}) {
  if (!canRun()) throw new Error(`no built Junction41 at ${BACKEND}: see test/whole/README.md`);
  const id = `${name}_${process.pid}`.replace(/[^a-z0-9_]/gi, '').toLowerCase();
  const home = path.join(DIR, id);
  fs.mkdirSync(path.join(home, 'tmp'), { recursive: true, mode: 0o700 });
  // Junction41 takes data only where 20 GB are free, so its folder is on the disk.
  const dataDir = fs.mkdtempSync(path.join('/tmp', `j41-rig-${id}-`));
  const clockFile = path.join(home, 'clock');
  fs.writeFileSync(clockFile, '0');
  let ahead = 0;
  let hasJumped = false;
  const real = Date.now; // a test may move Date.now for a call of the SDK in this process
  const now = () => real() + ahead;
  const node = given ?? await createNode({ now });
  node.everyBlock(blockMs);
  const db = await createDatabase(`${TEMPLATE}_${id}`, backend);
  const ports = await freePorts(29);
  const doors = { 8080: ports.shift(), 3000: ports.shift(), 443: ports.shift() };
  const names = hasNames ? await createNames({ port: doors[443], dir: home }) : null;
  const fee = node.addIdentity('platformfees', { root: true });
  const running = new Set();
  const base = { J41_ALLOW_INSECURE: '1', PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, TMPDIR: path.join(home, 'tmp'), TZ: 'UTC', J41_RIG_CLOCK: clockFile, NODE_OPTIONS: `--require ${JSON.stringify(PRELOAD)}`, ...(names && { NODE_EXTRA_CA_CERTS: names.cert }) };

  // ── Junction41 ──
  const j41 = { port: port || ports.shift(), proc: null, folder: backend };
  j41.url = `http://127.0.0.1:${j41.port}`;
  // With `isBetween`, everybody talks to between.js, and Junction41 is behind it.
  const behind = isBetween ? ports.shift() : j41.port;
  const between = isBetween ? await createBetween({ port: j41.port, to: behind }) : null;
  const j41Env = {
    ...base, HOME: home, NODE_ENV: 'development', LOG_LEVEL: 'info', DATABASE_URL: db.url, API_HOST: '127.0.0.1', API_PORT: String(behind), PUBLIC_URL: j41.url,
    VERUS_RPC_HOST: '127.0.0.1', VERUS_RPC_PORT: String(node.port), VERUS_RPC_USER: node.user, VERUS_RPC_PASS: node.password, VERUS_RPC_IDENTITY_CACHE_TTL_MS: '1000',
    CHAIN: 'VRSCTEST', PLATFORM_FEE_ADDRESS: fee.address, PLATFORM_SIGNER_ADDRESS: node.platform.address, INDEXER_START_BLOCK: String(node.from ?? 150), POLL_INTERVAL_MS: '1000', MIN_CONFIRMATIONS: '0',
    COOKIE_SECRET: crypto.randomBytes(32).toString('hex'), WEBHOOK_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'), RENTAL_SECRETS_KEY: crypto.randomBytes(32).toString('hex'),
    ONBOARD_CHALLENGE_SECRET: crypto.randomBytes(32).toString('hex'), RATE_LIMIT_MAX: '100000', SSRF_ALLOW_LOCALHOST: 'true', SSRF_ALLOW_TEST_PORTS: 'true',
    J41_RIG_DOORS: JSON.stringify(doors), J41_CONTRACT_MODES: contracts, ...more,
  };
  j41.start = async () => {
    j41.proc = start(path.join(j41.folder, 'dist', 'index.js'), [], { cwd: dataDir, env: j41Env, log: path.join(home, 'j41.log') });
    running.add(j41.proc);
    await until('Junction41 to answer', async () => {
      if (j41.proc.exited) throw Object.assign(new Error(`Junction41 left: ${j41.proc.said().slice(-1500)}`), { isOver: true });
      return (await fetch(`${j41.url}/v1/tx/info`)).ok;
    });
  };
  j41.stop = (signal) => j41.proc.stop(signal);
  /** The migrations of `j41.folder`, by the program that a release runs. Gives what it said. */
  j41.migrate = async () => {
    const p = start(path.join(j41.folder, 'dist', 'db', 'migrate.js'), [], { cwd: j41.folder, env: { ...base, HOME: home, DATABASE_URL: db.url }, log: path.join(home, 'migrate.log') });
    const { code } = await p.exit;
    if (code !== 0) throw new Error(`the migrations ended with ${code}: ${p.said().slice(-1500)}`);
    return p.said();
  };
  /**
   * What it logged as a warning or worse: {level, text}, the text with what belongs to it. Where the clock jumped by the 2 minutes in which the
   * payment scanner has to look, its alarm says only that; a scanner that really stopped would let no payment arrive in the run.
   */
  j41.troubles = (level = /WARN|ERROR|FATAL/) => fs.readFileSync(path.join(home, 'j41.log'), 'utf8').replace(/\x1b\[\d+m/g, '').split(/^(?=\[\d\d:\d\d:\d\d)/m)
    .map((text) => ({ level: /^\[[^\]]+\] (\w+)/.exec(text)?.[1] ?? '', text: text.trim() })).filter((l) => level.test(l.level) && !(hasJumped && /payment scanner has not read the chain within the bound/.test(l.text)));

  // ── a seller's or a buyer's computer ──
  /**
   * @param {string} who the sovagent's folder and its name on the chain
   * @param {{kind?: string, contentmultimap?: object, code?: string, door?: 8080|3000, config?: string, agentConfig?: object, coins?: number}} o
   *   `code`: the dispatcher's program, this one's by default. `apiUrl`: Junction41 under another address
   */
  function createComputer(who, { kind = 'general', contentmultimap = {}, code = HERE, door, config = '', agentConfig, coins = 100, env: own = {}, soul = 'You answer in one line.\n', runtime = 'local', atOnce = 4, apiUrl = j41.url } = {}) {
    const itsHome = path.join(home, who);
    const dir = path.join(itsHome, '.j41', 'dispatcher');
    const agentDir = path.join(dir, 'agents', who);
    fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
    const key = node.addIdentity(who, { contentmultimap });
    if (coins) node.fund(key.address, coins);
    const write = (file, content) => fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content), { mode: 0o600 });
    write(path.join(agentDir, 'keys.json'), { identity: key.identity, iAddress: key.iAddress, address: key.address, wif: key.wif, network: 'verustest', kind });
    write(path.join(agentDir, 'finalize-state.json'), { stage: 'ready' });
    write(path.join(agentDir, 'SOUL.md'), soul);
    if (agentConfig) write(path.join(agentDir, 'agent-config.json'), agentConfig);
    write(path.join(itsHome, '.j41', 'dispatcher-security-initialized'), 'rig');
    write(path.join(dir, 'config.json'), { runtime });
    const [healthPort, controlPort, egressPort] = ports.splice(0, 3);
    if (door) names?.lead(who, doors[door]);
    // It starts its workers with `node` from PATH and few variables: this one gives them the clock and the guard too.
    fs.mkdirSync(path.join(itsHome, 'bin'));
    write(path.join(itsHome, 'bin', 'node'), `#!/bin/sh\nexport J41_ALLOW_INSECURE=1 J41_RIG_CLOCK='${clockFile}' NODE_OPTIONS='${base.NODE_OPTIONS}'\nexec '${process.execPath}' "$@"\n`);
    write(path.join(itsHome, 'bin', 'j41-dispatcher'), `#!/bin/sh\nexec '${process.execPath}' '${path.join(code, 'src', 'cli.js')}' "$@"\n`);
    for (const f of ['node', 'j41-dispatcher']) fs.chmodSync(path.join(itsHome, 'bin', f), 0o755);
    const env = { ...base, PATH: `${path.join(itsHome, 'bin')}:${base.PATH}`, HOME: itsHome, J41_EGRESS_PROXY_PORT: String(egressPort), TMPDIR: itsHome, J41_RIG_DISPATCHER: '1', J41_SIGNING_MODE: 'light', J41_RIG_DOORS: JSON.stringify(doors), J41_SIGNING_BROKER: '0', J41_CONTRACT_MODES: contracts, ...own };
    const c = {
      who, home: itsHome, dir, agentDir, code, door, website: door && (names ? names.of(who) : `http://${who}.rig.test:${door}`), proc: null, healthPort, controlPort, identity: key.identity, iAddress: key.iAddress, address: key.address, wif: key.wif,
      said: () => (c.proc ? c.proc.said() : ''),
      read: (name) => { try { return JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { return null; } },
      agentConfig: (value) => write(path.join(agentDir, 'agent-config.json'), value),
      configure(more = '') {
        write(path.join(dir, 'config.toml'), [
          '[platform]', `api_url = "${apiUrl}"`, 'network = "verustest"', `fee_address = "${fee.address}"`,
          '[chain]', `rpc_url = "${node.url}"`, `rpc_user = "${node.user}"`, `rpc_password = "${node.password}"`,
          '[runtime]', `health_port = ${healthPort}`, `control_api_port = ${controlPort}`, 'require_finalize = false', `max_concurrent = ${atOnce}`, `mode = "${runtime}"`, 'allow_local_upstream = true',
          ...(door ? [`webhook_url = "${c.website}"`] : []),
          '[poll]', 'interval_ms = 10000', config, more, '',
        ].join('\n'));
      },
      /** The dispatcher itself. A seller with a door takes Junction41's webhooks there. */
      async start({ args = [] } = {}) {
        c.proc = start(path.join(c.code, 'src', 'cli.js'), ['start', '--dev-unsafe', ...(door ? ['--webhook-url', c.website, '--webhook-port', String(doors[door])] : []), ...args], {
          cwd: itsHome, env, log: path.join(itsHome, 'dispatcher.log'),
        });
        running.add(c.proc);
        await until(`${who}'s dispatcher to be up`, () => {
          if (c.proc.exited) throw Object.assign(new Error(`it left (${JSON.stringify(c.proc.exited)}): ${c.said().slice(-2500)}`), { isOver: true });
          return c.said().includes('Startup complete');
        }, 120_000);
        return c.proc;
      },
      stop: (signal) => c.proc.stop(signal),
      /** From now on this seller's data isn't what they sold: 'wrong' or 'rubbish', and for a skill 'package', or 'list' from before it is published (cheat.js). Without a name it is again. */
      cheat(name) {
        const file = path.join(itsHome, 'cheat');
        if (name) write(file, name); else fs.rmSync(file, { force: true });
      },
      /** Until Junction41 has read its identity from the chain. */
      listed: () => until(`Junction41 to know ${who}`, async () => (await db.sql("SELECT 1 FROM agents WHERE verus_id = $1 AND status = 'active'", [key.iAddress])).length === 1),
      /** A command of its CLI, started. `out()` is what it said; it can be stopped. */
      command(...args) {
        const log = path.join(itsHome, `cli-${crypto.randomBytes(4).toString('hex')}.log`);
        const p = start(path.join(c.code, 'src', 'cli.js'), args, { cwd: itsHome, env, log, errors: `${log}.err` });
        running.add(p);
        p.exit.then(() => running.delete(p));
        return Object.assign(p, { out: p.said, err: () => fs.readFileSync(`${log}.err`, 'utf8'), name: `${who}: ${args.join(' ')}` });
      },
      /** The same to its end. With --json, `json` is what it printed, which has to be one JSON object and nothing else. `err`: its stderr. */
      async cli(...args) {
        const p = c.command(...args);
        const timer = setTimeout(() => p.child.kill('SIGKILL'), 240_000);
        const { code, signal } = await p.exit;
        clearTimeout(timer);
        const answer = { code: code ?? signal, out: p.out(), err: p.err(), json: null };
        if (args.includes('--json')) {
          try { answer.json = JSON.parse(answer.out); } catch { throw new Error(`${p.name} (${answer.code}) printed no JSON object alone: ${answer.out.slice(-800)}\n${answer.err.slice(-800)}`); }
        }
        return answer;
      },
      /**
       * A line as a person types it into a terminal, word for word as the docs have it. `answers`: [[/what it asks/, 'what is typed'], …], in this order.
       * In a menu, { choose: /what the line says/ } goes down to that line and takes it, { tick: … } marks it in a list of boxes. Gives { code, out } with what the terminal showed. `mayAsk`: it is fine if a question doesn't come.
       */
      async types(line, answers = [], { ms = 240_000, mayAsk = false } = {}) {
        const child = spawn('script', ['-qfec', line, '/dev/null'], { cwd: itsHome, env: { ...env, TERM: 'dumb', SHELL: '/bin/sh' }, stdio: ['pipe', 'pipe', 'pipe'] });
        const p = { child, pid: child.pid, exited: null, stop: async () => { child.kill('SIGKILL'); } };
        running.add(p);
        let out = '';
        let from = 0;
        const left = [...answers];
        child.stdin.on('error', () => {});
        let menu = null;
        let looks = null;
        /** Looks where the arrow of the menu stands, once it is drawn: takes the line, or goes one down. */
        const goes = () => {
          clearTimeout(looks);
          looks = setTimeout(() => {
            const at = out.slice(from).split('\n').filter((l) => /^\s*❯/.test(l)).at(-1);
            if (!at) return;
            const isThere = (menu.choose ?? menu.tick).test(at);
            const key = isThere ? { choose: '\r', tick: ' \r' }[Object.keys(menu)[0]] : '\x1b[B';
            if (isThere) menu = null;
            from = out.length;
            child.stdin.write(key);
          }, 100);
        };
        for (const s of [child.stdout, child.stderr]) s.on('data', (c) => {
          out += c;
          if (menu) { goes(); return; }
          const asked = left.length && left[0][0].exec(out.slice(from));
          if (!asked) return;
          from += asked.index + asked[0].length;
          const [, answer] = left.shift();
          if (typeof answer === 'object') { menu = answer; goes(); return; }
          setTimeout(() => child.stdin.write(`${answer}\r`), 100);
        });
        const timer = setTimeout(() => child.kill('SIGKILL'), ms);
        const code = await new Promise((r) => { child.on('close', (c, signal) => r(c ?? signal)); });
        clearTimeout(timer);
        running.delete(p);
        if (left.length && !mayAsk) throw new Error(`"${line}" (${code}) never asked ${left[0][0]}: ${out.slice(-1500)}`);
        // eslint-disable-next-line no-control-regex
        return { code, out: out.replace(/\x1b\[[\d;?]*[a-zA-Z]/g, '').replace(/\r/g, '') };
      },
      /** A client of the SDK that is signed in as this one, for what no command does. */
      async client() {
        const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js');
        const agent = new J41Agent({ apiUrl: j41.url, wif: key.wif, identityName: key.identity, iAddress: key.iAddress });
        await agent.authenticate();
        return agent.client;
      },
    };
    c.configure();
    return c;
  }

  const endLeftovers = () => { for (const p of leftovers(home)) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } } };
  // A run that somebody stops takes its programs along. Its folder and its database stay, to look at.
  const onStop = () => { console.log(`stopped; kept: ${home}, ${dataDir}, ${db.url.replace(/.*\//, '')}`); endLeftovers(); process.exit(1); };
  for (const s of STOPS) process.once(s, onStop);
  const rig = {
    name, home, node, j41, between, names, sql: db.sql, databaseUrl: db.url, fee, now, until, usage, doors, dataDir, createComputer,
    /** All clocks go on by `ms`, and the chain makes its blocks for that time. The programs' timers don't know of it. */
    async passTime(ms) {
      ahead += ms;
      hasJumped ||= ms >= 120_000;
      fs.writeFileSync(`${clockFile}.new`, String(ahead));
      fs.renameSync(`${clockFile}.new`, clockFile);
      await db.sql("UPDATE rig.clock SET ahead = $1 * interval '1 millisecond'", [ahead]);
      node.minePast(ms);
    },
    /** Junction41's disk is full, or it isn't any more. Junction41 looks at each file that somebody sends. */
    diskIsFull(isFull) { if (isFull) fs.writeFileSync(path.join(home, 'free'), '0'); else fs.rmSync(path.join(home, 'free'), { force: true }); },
    async close() {
      for (const s of STOPS) process.off(s, onStop);
      for (const p of running) await p.stop('SIGKILL');
      endLeftovers();
      between?.close();
      names?.close();
      await node.close();
      if (process.env.J41_RIG_ROUTES) fs.appendFileSync(process.env.J41_RIG_ROUTES, askedRoutes(fs.readFileSync(path.join(home, 'j41.log'), 'utf8')).map((r) => `${name} ${r}\n`).join(''));
      if (process.env.J41_RIG_KEEP === '1') { console.log(`kept: ${home}, ${dataDir}, ${db.url.replace(/.*\//, '')}`); return; }
      await db.drop();
      for (const d of [home, dataDir]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
  return rig;
}

const STOPS = ['SIGTERM', 'SIGINT', 'SIGHUP'];
/** The processes that still live in a home of this rig: workers that a dispatcher left. */
function leftovers(home) {
  return fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p) && Number(p) !== process.pid).filter((p) => {
    try { return fs.readFileSync(`/proc/${p}/environ`, 'utf8').split('\0').includes(`J41_RIG_CLOCK=${path.join(home, 'clock')}`); } catch { return false; }
  }).map(Number);
}

module.exports = { createRig, startProcess: start, until, usage, canRun, HOUR, HERE, BACKEND };
