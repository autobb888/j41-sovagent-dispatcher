'use strict';
/** The QR codes of src/buying/qr.js against those that the package `qrcode` 1.5 made of the same texts (bytes, level L), one square like the other. */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { modulesOf, terminalQr } = require('../src/buying/qr');

const LETTERS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_:/';
const textOf = (length) => Array.from({ length }, (_, i) => LETTERS[(i * 7 + length) % 66]).join('');
const rowsOf = (text) => modulesOf(text).map((row) => row.map((on) => (on ? '1' : '0')).join(''));

const SMALL = `
111111100011101111111
100000101110101000001
101110100011101011101
101110101100101011101
101110100100101011101
100000101001001000001
111111101010101111111
000000000100000000000
111110111001010101010
000100001111111111101
011101111010111101110
001010001001100011101
011111100000111011010
000000001100100110111
111111101111010100010
100000100000000111111
101110101001001111001
101110101100111011100
101110101110111101100
100000101000110011100
111111101100011101010`.trim().split('\n');

test('a short one, square by square', () => assert.deepEqual(rowsOf('verus://1/x'), SMALL));

test('longer ones, up to the longest that there is', () => {
  for (const [length, size, hash] of [
    [17, 21, '0e51422f805a1ac145e1f5d3ef3278bd7d302cc5ae2ab9b2dd08b39319040eb9'], [230, 53, '5547e1f13f9309e1a7802c907c318f7592bacc1456adc88bbcf6ab581c99f588'],
    [836, 97, '3a392075c3dbb07b99aa25b54b447356c9233ceee88a73b9e66cfe9f54bea582'], [2953, 177, '5589d762e6204445e09a02f21819d62398000b74798e933a7396bf5893e01be6'],
  ]) {
    const rows = rowsOf(textOf(length));
    assert.equal(rows.length, size);
    assert.equal(crypto.createHash('sha256').update(rows.join('\n')).digest('hex'), hash, `${length} letters`);
  }
  assert.throws(() => modulesOf(textOf(2954)), /too long/);
});

test('in a terminal: two rows to a line, black on white, with four light ones around it', () => {
  const { width, lines } = terminalQr('verus://1/x');
  assert.deepEqual([width, lines.length], [29, 15]);
  const drawn = lines.map((line) => { const [, body] = /^\x1b\[30;107m(.*)\x1b\[0m$/.exec(line); return [...body]; });
  const back = Array.from({ length: 21 }, (_, y) => Array.from({ length: 21 }, (_, x) => {
    const sign = drawn[Math.floor((y + 4) / 2)][x + 4];
    return (sign === '█' || sign === ((y + 4) % 2 ? '▄' : '▀')) ? '1' : '0';
  }).join(''));
  assert.deepEqual(back, SMALL);
  assert.ok([...drawn.slice(0, 2), drawn.at(-1)].flat().every((sign) => sign === ' ') && drawn.every((line) => line.length === 29 && line.slice(0, 4).concat(line.slice(-4)).every((sign) => sign === ' ')));
});
