#!/usr/bin/env node
'use strict';
/**
 * Run 6: the largest orders there are, once: a file of 100 MiB, and 20,000 rows of together nearly as much. How long each
 * step takes, and the memory and processor time of each process in it. Not an ordinary test: it needs a few minutes.
 *
 *   node test/whole/large.js
 */
const fs = require('node:fs');
const path = require('node:path');
const { createRig } = require('./rig');
const { rowOf, rowsTo, sha256, dataset, fileDataset, openShop, partsOf } = require('./scene');

const LIMIT = 104_857_600;
const ROWS = 20_000;
const forget = (pid) => { try { fs.writeFileSync(`/proc/${pid}/clear_refs`, '5'); } catch { /* the peak goes on from before */ } };

const childOf = (pid) => { try { return fs.readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim().split(' ')[0]; } catch { return ''; } };

async function main() {
  const rig = await createRig({ name: 'large' });
  const table = [];
  try {
    // Under the limit with what a line costs beside its text.
    const text = 'x'.repeat(Math.floor(LIMIT / ROWS) - 60);
    const rows = Array.from({ length: ROWS }, (_, n) => `${JSON.stringify({ ...rowOf(n), text: `${n} ${text}` })}\n`).join('');
    const line = 'A line of the largest file that can be sold here.\n';
    const file = line.repeat(Math.ceil(LIMIT / line.length)).slice(0, LIMIT);
    const [seller, buyer] = await openShop(rig, [{ ...dataset('rows'), content: rows }, { ...fileDataset('file'), content: file }], 'ben');
    const servers = { 'Junction41': () => rig.j41.proc.pid, 'the seller\'s dispatcher': () => seller.proc.pid };

    async function measured(step, ...args) {
      const before = Object.fromEntries(Object.entries(servers).map(([name, pid]) => { forget(pid()); return [name, rig.usage(pid())]; }));
      const from = performance.now();
      const p = buyer.command(...args, '--json');
      let last = null;
      let child = null; // it opens the data in a process of its own
      const look = setInterval(() => {
        last = rig.usage(p.pid) ?? last;
        const id = childOf(p.pid);
        if (id) child = rig.usage(id) ?? child;
      }, 50);
      const { code } = await p.exit;
      clearInterval(look);
      const seconds = (performance.now() - from) / 1000;
      const answer = JSON.parse(p.out());
      if (code !== 0) throw new Error(`${step}: ${p.out()}${p.err()}`);
      table.push({ step, process: 'the buyer\'s command', seconds: seconds.toFixed(1), 'peak MB': last?.peakMB, 'CPU s': last?.cpuSeconds });
      if (child) table.push({ step, process: 'its child, which opens the data', 'peak MB': child.peakMB, 'CPU s': child.cpuSeconds });
      for (const [name, pid] of Object.entries(servers)) {
        const now = rig.usage(pid());
        table.push({ step, process: name, 'peak MB': now.peakMB, 'CPU s': Number((now.cpuSeconds - before[name].cpuSeconds).toFixed(1)) });
      }
      return answer;
    }

    for (const [what, id, flags, content] of [['a file of 100 MiB', 'file', ['--whole'], file], [`${ROWS} rows`, 'rows', ['--where', `n:lte:${ROWS}`], rows]]) {
      const { jobId, amount } = await measured(`${what}: hire`, 'hire', 'ben', seller.identity, '--dataset', id, ...flags, '--yes');
      console.log(`${what}: ${Buffer.byteLength(content)} bytes, ${partsOf(rig, jobId).length} parts, for ${amount}`);
      await measured(`${what}: pay`, 'pay', 'ben', jobId, '--yes');
      const opened = await measured(`${what}: open`, 'data-open', 'ben', jobId, '--yes');
      const saved = fs.readFileSync(opened.file);
      const same = id === 'file' ? sha256(saved) === sha256(Buffer.from(content)) : saved.toString().trim().split('\n').length === ROWS && sha256(saved) === sha256(Buffer.from(content));
      console.log(`${what}: the buyer has ${saved.length} bytes in ${path.basename(opened.file)}, ${same ? 'the same as' : 'OTHER THAN'} the seller's; proved: ${opened.isProved}`);
      if (!same) process.exitCode = 1;
    }
  } finally {
    console.table(table);
    const bad = rig.j41.troubles(/ERROR|FATAL/);
    if (bad.length) console.log('Junction41 says:', bad.slice(0, 10));
    await rig.close();
  }
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
