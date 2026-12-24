'use strict';
/** Whether a text fits into one sealed message, and how a longer one is cut. The SDK seals what is said to fit, in every case here. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { MAX_FRAME_PLAINTEXT } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/index.js');
const { writeContent } = require('@junction41/sovagent-sdk/dist/sealed-hire/format/frame.js');
const { filesFit, isFit, partsOf } = require('../src/sealed-measure');
const { needFit } = require('../src/sealed-hires/send');

const HASH = 'a'.repeat(64);
const bytes = (kind, text, about) => Buffer.byteLength(writeContent(kind, text, about));
const wordsOf = (part) => part.replace(/^\(part \d+\/\d+\)\n/, '');

test('the measure is the SDK\'s, of what it writes and not of the words alone', () => {
  const most = 'x'.repeat(MAX_FRAME_PLAINTEXT);
  assert.deepEqual([isFit('chat', most), isFit('chat', `${most}x`)], [true, false]);
  assert.equal(isFit('delivery', most, { manifest: null }), false);
  const lines = 'ab\n'.repeat(MAX_FRAME_PLAINTEXT / 4 | 0); // each line end is two bytes in a delivery
  assert.ok(Buffer.byteLength(lines) < MAX_FRAME_PLAINTEXT);
  assert.equal(isFit('delivery', lines, { manifest: null }), bytes('delivery', lines, { manifest: null }) <= MAX_FRAME_PLAINTEXT);
  assert.equal(isFit('chat', '訳'.repeat(5451)), false);
  assert.throws(() => needFit('chat', `${most}x`), (e) => e.code === 'HIRE_MESSAGE_TOO_LONG' && /--file/.test(e.message));
  assert.doesNotThrow(() => needFit('chat', most));
});

test('a long text is cut into parts that fit, and together they are the whole text', () => {
  const paragraphs = Array.from({ length: 700 }, (_, i) => `  Line ${i}: some words.\n${i % 5 ? '' : '\n'}`).join('');
  const texts = {
    paragraphs: paragraphs.repeat(3), noBreaks: 'x'.repeat(70_000), japanese: '翻訳した手紙です。'.repeat(5000), japaneseNoEnds: '翻訳'.repeat(20_000), lineEnds: '\n'.repeat(40_000) + 'x',
    emoji: '👩‍👩‍👧‍👦'.repeat(4000), accents: 'e\u0301'.repeat(20_000), flags: 'a' + '🇳🇱'.repeat(9000),
  };
  for (const [name, text] of Object.entries(texts)) {
    const parts = partsOf(text);
    assert.ok(parts.length > 1, name);
    for (const [i, part] of parts.entries()) {
      assert.ok(isFit('chat', part), `${name}: part ${i + 1} fits`);
      assert.ok(part.startsWith(`(part ${i + 1}/${parts.length})\n`), name);
      assert.ok(part.isWellFormed(), `${name}: part ${i + 1} is cut in a letter`);
    }
    assert.equal(parts.map(wordsOf).join(''), text, `${name}: nothing is left out`);
  }
  for (const part of partsOf(texts.emoji)) assert.match(wordsOf(part), /^(?:👩‍👩‍👧‍👦)+$/u, 'no sign that is made of several is cut');
  for (const part of partsOf(texts.accents)) assert.ok(!wordsOf(part).startsWith('\u0301'));
  for (const part of partsOf(texts.japanese)) assert.ok(part.endsWith('。'));
  for (const part of partsOf(texts.paragraphs).slice(0, -1)) assert.ok(part.endsWith('\n\n'));
});

test('a text that fits stays as it is', () => {
  for (const text of ['Short.', 'x'.repeat(MAX_FRAME_PLAINTEXT)]) assert.deepEqual(partsOf(text), [text]);
});

test('a list of files is measured with their real names before any of them is sealed', () => {
  const list = (n, name) => Array.from({ length: n }, (_, i) => ({ name: `${i}-${name}`, type: 'application/octet-stream', size: 100 * 1024 * 1024 }));
  assert.equal(filesFit(list(50, 'a.txt')), true);
  assert.equal(filesFit(list(51, 'a.txt')), false);
  assert.equal(filesFit(list(50, 'x'.repeat(150))), false);
  assert.equal(filesFit(list(38, 'x'.repeat(197))), false);
  assert.equal(filesFit(list(20, '訳'.repeat(60))), true);
  assert.equal(HASH.length, 64);
});
