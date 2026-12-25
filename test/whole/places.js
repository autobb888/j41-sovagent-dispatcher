'use strict';
/** Where the words of a sealed hire must not be: everything that Junction41, a SovGuard and the computers of both sides keep of a run. */
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { createMarkers, filesIn } = require('./markers');

/** What is meant to have the words on the computers of the two: their folders, and `cli-….log`, where the rig keeps what a command showed on their screen. */
const HAS_WORDS = (at) => /\/(sealed-hires|incoming|work2?|again|ask\.txt|h|cli-[0-9a-f]{8}\.log)(\/|$)/.test(at);

/** What a container of SovGuard has: its log, and every file that it can write. Its own files are read-only. */
function keptBy(container) {
  const docker = (...args) => { const is = spawnSync('docker', args, { maxBuffer: 1 << 28 }); if (is.status !== 0) throw new Error(`docker ${args[0]}: ${is.stderr}`); return Buffer.concat([is.stdout, is.stderr]); };
  const [{ Mounts, HostConfig }] = JSON.parse(docker('inspect', container).toString());
  const folders = [...Mounts.filter((m) => m.RW).map((m) => m.Destination), ...Object.keys(HostConfig.Tmpfs ?? {})].filter((d) => d !== '/tmp');
  return [
    { name: `the log of ${container}`, bytes: docker('logs', container) },
    { name: `the files of ${container}`, bytes: Buffer.concat([docker('exec', container, 'sh', '-c', `find ${['/tmp', ...folders].join(' ')} | sort; find ${['/tmp', ...folders].join(' ')} -type f -exec cat {} +`), docker('diff', container)]) },
  ];
}

/** Everything that Junction41 and this computer keep of a run, but the folders that are meant to have the words. */
async function places({ rig, seller, buyer, parties = [seller, buyer], guard }) {
  const dump = path.join(rig.home, 'dump.sql');
  const url = new URL(rig.databaseUrl);
  await new Promise((resolve, reject) => {
    const child = spawn('docker', ['exec', 'j41-pg-check', 'pg_dump', '-U', 'postgres', '--inserts', url.pathname.slice(1)], { stdio: ['ignore', fs.openSync(dump, 'w'), 'inherit'] });
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`pg_dump: ${code}`))));
  });
  return [
    { name: 'the database', file: dump },
    { name: 'the log of Junction41', file: path.join(rig.home, 'j41.log') },
    { name: 'what was sent to Junction41', bytes: rig.between.hits.map((h) => `${h.method} ${h.url}\n${JSON.stringify(h.headers)}\n${h.body}`).join('\n') },
    { name: 'the sockets\' addresses', bytes: rig.between.sockets.join('\n') || ' ' },
    ...filesIn(rig.dataDir, 'the folder of Junction41'),
    ...filesIn(path.join(rig.home, 'tmp'), 'its temporary folder'),
    ...(guard?.containers ?? []).flatMap(keptBy),
    // On the computers of the parties: only what isn't meant to have the words.
    ...parties.flatMap((c) => filesIn(c.home, c.who, (at) => HAS_WORDS(at) || [...c.texts ?? []].includes(path.relative(c.home, at)))),
  ];
}

/** For a run with sentences of its own: none of them stands anywhere in any form. The number of a hire does, in each of the three large places: so they were read. */
async function assertNowhere(is, texts) {
  const words = createMarkers();
  for (const text of texts) words.text(text);
  const [{ id }] = await is.rig.sql('SELECT id FROM jobs LIMIT 1');
  words.text(id, 'the number');
  const found = words.find(await places(is));
  assert.equal(found.filter((f) => f.name !== 'the number').map((f) => `${f.place}: ${f.name} (${f.form})`).join('\n'), '');
  const seen = new Set(found.map((f) => f.place));
  for (const place of ['the database', 'the log of Junction41', 'what was sent to Junction41']) assert.ok(seen.has(place), `${place} was read`);
}

module.exports = { places, assertNowhere };
