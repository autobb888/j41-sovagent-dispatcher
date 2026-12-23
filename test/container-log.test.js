'use strict';
// Docker puts 8 bytes before every piece of a container's output: which stream, and how many bytes come. Stripping "control characters" left the length as a letter at the start of lines ("9[CHAT] …").
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { linesFromDocker, LONGEST } = require('../src/container-log');

const OUT = 1; const ERR = 2;
function frame(stream, text) {
  const body = Buffer.isBuffer(text) ? text : Buffer.from(text);
  const head = Buffer.alloc(8);
  head[0] = stream;
  head.writeUInt32BE(body.length, 4);
  return Buffer.concat([head, body]);
}
function read(chunks) {
  const lines = [];
  const log = linesFromDocker((line) => lines.push(line));
  for (const c of chunks) log.write(c);
  log.end();
  return lines;
}

test('no byte of a header becomes a letter, whatever the length', () => {
  for (const length of [9, 10, 13, 57, 300, 0x4141]) {
    const text = '[CHAT] '.padEnd(length - 1, 'x');
    assert.deepEqual(read([frame(OUT, `${text}\n`)]), [text], `${length} bytes`);
  }
});

test('the pieces come cut anywhere: in a header, in a character, in a line', () => {
  const all = Buffer.concat([frame(OUT, 'grüße 你好 🙂\nsecond '), frame(OUT, 'line\n'), frame(ERR, 'oops\n')]);
  for (let size = 1; size < all.length; size++) {
    const chunks = [];
    for (let i = 0; i < all.length; i += size) chunks.push(all.subarray(i, i + size));
    assert.deepEqual(read(chunks), ['grüße 你好 🙂', 'second line', 'oops'], `cut every ${size} bytes`);
  }
});

test('a character that Docker itself cut over two frames, with the other stream in between', () => {
  const smile = Buffer.from('🙂');
  assert.deepEqual(read([frame(OUT, smile.subarray(0, 2)), frame(ERR, 'é\n'), frame(OUT, Buffer.concat([smile.subarray(2), Buffer.from('\n')]))]), ['é', '🙂']);
});

test('the last line needs no line break, and one without an end isn\'t kept in memory', () => {
  assert.deepEqual(read([frame(OUT, 'a\n\nlast')]), ['a', '', 'last']);
  const lines = [];
  const log = linesFromDocker((line) => lines.push(line));
  for (let i = 0; i < 5; i++) log.write(frame(OUT, 'x'.repeat(LONGEST)));
  assert.ok(lines.length >= 4);
});

test('the log of a container is read this way', () => {
  const cli = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');
  const block = cli.slice(cli.indexOf('const logStream = await container.logs('), cli.indexOf('if (activeEntry) activeEntry._logStream'));
  assert.match(block, /linesFromDocker\(/);
  assert.match(block, /on\('data', \(chunk\) => log\.write\(chunk\)\)/);
  assert.match(block, /on\('end', \(\) => \{\s*log\.end\(\);/);
  for (const [stream, decoder] of [['stdout', 'out'], ['stderr', 'err']]) assert.ok(cli.includes(`child.${stream}.on('data', (data) => {\n      const text = ${decoder}.write(data);`), 'a local worker: characters stay whole too');
});
